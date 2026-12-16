// Magpie Bun 插件运行时入口（由 package.json 的 main 指定）
// 零端口占用、零额外代理、非阻塞共享宿主：
// 1. 直接把 Magpie 网关（如 http://127.0.0.1:3425/v1）与专属 key 写入 Netcatty 自定义供应商
// 2. 通过文件变更指纹跳过空转，所有外部进程锁检均异步执行，绝不阻塞 Magpie 共享 Bun 宿主

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveAgentConfigPath,
  resolveBackupFilePath,
  resolveBridgeSkillsPath,
  resolveBridgeStateDir,
  resolveNetcattyLevelDbDir,
  resolveNetcattySkillsDir,
  resolveNetcattyUserDataDir,
} from "./platform.js";
import { isNetcattyRunningOrLockedAsync } from "./lib/leveldb.mjs";
import {
  isAgentConnected,
  readAgentStateFile,
  readMagpieAgentEffort,
  syncNetcattyLevelDb,
} from "./lib/netcatty-sync.mjs";

const FALLBACK_POLL_MS = 15_000;

function statSignature(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "missing";
  }
}

// 轻量计算 LevelDB 目录状态指纹（仅 stat 目录与 CURRENT，不读文件内容、不解压任何 SSTable）
function levelDbFingerprint(dbDir) {
  const dirSig = statSignature(dbDir);
  if (dirSig === "missing") return "missing";
  const currentSig = statSignature(path.join(dbDir, "CURRENT"));
  return `${dirSig}|${currentSig}`;
}

// 检测本机是否已安装 Netcatty，并确保跨平台状态文件与 Skills 软链就绪
function ensureBridgeStateAndSkillsLink(userDataDir, bridgeStateDir, configPath, bridgeSkillsPath) {
  try {
    const netcattyInstalled =
      fs.existsSync(userDataDir) ||
      (process.platform === "darwin" && fs.existsSync("/Applications/Netcatty.app"));

    if (!netcattyInstalled) return;

    fs.mkdirSync(bridgeStateDir, { recursive: true });
    // 初始化空配置文件，确保 Linux / Windows 上 Magpie 也能稳定检测到 Netcatty 并显示在 Agent 页
    if (!fs.existsSync(configPath)) {
      fs.writeFileSync(configPath, "{}\n", "utf8");
    }

    if (fs.existsSync(userDataDir)) {
      const realSkillsDir = resolveNetcattySkillsDir(userDataDir);
      fs.mkdirSync(realSkillsDir, { recursive: true });
      if (!fs.existsSync(bridgeSkillsPath)) {
        const linkType = process.platform === "win32" ? "junction" : "dir";
        fs.symlinkSync(realSkillsDir, bridgeSkillsPath, linkType);
      }
    }
  } catch {
    // 初始化辅助文件失败不影响核心 LevelDB 同步
  }
}

function resolveMagpieConfigDir(input) {
  if (typeof input?.directory === "string" && input.directory.trim()) {
    return input.directory.trim();
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && xdg.trim()) return path.join(xdg.trim(), "magpie");
  return path.join(os.homedir(), ".config", "magpie");
}

function normalizeOptions(raw = {}) {
  const obj = raw && typeof raw === "object" ? raw : {};
  return {
    syncLevelDB: obj.syncLevelDB !== false,
  };
}

// 使用 OpenCode v1 对象导出形式，避免辅助函数被 Magpie 宿主误当插件调用
export default {
  id: "magpie-agent-netcatty",
  server: async (input, initialOptions = {}) => {
    const userDataDir = resolveNetcattyUserDataDir();
    const dbDir = resolveNetcattyLevelDbDir(userDataDir);
    const backupPath = resolveBackupFilePath(userDataDir);
    const bridgeStateDir = resolveBridgeStateDir();
    const bridgeSkillsPath = resolveBridgeSkillsPath();
    const configPath = resolveAgentConfigPath();
    const magpieConfigDir = resolveMagpieConfigDir(input);
    const magpieSettingsPath = path.join(magpieConfigDir, "settings.json");

    ensureBridgeStateAndSkillsLink(userDataDir, bridgeStateDir, configPath, bridgeSkillsPath);

    const log = (msg, level = "info") => {
      try {
        input?.client?.app?.log?.({
          body: { service: "netcatty-agent", level, message: msg },
        });
      } catch {}
      console.log(`[netcatty-agent] ${msg}`);
    };

    const readOptions = () => {
      try {
        const live = typeof input?.magpie?.options === "function" ? input.magpie.options() : null;
        return normalizeOptions(live || initialOptions);
      } catch {
        return normalizeOptions(initialOptions);
      }
    };

    let lastSyncLogKey = "";
    let lastCheckedFingerprint = "";
    let pendingRetryAfterUnlock = false;
    let syncInFlight = false;
    let syncDebounceTimer = null;
    let stopped = false;

    const runSync = async (force = false) => {
      if (stopped || syncInFlight) return;
      syncInFlight = true;
      try {
        const currentOptions = readOptions();
        if (!currentOptions.syncLevelDB) return;

        // O(1) 轻量指纹判断：当 agent.json、settings.json、LevelDB 目录与备份状态均未变化，
        // 且没有等待解锁的重试任务时直接跳过，不启动任何外部进程、不读 LevelDB。
        const configSig = statSignature(configPath);
        const settingsSig = statSignature(magpieSettingsPath);
        const dbSig = levelDbFingerprint(dbDir);
        const backupSig = statSignature(backupPath);
        const fingerprint = `${configSig}|${settingsSig}|${dbSig}|${backupSig}`;

        if (!force && !pendingRetryAfterUnlock && fingerprint === lastCheckedFingerprint) {
          return;
        }

        if (dbSig === "missing") {
          lastCheckedFingerprint = fingerprint;
          pendingRetryAfterUnlock = false;
          return;
        }

        const agentState = readAgentStateFile(configPath);
        const connected = isAgentConnected(agentState);

        // 未接入 Magpie 且不存在待还原的备份文件时，首次记录指纹后彻底静默，不做无谓的全库扫描
        if (!connected && backupSig === "missing" && lastCheckedFingerprint !== "") {
          lastCheckedFingerprint = fingerprint;
          pendingRetryAfterUnlock = false;
          return;
        }

        // 异步锁检测（SingletonLock + 异步 pgrep/tasklist），绝不阻塞共享 Bun 宿主事件循环
        const lockInfo = await isNetcattyRunningOrLockedAsync(userDataDir);
        if (stopped) return;
        if (lockInfo.locked) {
          pendingRetryAfterUnlock = connected || backupSig !== "missing";
          const logKey = `locked:${lockInfo.reason}`;
          if (logKey !== lastSyncLogKey) {
            lastSyncLogKey = logKey;
            log(
              `Netcatty LevelDB is locked (${lockInfo.reason}); will sync automatically once Netcatty exits`,
            );
          }
          return;
        }

        const effort = readMagpieAgentEffort(magpieConfigDir, "netcatty");
        const result = syncNetcattyLevelDb({
          userDataDir,
          agentState,
          effort,
          skipLockCheck: false,
        });

        pendingRetryAfterUnlock = false;
        // 写入成功后刷新最新指纹，避免下一轮重复读取
        lastCheckedFingerprint = `${statSignature(configPath)}|${statSignature(magpieSettingsPath)}|${levelDbFingerprint(dbDir)}|${statSignature(backupPath)}`;

        const logKey = `${result.status}:${result.model || ""}:${result.effort || ""}:${result.reason || ""}`;
        if (logKey !== lastSyncLogKey) {
          lastSyncLogKey = logKey;
          if (result.status === "synced") {
            log(
              `synced Magpie provider into Netcatty LevelDB (model: ${result.model}${result.effort ? `, effort: ${result.effort}` : ""})`,
            );
          } else if (result.status === "restored") {
            log("restored original Netcatty AI settings after Magpie disconnect");
          }
        }
      } catch (err) {
        if (err?.code === "LEVELDB_CONCURRENT_MUTATION") {
          // 检测到并发 compaction 或 WAL 轮转：安全中止本次写入，标记待下次重试
          pendingRetryAfterUnlock = true;
          log(`deferred LevelDB append due to concurrent mutation: ${err.message}`, "warn");
          return;
        }
        const message = err?.message || String(err);
        const logKey = `error:${message}`;
        if (logKey !== lastSyncLogKey) {
          lastSyncLogKey = logKey;
          log(`LevelDB sync error: ${message}`, "error");
        }
      } finally {
        syncInFlight = false;
      }
    };

    const scheduleSync = (delayMs = 50, force = false) => {
      if (stopped) return;
      if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
      syncDebounceTimer = setTimeout(() => {
        syncDebounceTimer = null;
        void runSync(force);
      }, delayMs);
      syncDebounceTimer.unref?.();
    };

    // 同时监视三个目录，事件驱动及时响应：
    // 1. ~/.config/magpie-netcatty（agent.json 变更）
    // 2. Netcatty userDataDir（SingletonLock 释放瞬间立刻同步）
    // 3. Magpie configDir（settings.json 中的 agentEfforts.netcatty 变更）
    const watchers = new Map();
    const attachDirWatcher = (key, dir, fileFilter, delayMs) => {
      if (stopped || watchers.has(key) || !dir || !fs.existsSync(dir)) return;
      try {
        const w = fs.watch(dir, (_eventType, filename) => {
          if (!filename || !fileFilter || fileFilter(String(filename))) {
            scheduleSync(delayMs);
          }
        });
        w.on?.("error", () => {
          try {
            w.close();
          } catch {}
          watchers.delete(key);
        });
        watchers.set(key, w);
      } catch {}
    };

    const attachAllWatchers = () => {
      const configBase = path.basename(configPath);
      attachDirWatcher("agent-config", path.dirname(configPath), (f) => f === configBase, 40);
      attachDirWatcher(
        "netcatty-lock",
        userDataDir,
        (f) => f === "SingletonLock" || f === "SingletonSocket" || f === "SingletonCookie",
        60,
      );
      attachDirWatcher("magpie-settings", magpieConfigDir, (f) => f === "settings.json", 50);
    };

    void runSync(true);
    attachAllWatchers();

    // 15 秒低频兜底轮询（仅当文件指纹变化或等待解锁时才真正工作，平常 O(1) 空过）
    const timer = setInterval(() => {
      attachAllWatchers();
      void runSync(false);
    }, FALLBACK_POLL_MS);
    timer.unref?.();

    const cleanup = () => {
      stopped = true;
      clearInterval(timer);
      if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
      for (const w of watchers.values()) {
        try {
          w.close();
        } catch {}
      }
      watchers.clear();
    };

    process.once("exit", cleanup);
    process.once("SIGTERM", cleanup);
    process.once("SIGINT", cleanup);

    // 不返回 auth/config 钩子，保持纯 Agent + Runtime 插件身份
    return {};
  },
};

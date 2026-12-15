// Magpie Bun 插件运行时入口（由 package.json 的 main 指定）
// 零端口占用、零额外代理：直接把 Magpie 网关（如 http://127.0.0.1:3425/v1）与专属 key
// 作为自定义供应商写入 Netcatty 的 Chromium LocalStorage LevelDB，并同步当前模型、思考程度与 Skills 目录。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveAgentConfigPath,
  resolveBridgeSkillsPath,
  resolveBridgeStateDir,
  resolveNetcattySkillsDir,
  resolveNetcattyUserDataDir,
} from "./platform.js";
import {
  readAgentStateFile,
  readMagpieAgentEffort,
  syncNetcattyLevelDb,
} from "./lib/netcatty-sync.mjs";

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
    const bridgeStateDir = resolveBridgeStateDir();
    const bridgeSkillsPath = resolveBridgeSkillsPath();
    const configPath = resolveAgentConfigPath();
    const magpieConfigDir = resolveMagpieConfigDir(input);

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
    let syncInFlight = false;
    let syncDebounceTimer = null;
    let stopped = false;

    const runSync = () => {
      if (stopped || syncInFlight) return;
      syncInFlight = true;
      try {
        const currentOptions = readOptions();
        if (!currentOptions.syncLevelDB) return;

        const agentState = readAgentStateFile(configPath);
        const effort = readMagpieAgentEffort(magpieConfigDir, "netcatty");
        const result = syncNetcattyLevelDb({
          userDataDir,
          agentState,
          effort,
        });

        const logKey = `${result.status}:${result.model || ""}:${result.effort || ""}:${result.reason || ""}`;
        if (logKey !== lastSyncLogKey) {
          lastSyncLogKey = logKey;
          if (result.status === "synced") {
            log(
              `synced Magpie provider into Netcatty LevelDB (model: ${result.model}${result.effort ? `, effort: ${result.effort}` : ""})`,
            );
          } else if (result.status === "restored") {
            log("restored original Netcatty AI settings after Magpie disconnect");
          } else if (result.status === "locked") {
            log(
              `Netcatty LevelDB is locked (${result.reason}); will sync automatically the instant Netcatty exits`,
            );
          }
        }
      } catch (err) {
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

    const scheduleSync = (delayMs = 40) => {
      if (stopped) return;
      if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
      syncDebounceTimer = setTimeout(() => {
        syncDebounceTimer = null;
        runSync();
      }, delayMs);
      syncDebounceTimer.unref?.();
    };

    // 同时监视三个目录，实现毫秒级响应：
    // 1. ~/.config/magpie-netcatty（agent.json 变更）
    // 2. Netcatty userDataDir（SingletonLock 释放瞬间 ~50ms 内立刻写入 LevelDB）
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
      attachDirWatcher("agent-config", path.dirname(configPath), (f) => f === configBase, 30);
      attachDirWatcher(
        "netcatty-lock",
        userDataDir,
        (f) => f === "SingletonLock" || f === "SingletonSocket" || f === "SingletonCookie",
        50,
      );
      attachDirWatcher("magpie-settings", magpieConfigDir, (f) => f === "settings.json", 40);
    };

    runSync();
    attachAllWatchers();

    // 1 秒轻量兜底轮询
    const timer = setInterval(() => {
      attachAllWatchers();
      runSync();
    }, 1000);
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

// Magpie Bun 插件运行时入口（由 package.json 的 main 指定）
// 负责：
// 1. 启动本地 Loopback 热切桥接服务（127.0.0.1:3428），提供 /v1/models 完整模型发现与免重启实时模型/思考程度切换
// 2. 毫秒级监听 Netcatty userDataDir（SingletonLock 释放瞬间）、agent.json 与 Magpie settings.json（effort 变更），
//    在 Netcatty 退出瞬间自动将 Magpie Provider、当前模型与思考程度同步进 LevelDB，断开时无损还原

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BRIDGE_PORT,
  resolveAgentConfigPath,
  resolveBridgeSkillsPath,
  resolveBridgeStateDir,
  resolveNetcattySkillsDir,
  resolveNetcattyUserDataDir,
} from "./platform.js";
import { createNetcattyBridgeServer } from "./lib/bridge-server.mjs";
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
    // 初始化辅助文件失败不影响核心代理与 LevelDB 同步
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

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
let pluginVersion = "0.1.3";
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, "package.json"), "utf8"));
  if (typeof pkg.version === "string" && pkg.version.trim()) {
    pluginVersion = pkg.version.trim();
  }
} catch {}

function normalizePort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535
    ? port
    : DEFAULT_BRIDGE_PORT;
}

function normalizeOptions(raw = {}) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const followMagpieModel =
    obj.followMagpieModel === "strict"
      ? "strict"
      : obj.followMagpieModel !== false;
  return {
    bridgePort: normalizePort(obj.bridgePort),
    followMagpieModel,
    followMagpieEffort: obj.followMagpieEffort !== false,
    syncLevelDB: obj.syncLevelDB !== false,
    directGateway: obj.directGateway === true,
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

    let currentOptions = readOptions();
    let bridgeHandle = null;
    let bridgeStarting = false;
    let lastBridgeError = "";
    let lastSyncedModel = null;
    let lastSyncStatus = { status: "idle", syncedModel: null, updatedAt: null };
    let lastSyncLogKey = "";
    let syncInFlight = false;
    let syncDebounceTimer = null;
    let stopped = false;

    const readEffort = () => readMagpieAgentEffort(magpieConfigDir, "netcatty");

    const ensureBridge = async () => {
      if (stopped || bridgeStarting) return;
      const desiredPort = currentOptions.bridgePort;
      if (bridgeHandle && bridgeHandle.port === desiredPort) return;

      bridgeStarting = true;
      try {
        if (bridgeHandle) {
          const old = bridgeHandle;
          bridgeHandle = null;
          await old.close().catch(() => {});
        }
        bridgeHandle = await createNetcattyBridgeServer({
          configPath,
          port: desiredPort,
          getOptions: () => currentOptions,
          getSyncStatus: () => lastSyncStatus,
          getEffort: readEffort,
          version: pluginVersion,
          log: (m) => log(m, "warn"),
        });
        lastBridgeError = "";
        log(`local hot-swap bridge listening on http://127.0.0.1:${bridgeHandle.port}/v1`);
      } catch (err) {
        const reason = String(err?.code || err?.message || err);
        if (reason !== lastBridgeError) {
          lastBridgeError = reason;
          log(`bridge port ${desiredPort} unavailable (${reason}); will retry`, "warn");
        }
      } finally {
        bridgeStarting = false;
      }
    };

    const runSync = () => {
      if (stopped || syncInFlight) return;
      syncInFlight = true;
      try {
        currentOptions = readOptions();
        if (!currentOptions.syncLevelDB) {
          lastSyncStatus = {
            status: "disabled",
            reason: "syncLevelDB option is false",
            syncedModel: lastSyncedModel,
            updatedAt: new Date().toISOString(),
          };
          return;
        }

        const agentState = readAgentStateFile(configPath);
        const effort = readEffort();
        const result = syncNetcattyLevelDb({
          userDataDir,
          agentState,
          effort,
          bridgePort: currentOptions.bridgePort,
          directGateway: currentOptions.directGateway,
        });

        if (result.status === "synced" || result.status === "noop") {
          if (typeof result.model === "string" && result.model) {
            lastSyncedModel = result.model;
          }
        } else if (result.status === "restored") {
          lastSyncedModel = null;
        }

        lastSyncStatus = {
          ...result,
          syncedModel: lastSyncedModel,
          updatedAt: new Date().toISOString(),
        };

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
              `Netcatty LevelDB is locked (${result.reason}); hot-swap bridge remains active and LevelDB will sync as soon as Netcatty exits`,
            );
          }
        }
      } catch (err) {
        const message = err?.message || String(err);
        lastSyncStatus = {
          status: "error",
          error: message,
          syncedModel: lastSyncedModel,
          updatedAt: new Date().toISOString(),
        };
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
    // 2. Netcatty userDataDir（SingletonLock 释放瞬间立刻写入 LevelDB，赶在用户快速重开 Netcatty 之前完成！）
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

    await ensureBridge();
    runSync();
    attachAllWatchers();

    // 1 秒轻量兜底轮询：防止个别文件系统漏事件，同时处理端口重试或选项变更
    const timer = setInterval(() => {
      currentOptions = readOptions();
      void ensureBridge();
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
      try {
        bridgeHandle?.server?.closeAllConnections?.();
        bridgeHandle?.server?.close?.();
      } catch {}
    };

    process.once("exit", cleanup);
    process.once("SIGTERM", cleanup);
    process.once("SIGINT", cleanup);

    // 不返回 auth/config 钩子，保持纯 Agent + Runtime 插件身份
    return {};
  },
};

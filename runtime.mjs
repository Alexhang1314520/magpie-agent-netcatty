// Magpie Bun 插件运行时入口（由 package.json 的 main 指定）
// 负责：
// 1. 启动本地 Loopback 热切桥接服务（127.0.0.1:3428），让 Netcatty 在运行中免重启实时跟随 Magpie 模型与思考程度
// 2. 监视 magpie-agent.json 变化与 Netcatty LevelDB 锁状态，在 Netcatty 未运行时自动同步 / 无损还原 LevelDB

import fs from "node:fs";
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
import { readAgentStateFile, syncNetcattyLevelDb } from "./lib/netcatty-sync.mjs";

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

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
let pluginVersion = "0.1.0";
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
  return {
    bridgePort: normalizePort(obj.bridgePort),
    followMagpieModel: obj.followMagpieModel !== false,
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
    let lastSyncStatus = { status: "idle", updatedAt: null };
    let lastSyncLogKey = "";
    let stopped = false;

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
      if (stopped) return;
      currentOptions = readOptions();
      if (!currentOptions.syncLevelDB) {
        lastSyncStatus = {
          status: "disabled",
          reason: "syncLevelDB option is false",
          updatedAt: new Date().toISOString(),
        };
        return;
      }

      try {
        const agentState = readAgentStateFile(configPath);
        const result = syncNetcattyLevelDb({
          userDataDir,
          agentState,
          bridgePort: currentOptions.bridgePort,
          directGateway: currentOptions.directGateway,
        });
        lastSyncStatus = { ...result, updatedAt: new Date().toISOString() };

        const logKey = `${result.status}:${result.model || ""}:${result.reason || ""}`;
        if (logKey !== lastSyncLogKey) {
          lastSyncLogKey = logKey;
          if (result.status === "synced") {
            log(`synced Magpie provider into Netcatty LevelDB (model: ${result.model})`);
          } else if (result.status === "restored") {
            log("restored original Netcatty AI settings after Magpie disconnect");
          } else if (result.status === "locked") {
            log(
              `Netcatty LevelDB is locked (${result.reason}); hot-swap bridge remains active and LevelDB will sync once Netcatty closes`,
            );
          }
        }
      } catch (err) {
        const message = err?.message || String(err);
        lastSyncStatus = { status: "error", error: message, updatedAt: new Date().toISOString() };
        const logKey = `error:${message}`;
        if (logKey !== lastSyncLogKey) {
          lastSyncLogKey = logKey;
          log(`LevelDB sync error: ${message}`, "error");
        }
      }
    };

    // 监视 magpie-agent.json 所在目录，配置一变立即触发同步
    let watcher = null;
    const attachWatcher = () => {
      if (watcher || stopped) return;
      const watchDir = path.dirname(configPath);
      const watchBase = path.basename(configPath);
      if (!fs.existsSync(watchDir)) return;
      try {
        watcher = fs.watch(watchDir, (_eventType, filename) => {
          if (!filename || filename === watchBase) {
            runSync();
          }
        });
        watcher.on?.("error", () => {
          try {
            watcher?.close();
          } catch {}
          watcher = null;
        });
      } catch {
        watcher = null;
      }
    };

    await ensureBridge();
    runSync();
    attachWatcher();

    // 每 3 秒温和轮询：检测 Netcatty 退出释放 LevelDB 锁、端口重试或选项变更
    const timer = setInterval(() => {
      currentOptions = readOptions();
      void ensureBridge();
      attachWatcher();
      runSync();
    }, 3000);
    timer.unref?.();

    const cleanup = () => {
      stopped = true;
      clearInterval(timer);
      try {
        watcher?.close();
      } catch {}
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

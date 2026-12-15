// 跨平台路径与环境解析（供 moejs 沙盒中的 agent.js 与 Bun 运行时共用）
// 注意：agent.js 在 Magpie 的 moejs 沙盒中运行，禁止导入 node:* 内置模块，且没有 globalThis.process。

const env = globalThis.process?.env || {};
const platform = globalThis.process?.platform || "darwin";

function normalizeJoin(...parts) {
  const cleaned = parts
    .filter((p) => typeof p === "string" && p.length > 0)
    .map((p) => p.replace(/\\/g, "/"));
  if (cleaned.length === 0) return "";
  return cleaned
    .join("/")
    .replace(/\/{2,}/g, "/")
    .replace(/^([A-Za-z]:)\/+/, "$1/");
}

export function getHomeDir() {
  return (env.HOME || env.USERPROFILE || "~").replace(/\\/g, "/");
}

// 跨平台统一状态目录（在 moejs 中返回 ~ 路径由 Magpie 展开，在 Bun 中返回绝对路径，三端 100% 对齐）
export function resolveBridgeStateDir() {
  if (env.MAGPIE_NETCATTY_DIR) {
    return env.MAGPIE_NETCATTY_DIR.replace(/\\/g, "/");
  }
  return normalizeJoin(getHomeDir(), ".config", "magpie-netcatty");
}

// Magpie Agent 写入的中间状态文件路径（由 Bun 运行时监视并同步至 Netcatty）
export function resolveAgentConfigPath() {
  if (env.MAGPIE_NETCATTY_CONFIG) {
    return env.MAGPIE_NETCATTY_CONFIG.replace(/\\/g, "/");
  }
  return normalizeJoin(resolveBridgeStateDir(), "agent.json");
}

// 供 Magpie Library 写入的跨平台 Skills 入口路径（Bun 运行时会将其自动链接到本机 Netcatty 真实 Skills 目录）
export function resolveBridgeSkillsPath() {
  return normalizeJoin(resolveBridgeStateDir(), "skills");
}

// 解析 Netcatty 的真实 Electron userData 目录（仅在 Bun / Node 环境下调用，精确区分 macOS / Linux / Windows）
export function resolveNetcattyUserDataDir() {
  if (env.NETCATTY_USER_DATA_DIR) {
    return env.NETCATTY_USER_DATA_DIR.replace(/\\/g, "/");
  }
  const home = getHomeDir();
  if (platform === "win32") {
    const appData = (env.APPDATA || normalizeJoin(home, "AppData", "Roaming")).replace(/\\/g, "/");
    return normalizeJoin(appData, "netcatty");
  }
  if (platform === "linux") {
    const xdgConfig = (env.XDG_CONFIG_HOME || normalizeJoin(home, ".config")).replace(/\\/g, "/");
    return normalizeJoin(xdgConfig, "netcatty");
  }
  // macOS 默认目录：~/Library/Application Support/netcatty（APFS 大小写不敏感，兼容 Netcatty）
  return normalizeJoin(home, "Library", "Application Support", "netcatty");
}

// Netcatty 真实的用户 Skills 目录（对应 electron/bridges/ai/userSkills.cjs）
export function resolveNetcattySkillsDir(userDataDir = resolveNetcattyUserDataDir()) {
  return normalizeJoin(userDataDir, "Skills");
}

// Netcatty Chromium LocalStorage LevelDB 目录
export function resolveNetcattyLevelDbDir(userDataDir = resolveNetcattyUserDataDir()) {
  return normalizeJoin(userDataDir, "Local Storage", "leveldb");
}

// 断开连接时用于无损还原的备份文件路径
export function resolveBackupFilePath(userDataDir = resolveNetcattyUserDataDir()) {
  return normalizeJoin(userDataDir, "magpie-netcatty-backup.json");
}

export const DEFAULT_BRIDGE_PORT = 3428;
export const NETCATTY_ORIGIN = "app://netcatty";
export const MAGPIE_PROVIDER_ID = "magpie";

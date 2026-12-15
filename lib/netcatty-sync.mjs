// Netcatty AI 配置与 LevelDB 双向同步及无损备份/还原引擎
// 严格遵循 binaricat/Netcatty 的 storageKeys.ts、infrastructure/ai/types.ts 与 cattyReasoning.ts 数据结构。

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_BRIDGE_PORT,
  MAGPIE_PROVIDER_ID,
  NETCATTY_ORIGIN,
  resolveBackupFilePath,
  resolveNetcattyLevelDbDir,
} from "../platform.js";
import {
  appendWriteBatchToLevelDb,
  encodeChromiumLocalStorageKey,
  encodeChromiumLocalStorageValue,
  encodeChromiumMetaValue,
  extractOriginLocalStorage,
  isNetcattyRunningOrLocked,
  readLevelDbSnapshot,
} from "./leveldb.mjs";

// 与 Netcatty infrastructure/config/storageKeys.ts 保持完全一致
export const STORAGE_KEYS = {
  PROVIDERS: "netcatty_ai_providers_v1",
  ACTIVE_PROVIDER: "netcatty_ai_active_provider_v1",
  ACTIVE_MODEL: "netcatty_ai_active_model_v1",
  AGENT_PROVIDER_MAP: "netcatty_ai_agent_provider_map_v1",
  AGENT_MODEL_MAP: "netcatty_ai_agent_model_map_v1",
  AGENT_THINKING_MAP: "netcatty_ai_agent_thinking_map_v1",
};

const CATTY_AGENT_KEY = "catty";
const BRIDGE_PLACEHOLDER_API_KEY = "magpie-netcatty-bridge";

// Netcatty ProviderAdvancedParams.reasoningEffort 接受的档位
const PROVIDER_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);
// Netcatty ComposerThinkingChip 接受的档位
const CHIP_EFFORT_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

// 在 Netcatty「设置 → AI → 提供商」中显示的 Magpie 图标（简洁 SVG data URI）
const MAGPIE_PROVIDER_ICON_DATA_URL =
  "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2064%2064%22%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2214%22%20fill%3D%22%23111827%22%2F%3E%3Cpath%20d%3D%22M16%2041c8-2%2015-8%2021-17%202-3%206-5%2010-5l5%202-5%204c-1%207-5%2013-12%2017-5%203-11%204-19%203z%22%20fill%3D%22%23f8fafc%22%2F%3E%3Ccircle%20cx%3D%2242%22%20cy%3D%2224%22%20r%3D%222.2%22%20fill%3D%22%23111827%22%2F%3E%3Cpath%20d%3D%22M20%2042l-6%207%2011-3z%22%20fill%3D%22%2338bdf8%22%2F%3E%3C%2Fsvg%3E";

function safeParseJson(raw, fallback) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function readBackup(backupPath) {
  try {
    if (!fs.existsSync(backupPath)) return null;
    return JSON.parse(fs.readFileSync(backupPath, "utf8"));
  } catch {
    return null;
  }
}

function writeBackupAtomic(backupPath, payload) {
  const dir = path.dirname(backupPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${backupPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmpPath, backupPath);
}

// 规范化从 Magpie settings.json 读取的 effort 字符串
export function normalizeEffort(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!v || v === "default" || v === "auto") return null;
  if (v === "none") return "off";
  return CHIP_EFFORT_LEVELS.has(v) ? v : null;
}

// 从 Magpie 配置目录的 settings.json 读取指定 Agent 的思考程度（agentEfforts.netcatty）
export function readMagpieAgentEffort(magpieConfigDir, agentId = "netcatty") {
  if (!magpieConfigDir) return null;
  try {
    const settingsPath = path.join(magpieConfigDir, "settings.json");
    if (!fs.existsSync(settingsPath)) return null;
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const efforts = settings?.agentEfforts;
    if (!efforts || typeof efforts !== "object") return null;
    return normalizeEffort(efforts[agentId]);
  } catch {
    return null;
  }
}

// 计算 origin 下所有 LocalStorage 条目估算字节数，用于更新 Chromium META:<origin>
function estimateOriginStorageBytes(lsMap) {
  let total = 0;
  for (const [k, v] of lsMap.entries()) {
    total += Buffer.byteLength(k, "utf8") + Buffer.byteLength(String(v ?? ""), "utf8");
  }
  return total;
}

// 构造符合 Netcatty ProviderConfig 规范的 Magpie Provider 对象
export function buildNetcattyMagpieProvider({
  model,
  selected,
  models,
  effort = null,
  bridgePort = DEFAULT_BRIDGE_PORT,
  gateway,
  directGateway = false,
}) {
  const modelId = typeof model === "string" && model.trim() ? model.trim() : "magpie";
  const baseURL =
    directGateway && gateway?.v1 ? gateway.v1 : `http://127.0.0.1:${bridgePort}/v1`;
  const apiKey =
    directGateway && gateway?.key ? gateway.key : BRIDGE_PLACEHOLDER_API_KEY;

  const modelContextWindows = {};
  if (Array.isArray(models)) {
    for (const item of models) {
      if (
        item &&
        typeof item.id === "string" &&
        typeof item.context === "number" &&
        item.context > 0
      ) {
        modelContextWindows[item.id] = item.context;
      }
    }
  }
  if (typeof selected?.context === "number" && selected.context > 0) {
    modelContextWindows[modelId] = selected.context;
  }

  const provider = {
    id: MAGPIE_PROVIDER_ID,
    providerId: "custom",
    name: "Magpie",
    iconDataUrl: MAGPIE_PROVIDER_ICON_DATA_URL,
    style: "openai",
    openaiApi: "chat",
    apiKey,
    baseURL,
    defaultModel: modelId,
    enabled: true,
  };

  if (typeof selected?.context === "number" && selected.context > 0) {
    provider.contextWindow = selected.context;
  }
  if (Object.keys(modelContextWindows).length > 0) {
    provider.modelContextWindows = modelContextWindows;
  }

  // 同步 Magpie 的思考程度至 ProviderConfig.advancedParams.reasoningEffort：
  // 依据 Netcatty cattyReasoning.ts，custom provider 设置合法 reasoningEffort 后，
  // 即使是对路由组或中转别名模型，Netcatty 聊天框也会完整显示 low/medium/high/xhigh/max 思考芯片。
  const normalizedEffort = normalizeEffort(effort);
  if (normalizedEffort && PROVIDER_EFFORT_LEVELS.has(normalizedEffort)) {
    provider.advancedParams = { reasoningEffort: normalizedEffort };
  }

  return provider;
}

// 读取 Magpie 写入的中间状态文件
export function readAgentStateFile(configPath) {
  try {
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function extractGatewayInfo(state) {
  if (!state || typeof state !== "object") return null;
  const v1 =
    (typeof state.gatewayV1 === "string" && state.gatewayV1.trim()) ||
    (typeof state.gateway?.v1 === "string" && state.gateway.v1.trim()) ||
    "";
  const url =
    (typeof state.gatewayUrl === "string" && state.gatewayUrl.trim()) ||
    (typeof state.gateway?.url === "string" && state.gateway.url.trim()) ||
    (v1 ? v1.replace(/\/v1\/?$/, "") : "");
  const key =
    (typeof state.apiKey === "string" && state.apiKey.trim()) ||
    (typeof state.gateway?.key === "string" && state.gateway.key.trim()) ||
    "";
  if (!v1 || !key) return null;
  return { url, v1, key };
}

export function isAgentConnected(state) {
  return Boolean(
    state &&
      state.enabled === true &&
      typeof state.model === "string" &&
      state.model.trim() &&
      extractGatewayInfo(state) !== null,
  );
}

// 将当前 Magpie 状态（模型、供应商、思考程度）同步进 Netcatty LevelDB（接入时写入，断开时无损还原）
export function syncNetcattyLevelDb({
  userDataDir,
  agentState,
  effort = null,
  bridgePort = DEFAULT_BRIDGE_PORT,
  directGateway = false,
  skipLockCheck = false,
}) {
  const dbDir = resolveNetcattyLevelDbDir(userDataDir);
  const backupPath = resolveBackupFilePath(userDataDir);

  if (!fs.existsSync(path.join(dbDir, "CURRENT"))) {
    return { status: "skipped", reason: "Netcatty LevelDB not initialized yet" };
  }

  if (!skipLockCheck) {
    const lockInfo = isNetcattyRunningOrLocked(userDataDir);
    if (lockInfo.locked) {
      return { status: "locked", reason: lockInfo.reason };
    }
  }

  const snapshot = readLevelDbSnapshot(dbDir);
  const currentLs = extractOriginLocalStorage(snapshot, NETCATTY_ORIGIN);

  const connected = isAgentConnected(agentState);
  const normalizedEffort = normalizeEffort(effort);
  const nextLs = new Map(currentLs);
  const changedKeys = new Map(); // key -> string | null (null means delete)

  const setKey = (key, value) => {
    const prev = currentLs.has(key) ? currentLs.get(key) : null;
    if (prev === value) return;
    if (value === null) {
      nextLs.delete(key);
    } else {
      nextLs.set(key, value);
    }
    changedKeys.set(key, value);
  };

  if (connected) {
    const providersRaw = safeParseJson(currentLs.get(STORAGE_KEYS.PROVIDERS), []);
    const providers = Array.isArray(providersRaw) ? providersRaw : [];
    const agentProviderMap = safeParseJson(currentLs.get(STORAGE_KEYS.AGENT_PROVIDER_MAP), {});
    const agentModelMap = safeParseJson(currentLs.get(STORAGE_KEYS.AGENT_MODEL_MAP), {});
    const agentThinkingMap = safeParseJson(currentLs.get(STORAGE_KEYS.AGENT_THINKING_MAP), {});

    const safeProviderMap =
      agentProviderMap && typeof agentProviderMap === "object" && !Array.isArray(agentProviderMap)
        ? { ...agentProviderMap }
        : {};
    const safeModelMap =
      agentModelMap && typeof agentModelMap === "object" && !Array.isArray(agentModelMap)
        ? { ...agentModelMap }
        : {};
    const safeThinkingMap =
      agentThinkingMap && typeof agentThinkingMap === "object" && !Array.isArray(agentThinkingMap)
        ? { ...agentThinkingMap }
        : {};

    // 首次接管前创建备份，用于断开时精确还原
    if (!fs.existsSync(backupPath)) {
      const existingActiveProvider = currentLs.get(STORAGE_KEYS.ACTIVE_PROVIDER) ?? null;
      const existingActiveModel = currentLs.get(STORAGE_KEYS.ACTIVE_MODEL) ?? null;
      const backupPayload = {
        version: 1,
        createdAt: new Date().toISOString(),
        activeProviderId:
          existingActiveProvider === MAGPIE_PROVIDER_ID ? null : existingActiveProvider,
        activeModelId:
          existingActiveProvider === MAGPIE_PROVIDER_ID ? null : existingActiveModel,
        cattyProvider:
          safeProviderMap[CATTY_AGENT_KEY] === MAGPIE_PROVIDER_ID
            ? null
            : (safeProviderMap[CATTY_AGENT_KEY] ?? null),
        cattyModel:
          safeProviderMap[CATTY_AGENT_KEY] === MAGPIE_PROVIDER_ID
            ? null
            : (safeModelMap[CATTY_AGENT_KEY] ?? null),
        cattyThinking: safeThinkingMap[CATTY_AGENT_KEY] ?? null,
        hadActiveProviderKey: currentLs.has(STORAGE_KEYS.ACTIVE_PROVIDER),
        hadActiveModelKey: currentLs.has(STORAGE_KEYS.ACTIVE_MODEL),
        hadAgentProviderMapKey: currentLs.has(STORAGE_KEYS.AGENT_PROVIDER_MAP),
        hadAgentModelMapKey: currentLs.has(STORAGE_KEYS.AGENT_MODEL_MAP),
        hadAgentThinkingMapKey: currentLs.has(STORAGE_KEYS.AGENT_THINKING_MAP),
      };
      writeBackupAtomic(backupPath, backupPayload);
    }

    const magpieProvider = buildNetcattyMagpieProvider({
      model: agentState.model,
      selected: agentState.selected,
      models: agentState.models,
      effort: normalizedEffort,
      bridgePort,
      gateway: extractGatewayInfo(agentState),
      directGateway,
    });

    const nextProviders = providers.filter(
      (item) => !(item && typeof item === "object" && item.id === MAGPIE_PROVIDER_ID),
    );
    nextProviders.push(magpieProvider);

    const activeModel = magpieProvider.defaultModel;
    safeProviderMap[CATTY_AGENT_KEY] = MAGPIE_PROVIDER_ID;
    safeModelMap[CATTY_AGENT_KEY] = activeModel;

    // 同步 Magpie 中的思考程度至 Catty Agent 聊天框的思考芯片
    if (normalizedEffort) {
      safeThinkingMap[CATTY_AGENT_KEY] = normalizedEffort;
    } else {
      delete safeThinkingMap[CATTY_AGENT_KEY];
    }

    setKey(STORAGE_KEYS.PROVIDERS, JSON.stringify(nextProviders));
    setKey(STORAGE_KEYS.ACTIVE_PROVIDER, MAGPIE_PROVIDER_ID);
    setKey(STORAGE_KEYS.ACTIVE_MODEL, activeModel);
    setKey(STORAGE_KEYS.AGENT_PROVIDER_MAP, JSON.stringify(safeProviderMap));
    setKey(STORAGE_KEYS.AGENT_MODEL_MAP, JSON.stringify(safeModelMap));
    if (normalizedEffort || currentLs.has(STORAGE_KEYS.AGENT_THINKING_MAP)) {
      setKey(STORAGE_KEYS.AGENT_THINKING_MAP, JSON.stringify(safeThinkingMap));
    }
  } else {
    // 断开连接：移除 Magpie Provider 并按备份还原原有配置
    const backup = readBackup(backupPath);
    const providersRaw = safeParseJson(currentLs.get(STORAGE_KEYS.PROVIDERS), []);
    const providers = Array.isArray(providersRaw) ? providersRaw : [];
    const hasMagpieProvider = providers.some(
      (item) => item && typeof item === "object" && item.id === MAGPIE_PROVIDER_ID,
    );

    if (!hasMagpieProvider && !backup) {
      return { status: "noop", reason: "Already disconnected" };
    }

    const nextProviders = providers.filter(
      (item) => !(item && typeof item === "object" && item.id === MAGPIE_PROVIDER_ID),
    );
    if (hasMagpieProvider) {
      setKey(STORAGE_KEYS.PROVIDERS, JSON.stringify(nextProviders));
    }

    if (backup) {
      if (backup.hadActiveProviderKey) {
        setKey(STORAGE_KEYS.ACTIVE_PROVIDER, backup.activeProviderId ?? "");
      } else if (currentLs.get(STORAGE_KEYS.ACTIVE_PROVIDER) === MAGPIE_PROVIDER_ID) {
        setKey(STORAGE_KEYS.ACTIVE_PROVIDER, null);
      }

      if (backup.hadActiveModelKey) {
        setKey(STORAGE_KEYS.ACTIVE_MODEL, backup.activeModelId ?? "");
      } else if (currentLs.get(STORAGE_KEYS.ACTIVE_PROVIDER) === MAGPIE_PROVIDER_ID) {
        setKey(STORAGE_KEYS.ACTIVE_MODEL, null);
      }

      const curProviderMap = safeParseJson(currentLs.get(STORAGE_KEYS.AGENT_PROVIDER_MAP), {});
      const nextProviderMap =
        curProviderMap && typeof curProviderMap === "object" && !Array.isArray(curProviderMap)
          ? { ...curProviderMap }
          : {};
      if (backup.cattyProvider) {
        nextProviderMap[CATTY_AGENT_KEY] = backup.cattyProvider;
      } else {
        delete nextProviderMap[CATTY_AGENT_KEY];
      }
      if (backup.hadAgentProviderMapKey || Object.keys(nextProviderMap).length > 0) {
        setKey(STORAGE_KEYS.AGENT_PROVIDER_MAP, JSON.stringify(nextProviderMap));
      } else {
        setKey(STORAGE_KEYS.AGENT_PROVIDER_MAP, null);
      }

      const curModelMap = safeParseJson(currentLs.get(STORAGE_KEYS.AGENT_MODEL_MAP), {});
      const nextModelMap =
        curModelMap && typeof curModelMap === "object" && !Array.isArray(curModelMap)
          ? { ...curModelMap }
          : {};
      if (backup.cattyModel) {
        nextModelMap[CATTY_AGENT_KEY] = backup.cattyModel;
      } else {
        delete nextModelMap[CATTY_AGENT_KEY];
      }
      if (backup.hadAgentModelMapKey || Object.keys(nextModelMap).length > 0) {
        setKey(STORAGE_KEYS.AGENT_MODEL_MAP, JSON.stringify(nextModelMap));
      } else {
        setKey(STORAGE_KEYS.AGENT_MODEL_MAP, null);
      }

      const curThinkingMap = safeParseJson(currentLs.get(STORAGE_KEYS.AGENT_THINKING_MAP), {});
      const nextThinkingMap =
        curThinkingMap && typeof curThinkingMap === "object" && !Array.isArray(curThinkingMap)
          ? { ...curThinkingMap }
          : {};
      if (backup.cattyThinking) {
        nextThinkingMap[CATTY_AGENT_KEY] = backup.cattyThinking;
      } else {
        delete nextThinkingMap[CATTY_AGENT_KEY];
      }
      if (backup.hadAgentThinkingMapKey) {
        setKey(STORAGE_KEYS.AGENT_THINKING_MAP, JSON.stringify(nextThinkingMap));
      } else if (
        Object.keys(nextThinkingMap).length === 0 &&
        currentLs.has(STORAGE_KEYS.AGENT_THINKING_MAP)
      ) {
        setKey(STORAGE_KEYS.AGENT_THINKING_MAP, null);
      }
    } else {
      // 无备份但存在残留 Magpie 引用时的安全清理
      if (currentLs.get(STORAGE_KEYS.ACTIVE_PROVIDER) === MAGPIE_PROVIDER_ID) {
        setKey(STORAGE_KEYS.ACTIVE_PROVIDER, "");
        setKey(STORAGE_KEYS.ACTIVE_MODEL, "");
      }
    }
  }

  if (changedKeys.size === 0) {
    if (!connected && fs.existsSync(backupPath)) {
      try {
        fs.unlinkSync(backupPath);
      } catch {}
    }
    return {
      status: "noop",
      reason: "LevelDB already up to date",
      model: connected ? agentState.model : null,
      effort: connected ? normalizedEffort : null,
    };
  }

  const ops = [];
  for (const [key, value] of changedKeys.entries()) {
    const encodedKey = encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, key);
    if (value === null) {
      ops.push({ type: "del", key: encodedKey });
    } else {
      ops.push({
        type: "put",
        key: encodedKey,
        value: encodeChromiumLocalStorageValue(value),
      });
    }
  }

  // 同步更新 Chromium META:app://netcatty 元数据
  const metaKey = Buffer.from(`META:${NETCATTY_ORIGIN}`, "utf8");
  const metaVal = encodeChromiumMetaValue(estimateOriginStorageBytes(nextLs));
  ops.push({ type: "put", key: metaKey, value: metaVal });

  const writeResult = appendWriteBatchToLevelDb(dbDir, ops);

  if (!connected && fs.existsSync(backupPath)) {
    try {
      fs.unlinkSync(backupPath);
    } catch {}
  }

  return {
    status: connected ? "synced" : "restored",
    changedKeys: Array.from(changedKeys.keys()),
    written: writeResult.written,
    model: connected ? agentState.model : null,
    effort: connected ? normalizedEffort : null,
  };
}

// Magpie Agent 声明文件（运行于 Magpie 的 moejs 沙盒中，仅导入本地无 Node API 的模块）
import {
  DEFAULT_BRIDGE_PORT,
  resolveAgentConfigPath,
  resolveBridgeSkillsPath,
  resolveBridgeStateDir,
} from "./platform.js";

// 原创极简终端猫耳风格图标（MIT）
const ICON =
  "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2064%2064%22%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2214%22%20fill%3D%22%230b2545%22%2F%3E%3Cpath%20d%3D%22M15%2026l3-11%209%206h10l9-6%203%2011v18a8%208%200%200%201-8%208H23a8%208%200%200%201-8-8V26z%22%20fill%3D%22%23f8fafc%22%2F%3E%3Cpath%20d%3D%22M23%2033l5%204-5%204m9%200h9%22%20fill%3D%22none%22%20stroke%3D%22%230b2545%22%20stroke-width%3D%223.4%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3C%2Fsvg%3E";

const bridgeStateDir = resolveBridgeStateDir();
const agentConfigPath = resolveAgentConfigPath();
const bridgeSkillsPath = resolveBridgeSkillsPath();

export const agent = {
  id: "netcatty",
  name: "Netcatty",
  aliases: ["catty"],
  icon: ICON,
  dir: bridgeStateDir,
  config: agentConfigPath,
  format: "json",
  model: "model",
  effort: true,
  ua: ["netcatty", "netcatty-magpie-agent"],
  library: {
    skills: bridgeSkillsPath,
  },
  notice:
    `首次接入时若 Netcatty 正在运行，请退出并重新打开 Netcatty 一次，插件会自动将 Magpie Provider 写入其配置；也可在 Netcatty AI 设置中添加 Custom (OpenAI) 供应商，Base URL 填 http://127.0.0.1:${DEFAULT_BRIDGE_PORT}/v1、API Key 填 magpie-netcatty-bridge。接入完成后，在 Magpie 中切换模型或思考程度（Effort）均实时热生效，无需重启 Netcatty。`,
};

function isPositiveInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// 接入 Magpie 时将网关信息、当前选中模型与完整模型清单写入 magpie-agent.json
// 断开连接时 Magpie 会自动清理这些键，随后 Bun 运行时会自动无损还原 Netcatty LevelDB
export function connect({ gateway, model, models } = {}) {
  const modelList = Array.isArray(models)
    ? models
        .filter((item) => item && typeof item.id === "string" && item.id.trim())
        .map((item) => ({
          id: item.id,
          name: item.name || item.id,
          ...(isPositiveInt(item.context) ? { context: item.context } : {}),
          ...(isPositiveInt(item.output) ? { output: item.output } : {}),
          ...(Array.isArray(item.efforts) && item.efforts.length > 0
            ? { efforts: item.efforts }
            : {}),
        }))
    : [];

  return {
    enabled: true,
    gatewayUrl: gateway?.url ?? null,
    gatewayV1: gateway?.v1 ?? null,
    apiKey: gateway?.key ?? null,
    reasoningEffort: null,
    selected: model
      ? {
          id: model.id ?? null,
          name: model.name ?? model.id ?? null,
          ...(isPositiveInt(model.context) ? { context: model.context } : {}),
          ...(isPositiveInt(model.output) ? { output: model.output } : {}),
          ...(Array.isArray(model.efforts) && model.efforts.length > 0
            ? { efforts: model.efforts }
            : {}),
          ...(Array.isArray(model.native_endpoints) && model.native_endpoints.length > 0
            ? { nativeEndpoints: model.native_endpoints }
            : {}),
        }
      : null,
    models: modelList,
  };
}

// 仅在未接入 Magpie 时返回用户记录的自有模型
export function own({ config, model } = {}) {
  const isMagpieManaged =
    config?.enabled === true ||
    (typeof config?.apiKey === "string" && config.apiKey.startsWith("magpie-"));
  if (isMagpieManaged) return [];

  const current = typeof model === "string" ? model.trim() : "";
  if (!current) return [];
  return [{ value: current, model: current }];
}

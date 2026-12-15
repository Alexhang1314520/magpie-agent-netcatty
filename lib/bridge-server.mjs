// 轻量级本地 Loopback HTTP 桥接服务（仅监听 127.0.0.1）
// 核心作用：解决 Electron Chromium LevelDB 运行期间锁定的问题。
// 一旦 Netcatty 配置了指向本桥接的 Magpie Provider，用户在 Magpie 中切换任意模型或思考程度（effort）
// 都会毫秒级热生效，Netcatty 无需重启！

import http from "node:http";
import fs from "node:fs";
import { DEFAULT_BRIDGE_PORT } from "../platform.js";
import { extractGatewayInfo, isAgentConnected, readAgentStateFile } from "./netcatty-sync.mjs";

const STRIP_UPSTREAM_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
]);

function jsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function readRequestBody(req, maxBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// 根据配置改写转发给 Magpie 网关的 JSON 请求体（模型智能热切 + 思考程度接管）
export function rewriteGatewayRequestBody(rawText, pathname, state, options = {}) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return rawText;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return rawText;
  }

  // followMagpieModel 支持三种模式：
  // - true（默认智能热切）：若请求的是占位名、未知模型，或上次同步进 Netcatty 的旧模型，自动热切为 Magpie 当前模型；
  //   若用户在 Netcatty 聊天框的模型下拉框里手动挑选了 Magpie 列表中的其他模型，则尊重用户在 Netcatty 里的当次选择。
  // - "strict"：强制所有请求统一走 Magpie 当前选中的模型。
  // - false：仅对占位名或未知模型回退到 Magpie 当前模型，其余按客户端所选发送。
  const followMode = options.followMagpieModel;
  const followMagpieEffort = options.followMagpieEffort !== false;
  const lastSyncedModel =
    typeof options.lastSyncedModel === "string" ? options.lastSyncedModel.trim() : "";

  const requestedModel = typeof parsed.model === "string" ? parsed.model.trim() : "";
  const isAliasModel =
    !requestedModel ||
    requestedModel === "magpie" ||
    requestedModel === "magpie/auto" ||
    requestedModel === "auto";

  const knownModelIds = new Set(
    Array.isArray(state.models)
      ? state.models.map((m) => m?.id).filter((id) => typeof id === "string" && id.length > 0)
      : [],
  );
  if (typeof state.model === "string" && state.model.trim()) {
    knownModelIds.add(state.model.trim());
  }

  const userPickedDifferentModelInNetcatty =
    !isAliasModel &&
    knownModelIds.has(requestedModel) &&
    requestedModel !== state.model &&
    (lastSyncedModel ? requestedModel !== lastSyncedModel : followMode === false);

  if (
    followMode === "strict" ||
    isAliasModel ||
    !knownModelIds.has(requestedModel) ||
    (followMode !== false && !userPickedDifferentModelInNetcatty)
  ) {
    parsed.model = state.model;
  }

  // 当启用跟随 Magpie 思考程度时，移除客户端残留的 reasoning_effort / thinking 参数，
  // 交由 Magpie 网关按用户在 Magpie 中选定的 Netcatty effort 统一注入与转换。
  if (followMagpieEffort) {
    if ("reasoning_effort" in parsed) {
      delete parsed.reasoning_effort;
    }
    if (pathname.endsWith("/responses") && parsed.reasoning && typeof parsed.reasoning === "object") {
      const nextReasoning = { ...parsed.reasoning };
      delete nextReasoning.effort;
      if (Object.keys(nextReasoning).length === 0) {
        delete parsed.reasoning;
      } else {
        parsed.reasoning = nextReasoning;
      }
    }
    if (pathname.endsWith("/messages")) {
      if ("thinking" in parsed) delete parsed.thinking;
      if (parsed.output_config && typeof parsed.output_config === "object" && "effort" in parsed.output_config) {
        const nextOut = { ...parsed.output_config };
        delete nextOut.effort;
        if (Object.keys(nextOut).length === 0) delete parsed.output_config;
        else parsed.output_config = nextOut;
      }
    }
  }

  return JSON.stringify(parsed);
}

// 构造返回给 Netcatty 模型发现接口（GET /v1/models）的模型列表
export function buildModelsListPayload(state) {
  const seen = new Set();
  const data = [];

  const pushModel = (entry) => {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) return;
    const id = entry.id.trim();
    if (seen.has(id)) return;
    seen.add(id);
    data.push({
      id,
      object: "model",
      created: 0,
      owned_by: "magpie",
      name: entry.name || id,
      ...(typeof entry.context === "number" && entry.context > 0
        ? { context_window: entry.context, context_length: entry.context }
        : {}),
      ...(typeof entry.output === "number" && entry.output > 0
        ? { max_output_tokens: entry.output }
        : {}),
    });
  };

  // 将当前 Magpie 选中的模型排在首位
  if (typeof state?.model === "string" && state.model.trim()) {
    pushModel({
      id: state.model.trim(),
      name: state.selected?.name || state.model.trim(),
      context: state.selected?.context,
      output: state.selected?.output,
    });
  }

  if (Array.isArray(state?.models)) {
    for (const item of state.models) {
      pushModel(item);
    }
  }

  return { object: "list", data };
}

export function createNetcattyBridgeServer({
  configPath,
  port = DEFAULT_BRIDGE_PORT,
  getOptions = () => ({}),
  getSyncStatus = () => ({ status: "idle" }),
  getEffort = () => null,
  version = "0.1.0",
  log = () => {},
}) {
  // 按 mtime 缓存状态文件，避免高频请求重复读取磁盘
  let cachedSig = "";
  let cachedState = null;

  function loadState() {
    try {
      const stat = fs.statSync(configPath);
      const sig = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      if (sig === cachedSig) return cachedState;
      cachedState = readAgentStateFile(configPath);
      cachedSig = sig;
      return cachedState;
    } catch {
      cachedSig = "";
      cachedState = null;
      return null;
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "*",
      });
      res.end();
      return;
    }

    const state = loadState();
    const connected = isAgentConnected(state);
    const gateway = connected ? extractGatewayInfo(state) : null;

    if (method === "GET" && (pathname === "/health" || pathname === "/v1/health")) {
      const sync = getSyncStatus();
      jsonResponse(res, 200, {
        ok: true,
        plugin: "magpie-agent-netcatty",
        version,
        connected,
        model: connected ? state.model : null,
        effort: connected ? getEffort() : null,
        modelsCount: connected && Array.isArray(state.models) ? state.models.length : 0,
        gateway: gateway ? gateway.v1 : null,
        sync,
      });
      return;
    }

    if (method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
      if (!connected) {
        jsonResponse(res, 503, {
          error: {
            message:
              "Netcatty is currently disconnected in Magpie. Enable Netcatty and pick a model in Magpie to resume.",
            type: "magpie_disconnected",
          },
        });
        return;
      }
      jsonResponse(res, 200, buildModelsListPayload(state));
      return;
    }

    if (!connected || !gateway) {
      jsonResponse(res, 503, {
        error: {
          message:
            "Netcatty is not connected to Magpie. Open Magpie → Agents → Netcatty to select a model and reasoning effort.",
          type: "magpie_disconnected",
        },
      });
      return;
    }

    // 计算转发到 Magpie 网关的目标 URL
    const gatewayRoot = String(gateway.url || gateway.v1.replace(/\/v1\/?$/, "")).replace(/\/+$/, "");
    const targetPath = pathname.startsWith("/v1/") ? pathname : `/v1${pathname.startsWith("/") ? "" : "/"}${pathname}`;
    const targetUrl = `${gatewayRoot}${targetPath}${reqUrl.search}`;

    const ac = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const sync = getSyncStatus();
      const options = {
        ...(getOptions() || {}),
        lastSyncedModel: sync?.syncedModel || null,
      };
      const headers = new Headers();

      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (
          lower === "host" ||
          lower === "content-length" ||
          lower === "connection" ||
          lower === "authorization" ||
          lower === "x-api-key"
        ) {
          continue;
        }
        headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }

      // 使用 Magpie 为 netcatty 签发的专属网关 key，确保用量归属与 effort 自动生效
      headers.set("authorization", `Bearer ${gateway.key}`);
      if (targetPath.startsWith("/v1/messages")) {
        headers.set("x-api-key", gateway.key);
      }
      headers.set("user-agent", `netcatty-magpie-agent/${version}`);

      let bodyToSend;
      if (method !== "GET" && method !== "HEAD") {
        const rawBuf = await readRequestBody(req);
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        if (contentType.includes("application/json") && rawBuf.length > 0) {
          bodyToSend = rewriteGatewayRequestBody(
            rawBuf.toString("utf8"),
            targetPath,
            state,
            options,
          );
        } else if (rawBuf.length > 0) {
          bodyToSend = rawBuf;
        }
      }

      const upstream = await fetch(targetUrl, {
        method,
        headers,
        body: bodyToSend,
        signal: ac.signal,
      });

      const outHeaders = {};
      upstream.headers.forEach((value, key) => {
        if (!STRIP_UPSTREAM_RESPONSE_HEADERS.has(key.toLowerCase())) {
          outHeaders[key] = value;
        }
      });

      res.writeHead(upstream.status, outHeaders);

      if (!upstream.body) {
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.writableEnded) {
            const ok = res.write(Buffer.from(value));
            if (!ok) {
              await new Promise((resolve) => res.once("drain", resolve));
            }
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {}
      }

      if (!res.writableEnded) res.end();
    } catch (err) {
      if (ac.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      log(`bridge forward error: ${err?.message || err}`);
      if (!res.headersSent) {
        jsonResponse(res, 502, {
          error: {
            message: `Failed to reach Magpie gateway (${gateway.v1}): ${err?.message || err}`,
            type: "magpie_gateway_error",
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        server,
        port: boundPort,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

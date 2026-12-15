// Netcatty LevelDB 同步/还原 与 本地热切桥接服务集成测试
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createSyntheticLevelDb } from "./leveldb.test.mjs";
import {
  encodeChromiumLocalStorageKey,
  encodeChromiumLocalStorageValue,
  extractOriginLocalStorage,
  readLevelDbSnapshot,
} from "../lib/leveldb.mjs";
import {
  STORAGE_KEYS,
  syncNetcattyLevelDb,
} from "../lib/netcatty-sync.mjs";
import {
  createNetcattyBridgeServer,
  rewriteGatewayRequestBody,
} from "../lib/bridge-server.mjs";
import { MAGPIE_PROVIDER_ID, NETCATTY_ORIGIN } from "../platform.js";

describe("Netcatty LevelDB sync & restoration", () => {
  test("injects Magpie provider, preserves existing hosts/providers, and restores cleanly on disconnect", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nc-sync-test-"));
    try {
      const dbDir = path.join(tmp, "Local Storage", "leveldb");
      const existingProviders = [
        {
          id: "user-openai",
          providerId: "openai",
          name: "My OpenAI",
          apiKey: "enc:v1:secret-stays-untouched",
          defaultModel: "gpt-4o",
          enabled: true,
        },
      ];

      createSyntheticLevelDb(dbDir, [
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, "netcatty_hosts_v1"),
          value: encodeChromiumLocalStorageValue('[{"id":"h1","label":"prod-server"}]'),
        },
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, STORAGE_KEYS.PROVIDERS),
          value: encodeChromiumLocalStorageValue(JSON.stringify(existingProviders)),
        },
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, STORAGE_KEYS.ACTIVE_PROVIDER),
          value: encodeChromiumLocalStorageValue("user-openai"),
        },
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, STORAGE_KEYS.ACTIVE_MODEL),
          value: encodeChromiumLocalStorageValue("gpt-4o"),
        },
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, STORAGE_KEYS.AGENT_PROVIDER_MAP),
          value: encodeChromiumLocalStorageValue(
            JSON.stringify({ catty: "user-openai", claude: "user-anthropic" }),
          ),
        },
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, STORAGE_KEYS.AGENT_MODEL_MAP),
          value: encodeChromiumLocalStorageValue(
            JSON.stringify({ catty: "gpt-4o", claude: "claude-sonnet-4-6" }),
          ),
        },
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, STORAGE_KEYS.AGENT_THINKING_MAP),
          value: encodeChromiumLocalStorageValue(JSON.stringify({ catty: "low" })),
        },
      ]);

      // 1. 首次同步接入 Magpie
      const state1 = {
        enabled: true,
        model: "anthropic/claude-sonnet-4-6",
        gatewayV1: "http://127.0.0.1:3425/v1",
        gatewayUrl: "http://127.0.0.1:3425",
        apiKey: "magpie-netcatty-key-1",
        selected: { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6", context: 200000 },
        models: [
          { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6", context: 200000 },
          { id: "openai/gpt-5.4", name: "GPT-5.4", context: 400000 },
        ],
      };

      const res1 = syncNetcattyLevelDb({
        userDataDir: tmp,
        agentState: state1,
        effort: "max",
        bridgePort: 3428,
        skipLockCheck: true,
      });
      expect(res1.status).toBe("synced");
      expect(res1.effort).toBe("max");

      const ls1 = extractOriginLocalStorage(readLevelDbSnapshot(dbDir), NETCATTY_ORIGIN);
      expect(ls1.get("netcatty_hosts_v1")).toBe('[{"id":"h1","label":"prod-server"}]');
      expect(ls1.get(STORAGE_KEYS.ACTIVE_PROVIDER)).toBe(MAGPIE_PROVIDER_ID);
      expect(ls1.get(STORAGE_KEYS.ACTIVE_MODEL)).toBe("anthropic/claude-sonnet-4-6");

      const providers1 = JSON.parse(ls1.get(STORAGE_KEYS.PROVIDERS));
      expect(providers1.length).toBe(2);
      expect(providers1.find((p) => p.id === "user-openai")?.apiKey).toBe(
        "enc:v1:secret-stays-untouched",
      );
      const magpieProv = providers1.find((p) => p.id === MAGPIE_PROVIDER_ID);
      expect(magpieProv.baseURL).toBe("http://127.0.0.1:3428/v1");
      expect(magpieProv.style).toBe("openai");
      expect(magpieProv.openaiApi).toBe("chat");
      expect(magpieProv.defaultModel).toBe("anthropic/claude-sonnet-4-6");
      expect(magpieProv.contextWindow).toBe(200000);
      expect(magpieProv.iconDataUrl).toContain("data:image/svg+xml");
      expect(magpieProv.advancedParams).toEqual({ reasoningEffort: "max" });

      // 其他外部 agent 配置保留，catty 已切换至 magpie，且同步显示 Magpie 的 effort
      expect(JSON.parse(ls1.get(STORAGE_KEYS.AGENT_PROVIDER_MAP))).toEqual({
        catty: MAGPIE_PROVIDER_ID,
        claude: "user-anthropic",
      });
      expect(JSON.parse(ls1.get(STORAGE_KEYS.AGENT_MODEL_MAP))).toEqual({
        catty: "anthropic/claude-sonnet-4-6",
        claude: "claude-sonnet-4-6",
      });
      expect(JSON.parse(ls1.get(STORAGE_KEYS.AGENT_THINKING_MAP))).toEqual({ catty: "max" });

      // 2. 幂等校验：再次用相同状态与相同 effort 同步应返回 noop
      const resNoop = syncNetcattyLevelDb({
        userDataDir: tmp,
        agentState: state1,
        effort: "max",
        bridgePort: 3428,
        skipLockCheck: true,
      });
      expect(resNoop.status).toBe("noop");

      // 3. 断开连接，验证精确还原
      const resRestore = syncNetcattyLevelDb({
        userDataDir: tmp,
        agentState: null,
        bridgePort: 3428,
        skipLockCheck: true,
      });
      expect(resRestore.status).toBe("restored");

      const ls2 = extractOriginLocalStorage(readLevelDbSnapshot(dbDir), NETCATTY_ORIGIN);
      expect(JSON.parse(ls2.get(STORAGE_KEYS.PROVIDERS))).toEqual(existingProviders);
      expect(ls2.get(STORAGE_KEYS.ACTIVE_PROVIDER)).toBe("user-openai");
      expect(ls2.get(STORAGE_KEYS.ACTIVE_MODEL)).toBe("gpt-4o");
      expect(JSON.parse(ls2.get(STORAGE_KEYS.AGENT_PROVIDER_MAP))).toEqual({
        catty: "user-openai",
        claude: "user-anthropic",
      });
      expect(JSON.parse(ls2.get(STORAGE_KEYS.AGENT_MODEL_MAP))).toEqual({
        catty: "gpt-4o",
        claude: "claude-sonnet-4-6",
      });
      expect(JSON.parse(ls2.get(STORAGE_KEYS.AGENT_THINKING_MAP))).toEqual({ catty: "low" });
      expect(fs.existsSync(path.join(tmp, "magpie-netcatty-backup.json"))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Local hot-swap bridge server", () => {
  test("hot-swaps model & strips client reasoning_effort without restart, streams SSE", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nc-bridge-test-"));
    const configPath = path.join(tmp, "magpie-agent.json");
    const received = [];

    // 启动模拟 Magpie 网关
    const mockGateway = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        received.push({
          url: req.url,
          auth: req.headers.authorization,
          body,
        });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ok:${body.model}` } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise((resolve) => mockGateway.listen(0, "127.0.0.1", resolve));
    const gwPort = mockGateway.address().port;

    const writeConfig = (model) => {
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          enabled: true,
          model,
          gatewayUrl: `http://127.0.0.1:${gwPort}`,
          gatewayV1: `http://127.0.0.1:${gwPort}/v1`,
          apiKey: "magpie-test-agent-key",
          selected: { id: model, name: model, context: 200000 },
          models: [
            { id: "provider/model-a", name: "Model A", context: 128000 },
            { id: "provider/model-b", name: "Model B", context: 400000 },
          ],
        }),
      );
    };

    writeConfig("provider/model-a");
    const bridge = await createNetcattyBridgeServer({
      configPath,
      port: 0,
      version: "0.1.0-test",
    });

    try {
      // 1. 验证 /v1/models
      const modelsRes = await fetch(`http://127.0.0.1:${bridge.port}/v1/models`);
      expect(modelsRes.status).toBe(200);
      const modelsJson = await modelsRes.json();
      expect(modelsJson.data[0].id).toBe("provider/model-a");
      expect(modelsJson.data[0].context_window).toBe(200000);

      // 2. 第一次对话：即便 Netcatty 发来旧 model 和 reasoning_effort，也应被改写为 model-a 并剥离 reasoning_effort
      const chat1 = await fetch(`http://127.0.0.1:${bridge.port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer magpie-netcatty-bridge",
        },
        body: JSON.stringify({
          model: "stale-model",
          reasoning_effort: "low",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      const text1 = await chat1.text();
      expect(text1).toContain("ok:provider/model-a");
      expect(received[0].auth).toBe("Bearer magpie-test-agent-key");
      expect(received[0].body.model).toBe("provider/model-a");
      expect(received[0].body.reasoning_effort).toBeUndefined();

      // 3. 热切换模型（不重启桥接服务，不重启 Netcatty）
      await new Promise((r) => setTimeout(r, 20));
      writeConfig("provider/model-b");

      const chat2 = await fetch(`http://127.0.0.1:${bridge.port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer magpie-netcatty-bridge",
        },
        body: JSON.stringify({
          model: "provider/model-a",
          stream: true,
          messages: [{ role: "user", content: "hi again" }],
        }),
      });
      const text2 = await chat2.text();
      expect(text2).toContain("ok:provider/model-b");
      expect(received[1].body.model).toBe("provider/model-b");

      // 4. 断开后应返回 503
      fs.writeFileSync(configPath, JSON.stringify({}));
      await new Promise((r) => setTimeout(r, 20));
      const chat3 = await fetch(`http://127.0.0.1:${bridge.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "provider/model-b", messages: [] }),
      });
      expect(chat3.status).toBe(503);
    } finally {
      await bridge.close();
      await new Promise((resolve) => mockGateway.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rewriteGatewayRequestBody honors explicit in-Netcatty model picks while hot-swapping synced defaults", () => {
    const state = {
      model: "openai/gpt-5.4",
      models: [
        { id: "openai/gpt-5.4" },
        { id: "anthropic/claude-opus-4-6" },
        { id: "deepseek/deepseek-v4" },
      ],
    };

    // 场景 1：Netcatty 发来的仍是上次同步进 LevelDB 的旧模型，但 Magpie 已热切到 gpt-5.4 -> 自动热切为 gpt-5.4
    const hotSwapped = JSON.parse(
      rewriteGatewayRequestBody(
        JSON.stringify({ model: "deepseek/deepseek-v4" }),
        "/v1/chat/completions",
        state,
        { followMagpieModel: true, lastSyncedModel: "deepseek/deepseek-v4" },
      ),
    );
    expect(hotSwapped.model).toBe("openai/gpt-5.4");

    // 场景 2：用户在 Netcatty 的模型下拉框里主动点了另一个 Magpie 模型 -> 尊重用户的当次选择
    const userPicked = JSON.parse(
      rewriteGatewayRequestBody(
        JSON.stringify({ model: "anthropic/claude-opus-4-6", reasoning_effort: "high" }),
        "/v1/chat/completions",
        state,
        { followMagpieModel: true, followMagpieEffort: false, lastSyncedModel: "deepseek/deepseek-v4" },
      ),
    );
    expect(userPicked.model).toBe("anthropic/claude-opus-4-6");
    expect(userPicked.reasoning_effort).toBe("high");

    // 场景 3：strict 模式强制统一走 Magpie 当前模型
    const strictMode = JSON.parse(
      rewriteGatewayRequestBody(
        JSON.stringify({ model: "anthropic/claude-opus-4-6" }),
        "/v1/chat/completions",
        state,
        { followMagpieModel: "strict", lastSyncedModel: "deepseek/deepseek-v4" },
      ),
    );
    expect(strictMode.model).toBe("openai/gpt-5.4");
  });
});

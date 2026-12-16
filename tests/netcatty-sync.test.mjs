// Netcatty LevelDB 同步、直连 Magpie 网关、思考程度映射与无损还原单元测试
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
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
  readMagpieAgentEffort,
  syncNetcattyLevelDb,
} from "../lib/netcatty-sync.mjs";
import { MAGPIE_PROVIDER_ID, NETCATTY_ORIGIN } from "../platform.js";

describe("Netcatty LevelDB direct-gateway sync & restoration", () => {
  test("injects Magpie custom provider pointing directly at Magpie gateway (e.g. 127.0.0.1:3425/v1), syncs effort, and restores cleanly", () => {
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

      // 1. 首次同步接入 Magpie（直连 3425 网关 + 同步 effort = max）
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
      expect(magpieProv.baseURL).toBe("http://127.0.0.1:3425/v1");
      expect(magpieProv.apiKey).toBe("magpie-netcatty-key-1");
      expect(magpieProv.style).toBe("openai");
      expect(magpieProv.openaiApi).toBe("chat");
      expect(magpieProv.defaultModel).toBe("anthropic/claude-sonnet-4-6");
      expect(magpieProv.contextWindow).toBe(200000);
      expect(magpieProv.iconDataUrl).toContain("data:image/svg+xml");
      expect(magpieProv.advancedParams).toEqual({ reasoningEffort: "max" });

      expect(JSON.parse(ls1.get(STORAGE_KEYS.AGENT_PROVIDER_MAP))).toEqual({
        catty: MAGPIE_PROVIDER_ID,
        claude: "user-anthropic",
      });
      expect(JSON.parse(ls1.get(STORAGE_KEYS.AGENT_MODEL_MAP))).toEqual({
        catty: "anthropic/claude-sonnet-4-6",
        claude: "claude-sonnet-4-6",
      });
      expect(JSON.parse(ls1.get(STORAGE_KEYS.AGENT_THINKING_MAP))).toEqual({ catty: "max" });

      // 2. 幂等校验
      const resNoop = syncNetcattyLevelDb({
        userDataDir: tmp,
        agentState: state1,
        effort: "max",
        skipLockCheck: true,
      });
      expect(resNoop.status).toBe("noop");

      // 3. 断开连接，验证精确还原
      const resRestore = syncNetcattyLevelDb({
        userDataDir: tmp,
        agentState: null,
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

  test("preserves Chromium 0x01 Latin-1 non-ASCII provider names (e.g. Café · 50×) across connect and disconnect", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nc-latin1-sync-"));
    try {
      const dbDir = path.join(tmp, "Local Storage", "leveldb");
      const existingProviders = [
        {
          id: "cafe-provider",
          providerId: "custom",
          name: "Café · 50×",
          apiKey: "enc:v1:opaque",
          defaultModel: "gpt-4o",
          enabled: true,
        },
      ];
      // 按 Chromium 实际行为，用 0x01 + Latin-1 字节存入 LevelDB
      const rawLatin1Providers = Buffer.concat([
        Buffer.from([0x01]),
        Buffer.from(JSON.stringify(existingProviders), "latin1"),
      ]);

      createSyntheticLevelDb(dbDir, [
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, STORAGE_KEYS.PROVIDERS),
          value: rawLatin1Providers,
        },
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(NETCATTY_ORIGIN, STORAGE_KEYS.ACTIVE_PROVIDER),
          value: encodeChromiumLocalStorageValue("cafe-provider"),
        },
      ]);

      const connectRes = syncNetcattyLevelDb({
        userDataDir: tmp,
        agentState: {
          enabled: true,
          model: "openai/gpt-5.4",
          gatewayV1: "http://127.0.0.1:3425/v1",
          gatewayUrl: "http://127.0.0.1:3425",
          apiKey: "magpie-netcatty-key",
        },
        skipLockCheck: true,
      });
      expect(connectRes.status).toBe("synced");

      const afterConnect = JSON.parse(
        extractOriginLocalStorage(readLevelDbSnapshot(dbDir), NETCATTY_ORIGIN).get(
          STORAGE_KEYS.PROVIDERS,
        ),
      );
      expect(afterConnect.find((p) => p.id === "cafe-provider")?.name).toBe("Café · 50×");

      const disconnectRes = syncNetcattyLevelDb({
        userDataDir: tmp,
        agentState: null,
        skipLockCheck: true,
      });
      expect(disconnectRes.status).toBe("restored");

      const afterDisconnect = JSON.parse(
        extractOriginLocalStorage(readLevelDbSnapshot(dbDir), NETCATTY_ORIGIN).get(
          STORAGE_KEYS.PROVIDERS,
        ),
      );
      expect(afterDisconnect).toEqual(existingProviders);
      expect(afterDisconnect[0].name).toBe("Café · 50×");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("readMagpieAgentEffort reads agentEfforts.netcatty from Magpie settings.json", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nc-effort-test-"));
    try {
      fs.writeFileSync(
        path.join(tmp, "settings.json"),
        JSON.stringify({ agentEfforts: { netcatty: "high" } }),
        "utf8",
      );
      expect(readMagpieAgentEffort(tmp, "netcatty")).toBe("high");
      expect(readMagpieAgentEffort(tmp, "other")).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

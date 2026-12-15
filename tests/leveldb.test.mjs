// LevelDB 纯 JS 读写器、Snappy、跨块 WAL 分片与 Chromium LocalStorage 编解码单元测试
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendWriteBatchToLevelDb,
  decodeChromiumLocalStorageValue,
  encodeChromiumLocalStorageKey,
  encodeChromiumLocalStorageValue,
  encodeWalAppendChunk,
  encodeWriteBatch,
  extractOriginLocalStorage,
  parseWriteBatch,
  readLevelDbLogRecords,
  readLevelDbSnapshot,
  snappyUncompress,
} from "../lib/leveldb.mjs";

// 构造一个最小合法的合成 LevelDB 目录（含 CURRENT、MANIFEST-000001 与 000003.log）
export function createSyntheticLevelDb(dbDir, initialEntries = []) {
  fs.mkdirSync(dbDir, { recursive: true });
  fs.writeFileSync(path.join(dbDir, "CURRENT"), "MANIFEST-000001\n", "utf8");

  // VersionEdit: kLogNumber=3 (tag 2), kNextFileNumber=4 (tag 3), kLastSequence=0 (tag 4)
  const versionEdit = Buffer.from([0x02, 0x03, 0x03, 0x04, 0x04, 0x00]);
  const manifestChunk = encodeWalAppendChunk(0, versionEdit);
  fs.writeFileSync(path.join(dbDir, "MANIFEST-000001"), manifestChunk);
  fs.writeFileSync(path.join(dbDir, "000003.log"), Buffer.alloc(0));

  if (initialEntries.length > 0) {
    appendWriteBatchToLevelDb(dbDir, initialEntries);
  }
}

describe("leveldb pure-JS implementation", () => {
  test("snappyUncompress decodes literal and overlapping copy runs", () => {
    // uncompressed len = 10 ("ababababab"): literal "ab" (len 2 -> tag (1<<2)|0 = 4), copy len 8 offset 2 (tag1: ((8-4)<<2)|1 = 17, offset=2)
    const compressed = Buffer.from([10, 0x04, 0x61, 0x62, 0x11, 0x02]);
    expect(snappyUncompress(compressed).toString("utf8")).toBe("ababababab");
  });

  test("Chromium LocalStorage encodes/decodes ASCII and CJK UTF-16LE cleanly", () => {
    const asciiVal = encodeChromiumLocalStorageValue("magpie-key-123");
    expect(asciiVal[0]).toBe(0x01);
    expect(decodeChromiumLocalStorageValue(asciiVal)).toBe("magpie-key-123");

    const cjkVal = encodeChromiumLocalStorageValue('{"name":"喜鹊 Magpie 🚀"}');
    expect(cjkVal[0]).toBe(0x00);
    expect(decodeChromiumLocalStorageValue(cjkVal)).toBe('{"name":"喜鹊 Magpie 🚀"}');
  });

  test("WAL append handles multi-block fragmented records (>32KB) and deletes", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nc-ldb-unit-"));
    try {
      const origin = "app://netcatty";
      const bigValue = "x".repeat(45000); // 超过单个 32KB block，触发 FIRST/MIDDLE/LAST
      createSyntheticLevelDb(tmp, [
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(origin, "keep_key"),
          value: encodeChromiumLocalStorageValue("original-host-data"),
        },
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(origin, "temp_key"),
          value: encodeChromiumLocalStorageValue("will-delete"),
        },
      ]);

      appendWriteBatchToLevelDb(tmp, [
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(origin, "big_key"),
          value: encodeChromiumLocalStorageValue(bigValue),
        },
        {
          type: "del",
          key: encodeChromiumLocalStorageKey(origin, "temp_key"),
        },
      ]);

      const snap = readLevelDbSnapshot(tmp);
      const ls = extractOriginLocalStorage(snap, origin);
      expect(ls.get("keep_key")).toBe("original-host-data");
      expect(ls.get("big_key")).toBe(bigValue);
      expect(ls.has("temp_key")).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("WriteBatch round-trips put and deletion operations", () => {
    const batch = encodeWriteBatch(42n, [
      { type: "put", key: Buffer.from("k1"), value: Buffer.from("v1") },
      { type: "del", key: Buffer.from("k2") },
    ]);
    const wal = encodeWalAppendChunk(0, batch);
    const records = readLevelDbLogRecords(wal);
    expect(records.length).toBe(1);

    const parsed = [];
    parseWriteBatch(records[0], (key, value, type, seq) => {
      parsed.push({
        key: key.toString("utf8"),
        value: value.toString("utf8"),
        type,
        seq: Number(seq),
      });
    });

    expect(parsed).toEqual([
      { key: "k1", value: "v1", type: 1, seq: 42 },
      { key: "k2", value: "", type: 0, seq: 43 },
    ]);
  });
});

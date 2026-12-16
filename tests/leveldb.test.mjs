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

  test("Chromium LocalStorage encodes/decodes ASCII, Latin-1 (<= U+00FF), and CJK UTF-16LE cleanly", () => {
    const asciiVal = encodeChromiumLocalStorageValue("magpie-key-123");
    expect(asciiVal[0]).toBe(0x01);
    expect(decodeChromiumLocalStorageValue(asciiVal)).toBe("magpie-key-123");

    // 复现 Chromium 对 <= U+00FF 非 ASCII 字符（é、·、×）的 0x01 + Latin-1 存储格式
    const latin1Raw = Buffer.concat([
      Buffer.from([0x01]),
      Buffer.from("Café · 50×", "latin1"),
    ]);
    expect(decodeChromiumLocalStorageValue(latin1Raw)).toBe("Café · 50×");
    const reEncoded = encodeChromiumLocalStorageValue("Café · 50×");
    expect(reEncoded[0]).toBe(0x01);
    expect(decodeChromiumLocalStorageValue(reEncoded)).toBe("Café · 50×");

    const cjkVal = encodeChromiumLocalStorageValue('{"name":"喜鹊 Magpie 🚀"}');
    expect(cjkVal[0]).toBe(0x00);
    expect(decodeChromiumLocalStorageValue(cjkVal)).toBe('{"name":"喜鹊 Magpie 🚀"}');
  });

  test("extractOriginLocalStorage decodes 0x01 Latin-1 keys without replacement characters", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nc-ldb-latin1-key-"));
    try {
      const origin = "app://netcatty";
      const latin1KeyBuf = Buffer.concat([
        Buffer.from(`_${origin}`, "utf8"),
        Buffer.from([0x00, 0x01]),
        Buffer.from("café_key_×", "latin1"),
      ]);
      const latin1ValBuf = Buffer.concat([
        Buffer.from([0x01]),
        Buffer.from("Café · 50×", "latin1"),
      ]);
      createSyntheticLevelDb(tmp, [{ type: "put", key: latin1KeyBuf, value: latin1ValBuf }]);

      const ls = extractOriginLocalStorage(readLevelDbSnapshot(tmp), origin);
      expect(ls.get("café_key_×")).toBe("Café · 50×");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("aborts safely if active WAL rotates or MANIFEST compacts between snapshot and append, then recovers on fresh snapshot", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nc-ldb-rotate-"));
    try {
      const origin = "app://netcatty";
      createSyntheticLevelDb(tmp, [
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(origin, "existing_key"),
          value: encodeChromiumLocalStorageValue("keep-me"),
        },
      ]);

      // 场景 1：快照后出现新的活跃 WAL（000004.log），写入必须中止且不触碰旧 000003.log
      const staleSnap1 = readLevelDbSnapshot(tmp);
      const oldLogSize = fs.statSync(path.join(tmp, "000003.log")).size;
      let err1 = null;
      try {
        appendWriteBatchToLevelDb(
          tmp,
          [
            {
              type: "put",
              key: encodeChromiumLocalStorageKey(origin, "new_key_1"),
              value: encodeChromiumLocalStorageValue("val1"),
            },
          ],
          {
            snapshot: staleSnap1,
            beforeAppend: () => {
              // 模拟 Netcatty 轮转出新 WAL 文件 000004.log
              fs.writeFileSync(path.join(tmp, "000004.log"), Buffer.alloc(0));
            },
          },
        );
      } catch (e) {
        err1 = e;
      }
      expect(err1?.code).toBe("LEVELDB_CONCURRENT_MUTATION");
      expect(fs.statSync(path.join(tmp, "000003.log")).size).toBe(oldLogSize);

      // 轮转后重新取快照再追加，应写入新的 000004.log 且数据完整可恢复
      const resAfterRotate = appendWriteBatchToLevelDb(tmp, [
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(origin, "new_key_1"),
          value: encodeChromiumLocalStorageValue("val1"),
        },
      ]);
      expect(path.basename(resAfterRotate.logPath)).toBe("000004.log");
      const lsAfterRotate = extractOriginLocalStorage(readLevelDbSnapshot(tmp), origin);
      expect(lsAfterRotate.get("existing_key")).toBe("keep-me");
      expect(lsAfterRotate.get("new_key_1")).toBe("val1");

      // 场景 2：快照后发生 compaction（CURRENT 切换至 MANIFEST-000005），写入必须中止
      const staleSnap2 = readLevelDbSnapshot(tmp);
      let err2 = null;
      try {
        appendWriteBatchToLevelDb(
          tmp,
          [
            {
              type: "put",
              key: encodeChromiumLocalStorageKey(origin, "new_key_2"),
              value: encodeChromiumLocalStorageValue("val2"),
            },
          ],
          {
            snapshot: staleSnap2,
            beforeAppend: () => {
              const nextVersionEdit = Buffer.from([0x02, 0x04, 0x03, 0x06, 0x04, 0x02]);
              fs.writeFileSync(
                path.join(tmp, "MANIFEST-000005"),
                encodeWalAppendChunk(0, nextVersionEdit),
              );
              fs.writeFileSync(path.join(tmp, "CURRENT"), "MANIFEST-000005\n", "utf8");
            },
          },
        );
      } catch (e) {
        err2 = e;
      }
      expect(err2?.code).toBe("LEVELDB_CONCURRENT_MUTATION");

      // 重新快照后安全写入并完整恢复
      appendWriteBatchToLevelDb(tmp, [
        {
          type: "put",
          key: encodeChromiumLocalStorageKey(origin, "new_key_2"),
          value: encodeChromiumLocalStorageValue("val2"),
        },
      ]);
      const lsAfterCompact = extractOriginLocalStorage(readLevelDbSnapshot(tmp), origin);
      expect(lsAfterCompact.get("new_key_1")).toBe("val1");
      expect(lsAfterCompact.get("new_key_2")).toBe("val2");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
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

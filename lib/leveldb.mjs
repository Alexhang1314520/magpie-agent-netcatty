// 纯 JS、零外部依赖的 Chromium LocalStorage LevelDB 读写器
// 支持：MANIFEST 解析、Snappy 解压、SSTable (.ldb/.sst) 读取、WAL (.log) 解析与安全追加写入。
// 绝不依赖任何 native addon 或 postinstall 脚本，可在 Bun / Node 中直接运行。

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const LEVELDB_BLOCK_SIZE = 32768;
const LEVELDB_HEADER_SIZE = 7;
const LEVELDB_FOOTER_SIZE = 48;
const LEVELDB_MAGIC = [0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb];

const RECORD_ZERO = 0;
const RECORD_FULL = 1;
const RECORD_FIRST = 2;
const RECORD_MIDDLE = 3;
const RECORD_LAST = 4;

const VALUE_TYPE_DELETION = 0;
const VALUE_TYPE_VALUE = 1;

// 预计算 CRC32C (Castagnoli) 查找表
const CRC32C_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) !== 0 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
  }
  CRC32C_TABLE[i] = c >>> 0;
}

export function crc32c(chunks) {
  let crc = 0xffffffff;
  const list = Array.isArray(chunks) ? chunks : [chunks];
  for (const buf of list) {
    for (let i = 0; i < buf.length; i++) {
      crc = CRC32C_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function maskCrc32c(crc) {
  return ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;
}

function readVarint32(buf, pos) {
  let result = 0;
  let shift = 0;
  while (pos < buf.length && shift < 35) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result >>> 0, pos];
    shift += 7;
  }
  throw new Error("Invalid varint32 in LevelDB data");
}

function readVarint64(buf, pos) {
  let result = 0n;
  let shift = 0n;
  while (pos < buf.length && shift < 70n) {
    const b = BigInt(buf[pos++]);
    result |= (b & 0x7fn) << shift;
    if ((b & 0x80n) === 0n) return [result, pos];
    shift += 7n;
  }
  throw new Error("Invalid varint64 in LevelDB data");
}

function encodeVarint32(value) {
  const out = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function encodeVarint64(value) {
  const out = [];
  let v = BigInt(value);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function readLengthPrefixedBytes(buf, pos) {
  const [len, next] = readVarint32(buf, pos);
  if (next + len > buf.length) {
    throw new Error("Truncated length-prefixed slice in LevelDB data");
  }
  return [buf.subarray(next, next + len), next + len];
}

// 纯 JS Snappy 解压（符合 Google Snappy 格式规范）
export function snappyUncompress(src) {
  let pos = 0;
  const [uncompressedLen, nextPos] = readVarint32(src, pos);
  pos = nextPos;
  const dst = Buffer.allocUnsafe(uncompressedLen);
  let outPos = 0;

  while (pos < src.length) {
    const tag = src[pos++];
    const tagType = tag & 0x03;

    if (tagType === 0) {
      // Literal
      let len = (tag >>> 2) + 1;
      if (len > 60) {
        const extraBytes = len - 60;
        len = 0;
        for (let i = 0; i < extraBytes; i++) {
          len |= src[pos++] << (8 * i);
        }
        len += 1;
      }
      src.copy(dst, outPos, pos, pos + len);
      pos += len;
      outPos += len;
    } else {
      // Copy
      let len;
      let offset;
      if (tagType === 1) {
        len = ((tag >>> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | src[pos++];
      } else if (tagType === 2) {
        len = (tag >>> 2) + 1;
        offset = src[pos] | (src[pos + 1] << 8);
        pos += 2;
      } else {
        len = (tag >>> 2) + 1;
        offset =
          (src[pos] |
            (src[pos + 1] << 8) |
            (src[pos + 2] << 16) |
            (src[pos + 3] << 24)) >>>
          0;
        pos += 4;
      }

      if (offset === 0 || offset > outPos) {
        throw new Error(`Invalid Snappy copy offset: ${offset} at outPos=${outPos}`);
      }
      // 逐字节复制以正确支持重叠拷贝（run-length 扩展）
      for (let i = 0; i < len; i++) {
        dst[outPos] = dst[outPos - offset];
        outPos++;
      }
    }
  }

  if (outPos !== uncompressedLen) {
    throw new Error(`Snappy size mismatch: expected ${uncompressedLen}, got ${outPos}`);
  }
  return dst;
}

// 读取 LevelDB WAL / MANIFEST 日志文件中的逻辑记录列表
export function readLevelDbLogRecords(buf) {
  const records = [];
  let offset = 0;
  let fragments = [];
  let inFragment = false;

  while (offset < buf.length) {
    const blockRem = LEVELDB_BLOCK_SIZE - (offset % LEVELDB_BLOCK_SIZE);
    if (blockRem < LEVELDB_HEADER_SIZE) {
      offset += blockRem;
      continue;
    }
    if (offset + LEVELDB_HEADER_SIZE > buf.length) break;

    const storedCrc = buf.readUInt32LE(offset);
    const length = buf.readUInt16LE(offset + 4);
    const type = buf[offset + 6];
    const dataStart = offset + LEVELDB_HEADER_SIZE;
    const dataEnd = dataStart + length;

    // 遇到全零填充或文件尾部截断即安全停止
    if (type === RECORD_ZERO && length === 0 && storedCrc === 0) {
      offset += blockRem;
      continue;
    }
    if (dataEnd > buf.length || length > blockRem - LEVELDB_HEADER_SIZE) {
      break;
    }

    const payload = buf.subarray(dataStart, dataEnd);
    const expectedCrc = maskCrc32c(crc32c([Buffer.from([type]), payload]));
    if (storedCrc !== expectedCrc) {
      // 尾部未刷盘的半条记录在 LevelDB 恢复中会被忽略
      break;
    }

    offset = dataEnd;

    if (type === RECORD_FULL) {
      inFragment = false;
      fragments = [];
      records.push(Buffer.from(payload));
    } else if (type === RECORD_FIRST) {
      inFragment = true;
      fragments = [Buffer.from(payload)];
    } else if (type === RECORD_MIDDLE) {
      if (inFragment) fragments.push(Buffer.from(payload));
    } else if (type === RECORD_LAST) {
      if (inFragment) {
        fragments.push(Buffer.from(payload));
        records.push(Buffer.concat(fragments));
      }
      inFragment = false;
      fragments = [];
    }
  }

  return records;
}

// 解析 MANIFEST 文件，获取当前活跃 SSTable 列表、最新 WAL 编号与序列号
export function parseManifest(buf) {
  const records = readLevelDbLogRecords(buf);
  let logNumber = 0;
  let prevLogNumber = 0;
  let nextFileNumber = 0;
  let lastSequence = 0n;
  const liveFiles = new Map(); // fileNumber -> { level, fileNumber, fileSize }

  for (const rec of records) {
    let pos = 0;
    while (pos < rec.length) {
      const [tag, nextPos] = readVarint32(rec, pos);
      pos = nextPos;
      switch (tag) {
        case 1: {
          // kComparator
          [, pos] = readLengthPrefixedBytes(rec, pos);
          break;
        }
        case 2: {
          // kLogNumber
          const [v, p] = readVarint64(rec, pos);
          logNumber = Number(v);
          pos = p;
          break;
        }
        case 3: {
          // kNextFileNumber
          const [v, p] = readVarint64(rec, pos);
          nextFileNumber = Number(v);
          pos = p;
          break;
        }
        case 4: {
          // kLastSequence
          const [v, p] = readVarint64(rec, pos);
          lastSequence = v;
          pos = p;
          break;
        }
        case 5: {
          // kCompactPointer: level + internalKey
          [, pos] = readVarint32(rec, pos);
          [, pos] = readLengthPrefixedBytes(rec, pos);
          break;
        }
        case 6: {
          // kDeletedFile: level + fileNumber
          [, pos] = readVarint32(rec, pos);
          const [fileNum, p] = readVarint64(rec, pos);
          liveFiles.delete(Number(fileNum));
          pos = p;
          break;
        }
        case 7: {
          // kNewFile: level + fileNumber + fileSize + smallest + largest
          const [level, p1] = readVarint32(rec, pos);
          const [fileNum, p2] = readVarint64(rec, p1);
          const [fileSize, p3] = readVarint64(rec, p2);
          const [, p4] = readLengthPrefixedBytes(rec, p3);
          const [, p5] = readLengthPrefixedBytes(rec, p4);
          liveFiles.set(Number(fileNum), {
            level,
            fileNumber: Number(fileNum),
            fileSize: Number(fileSize),
          });
          pos = p5;
          break;
        }
        case 9: {
          // kPrevLogNumber
          const [v, p] = readVarint64(rec, pos);
          prevLogNumber = Number(v);
          pos = p;
          break;
        }
        default:
          // 遇到未知扩展 tag 时停止解析当前 VersionEdit
          pos = rec.length;
          break;
      }
    }
  }

  return {
    logNumber,
    prevLogNumber,
    nextFileNumber,
    lastSequence,
    liveFiles: Array.from(liveFiles.values()),
  };
}

function decodeBlock(fileBuf, offset, size) {
  const raw = fileBuf.subarray(offset, offset + size);
  const compressionType = fileBuf[offset + size];
  if (compressionType === 0) return raw;
  if (compressionType === 1) return snappyUncompress(raw);
  throw new Error(`Unsupported LevelDB compression type: ${compressionType}`);
}

function iterateBlockEntries(blockBuf, onEntry) {
  if (blockBuf.length < 4) return;
  const numRestarts = blockBuf.readUInt32LE(blockBuf.length - 4);
  const entriesEnd = blockBuf.length - 4 - numRestarts * 4;
  let pos = 0;
  let lastKey = Buffer.alloc(0);

  while (pos < entriesEnd) {
    const [shared, p1] = readVarint32(blockBuf, pos);
    const [nonShared, p2] = readVarint32(blockBuf, p1);
    const [valLen, p3] = readVarint32(blockBuf, p2);
    const keyDelta = blockBuf.subarray(p3, p3 + nonShared);
    const value = blockBuf.subarray(p3 + nonShared, p3 + nonShared + valLen);
    pos = p3 + nonShared + valLen;

    const fullKey =
      shared === 0
        ? Buffer.from(keyDelta)
        : Buffer.concat([lastKey.subarray(0, shared), keyDelta]);
    lastKey = fullKey;
    onEntry(fullKey, Buffer.from(value));
  }
}

// 解析 SSTable (.ldb / .sst) 中的全部 InternalKey 条目
export function readSstEntries(fileBuf, onRecord) {
  if (fileBuf.length < LEVELDB_FOOTER_SIZE) return;
  const footerStart = fileBuf.length - LEVELDB_FOOTER_SIZE;
  for (let i = 0; i < 8; i++) {
    if (fileBuf[fileBuf.length - 8 + i] !== LEVELDB_MAGIC[i]) {
      throw new Error("Invalid LevelDB SSTable magic number");
    }
  }

  // 解析 Footer 中的 metaindex_handle 与 index_handle
  let pos = footerStart;
  [, pos] = readVarint64(fileBuf, pos); // metaindex offset
  [, pos] = readVarint64(fileBuf, pos); // metaindex size
  const [indexOffset, p1] = readVarint64(fileBuf, pos);
  const [indexSize] = readVarint64(fileBuf, p1);

  const indexBlock = decodeBlock(fileBuf, Number(indexOffset), Number(indexSize));
  const dataBlockHandles = [];

  iterateBlockEntries(indexBlock, (_key, val) => {
    const [blkOffset, q1] = readVarint64(val, 0);
    const [blkSize] = readVarint64(val, q1);
    dataBlockHandles.push({ offset: Number(blkOffset), size: Number(blkSize) });
  });

  for (const handle of dataBlockHandles) {
    const dataBlock = decodeBlock(fileBuf, handle.offset, handle.size);
    iterateBlockEntries(dataBlock, (internalKey, value) => {
      if (internalKey.length < 8) return;
      const userKey = internalKey.subarray(0, internalKey.length - 8);
      const trailer = internalKey.readBigUInt64LE(internalKey.length - 8);
      const type = Number(trailer & 0xffn);
      const seq = trailer >> 8n;
      onRecord(userKey, value, type, seq);
    });
  }
}

// 解析 WAL WriteBatch 中的操作记录
export function parseWriteBatch(buf, onRecord) {
  if (buf.length < 12) return;
  let seq = buf.readBigUInt64LE(0);
  const count = buf.readUInt32LE(8);
  let pos = 12;

  for (let i = 0; i < count && pos < buf.length; i++) {
    const type = buf[pos++];
    if (type === VALUE_TYPE_VALUE) {
      const [key, p1] = readLengthPrefixedBytes(buf, pos);
      const [val, p2] = readLengthPrefixedBytes(buf, p1);
      pos = p2;
      onRecord(Buffer.from(key), Buffer.from(val), VALUE_TYPE_VALUE, seq);
    } else if (type === VALUE_TYPE_DELETION) {
      const [key, p1] = readLengthPrefixedBytes(buf, pos);
      pos = p1;
      onRecord(Buffer.from(key), Buffer.alloc(0), VALUE_TYPE_DELETION, seq);
    } else {
      break;
    }
    seq += 1n;
  }
}

function formatFileNumber(num, ext) {
  return `${String(num).padStart(6, "0")}.${ext}`;
}

// 读取整个 LevelDB 的最新键值快照（返回 entries Map<hexKey, { key, value, seq }> 与元信息）
export function readLevelDbSnapshot(dbDir) {
  const currentPath = path.join(dbDir, "CURRENT");
  if (!fs.existsSync(currentPath)) {
    throw new Error(`LevelDB CURRENT file not found in ${dbDir}`);
  }
  const manifestName = fs.readFileSync(currentPath, "utf8").trim();
  if (!manifestName) {
    throw new Error(`LevelDB CURRENT file is empty in ${dbDir}`);
  }
  const manifestPath = path.join(dbDir, manifestName);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`LevelDB MANIFEST not found: ${manifestPath}`);
  }
  const manifestStat = fs.statSync(manifestPath);

  const manifest = parseManifest(fs.readFileSync(manifestPath));
  let maxSeq = manifest.lastSequence;
  const state = new Map(); // base64(userKey) -> { key: Buffer, value: Buffer | null, seq: bigint }

  const applyRecord = (userKey, value, type, seq) => {
    if (seq > maxSeq) maxSeq = seq;
    const mapKey = userKey.toString("base64");
    const existing = state.get(mapKey);
    if (existing && existing.seq >= seq) return;
    state.set(mapKey, {
      key: userKey,
      value: type === VALUE_TYPE_VALUE ? value : null,
      seq,
    });
  };

  // 1. 读取 MANIFEST 中列出的活跃 SSTable (.ldb / .sst)
  for (const file of manifest.liveFiles) {
    const ldbPath = path.join(dbDir, formatFileNumber(file.fileNumber, "ldb"));
    const sstPath = path.join(dbDir, formatFileNumber(file.fileNumber, "sst"));
    const target = fs.existsSync(ldbPath) ? ldbPath : fs.existsSync(sstPath) ? sstPath : null;
    if (!target) continue;
    readSstEntries(fs.readFileSync(target), applyRecord);
  }

  // 2. 读取相关 WAL (.log) 文件（编号 >= logNumber 或等于 prevLogNumber，按编号升序回放）
  const files = fs.readdirSync(dbDir);
  const logNumbers = files
    .map((name) => {
      const m = /^(\d+)\.log$/.exec(name);
      return m ? Number.parseInt(m[1], 10) : null;
    })
    .filter((n) => n !== null && (n >= manifest.logNumber || (manifest.prevLogNumber > 0 && n === manifest.prevLogNumber)))
    .sort((a, b) => a - b);

  for (const num of logNumbers) {
    const logPath = path.join(dbDir, formatFileNumber(num, "log"));
    if (!fs.existsSync(logPath)) continue;
    const records = readLevelDbLogRecords(fs.readFileSync(logPath));
    for (const rec of records) {
      parseWriteBatch(rec, applyRecord);
    }
  }

  // 确定要追加写入的活跃 WAL 文件编号
  const activeLogNumber =
    logNumbers.length > 0 ? logNumbers[logNumbers.length - 1] : manifest.logNumber;

  const entries = new Map();
  for (const [k, item] of state.entries()) {
    if (item.value !== null) {
      entries.set(k, item);
    }
  }

  const activeLogPath = path.join(dbDir, formatFileNumber(activeLogNumber, "log"));
  const activeLogStat = fs.existsSync(activeLogPath) ? fs.statSync(activeLogPath) : null;

  return {
    manifestName,
    manifestPath,
    manifestMtimeMs: manifestStat.mtimeMs,
    manifestSize: manifestStat.size,
    manifest,
    activeLogNumber,
    activeLogPath,
    activeLogSize: activeLogStat ? activeLogStat.size : 0,
    activeLogIno: activeLogStat ? activeLogStat.ino : null,
    maxSeq,
    entries,
  };
}

// 构造一条标准 LevelDB WriteBatch
export function encodeWriteBatch(startSeq, ops) {
  const parts = [];
  const header = Buffer.allocUnsafe(12);
  header.writeBigUInt64LE(BigInt(startSeq), 0);
  header.writeUInt32LE(ops.length >>> 0, 8);
  parts.push(header);

  for (const op of ops) {
    if (op.type === "put") {
      parts.push(Buffer.from([VALUE_TYPE_VALUE]));
      parts.push(encodeVarint32(op.key.length));
      parts.push(op.key);
      parts.push(encodeVarint32(op.value.length));
      parts.push(op.value);
    } else if (op.type === "del") {
      parts.push(Buffer.from([VALUE_TYPE_DELETION]));
      parts.push(encodeVarint32(op.key.length));
      parts.push(op.key);
    } else {
      throw new Error(`Unknown WriteBatch op type: ${op.type}`);
    }
  }

  return Buffer.concat(parts);
}

// 将一条 WriteBatch 编码为按 LevelDB 32KB block 对齐的 WAL 字节流
export function encodeWalAppendChunk(existingFileSize, payload) {
  const out = [];
  let cursor = existingFileSize;
  let offset = 0;
  let first = true;

  do {
    const blockRem = LEVELDB_BLOCK_SIZE - (cursor % LEVELDB_BLOCK_SIZE);
    if (blockRem < LEVELDB_HEADER_SIZE) {
      out.push(Buffer.alloc(blockRem, 0));
      cursor += blockRem;
      continue;
    }

    const avail = blockRem - LEVELDB_HEADER_SIZE;
    const remaining = payload.length - offset;
    const fragLen = Math.min(avail, remaining);
    const isEnd = offset + fragLen === payload.length;

    let type;
    if (first && isEnd) type = RECORD_FULL;
    else if (first) type = RECORD_FIRST;
    else if (isEnd) type = RECORD_LAST;
    else type = RECORD_MIDDLE;

    const fragment = payload.subarray(offset, offset + fragLen);
    const crc = maskCrc32c(crc32c([Buffer.from([type]), fragment]));
    const header = Buffer.allocUnsafe(LEVELDB_HEADER_SIZE);
    header.writeUInt32LE(crc, 0);
    header.writeUInt16LE(fragLen, 4);
    header[6] = type;

    out.push(header, fragment);
    cursor += LEVELDB_HEADER_SIZE + fragLen;
    offset += fragLen;
    first = false;
  } while (offset < payload.length);

  return Buffer.concat(out);
}

// 验证在快照与写入之间 LevelDB 是否发生了压缩（compaction）或活跃 WAL 轮转
export function assertLevelDbSnapshotFresh(dbDir, snapshot, userDataDir = null) {
  if (userDataDir) {
    const quickLock = checkQuickLevelDbLock(userDataDir);
    if (quickLock.locked) {
      throw Object.assign(new Error(`LevelDB became locked before append: ${quickLock.reason}`), {
        code: "LEVELDB_CONCURRENT_MUTATION",
      });
    }
  }

  const currentPath = path.join(dbDir, "CURRENT");
  const currentManifest = fs.existsSync(currentPath)
    ? fs.readFileSync(currentPath, "utf8").trim()
    : "";
  if (currentManifest !== snapshot.manifestName) {
    throw Object.assign(
      new Error(`LevelDB CURRENT rotated from ${snapshot.manifestName} to ${currentManifest}`),
      { code: "LEVELDB_CONCURRENT_MUTATION" },
    );
  }

  const manifestStat = fs.statSync(snapshot.manifestPath);
  if (
    manifestStat.size !== snapshot.manifestSize ||
    manifestStat.mtimeMs !== snapshot.manifestMtimeMs
  ) {
    throw Object.assign(new Error("LevelDB MANIFEST changed between snapshot and append"), {
      code: "LEVELDB_CONCURRENT_MUTATION",
    });
  }

  const files = fs.readdirSync(dbDir);
  let latestLogNumber = snapshot.manifest.logNumber;
  for (const name of files) {
    const m = /^(\d+)\.log$/.exec(name);
    if (m) {
      const num = Number.parseInt(m[1], 10);
      if (num > latestLogNumber) latestLogNumber = num;
    }
  }
  if (latestLogNumber !== snapshot.activeLogNumber) {
    throw Object.assign(
      new Error(
        `LevelDB active WAL rotated from ${snapshot.activeLogNumber} to ${latestLogNumber}`,
      ),
      { code: "LEVELDB_CONCURRENT_MUTATION" },
    );
  }

  const logExists = fs.existsSync(snapshot.activeLogPath);
  const currentLogStat = logExists ? fs.statSync(snapshot.activeLogPath) : null;
  const currentLogSize = currentLogStat ? currentLogStat.size : 0;
  if (currentLogSize !== snapshot.activeLogSize) {
    throw Object.assign(
      new Error(
        `LevelDB active WAL size changed from ${snapshot.activeLogSize} to ${currentLogSize}`,
      ),
      { code: "LEVELDB_CONCURRENT_MUTATION" },
    );
  }
  if (snapshot.activeLogIno !== null && currentLogStat && currentLogStat.ino !== snapshot.activeLogIno) {
    throw Object.assign(new Error("LevelDB active WAL inode changed between snapshot and append"), {
      code: "LEVELDB_CONCURRENT_MUTATION",
    });
  }
}

// 向活跃 WAL (.log) 文件原子追加 WriteBatch（支持传入已有快照并在写入前二次校验未发生 compaction / WAL 轮转）
export function appendWriteBatchToLevelDb(dbDir, ops, options = {}) {
  if (!Array.isArray(ops) || ops.length === 0) return { written: 0 };

  const snapshot = options.snapshot || readLevelDbSnapshot(dbDir);
  if (typeof options.beforeAppend === "function") {
    options.beforeAppend(snapshot);
  }
  assertLevelDbSnapshotFresh(dbDir, snapshot, options.userDataDir || null);

  const logPath = snapshot.activeLogPath;
  const existingSize = snapshot.activeLogSize;
  const startSeq = snapshot.maxSeq + 1n;
  const batch = encodeWriteBatch(startSeq, ops);
  const chunk = encodeWalAppendChunk(existingSize, batch);

  const fd = fs.openSync(logPath, "a");
  try {
    fs.writeSync(fd, chunk, 0, chunk.length, null);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  return {
    written: ops.length,
    logPath,
    startSeq,
    endSeq: startSeq + BigInt(ops.length) - 1n,
  };
}

// ── Chromium LocalStorage 编解码工具 ──

export function encodeChromiumLocalStorageKey(origin, key) {
  return Buffer.concat([
    Buffer.from(`_${origin}`, "utf8"),
    Buffer.from([0x00, 0x01]),
    Buffer.from(key, "utf8"),
  ]);
}

export function decodeChromiumLocalStorageValue(buf) {
  if (!buf || buf.length === 0) return "";
  const encoding = buf[0];
  const body = buf.subarray(1);
  if (encoding === 0x00) {
    // UTF-16LE
    return body.toString("utf16le");
  }
  if (encoding === 0x01) {
    // Chromium 对所有字符均 <= U+00FF 的字符串使用 0x01 + Latin-1（ISO-8859-1）字节存储
    return body.toString("latin1");
  }
  return buf.toString("utf8");
}

export function encodeChromiumLocalStorageValue(str) {
  const text = String(str ?? "");
  // 与 Chromium 保持一致：若全部字符均 <= U+00FF，使用 0x01 + Latin-1 单字节格式；否则使用 0x00 + UTF-16LE
  let isLatin1 = true;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0xff) {
      isLatin1 = false;
      break;
    }
  }
  if (isLatin1) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(text, "latin1")]);
  }
  return Buffer.concat([Buffer.from([0x00]), Buffer.from(text, "utf16le")]);
}

// 编码 Chromium LocalStorage META:<origin> 的 protobuf（field 1: last_modified_micros, field 2: size_bytes）
export function encodeChromiumMetaValue(sizeBytes, nowMs = Date.now()) {
  // Chromium timestamp: microseconds since 1601-01-01 UTC
  const EPOCH_DIFF_MICROS = 11644473600000000n;
  const lastModified = BigInt(Math.floor(nowMs)) * 1000n + EPOCH_DIFF_MICROS;
  return Buffer.concat([
    Buffer.from([0x08]), // field 1, varint
    encodeVarint64(lastModified),
    Buffer.from([0x10]), // field 2, varint
    encodeVarint64(BigInt(Math.max(0, Math.floor(sizeBytes)))),
  ]);
}

// 从 LevelDB 快照中提取指定 origin 下的所有 LocalStorage 键值对
export function extractOriginLocalStorage(snapshot, origin) {
  const prefix = Buffer.concat([Buffer.from(`_${origin}`, "utf8"), Buffer.from([0x00])]);
  const map = new Map();

  for (const item of snapshot.entries.values()) {
    const keyBuf = item.key;
    if (keyBuf.length <= prefix.length) continue;
    if (!keyBuf.subarray(0, prefix.length).equals(prefix)) continue;

    const rest = keyBuf.subarray(prefix.length);
    const keyEncoding = rest[0];
    const keyName =
      keyEncoding === 0x00
        ? rest.subarray(1).toString("utf16le")
        : keyEncoding === 0x01
          ? rest.subarray(1).toString("latin1")
          : rest.toString("utf8");

    map.set(keyName, decodeChromiumLocalStorageValue(item.value));
  }

  return map;
}

// 检查进程 PID 是否存活
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 说明进程存在但无权发信号
    return err?.code === "EPERM";
  }
}

// 轻量快速锁检测（纯文件系统/信号检查，不启动子进程）
export function checkQuickLevelDbLock(userDataDir) {
  // 1. 检查 Chromium SingletonLock（macOS / Linux）
  const singletonLock = path.join(userDataDir, "SingletonLock");
  try {
    const target = fs.readlinkSync(singletonLock);
    const match = /-(\d+)$/.exec(target);
    if (match) {
      const pid = Number.parseInt(match[1], 10);
      if (isPidAlive(pid)) {
        return { locked: true, reason: `SingletonLock held by PID ${pid}` };
      }
    }
  } catch {
    // SingletonLock 不存在或不是符号链接，继续后续检查
  }

  // 2. Windows 上直接尝试独占打开 LevelDB LOCK 文件
  const lockFile = path.join(userDataDir, "Local Storage", "leveldb", "LOCK");
  if (process.platform === "win32" && fs.existsSync(lockFile)) {
    try {
      const fd = fs.openSync(lockFile, "r+");
      fs.closeSync(fd);
    } catch (err) {
      if (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES") {
        return { locked: true, reason: `LevelDB LOCK busy (${err.code})` };
      }
    }
  }

  return { locked: false, reason: null };
}

// 异步多重安全检测：判断 Netcatty 是否正在运行或持有 LevelDB 锁（绝不阻塞共享插件宿主事件循环）
export async function isNetcattyRunningOrLockedAsync(userDataDir) {
  const quick = checkQuickLevelDbLock(userDataDir);
  if (quick.locked) return quick;

  // 异步进程名兜底检查（防止 SingletonLock 路径差异或便携版运行中）
  try {
    if (process.platform === "darwin" || process.platform === "linux") {
      const pattern =
        process.platform === "darwin"
          ? "Netcatty\\.app/Contents/MacOS/Netcatty"
          : "(^|/)netcatty(\\s|$)";
      const { stdout } = await execFileAsync("pgrep", ["-f", pattern], {
        encoding: "utf8",
        timeout: 1500,
      });
      const pids = String(stdout || "")
        .split(/\r?\n/)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
      if (pids.length > 0) {
        return { locked: true, reason: `Netcatty process active (PID ${pids[0]})` };
      }
    } else if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "tasklist",
        ["/FI", "IMAGENAME eq Netcatty.exe", "/NH"],
        {
          encoding: "utf8",
          timeout: 1500,
        },
      );
      if (/Netcatty\.exe/i.test(String(stdout || ""))) {
        return { locked: true, reason: "Netcatty.exe process active" };
      }
    }
  } catch {
    // pgrep 返回非 0 表示未找到匹配进程，安全忽略
  }

  return { locked: false, reason: null };
}

// 保留同步别名供仅需快速锁检测的调用方使用（不再同步阻塞 spawn 外部进程）
export function isNetcattyRunningOrLocked(userDataDir) {
  return checkQuickLevelDbLock(userDataDir);
}

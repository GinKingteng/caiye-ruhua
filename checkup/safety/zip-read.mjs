/**
 * 安全 zip 解包（纯 Node zlib，无外部依赖）
 *
 * 只读 central directory，不信任任何声明尺寸；解压时用 maxOutputLength 硬限长。
 * 所有拒绝都以 AppError（带 code）抛出：
 *   E_ZIP_BAD        结构损坏（EOCD / 中央目录 / local header / 截断）
 *   E_ZIP_CORRUPT    解压失败 / 尺寸不符 / CRC 不匹配
 *   E_ZIP_UNSAFE     越界或不安全条目（detail.reason: zip-slip|abs-path|traversal|bad-name|symlink|case-collision）
 *   E_ZIP_ENCRYPTED  加密条目
 *   E_ZIP_UNSUPPORTED 非 stored/deflate
 *   E_ZIP_TOO_MANY   条目数超限
 *   E_ZIP_TOO_BIG    单条目解压超限
 *   E_ZIP_BOMB       总解压量超限或压缩比异常
 *
 * 导出：
 *   readZipEntries(buffer, opts?) -> Map<string, Buffer>（默认）或 { entries:[{name,data,size}] }（opts.asObject）
 *   readZip(buffer, opts?)        -> 同 readZipEntries
 *   isZipBuffer(buffer)           -> boolean
 *   stripSingleRoot(entries)      -> 若所有条目共享单一顶层目录则剥离该前缀
 *   ZIP_DEFAULTS                  -> 默认限制
 */

import { inflateRawSync } from 'node:zlib';
import { fail, isAppError } from '../errors.mjs';

export const ZIP_DEFAULTS = Object.freeze({
  maxEntries: 20000,
  maxTotalBytes: 500 * 1024 * 1024,
  maxEntryBytes: 50 * 1024 * 1024,
  maxRatio: 500,
  ratioMinBytes: 10 * 1024 * 1024,
  maxDepth: 12,
  filterJunk: true,
});

const SIG_LOCAL = 0x04034b50;
const SIG_CD = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function isZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) return false;
  if (buf.length < 4) return false;
  const sig = buf[0] | (buf[1] << 8) | (buf[2] << 16) | (buf[3] << 24);
  return sig === SIG_LOCAL || sig === SIG_EOCD || sig === 0x08074b50;
}

function asBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  throw fail('E_ZIP_BAD', { message: 'zip 输入不是 Buffer/Uint8Array/ArrayBuffer' });
}

/** 过滤垃圾条目：__MACOSX/、.DS_Store、._* AppleDouble */
function isJunkName(name) {
  if (name.startsWith('__MACOSX/')) return true;
  const base = name.slice(name.lastIndexOf('/') + 1);
  return base === '.DS_Store' || base.startsWith('._');
}

/** 校验条目名称；返回 { kind: 'ok'|'skip-dir'|'junk', normalized } 或抛出 E_ZIP_UNSAFE */
function validateEntryName(rawName, limits) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw fail('E_ZIP_UNSAFE', { reason: 'bad-name', name: rawName });
  }
  // 控制字符 / NUL
  if (/[\u0000-\u001f\u007f]/.test(rawName)) {
    throw fail('E_ZIP_UNSAFE', { reason: 'bad-name', name: rawName });
  }
  // 绝对路径
  if (rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/.test(rawName)) {
    throw fail('E_ZIP_UNSAFE', { reason: 'abs-path', name: rawName });
  }
  const normalized = rawName.replace(/\\/g, '/');
  const isDir = normalized.endsWith('/');
  const body = isDir ? normalized.slice(0, -1) : normalized;
  if (!body) throw fail('E_ZIP_UNSAFE', { reason: 'bad-name', name: rawName });
  const segments = body.split('/');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '') {
      // 空段（如 a//b）
      throw fail('E_ZIP_UNSAFE', { reason: 'bad-name', name: rawName });
    }
    if (seg === '.') {
      throw fail('E_ZIP_UNSAFE', { reason: 'bad-name', name: rawName });
    }
    if (seg === '..') {
      // 以 ../ 开头（典型 zip-slip）记为 zip-slip，其余 .. 段记为 traversal
      const reason = i === 0 ? 'zip-slip' : 'traversal';
      throw fail('E_ZIP_UNSAFE', { reason, name: rawName });
    }
  }
  if (segments.length > limits.maxDepth) {
    throw fail('E_ZIP_UNSAFE', { reason: 'bad-name', name: rawName, detail: { depth: segments.length, maxDepth: limits.maxDepth } });
  }
  return { kind: isDir ? 'skip-dir' : 'ok', normalized };
}

function readExtraZip64(extra, need) {
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = extra.readUInt16LE(p);
    const size = extra.readUInt16LE(p + 2);
    const start = p + 4;
    if (start + size > extra.length) break;
    if (id === 0x0001) {
      let q = start;
      const end = start + size;
      const out = {};
      if (need.uncompressed && q + 8 <= end) { out.uncompressed = Number(extra.readBigUInt64LE(q)); q += 8; }
      if (need.compressed && q + 8 <= end) { out.compressed = Number(extra.readBigUInt64LE(q)); q += 8; }
      if (need.offset && q + 8 <= end) { out.offset = Number(extra.readBigUInt64LE(q)); q += 8; }
      return out;
    }
    p = start + size;
  }
  return null;
}

function findEocd(buf) {
  const min = 22;
  if (buf.length < min) throw fail('E_ZIP_BAD', { message: '文件太短，不是完整 zip' });
  const maxBack = Math.min(buf.length, 65557);
  const start = buf.length - maxBack;
  const firstPossible = buf.length - min;
  for (let i = firstPossible; i >= start; i--) {
    if (buf.readUInt32LE(i) !== SIG_EOCD) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buf.length) return i;
  }
  // 宽松回退：有些 zip 末尾有多余字节，取最后一个签名
  for (let i = firstPossible; i >= start; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  throw fail('E_ZIP_BAD', { message: '找不到 EOCD（压缩包结束记录）' });
}

function readEndRecords(buf) {
  const eocdOffset = findEocd(buf);
  let diskNo = buf.readUInt16LE(eocdOffset + 4);
  let cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  let entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  let totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  // zip64：EOCD 之前 20 字节可能有 zip64 EOCD locator
  let zip64 = null;
  if (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === SIG_ZIP64_LOCATOR) {
    const locatorOffset = eocdOffset - 20;
    const z64OffsetBig = buf.readBigUInt64LE(locatorOffset + 8);
    const z64Offset = Number(z64OffsetBig);
    if (!Number.isSafeInteger(z64Offset) || z64Offset + 56 > buf.length || z64Offset < 0) {
      throw fail('E_ZIP_BAD', { message: 'zip64 EOCD 偏移越界' });
    }
    if (buf.readUInt32LE(z64Offset) !== SIG_ZIP64_EOCD) {
      throw fail('E_ZIP_BAD', { message: 'zip64 EOCD 签名不匹配' });
    }
    zip64 = {
      diskNo: buf.readUInt32LE(z64Offset + 16),
      cdStartDisk: buf.readUInt32LE(z64Offset + 20),
      entriesOnDisk: Number(buf.readBigUInt64LE(z64Offset + 24)),
      totalEntries: Number(buf.readBigUInt64LE(z64Offset + 32)),
      cdSize: Number(buf.readBigUInt64LE(z64Offset + 40)),
      cdOffset: Number(buf.readBigUInt64LE(z64Offset + 48)),
    };
  }

  const sentinel16 = v => v === 0xffff;
  const sentinel32 = v => v === 0xffffffff;
  const needsZip64 = sentinel16(entriesOnDisk) || sentinel16(totalEntries) || sentinel32(cdSize) || sentinel32(cdOffset);
  if (needsZip64 && !zip64) {
    throw fail('E_ZIP_BAD', { message: '中央目录使用 zip64 哨兵值但缺少 zip64 EOCD' });
  }
  if (zip64) {
    if (sentinel16(totalEntries)) totalEntries = zip64.totalEntries;
    if (sentinel16(entriesOnDisk)) entriesOnDisk = zip64.entriesOnDisk;
    if (sentinel32(cdSize)) cdSize = zip64.cdSize;
    if (sentinel32(cdOffset)) cdOffset = zip64.cdOffset;
    if (diskNo === 0xffff) diskNo = zip64.diskNo;
    if (cdStartDisk === 0xffff) cdStartDisk = zip64.cdStartDisk;
  }
  if (diskNo !== 0 || cdStartDisk !== 0) {
    throw fail('E_ZIP_BAD', { message: '不支持分卷 zip' });
  }
  if (entriesOnDisk !== totalEntries) {
    throw fail('E_ZIP_BAD', { message: '分卷/中央目录条目数不一致' });
  }
  if (!Number.isSafeInteger(cdOffset) || !Number.isSafeInteger(cdSize) || cdOffset < 0 || cdOffset + cdSize > buf.length) {
    throw fail('E_ZIP_BAD', { message: '中央目录偏移越界' });
  }
  return { totalEntries, cdSize, cdOffset, eocdOffset, zip64 };
}

function parseCentralDirectory(buf, end, limits) {
  const { totalEntries, cdOffset, cdSize } = end;
  // 先按 EOCD 声明数量上限保护，避免恶意大数字循环
  if (totalEntries > limits.maxEntries * 2 + 1000) {
    // 仍先解析过滤垃圾条目后再判，但避免天文数字
    if (totalEntries > 5_000_000) throw fail('E_ZIP_TOO_MANY', { max: limits.maxEntries, count: totalEntries });
  }
  const entries = [];
  let p = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let count = 0;
  while (p < cdEnd) {
    if (p + 46 > buf.length) throw fail('E_ZIP_BAD', { message: '中央目录条目截断' });
    const sig = buf.readUInt32LE(p);
    if (sig !== SIG_CD) throw fail('E_ZIP_BAD', { message: `中央目录签名错误 @${p}` });
    const versionMadeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    let compSize = buf.readUInt32LE(p + 20);
    let uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const diskStart = buf.readUInt16LE(p + 34);
    const externalAttrs = buf.readUInt32LE(p + 38);
    let localOffset = buf.readUInt32LE(p + 42);
    const headerEnd = p + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > buf.length) throw fail('E_ZIP_BAD', { message: '中央目录条目字段越界' });
    const nameBuf = buf.subarray(p + 46, p + 46 + nameLen);
    const extra = buf.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    const rawName = nameBuf.toString('utf8');

    // zip64 extra
    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      const z = readExtraZip64(extra, {
        uncompressed: uncompSize === 0xffffffff,
        compressed: compSize === 0xffffffff,
        offset: localOffset === 0xffffffff,
      });
      if (!z) throw fail('E_ZIP_BAD', { message: `条目 ${rawName} 缺少 zip64 扩展字段` });
      if (z.uncompressed !== undefined) uncompSize = z.uncompressed;
      if (z.compressed !== undefined) compSize = z.compressed;
      if (z.offset !== undefined) localOffset = z.offset;
    }
    if (diskStart !== 0 && diskStart !== 0xffff) throw fail('E_ZIP_BAD', { message: '不支持分卷 zip 条目' });

    const { kind, normalized } = validateEntryName(rawName, limits);
    entries.push({
      rawName,
      name: normalized,
      kind,
      versionMadeBy,
      flags,
      method,
      crc,
      compSize,
      uncompSize,
      externalAttrs,
      localOffset,
    });
    p = headerEnd;
    count++;
    if (count > totalEntries + 1000 && count > limits.maxEntries + 1000) break;
  }
  if (count !== totalEntries) {
    throw fail('E_ZIP_BAD', { message: `中央目录条目数不一致：声明 ${totalEntries}，实际 ${count}` });
  }
  return entries;
}

function pickLimits(opts) {
  const src = opts && typeof opts === 'object' ? opts : {};
  const l = src.limits && typeof src.limits === 'object' ? src.limits : {};
  const out = { ...ZIP_DEFAULTS, ...l };
  for (const key of ['maxEntries', 'maxTotalBytes', 'maxEntryBytes', 'maxRatio', 'ratioMinBytes', 'maxDepth', 'filterJunk']) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return out;
}

export function readZipEntries(input, opts = {}) {
  const buf = asBuffer(input);
  if (!isZipBuffer(buf)) throw fail('E_ZIP_BAD', { message: '不是有效的 zip（缺少 PK 签名）' });
  const limits = pickLimits(opts);
  const end = readEndRecords(buf);
  const rawEntries = parseCentralDirectory(buf, end, limits);

  // 过滤目录 / 垃圾条目
  const kept = [];
  const seenLower = new Map();
  for (const e of rawEntries) {
    if (e.kind === 'skip-dir') continue;
    if (limits.filterJunk && isJunkName(e.name)) continue;
    kept.push(e);
  }
  if (kept.length > limits.maxEntries) {
    throw fail('E_ZIP_TOO_MANY', { max: limits.maxEntries, count: kept.length });
  }

  // 逐条安全校验（越界/类型/加密/方法/大小）——在解压前尽量拒绝
  let declaredTotal = 0;
  for (const e of kept) {
    if (e.flags & 0x0001) throw fail('E_ZIP_ENCRYPTED', { name: e.name });
    // 非常规文件（unix 模式位）
    const hostOs = (e.versionMadeBy >> 8) & 0xff;
    const mode = (e.externalAttrs >>> 16) & 0xffff;
    if (hostOs === 3) {
      const fileType = mode & 0o170000;
      if (fileType === 0o120000) throw fail('E_ZIP_UNSAFE', { reason: 'symlink', name: e.name });
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
        throw fail('E_ZIP_UNSAFE', { reason: 'bad-name', name: e.name, fileType: fileType.toString(8) });
      }
    } else if (hostOs === 0) {
      // MS-DOS 目录位在 kind 已处理；保留位不构成 symlink
    }
    if (e.method !== 0 && e.method !== 8) {
      throw fail('E_ZIP_UNSUPPORTED', { name: e.name, method: e.method });
    }
    // 大小写不敏感冲突
    const lower = e.name.toLowerCase();
    if (seenLower.has(lower) && seenLower.get(lower) !== e.name) {
      throw fail('E_ZIP_UNSAFE', { reason: 'case-collision', name: e.name, conflictWith: seenLower.get(lower) });
    }
    seenLower.set(lower, e.name);
    if (e.uncompSize > limits.maxEntryBytes) {
      throw fail('E_ZIP_TOO_BIG', { name: e.name, maxBytes: limits.maxEntryBytes, size: e.uncompSize });
    }
    declaredTotal += e.uncompSize;
    if (declaredTotal > limits.maxTotalBytes) {
      throw fail('E_ZIP_BOMB', { totalBytes: declaredTotal, maxBytes: limits.maxTotalBytes });
    }
    if (e.compSize > 0 && e.uncompSize > limits.ratioMinBytes && e.uncompSize / e.compSize > limits.maxRatio) {
      throw fail('E_ZIP_BOMB', { name: e.name, ratio: Math.round(e.uncompSize / e.compSize), maxRatio: limits.maxRatio });
    }
  }

  // 解压
  const result = new Map();
  const outList = [];
  let totalOut = 0;
  for (const e of kept) {
    const localOffset = e.localOffset;
    if (localOffset + 30 > buf.length) throw fail('E_ZIP_BAD', { message: `条目 ${e.name} 的 local header 越界` });
    if (buf.readUInt32LE(localOffset) !== SIG_LOCAL) {
      throw fail('E_ZIP_BAD', { message: `条目 ${e.name} 的 local header 签名错误` });
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + e.compSize;
    if (dataStart < 0 || dataEnd > buf.length) throw fail('E_ZIP_BAD', { message: `条目 ${e.name} 数据区越界` });
    const compressed = buf.subarray(dataStart, dataEnd);
    const remaining = limits.maxTotalBytes - totalOut;
    const cap = Math.min(limits.maxEntryBytes, remaining);
    let data;
    if (e.method === 0) {
      if (e.compSize !== e.uncompSize && e.uncompSize !== 0) {
        throw fail('E_ZIP_CORRUPT', { name: e.name, message: 'stored 条目压缩/解压尺寸不一致' });
      }
      if (compressed.length > limits.maxEntryBytes) {
        throw fail('E_ZIP_TOO_BIG', { name: e.name, maxBytes: limits.maxEntryBytes });
      }
      if (totalOut + compressed.length > limits.maxTotalBytes) {
        throw fail('E_ZIP_BOMB', { totalBytes: totalOut + compressed.length, maxBytes: limits.maxTotalBytes });
      }
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, cap) });
      } catch (err) {
        if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger|buffer larger/i.test(String(err.message)))) {
          if (remaining <= limits.maxEntryBytes) {
            throw fail('E_ZIP_BOMB', { name: e.name, totalBytes: totalOut + cap, maxBytes: limits.maxTotalBytes });
          }
          throw fail('E_ZIP_TOO_BIG', { name: e.name, maxBytes: limits.maxEntryBytes });
        }
        throw fail('E_ZIP_CORRUPT', { name: e.name, message: `解压失败：${err?.message || err}` });
      }
    }
    totalOut += data.length;
    if (data.length > limits.maxEntryBytes) {
      throw fail('E_ZIP_TOO_BIG', { name: e.name, maxBytes: limits.maxEntryBytes });
    }
    if (totalOut > limits.maxTotalBytes) {
      throw fail('E_ZIP_BOMB', { totalBytes: totalOut, maxBytes: limits.maxTotalBytes });
    }
    if (e.uncompSize !== 0 && data.length !== e.uncompSize) {
      throw fail('E_ZIP_CORRUPT', { name: e.name, message: `解压尺寸 ${data.length} 与声明 ${e.uncompSize} 不一致` });
    }
    const actualCrc = crc32(data);
    if (actualCrc !== (e.crc >>> 0)) {
      throw fail('E_ZIP_CORRUPT', { name: e.name, message: `CRC32 校验失败（期望 ${e.crc}，实际 ${actualCrc}）` });
    }
    result.set(e.name, data);
    outList.push({ name: e.name, data, size: data.length });
  }

  if (opts && opts.asObject) return { entries: outList };
  return result;
}

export const readZip = readZipEntries;

/** 若所有条目共享同一个顶层目录，则剥离该前缀；返回同类型结构 */
export function stripSingleRoot(entries) {
  const isMap = entries instanceof Map;
  const names = isMap ? [...entries.keys()] : entries.map(e => e.name);
  if (!names.length) return entries;
  const first = names[0].split('/')[0];
  if (!first) return entries;
  const allShare = names.every(n => n.startsWith(`${first}/`) && n.length > first.length + 1);
  if (!allShare) return entries;
  if (isMap) {
    const out = new Map();
    for (const [name, data] of entries) out.set(name.slice(first.length + 1), data);
    return out;
  }
  return entries.map(e => ({ ...e, name: e.name.slice(first.length + 1) }));
}

export default { readZipEntries, readZip, isZipBuffer, stripSingleRoot, ZIP_DEFAULTS, crc32 };

/**
 * 裁页入画 · 原型体检 —— 无依赖 ZIP 写入/读取（供 docx 与 HTML 打包）
 *
 * writeZip(entries:[{name, data: Buffer|string, mtime?: Date, compress?: boolean}]) -> Buffer
 *   - CRC32（表驱动），每个条目取 deflate（raw, level 6）与 store 中更小者
 *   - UTF-8 文件名（general purpose bit 11），不写 zip64（上限 4GB/65535 条）
 * readZip(buf) -> Map<name, Buffer>（仅供测试/自检；只支持 store/deflate）
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? '');
  let c = 0xFFFFFFFF;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function toDosTime(mtime) {
  let d = mtime instanceof Date && !Number.isNaN(mtime.getTime()) ? mtime : new Date();
  if (d.getFullYear() < 1980) d = new Date(1980, 0, 1, 0, 0, 0);
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

function normalizeEntryName(name) {
  const s = String(name ?? '').replace(/\\/g, '/');
  if (!s || s.includes('\0') || s.startsWith('/') || s.split('/').includes('..')) {
    throw new Error(`writeZip: 非法条目名 ${JSON.stringify(name)}`);
  }
  return s;
}

export function writeZip(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) throw new Error('writeZip: entries 不能为空');
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of list) {
    const name = normalizeEntryName(e?.name);
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ''), 'utf8');
    let method = 0;
    let data = raw;
    if (e.compress !== false && raw.length > 0) {
      const def = deflateRawSync(raw, { level: 6 });
      if (def.length < raw.length) { method = 8; data = def; }
    }
    const crc = crc32(raw);
    const { time, date } = toDosTime(e.mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/** 读取 zip 用于测试/自检；返回 Map<name, Buffer>。只支持 store(0)/deflate(8)、非 zip64。 */
export function readZip(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let eocd = -1;
  for (let i = b.length - 22; i >= 0 && i >= b.length - 22 - 65535; i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('readZip: 找不到 EOCD');
  const count = b.readUInt16LE(eocd + 10);
  const cdSize = b.readUInt32LE(eocd + 12);
  const cdOffset = b.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > b.length) throw new Error('readZip: 中央目录越界');
  const out = new Map();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error('readZip: 中央目录签名错误');
    const method = b.readUInt16LE(p + 10);
    const crc = b.readUInt32LE(p + 16);
    const compSize = b.readUInt32LE(p + 20);
    const rawSize = b.readUInt32LE(p + 24);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    const localOffset = b.readUInt32LE(p + 42);
    const name = b.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (b.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('readZip: 本地文件头签名错误');
    const lNameLen = b.readUInt16LE(localOffset + 26);
    const lExtraLen = b.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const data = b.slice(dataStart, dataStart + compSize);
    let raw;
    if (method === 0) raw = Buffer.from(data);
    else if (method === 8) raw = inflateRawSync(data);
    else throw new Error(`readZip: 不支持的压缩方式 ${method}`);
    if (raw.length !== rawSize) throw new Error(`readZip: 大小不一致 ${name}`);
    if (crc32(raw) !== crc) throw new Error(`readZip: CRC 不一致 ${name}`);
    out.set(name, raw);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

export default { writeZip, readZip, crc32 };

/**
 * zip 安全解包单测：stored/deflate 往返、zip-slip、绝对路径、控制字符、
 * 大小写冲突、符号链接、压缩炸弹、条目数上限、截断损坏。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { readZipEntries, crc32, isZipBuffer, stripSingleRoot } from '../../safety/zip-read.mjs';

/** 自制 zip 构造器（不依赖外部库），用于构造各类恶意/合法条目 */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ''), 'utf8');
    const method = e.method === 8 ? 8 : 0;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const crc = e.crcOverride !== undefined ? e.crcOverride : crc32(raw);
    const flags = e.flags || 0;
    const madeBy = e.madeBy !== undefined ? e.madeBy : 0x0314; // unix + 2.0
    const attrs = e.attrs !== undefined ? e.attrs : 0o100644 << 16;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(madeBy, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(attrs >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    centrals.push(cd, name);

    offset += local.length + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

const unsafe = (zip, reason) => {
  assert.throws(() => readZipEntries(zip), (err) => {
    assert.equal(err.code, 'E_ZIP_UNSAFE', `expected E_ZIP_UNSAFE got ${err.code}: ${err.message}`);
    if (reason) assert.equal(err.detail?.reason, reason);
    return true;
  });
};

test('stored 与 deflate 条目都能正确解出（Map 与 asObject 两种形态）', () => {
  const zip = buildZip([
    { name: 'data/document.js', data: 'var x = 1;', method: 0 },
    { name: 'page.html', data: '<html><body>' + '你好'.repeat(200) + '</body></html>', method: 8 },
  ]);
  assert.equal(isZipBuffer(zip), true);
  const map = readZipEntries(zip);
  assert.equal(map.size, 2);
  assert.equal(map.get('data/document.js').toString('utf8'), 'var x = 1;');
  assert.match(map.get('page.html').toString('utf8'), /^<html><body>你好/);

  const obj = readZipEntries(zip, { asObject: true });
  assert.equal(obj.entries.length, 2);
  assert.equal(obj.entries[1].name, 'page.html');
  assert.equal(obj.entries[1].size, obj.entries[1].data.length);
});

test('拒绝 zip-slip：../ 开头', () => {
  unsafe(buildZip([{ name: '../evil.html', data: 'x' }]), 'zip-slip');
  unsafe(buildZip([{ name: '../../etc/passwd', data: 'x' }]), 'zip-slip');
  unsafe(buildZip([{ name: '..\\evil.txt', data: 'x' }]), 'zip-slip');
});

test('拒绝中间路径回溯与绝对路径', () => {
  unsafe(buildZip([{ name: 'a/../../evil.html', data: 'x' }]), 'traversal');
  unsafe(buildZip([{ name: '/etc/passwd', data: 'x' }]), 'abs-path');
  unsafe(buildZip([{ name: 'C:/Windows/system32', data: 'x' }]), 'abs-path');
  unsafe(buildZip([{ name: '\\abs.txt', data: 'x' }]), 'abs-path');
});

test('拒绝控制字符/非法名/空段', () => {
  unsafe(buildZip([{ name: 'a\u0000b.html', data: 'x' }]), 'bad-name');
  unsafe(buildZip([{ name: 'a\nb.html', data: 'x' }]), 'bad-name');
  unsafe(buildZip([{ name: 'a//b.html', data: 'x' }]), 'bad-name');
  unsafe(buildZip([{ name: 'a/./b.html', data: 'x' }]), 'bad-name');
});

test('拒绝大小写冲突条目', () => {
  unsafe(buildZip([
    { name: 'Page.html', data: 'a' },
    { name: 'page.html', data: 'b' },
  ]), 'case-collision');
});

test('拒绝符号链接（unix mode 0o120000）', () => {
  unsafe(buildZip([{
    name: 'link.html', data: '/etc/passwd', madeBy: 0x0314, attrs: (0o120777 << 16) >>> 0,
  }]), 'symlink');
});

test('拒绝条目数超限、单文件超限、总解压量超限/高压缩比（炸弹）', () => {
  const many = buildZip([
    { name: 'a.txt', data: 'a' },
    { name: 'b.txt', data: 'b' },
    { name: 'c.txt', data: 'c' },
  ]);
  assert.throws(() => readZipEntries(many, { maxEntries: 2 }), err => err.code === 'E_ZIP_TOO_MANY');
  assert.throws(() => readZipEntries(many, { maxEntryBytes: 0 }), err => err.code === 'E_ZIP_TOO_BIG');

  // 大于 ratioMinBytes 的高压缩比数据（全零 11MB 压成极小）
  const bomb = buildZip([{ name: 'bomb.html', data: Buffer.alloc(11 * 1024 * 1024, 0), method: 8 }]);
  assert.throws(() => readZipEntries(bomb), err => err.code === 'E_ZIP_BOMB');

  // 总解压量超限
  const big = buildZip([{ name: 'x.txt', data: 'x'.repeat(1000) }]);
  assert.throws(() => readZipEntries(big, { maxTotalBytes: 100 }), err => err.code === 'E_ZIP_TOO_BIG' || err.code === 'E_ZIP_BOMB');
});

test('拒绝加密条目与不支持的压缩方式', () => {
  assert.throws(
    () => readZipEntries(buildZip([{ name: 'a.txt', data: 'x', flags: 1 }])),
    err => err.code === 'E_ZIP_ENCRYPTED');
  // 直接改 central+local 的 method 字段为 99（用 12 占位构造 isZipBuffer）
  const z = buildZip([{ name: 'a.txt', data: 'x' }]);
  // 修改 local header method（偏移 8）与 central method（用简单方式：替换后重新定位）
  const bad = Buffer.from(z);
  bad.writeUInt16LE(99, 8);
  const cdPos = bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bad.writeUInt16LE(99, cdPos + 10);
  assert.throws(() => readZipEntries(bad), err => err.code === 'E_ZIP_UNSUPPORTED');
});

test('截断/损坏/CRC 错误返回 E_ZIP_BAD / E_ZIP_CORRUPT', () => {
  const z = buildZip([{ name: 'a.txt', data: 'hello world' }]);
  assert.throws(() => readZipEntries(z.subarray(0, 10)), err => err.code === 'E_ZIP_BAD');
  assert.throws(() => readZipEntries(Buffer.from('not a zip at all')), err => err.code === 'E_ZIP_BAD');
  const badCrc = buildZip([{ name: 'a.txt', data: 'hello', crcOverride: 0x12345678 }]);
  assert.throws(() => readZipEntries(badCrc), err => err.code === 'E_ZIP_CORRUPT');
});

test('目录条目与垃圾条目被跳过，单根前缀可剥离', () => {
  const zip = buildZip([
    { name: 'pkg/', data: '', attrs: 0o040755 << 16 },
    { name: 'pkg/index.html', data: '<html></html>' },
    { name: 'pkg/__MACOSX/._x', data: 'junk' },
  ]);
  const map = readZipEntries(zip);
  assert.deepEqual([...map.keys()], ['pkg/index.html']);
  const stripped = stripSingleRoot(map);
  assert.deepEqual([...stripped.keys()], ['index.html']);
});

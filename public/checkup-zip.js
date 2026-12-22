/* checkup-zip.js — 浏览器端 store（不压缩）zip 写手，供「原型体检」文件夹打包上传使用。
 * 无外部依赖；window.CKZip.build(entries, onProgress) -> Promise<Blob>
 * entries: [{ path: 'a/b.html', blob: File|Blob }]，路径使用 / 分隔，自动过滤不安全路径。
 * 采用经典 zip 结构（无 zip64）：本地文件头直接写真实 CRC/尺寸，兼容 Python zipfile / unzip / 7z。
 */
(function () {
  'use strict';

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes, crc) {
    var c = (crc || 0) ^ 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function normPath(p) {
    p = String(p == null ? '' : p).replace(/\\/g, '/');
    var parts = p.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') throw new Error('不安全的路径：' + p);
      out.push(seg);
    }
    if (!out.length) throw new Error('空文件名');
    return out.join('/');
  }

  function enc(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
    // 极老环境兜底
    var b = unescape(encodeURIComponent(s));
    var u = new Uint8Array(b.length);
    for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    return u;
  }

  function u16(dv, off, v) { dv.setUint16(off, v & 0xFFFF, true); }
  function u32(dv, off, v) { dv.setUint32(off, v >>> 0, true); }

  /**
   * 打包为 store zip。
   * @param {Array<{path:string, blob:Blob}>} entries
   * @param {(p:{done:number,total:number,bytes:number,name:string})=>void} [onProgress]
   * @returns {Promise<Blob>}
   */
  async function build(entries, onProgress) {
    var list = entries || [];
    var total = list.length;
    var chunks = [];
    var offset = 0;
    var central = [];
    var bytes = 0;

    for (var i = 0; i < total; i++) {
      var e = list[i];
      var path = normPath(e.path || e.name || '');
      var blob = e.blob || e.file;
      if (!blob) throw new Error('缺少文件内容：' + path);
      var data;
      if (blob.arrayBuffer) data = new Uint8Array(await blob.arrayBuffer());
      else if (blob instanceof Uint8Array) data = blob;
      else if (blob instanceof ArrayBuffer) data = new Uint8Array(blob);
      else data = enc(String(blob));

      var size = data.length;
      if (size > 0xFFFFFFF0 || offset + size + 1000 > 0xFFFFFFF0) {
        throw new Error('打包内容超过 4GB，无法生成 zip，请缩小文件夹后重试');
      }
      var nameBytes = enc(path);
      if (nameBytes.length > 0xFFFF) throw new Error('文件名过长：' + path);
      var crc = crc32(data, 0);

      // 本地文件头 30 + name
      var lh = new Uint8Array(30 + nameBytes.length);
      var dv = new DataView(lh.buffer);
      u32(dv, 0, 0x04034b50);
      u16(dv, 4, 20);          // version needed
      u16(dv, 6, 0x0800);      // UTF-8 文件名标志
      u16(dv, 8, 0);           // store
      u16(dv, 10, 0);          // mod time
      u16(dv, 12, 0x21);       // mod date 1980-01-01
      u32(dv, 14, crc);
      u32(dv, 18, size);
      u32(dv, 22, size);
      u16(dv, 26, nameBytes.length);
      u16(dv, 28, 0);
      lh.set(nameBytes, 30);

      var localOffset = offset;
      chunks.push(lh);
      offset += lh.length;
      if (size) { chunks.push(data); offset += size; }

      central.push({ nameBytes: nameBytes, crc: crc, size: size, offset: localOffset });
      bytes += size;

      if (onProgress) onProgress({ done: i + 1, total: total, bytes: bytes, name: path });
      if ((i & 31) === 31) await new Promise(function (r) { setTimeout(r, 0); });
    }

    // 中央目录
    var cdStart = offset;
    for (var j = 0; j < central.length; j++) {
      var c = central[j];
      var ch = new Uint8Array(46 + c.nameBytes.length);
      var cdv = new DataView(ch.buffer);
      u32(cdv, 0, 0x02014b50);
      u16(cdv, 4, 20);          // version made by
      u16(cdv, 6, 20);          // version needed
      u16(cdv, 8, 0x0800);
      u16(cdv, 10, 0);
      u16(cdv, 12, 0);
      u16(cdv, 14, 0x21);
      u32(cdv, 16, c.crc);
      u32(cdv, 20, c.size);
      u32(cdv, 24, c.size);
      u16(cdv, 28, c.nameBytes.length);
      u16(cdv, 30, 0);
      u16(cdv, 32, 0);
      u16(cdv, 34, 0);
      u16(cdv, 36, 0);
      u32(cdv, 38, 0);
      u32(cdv, 42, c.offset);
      ch.set(c.nameBytes, 46);
      chunks.push(ch);
      offset += ch.length;
    }
    var cdSize = offset - cdStart;

    // EOCD
    var end = new Uint8Array(22);
    var edv = new DataView(end.buffer);
    u32(edv, 0, 0x06054b50);
    u16(edv, 4, 0);
    u16(edv, 6, 0);
    u16(edv, 8, central.length);
    u16(edv, 10, central.length);
    u32(edv, 12, cdSize);
    u32(edv, 16, cdStart);
    u16(edv, 20, 0);
    chunks.push(end);

    return new Blob(chunks, { type: 'application/zip' });
  }

  window.CKZip = { build: build, crc32: crc32, normPath: normPath };
})();

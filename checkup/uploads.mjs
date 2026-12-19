// 上传暂存（内存映射 + 磁盘 .part 流式写），不把用户路径当磁盘名。
import { createWriteStream, mkdirSync, existsSync, renameSync, rmSync, statSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join, extname } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fail, errorBody, httpFor } from './errors.mjs';

export const UPLOADS = new Map();
const MAX = {
  rp: 100 * 1024 * 1024,
  zip: 200 * 1024 * 1024,
  html: 50 * 1024 * 1024,
  docx: 50 * 1024 * 1024,
  pdf: 100 * 1024 * 1024,
  text: 10 * 1024 * 1024,
};
const PROTOTYPE_EXT = new Set(['.rp', '.zip', '.html', '.htm']);
const SPEC_EXT = new Set(['.html', '.htm', '.rp', '.zip', '.docx', '.pdf', '.md', '.txt', '.json']);

export function uploadRoot(ctx) { return join(ctx.getOut(), '体检', '.tmp'); }
export function cleanupUploads(ctx) {
  const now = Date.now();
  for (const [id, u] of UPLOADS) {
    if (u.expiresAt <= now) {
      try { rmSync(u.dir, { recursive: true, force: true }); } catch {}
      UPLOADS.delete(id);
    }
  }
}
export function getUpload(ctx, id) {
  cleanupUploads(ctx);
  const u = UPLOADS.get(String(id || ''));
  if (!u) throw fail('E_NOT_FOUND', { message: '上传已过期，请重新上传' });
  return u;
}
export function consumeUpload(ctx, id) {
  const u = getUpload(ctx, id);
  UPLOADS.delete(u.uploadId);
  return u;
}
export function sanitizeName(raw) {
  let s = String(raw || '');
  try { s = decodeURIComponent(s); } catch {}
  if (!s || s.includes('\0') || /[\\/]/.test(s) || /^[A-Za-z]:/.test(s) || s.includes('..')) {
    throw fail('E_BAD_NAME');
  }
  s = s.trim().slice(0, 80);
  if (!s || s === '.' || s === '..') throw fail('E_BAD_NAME');
  return s;
}

/** 返回 true 表示已处理（成功或失败响应都由本函数发出）。 */
export async function handleUpload(ctx, req, res, url) {
  const kind = String(url.searchParams.get('kind') || '');
  if (kind !== 'prototype' && kind !== 'spec') return ctx.send(res, 400, errorBody('E_BAD_KIND', { hint: 'kind 只能是 prototype 或 spec' }));
  let fileName;
  try { fileName = sanitizeName(url.searchParams.get('name')); } catch (e) { return ctx.send(res, 400, errorBody('E_BAD_NAME')); }
  const ext = extname(fileName).toLowerCase();
  const allowed = kind === 'prototype' ? PROTOTYPE_EXT : SPEC_EXT;
  if (!allowed.has(ext)) {
    const hint = ext === '.xlsx' && kind === 'spec'
      ? '不支持 .xlsx 规范文件，请另存为 .docx / .md / .txt / .pdf 后再上传'
      : `不支持的文件类型：${ext || '未知'}（支持 .rp / .zip / .html / .htm${kind === 'spec' ? ' / .docx / .pdf / .md / .txt / .json' : ''}）`;
    return ctx.send(res, 400, errorBody('E_BAD_TYPE', { message: hint }));
  }
  const shape = url.searchParams.get('shape') === 'folder-zip' ? 'folder-zip' : 'file';
  const maxKey = ext === '.rp' ? 'rp' : ext === '.zip' ? 'zip' : (ext === '.html' || ext === '.htm') ? 'html'
    : ext === '.docx' ? 'docx' : ext === '.pdf' ? 'pdf' : 'text';
  const max = MAX[maxKey];
  cleanupUploads(ctx);
  const uploadId = 'u_' + randomBytes(12).toString('hex');
  const dir = join(uploadRoot(ctx), 'upload-' + uploadId);
  mkdirSync(dir, { recursive: true });
  const part = join(dir, 'upload.part');
  const finalPath = join(dir, 'input' + ext);
  const hash = createHash('sha256');
  let size = 0;
  try {
    await new Promise((resolve, reject) => {
      const ws = createWriteStream(part);
      let done = false;
      const abort = err => { if (done) return; done = true; try { req.destroy(); } catch {} try { ws.destroy(); } catch {} reject(err); };
      req.on('data', chunk => {
        if (done) return;
        size += chunk.length;
        if (size > max) return abort(fail('E_TOO_LARGE', { size: fmtSize(size), max: fmtSize(max) }));
        hash.update(chunk);
        if (!ws.write(chunk)) { req.pause(); ws.once('drain', () => req.resume()); }
      });
      req.on('end', () => { if (!done) { done = true; ws.end(); } });
      req.on('error', abort);
      ws.on('error', abort);
      ws.on('finish', () => resolve());
    });
    if (!size) {
      if (ext === '.rp') throw fail('E_BAD_RP', { message: '文件为空，请重新选择有效的 .rp 文件' });
      if (kind === 'spec') throw fail('E_SPEC_EMPTY', { message: '文件为空（0 字节），请确认文件里有文字内容后再上传' });
      throw fail('E_BAD_KIND', { message: '文件为空（0 字节），请重新选择 HTML 文件', hint: '请选择非空的 .html / .htm 网页文件' });
    }
    // 魔数校验（不信客户端 Content-Type）
    if (ext === '.rp') {
      const fd = openSync(part, 'r'); const b = Buffer.alloc(8); const n = readSync(fd, b, 0, 8, 0); closeSync(fd);
      if (n < 8 || b[0] !== 0xac || b[1] !== 0xef) {
        throw fail('E_BAD_RP', { message: '不是有效的 Axure 原型文件（.rp 文件头应为 ac ef）。请确认选择的是 Axure 导出的 .rp 文件，或重新导出后再上传' });
      }
    } else if (ext === '.zip' && kind === 'prototype') {
      // 原型 zip 必须是 Axure 导出的 HTML 包（含 data/document.js）；规范 zip 允许包含规范文档的任意包
      const fd = openSync(part, 'r');
      let found = false;
      try {
        const readAt = (pos) => { const b = Buffer.alloc(Math.min(2 * 1024 * 1024, Math.max(0, size - pos))); const n = readSync(fd, b, 0, b.length, pos); return b.subarray(0, n); };
        if (readAt(0).includes(Buffer.from('data/document.js'))) found = true;
        else if (size > 2 * 1024 * 1024 && readAt(Math.max(0, size - 2 * 1024 * 1024)).includes(Buffer.from('data/document.js'))) found = true;
      } finally { closeSync(fd); }
      if (!found) {
        throw fail('E_NOT_AXURE', { message: '压缩包不是 Axure 导出的 HTML 原型包（缺少 data/document.js）。请在 Axure 里「发布 → 生成 HTML」后重新打包上传；若是设计规范文档压缩包，请切到「设计规范」模式上传' });
      }
    }
    if (ext === '.zip' || ext === '.docx') {
      const { openSync, readSync, closeSync } = await import('node:fs');
      const fd = openSync(part, 'r'); const buf = Buffer.alloc(4); readSync(fd, buf, 0, 4, 0); closeSync(fd);
      if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw fail(ext === '.docx' ? 'E_SPEC_PARSE' : 'E_ZIP_BAD', { message: ext === '.docx' ? '不是有效的 Word 文档（.docx），请重新导出后再上传' : '压缩包结构损坏（不是有效的 zip），请重新导出后再上传' });
    } else if (ext === '.pdf') {
      const fd = openSync(part, 'r'); const buf = Buffer.alloc(5); readSync(fd, buf, 0, 5, 0); closeSync(fd);
      if (buf.toString('latin1') !== '%PDF-') throw fail('E_SPEC_PARSE', { message: '不是有效 PDF' });
    } else if (ext === '.html' || ext === '.htm') {
      const head = readFileSync(part).subarray(0, 65536).toString('latin1');
      if (!/<\s*(?:!doctype|html|body|head|div|p|a|button|table|form|h[1-6]|script)\b/i.test(head)) {
        throw fail('E_BAD_KIND', { message: '文件内容不是 HTML（未找到 <html> / <!doctype> / <body> 等标签），请确认选择的是网页文件', hint: '请确认选择的是 .html / .htm 网页文件；纯文本请改用 .txt 作为设计规范上传' });
      }
    }
    renameSync(part, finalPath);
    const meta = { uploadId, kind, fileName, ext, size, sha256: hash.digest('hex'), shape, path: finalPath, dir, expiresAt: Date.now() + 3600 * 1000 };
    UPLOADS.set(uploadId, meta);
    return ctx.send(res, 200, { ok: true, uploadId, kind, fileName, size, sha256: meta.sha256, shape, expiresAt: new Date(meta.expiresAt).toISOString() });
  } catch (e) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    let code = e.code || (e.status === 413 ? 'E_TOO_LARGE' : 'E_INTERNAL');
    let detail = e.detail || { message: e.message };
    const fsCode = e && e.code;
    if (fsCode === 'EACCES' || fsCode === 'EPERM') { code = 'E_INTERNAL'; detail = { message: '上传暂存目录没有写入权限（可能是磁盘只读或系统未授权）。请检查输出目录权限，或在系统设置里给本应用授权后重试。' }; }
    else if (fsCode === 'ENOSPC') { code = 'E_INTERNAL'; detail = { message: '磁盘空间不足，无法保存上传的文件。请清理磁盘空间后重试。' }; }
    else if (fsCode === 'EROFS') { code = 'E_INTERNAL'; detail = { message: '输出目录所在的磁盘是只读的，无法保存上传的文件。请换一个可写的输出目录后重试。' }; }
    const body = errorBody(code, detail);
    if (!res.headersSent) ctx.send(res, httpFor(code) || 500, body);
    return true;
  }
}

export function fmtSize(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

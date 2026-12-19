// 上传暂存（内存映射 + 磁盘 .part 流式写），不把用户路径当磁盘名。
import { createWriteStream, mkdirSync, existsSync, renameSync, rmSync, statSync } from 'node:fs';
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
  if (kind !== 'prototype' && kind !== 'spec') return ctx.send(res, 400, errorBody('E_BAD_KIND'));
  let fileName;
  try { fileName = sanitizeName(url.searchParams.get('name')); } catch (e) { return ctx.send(res, 400, errorBody('E_BAD_NAME')); }
  const ext = extname(fileName).toLowerCase();
  const allowed = kind === 'prototype' ? PROTOTYPE_EXT : SPEC_EXT;
  if (!allowed.has(ext)) return ctx.send(res, 400, errorBody('E_BAD_TYPE'));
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
    if (!size) throw fail(ext === '.rp' ? 'E_BAD_RP' : 'E_SPEC_EMPTY');
    // 魔数校验（不信客户端 Content-Type）
    if (ext === '.zip' || ext === '.docx') {
      const { openSync, readSync, closeSync } = await import('node:fs');
      const fd = openSync(part, 'r'); const buf = Buffer.alloc(4); readSync(fd, buf, 0, 4, 0); closeSync(fd);
      if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw fail(ext === '.docx' ? 'E_SPEC_PARSE' : 'E_ZIP_BAD');
    } else if (ext === '.pdf') {
      const { openSync, readSync, closeSync } = await import('node:fs');
      const fd = openSync(part, 'r'); const buf = Buffer.alloc(5); readSync(fd, buf, 0, 5, 0); closeSync(fd);
      if (buf.toString('latin1') !== '%PDF-') throw fail('E_SPEC_PARSE', { message: '不是有效 PDF' });
    }
    renameSync(part, finalPath);
    const meta = { uploadId, kind, fileName, ext, size, sha256: hash.digest('hex'), shape, path: finalPath, dir, expiresAt: Date.now() + 3600 * 1000 };
    UPLOADS.set(uploadId, meta);
    return ctx.send(res, 200, { ok: true, uploadId, kind, fileName, size, sha256: meta.sha256, shape, expiresAt: new Date(meta.expiresAt).toISOString() });
  } catch (e) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    const code = e.code || (e.status === 413 ? 'E_TOO_LARGE' : 'E_INTERNAL');
    const body = errorBody(code, e.detail || { message: e.message });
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

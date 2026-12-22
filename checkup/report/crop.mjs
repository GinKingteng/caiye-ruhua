/**
 * 裁页入画 · 原型体检 —— 证据图裁剪与资产路径
 *
 * 裁剪本身交给 scripts/checkup-image.py（PIL）完成：本模块只负责
 *   1) 资产相对路径命名（assets/pages/*.jpg、assets/issues/issue-*.jpg、assets/issues/spec-*.jpg）
 *   2) 路径越界校验（insidePath）
 *   3) 裁剪框计算（computeCropBox：按渲染缩放还原到原图坐标并加 padding、clamp 到图像范围）
 *   4) 以子进程调用 Python 脚本（参数数组传参、不拼 shell），返回 {ok,width,height,bytes} 或 {ok:false,error}
 *
 * 不依赖第三方 npm 包；缺少 Python/PIL 时调用方降级为占位文案，不阻断报告导出。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_REL_RE } from './images.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(HERE, '../..');
export const IMAGE_SCRIPT = path.join(SERVER_ROOT, 'scripts', 'checkup-image.py');

/** 文件名安全化：只保留字母数字、下划线、短横线；空则回退 hash */
export function safeStem(value, fallback = 'item') {
  let s = String(value ?? '').trim().replace(/^[a-z0-9_-]+:/i, '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!s) s = String(fallback || 'item');
  return s.slice(0, 80);
}

/** 资产相对路径（POSIX 风格） */
export function pageAssetRel(pageId) {
  return `assets/pages/${safeStem(pageId, 'page')}.jpg`;
}
export function issueAssetRel(issueId) {
  return `assets/issues/issue-${safeStem(issueId, 'issue')}.jpg`;
}
export function specAssetRel(specItemId) {
  return `assets/issues/spec-${safeStem(specItemId, 'spec')}.jpg`;
}

/** 路径白名单：root 内（root 本身不算） */
export function insidePath(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string' || !root || !target) return false;
  const r = path.resolve(root);
  const t = path.resolve(target);
  const rel = path.relative(r, t);
  if (!rel || rel === '') return false;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

/** 绝对路径 → 产物内相对 POSIX 路径；越界返回 null */
export function toRelPosix(root, absPath) {
  if (!insidePath(root, absPath)) return null;
  return path.relative(path.resolve(root), path.resolve(absPath)).split(path.sep).join('/');
}

/** 校验并解析资产相对路径（assets/pages|issues/*.jpg|jpeg|png） */
export function resolveAssetPath(assetsDir, rel) {
  if (typeof rel !== 'string' || !IMAGE_REL_RE.test(rel)) return null;
  const root = path.resolve(assetsDir);
  const target = path.resolve(path.dirname(root), rel);
  return insidePath(root, target) ? target : null;
}

/**
 * 计算裁剪框：bbox 为渲染坐标（页面 CSS 像素），scale 为渲染缩放（图片像素 / 页面像素）。
 * @param {{x:number,y:number,w:number,h:number}} bbox
 * @param {{scale?: number, pad?: number, imgW?: number, imgH?: number}} opts pad 为图片像素
 * @returns {{x:number,y:number,w:number,h:number}|null}
 */
export function computeCropBox(bbox, opts = {}) {
  if (!bbox || typeof bbox !== 'object') return null;
  const bx = Number(bbox.x), by = Number(bbox.y), bw = Number(bbox.w ?? bbox.width), bh = Number(bbox.h ?? bbox.height);
  if (![bx, by, bw, bh].every(Number.isFinite) || bw <= 0 || bh <= 0) return null;
  const scale = Number(opts.scale) > 0 ? Number(opts.scale) : 1;
  const pad = Math.max(0, Number(opts.pad ?? 4) || 0);
  let x = Math.floor(bx * scale) - pad;
  let y = Math.floor(by * scale) - pad;
  let w = Math.ceil(bw * scale) + pad * 2;
  let h = Math.ceil(bh * scale) + pad * 2;
  const imgW = Number(opts.imgW);
  const imgH = Number(opts.imgH);
  if (Number.isFinite(imgW) && imgW > 0) {
    if (x < 0) { w += x; x = 0; }
    if (x + w > imgW) w = imgW - x;
  } else if (x < 0) { w += x; x = 0; }
  if (Number.isFinite(imgH) && imgH > 0) {
    if (y < 0) { h += y; y = 0; }
    if (y + h > imgH) h = imgH - y;
  } else if (y < 0) { h += y; y = 0; }
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function pythonCmd(opts) {
  return (opts && opts.python) || process.env.CAIYE_PYTHON || 'python3';
}

/**
 * 调用 scripts/checkup-image.py crop 裁剪单张证据图（不抛）。
 * @param {{src:string,out:string,box:{x,y,w,h},maxWidth?:number,quality?:number,python?:string,timeoutMs?:number}} opts
 * @returns {Promise<{ok:boolean,width?:number,height?:number,bytes?:number,error?:string}>}
 */
export function cropImage(opts = {}) {
  return new Promise(resolve => {
    const { src, out, box } = opts;
    if (!src || !out || !box) return resolve({ ok: false, error: '缺少裁剪参数（src/out/box）' });
    if (!fs.existsSync(src)) return resolve({ ok: false, error: `源图不存在：${src}` });
    if (!fs.existsSync(IMAGE_SCRIPT)) return resolve({ ok: false, error: '裁剪脚本 scripts/checkup-image.py 不存在' });
    const args = [
      '-B', IMAGE_SCRIPT, 'crop',
      '--src', path.resolve(src),
      '--out', path.resolve(out),
      '--box', `${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.w)},${Math.round(box.h)}`,
    ];
    if (Number(opts.maxWidth) > 0) args.push('--max-width', String(Math.round(Number(opts.maxWidth))));
    if (Number(opts.quality) > 0) args.push('--quality', String(Math.round(Number(opts.quality))));
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20000;
    let done = false;
    let outText = '';
    let errText = '';
    let child;
    const finish = r => { if (done) return; done = true; try { clearTimeout(timer); } catch {} resolve(r); };
    let timer;
    try {
      child = spawn(pythonCmd(opts), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(opts.env || {}) } });
    } catch (e) {
      return resolve({ ok: false, error: String(e?.message || e) });
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, error: `裁剪超时（${timeoutMs}ms）` });
    }, timeoutMs);
    child.stdout.on('data', d => { outText += d.toString('utf8'); if (outText.length > 64 * 1024) outText = outText.slice(-32 * 1024); });
    child.stderr.on('data', d => { errText += d.toString('utf8'); if (errText.length > 64 * 1024) errText = errText.slice(-32 * 1024); });
    child.on('error', e => finish({ ok: false, error: String(e?.message || e) }));
    child.on('close', code => {
      if (code !== 0) return finish({ ok: false, error: (errText.trim().split('\n').pop() || `退出码 ${code}`).slice(0, 500) });
      let info = null;
      try { info = JSON.parse(outText.trim().split('\n').filter(Boolean).pop() || '{}'); } catch { info = null; }
      try {
        const st = fs.statSync(out);
        return finish({ ok: true, width: Number(info?.width) || undefined, height: Number(info?.height) || undefined, bytes: st.size });
      } catch {
        return finish({ ok: false, error: '裁剪完成但输出文件不存在' });
      }
    });
  });
}

/**
 * 按问题/规范条款的 evidence 裁剪证据图到 assets/issues/ 下。
 * @param {{pageImagePath:string, outPath:string, bbox:{x,y,w,h}, scale?:number, pad?:number, maxWidth?:number, quality?:number, imgW?:number, imgH?:number, python?:string}} opts
 */
export async function cropIssueImage(opts = {}) {
  try {
    const box = computeCropBox(opts.bbox, { scale: opts.scale, pad: opts.pad ?? 4, imgW: opts.imgW, imgH: opts.imgH });
    if (!box) return { ok: false, error: '无法计算裁剪框（bbox 非法）' };
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    return await cropImage({ src: opts.pageImagePath, out: opts.outPath, box, maxWidth: opts.maxWidth, quality: opts.quality, python: opts.python, env: opts.env, timeoutMs: opts.timeoutMs });
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export default {
  SERVER_ROOT, IMAGE_SCRIPT, safeStem, pageAssetRel, issueAssetRel, specAssetRel,
  insidePath, toRelPosix, resolveAssetPath, computeCropBox, cropImage, cropIssueImage,
};

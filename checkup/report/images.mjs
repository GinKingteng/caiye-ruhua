/**
 * 裁页入画 · 原型体检 —— 证据图片资产登记
 *
 * 内嵌策略：按 model 处理顺序前 maxInline（默认 200）张以 data URI 内嵌，
 * 其余记录相对路径（assets/issues/xxx.jpg），报告里给「截图未内嵌（超过 200 张上限）」提示；
 * 文件缺失时记录 reason='evidenceMissing'，报告里给缺图文案。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_INLINE_IMAGES = 200;
export const IMAGE_REL_RE = /^assets\/(pages|issues)\/[^/\\]+\.(jpg|jpeg|png)$/i;

export function isValidAssetRel(rel) {
  return IMAGE_REL_RE.test(String(rel || ''));
}

export function mimeOf(rel) {
  return /\.png$/i.test(String(rel || '')) ? 'image/png' : 'image/jpeg';
}

export function resolveAssetPath(assetsDir, rel) {
  if (!assetsDir || !isValidAssetRel(rel)) return null;
  const clean = String(rel).replace(/^assets\//, '');
  const candidates = [join(assetsDir, clean), join(assetsDir, 'assets', clean)];
  for (const p of candidates) {
    try {
      if (existsSync(p) && statSync(p).isFile()) return p;
    } catch { /* ignore */ }
  }
  return null;
}

export function readAssetFile(assetsDir, rel) {
  const p = resolveAssetPath(assetsDir, rel);
  if (!p) return null;
  try { return readFileSync(p); } catch { return null; }
}

export function toDataUri(buf, mime) {
  return `data:${mime || 'image/jpeg'};base64,${Buffer.from(buf).toString('base64')}`;
}

/** 简易图片尺寸解析（JPEG SOF / PNG IHDR），用于 Word 图片比例兜底 */
export function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    return w > 0 && h > 0 ? { w, h } : null;
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (i + 3 >= buf.length) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (i + 9 < buf.length) {
          const h = buf.readUInt16BE(i + 5), w = buf.readUInt16BE(i + 7);
          return w > 0 && h > 0 ? { w, h } : null;
        }
      }
      i += 2 + len;
    }
  }
  return null;
}

/**
 * @param {{assetsDir?: string, maxInline?: number, assets?: string|{dir?: string}}} opts
 * @returns {{add:(rel:string, meta?:object)=>object|null, get:(rel:string)=>object|null, entries:()=>object[], stats:()=>object}}
 */
export function createImageRegistry(opts = {}) {
  let assetsDir = opts.assetsDir || null;
  if (!assetsDir && typeof opts.assets === 'string') assetsDir = opts.assets;
  if (!assetsDir && opts.assets && typeof opts.assets === 'object') assetsDir = opts.assets.dir || opts.assets.assetsDir || null;
  const maxInline = Number.isFinite(Number(opts.maxInline)) && Number(opts.maxInline) > 0 ? Math.floor(Number(opts.maxInline)) : MAX_INLINE_IMAGES;
  const entries = new Map();
  let inlineCount = 0;
  return {
    add(rel, meta = {}) {
      const key = String(rel || '');
      if (!key) return null;
      if (entries.has(key)) {
        const e = entries.get(key);
        if (meta && typeof meta === 'object') Object.assign(e.meta, meta);
        return e;
      }
      const mime = mimeOf(key);
      const entry = {
        rel: key,
        mime,
        exists: false,
        inline: false,
        reason: null,
        size: null,
        meta: meta && typeof meta === 'object' ? { ...meta } : {},
      };
      const valid = isValidAssetRel(key);
      const path = valid ? resolveAssetPath(assetsDir, key) : null;
      if (!path) {
        entry.reason = 'evidenceMissing';
        entries.set(key, entry);
        return entry;
      }
      entry.exists = true;
      try { entry.size = statSync(path).size; } catch { entry.size = null; }
      if (inlineCount < maxInline) {
        try {
          const buf = readFileSync(path);
          entry.dataUri = toDataUri(buf, mime);
          entry.inline = true;
          inlineCount++;
        } catch {
          entry.reason = 'evidenceMissing';
        }
      } else {
        entry.reason = 'inlineLimit';
      }
      entries.set(key, entry);
      return entry;
    },
    get(rel) {
      return entries.get(String(rel || '')) || null;
    },
    entries() {
      return [...entries.values()];
    },
    stats() {
      const list = [...entries.values()];
      return {
        total: list.length,
        inline: list.filter(e => e.inline).length,
        embedded: list.filter(e => e.exists).length,
        missing: list.filter(e => e.reason === 'evidenceMissing').length,
        notInlined: list.filter(e => e.reason === 'inlineLimit').length,
        maxInline,
      };
    },
  };
}

/** 报告内图片登记（model.images 为 {rel: entry}；imageStats 为统计） */
export function buildReportImages({ assetsDir, rels = [], maxInline = MAX_INLINE_IMAGES } = {}) {
  const registry = createImageRegistry({ assetsDir, maxInline });
  for (const rel of rels) {
    if (rel) registry.add(rel);
  }
  const map = {};
  for (const e of registry.entries()) map[e.rel] = e;
  return { images: map, imageStats: registry.stats() };
}

/** 取 model.images 中某相对路径的登记（不存在返回 null） */
export function imageFor(model, rel) {
  if (!rel || !model || !model.images) return null;
  return model.images[rel] || null;
}

/** 证据图缺失时给报告/Word 的统一文案 */
export function imageMissingText(rel, entry) {
  if (entry && entry.reason === 'inlineLimit') return `截图未内嵌（超过 ${MAX_INLINE_IMAGES} 张上限）：${rel}`;
  return `截图文件缺失（${rel || '无截图路径'}）`;
}

/** 从 dataUri 取回 Buffer（docx 用） */
export function dataUriToBuffer(dataUri) {
  if (typeof dataUri !== 'string') return null;
  const i = dataUri.indexOf(',');
  if (i < 0) return null;
  try { return Buffer.from(dataUri.slice(i + 1), 'base64'); } catch { return null; }
}

export default {
  MAX_INLINE_IMAGES, isValidAssetRel, mimeOf, resolveAssetPath, readAssetFile, toDataUri,
  imageSize, createImageRegistry, buildReportImages, imageFor, imageMissingText, dataUriToBuffer,
};

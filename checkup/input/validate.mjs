/**
 * 上传输入校验（纯函数）
 *
 * 导出：
 *   INPUT_KINDS
 *   detectInputKind(fileName, buffer?) -> 'rp'|'html-zip'|'html-single'|null
 *   safeBaseName(name) -> 安全文件名（去路径、去控制符）；非法抛 E_NAME_*
 *   validateInput({ fileName, fileSize, buffer, limits? }) -> {
 *     ok, kind, fileName, ext, size, warnings, limits, sourceHash
 *   }（非法抛 AppError）
 *   validateUploadMeta({ fileName, fileSize, limits? }) -> 同上去掉内容检查
 */

import { createHash } from 'node:crypto';
import { fail } from '../errors.mjs';
import { LIMITS, formatBytes } from './limits.mjs';
import { isZipBuffer } from '../safety/zip-read.mjs';

export const INPUT_KINDS = Object.freeze(['rp', 'html-zip', 'html-single']);

const EXT_KIND = Object.freeze({
  '.rp': 'rp',
  '.zip': 'html-zip',
  '.html': 'html-single',
  '.htm': 'html-single',
});

/** 非法文件名字符（Windows 保留字符 + 控制符） */
const ILLEGAL_FILENAME_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function extensionOf(name) {
  const base = String(name || '');
  const i = base.lastIndexOf('.');
  if (i <= 0) return '';
  return base.slice(i).toLowerCase();
}

/**
 * 文件名校验与归一化：
 * - 去掉 / 与 \ 之前的路径部分（浏览器可能带伪造路径）
 * - 拒绝控制符、Windows 保留字符、保留设备名、空名、超长（>120）
 * - 拒绝 NUL 与路径穿越段
 */
export function safeBaseName(rawName, { maxLen = 120 } = {}) {
  if (typeof rawName !== 'string') throw fail('E_BAD_NAME', { message: '文件名必须是字符串' });
  let name = rawName.trim();
  if (!name) throw fail('E_NAME_EMPTY', { message: '文件名不能为空' });
  if (/[\u0000]/.test(name)) throw fail('E_NAME_INVALID', { message: '文件名包含 NUL 字符' });
  // 取 basename（最后一个 / 或 \ 之后）
  const parts = name.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) throw fail('E_NAME_EMPTY', { message: '文件名不能为空' });
  const base = parts[parts.length - 1];
  if (base === '.' || base === '..') throw fail('E_NAME_INVALID', { message: '非法文件名' });
  if (ILLEGAL_FILENAME_CHARS.test(base)) {
    throw fail('E_NAME_INVALID', { message: '文件名包含非法字符（< > : " | ? * 或控制符）' });
  }
  if (WINDOWS_RESERVED.test(base)) throw fail('E_NAME_INVALID', { message: `文件名不能是系统保留名：${base}` });
  if (base.endsWith('.') || base.endsWith(' ')) throw fail('E_NAME_INVALID', { message: '文件名不能以点或空格结尾' });
  if (base.length > maxLen) throw fail('E_NAME_INVALID', { message: `文件名过长（最多 ${maxLen} 个字符）` });
  return base;
}

/** 由文件名（和可选内容）判断输入种类；不支持返回 null */
export function detectInputKind(fileName, buffer) {
  const ext = extensionOf(safeBaseName(fileName));
  if (EXT_KIND[ext]) return EXT_KIND[ext];
  if (buffer && Buffer.isBuffer(buffer)) {
    if (isZipBuffer(buffer)) return 'html-zip';
    const head = buffer.subarray(0, 1024).toString('utf8').trimStart().toLowerCase();
    if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.includes('<html')) return 'html-single';
  }
  return null;
}

function sha16(buffer) {
  if (!buffer) return '';
  return createHash('sha256').update(buffer).digest('hex').slice(0, 16);
}

function pickLimits(limits) {
  return { ...LIMITS, ...(limits && typeof limits === 'object' ? limits : {}) };
}

/**
 * 校验上传元信息（不读内容）。
 * @returns {{ok:true, kind:string, fileName:string, ext:string, size:number, limits:object}}
 */
export function validateUploadMeta({ fileName, fileSize, limits } = {}) {
  const lim = pickLimits(limits);
  const safeName = safeBaseName(fileName);
  const ext = extensionOf(safeName);
  const kind = EXT_KIND[ext] || null;
  if (!kind) {
    throw fail('E_BAD_KIND', { message: `不支持的文件类型：${ext || '无扩展名'}（支持 .rp / .zip / .html / .htm）`, ext, hint: '请上传 Axure 导出的 .rp / .zip，或网页 .html / .htm 文件' });
  }
  const size = Number(fileSize ?? 0);
  if (!Number.isFinite(size) || size < 0) throw fail('E_BAD_KIND', { message: '文件大小非法', hint: '请重新选择要检查的原型文件' });
  if (size === 0) throw fail('E_BAD_KIND', { message: '文件为空', reason: 'empty', hint: '请重新选择非空的原型文件' });
  const max = kind === 'rp' ? lim.rpMaxBytes : kind === 'html-zip' ? lim.zipMaxBytes : lim.singleFileMaxBytes;
  if (size > max) {
    throw fail('E_TOO_LARGE', {
      message: `${kind === 'rp' ? 'rp 文件' : kind === 'html-zip' ? 'zip 包' : 'HTML 文件'}超过上限 ${formatBytes(max)}（当前 ${formatBytes(size)}）`,
      max, size, kind,
    });
  }
  return { ok: true, kind, fileName: safeName, ext, size, limits: lim };
}

/**
 * 完整输入校验（带 buffer 时检查内容签名与空内容）。
 * @returns {{ok:true, kind:string, fileName:string, ext:string, size:number, sourceHash:string, warnings:string[], limits:object}}
 */
export function validateInput({ fileName, fileSize, buffer, limits } = {}) {
  const meta = validateUploadMeta({ fileName, fileSize: fileSize ?? (buffer ? buffer.length : 0), limits });
  const warnings = [];
  if (buffer !== undefined && buffer !== null) {
    if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
      throw fail('E_BAD_KIND', { message: 'buffer 必须是 Buffer 或 Uint8Array' });
    }
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (buf.length === 0) throw fail('E_BAD_KIND', { message: '文件为空', reason: 'empty' });
    if (meta.size && buf.length !== meta.size) warnings.push(`声明大小 ${meta.size} 与实际 ${buf.length} 不一致，以实际为准`);
    if (meta.kind === 'rp') {
      // Axure .rp 二进制容器文件头：magic 0xAC 0xEF（见 vendor/zee-rp/scripts/version.mjs）
      if (buf.length < 8 || buf[0] !== 0xac || buf[1] !== 0xef) {
        throw fail('E_BAD_RP', {
          message: '不是有效的 Axure 原型文件（.rp 文件头应为 ac ef）。请确认选择的是 Axure 导出的 .rp 文件，或改为从 Axure 重新导出后再上传',
        });
      }
    } else if (meta.kind === 'html-zip') {
      if (!isZipBuffer(buf)) {
        // .zip 名义但内容不是 zip：若看起来像 html 则按 html-single 处理？不静默改变扩展名语义
        const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
        if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
          warnings.push('文件扩展名为 .zip，但内容像单页 HTML，按单页 HTML 处理');
          return { ok: true, kind: 'html-single', fileName: meta.fileName, ext: meta.ext, size: buf.length, sourceHash: sha16(buf), warnings, limits: meta.limits };
        }
        throw fail('E_ZIP_BAD', { message: '文件不是有效的 zip 压缩包' });
      }
      // Axure 导出的 HTML 原型包内必含 data/document.js；其他 zip 不是可转换的原型包
      if (!buf.includes(Buffer.from('data/document.js'))) {
        throw fail('E_NOT_AXURE', {
          message: '压缩包不是 Axure 导出的 HTML 原型包（缺少 data/document.js）。请在 Axure 里「发布 → 生成 HTML」后重新打包上传；若是设计规范文档压缩包，请切到「设计规范」模式上传',
        });
      }
    } else if (meta.kind === 'html-single') {
      const head = buf.subarray(0, 1024).toString('utf8').toLowerCase();
      if (!head.includes('<html') && !head.includes('<!doctype') && !head.includes('<body') && !head.includes('$axure')) {
        throw fail('E_BAD_KIND', { message: '文件内容不是 HTML（未找到 <html>/<!doctype>/<body>）', hint: '请确认选择的是网页文件（.html / .htm）' });
      }
    }
    return { ok: true, kind: meta.kind, fileName: meta.fileName, ext: meta.ext, size: buf.length, sourceHash: sha16(buf), warnings, limits: meta.limits };
  }
  return { ok: true, kind: meta.kind, fileName: meta.fileName, ext: meta.ext, size: meta.size, sourceHash: '', warnings, limits: meta.limits };
}

export default { INPUT_KINDS, detectInputKind, safeBaseName, validateUploadMeta, validateInput, extensionOf };

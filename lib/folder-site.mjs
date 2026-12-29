/**
 * folder-site.mjs — 「文件夹整包上传」的纯逻辑与文件落盘工具。
 *
 * 设计：
 *   - 不引入任何 npm 依赖；只用 node:fs / node:path。
 *   - 会话暂存在 OUT/.folder-uploads/<folderId>/{meta.json,tree/}（只在 PROTO_OUT 下），
 *     提交任务时把 tree 移进 OUT/<task>/<version>/site/，并把同一棵树复制到
 *     OUT/<previewKey>/web/ 供 /src/<previewKey>/<rel> 预览。
 *   - 转换引擎只拿一个 HTML 字符串（经 /api/import-html），所以入口 HTML 在保存时被
 *     重写：常见资源属性改为服务端绝对 URL（http://127.0.0.1:<PORT>/src/<previewKey>/...），
 *     并注入同样指向服务端的 <base href>，让 CSS/JS 里动态拼的相对请求也走服务端。
 *     源预览直接提供原始资源树（入口相对路径天然可解析），并带沙箱 CSP，不依赖 token。
 */
import {
  existsSync, readFileSync, statSync, mkdirSync, writeFileSync, renameSync, rmSync,
  readdirSync, realpathSync, createReadStream, lstatSync, stat,
} from 'node:fs';
import { join, resolve, sep, basename, dirname, extname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/* ---------------- 限制（默认值写死；可用环境变量覆盖便于部署/测试） ---------------- */
export const FOLDER_LIMITS_DEFAULTS = Object.freeze({
  maxFiles: 500,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 40 * 1024 * 1024,
  maxDepth: 12,
  sessionTtlMs: 60 * 60 * 1000,
});
function envInt(env, name, fallback) {
  const raw = env && env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
export function folderLimits(env = process.env) {
  return Object.freeze({
    maxFiles: envInt(env, 'PROTO_FOLDER_MAX_FILES', FOLDER_LIMITS_DEFAULTS.maxFiles),
    maxFileBytes: envInt(env, 'PROTO_FOLDER_MAX_FILE_BYTES', FOLDER_LIMITS_DEFAULTS.maxFileBytes),
    maxTotalBytes: envInt(env, 'PROTO_FOLDER_MAX_TOTAL_BYTES', FOLDER_LIMITS_DEFAULTS.maxTotalBytes),
    maxDepth: envInt(env, 'PROTO_FOLDER_MAX_DEPTH', FOLDER_LIMITS_DEFAULTS.maxDepth),
    sessionTtlMs: envInt(env, 'PROTO_FOLDER_SESSION_TTL_MS', FOLDER_LIMITS_DEFAULTS.sessionTtlMs),
  });
}

/* ---------------- 允许的静态资源类型 ---------------- */
export const FOLDER_ALLOWED_EXTS = Object.freeze(new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.json',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.webm', '.ogg', '.wav',
]));

export const FOLDER_SPECIAL_SKIP_NAMES = Object.freeze(new Set(['__macosx', 'node_modules', 'thumbs.db', 'desktop.ini']));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
};
export function folderMimeOf(rel) {
  return MIME[extname(String(rel || '')).toLowerCase()] || 'application/octet-stream';
}
const TEXT_EXTS = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg']);

/* ---------------- 错误 ---------------- */
export function folderErr(code, message, status = 400) {
  const e = new Error(message);
  e.code = code;
  e.status = status;
  return e;
}

/* ---------------- 路径规范化（安全边界） ---------------- */
const BAD_SEGMENT_CHARS = /[\x00-\x1f\x7f<>:"|?*#]/;

/**
 * 把上传的相对路径规范化为 posix 相对路径；不合法返回 null。
 * 拒绝：空、绝对路径（/ 开头、盘符）、反斜杠、..、.、空段、NUL/控制字符、Windows 非法字符、
 *       尾随点/空格、过长段/路径。隐藏文件不在这里拒绝（那是「跳过」，由 classify 处理）。
 */
export function normalizeFolderPath(raw) {
  if (typeof raw !== 'string') return null;
  if (!raw || raw.length > 400) return null;
  if (raw.includes('\0')) return null;
  if (raw.includes('\\')) return null;
  if (raw.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(raw)) return null;
  const parts = raw.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg.length > 120) return null;
    if (BAD_SEGMENT_CHARS.test(seg)) return null;
    if (seg.endsWith(' ') || seg.endsWith('.')) return null;
  }
  return parts.join('/');
}
export function extOfFolderPath(rel) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(rel || ''));
  return m ? '.' + m[1].toLowerCase() : '';
}
export function isHtmlFolderPath(rel) {
  const e = extOfFolderPath(rel);
  return e === '.html' || e === '.htm';
}
export function isHiddenFolderPath(rel) {
  for (const seg of String(rel || '').split('/')) {
    if (!seg) continue;
    if (seg.startsWith('.')) return true;
    if (FOLDER_SPECIAL_SKIP_NAMES.has(seg.toLowerCase())) return true;
  }
  return false;
}

/* ---------------- 入口 HTML 选择 ---------------- */
export function sortHtmlPaths(paths) {
  const arr = Array.from(new Set((paths || []).filter((p) => typeof p === 'string')));
  const rank = (p) => {
    const root = !p.includes('/');
    const base = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
    const index = base === 'index.html' ? 0 : (base === 'index.htm' ? 1 : 2);
    return (root ? (index === 0 ? 0 : (index === 1 ? 1 : 2)) : 3) * 1000;
  };
  return arr.sort((a, b) => (rank(a) - rank(b)) || (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
}
/**
 * 自动选入口：根 index.html / index.htm → 根目录第一个 .html/.htm → 任意位置第一个 html（按排序）。
 * explicit 给了就必须是清单里的 html；否则抛 E_FOLDER_BAD_ENTRY。
 */
export function pickEntryHtml(paths, explicit) {
  const htmls = sortHtmlPaths((paths || []).filter(isHtmlFolderPath));
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    const e = normalizeFolderPath(String(explicit));
    if (!e || !htmls.includes(e)) throw folderErr('E_FOLDER_BAD_ENTRY', '入口页面必须选择文件夹里的 .html / .htm 文件', 400);
    return e;
  }
  if (!htmls.length) return null;
  const roots = htmls.filter((p) => !p.includes('/'));
  return roots[0] || htmls[0];
}

/* ---------------- 清单分类与限制 ---------------- */
/**
 * entries: [{ path, size }]
 * 返回 { accepted: [{ path, size }], skipped: [{ path, reason }] }。
 * 非法路径/重复路径/超限直接抛错（不静默跳过，便于安全审计与测试）。
 */
export function classifyFolderEntries(entries, limits) {
  if (!Array.isArray(entries)) throw folderErr('E_FOLDER_BAD_ARG', 'files 必须是数组（每项 { path, size }）', 400);
  if (!entries.length) throw folderErr('E_FOLDER_EMPTY', '文件夹是空的（没有可读取的文件）', 400);
  if (entries.length > limits.maxFiles * 4 + 64) throw folderErr('E_FOLDER_TOO_MANY_FILES', `文件数量超过上限（最多 ${limits.maxFiles} 个）`, 413);
  const accepted = [];
  const skipped = [];
  const seen = new Set();
  let total = 0;
  for (const it of entries) {
    if (!it || typeof it !== 'object') throw folderErr('E_FOLDER_BAD_ARG', 'files 每项必须是 { path, size }', 400);
    const rawPath = it.path;
    const path = normalizeFolderPath(rawPath);
    if (!path) throw folderErr('E_FOLDER_BAD_PATH', `文件路径不合法：${String(rawPath).slice(0, 80)}`, 400);
    const size = Number(it.size);
    if (!Number.isFinite(size) || size < 0) throw folderErr('E_FOLDER_BAD_SIZE', `文件大小不合法：${path}`, 400);
    if (isHiddenFolderPath(path)) { skipped.push({ path, reason: 'hidden' }); continue; }
    if (path.split('/').length > limits.maxDepth) { skipped.push({ path, reason: 'too-deep' }); continue; }
    const ext = extOfFolderPath(path);
    if (!FOLDER_ALLOWED_EXTS.has(ext)) { skipped.push({ path, reason: 'unsupported' }); continue; }
    if (size === 0) { skipped.push({ path, reason: 'empty' }); continue; }
    const key = path.toLowerCase();
    if (seen.has(key)) throw folderErr('E_FOLDER_DUPLICATE_PATH', `文件夹里有重名文件（不区分大小写）：${path}`, 400);
    seen.add(key);
    if (size > limits.maxFileBytes) throw folderErr('E_FOLDER_FILE_TOO_LARGE', `单个文件超过 ${Math.floor(limits.maxFileBytes / 1024 / 1024)} MB 上限：${path}`, 413);
    total += size;
    if (total > limits.maxTotalBytes) throw folderErr('E_FOLDER_TOO_LARGE', `文件夹总大小超过 ${Math.floor(limits.maxTotalBytes / 1024 / 1024)} MB 上限`, 413);
    if (accepted.length >= limits.maxFiles) throw folderErr('E_FOLDER_TOO_MANY_FILES', `文件数量超过上限（最多 ${limits.maxFiles} 个）`, 413);
    accepted.push({ path, size });
  }
  if (!accepted.some((f) => isHtmlFolderPath(f.path))) {
    if (skipped.some((s) => s.reason === 'too-deep')) {
      throw folderErr('E_FOLDER_TOO_DEEP', `网页文件超过了 ${limits.maxDepth} 层目录上限，请把入口页面移到较浅的目录后再试`, 413);
    }
    throw folderErr('E_FOLDER_NO_HTML', '这个文件夹里没有找到 .html / .htm 网页文件，请选择包含网页文件的文件夹', 400);
  }
  return { accepted, skipped, totalBytes: total };
}

/* ---------------- HTML 字节解码（与 server.mjs 的 decodeHtmlBytes 同口径） ---------------- */
export function decodeHtmlBytes(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return { html: b.slice(3).toString('utf8'), encoding: 'utf-8' };
  if (b[0] === 0xFF && b[1] === 0xFE) { try { return { html: new TextDecoder('utf-16le').decode(b), encoding: 'utf-16le' }; } catch { /* ignore */ } }
  if (b[0] === 0xFE && b[1] === 0xFF) { try { return { html: new TextDecoder('utf-16be').decode(b), encoding: 'utf-16be' }; } catch { /* ignore */ } }
  const head = b.slice(0, 4096).toString('latin1');
  const m = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i);
  const declared = m ? m[1].toLowerCase() : '';
  if (declared && !/^utf-?8$/.test(declared)) {
    try { return { html: new TextDecoder(declared).decode(b), encoding: declared }; } catch { /* ignore */ }
  }
  try { return { html: new TextDecoder('utf-8', { fatal: true }).decode(b), encoding: 'utf-8' }; } catch { /* ignore */ }
  try { return { html: new TextDecoder('gb18030', { fatal: true }).decode(b), encoding: 'gb18030' }; } catch { /* ignore */ }
  try { return { html: new TextDecoder('gb18030').decode(b), encoding: 'gb18030' }; } catch { /* ignore */ }
  return { html: b.toString('utf8'), encoding: 'utf-8' };
}

/* ---------------- 源预览探针（与 task-api 的 sendHtmlSource 同口径） ---------------- */
const FRAME_PROBE = '<script>(function(){var last=-1;function send(){try{var d=document.documentElement,b=document.body;var w=Math.max(d.scrollWidth||0,b?b.scrollWidth||0:0),h=Math.max(d.scrollHeight||0,b?b.scrollHeight||0:0);var key=w*100000+h;if(key!==last){last=key;try{window.parent.postMessage({__caiyeFrame:1,w:w,h:h},"*");}catch(e){}}}catch(e){}}window.addEventListener("load",function(){setTimeout(send,30)});window.addEventListener("resize",send);setTimeout(send,50);setTimeout(send,400);setTimeout(send,1200);if(window.ResizeObserver&&document.body){try{new ResizeObserver(send).observe(document.body)}catch(e){}}})();<\/script>';
export function injectFrameProbe(html) {
  let s = String(html || '');
  const idx = s.toLowerCase().lastIndexOf('</body>');
  s = idx >= 0 ? s.slice(0, idx) + FRAME_PROBE + s.slice(idx) : s + FRAME_PROBE;
  return s;
}

/* ---------------- 入口 HTML 重写（转换引擎只拿 HTML 字符串，资源走服务端绝对 URL） ---------------- */
export function folderServiceBase(origin, previewKey, entry) {
  const o = String(origin || '').replace(/\/+$/, '');
  const e = normalizeFolderPath(entry) || 'index.html';
  const dir = e.includes('/') ? e.slice(0, e.lastIndexOf('/') + 1) : '';
  const encDir = dir.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  return o + '/src/' + encodeURIComponent(previewKey) + '/' + (encDir ? encDir + '/' : '');
}
function folderEntryUrl(origin, previewKey, entry) {
  const o = String(origin || '').replace(/\/+$/, '');
  return o + '/src/' + encodeURIComponent(previewKey) + '/' + String(entry).split('/').map(encodeURIComponent).join('/');
}
function decodeEntitiesLite(s) {
  return String(s).replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
}
function getTagAttr(tag, name) {
  const re = new RegExp('\\s' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s"\'=<>`]+))', 'i');
  const m = re.exec(tag);
  if (!m) return null;
  return m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
}

/**
 * 把入口 HTML 里能解析到的站内相对引用重写成服务端绝对 URL，并注入指向服务端的 <base>。
 * 理由：转换链路把 HTML 写成 OUT/import-xxx.html 用 file:// 打开，原相对路径会指向 OUT 根而丢资源；
 *       绝对 URL 让静态资源、CSS 内部 url()、JS 运行时相对请求都回到本服务实例的 /src/<previewKey>/ 树。
 * 不做站内引用的资源（外站 http(s)、协议相对、data:、#）保持原样。
 */
export function rewriteFolderHtml(html, { origin, previewKey, entry } = {}) {
  const src = String(html || '');
  const o = String(origin || '').replace(/\/+$/, '');
  const pk = String(previewKey || '');
  const entryNorm = normalizeFolderPath(entry) || 'index.html';
  const entryUrl = folderEntryUrl(o, pk, entryNorm);
  const baseUrl = folderServiceBase(o, pk, entryNorm);
  const pkPrefix = '/src/' + encodeURIComponent(pk) + '/';

  // 原 HTML 自带的 <base href>（少见）：用作相对引用的解析基准；原标签会被移除，由我们注入的 base 取代。
  let docBase = entryUrl;
  {
    const bm = /<base\b[^>]*>/i.exec(src);
    const href = bm ? getTagAttr(bm[0], 'href') : null;
    if (href) { try { docBase = new URL(decodeEntitiesLite(href), entryUrl).href; } catch { /* ignore */ } }
  }

  const rewriteOne = (raw) => {
    const v = String(raw == null ? '' : raw).trim();
    if (!v) return raw;
    if (/^(?:#|data:|blob:|javascript:|mailto:|tel:|about:|sms:)/i.test(v)) return raw;
    if (v.startsWith('//')) return raw;
    try {
      if (v.startsWith('/')) {
        // 站内根路径（上传根 = 站点根）→ <origin>/src/<previewKey>/<去掉前导 />
        const u = new URL(v, o || 'http://placeholder.invalid');
        if (!o || u.origin !== o) return raw;
        return o + '/src/' + encodeURIComponent(pk) + '/' + u.pathname.replace(/^\/+/, '') + u.search + u.hash;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return raw; // 绝对 scheme
      const u = new URL(v, docBase);
      if (u.origin === o) {
        if (u.pathname.startsWith(pkPrefix)) return u.href;
        return o + '/src/' + encodeURIComponent(pk) + '/' + u.pathname.replace(/^\/+/, '') + u.search + u.hash;
      }
      // 相对引用解析到外站（原 HTML 自带外站 base）：重写成绝对外站 URL，避免被我们的 base 改道。
      if (docBase !== entryUrl) return u.href;
      return raw;
    } catch { return raw; }
  };
  const rewriteSrcset = (v) => {
    const s = String(v || '');
    // 普通 srcset 按逗号切；含 data: 条目时，data URI 内的逗号不是分隔符（data:...base64,xxx 2x）。
    let parts;
    if (!/data:/i.test(s)) parts = s.split(',');
    else {
      parts = []; let cur = ''; let i = 0;
      while (i < s.length) {
        if (cur.trim() === '' && /^data:/i.test(s.slice(i))) {
          let j = i; while (j < s.length && !/\s/.test(s[j])) j++;
          cur = s.slice(i, j); i = j; continue;
        }
        const ch = s[i];
        if (ch === ',') { parts.push(cur); cur = ''; i++; continue; }
        cur += ch; i++;
      }
      parts.push(cur);
    }
    return parts.map((part) => {
      const m = /^(\s*)(\S+)(\s.*)?$/.exec(part);
      if (!m) return part;
      return m[1] + rewriteOne(m[2]) + (m[3] || '');
    }).join(',');
  };
  const rewriteCssUrls = (css) => {
    let s = String(css);
    // @import "x.css"（字符串形式）；url("x.css") 形式由下面的 url() 处理覆盖。
    s = s.replace(/(@import\s+)(["'])([^"']+)\2/gi, (m0, pre, q, raw) => {
      const v = String(raw || '').trim();
      if (!v) return m0;
      const nu = rewriteOne(v);
      return nu === v ? m0 : pre + q + String(nu).replace(/"/g, '%22') + q;
    });
    return s.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi, (m0, a, b, c) => {
      const raw = a !== undefined && a !== null ? a : (b !== undefined && b !== null ? b : c);
      const v = String(raw || '').trim();
      if (!v) return m0;
      const nu = rewriteOne(v);
      if (nu === v) return m0;
      return 'url("' + String(nu).replace(/"/g, '\\"') + '")';
    });
  };
  const REWRITE_ATTRS = new Set(['src', 'poster', 'data', 'action', 'background', 'xlink:href', 'imagesrcset', 'srcset']);
  const rewriteTagAttrs = (tag, name) => {
    const isHrefTag = name === 'a' || name === 'area' || name === 'link';
    return tag.replace(/(\s)([A-Za-z_:][-A-Za-z0-9_:.]*)(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g, (m0, sp, attr, eq, qv, dq, sq, uq) => {
      const an = attr.toLowerCase();
      if (an === 'srcdoc') return m0;
      const val = dq !== undefined && dq !== null ? dq : (sq !== undefined && sq !== null ? sq : uq);
      let nv = val;
      if (an === 'style') nv = rewriteCssUrls(val);
      else if (an === 'href') { if (!isHrefTag) return m0; nv = rewriteOne(val); }
      else if (an === 'data' && name !== 'object') return m0;
      else if (an === 'background' && !(name === 'body' || name === 'table' || name === 'td' || name === 'th')) return m0;
      else if (REWRITE_ATTRS.has(an)) nv = (an === 'srcset' || an === 'imagesrcset') ? rewriteSrcset(val) : rewriteOne(val);
      else return m0;
      if (nv === val) return m0;
      const q = dq !== undefined && dq !== null ? '"' : (sq !== undefined && sq !== null ? "'" : '');
      return sp + attr + eq + q + nv + q;
    });
  };
  const findClose = (from, tag) => {
    const lower = src.toLowerCase();
    const needle = '</' + tag;
    let k = lower.indexOf(needle, from);
    while (k >= 0) {
      const after = lower[k + needle.length] || '';
      if (after === '>' || /\s/.test(after)) {
        const gt = src.indexOf('>', k);
        if (gt >= 0) return { start: k, end: gt + 1 };
      }
      k = lower.indexOf(needle, k + needle.length);
    }
    return null;
  };

  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { out += src.slice(i); break; }
    out += src.slice(i, lt);
    if (src.startsWith('<!--', lt)) {
      const e = src.indexOf('-->', lt + 4);
      if (e < 0) { out += src.slice(lt); break; }
      out += src.slice(lt, e + 3); i = e + 3; continue;
    }
    const nx = src[lt + 1] || '';
    if (nx === '!' || nx === '?') {
      const e = src.indexOf('>', lt);
      if (e < 0) { out += src.slice(lt); break; }
      out += src.slice(lt, e + 1); i = e + 1; continue;
    }
    if (nx === '/') {
      const e = src.indexOf('>', lt);
      if (e < 0) { out += src.slice(lt); break; }
      out += src.slice(lt, e + 1); i = e + 1; continue;
    }
    if (!/[A-Za-z]/.test(nx)) { out += '<'; i = lt + 1; continue; }
    // 找到标签结束的 '>'（跳过引号里的 '>'）
    let j = lt + 1; let quote = '';
    for (; j < n; j++) {
      const ch = src[j];
      if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
    }
    if (j >= n) { out += src.slice(lt); break; }
    let tag = src.slice(lt, j + 1);
    const nm = /^<([A-Za-z][A-Za-z0-9:-]*)/.exec(tag);
    const name = (nm ? nm[1] : '').toLowerCase();
    if (name === 'base') { i = j + 1; continue; } // 原 base 组件被移除，稍后注入新的
    if (name === 'meta' && /http-equiv\s*=\s*["']?\s*content-security-policy/i.test(tag)) { i = j + 1; continue; }
    let rawName = '';
    tag = rewriteTagAttrs(tag, name);
    out += tag;
    i = j + 1;
    if (name === 'style') {
      const close = findClose(i, 'style');
      if (close) { out += rewriteCssUrls(src.slice(i, close.start)); out += src.slice(close.start, close.end); i = close.end; }
      else rawName = '';
      continue;
    }
    if (name === 'script' || name === 'textarea' || name === 'title' || name === 'xmp' || name === 'iframe') {
      const close = findClose(i, name);
      if (close) { out += src.slice(i, close.end); i = close.end; }
      continue;
    }
  }
  let rw = out;
  // 入口 HTML 统一以 UTF-8 保存：把原 meta 里的非 UTF-8 charset 声明改成 utf-8，避免重写后乱码。
  rw = rw.replace(/(<meta\b[^>]*?charset\s*=\s*["']?\s*)([A-Za-z0-9_-]+)/gi, (m0, pre, cs) => (/^utf-?8$/i.test(cs) ? m0 : pre + 'utf-8'));
  // 注入 base（放在 head 起始后；没有 head 则 html 后；再没有就最前）
  const baseTag = '<base href="' + baseUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '">';
  let cut = -1;
  const hm = /<head\b[^>]*>/i.exec(rw);
  if (hm) cut = hm.index + hm[0].length;
  else { const hh = /<html\b[^>]*>/i.exec(rw); if (hh) cut = hh.index + hh[0].length; }
  if (cut >= 0) rw = rw.slice(0, cut) + baseTag + rw.slice(cut);
  else {
    const dm = /^\s*<!doctype[^>]*>/i.exec(rw);
    const pos = dm ? dm[0].length : 0;
    rw = rw.slice(0, pos) + baseTag + rw.slice(pos);
  }
  return rw;
}

/* ---------------- 会话存储（只在 OUT/.folder-uploads 下） ---------------- */
export const FOLDER_UPLOAD_DIRNAME = '.folder-uploads';
export function folderUploadsRoot(outRoot) { return join(outRoot, FOLDER_UPLOAD_DIRNAME); }
export function newFolderId() { return 'f_' + randomBytes(12).toString('hex'); }
export function isFolderId(v) { return typeof v === 'string' && /^f_[a-f0-9]{24}$/.test(v); }
export function folderSessionPaths(outRoot, folderId) {
  const dir = join(folderUploadsRoot(outRoot), folderId);
  return { dir, tree: join(dir, 'tree'), meta: join(dir, 'meta.json') };
}
function writeJsonAtomic(file, obj) {
  const tmp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try { renameSync(tmp, file); } catch (e) { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } throw e; }
}
export function readFolderMeta(outRoot, folderId) {
  if (!isFolderId(folderId)) return null;
  const p = folderSessionPaths(outRoot, folderId);
  try { return JSON.parse(readFileSync(p.meta, 'utf8')); } catch { return null; }
}
/** 清理过期/损坏会话（只处理 .folder-uploads 下合法 folderId 目录）。 */
export function cleanupExpiredFolderSessions(outRoot, limits, now = Date.now()) {
  const base = folderUploadsRoot(outRoot);
  let names = [];
  try { names = readdirSync(base); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const dir = join(base, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory()) continue;
      if (!isFolderId(name)) continue;
      const metaPath = join(dir, 'meta.json');
      let exp = 0;
      try { exp = Number(JSON.parse(readFileSync(metaPath, 'utf8')).expiresAt) || 0; } catch { exp = 0; }
      const deadline = exp || (Math.floor(st.mtimeMs) + limits.sessionTtlMs);
      if (deadline < now) { rmSync(dir, { recursive: true, force: true }); removed++; }
    } catch { /* ignore */ }
  }
  return removed;
}
export function createFolderSession(outRoot, { name, entries, entry, limits }) {
  cleanupExpiredFolderSessions(outRoot, limits);
  const { accepted, skipped, totalBytes } = classifyFolderEntries(entries, limits);
  const picked = pickEntryHtml(accepted.map((f) => f.path), entry);
  if (!picked) throw folderErr('E_FOLDER_NO_HTML', '这个文件夹里没有找到 .html / .htm 网页文件，请选择包含网页文件的文件夹', 400);
  const folderId = newFolderId();
  const paths = folderSessionPaths(outRoot, folderId);
  mkdirSync(paths.tree, { recursive: true });
  const now = Date.now();
  const meta = {
    schemaVersion: 1, folderId,
    name: String(name || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120) || '未命名文件夹',
    entry: picked, files: accepted, uploaded: [], skipped,
    fileCount: accepted.length, totalBytes, createdAt: now, expiresAt: now + limits.sessionTtlMs,
  };
  writeJsonAtomic(paths.meta, meta);
  return meta;
}
/**
 * 保存一个登记过的文件。只写会话 tree 内、只接受清单里的路径、只接受一次、大小必须与登记一致。
 */
export function storeFolderFile(outRoot, folderId, rawPath, buf, limits) {
  const meta = readFolderMeta(outRoot, folderId);
  if (!meta) throw folderErr('E_FOLDER_NOT_FOUND', '上传会话不存在或已过期，请重新选择文件夹', 404);
  if (Number(meta.expiresAt) && Number(meta.expiresAt) < Date.now()) {
    removeFolderSession(outRoot, folderId);
    throw folderErr('E_FOLDER_NOT_FOUND', '上传会话不存在或已过期，请重新选择文件夹', 404);
  }
  const path = normalizeFolderPath(rawPath);
  if (!path) throw folderErr('E_FOLDER_BAD_PATH', '文件路径不合法', 400);
  const item = (meta.files || []).find((f) => f.path === path);
  if (!item) throw folderErr('E_FOLDER_NOT_REGISTERED', `这个文件不在本次上传清单里：${path}`, 400);
  if ((meta.uploaded || []).includes(path)) throw folderErr('E_FOLDER_DUPLICATE_FILE', `这个文件已经上传过了：${path}`, 409);
  const content = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  if (content.length !== item.size) throw folderErr('E_FOLDER_SIZE_MISMATCH', `文件大小与登记不一致：${path}`, 400);
  if (content.length > limits.maxFileBytes) throw folderErr('E_FOLDER_FILE_TOO_LARGE', `单个文件超过 ${Math.floor(limits.maxFileBytes / 1024 / 1024)} MB 上限：${path}`, 413);
  const uploadedBytes = (meta.files || []).filter((f) => (meta.uploaded || []).includes(f.path)).reduce((s, f) => s + f.size, 0);
  if (uploadedBytes + content.length > limits.maxTotalBytes) throw folderErr('E_FOLDER_TOO_LARGE', `文件夹总大小超过 ${Math.floor(limits.maxTotalBytes / 1024 / 1024)} MB 上限`, 413);
  const { tree, meta: metaFile } = folderSessionPaths(outRoot, folderId);
  const treeAbs = resolve(tree);
  const abs = resolve(tree, path);
  if (abs !== treeAbs && !abs.startsWith(treeAbs + sep)) throw folderErr('E_FOLDER_BAD_PATH', '文件路径不合法', 400);
  // 父目录逐级检查：已存在必须是真实目录（不是符号链接/文件），不存在则创建。
  let cur = treeAbs;
  const segs = path.split('/');
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]);
    let st = null;
    try { st = lstatSync(cur); } catch { st = null; }
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) throw folderErr('E_FOLDER_BAD_PATH', '文件路径不合法（目录冲突或符号链接）', 400);
    } else {
      mkdirSync(cur, { mode: 0o700 });
    }
  }
  let targetStat = null;
  try { targetStat = lstatSync(abs); } catch { targetStat = null; }
  if (targetStat) throw folderErr('E_FOLDER_DUPLICATE_FILE', `目标文件已存在，拒绝覆盖：${path}`, 409);
  writeFileSync(abs, content, { flag: 'wx', mode: 0o600 });
  try { if (lstatSync(abs).isSymbolicLink() || !statSync(abs).isFile()) throw new Error('not-regular-file'); } catch (e) { try { rmSync(abs, { force: true }); } catch { /* ignore */ } throw folderErr('E_FOLDER_BAD_PATH', '文件写入校验失败', 500); }
  meta.uploaded = (meta.uploaded || []).concat(path);
  writeJsonAtomic(metaFile, meta);
  return { path, size: content.length, uploaded: meta.uploaded.length, total: (meta.files || []).length, complete: meta.uploaded.length === (meta.files || []).length };
}
export function completeFolderSession(outRoot, folderId, limits) {
  const meta = readFolderMeta(outRoot, folderId);
  if (!meta) throw folderErr('E_FOLDER_NOT_FOUND', '上传会话不存在或已过期，请重新选择文件夹', 404);
  if (Number.isFinite(Number(meta.expiresAt)) && Number(meta.expiresAt) < Date.now()) {
    removeFolderSession(outRoot, folderId);
    throw folderErr('E_FOLDER_NOT_FOUND', '上传会话不存在或已过期，请重新选择文件夹', 404);
  }
  const up = new Set(meta.uploaded || []);
  const missing = (meta.files || []).map((f) => f.path).filter((p) => !up.has(p));
  if (missing.length) throw folderErr('E_FOLDER_INCOMPLETE', `文件夹还没有上传完（缺 ${missing.length} 个文件，例如 ${missing.slice(0, 3).join('、')}），请重试`, 400);
  const { tree } = folderSessionPaths(outRoot, folderId);
  const treeAbs = resolve(tree);
  if (!existsSync(treeAbs)) throw folderErr('E_FOLDER_NOT_FOUND', '上传会话不存在或已过期，请重新选择文件夹', 404);
  // 上传期间不允许内容被替换：逐个 lstat + 大小核对。
  for (const f of meta.files || []) {
    const abs = resolve(treeAbs, f.path);
    if (!(abs === treeAbs || abs.startsWith(treeAbs + sep))) throw folderErr('E_FOLDER_BAD_PATH', '文件路径不合法', 400);
    let st = null;
    try { st = lstatSync(abs); } catch { st = null; }
    if (!st || st.isSymbolicLink() || !st.isFile()) throw folderErr('E_FOLDER_INCOMPLETE', `文件夹资源不完整或已被改动：${f.path}`, 400);
    if (st.size !== f.size) throw folderErr('E_FOLDER_SIZE_MISMATCH', `文件大小与登记不一致：${f.path}`, 400);
  }
  return { meta, tree: treeAbs };
}
export function removeFolderSession(outRoot, folderId) {
  if (!isFolderId(folderId)) return false;
  const base = resolve(folderUploadsRoot(outRoot));
  const dir = resolve(base, folderId);
  if (!dir.startsWith(base + sep)) return false;
  try { rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; }
}

/* ---------------- 版本源写入 / 预览树 ---------------- */
function safeVersionDir(outRoot, taskId, versionId) {
  const vdir = resolve(outRoot, String(taskId), String(versionId));
  const rootAbs = resolve(outRoot);
  if (!(vdir === rootAbs || vdir.startsWith(rootAbs + sep))) throw folderErr('E_FOLDER_BAD_PATH', '任务/版本路径不合法', 400);
  return vdir;
}
function writeFolderVersionFiles({ outRoot, vdir, previewKey, siteRel, entry, origin, taskId, versionId, fileCount, totalBytes, cleanupTree }) {
  const pweb = resolve(outRoot, previewKey, 'web');
  if (existsSync(pweb)) throw folderErr('E_FOLDER_EXISTS', '预览目录已存在', 409);
  mkdirSync(dirname(pweb), { recursive: true });
  const siteAbs = resolve(outRoot, siteRel);
  let madePreview = false;
  try {
    cpSyncTree(siteAbs, pweb);
    madePreview = true;
    const entryAbs = resolve(siteAbs, entry);
    if (!(entryAbs === siteAbs || entryAbs.startsWith(siteAbs + sep))) throw folderErr('E_FOLDER_BAD_PATH', '入口路径不合法', 400);
    const entryBuf = readFileSync(entryAbs);
    const decoded = decodeHtmlBytes(entryBuf);
    const rewritten = rewriteFolderHtml(decoded.html, { origin, previewKey, entry });
    const outBuf = Buffer.from(rewritten, 'utf8');
    writeFileSync(join(vdir, 'source.html'), outBuf);
    mkdirSync(join(vdir, 'derived'), { recursive: true });
    writeFileSync(join(vdir, 'derived', 'runnable.html'), outBuf);
    const sha256 = createHash('sha256').update(outBuf).digest('hex');
    return {
      htmlName: basename(entry), htmlPath: join(vdir, 'source.html'), previewKey,
      sha256, bytes: outBuf.length,
      entry, siteDir: siteRel.split(sep).join('/'), folder: true,
      fileCount: Number(fileCount) || 0, totalBytes: Number(totalBytes) || 0,
      dirs: [vdir, resolve(outRoot, previewKey)],
    };
  } catch (e) {
    if (madePreview) { try { rmSync(resolve(outRoot, previewKey), { recursive: true, force: true }); } catch { /* ignore */ } }
    try { rmSync(siteAbs, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(join(vdir, 'source.html'), { force: true }); } catch { /* ignore */ }
    if (cleanupTree) { try { rmSync(cleanupTree, { recursive: true, force: true }); } catch { /* ignore */ } }
    throw e;
  }
}
function cpSyncTree(src, dst) {
  // Node 16.7+ 的 fs.cpSync；自己实现一份递归拷贝以便在任何 node 上行为一致，并跳过符号链接。
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    const s = join(src, name); const d = join(dst, name);
    const st = lstatSync(s);
    if (st.isSymbolicLink()) throw folderErr('E_FOLDER_BAD_PATH', '资源目录里不允许符号链接', 400);
    if (st.isDirectory()) cpSyncTree(s, d);
    else if (st.isFile()) writeFileSync(d, readFileSync(s), { mode: 0o600 });
  }
}
/** 把会话树移入 OUT/<task>/<version>/site，并生成预览树与转换用入口 HTML。 */
export function materializeFolderVersion(outRoot, { taskId, versionId, previewKey, meta, entry, origin }) {
  const vdir = safeVersionDir(outRoot, taskId, versionId);
  const siteAbs = join(vdir, 'site');
  if (existsSync(siteAbs)) throw folderErr('E_FOLDER_EXISTS', '版本的资源目录已存在', 409);
  mkdirSync(vdir, { recursive: true });
  const session = folderSessionPaths(outRoot, meta.folderId);
  const treeAbs = resolve(session.tree);
  let siteRel = join(String(taskId), String(versionId), 'site');
  try {
    renameSync(treeAbs, siteAbs);
  } catch (e) {
    // 跨设备等 rename 失败：退化为拷贝 + 删除会话树
    try { cpSyncTree(treeAbs, siteAbs); rmSync(treeAbs, { recursive: true, force: true }); } catch (e2) { throw folderErr('E_FOLDER_COMMIT', '保存文件夹资源失败：' + ((e2 && e2.message) || e), 500); }
  }
  try {
    return writeFolderVersionFiles({
      outRoot, vdir, previewKey, siteRel, entry, origin, taskId, versionId,
      fileCount: meta.fileCount, totalBytes: meta.totalBytes, cleanupTree: session.dir,
    });
  } finally {
    // 无论成败，会话目录（只剩下 meta.json）都清掉；资源已移入版本目录或被回滚删除。
    try { rmSync(session.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
/** reconvert / 新版本：从已有版本的 site 树复制一份资源，并生成新版本源与预览树。 */
export function cloneFolderVersion(outRoot, { taskId, versionId, previewKey, fromSource, origin }) {
  const vdir = safeVersionDir(outRoot, taskId, versionId);
  const fromSite = resolve(outRoot, String(fromSource.siteDir || ''));
  const rootAbs = resolve(outRoot);
  if (!(fromSite === rootAbs || fromSite.startsWith(rootAbs + sep))) throw folderErr('E_FOLDER_BAD_PATH', '源资源目录不合法', 400);
  if (!fromSource.siteDir || !fromSource.entry) throw folderErr('E_FOLDER_SOURCE_MISSING', '文件夹版本的资源信息缺失', 409);
  const entry = normalizeFolderPath(fromSource.entry);
  if (!entry) throw folderErr('E_FOLDER_BAD_PATH', '入口路径不合法', 400);
  const entryAbs = resolve(fromSite, entry);
  if (!(entryAbs === fromSite || entryAbs.startsWith(fromSite + sep)) || !existsSync(entryAbs)) {
    throw folderErr('E_FOLDER_SOURCE_MISSING', '文件夹版本的网页资源不在了，请重新上传文件夹', 409);
  }
  const siteAbs = join(vdir, 'site');
  if (existsSync(siteAbs)) throw folderErr('E_FOLDER_EXISTS', '版本的资源目录已存在', 409);
  mkdirSync(vdir, { recursive: true });
  try { cpSyncTree(fromSite, siteAbs); } catch (e) { try { rmSync(siteAbs, { recursive: true, force: true }); } catch { /* ignore */ } throw e; }
  const siteRel = join(String(taskId), String(versionId), 'site');
  return writeFolderVersionFiles({
    outRoot, vdir, previewKey, siteRel, entry, origin, taskId, versionId,
    fileCount: fromSource.fileCount, totalBytes: fromSource.totalBytes,
  });
}
/** 按当前 origin 重新生成转换用 HTML（source.html 里存的是保存时的 origin；端口变了也不影响转换）。 */
export function buildConvertHtml({ outRoot, source, origin }) {
  const src = source || {};
  const entry = normalizeFolderPath(src.entry);
  if (!src.siteDir || !entry) throw folderErr('E_FOLDER_SOURCE_MISSING', '文件夹版本的资源信息缺失，请重新上传文件夹', 409);
  const siteAbs = resolve(outRoot, String(src.siteDir));
  const rootAbs = resolve(outRoot);
  if (!(siteAbs === rootAbs || siteAbs.startsWith(rootAbs + sep))) throw folderErr('E_FOLDER_BAD_PATH', '源资源目录不合法', 400);
  const entryAbs = resolve(siteAbs, entry);
  if (!(entryAbs === siteAbs || entryAbs.startsWith(siteAbs + sep))) throw folderErr('E_FOLDER_BAD_PATH', '入口路径不合法', 400);
  if (!existsSync(entryAbs)) throw folderErr('E_FOLDER_SOURCE_MISSING', '文件夹版本的网页源文件不在了，请重新上传文件夹', 409);
  const decoded = decodeHtmlBytes(readFileSync(entryAbs));
  const rewritten = rewriteFolderHtml(decoded.html, { origin, previewKey: src.previewKey, entry });
  return Buffer.from(rewritten, 'utf8');
}

/* ---------------- 源预览静态路由：/src/<previewKey>/<相对路径> → OUT/<previewKey>/web/<相对路径> ---------------- */
export function serveFolderPreview(req, res, { outRoot, pathname }) {
  const notFound = () => { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }); res.end('not found'); };
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' }); res.end('method not allowed'); return; }
  const m = /^\/src\/([^/]+)\/(.*)$/.exec(String(pathname || ''));
  if (!m) return notFound();
  let pk, rel;
  try { pk = decodeURIComponent(m[1]); rel = decodeURIComponent(m[2]); } catch { return notFound(); }
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(pk)) return notFound();
  if (!rel || rel.endsWith('/')) rel = (rel || '') + 'index.html';
  const norm = normalizeFolderPath(rel);
  if (!norm) return notFound();
  const ext = extOfFolderPath(norm);
  if (!FOLDER_ALLOWED_EXTS.has(ext)) return notFound();
  const webRoot = resolve(outRoot, pk, 'web');
  let realRoot;
  try { realRoot = realpathSync(webRoot); } catch { return notFound(); }
  // webRoot 自身必须是 OUT 内的真实目录（不是符号链接），防止被替换成指向 OUT 外的链接。
  let realOut;
  try { realOut = realpathSync(resolve(outRoot)); } catch { return notFound(); }
  if (!(realRoot === realOut || realRoot.startsWith(realOut + sep))) return notFound();
  try { if (lstatSync(webRoot).isSymbolicLink()) return notFound(); } catch { return notFound(); }
  const abs = resolveFoldEntry(realRoot, norm);
  if (!abs) return notFound();
  if (!(abs === realRoot || abs.startsWith(realRoot + sep))) return notFound();
  let real;
  try { real = realpathSync(abs); } catch { return notFound(); }
  if (!(real === realRoot || real.startsWith(realRoot + sep))) return notFound();
  let st;
  try { st = statSync(real); } catch { return notFound(); }
  if (!st.isFile()) return notFound();
  if (st.size > 64 * 1024 * 1024) { res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('too large'); return; }
  const headers = {
    'Content-Type': folderMimeOf(norm),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
  };
  if (ext === '.html' || ext === '.htm') {
    headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads';
    let html = '';
    try { html = injectFrameProbe(decodeHtmlBytes(readFileSync(real)).html); } catch { return notFound(); }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : html);
    return;
  }
  headers['Content-Length'] = String(st.size);
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(real).on('error', () => { try { res.destroy(); } catch { /* ignore */ } }).pipe(res);
}

/**
 * 在 root 内按段解析路径：不跟随符号链接；某段不存在时用 NFC 等价名在目录里找实际条目
 * （macOS 落盘常是 NFD，HTML 里引用常是 NFC，两边要能对上）。
 * 返回实际绝对路径或 null。
 */
function resolveFoldEntry(root, rel) {
  const segs = String(rel).split('/');
  let cur = root;
  for (const seg of segs) {
    let next = join(cur, seg);
    let st = null;
    try { st = lstatSync(next); } catch { st = null; }
    if (!st) {
      let names = [];
      try { names = readdirSync(cur); } catch { return null; }
      const key = seg.normalize('NFC');
      const hit = names.find((n) => n.normalize('NFC') === key);
      if (!hit) return null;
      next = join(cur, hit);
      try { st = lstatSync(next); } catch { return null; }
    }
    if (st.isSymbolicLink()) return null;
    cur = next;
  }
  return cur;
}

export default {
  FOLDER_LIMITS_DEFAULTS, folderLimits, FOLDER_ALLOWED_EXTS, normalizeFolderPath, pickEntryHtml, classifyFolderEntries,
  decodeHtmlBytes, rewriteFolderHtml, folderServiceBase, createFolderSession, storeFolderFile, completeFolderSession,
  removeFolderSession, readFolderMeta, cleanupExpiredFolderSessions, materializeFolderVersion, cloneFolderVersion,
  buildConvertHtml, serveFolderPreview, isFolderId, folderSessionPaths, injectFrameProbe,
};

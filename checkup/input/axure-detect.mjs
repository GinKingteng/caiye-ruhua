/**
 * Axure HTML 包识别（纯函数）
 *
 * 导出：
 *   isAxureHtml(htmlText) -> boolean
 *   extractJsonAfter(text, marker) -> object|null   （对 JS 中的 `$axure.loadDocument({...})` 做括号配对抽取，不 eval）
 *   parseDocumentJs(text) -> { sitemap:{name,url,children}[], startPage, version, hasDocument }
 *   extractPageData(htmlText) -> { pageName, pageId?, pageWidth?, pageHeight?, hasCurrentPage }
 *   detectAxure(input) -> { isAxure, hasDocumentJs, hasDataJs, hasAxureScripts, pageEntries:[{name,url,path,title}], startPage, version, warnings, limits }
 *
 * input 可为：Map<string,Buffer>、{entries:[{name,data}]}、string[]（仅文件名）、zip Buffer 或单页 HTML 文本。
 */

import { readZipEntries, isZipBuffer } from '../safety/zip-read.mjs';

export function isAxureHtml(htmlText) {
  if (typeof htmlText !== 'string') return false;
  return /\$axure\s*\.\s*loadCurrentPage\s*\(/.test(htmlText) || /resources\/scripts\/axure\//.test(htmlText);
}

/**
 * 从 marker 后抽取平衡的 JSON 对象/数组字面量（尊重字符串与转义）。失败返回 null。
 */
export function extractJsonAfter(text, marker) {
  if (typeof text !== 'string' || !marker) return null;
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  let i = idx + marker.length;
  // 跳到 JSON 起点：跳过空白与 '('
  while (i < text.length && /[\s(]/.test(text[i])) i++;
  if (i >= text.length) return null;
  const openCh = text[i];
  if (openCh !== '{' && openCh !== '[') return null;
  const closeCh = openCh === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let quote = '';
  let esc = false;
  const start = i;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) {
        const raw = text.slice(start, i + 1);
        try {
          // 单引号/尾逗号等非严格 JSON：先尝试直接解析，再尝试宽松转换
          return JSON.parse(raw);
        } catch {
          try {
            return JSON.parse(raw.replace(/,\s*([}\]])/g, '$1'));
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function walkSitemap(nodes, out, depth = 0) {
  if (!Array.isArray(nodes) || depth > 20) return;
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    if (n.type === 'folder' || n.pageName === undefined && n.url === undefined) {
      walkSitemap(n.children, out, depth + 1);
      continue;
    }
    const name = String(n.pageName ?? n.name ?? n.url ?? '').trim();
    const url = n.url ? String(n.url) : '';
    if (name || url) out.push({ name: name || url.replace(/\.html?$/i, ''), url, pageName: name, type: n.type || 'page' });
    if (Array.isArray(n.children)) walkSitemap(n.children, out, depth + 1);
  }
}

function detectVersionFromDocument(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const cfg = doc.configuration || {};
  const cands = [cfg.axureVersion, cfg.version, doc.version, cfg.generatorVersion, doc.axureVersion];
  for (const c of cands) {
    if (c == null) continue;
    const s = String(c);
    if (/^\d+$/.test(s)) return s;
    const m = s.match(/(\d+)(?:\.\d+)?/);
    if (m) return m[1];
  }
  return null;
}

/** 解析 data/document.js */
export function parseDocumentJs(text) {
  const out = { sitemap: [], startPage: null, version: null, hasDocument: false, title: '' };
  if (typeof text !== 'string') return out;
  const doc = extractJsonAfter(text, '$axure.loadDocument');
  if (!doc || typeof doc !== 'object') return out;
  out.hasDocument = true;
  const sm = doc.sitemap || {};
  const roots = sm.rootNodes || sm.nodes || [];
  walkSitemap(roots, out.sitemap);
  out.startPage = out.sitemap.length ? out.sitemap[0].url || out.sitemap[0].name : null;
  out.version = detectVersionFromDocument(doc);
  if (typeof doc.configuration?.defaultPageName === 'string') out.title = doc.configuration.defaultPageName;
  return out;
}

/** 从单页 HTML 里读 $axure.loadCurrentPage */
export function extractPageData(htmlText) {
  const out = { pageName: '', pageId: null, pageWidth: null, pageHeight: null, hasCurrentPage: false };
  if (typeof htmlText !== 'string') return out;
  const page = extractJsonAfter(htmlText, '$axure.loadCurrentPage');
  if (!page || typeof page !== 'object') return out;
  out.hasCurrentPage = true;
  const p = page.page || page;
  if (typeof p.name === 'string') out.pageName = p.name;
  if (typeof p.url === 'string' && !out.pageName) out.pageName = p.url.replace(/\.html?$/i, '');
  const st = p.style?.size || p.size || {};
  if (Number.isFinite(Number(st.width))) out.pageWidth = Number(st.width);
  if (Number.isFinite(Number(st.height))) out.pageHeight = Number(st.height);
  return out;
}

function toEntries(input) {
  // 返回 [{name, data:Buffer|null}] 或 null（单页 HTML 文本）
  if (input == null) return [];
  if (typeof input === 'string') {
    // 看起来像 HTML 文本 → null；看起来像路径→ 不支持（由调用方读成 buffer）
    return input.includes('<html') || input.includes('<!doctype') ? null : [];
  }
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (isZipBuffer(buf)) {
      try {
        const map = readZipEntries(buf);
        return [...map.entries()].map(([name, data]) => ({ name, data }));
      } catch {
        return [];
      }
    }
    const text = buf.toString('utf8');
    return text.includes('<html') || text.includes('<!doctype') ? null : [];
  }
  if (input instanceof Map) return [...input.entries()].map(([name, data]) => ({ name, data }));
  if (Array.isArray(input)) {
    if (!input.length) return [];
    if (typeof input[0] === 'string') return input.map(name => ({ name, data: null }));
    return input.map(e => ({ name: String(e?.name ?? e?.path ?? ''), data: e?.data ?? null }));
  }
  if (typeof input === 'object' && Array.isArray(input.entries)) {
    return input.entries.map(e => (typeof e === 'string' ? { name: e, data: null } : { name: String(e?.name ?? ''), data: e?.data ?? null }));
  }
  return [];
}

function decodeName(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * 识别一个压缩包/页面集合是否为 Axure HTML 导出，并抽取页面列表。
 * 对通用 zip 只依赖文件名 + 少量内容（document.js / 首页 HTML 头部）。
 */
export function detectAxure(input) {
  const warnings = [];
  const limits = [];
  const result = {
    isAxure: false, hasDocumentJs: false, hasDataJs: false, hasAxureScripts: false,
    pageEntries: [], startPage: null, version: null, mode: 'unknown', warnings, limits,
  };
  let entries = toEntries(input);
  let singleText = null;
  if (entries === null) {
    singleText = typeof input === 'string' ? input : Buffer.from(input).toString('utf8');
    entries = [];
  }
  const names = entries.map(e => e.name);
  const nameSet = new Set(names);
  const byLower = new Map(names.map(n => [n.toLowerCase(), n]));
  const getData = (entry) => {
    if (entry.data) return entry.data;
    return null;
  };
  const findEntry = (path) => {
    const lower = path.toLowerCase();
    const exact = entries.find(e => e.name === path);
    if (exact) return exact;
    const ci = byLower.get(lower);
    return ci ? entries.find(e => e.name === ci) : null;
  };

  // 1) data/document.js
  const docEntry = findEntry('data/document.js') || entries.find(e => /(^|\/)data\/document\.js$/i.test(e.name));
  let docInfo = null;
  if (docEntry) {
    result.hasDocumentJs = true;
    const text = (getData(docEntry) || Buffer.alloc(0)).toString('utf8');
    docInfo = parseDocumentJs(text);
    result.version = docInfo.version;
    result.startPage = docInfo.startPage;
  }
  // 2) data.js / axure 脚本
  result.hasDataJs = names.some(n => /(^|\/)data\.js$/i.test(n) || /(^|\/)document\.js$/i.test(n));
  result.hasAxureScripts = names.some(n => /^resources\/scripts\/axure\//i.test(n)) || /resources\/scripts\/axure\//.test(singleText || '');
  const htmlEntries = entries.filter(e => /\.html?$/i.test(e.name));
  let htmlSaysAxure = false;
  for (const e of htmlEntries.slice(0, 5)) {
    const data = getData(e);
    if (!data) continue;
    if (isAxureHtml(data.subarray(0, 8192).toString('utf8'))) { htmlSaysAxure = true; break; }
  }

  result.isAxure = !!(docEntry || htmlSaysAxure || (result.hasAxureScripts && (result.hasDataJs || htmlEntries.length > 0)));

  if (result.isAxure) {
    if (docInfo && docInfo.sitemap.length) {
      for (const it of docInfo.sitemap) {
        const url = it.url || `${it.name}.html`;
        const decoded = decodeName(url);
        const target = findEntry(decoded) || findEntry(url) || findEntry(decoded.replace(/^\//, '')) ||
          entries.find(e => e.name.split('/').pop().toLowerCase() === decoded.split('/').pop().toLowerCase());
        if (!target) {
          warnings.push({ code: 'MASTER_UNRESOLVED', detail: `站点地图中的页面「${it.name}」找不到对应 HTML 文件（${decoded}）` });
          continue;
        }
        result.pageEntries.push({ name: it.name || decoded.replace(/\.html?$/i, ''), url: decoded, path: target.name, title: it.name });
      }
      // 记录没有进 sitemap 的页面文件（不自动加入，避免把母版/组件页算成页面）
      const listed = new Set(result.pageEntries.map(p => p.path));
      const extra = htmlEntries.filter(e => !listed.has(e.name) && !/(^|\/)start\.html?$/i.test(e.name) && !/(^|\/)index\.html?$/i.test(e.name) && !/^resources\//i.test(e.name) && !/^files\//i.test(e.name));
      if (extra.length) limits.push(`站点地图外的 HTML 文件 ${extra.length} 个未纳入页面（可能是母版/组件/嵌入页）`);
    } else {
      // 无 sitemap：取顶层 html（排除 start/resources）
      for (const e of htmlEntries) {
        if (/^resources\//i.test(e.name) || /(^|\/)start\.html?$/i.test(e.name)) continue;
        if (e.name.split('/').length > 2) continue;
        const name = e.name.split('/').pop().replace(/\.html?$/i, '');
        result.pageEntries.push({ name, url: e.name, path: e.name, title: name });
      }
      warnings.push({ code: 'AXURE_VERSION_UNKNOWN', detail: result.version ? '站点地图缺失，页面列表取自 HTML 文件' : '未识别到 Axure 版本或站点地图，页面列表取自 HTML 文件' });
    }
    if (!result.version) warnings.push({ code: 'AXURE_VERSION_UNKNOWN', detail: '未能识别 Axure 版本号' });
    if (!result.pageEntries.length) {
      warnings.push({ code: 'MASTER_UNRESOLVED', detail: 'Axure 包中未找到可用页面' });
    }
    result.mode = 'axure-html';
    return result;
  }

  // 3) 单页 HTML 文本
  if (singleText !== null) {
    if (isAxureHtml(singleText)) {
      const pd = extractPageData(singleText);
      result.isAxure = true;
      result.mode = 'axure-single';
      const name = pd.pageName || 'page';
      result.pageEntries.push({ name, url: '', path: name, title: name });
      result.startPage = name;
      result.version = null;
      warnings.push({ code: 'AXURE_SINGLE_MODE', detail: '单页 Axure HTML：仅解析当前页，页面跳转不可校验' });
      return result;
    }
    result.mode = 'html-single';
    return result;
  }

  // 4) 普通 HTML 压缩包
  const genericPages = htmlEntries
    .filter(e => !/^resources\//i.test(e.name) && !/^__MACOSX\//i.test(e.name) && !/(^|\/)start\.html?$/i.test(e.name))
    .filter(e => e.name.split('/').length <= 3);
  result.pageEntries = genericPages.map(e => {
    const base = e.name.split('/').pop();
    const name = base.replace(/\.html?$/i, '');
    return { name, url: e.name, path: e.name, title: name };
  });
  result.mode = 'html-zip';
  if (result.pageEntries.length === 0) warnings.push({ code: 'GENERIC_HTML_PARTIAL', detail: '压缩包中未找到 HTML 页面' });
  if (result.pageEntries.length === 1) limits.push('压缩包内只有一个 HTML 页面');
  return result;
}

export default { isAxureHtml, extractJsonAfter, parseDocumentJs, extractPageData, detectAxure };

/**
 * HTML / Axure HTML 包 → 统一 IR
 *
 * 只用 Node 内置能力（正则/手写 tokenizer + 轻量 DOM 树），不引入外部依赖，不启动浏览器。
 * 坐标：无真实渲染布局，按文档顺序做确定性估算（parseReport.limits 中明确说明）。
 *
 * 导出：
 *   parseHtmlToIr(filePathOrBuffer, opts?) -> IR（finalize 后） async
 *   buildIrFromHtml(filePathOrBuffer, opts?) -> 同 parseHtmlToIr（别名） async
 *   parseHtmlDocument(htmlText, opts?) -> { page, title, warnings, limits }  （纯函数，供测试）
 *   htmlToIr(htmlText, opts?) -> IR（纯函数）
 *   tokenizeHtml / buildDomTree / mapHtmlTag（供测试）
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fail } from '../errors.mjs';
import { finalizeIr, mapNodeType, IR_SCHEMA, naturalCompare } from '../ir.mjs';
import { readZipEntries, isZipBuffer } from '../safety/zip-read.mjs';
import { detectAxure, extractPageData, isAxureHtml } from './axure-detect.mjs';
import { LIMITS } from './limits.mjs';

/* ================================ 实体解码 ================================ */

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™',
  mdash: '—', ndash: '–', hellip: '…', middot: '·', bull: '•', times: '×', divide: '÷',
  laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', yen: '¥', euro: '€',
  pound: '£', deg: '°', plusmn: '±', ne: '≠', le: '≤', ge: '≥', larr: '←', rarr: '→', uarr: '↑', darr: '↓',
};

export function decodeEntities(s) {
  if (typeof s !== 'string' || !s.includes('&')) return s || '';
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    const v = NAMED_ENTITIES[body.toLowerCase()];
    return v !== undefined ? v : m;
  });
}

function collapseText(s) {
  return String(s || '').replace(/[\u00a0]/g, ' ').replace(/\s+/g, ' ').trim();
}

/* ================================ tokenizer ================================ */

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'title', 'textarea']);

export function tokenizeHtml(html) {
  const tokens = [];
  const src = String(html || '');
  const n = src.length;
  let i = 0;
  const esc = (s) => s;
  const readTag = (start) => {
    let j = start + 1;
    let closing = false;
    if (src[j] === '/') { closing = true; j++; }
    let name = '';
    while (j < n && /[a-zA-Z0-9:_-]/.test(src[j])) name += src[j++];
    const attrs = {};
    if (!closing) {
      let selfClosing = false;
      while (j < n) {
        while (j < n && /\s/.test(src[j])) j++;
        if (j >= n) break;
        if (src[j] === '>') { j++; break; }
        if (src[j] === '/' && src[j + 1] === '>') { selfClosing = true; j += 2; break; }
        if (src[j] === '/') { j++; continue; }
        let an = '';
        while (j < n && !/[\s=/>]/.test(src[j])) an += src[j++];
        if (!an) { j++; continue; }
        while (j < n && /\s/.test(src[j])) j++;
        let av = '';
        if (src[j] === '=') {
          j++;
          while (j < n && /\s/.test(src[j])) j++;
          if (src[j] === '"' || src[j] === "'") {
            const q = src[j++];
            const s = j;
            while (j < n && src[j] !== q) j++;
            av = src.slice(s, j);
            if (j < n) j++;
          } else {
            const s = j;
            while (j < n && !/[\s>]/.test(src[j])) j++;
            av = src.slice(s, j);
          }
        }
        attrs[an.toLowerCase()] = decodeEntities(av);
      }
      return { closing: false, name: name.toLowerCase(), attrs, selfClosing, end: j };
    }
    while (j < n && src[j] !== '>') j++;
    if (j < n) j++;
    return { closing: true, name: name.toLowerCase(), attrs: {}, selfClosing: false, end: j };
  };

  const MAX_TOKENS = 400000;
  while (i < n && tokens.length < MAX_TOKENS) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      if (i < n) tokens.push({ type: 'text', text: src.slice(i) });
      break;
    }
    if (lt > i) tokens.push({ type: 'text', text: src.slice(i, lt) });
    if (src.startsWith('<!--', lt)) {
      const e = src.indexOf('-->', lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const e = src.indexOf(']]>', lt + 9);
      if (e > lt) tokens.push({ type: 'text', text: src.slice(lt + 9, e) });
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (src[lt + 1] === '!' || src[lt + 1] === '?') {
      const e = src.indexOf('>', lt);
      i = e < 0 ? n : e + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(src[lt + 1] || '') && src[lt + 1] !== '/') {
      tokens.push({ type: 'text', text: '<' });
      i = lt + 1;
      continue;
    }
    const tag = readTag(lt);
    if (!tag.name) {
      tokens.push({ type: 'text', text: '<' });
      i = lt + 1;
      continue;
    }
    i = tag.end;
    if (!tag.closing && RAW_TEXT_TAGS.has(tag.name)) {
      const closeRe = new RegExp(`</${tag.name}\\s*>`, 'i');
      const rest = src.slice(i);
      const m = closeRe.exec(rest);
      const content = m ? rest.slice(0, m.index) : rest;
      tokens.push({ type: 'element', name: tag.name, attrs: tag.attrs, selfClosing: tag.selfClosing });
      if (content) tokens.push({ type: 'rawtext', text: content });
      tokens.push({ type: 'end', name: tag.name });
      i = m ? i + m.index + m[0].length : n;
      continue;
    }
    if (tag.closing) tokens.push({ type: 'end', name: tag.name });
    else tokens.push({ type: 'element', name: tag.name, attrs: tag.attrs, selfClosing: tag.selfClosing || VOID_TAGS.has(tag.name) });
  }
  if (i < n && tokens.length >= MAX_TOKENS) tokens.push({ type: 'text', text: '<!-- TRUNCATED -->' });
  return tokens;
}

/* ================================ DOM 树 ================================ */

const AUTO_CLOSE = {
  p: ['p'], li: ['li'], td: ['td', 'th'], th: ['td', 'th'], tr: ['tr', 'td', 'th'],
  option: ['option'], thead: ['tbody', 'tfoot'], tbody: ['tbody', 'tfoot'], tfoot: ['tbody'],
  dt: ['dt', 'dd'], dd: ['dt', 'dd'], colgroup: ['colgroup'], rt: ['rt', 'rp'], rp: ['rt', 'rp'],
};

export function buildDomTree(tokens) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  for (const t of tokens) {
    if (t.type === 'text' || t.type === 'rawtext') {
      const parent = top();
      parent.children.push({ tag: '#text', text: t.text, raw: t.type === 'rawtext', children: [], parent });
    } else if (t.type === 'element') {
      const name = t.name;
      const ac = AUTO_CLOSE[name];
      if (ac) {
        // 只在栈顶向上可快速到达时关闭（避免把整个树压平）
        for (let k = stack.length - 1; k >= 1 && k >= stack.length - 3; k--) {
          if (ac.includes(stack[k].tag)) { stack.length = k; break; }
        }
      }
      const el = { tag: name, attrs: t.attrs || {}, children: [], parent: top() };
      top().children.push(el);
      if (!t.selfClosing) stack.push(el);
    } else if (t.type === 'end') {
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === t.name) { stack.length = k; break; }
      }
    }
  }
  return root;
}

/* ================================ 工具 ================================ */

function parseStyleAttr(s) {
  const out = {};
  if (!s || typeof s !== 'string') return out;
  for (const part of s.split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const k = part.slice(0, i).trim().toLowerCase();
    const v = part.slice(i + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

function parsePx(v) {
  if (v == null) return undefined;
  const s = String(v).trim().toLowerCase();
  if (!s || s === 'auto' || s === 'none' || s === 'initial' || s === 'inherit') return undefined;
  const m = /^(-?\d+(?:\.\d+)?)(px)?$/.exec(s);
  if (m) return Number(m[1]);
  if (s.endsWith('rem')) { const n = parseFloat(s); return Number.isFinite(n) ? n * 16 : undefined; }
  if (s.endsWith('em')) { const n = parseFloat(s); return Number.isFinite(n) ? n * 16 : undefined; }
  return undefined;
}

function normalizeFontWeight(v) {
  if (v == null) return undefined;
  const s = String(v).trim().toLowerCase();
  if (s === 'bold' || s === 'bolder') return 700;
  if (s === 'normal' || s === 'lighter') return 400;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

function styleFromAttrs(attrs) {
  const css = parseStyleAttr(attrs.style || '');
  const style = {};
  if (css.color) style.color = css.color;
  if (css['background-color']) style.fill = css['background-color'];
  else if (css.background && !/^url\(|gradient/i.test(css.background)) style.fill = css.background.split(/\s+/)[0];
  const fs = parsePx(css['font-size']);
  if (fs && fs > 0) style.fontSize = fs;
  const fw = normalizeFontWeight(css['font-weight']);
  if (fw) style.fontWeight = fw;
  if (css['font-family']) style.fontFamily = css['font-family'].split(',')[0].trim().replace(/^['"]|['"]$/g, '');
  if (css['line-height']) {
    const lh = parsePx(css['line-height']);
    if (lh) style.lineHeight = lh;
    else { const n = Number(css['line-height']); if (Number.isFinite(n) && n > 0 && n < 5) style.lineHeight = Math.round(n * (fs || 16) * 100) / 100; }
  }
  if (css['text-align']) style.textAlign = css['text-align'];
  // 溢出/换行：VS-03 靠它们区分「可滚动容器」与「固定盒子截断」，不解析会让 height/width 估算误报
  if (css.overflow) style.overflow = css.overflow;
  if (css['overflow-x']) style.overflowX = css['overflow-x'];
  if (css['overflow-y']) style.overflowY = css['overflow-y'];
  if (css['white-space']) style.whiteSpace = css['white-space'];
  if (css['text-overflow']) style.textOverflow = css['text-overflow'];
  const radius = parsePx(css['border-radius']);
  if (radius) style.radius = radius;
  if (css.opacity != null) { const n = Number(css.opacity); if (Number.isFinite(n)) style.opacity = n; }
  if (css.border && css.border !== 'none' && css.border !== '0') style.border = css.border;
  if (css['border-color']) style.borderColor = css['border-color'];
  if (css.letterSpacing) { const ls = parsePx(css['letter-spacing']); if (ls != null) style.letterSpacing = ls; }
  if (!style.fill && attrs.bgcolor) style.fill = attrs.bgcolor;
  if (!style.color && attrs.color) style.color = attrs.color;
  return style;
}

const INLINE_MERGE = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'small', 'code', 'kbd', 'mark', 'sub', 'sup', 'abbr', 'cite', 'q', 'time', 'font', 'ins', 'del', 'span', 'label-inline']);

const SKIP_SUBTREE = new Set(['script', 'style', 'noscript', 'template', 'head', 'title', 'meta', 'link', 'base', 'source', 'track', 'option', 'optgroup', 'colgroup', 'col', 'map', 'area', 'param', 'br', 'wbr']);

const CONTAINER_TAGS = new Set(['div', 'section', 'main', 'article', 'footer', 'header', 'aside', 'nav', 'form', 'dialog', 'table', 'ul', 'ol', 'menu', 'dl', 'figure', 'fieldset', 'details', 'body', 'blockquote', 'center']);

const LEAF_TEXT_TAGS = new Set(['p', 'pre', 'address', 'figcaption', 'legend', 'summary', 'dt', 'dd', 'caption']);

export function mapHtmlTag(tag, attrs = {}) {
  const t = String(tag || '').toLowerCase();
  const typeAttr = String(attrs.type || '').toLowerCase();
  switch (t) {
    case 'a': return 'link';
    case 'button': return typeAttr === 'submit' ? 'formSubmit' : 'button';
    case 'input':
      if (typeAttr === 'hidden') return null;
      if (['submit', 'button', 'reset', 'image'].includes(typeAttr)) return 'button';
      if (typeAttr === 'password') return 'input-password';
      if (typeAttr === 'checkbox') return 'checkbox';
      if (typeAttr === 'radio') return 'radio';
      return 'input-text';
    case 'select': return 'select';
    case 'textarea': return 'textarea';
    case 'label': return 'label';
    case 'img': return 'image';
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return 'heading';
    case 'table': return 'table';
    case 'th': return 'tableHeader';
    case 'td': return 'cell';
    case 'ul': case 'ol': case 'menu': return 'list';
    case 'li': return 'listItem';
    case 'nav': return 'nav';
    case 'header': return 'topbar';
    case 'aside': return 'sidebar';
    case 'dialog': return 'dialog';
    case 'form': return 'form';
    case 'iframe': return 'iframe';
    case 'hr': return 'divider';
    case 'svg': return 'icon';
    case 'canvas': case 'video': case 'audio': return 'other';
    case 'p': return 'text';
    case 'button-none': return 'button';
    default:
      return mapNodeType(t);
  }
}

function isHiddenEl(el) {
  const a = el.attrs || {};
  if (a.hidden !== undefined) return true;
  if (a['aria-hidden'] === 'true') return true;
  const css = parseStyleAttr(a.style || '');
  if (css.display && /^none$/i.test(css.display.trim())) return true;
  if (css.visibility && /^hidden$/i.test(css.visibility.trim())) return true;
  if (a.type && String(a.type).toLowerCase() === 'hidden') return true;
  return false;
}

function collectOwnText(el) {
  // 直接文本 + INLINE_MERGE 子元素文本（不进入被表示为独立节点的元素）
  let out = '';
  const walk = (node) => {
    for (const c of node.children || []) {
      if (c.tag === '#text') {
        if (!c.raw) out += c.text;
      } else if (INLINE_MERGE.has(c.tag)) {
        const cls = classOf(c);
        // span 上有可交互/显式语义时仍合并文本（保持节点数克制）
        if (cls !== null) walk(c);
      } else if (c.tag === 'img') {
        // 图片 alt 不并入文本
      }
    }
  };
  walk(el);
  return collapseText(decodeEntities(out));
}

function classOf() { return 'inline'; }

function estimateTextWidth(text, fontSize) {
  let w = 0;
  for (const ch of String(text || '')) {
    const code = ch.codePointAt(0);
    if (code > 0x2e7f) w += fontSize * 1.0;        // CJK / 全角
    else if (code === 32) w += fontSize * 0.28;
    else w += fontSize * 0.56;
  }
  return w;
}

function hashId(seed) {
  return createHash('sha1').update(seed).digest('hex').slice(0, 8);
}

function slug(s, fallback = 'page') {
  const out = String(s ?? '').trim().replace(/\s+/g, '-').replace(/[^\w\u4e00-\u9fff.-]+/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return (out || fallback).slice(0, 40);
}

/* ================================ HTML → IR 页 ================================ */

/**
 * 解析单页 HTML 为 IR 页对象（未 finalize）。
 * opts: { pageId, pageName, fileName, baseDir, entries?:Set<string>, width?, warnings?, limits? }
 * 返回 { page, title, warnings, limits }
 */
export function parseHtmlDocument(htmlText, opts = {}) {
  const warnings = [];
  const limits = [];
  const html = String(htmlText || '');
  const pageId = opts.pageId || 'page-1';
  const pageName = opts.pageName || '';
  const baseDir = opts.baseDir || null;
  const entries = opts.entries || null;

  // 标题
  let title = pageName;
  const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (tm) title = collapseText(decodeEntities(tm[1])) || title;

  const tokens = tokenizeHtml(html);
  const root = buildDomTree(tokens);

  // 绝对路径/相对路径图片存在性
  const checkImage = (src) => {
    if (!src || /^(data:|https?:|blob:|\/\/)/i.test(src)) return true;
    const clean = src.split(/[?#]/)[0].replace(/^\.\//, '');
    if (entries) {
      if (entries.has(clean)) return true;
      const base = decodeURIComponent(clean);
      if (entries.has(base)) return true;
      // 相对当前页面目录
      if (opts.pagePath) {
        const rel = path.posix.normalize(path.posix.join(path.posix.dirname(opts.pagePath), clean));
        if (entries.has(rel)) return true;
      }
      return false;
    }
    if (baseDir) {
      try { return existsSync(path.resolve(baseDir, clean)); } catch { return false; }
    }
    return true; // 未知（纯文本输入），不报缺失
  };

  const nodeCounter = { n: 0 };
  const usedIds = new Set();
  let seq = 0;
  const makeId = (el, text, pathStr) => {
    let id = el.attrs?.id ? String(el.attrs.id).trim() : '';
    if (id && /^[A-Za-z_][A-Za-z0-9_-]{0,60}$/.test(id) && !usedIds.has(id)) { usedIds.add(id); return id; }
    const seed = `${pageId}|${pathStr}|${el.tag}|${text.slice(0, 40)}|${seq++}`;
    id = `n-${hashId(seed)}`;
    let k = 2;
    while (usedIds.has(id)) id = `n-${hashId(`${seed}#${k++}`)}`;
    usedIds.add(id);
    return id;
  };

  const isContainer = (tag) => CONTAINER_TAGS.has(tag);
  const nodeTypeOf = (el) => mapHtmlTag(el.tag, el.attrs);

  // 内部节点结构
  // { id, name, type, text, children:[], parentId, style:{}, raw:{...css dims}, meta:{}, order, interactions }
  const buildChildren = (el, parentNode, pathStr) => {
    const out = [];
    let textIdx = 0;
    for (const c of el.children || []) {
      if (c.tag === '#text') {
        if (c.raw) continue;
        const txt = collapseText(decodeEntities(c.text));
        if (txt) {
          const node = makeTextNode(txt, parentNode, pathStr, textIdx++);
          if (node) out.push(node);
        }
        continue;
      }
      const produced = buildElement(c, parentNode, `${pathStr}/${c.tag}[${textIdx++}]`);
      out.push(...produced);
    }
    return out;
  };

  const makeTextNode = (txt) => {
    const fontSize = 14;
    return {
      _el: null,
      id: makeId({ tag: '#text', attrs: {} }, txt, `${pageId}/text/${nodeCounter.n++}`),
      name: '', type: 'text', text: txt, children: [], parentId: null,
      style: {}, meta: { estimated: true },
      raw: {}, isLeaf: true, fontSize,
      order: 0,
    };
  };

  const buildElement = (el, parentNode, pathStr) => {
    const tag = el.tag;
    if (SKIP_SUBTREE.has(tag) || tag === '#text') return [];
    if (isHiddenEl(el)) return [];
    if (tag === 'body') return buildChildren(el, parentNode, pathStr);
    if (tag === 'html') return buildChildren(el, parentNode, pathStr);
    if (INLINE_MERGE.has(tag)) {
      // 顶层孤立 inline：把文本合并成 text 节点
      const txt = collapseText(decodeEntities(rawTextOf(el)));
      if (!txt) return [];
      const n = makeTextNode(txt);
      n.parentId = parentNode ? parentNode.id : null;
      return [n];
    }
    // tr / thead / tbody / tfoot 作为透明容器
    if (tag === 'tr' || tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
      return buildChildren(el, parentNode, pathStr);
    }
    const type = nodeTypeOf(el);
    const style = styleFromAttrs(el.attrs || {});
    const css = parseStyleAttr(el.attrs?.style || '');
    const raw = {
      left: parsePx(css.left), top: parsePx(css.top), right: parsePx(css.right),
      width: parsePx(css.width), height: parsePx(css.height),
      position: css.position || null,
      marginTop: parsePx(css['margin-top']) || parsePx(css.margin) || 0,
    };
    if (el.attrs?.width != null && raw.width == null) raw.width = parsePx(el.attrs.width) || undefined;
    if (el.attrs?.height != null && raw.height == null) raw.height = parsePx(el.attrs.height) || undefined;

    const ownText = collectOwnText(el);
    // 容器判断
    let childrenNodes = [];
    const containerTag = isContainer(tag);
    if (containerTag || tag === 'label') {
      childrenNodes = buildChildren(el, null, pathStr);
    } else if (!LEAF_TEXT_TAGS.has(tag) && !['a', 'button', 'input', 'select', 'textarea', 'img', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'th', 'td', 'li', 'iframe', 'hr', 'svg', 'canvas', 'video', 'audio'].includes(tag)) {
      // 未知标签：当作容器/文本处理
      childrenNodes = buildChildren(el, null, pathStr);
    }

    if (!type) return childrenNodes;

    const isLeaf = !(containerTag || tag === 'label') || childrenNodes.length === 0;
    let text = ownText;
    const typeAttr = String(el.attrs?.type || '').toLowerCase();
    if (type === 'input-text' || type === 'input-password' || type === 'input-text') {
      text = '';
    } else if (type === 'image') {
      text = String(el.attrs?.alt || el.attrs?.title || '').trim();
    } else if (type === 'select') {
      const optsList = extractOptions(el);
      const sel = optsList.find(o => o.selected) || optsList[0];
      text = sel ? sel.label : '';
      el._options = optsList;
    } else if (type === 'textarea') {
      text = collapseText(decodeEntities(rawTextOf(el)));
    } else if (type === 'icon') {
      text = '';
    }

    // 如果容器没有自身文本也没有子节点 → 跳过
    if (containerTag && !ownText && childrenNodes.length === 0) return [];

    const id = makeId(el, text || ownText, pathStr);
    const attrs = el.attrs || {};
    const meta = {
      tag,
      htmlId: attrs.id ? String(attrs.id) : undefined,
      name: attrs.name ? String(attrs.name) : undefined,
      inputType: tag === 'input' ? (typeAttr || 'text') : tag === 'button' ? (typeAttr || 'submit') : undefined,
      placeholder: attrs.placeholder != null ? String(attrs.placeholder) : undefined,
      href: tag === 'a' ? String(attrs.href ?? '') : undefined,
      src: tag === 'img' ? String(attrs.src ?? '') : undefined,
      alt: attrs.alt != null ? String(attrs.alt) : undefined,
      title: attrs.title != null ? String(attrs.title) : undefined,
      role: attrs.role ? String(attrs.role) : undefined,
      ariaLabel: attrs['aria-label'] ? String(attrs['aria-label']) : undefined,
      onclick: attrs.onclick ? String(attrs.onclick) : undefined,
      required: attrs.required !== undefined ? true : undefined,
      disabled: attrs.disabled !== undefined ? true : undefined,
      readonly: attrs.readonly !== undefined ? true : undefined,
      maxLength: attrs.maxlength != null && Number.isFinite(Number(attrs.maxlength)) ? Number(attrs.maxlength) : undefined,
      options: el._options || undefined,
      target: attrs.target ? String(attrs.target) : undefined,
      labelFor: tag === 'label' && attrs.for != null ? String(attrs.for) : undefined,
    };
    for (const k of Object.keys(meta)) if (meta[k] === undefined) delete meta[k];

    const leafType = ['input-text', 'input-password', 'select', 'textarea', 'checkbox', 'radio', 'button', 'formSubmit', 'link', 'label', 'heading', 'text', 'listItem', 'cell', 'tableHeader', 'image', 'icon', 'other', 'divider', 'iframe'];
    const isFormControl = ['input-text', 'input-password', 'select', 'textarea', 'checkbox', 'radio', 'button', 'formSubmit', 'link'].includes(type);

    // 交互（a[href]）
    const interactions = [];
    if (tag === 'a') {
      const href = String(attrs.href ?? '').trim();
      if (href && !/^javascript:/i.test(href)) {
        const target = attrs.target ? String(attrs.target) : '';
        interactions.push({
          event: 'click', case: 'default', conditions: [],
          actions: [{ type: 'openUrl', value: href, ...(target === '_blank' ? { external: true } : {}) }],
        });
      }
    }

    const node = {
      _el: el,
      _raw: raw,
      _isLeaf: isLeaf,
      _ownText: text || ownText,
      _fontSizeHint: style.fontSize || (type === 'heading' ? headingSize(tag) : 16),
      id,
      name: attrs.name ? String(attrs.name)
        : (attrs.id ? String(attrs.id)
          : String(attrs['aria-label'] || attrs.tooltip || attrs.placeholder || attrs.title || (text || ownText || '').trim().slice(0, 30) || '')),
      type,
      text: text || ownText,
      children: childrenNodes,
      parentId: null,
      style,
      interactions,
      meta,
      raw,
      isLeaf: isLeaf || leafType.includes(type) && childrenNodes.length === 0,
      interactive: (tag === 'a') || (tag === 'button') || type === 'button' || type === 'link' || type === 'tab' || type === 'menuItem' || type === 'iconButton' || type === 'formSubmit' || /\bonclick\b/i.test(raw.rawHtml || ''),
      order: 0,
    };
    if (type === 'image') {
      const src = String(attrs.src ?? '');
      const exists = src ? checkImage(src) : false;
      meta.imageExists = exists;
      if (src && !exists) {
        warnings.push({ code: 'IMAGE_MISSING', detail: `图片资源不存在或无法读取：${src}`, pageId, nodeId: id });
      }
    }
    for (const c of childrenNodes) c.parentId = id;
    if (childrenNodes.length) node._isLeaf = false;
    return [node];
  };

  const headingSize = (tag) => ({ h1: 32, h2: 26, h3: 22, h4: 18, h5: 16, h6: 14 }[tag] || 16);

  // 解析 body（没有 body 就从 root 开始）
  let bodyEl = null;
  const findBody = (el) => {
    if (el.tag === 'body') { bodyEl = el; return; }
    for (const c of el.children || []) if (c.tag !== '#text') findBody(c);
  };
  findBody(root);
  const startEl = bodyEl || root;
  const topNodes = buildChildren(startEl, null, 'body');

  // ---------- 估算布局 ----------
  const pageWidth = opts.width || 1440;
  const PAD = 12, GAP = 8;
  const pageLeft = 24;
  const contentW = Math.max(240, pageWidth - pageLeft * 2);

  const defaultWidthFor = (node, maxW) => {
    const t = node.type;
    const text = node.text || '';
    const fs = node._fontSizeHint || 14;
    if (t === 'input-text' || t === 'input-password' || t === 'select') return Math.min(maxW, 220);
    if (t === 'textarea') return Math.min(maxW, 320);
    if (t === 'checkbox' || t === 'radio') return 18;
    if (t === 'button' || t === 'formSubmit') return Math.min(maxW, Math.max(72, Math.ceil(estimateTextWidth(text || '按钮', 14)) + 28));
    if (t === 'image') return Math.min(maxW, 240);
    if (t === 'table') return Math.min(maxW, 420);
    if (t === 'iframe') return Math.min(maxW, 360);
    if (t === 'heading' || t === 'text' || t === 'label' || t === 'link' || t === 'listItem' || t === 'cell' || t === 'tableHeader') {
      const w = Math.ceil(estimateTextWidth(text || node.name || '', fs)) + 8;
      return Math.min(maxW, Math.max(24, w));
    }
    return maxW;
  };

  const defaultHeightFor = (node, width) => {
    const t = node.type;
    const text = node.text || '';
    const fs = node._fontSizeHint || 14;
    if (t === 'input-text' || t === 'input-password' || t === 'select') return 36;
    if (t === 'textarea') return 84;
    if (t === 'button' || t === 'formSubmit') return 36;
    if (t === 'checkbox' || t === 'radio') return 20;
    if (t === 'image') return 140;
    if (t === 'table') return 200;
    if (t === 'iframe') return 220;
    if (t === 'divider') return 2;
    if (t === 'icon') return 24;
    const estW = estimateTextWidth(text, fs);
    const lines = Math.max(1, Math.ceil(estW / Math.max(40, width - 8)));
    return Math.ceil(lines * fs * 1.5) + 6;
  };

  let layoutSeq = 0;
  const layoutChildren = (nodes, x0, cy0, maxW) => {
    let cy = cy0;
    for (const node of nodes) {
      const raw = node._raw || {};
      const explicitX = raw.left != null ? raw.left : null;
      const explicitY = raw.top != null ? raw.top : null;
      const explicitW = raw.width != null ? raw.width : null;
      const explicitH = raw.height != null ? raw.height : null;
      const isExplicit = raw.position === 'absolute' || raw.position === 'fixed' || (explicitX != null && explicitY != null);
      const width = Math.max(8, explicitW != null ? Math.min(explicitW, pageWidth) : (node.children && node.children.length ? maxW : defaultWidthFor(node, maxW)));
      const x = isExplicit && explicitX != null ? explicitX : x0;
      let y = isExplicit && explicitY != null ? explicitY : cy;

      let innerBottom = y;
      let h;
      if (node.children && node.children.length) {
        const innerX = x + PAD;
        const innerW = Math.max(60, width - PAD * 2);
        const ownTextH = node._ownText ? Math.ceil((node._fontSizeHint || 14) * 1.5) + 4 : 0;
        innerBottom = layoutChildren(node.children, innerX, y + PAD + ownTextH, innerW);
        h = explicitH != null ? explicitH : Math.max(innerBottom - y + PAD, ownTextH + PAD * 2 + 24);
      } else {
        h = explicitH != null ? explicitH : defaultHeightFor(node, width);
      }
      node.x = Math.round(x * 10) / 10;
      node.y = Math.round(y * 10) / 10;
      node.w = Math.round(width * 10) / 10;
      node.h = Math.round(h * 10) / 10;
      node.order = layoutSeq++;
      if (isExplicit) cy = Math.max(cy, y + h + GAP);
      else cy = y + h + GAP;
    }
    return cy;
  };
  const bottom = layoutChildren(topNodes, pageLeft, 24, contentW);

  // ---------- 扁平化节点 ----------
  const flat = [];
  const addNode = (node, parentId) => {
    const out = {
      id: node.id,
      name: node.name || '',
      type: node.type,
      text: node.text || '',
      x: node.x, y: node.y, w: node.w, h: node.h,
      parentId: parentId ?? null,
      visible: !(node.style.opacity === 0),
      state: 'default',
      style: node.style || {},
      interactions: node.interactions || [],
      children: [],
      states: null,
      order: node.order,
      interactive: node.interactive === true,
      meta: node.meta || {},
      source: { kind: 'html-dom', rawId: node.meta?.htmlId || node.id },
    };
    flat.push(out);
    for (const c of node.children || []) {
      const childFlat = addNode(c, node.id);
      out.children.push(childFlat.id);
    }
    return out;
  };
  for (const n of topNodes) addNode(n, null);

  // <label for="id"> / <label>…<input>…</label> 关联：给控件补 meta.label，WD-07 不误报
  const byHtmlId = new Map();
  for (const n of flat) if (n.meta && n.meta.htmlId) byHtmlId.set(String(n.meta.htmlId), n);
  const FORM_TYPES = new Set(['input-text', 'input-password', 'select', 'textarea', 'checkbox', 'radio']);
  const labelTextOf = (n) => collapseText([n.text, ...(n.children || []).map(id => flat.find(x => x.id === id)?.text || '')].join(' '));
  for (const n of flat) {
    if (!n.meta || !n.meta.labelFor) continue;
    const target = byHtmlId.get(String(n.meta.labelFor));
    if (target && FORM_TYPES.has(target.type) && !target.meta.label) {
      const txt = labelTextOf(n);
      if (txt) target.meta.label = txt;
    }
  }
  // 包裹式 label：label 节点内部的后代控件继承 label 文本
  const flatById = new Map(flat.map(n => [n.id, n]));
  const collectControls = (n, out) => {
    for (const cid of n.children || []) {
      const c = flatById.get(cid);
      if (!c) continue;
      if (FORM_TYPES.has(c.type) && !c.meta.label) out.push(c);
      collectControls(c, out);
    }
  };
  for (const n of flat) {
    if (n.type !== 'label' && !(n.meta && n.meta.tag === 'label')) continue;
    const controls = [];
    collectControls(n, controls);
    const txt = labelTextOf(n);
    if (!txt) continue;
    for (const c of controls) c.meta.label = txt;
  }

  const pageHeight = Math.max(320, Math.ceil(bottom + 24));
  limits.push('通用 HTML：无浏览器渲染布局，坐标为按文档顺序的估算值（bbox 仅作定位参考）');
  warnings.push({ code: 'TEXT_MEASURE_ESTIMATED', detail: 'HTML 文字尺寸按字符数与字号估算，未做真实字体测量', pageId });

  const page = {
    id: pageId,
    name: pageName || title || '未命名页面',
    width: pageWidth,
    height: pageHeight,
    nodes: flat,
    evidence: { screenshot: null, screenshotError: null, scale: 1, imageW: 0, imageH: 0 },
    meta: { htmlTitle: title || undefined, fileName: opts.fileName || undefined, isAxure: !!opts.isAxure },
  };
  return { page, title, warnings, limits };
}

function rawTextOf(el) {
  let out = '';
  for (const c of el.children || []) {
    if (c.tag === '#text') out += c.text;
    else out += rawTextOf(c);
  }
  return out;
}

function extractOptions(el) {
  const out = [];
  const walk = (n) => {
    for (const c of n.children || []) {
      if (c.tag === '#text') continue;
      if (c.tag === 'option') {
        const label = collapseText(decodeEntities(rawTextOf(c)));
        const value = c.attrs?.value != null ? String(c.attrs.value) : label;
        out.push({ value, label, selected: c.attrs?.selected !== undefined });
      } else if (c.tag === 'optgroup') {
        walk(c);
      }
    }
  };
  walk(el);
  return out;
}

/* ================================ 入口 ================================ */

async function loadInput(filePathOrBuffer, opts = {}) {
  if (Buffer.isBuffer(filePathOrBuffer) || filePathOrBuffer instanceof Uint8Array) {
    return { buffer: Buffer.isBuffer(filePathOrBuffer) ? filePathOrBuffer : Buffer.from(filePathOrBuffer), filePath: null, name: opts.name || opts.fileName || 'prototype.zip' };
  }
  if (typeof filePathOrBuffer === 'string') {
    if (filePathOrBuffer.trim().startsWith('<') || /<html|<body|<!doctype/i.test(filePathOrBuffer.slice(0, 600))) {
      // 直接传了 HTML 文本
      return { buffer: Buffer.from(filePathOrBuffer, 'utf8'), filePath: null, name: opts.name || 'prototype.html', text: filePathOrBuffer };
    }
    let st;
    try { st = statSync(filePathOrBuffer); } catch (e) {
      throw fail('E_RP_PARSE', { message: `无法读取 HTML 文件：${e.code || e.message}` });
    }
    if (!st.isFile()) throw fail('E_RP_PARSE', { message: '输入路径不是文件' });
    const buf = await readFile(filePathOrBuffer);
    return { buffer: buf, filePath: filePathOrBuffer, name: opts.name || path.basename(filePathOrBuffer), baseDir: path.dirname(filePathOrBuffer) };
  }
  throw fail('E_RP_PARSE', { message: '输入必须是 HTML 文件路径、zip 路径或 Buffer' });
}

/** 从 zip entries 里解析 HTML 页面（Axure 包或通用多页） */
export function buildIrFromZipEntries(entriesMap, opts = {}) {
  const entries = new Map();
  for (const [name, data] of entriesMap.entries()) entries.set(name, data);
  const detect = detectAxure(entries);
  const warnings = [];
  const limits = [];
  const adapters = [{ name: 'html-dom-parser', version: 'static-regex' }];
  for (const w of detect.warnings) warnings.push(w);
  for (const l of detect.limits) limits.push(l);

  const pageLimit = Math.min(opts.pageLimit || LIMITS.softMaxPages, LIMITS.softMaxPages);
  let pageEntries = detect.pageEntries.slice();
  if (pageEntries.length > pageLimit) {
    limits.push(`页面数 ${pageEntries.length} 超过软上限 ${pageLimit}，仅解析前 ${pageLimit} 页`);
    warnings.push({ code: 'PAGE_LIMIT_SOFT', detail: `页面数 ${pageEntries.length} 超过软上限 ${pageLimit}，仅解析前 ${pageLimit} 页` });
    pageEntries = pageEntries.slice(0, pageLimit);
  }
  if (detect.isAxure) adapters.push({ name: 'axure-html', version: detect.version || null });
  if (pageEntries.length === 0) throw fail('E_NO_PAGES', { message: '压缩包中未找到可解析的 HTML 页面' });
  if (pageEntries.length > 1 && !detect.isAxure) {
    warnings.push({ code: 'GENERIC_HTML_MULTI_PAGE', detail: `压缩包内有 ${pageEntries.length} 个 HTML 页面，按文件名排序依次解析` });
  }

  const entryNames = new Set(entries.keys());
  const pages = [];
  for (let i = 0; i < pageEntries.length; i++) {
    const pe = pageEntries[i];
    const data = entries.get(pe.path);
    if (!data) {
      warnings.push({ code: 'GENERIC_HTML_PARTIAL', detail: `页面文件缺失：${pe.path}` });
      continue;
    }
    let htmlText = data.toString('utf8');
    // BOM
    if (htmlText.charCodeAt(0) === 0xfeff) htmlText = htmlText.slice(1);
    let pageName = pe.name || pe.title || '';
    let isAxure = false;
    if (detect.isAxure) {
      isAxure = true;
      if (!isAxureHtml(htmlText)) limits.push(`页面「${pageName}」的 HTML 中未找到 $axure.loadCurrentPage 标记`);
      const pd = extractPageData(htmlText);
      if (pd.hasCurrentPage && !pageName) pageName = pd.pageName || pageName;
    }
    const pageId = `page-${i + 1}-${slug(pageName || pe.path.replace(/\.html?$/i, ''))}`;
    const res = parseHtmlDocument(htmlText, {
      pageId, pageName: pageName || pe.path.replace(/\.html?$/i, ''),
      fileName: pe.path, pagePath: pe.path, entries: entryNames, isAxure,
      warnings, limits,
    });
    pages.push({ page: res.page, path: pe.path, url: pe.url });
  }
  if (!pages.length) throw fail('E_NO_PAGES', { message: '压缩包中未找到可解析的 HTML 页面' });

  // 跨页链接 → 交互 + flows
  const linkTargets = new Map();
  for (const p of pages) {
    const base = p.path.split('/').pop();
    if (!linkTargets.has(base)) linkTargets.set(base, p.page.id);
    if (!linkTargets.has(p.path)) linkTargets.set(p.path, p.page.id);
    if (p.page.name && !linkTargets.has(p.page.name)) linkTargets.set(p.page.name, p.page.id);
    if (p.url && !linkTargets.has(p.url)) linkTargets.set(p.url, p.page.id);
  }
  resolveLinks(pages.map(p => p.page), linkTargets);

  const sourceHash = opts.sourceHash || '';
  const ir = {
    schema: IR_SCHEMA,
    project: { name: opts.name || 'html-prototype', inputKind: 'html-zip', pageCount: pages.length, widgetCount: 0, sourceHash },
    pages: pages.map(p => p.page),
    flows: [],
    parseReport: { supported: true, warnings, limits, adapters },
    spec: null,
    design: { pageWidths: pages.map(p => ({ pageId: p.page.id, width: p.page.width, height: p.page.height })), fontsAvailable: [] },
  };
  for (const page of ir.pages) for (const n of page.nodes) for (const ix of n.interactions) for (const a of ix.actions) if (a.type === 'openLink' && a.target) ir.flows.push({ from: page.id, to: a.target, via: n.id, event: ix.event || 'click' });
  return finalizeIr(ir);
}

function resolveLinks(pages, linkTargets) {
  for (const page of pages) {
    for (const node of page.nodes) {
      for (const ix of node.interactions || []) {
        for (const a of ix.actions || []) {
          if (a.type !== 'openUrl' && a.type !== 'openLink') continue;
          const raw = (a.type === 'openLink' ? a.target : a.value) || '';
          if (!raw) continue;
          const s = String(raw).trim();
          if (/^(https?:|mailto:|tel:|\/\/)/i.test(s)) continue;
          const clean = s.split('#')[0].split('?')[0].replace(/^\.\//, '');
          if (!clean) continue;
          const base = clean.split('/').pop();
          const target = linkTargets.get(clean) || linkTargets.get(base);
          if (target) {
            // 自链接仍可认为是同页跳转；保留 openLink
            a.type = 'openLink';
            a.target = target;
            delete a.value;
          }
        }
      }
    }
  }
}

/** 单页 HTML 文本 → IR（纯函数） */
export function htmlToIr(htmlText, opts = {}) {
  const warnings = [], limits = [], adapters = [];
  const pageName = opts.pageName || '';
  const res = parseHtmlDocument(htmlText, {
    pageId: opts.pageId || `page-1-${slug(opts.name || pageName || 'index')}`,
    pageName, fileName: opts.fileName || opts.name || 'index.html', baseDir: opts.baseDir || null,
    width: opts.width, isAxure: opts.isAxure || isAxureHtml(htmlText), warnings, limits,
  });
  if (isAxureHtml(htmlText)) {
    adapters.push({ name: 'axure-html', version: null });
    warnings.push({ code: 'AXURE_SINGLE_MODE', detail: '单页 Axure HTML：仅解析当前页，页面跳转不可校验' });
  }
  const ir = {
    schema: IR_SCHEMA,
    project: { name: opts.sourceName || opts.name || res.page.name || 'html-page', inputKind: 'html-single', pageCount: 1, widgetCount: res.page.nodes.length, sourceHash: opts.sourceHash || '' },
    pages: [res.page],
    flows: [],
    parseReport: { supported: true, warnings, limits, adapters },
    spec: null,
    design: { pageWidths: [{ pageId: res.page.id, width: res.page.width, height: res.page.height }], fontsAvailable: [] },
  };
  return finalizeIr(ir);
}

/**
 * 解析 HTML 文件 / zip（Axure HTML 包或通用 HTML 压缩包）为 IR。
 * opts: { name?, pageLimit?, width?, sourceHash?, limits? }
 */
export async function parseHtmlToIr(filePathOrBuffer, opts = {}) {
  const loaded = await loadInput(filePathOrBuffer, opts);
  const buf = loaded.buffer;
  const sha = opts.sourceHash || createHash('sha256').update(buf).digest('hex').slice(0, 16);
  if (isZipBuffer(buf)) {
    let entriesMap;
    try {
      entriesMap = readZipEntries(buf, opts.zipOptions || {});
    } catch (e) {
      if (e && e.code) throw e;
      throw fail('E_ZIP_BAD', { message: `zip 解包失败：${e?.message || e}` });
    }
    return buildIrFromZipEntries(entriesMap, { ...opts, name: opts.name || loaded.name, sourceHash: sha });
  }
  // 单页 HTML
  let text = loaded.text != null ? loaded.text : buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!/<\s*(html|body|head|div|p|a|button|script|table|form)\b/i.test(text)) {
    throw fail('E_RP_PARSE', { message: '文件内容不是 HTML（未找到任何 HTML 标签）' });
  }
  const baseName = path.basename(loaded.name || 'index.html');
  // Axure 单页：从 loadCurrentPage 取页面名
  let pageName = '';
  if (isAxureHtml(text)) {
    const pd = extractPageData(text);
    if (pd.pageName) pageName = pd.pageName;
  }
  if (!pageName) {
    const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
    // 没有 <title> 时不要拿文件名兜底：页面标题缺失要能被 ST-02 识别
    let title = tm ? collapseText(decodeEntities(tm[1])) : '';
    // <title>!!!</title> 这类只有标点/无意义字符的标题：回退到 h1，再回退到默认名（文件名）
    if (title && !/[\p{L}\p{N}]/u.test(title)) {
      const h1m = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(text);
      const h1 = h1m ? collapseText(decodeEntities(h1m[1].replace(/<[^>]+>/g, ''))) : '';
      title = h1 && /[\p{L}\p{N}]/u.test(h1) ? h1 : baseName.replace(/\.[^.]+$/, '');
    }
    pageName = title;
  }
  const ir = htmlToIr(text, {
    name: baseName, pageName, fileName: loaded.name || baseName, baseDir: loaded.baseDir || null,
    width: opts.width, sourceHash: sha, sourceName: opts.name || baseName,
  });
  return finalizeIr(ir);
}

export const buildIrFromHtml = parseHtmlToIr;

export default { parseHtmlToIr, buildIrFromHtml, parseHtmlDocument, htmlToIr, buildIrFromZipEntries, tokenizeHtml, buildDomTree, mapHtmlTag };

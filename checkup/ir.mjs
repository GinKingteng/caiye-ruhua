/**
 * 裁页入画 · 原型体检 —— 统一 IR（schema `caiye/checkup-ir/1`）
 *
 * 纯函数模块：normalizeIr / finalizeIr / validateIr / assertIr / mapNodeType /
 * normalizeColor / naturalCompare 等。不读写文件、不依赖时间与随机数。
 *
 * 导出：
 *   IR_SCHEMA
 *   NODE_TYPES, ACTION_TYPES, INPUT_KINDS, VERIFY_VALUES, SEVERITIES, CATEGORIES
 *   mapNodeType(rawType) -> canonical type（未知 → 'other'）
 *   normalizeColor(value) -> '#RRGGBB' | 'rgba(r,g,b,a)' | undefined
 *   normalizeIr(ir) -> 全新规范化 IR（不修改入参）
 *   finalizeIr(ir) -> normalize + 确定性排序/统计（返回新对象）
 *   validateIr(ir) -> { ok, errors: [{ path, message }] }
 *   assertIr(ir, { code }?) -> boolean（失败抛 AppError）
 *   irSummary(ir) -> { pageCount, widgetCount, flowCount, warningCount }
 *   naturalCompare(a, b)
 *   makeParseReport(partial?)
 */

import { IR_SCHEMA } from './version.mjs';
import { fail } from './errors.mjs';

export { IR_SCHEMA };

export const INPUT_KINDS = Object.freeze(['rp', 'html-zip', 'html-single']);
export const SEVERITIES = Object.freeze(['high', 'medium', 'low']);
export const CATEGORIES = Object.freeze(['ST', 'WD', 'IX', 'VS', 'CT']);
export const VERIFY_VALUES = Object.freeze(['rule', 'llm', 'manual']);
export const SEVERITY_RANK = Object.freeze({ high: 0, medium: 1, low: 2 });

export const NODE_TYPES = Object.freeze([
  'page', 'background', 'rect', 'box', 'text', 'label', 'heading', 'button', 'link',
  'iconButton', 'image', 'icon', 'input', 'input-text', 'input-password', 'select',
  'textarea', 'checkbox', 'radio', 'table', 'cell', 'tableHeader', 'card', 'panel',
  'dynamicPanel', 'tabs', 'tab', 'tabPanel', 'list', 'listItem', 'repeater', 'menu',
  'menuItem', 'nav', 'topbar', 'sidebar', 'dialog', 'mask', 'form', 'formSubmit',
  'group', 'shape', 'line', 'divider', 'iframe', 'other',
]);
const NODE_TYPE_SET = new Set(NODE_TYPES);

export const ACTION_TYPES = Object.freeze([
  'show', 'hide', 'toggle', 'setPanelState', 'setText', 'setValue', 'setVar',
  'openLink', 'openUrl', 'closePanel', 'alert', 'setError', 'condition',
  'scrollTo', 'wait', 'unknown',
]);
const ACTION_TYPE_SET = new Set(ACTION_TYPES);

/** 原始类型别名 → IR 规范类型。命中不了 → 'other' */
const TYPE_ALIASES = Object.freeze({
  // axure / studio 常见叫法（小写键）
  'button': 'button', 'buttonshape': 'button', 'button shape': 'button', 'primarybutton': 'button',
  'link': 'link', 'hyperlink': 'link', 'anchor': 'link', 'a': 'link',
  'iconbutton': 'iconButton', 'icon button': 'iconButton',
  'image': 'image', 'imagebox': 'image', 'image box': 'image', 'img': 'image', 'picture': 'image',
  'icon': 'icon', 'svg': 'icon', 'symbol': 'icon',
  'text': 'text', 'textlabel': 'text', 'text label': 'text', 'paragraph': 'text', 'p': 'text',
  'span': 'text', 'div': 'text', 'textnode': 'text', 'statictext': 'text',
  'label': 'label',
  'heading': 'heading', 'heading1': 'heading', 'heading2': 'heading', 'heading3': 'heading',
  'heading4': 'heading', 'heading5': 'heading', 'heading6': 'heading', 'title': 'heading',
  'h1': 'heading', 'h2': 'heading', 'h3': 'heading', 'h4': 'heading', 'h5': 'heading', 'h6': 'heading',
  'input': 'input', 'textbox': 'input-text', 'text box': 'input-text', 'textfield': 'input-text',
  'text field': 'input-text', 'textinput': 'input-text', 'input-text': 'input-text',
  'inputtext': 'input-text', 'searchbox': 'input-text', 'search': 'input-text', 'email': 'input-text',
  'number': 'input-text', 'date': 'input-text', 'tel': 'input-text', 'url': 'input-text',
  'password': 'input-password', 'input-password': 'input-password', 'inputpassword': 'input-password',
  'textarea': 'textarea', 'text area': 'textarea', 'multilinetextbox': 'textarea',
  'select': 'select', 'droplist': 'select', 'drop list': 'select', 'dropdown': 'select',
  'combobox': 'select', 'combo box': 'select', 'listbox': 'select', 'list box': 'select',
  'checkbox': 'checkbox', 'check box': 'checkbox',
  'radio': 'radio', 'radiobutton': 'radio', 'radio button': 'radio',
  'table': 'table', 'datatable': 'table', 'grid': 'table',
  'cell': 'cell', 'tablecell': 'cell', 'td': 'cell',
  'tableheader': 'tableHeader', 'table header': 'tableHeader', 'headercell': 'tableHeader',
  'header cell': 'tableHeader', 'th': 'tableHeader',
  'card': 'card',
  'panel': 'panel', 'container': 'panel', 'box': 'box', 'rectangle': 'rect', 'rect': 'rect',
  'dynamicpanel': 'dynamicPanel', 'dynamic panel': 'dynamicPanel', 'axure dynamic panel': 'dynamicPanel',
  'tabs': 'tabs', 'tab': 'tab', 'tabpanel': 'tabPanel', 'tab panel': 'tabPanel',
  'list': 'list', 'ul': 'list', 'ol': 'list',
  'listitem': 'listItem', 'list item': 'listItem', 'li': 'listItem',
  'repeater': 'repeater',
  'menu': 'menu', 'menuitem': 'menuItem', 'menu item': 'menuItem', 'nav': 'nav', 'navbar': 'nav',
  'navitem': 'menuItem', 'navigation': 'nav',
  'topbar': 'topbar', 'header': 'topbar', 'sidebar': 'sidebar', 'sidepanel': 'sidebar', 'aside': 'sidebar',
  'dialog': 'dialog', 'modal': 'dialog', 'popup': 'dialog',
  'mask': 'mask', 'overlay': 'mask',
  'form': 'form', 'formsubmit': 'formSubmit', 'form submit': 'formSubmit', 'submitbutton': 'formSubmit',
  'submit': 'formSubmit',
  'group': 'group', 'groupbox': 'group',
  'shape': 'shape', 'ellipse': 'shape', 'circle': 'shape', 'triangle': 'shape', 'polygon': 'shape',
  'line': 'line', 'connector': 'line', 'horizontalline': 'line', 'verticalline': 'line',
  'horizontal line': 'line', 'vertical line': 'line', 'hr': 'line',
  'divider': 'divider', 'separator': 'divider',
  'iframe': 'iframe', 'inlineframe': 'iframe', 'inline frame': 'iframe',
  'page': 'page', 'background': 'background', 'bg': 'background',
  'other': 'other', 'unknown': 'other', 'hotspot': 'box', 'hot spot': 'box',
});

/**
 * 统一类型映射。未知 → 'other'。
 * @param {string} rawType
 * @returns {string}
 */
export function mapNodeType(rawType) {
  if (typeof rawType !== 'string') return 'other';
  const raw = rawType.trim();
  if (!raw) return 'other';
  if (NODE_TYPE_SET.has(raw)) return raw;
  const low = raw.toLowerCase().replace(/^axure[:/\s]+/, '');
  if (NODE_TYPE_SET.has(low)) return low;
  const alias = TYPE_ALIASES[low];
  if (alias) return alias;
  // "Heading 1" / "Button Shape" 之类：去空格再试
  const compact = low.replace(/[\s_-]+/g, '');
  if (TYPE_ALIASES[compact]) return TYPE_ALIASES[compact];
  for (const t of NODE_TYPES) if (t.toLowerCase() === compact) return t;
  return 'other';
}

/** 别名表里补上两个拼写变体（避免上面对象字面量键重复告警） */
// eslint-disable-next-line no-self-assign
const _ALIASES = TYPE_ALIASES;

const HEX3 = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/;
const HEX6 = /^#([0-9a-fA-F]{6})$/;
const HEX8 = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})$/;
const RGBA = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i;

function clampByte(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

/**
 * 颜色归一化：'#RRGGBB' 或 'rgba(r,g,b,a)'；无效/transparent/none → undefined。
 * alpha 为 1 时输出 '#RRGGBB'。
 */
export function normalizeColor(value) {
  if (value == null) return undefined;
  if (typeof value === 'object' && value && !Array.isArray(value)) {
    if ('r' in value && 'g' in value && 'b' in value) {
      const a = value.a ?? 1;
      if (Number.isFinite(a) && a <= 0) return undefined;
      const rgb = `#${[value.r, value.g, value.b].map(clampByte).map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
      if (Number.isFinite(a) && a < 1) return `rgba(${clampByte(value.r)},${clampByte(value.g)},${clampByte(value.b)},${roundAlpha(a)})`;
      return rgb;
    }
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  let s = value.trim();
  if (!s) return undefined;
  const low = s.toLowerCase();
  if (low === 'transparent' || low === 'none' || low === 'inherit' || low === 'initial') return undefined;
  // 去掉 !important
  s = s.replace(/\s*!important\s*$/i, '').trim();
  let m = HEX3.exec(s);
  if (m) return `#${(m[1] + m[1] + m[2] + m[2] + m[3] + m[3]).toUpperCase()}`;
  m = HEX6.exec(s);
  if (m) return `#${m[1].toUpperCase()}`;
  m = HEX8.exec(s);
  if (m) {
    const alpha = parseInt(m[2], 16) / 255;
    if (alpha <= 0) return undefined;
    if (alpha >= 1) return `#${m[1].toUpperCase()}`;
    const r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16);
    return `rgba(${r},${g},${b},${roundAlpha(alpha)})`;
  }
  m = RGBA.exec(s);
  if (m) {
    const r = clampByte(m[1]), g = clampByte(m[2]), b = clampByte(m[3]);
    let a = 1;
    if (m[4] !== undefined) {
      a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
    }
    if (!Number.isFinite(a) || a <= 0) return undefined;
    if (a >= 1) return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
    return `rgba(${r},${g},${b},${roundAlpha(a)})`;
  }
  return undefined;
}

function roundAlpha(a) {
  return Math.round(Math.max(0, Math.min(1, a)) * 1000) / 1000;
}

/** 自然序比较：数字段按数值比较，其余按字典序 */
export function naturalCompare(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  const re = /(\d+)|(\D+)/g;
  const pa = sa.match(re) || [];
  const pb = sb.match(re) || [];
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const xa = pa[i], xb = pb[i];
    const da = /^\d+$/.test(xa), db = /^\d+$/.test(xb);
    if (da && db) {
      const na = Number(xa), nb = Number(xb);
      if (na !== nb) return na - nb;
      if (xa.length !== xb.length) return xa.length - xb.length;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  if (pa.length !== pb.length) return pa.length - pb.length;
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

const STYLE_COLOR_KEYS = ['fill', 'color', 'bg', 'background', 'borderColor', 'stroke'];
const STYLE_NUMBER_KEYS = ['fontSize', 'fontWeight', 'lineHeight', 'radius', 'opacity', 'letterSpacing', 'zIndex', 'padding', 'gap'];

function normStyle(style) {
  const out = {};
  if (!style || typeof style !== 'object') return out;
  for (const [k, v] of Object.entries(style)) {
    if (v == null) continue;
    if (STYLE_COLOR_KEYS.includes(k)) {
      if (k === 'border') continue;
      const c = normalizeColor(v);
      if (c !== undefined) out[k] = c;
      else if (typeof v === 'string' && v.trim()) out[k] = v.trim();
      continue;
    }
    if (k === 'border' || k === 'shadow' || k === 'fontFamily' || k === 'textAlign') {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
      continue;
    }
    if (STYLE_NUMBER_KEYS.includes(k)) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = n;
      continue;
    }
    // 其它原始标量保留
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string') { if (v.trim()) out[k] = v.trim(); }
    else if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

function normConditions(conditions) {
  if (!Array.isArray(conditions)) return [];
  const out = [];
  for (const c of conditions) {
    if (c == null) continue;
    if (typeof c === 'string') {
      out.push({ expr: c.trim(), static: null });
      continue;
    }
    if (typeof c !== 'object') continue;
    let st = null;
    if (c.static === true || c.static === false) st = c.static;
    out.push({ expr: String(c.expr ?? '').trim(), static: st });
  }
  return out;
}

function normAction(a) {
  if (!a || typeof a !== 'object') return null;
  const rawType = String(a.type ?? '').trim();
  const type = ACTION_TYPE_SET.has(rawType) ? rawType : 'unknown';
  const out = { type };
  if (a.target != null && a.target !== '') out.target = String(a.target);
  if (a.value !== undefined && a.value !== null) out.value = typeof a.value === 'string' ? a.value : String(a.value);
  if (a.name != null && a.name !== '') out.name = String(a.name);
  if (a.effect != null && a.effect !== '') out.effect = String(a.effect);
  if (a.duration != null && Number.isFinite(Number(a.duration))) out.duration = Number(a.duration);
  if (a.external === true) out.external = true;
  return out;
}

function normInteraction(ix, idx) {
  if (!ix || typeof ix !== 'object') return null;
  const event = String(ix.event ?? 'click').trim() || 'click';
  const actions = Array.isArray(ix.actions) ? ix.actions.map(normAction).filter(Boolean) : [];
  const out = {
    event,
    case: String(ix.case ?? `case-${idx + 1}`),
    conditions: normConditions(ix.conditions),
    actions,
  };
  if (typeof ix.raw === 'string' && ix.raw) out.raw = ix.raw;
  return out;
}

function normMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined) continue;
    if (v === null) { out[k] = null; continue; }
    if (typeof v === 'number') { if (Number.isFinite(v)) out[k] = v; continue; }
    if (typeof v === 'string' || typeof v === 'boolean') { out[k] = v; continue; }
    if (Array.isArray(v)) { out[k] = v.map(x => (x && typeof x === 'object' ? { ...x } : x)); continue; }
    if (typeof v === 'object') { out[k] = { ...v }; continue; }
  }
  return out;
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 规范化节点（不修改原对象；缺失字段给安全默认）。
 */
export function normalizeNode(raw, { parentId = null, order = 0, kind = 'studio' } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = r.id != null && String(r.id) !== '' ? String(r.id) : `node-${order}`;
  const visible = r.visible === undefined ? true : !!r.visible;
  let state = typeof r.state === 'string' && r.state.trim() ? r.state.trim() : (visible ? 'default' : 'hidden');
  const node = {
    id,
    name: String(r.name ?? '').trim(),
    type: mapNodeType(r.type),
    text: r.text == null ? '' : String(r.text).trim(),
    x: num(r.x), y: num(r.y), w: Math.max(0, num(r.w)), h: Math.max(0, num(r.h)),
    parentId: r.parentId === undefined ? parentId : (r.parentId === null ? null : String(r.parentId)),
    visible,
    state,
    style: normStyle(r.style),
    interactions: Array.isArray(r.interactions) ? r.interactions.map(normInteraction).filter(Boolean) : [],
    children: Array.isArray(r.children) ? r.children.map(String) : [],
    states: Array.isArray(r.states) ? r.states.map(s => normState(s)).filter(Boolean) : null,
    order: Number.isFinite(Number(r.order)) ? Number(r.order) : order,
    interactive: r.interactive === true,
    meta: normMeta(r.meta),
    source: {
      kind: typeof r.source?.kind === 'string' ? r.source.kind : kind,
      rawId: r.source?.rawId != null ? String(r.source.rawId) : id,
    },
  };
  if (state === 'visible') state = 'default';
  node.state = state;
  return node;
}

function normState(s) {
  if (!s || typeof s !== 'object') return null;
  const name = String(s.name ?? '').trim();
  if (!name) return null;
  const nodes = Array.isArray(s.nodes) ? s.nodes.map((n, i) => normalizeNode(n, { order: i, kind: n?.source?.kind || 'studio' })) : [];
  return { name, nodes };
}

export function makeParseReport(partial = {}) {
  const p = partial && typeof partial === 'object' ? partial : {};
  const warnings = [];
  const seen = new Set();
  if (Array.isArray(p.warnings)) {
    for (const w of p.warnings) {
      if (!w || typeof w !== 'object') continue;
      const item = { code: String(w.code ?? 'UNSUPPORTED_TYPE').trim(), detail: String(w.detail ?? '').trim() };
      if (w.pageId != null && w.pageId !== '') item.pageId = String(w.pageId);
      if (w.nodeId != null && w.nodeId !== '') item.nodeId = String(w.nodeId);
      const key = `${item.code}|${item.pageId || ''}|${item.nodeId || ''}|${item.detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push(item);
    }
  }
  warnings.sort((a, b) =>
    naturalCompare(a.code, b.code) ||
    naturalCompare(a.pageId || '', b.pageId || '') ||
    naturalCompare(a.nodeId || '', b.nodeId || '') ||
    naturalCompare(a.detail || '', b.detail || ''));
  const limits = [];
  const seenL = new Set();
  if (Array.isArray(p.limits)) {
    for (const l of p.limits) {
      if (l == null) continue;
      const s = String(l).trim();
      if (!s || seenL.has(s)) continue;
      seenL.add(s);
      limits.push(s);
    }
  }
  const adapters = Array.isArray(p.adapters)
    ? p.adapters.filter(a => a && typeof a === 'object').map(a => ({ ...a }))
    : [];
  return { supported: p.supported !== false, warnings, limits, adapters };
}

function normalizeFlows(flows) {
  const out = [];
  const seen = new Set();
  if (Array.isArray(flows)) {
    for (const f of flows) {
      if (!f || typeof f !== 'object') continue;
      const from = String(f.from ?? '').trim();
      const to = String(f.to ?? '').trim();
      if (!from || !to) continue;
      const via = f.via == null ? '' : String(f.via);
      const event = String(f.event ?? 'click');
      const key = `${from}|${to}|${via}|${event}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ from, to, via, event });
    }
  }
  out.sort((a, b) => naturalCompare(a.from, b.from) || naturalCompare(a.to, b.to) || naturalCompare(a.via, b.via) || naturalCompare(a.event, b.event));
  return out;
}

function normalizePage(raw, idx, kind) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = r.id != null && String(r.id) !== '' ? String(r.id) : `page-${idx + 1}`;
  const nodes = Array.isArray(r.nodes) ? r.nodes.map((n, i) => normalizeNode(n, { order: i, kind })) : [];
  const evidence = r.evidence && typeof r.evidence === 'object' ? {
    screenshot: r.evidence.screenshot ?? null,
    screenshotError: r.evidence.screenshotError ?? null,
    scale: Number.isFinite(Number(r.evidence.scale)) ? Number(r.evidence.scale) : 1,
    imageW: Number.isFinite(Number(r.evidence.imageW)) ? Number(r.evidence.imageW) : 0,
    imageH: Number.isFinite(Number(r.evidence.imageH)) ? Number(r.evidence.imageH) : 0,
  } : { screenshot: null, screenshotError: null, scale: 1, imageW: 0, imageH: 0 };
  const meta = r.meta && typeof r.meta === 'object' ? { ...r.meta } : {};
  return {
    id,
    name: String(r.name ?? '').trim(),
    width: Math.max(0, num(r.width)),
    height: Math.max(0, num(r.height)),
    nodes,
    evidence,
    meta,
  };
}

/**
 * 规范化整个 IR（不修改入参）。缺失字段给安全默认；多余字段丢弃。
 */
export function normalizeIr(ir) {
  const r = ir && typeof ir === 'object' ? ir : {};
  const proj = r.project && typeof r.project === 'object' ? r.project : {};
  const inputKind = INPUT_KINDS.includes(proj.inputKind) ? proj.inputKind : 'rp';
  const kind = inputKind === 'rp' ? 'studio' : 'html-dom';
  const pages = Array.isArray(r.pages) ? r.pages.map((p, i) => normalizePage(p, i, kind)) : [];
  const design = r.design && typeof r.design === 'object' ? JSON.parse(JSON.stringify(r.design)) : {};
  let spec = null;
  if (r.spec && typeof r.spec === 'object') {
    spec = {
      sourceFile: r.spec.sourceFile == null ? null : String(r.spec.sourceFile),
      format: r.spec.format == null ? null : String(r.spec.format),
      clauses: Array.isArray(r.spec.clauses) ? r.spec.clauses.map(c => (c && typeof c === 'object' ? { ...c } : c)).filter(Boolean) : [],
    };
  }
  const project = {
    name: String(proj.name ?? '').trim(),
    inputKind,
    pageCount: pages.length,
    widgetCount: pages.reduce((acc, p) => acc + p.nodes.length, 0),
    sourceHash: String(proj.sourceHash ?? '').trim().toLowerCase(),
  };
  return {
    schema: IR_SCHEMA,
    project,
    pages,
    flows: normalizeFlows(r.flows),
    parseReport: makeParseReport(r.parseReport || {}),
    spec,
    design,
  };
}

/**
 * finalizeIr：确定性整理。
 * - 每页节点按 (order 升序, id 字典序) 排序，并重排 children 以匹配 order
 * - states 内部节点同样排序
 * - 页面按 id 自然序排序（首页由 meta.isStart 或页面顺序决定——排序后仍保持 id 稳定）
 * - 颜色归一化、parseReport/flows 去重排序、widgetCount 重新统计
 * - 不写时间戳、不生成随机 id
 */
export function finalizeIr(ir) {
  const out = normalizeIr(ir);
  const nodeSort = (a, b) => (a.order - b.order) || naturalCompare(a.id, b.id);
  for (const page of out.pages) {
    page.nodes.sort(nodeSort);
    for (const n of page.nodes) {
      if (n.states) {
        for (const st of n.states) st.nodes.sort(nodeSort);
      }
      if (n.children.length) {
        const orderMap = new Map(page.nodes.map(x => [x.id, x.order]));
        n.children.sort((a, b) => {
          const oa = orderMap.has(a) ? orderMap.get(a) : Number.MAX_SAFE_INTEGER;
          const ob = orderMap.has(b) ? orderMap.get(b) : Number.MAX_SAFE_INTEGER;
          return oa - ob || naturalCompare(a, b);
        });
      }
    }
    page.nodes.sort(nodeSort);
  }
  out.pages.sort((a, b) => naturalCompare(a.id, b.id));
  out.project.pageCount = out.pages.length;
  out.project.widgetCount = out.pages.reduce((acc, p) => acc + p.nodes.length, 0);
  return out;
}

/* ------------------------------- 校验 ------------------------------- */

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

const COLOR_RE = /^(#[0-9A-F]{6}|rgba\(\d{1,3},\d{1,3},\d{1,3},(0|1|0?\.\d+)\))$/;

/**
 * 轻量校验（字段类型、id 引用、bbox 有限、颜色格式）。不抛异常。
 * @returns {{ok:boolean, errors:{path:string,message:string}[]}}
 */
export function validateIr(ir) {
  const errors = [];
  const err = (path, message) => { if (errors.length < 200) errors.push({ path, message }); };
  if (!ir || typeof ir !== 'object') { return { ok: false, errors: [{ path: '$', message: 'IR 必须是对象' }] }; }
  if (ir.schema !== IR_SCHEMA) err('schema', `schema 必须为 '${IR_SCHEMA}'，实际 ${JSON.stringify(ir.schema)}`);
  if (!ir.project || typeof ir.project !== 'object') err('project', '缺少 project 对象');
  else {
    if (!INPUT_KINDS.includes(ir.project.inputKind)) err('project.inputKind', `inputKind 非法：${JSON.stringify(ir.project.inputKind)}`);
    if (!Number.isInteger(ir.project.pageCount)) err('project.pageCount', 'pageCount 必须是整数');
    if (!Number.isInteger(ir.project.widgetCount)) err('project.widgetCount', 'widgetCount 必须是整数');
    if (ir.project.sourceHash !== undefined && typeof ir.project.sourceHash !== 'string') err('project.sourceHash', 'sourceHash 必须是字符串');
  }
  if (!Array.isArray(ir.pages)) {
    err('pages', 'pages 必须是数组');
  } else {
    if (ir.pages.length === 0) err('pages', 'pages 不能为空');
    const pageIds = new Set();
    ir.pages.forEach((page, pi) => {
      const pp = `pages[${pi}]`;
      if (!page || typeof page !== 'object') { err(pp, '页面必须是对象'); return; }
      if (typeof page.id !== 'string' || !page.id.trim()) err(`${pp}.id`, '页面 id 必须是非空字符串');
      else if (pageIds.has(page.id)) err(`${pp}.id`, `页面 id 重复：${page.id}`);
      else pageIds.add(page.id);
      if (typeof page.name !== 'string') err(`${pp}.name`, 'name 必须是字符串');
      if (!isFiniteNumber(page.width) || page.width < 0) err(`${pp}.width`, 'width 必须是非负有限数');
      if (!isFiniteNumber(page.height) || page.height < 0) err(`${pp}.height`, 'height 必须是非负有限数');
      if (!Array.isArray(page.nodes)) { err(`${pp}.nodes`, 'nodes 必须是数组'); return; }
      const nodeIds = new Set();
      page.nodes.forEach((n, ni) => {
        const np = `${pp}.nodes[${ni}]`;
        if (!n || typeof n !== 'object') { err(np, '节点必须是对象'); return; }
        if (typeof n.id !== 'string' || !n.id.trim()) err(`${np}.id`, '节点 id 必须是非空字符串');
        else if (nodeIds.has(n.id)) err(`${np}.id`, `节点 id 重复：${n.id}`);
        else nodeIds.add(n.id);
        if (typeof n.type !== 'string' || !NODE_TYPE_SET.has(n.type)) err(`${np}.type`, `type 非法：${JSON.stringify(n.type)}`);
        for (const k of ['x', 'y', 'w', 'h']) {
          if (!isFiniteNumber(n[k])) err(`${np}.${k}`, `${k} 必须是有限数`);
        }
        if (isFiniteNumber(n.w) && n.w < 0) err(`${np}.w`, 'w 不能为负');
        if (isFiniteNumber(n.h) && n.h < 0) err(`${np}.h`, 'h 不能为负');
        if (typeof n.visible !== 'boolean') err(`${np}.visible`, 'visible 必须是布尔');
        if (typeof n.state !== 'string' || !n.state) err(`${np}.state`, 'state 必须是非空字符串');
        if (typeof n.name !== 'string') err(`${np}.name`, 'name 必须是字符串');
        if (typeof n.text !== 'string') err(`${np}.text`, 'text 必须是字符串');
        if (!isFiniteNumber(n.order)) err(`${np}.order`, 'order 必须是有限数');
        if (n.parentId !== null && typeof n.parentId !== 'string') err(`${np}.parentId`, 'parentId 必须是字符串或 null');
        if (!Array.isArray(n.children)) err(`${np}.children`, 'children 必须是数组');
        if (!n.style || typeof n.style !== 'object') err(`${np}.style`, 'style 必须是对象');
        else {
          for (const [k, v] of Object.entries(n.style)) {
            if (v === null) { err(`${np}.style.${k}`, 'style 字段不得为 null'); continue; }
            if (['fill', 'color', 'bg', 'background'].includes(k) && typeof v === 'string' && !COLOR_RE.test(v) && !HEX6.test(v) && !/^rgba?\(/.test(v)) {
              err(`${np}.style.${k}`, `颜色格式非法：${JSON.stringify(v)}`);
            }
            if (v !== undefined && typeof v === 'object') err(`${np}.style.${k}`, 'style 字段必须是标量');
          }
        }
        if (!Array.isArray(n.interactions)) err(`${np}.interactions`, 'interactions 必须是数组');
        else {
          n.interactions.forEach((ix, ii) => {
            const ip = `${np}.interactions[${ii}]`;
            if (!ix || typeof ix !== 'object') { err(ip, 'interaction 必须是对象'); return; }
            if (typeof ix.event !== 'string' || !ix.event) err(`${ip}.event`, 'event 必须是非空字符串');
            if (!Array.isArray(ix.actions)) err(`${ip}.actions`, 'actions 必须是数组');
            else ix.actions.forEach((a, ai) => {
              if (!a || typeof a !== 'object') { err(`${ip}.actions[${ai}]`, 'action 必须是对象'); return; }
              if (!ACTION_TYPE_SET.has(a.type)) err(`${ip}.actions[${ai}].type`, `action type 非法：${JSON.stringify(a.type)}`);
            });
          });
        }
        if (n.states !== null && n.states !== undefined && !Array.isArray(n.states)) err(`${np}.states`, 'states 必须是数组或 null');
      });
      // 引用检查
      page.nodes.forEach((n, ni) => {
        const np = `${pp}.nodes[${ni}]`;
        if (n.parentId !== null && n.parentId !== undefined && !nodeIds.has(n.parentId)) err(`${np}.parentId`, `parentId 不存在的节点：${n.parentId}`);
        if (Array.isArray(n.children)) {
          n.children.forEach((cid, ci) => {
            if (!nodeIds.has(cid)) err(`${np}.children[${ci}]`, `children 引用了不存在的节点：${cid}`);
            if (cid === n.id) err(`${np}.children[${ci}]`, '节点不能把自己作为子节点');
          });
        }
      });
    });
    // flows 引用检查
    if (!Array.isArray(ir.flows)) err('flows', 'flows 必须是数组');
    else ir.flows.forEach((f, fi) => {
      const fp = `flows[${fi}]`;
      if (!f || typeof f !== 'object') { err(fp, 'flow 必须是对象'); return; }
      if (!pageIds.has(f.from)) err(`${fp}.from`, `flow.from 指向不存在的页面：${f.from}`);
      if (!pageIds.has(f.to)) err(`${fp}.to`, `flow.to 指向不存在的页面：${f.to}`);
    });
  }
  if (!ir.parseReport || typeof ir.parseReport !== 'object') err('parseReport', '缺少 parseReport 对象');
  else {
    if (typeof ir.parseReport.supported !== 'boolean') err('parseReport.supported', 'supported 必须是布尔');
    if (!Array.isArray(ir.parseReport.warnings)) err('parseReport.warnings', 'warnings 必须是数组');
    if (!Array.isArray(ir.parseReport.limits)) err('parseReport.limits', 'limits 必须是数组');
  }
  if (ir.spec !== null && ir.spec !== undefined) {
    if (typeof ir.spec !== 'object' || !Array.isArray(ir.spec.clauses)) err('spec', 'spec 必须为 null 或含 clauses 数组的对象');
  }
  if (ir.design !== undefined && (typeof ir.design !== 'object' || ir.design === null)) err('design', 'design 必须是对象');
  return { ok: errors.length === 0, errors };
}

/** 校验失败抛 E_IR_INVALID（错误码来自 errors.mjs） */
export function assertIr(ir, { code = 'E_IR_INVALID' } = {}) {
  const res = validateIr(ir);
  if (!res.ok) {
    throw fail(code, {
      message: `IR 校验失败（${res.errors.length} 项）：${res.errors[0].path} ${res.errors[0].message}`,
      errors: res.errors,
    });
  }
  return true;
}

export function irSummary(ir) {
  if (!ir || typeof ir !== 'object') return { pageCount: 0, widgetCount: 0, flowCount: 0, warningCount: 0 };
  const pages = Array.isArray(ir.pages) ? ir.pages : [];
  return {
    pageCount: pages.length,
    widgetCount: pages.reduce((acc, p) => acc + (Array.isArray(p?.nodes) ? p.nodes.length : 0), 0),
    flowCount: Array.isArray(ir.flows) ? ir.flows.length : 0,
    warningCount: Array.isArray(ir.parseReport?.warnings) ? ir.parseReport.warnings.length : 0,
  };
}

/** 按 id 找页 */
export function findPage(ir, pageId) {
  return (ir?.pages || []).find(p => p.id === pageId) || null;
}

/** 按 id 找节点（返回 { page, node }） */
export function findNode(ir, nodeId) {
  for (const page of ir?.pages || []) {
    for (const node of page.nodes || []) {
      if (node.id === nodeId) return { page, node };
    }
  }
  return null;
}

const ir = {
  IR_SCHEMA, NODE_TYPES, ACTION_TYPES, INPUT_KINDS, SEVERITIES, CATEGORIES,
  VERIFY_VALUES, SEVERITY_RANK, mapNodeType, normalizeColor, naturalCompare,
  normalizeNode, normalizeIr, finalizeIr, validateIr, assertIr, makeParseReport,
  irSummary, findPage, findNode,
};

export default ir;

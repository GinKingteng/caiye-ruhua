/**
 * 裁页入画 · 原型体检 —— 设计要素统计（纯函数、确定性）
 *
 * collectDesignStats(ir) 仅读取 IR（caiye/checkup-ir/1）可见节点，统计：
 *   颜色（fill/text/border/shadow/background）、字体、字号、间距、圆角、阴影、组件、页面尺寸、布局候选、交互模式计数。
 * 输出是 extractDesignTokens() 的唯一输入；本模块不做任何阈值判断、不写文件。
 * 另外导出颜色工具（normalizeColor/colorRgb/colorHsl/relativeLuminance/colorLab/deltaE76）
 * 与 clusterColors（ΔE76 < 3 合并到频次最高代表，tie-break 按 hex 字典序）。
 */

const TEXTISH = new Set([
  'text', 'label', 'heading', 'button', 'link', 'iconButton', 'formSubmit', 'tab', 'tabPanel',
  'menu', 'menuItem', 'nav', 'topbar', 'sidebar', 'cell', 'tableHeader', 'listItem', 'list',
  'dialog', 'card', 'box', 'panel', 'other', 'shape',
]);
const CONTROL_TYPES = new Set(['button', 'formSubmit', 'input', 'input-text', 'input-password', 'textarea', 'select', 'checkbox', 'radio']);
const INTERACTIVE_TYPES = new Set([
  'button', 'link', 'iconButton', 'formSubmit', 'input', 'input-text', 'input-password', 'textarea',
  'select', 'checkbox', 'radio', 'tab', 'menuItem', 'listItem', 'cell',
]);
const COMPONENT_TYPES = new Set([
  'button', 'formSubmit', 'link', 'input', 'input-text', 'input-password', 'textarea', 'checkbox',
  'radio', 'select', 'table', 'card', 'box', 'tabs', 'tab', 'nav', 'menu', 'sidebar', 'dialog', 'mask',
]);
const CONTAINER_TYPES = new Set([
  'dynamicPanel', 'panel', 'box', 'card', 'group', 'repeater', 'table', 'form', 'list', 'nav',
  'sidebar', 'menu', 'tabPanel', 'dialog',
]);
const SIDEBAR_TYPES = new Set(['sidebar', 'dynamicPanel', 'menu', 'nav', 'panel', 'rect', 'box']);
const TOPBAR_TYPES = new Set(['topbar', 'nav', 'rect', 'box', 'panel', 'group', 'other', 'shape']);

const clampNum = (v, min, max) => Math.min(max, Math.max(min, v));
const pad2 = n => String(n).padStart(2, '0');

function toHex2(n) {
  return clampNum(Math.round(n), 0, 255).toString(16).padStart(2, '0');
}

export function normalizeColor(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  if (!s || s === 'none' || s === 'transparent' || s === 'initial' || s === 'inherit') return null;
  const hex = /^#([0-9a-f]{3,8})$/.exec(s);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    else if (h.length === 4) h = h.split('').map(c => c + c).join('');
    if (h.length === 6) return '#' + h.toUpperCase();
    if (h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
      const a = parseInt(h.slice(6, 8), 16) / 255;
      return rgbaOrHex(r, g, b, a);
    }
    return null;
  }
  const rgb = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/.exec(s);
  if (rgb) {
    const r = Number(rgb[1]), g = Number(rgb[2]), b = Number(rgb[3]);
    if (![r, g, b].every(Number.isFinite)) return null;
    let a = 1;
    if (rgb[4] !== undefined) {
      a = rgb[4].endsWith('%') ? Number(rgb[4].slice(0, -1)) / 100 : Number(rgb[4]);
    }
    if (!Number.isFinite(a)) return null;
    return rgbaOrHex(r, g, b, a);
  }
  return null;
}

function rgbaOrHex(r, g, b, a) {
  if (a < 0.05) return null;
  if (a >= 0.95) return ('#' + toHex2(r) + toHex2(g) + toHex2(b)).toUpperCase();
  const rr = clampNum(Math.round(r), 0, 255), gg = clampNum(Math.round(g), 0, 255), bb = clampNum(Math.round(b), 0, 255);
  const aa = Math.round(clampNum(a, 0, 1) * 100) / 100;
  return `rgba(${rr}, ${gg}, ${bb}, ${aa})`;
}

export function colorRgb(color) {
  const v = normalizeColor(color);
  if (!v) return null;
  if (v.startsWith('#')) {
    return { r: parseInt(v.slice(1, 3), 16), g: parseInt(v.slice(3, 5), 16), b: parseInt(v.slice(5, 7), 16), a: 1 };
  }
  const m = /^rgba\((\d+), (\d+), (\d+), ([0-9.]+)\)$/.exec(v);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: Number(m[4]) };
}

/** 相对亮度（0..1，与生成侧 hexLum 的 sRGB 线性化口径一致） */
export function relativeLuminance(color) {
  const rgb = colorRgb(color);
  if (!rgb) return null;
  const f = c => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(rgb.r) + 0.7152 * f(rgb.g) + 0.0722 * f(rgb.b);
}

export function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg), l2 = relativeLuminance(bg);
  if (l1 === null || l2 === null) return null;
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

export function colorHsl(color) {
  const rgb = colorRgb(color);
  if (!rgb) return null;
  const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)); break;
      case g: h = ((b - r) / d + 2); break;
      default: h = ((r - g) / d + 4); break;
    }
    h *= 60;
  }
  return { h, s, l };
}

export function colorLab(color) {
  const rgb = colorRgb(color);
  if (!rgb) return null;
  const f = c => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const r = f(rgb.r), g = f(rgb.g), b = f(rgb.b);
  // sRGB -> XYZ (D65)
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = (r * 0.2126729 + g * 0.7151522 + b * 0.0721750);
  const z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883;
  const g2 = t => (t > 0.008856 ? Math.cbrt(t) : (7.787 * t + 16 / 116));
  const fx = g2(x), fy = g2(y), fz = g2(z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

export function deltaE76(lab1, lab2) {
  if (!lab1 || !lab2) return Infinity;
  return Math.sqrt((lab1.L - lab2.L) ** 2 + (lab1.a - lab2.a) ** 2 + (lab1.b - lab2.b) ** 2);
}

export function isHex6(v) {
  return typeof v === 'string' && /^#[0-9A-Fa-f]{6}$/.test(v);
}

export function emptyColorBucket(value) {
  return {
    value,
    count: 0,
    pages: new Set(),
    samples: new Set(),
    sources: { fill: 0, text: 0, border: 0, shadow: 0, background: 0 },
    semantic: { success: 0, warning: 0, danger: 0 },
    buttonLink: 0,
    pageCountN: 0,
  };
}

function mergeInto(target, src) {
  target.count += src.count || 0;
  const pages = src.pages;
  if (pages instanceof Set) for (const p of pages) target.pages.add(p);
  else if (Array.isArray(pages)) for (const p of pages) target.pages.add(p);
  else if (typeof pages === 'number') target.pageCountN += pages;
  const samples = src.samples;
  if (samples instanceof Set) for (const s of samples) target.samples.add(s);
  else if (Array.isArray(samples)) for (const s of samples) target.samples.add(s);
  if (src.sources && typeof src.sources === 'object') {
    for (const k of Object.keys(target.sources)) target.sources[k] += Number(src.sources[k]) || 0;
  }
  if (src.semantic && typeof src.semantic === 'object') {
    for (const k of Object.keys(target.semantic)) target.semantic[k] += Number(src.semantic[k]) || 0;
  }
  target.buttonLink += src.buttonLink || 0;
}

/**
 * 颜色聚类：精确桶按 count 降序（tie-break hex 字典序）排队，逐桶并入
 * 「代表色与它 ΔE76 < 3」且频次最高的已有代表；否则自成一簇。
 */
export function clusterColors(entries) {
  const exact = new Map();
  for (const e of entries || []) {
    if (!e || !e.value) continue;
    let b = exact.get(e.value);
    if (!b) { b = emptyColorBucket(e.value); exact.set(e.value, b); }
    mergeInto(b, e);
  }
  const list = [...exact.values()].filter(b => b.count > 0);
  const byValue = (a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
  list.sort((a, b) => b.count - a.count || byValue(a, b));
  const clusters = [];
  for (const b of list) {
    const lab = colorLab(b.value);
    let target = null;
    if (lab) {
      for (const c of clusters) {
        if (!c.lab) continue;
        if (deltaE76(c.lab, lab) < 3) { target = c; break; }
      }
    }
    if (target) mergeInto(target, b);
    else {
      const cluster = emptyColorBucket(b.value);
      mergeInto(cluster, b);
      cluster.lab = lab;
      clusters.push(cluster);
    }
  }
  clusters.sort((a, b) => b.count - a.count || byValue(a, b));
  return clusters;
}

/** 颜色桶 → 可序列化结构 */
export function finalizeColorBucket(b) {
  const pages = b.pages instanceof Set ? [...b.pages].sort() : Array.isArray(b.pages) ? [...b.pages].sort() : [];
  const samples = b.samples instanceof Set ? [...b.samples].sort() : Array.isArray(b.samples) ? [...b.samples].sort() : [];
  const out = {
    value: b.value,
    count: b.count,
    pages: pages.length || b.pageCountN || 0,
    pageIds: pages,
    samples: samples.slice(0, 5),
    sources: { ...(b.sources || {}) },
    semantic: { ...(b.semantic || {}) },
    buttonLink: b.buttonLink || 0,
  };
  return out;
}

export function normalizeShadow(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().replace(/\s+/g, ' ');
  if (!s || s === 'none') return null;
  s = s.replace(/rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}\b/g, m => normalizeColor(m) || m);
  s = s.replace(/\s*,\s*/g, ', ');
  return s;
}

function extractColorsFromText(str) {
  const out = [];
  if (typeof str !== 'string') return out;
  const re = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g;
  let m;
  while ((m = re.exec(str))) {
    const c = normalizeColor(m[0]);
    if (c) out.push(c);
  }
  return out;
}

export function parseFontFamily(raw) {
  if (Array.isArray(raw)) {
    for (const f of raw) {
      const v = parseFontFamily(f);
      if (v) return v;
    }
    return null;
  }
  if (typeof raw !== 'string') return null;
  const first = raw.split(',')[0].trim().replace(/^["']|["']$/g, '').trim();
  return first || null;
}

export function parseLength(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const m = /^(-?[0-9.]+)\s*(px|pt|em|rem|%)?$/i.exec(raw.trim());
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const unit = (m[2] || 'px').toLowerCase();
    if (unit === 'pt') return n * 4 / 3;
    if (unit === 'em' || unit === 'rem') return n * 16;
    return n;
  }
  return null;
}

export function parsePadding(raw) {
  const out = [];
  if (raw === undefined || raw === null) return out;
  if (typeof raw === 'number') { if (Number.isFinite(raw)) out.push(raw); return out; }
  if (Array.isArray(raw)) {
    for (const v of raw) { const n = parseLength(v); if (n !== null) out.push(n); }
    return out;
  }
  if (typeof raw === 'object') {
    for (const k of ['top', 'right', 'bottom', 'left']) {
      const n = parseLength(raw[k]);
      if (n !== null) out.push(n);
    }
    return out;
  }
  if (typeof raw === 'string') {
    for (const part of raw.trim().split(/\s+/)) {
      const n = parseLength(part);
      if (n !== null) out.push(n);
    }
    return out;
  }
  return out;
}

function paddingXOf(meta) {
  if (!meta || typeof meta !== 'object') return null;
  if (typeof meta.paddingX === 'number' && Number.isFinite(meta.paddingX)) return meta.paddingX;
  const pad = meta.padding;
  if (typeof pad === 'number' && Number.isFinite(pad)) return pad;
  if (Array.isArray(pad) && pad.length === 4) {
    const r = parseLength(pad[1]), l = parseLength(pad[3]);
    if (r !== null && l !== null) return (r + l) / 2;
  }
  if (pad && typeof pad === 'object' && !Array.isArray(pad)) {
    const r = parseLength(pad.right), l = parseLength(pad.left);
    if (r !== null && l !== null) return (r + l) / 2;
  }
  return null;
}

export function parseBorder(raw) {
  const out = { colors: [], width: null };
  if (raw === undefined || raw === null) return out;
  if (typeof raw === 'object') {
    const c = normalizeColor(raw.color);
    if (c) out.colors.push(c);
    const w = parseLength(raw.width);
    if (w !== null) out.width = w;
    return out;
  }
  if (typeof raw === 'string') {
    out.colors = extractColorsFromText(raw);
    const m = /(-?[0-9.]+)\s*px/i.exec(raw);
    if (m) out.width = Number(m[1]);
  }
  return out;
}

export function median(nums) {
  const arr = (nums || []).filter(n => Number.isFinite(n)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

/** 众数；并列取数值更小者（prefer='small'）或字典序更小者 */
export function mode(values, prefer = 'small') {
  const map = new Map();
  for (const v of values || []) {
    if (v === undefined || v === null) continue;
    map.set(v, (map.get(v) || 0) + 1);
  }
  let best = null, bestCount = -1;
  for (const [v, c] of map) {
    if (c > bestCount) { best = v; bestCount = c; continue; }
    if (c === bestCount) {
      if (prefer === 'small' && typeof v === 'number' && typeof best === 'number' && v < best) best = v;
      else if (prefer === 'lex' && String(v) < String(best)) best = v;
    }
  }
  return best;
}

const hasText = n => n && typeof n.text === 'string' && n.text.trim().length > 0;
const isVisible = n => n && n.visible !== false;
const styleOf = n => (n && n.style && typeof n.style === 'object' ? n.style : {});
const metaOf = n => (n && n.meta && typeof n.meta === 'object' ? n.meta : {});

function semanticHintOf(node) {
  const name = String(node?.name || '');
  const text = String(node?.text || '');
  const id = String(node?.id || '');
  const s = `${name} ${text} ${id}`;
  if (/危险|错误|失败|异常|fail|error|danger/i.test(s)) return 'danger';
  if (/警告|提醒|警示|warning|warn/i.test(s)) return 'warning';
  if (/成功|完成|success|ok-|passed/i.test(s)) return 'success';
  return null;
}

function newValueBucket(value) {
  return { value, count: 0, pages: new Set(), samples: new Set() };
}

function addValue(map, value, pageId, sample, numeric = true) {
  const key = numeric ? String(value) : String(value);
  let b = map.get(key);
  if (!b) { b = newValueBucket(value); map.set(key, b); }
  b.count++;
  b.pages.add(pageId);
  if (b.samples.size < 20) b.samples.add(sample);
}

function finalizeValueBuckets(map) {
  const out = [];
  for (const b of map.values()) {
    out.push({
      value: b.value,
      count: b.count,
      pages: b.pages.size,
      pageIds: [...b.pages].sort(),
      samples: [...b.samples].sort().slice(0, 5),
    });
  }
  return out;
}

function isTopLevel(node, pageId, byId) {
  if (!node.parentId) return true;
  if (node.parentId === pageId || node.parentId === 'page' || node.parentId === 'root') return true;
  const parent = byId.get(node.parentId);
  if (!parent) return true;
  return parent.type === 'page' || parent.type === 'background';
}

export function collectDesignStats(ir) {
  const rawPages = Array.isArray(ir?.pages) ? ir.pages : [];
  const colorMaps = {
    fill: new Map(), text: new Map(), border: new Map(), shadow: new Map(), background: new Map(),
  };
  const addColor = (source, raw, pageId, nodeId, node, pageHints) => {
    const value = normalizeColor(raw);
    if (!value) return;
    const map = colorMaps[source];
    let b = map.get(value);
    if (!b) { b = emptyColorBucket(value); map.set(value, b); }
    b.count++;
    b.pages.add(pageId);
    b.samples.add(`${pageId}/${nodeId}`);
    b.sources[source] = (b.sources[source] || 0) + 1;
    if (source === 'fill' && node) {
      if (node.type === 'button' || node.type === 'formSubmit' || node.type === 'link') b.buttonLink++;
    }
    const hint = semanticHintOf(node);
    if (hint) b.semantic[hint]++;
    if (pageHints && semanticHintOf({ name: pageHints })) b.semantic[semanticHintOf({ name: pageHints })]++;
  };

  const fontMap = new Map();
  const sizeMap = new Map();
  const spacingMap = new Map();
  const radiusMap = new Map();
  const shadowMap = new Map();
  const stats = {
    schema: 'caiye/design-stats/1',
    project: {
      name: String(ir?.project?.name || '未命名原型'),
      inputKind: String(ir?.project?.inputKind || ''),
      widgetCount: Number(ir?.project?.widgetCount) || 0,
    },
    pageCount: rawPages.length,
    pages: [],
    pageWidths: [],
    pageHeights: [],
    colors: {}, // fill 等原始桶（finalize 后）
    colorBuckets: [], // 全源聚类
    fonts: [],
    fontSizes: [],
    lineHeights: [],
    spacing: [],
    spacingPageMargin: [],
    radius: [],
    shadow: [],
    components: [],
    controls: [],
    cards: [],
    borderWidths: [],
    layout: {
      sidebarCandidates: [], topbarCandidates: [],
    },
    patterns: { modal: 0, tabs: 0, collapse: 0 },
    accessibility: {
      textNodes: 0, minFontSize: null, minTargetSize: null, contrastMin: null, contrastSamples: 0,
    },
    nodes: { total: 0, text: 0, interactive: 0 },
    pageBackgrounds: {},
  };

  const borderWidthMap = new Map();
  const addFont = (family, pageId, sample) => {
    let b = fontMap.get(family);
    if (!b) { b = newValueBucket(family); fontMap.set(family, b); }
    b.count++; b.pages.add(pageId); if (b.samples.size < 20) b.samples.add(sample);
  };

  for (const page of rawPages) {
    const pageId = String(page?.id ?? '');
    const pageName = String(page?.name ?? pageId);
    const pageW = Number(page?.width) || 0;
    const pageH = Number(page?.height) || 0;
    const nodes = (Array.isArray(page?.nodes) ? page.nodes : []).filter(n => n && typeof n === 'object' && !Array.isArray(n));
    const byId = new Map();
    for (const n of nodes) byId.set(String(n.id), n);
    // children map
    const childrenByParent = new Map();
    for (const n of nodes) {
      if (!n.parentId) continue;
      const k = String(n.parentId);
      if (!childrenByParent.has(k)) childrenByParent.set(k, []);
      childrenByParent.get(k).push(n);
    }
    const descHasText = (n, depth = 0) => {
      if (depth > 3) return false;
      const kids = childrenByParent.get(String(n.id)) || [];
      for (const c of kids) {
        if (hasText(c)) return true;
        if (descHasText(c, depth + 1)) return true;
      }
      return false;
    };

    if (pageW > 0) stats.pageWidths.push(pageW);
    if (pageH > 0) stats.pageHeights.push(pageH);

    const visible = nodes.filter(isVisible);
    stats.nodes.total += visible.length;

    // 页面背景兜底用的最大面积节点
    let bgNodes = 0;
    let topBlocks = [];
    const pageBgForContrast = (() => {
      const bgNode = visible.find(n => n.type === 'background');
      const st = styleOf(bgNode);
      return normalizeColor(st.fill ?? st.bg ?? page?.style?.fill) || '#FFFFFF';
    })();
    stats.pageBackgrounds[pageId] = pageBgForContrast;

    const sidebarCandidates = [];
    const topbarCandidates = [];
    const cards = [];
    let tabsNodes = 0;
    const tabGroups = new Set();

    for (const node of visible) {
      const st = styleOf(node);
      const meta = metaOf(node);
      const nodeId = String(node.id ?? '');
      const sample = `${pageId}/${nodeId}`;
      const fillRaw = (st.fill !== undefined && st.fill !== null && st.fill !== '') ? st.fill : st.bg;

      // ---- 颜色 ----
      if (node.type === 'background' && fillRaw) {
        bgNodes++;
        addColor('background', fillRaw, pageId, nodeId, node);
      }
      if (node.type !== 'background' && fillRaw) addColor('fill', fillRaw, pageId, nodeId, node);
      if (st.color && (hasText(node) || TEXTISH.has(node.type))) addColor('text', st.color, pageId, nodeId, node);
      const border = parseBorder(st.border);
      for (const c of border.colors) addColor('border', c, pageId, nodeId, node);
      if (border.width !== null && border.width > 0) addValue(borderWidthMap, border.width, pageId, sample);
      const shadow = normalizeShadow(st.shadow);
      if (shadow) {
        addValue(shadowMap, shadow, pageId, sample, false);
        for (const c of extractColorsFromText(String(st.shadow))) addColor('shadow', c, pageId, nodeId, node);
      }

      // ---- 字体 ----
      const texts = hasText(node);
      if (texts) {
        stats.nodes.text++;
        const fs = parseLength(st.fontSize);
        const fw = normalizeFontWeight(st.fontWeight);
        const family = parseFontFamily(st.fontFamily ?? meta.fontFamily);
        if (family) addFont(family, pageId, sample);
        if (fs !== null && fs > 0) {
          const sizeKey = `${fs}|${fw}`;
          let b = sizeMap.get(sizeKey);
          if (!b) { b = { value: fs, fontSize: fs, fontWeight: fw, count: 0, pages: new Set(), samples: new Set(), headings: 0, lineHeights: new Map() }; sizeMap.set(sizeKey, b); }
          b.count++; b.pages.add(pageId); if (b.samples.size < 20) b.samples.add(sample);
          const role = String(meta.role || '').toLowerCase();
          if (node.type === 'heading' || ['heading', 'title', 'h1', 'h2', 'h3'].includes(role)) b.headings++;
          const lh = parseLength(st.lineHeight);
          if (lh !== null && lh > 0) b.lineHeights.set(lh, (b.lineHeights.get(lh) || 0) + 1);
          const disabled = meta.disabled === true;
          const op = parseLength(st.opacity);
          const faded = op !== null && op < 0.3;
          if (!disabled && !faded) {
            if (stats.accessibility.minFontSize === null || fs < stats.accessibility.minFontSize) stats.accessibility.minFontSize = fs;
            stats.accessibility.textNodes++;
            // 对比度
            const fg = normalizeColor(st.color);
            let cur = node, bg = null, guard = 0;
            while (cur && guard++ < 24) {
              const cst = styleOf(cur);
              const c = normalizeColor(cst.fill ?? cst.bg);
              if (c) { bg = c; break; }
              cur = cur.parentId ? byId.get(cur.parentId) : null;
            }
            if (!bg) bg = pageBgForContrast;
            if (fg && bg) {
              const cr = contrastRatio(fg, bg);
              if (cr !== null) {
                stats.accessibility.contrastSamples++;
                if (stats.accessibility.contrastMin === null || cr < stats.accessibility.contrastMin) stats.accessibility.contrastMin = Math.round(cr * 100) / 100;
              }
            }
          }
        }
      }

      // ---- 间距 ----
      for (const v of parsePadding(meta.padding)) {
        if (v > 0 && v <= 128) addValue(spacingMap, v, pageId, sample);
      }
      const gapRaw = meta.gap;
      if (gapRaw !== undefined && gapRaw !== null) {
        for (const v of parsePadding(gapRaw)) {
          if (v > 0 && v <= 128) addValue(spacingMap, v, pageId, sample);
        }
      }

      // ---- 圆角 ----
      const radius = parseLength(st.radius);
      if (radius !== null && radius >= 0) addValue(radiusMap, radius, pageId, sample);

      // ---- 卡片 ----
      const isCard = node.type === 'card' || (node.type === 'box' && radius !== null && radius > 0 && descHasText(node));
      if (isCard) cards.push({ pageId, x: Number(node.x) || 0, y: Number(node.y) || 0, w: Number(node.w) || 0, h: Number(node.h) || 0 });

      // ---- 组件 ----
      if (COMPONENT_TYPES.has(node.type)) {
        if (node.type === 'box' && !isCard && !descHasText(node)) { /* 纯装饰 box 不计组件 */ }
        else {
          stats.components.push({
            pageId, nodeId, type: node.type, name: String(node.name || ''),
            x: Number(node.x) || 0, y: Number(node.y) || 0, w: Number(node.w) || 0, h: Number(node.h) || 0,
            fill: normalizeColor(fillRaw), color: normalizeColor(st.color),
            fontSize: parseLength(st.fontSize), fontWeight: normalizeFontWeight(st.fontWeight),
            radius: radius !== null && radius >= 0 ? radius : null,
            paddingX: paddingXOf(meta),
            disabled: meta.disabled === true,
            hasChildText: descHasText(node),
            children: (childrenByParent.get(nodeId) || []).map(c => String(c.id)),
          });
        }
      }
      if (CONTROL_TYPES.has(node.type)) {
        const h = Number(node.h);
        if (Number.isFinite(h) && h > 0) stats.controls.push({ pageId, h });
      }

      // ---- 交互 / 可点击 ----
      const clickable = node.interactive === true || INTERACTIVE_TYPES.has(node.type);
      if (clickable) {
        stats.nodes.interactive++;
        const w = Number(node.w), h = Number(node.h);
        if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
          const m = Math.min(w, h);
          if (stats.accessibility.minTargetSize === null || m < stats.accessibility.minTargetSize) stats.accessibility.minTargetSize = Math.round(m);
        }
      }
      if (node.type === 'dialog') stats.patterns.modal++;
      if (node.type === 'tabs') tabsNodes++;
      if (node.type === 'tab') tabGroups.add(String(node.parentId ?? 'root'));

      // ---- 布局候选 ----
      const x = Number(node.x) || 0, y = Number(node.y) || 0, w = Number(node.w) || 0, h = Number(node.h) || 0;
      if (pageW > 0 && pageH > 0) {
        if (x <= 8 && h >= pageH * 0.8 && w >= 160 && w <= 320 && SIDEBAR_TYPES.has(node.type) && node.type !== 'background') {
          sidebarCandidates.push({ pageId, width: w, height: h, fill: normalizeColor(fillRaw), type: node.type });
        }
        if (y <= 8 && h >= 40 && h <= 80 && w >= pageW * 0.8 && TOPBAR_TYPES.has(node.type) && node.type !== 'background') {
          topbarCandidates.push({ pageId, height: h, width: w, fill: normalizeColor(fillRaw), type: node.type });
        }
      }

      // ---- 顶层块 ----
      if (node.type !== 'background' && isTopLevel(node, pageId, byId)) {
        topBlocks.push({ x, y, w, h });
      }
    }

    // 背景兜底：无 background 节点时取面积最大节点 fill
    if (bgNodes === 0) {
      let best = null, bestArea = -1;
      for (const n of visible) {
        const st = styleOf(n);
        const f = normalizeColor(st.fill ?? st.bg);
        if (!f) continue;
        const area = (Number(n.w) || 0) * (Number(n.h) || 0);
        if (area > bestArea) { bestArea = area; best = { n, f }; }
      }
      if (best) addColor('background', best.f, pageId, String(best.n.id ?? ''), best.n);
    }

    // 页面间距：顶层块 x/y 与相邻间隙
    let pageMargin = null;
    for (const b of topBlocks) {
      if (b.x > 0 && b.x <= 96) {
        addValue(spacingMap, b.x, pageId, `${pageId}/block-x`);
        if (pageW > 0 && b.x < pageW / 2 && (pageMargin === null || b.x < pageMargin)) pageMargin = b.x;
      }
      if (b.y > 0 && b.y <= 96) addValue(spacingMap, b.y, pageId, `${pageId}/block-y`);
    }
    const sortedY = [...topBlocks].sort((a, b) => a.y - b.y || a.x - b.x);
    for (let i = 1; i < sortedY.length; i++) {
      const prev = sortedY[i - 1], cur = sortedY[i];
      const gapV = cur.y - (prev.y + prev.h);
      if (gapV > 0 && gapV <= 96) addValue(spacingMap, gapV, pageId, `${pageId}/gap-v`);
    }
    const byRow = topBlocks.slice().sort((a, b) => a.y - b.y || a.x - b.x);
    for (let i = 0; i < byRow.length; i++) {
      for (let j = i + 1; j < byRow.length; j++) {
        if (Math.abs(byRow[j].y - byRow[i].y) > 4) break;
        const gapH = byRow[j].x - (byRow[i].x + byRow[i].w);
        if (gapH > 0 && gapH <= 96) addValue(spacingMap, gapH, pageId, `${pageId}/gap-h`);
      }
    }
    if (pageMargin !== null) stats.spacingPageMargin.push(pageMargin);

    // 折叠交互：show/hide 动作对且目标为隐藏容器
    const actionMap = new Map();
    for (const node of visible) {
      const ints = Array.isArray(node.interactions) ? node.interactions : [];
      for (const it of ints) {
        const actions = Array.isArray(it?.actions) ? it.actions : [];
        for (const a of actions) {
          if (!a || !a.target) continue;
          const t = String(a.target);
          let rec = actionMap.get(t);
          if (!rec) { rec = { show: 0, hide: 0 }; actionMap.set(t, rec); }
          const type = String(a.type || '').toLowerCase();
          if (type === 'show') rec.show++;
          else if (type === 'hide') rec.hide++;
          else if (type === 'toggle') { rec.show++; rec.hide++; }
        }
      }
    }
    for (const [t, rec] of actionMap) {
      if (!(rec.show > 0 && rec.hide > 0)) continue;
      const target = byId.get(t);
      if (!target || target.visible !== false) continue;
      const isContainer = CONTAINER_TYPES.has(target.type) || (Array.isArray(target.children) && target.children.length > 0);
      if (isContainer) stats.patterns.collapse++;
    }

    stats.patterns.tabs += tabsNodes > 0 ? tabsNodes : tabGroups.size;
    stats.layout.sidebarCandidates.push(...sidebarCandidates);
    stats.layout.topbarCandidates.push(...topbarCandidates);
    stats.cards.push(...cards);
    stats.pages.push({
      id: pageId, name: pageName, width: pageW, height: pageH,
      nodeCount: visible.length,
      sidebar: sidebarCandidates.length > 0, topbar: topbarCandidates.length > 0, cards: cards.length,
    });
  }

  // ---- 颜色聚类 ----
  const allEntries = [];
  for (const src of Object.keys(colorMaps)) {
    for (const b of colorMaps[src].values()) {
      const e = emptyColorBucket(b.value);
      mergeInto(e, b);
      allEntries.push(e);
    }
  }
  stats.colorBuckets = clusterColors(allEntries).map(finalizeColorBucket);
  stats.colors = {};
  for (const src of Object.keys(colorMaps)) {
    stats.colors[src] = clusterColors([...colorMaps[src].values()]).map(finalizeColorBucket);
  }

  // ---- 字体 / 字号 ----
  stats.fonts = finalizeValueBuckets(fontMap).sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1));
  const sizeList = [...sizeMap.values()].map(b => ({
    fontSize: b.fontSize, fontWeight: b.fontWeight, count: b.count,
    pages: b.pages.size, pageIds: [...b.pages].sort(), samples: [...b.samples].sort().slice(0, 5),
    headings: b.headings,
    lineHeight: (() => {
      let best = null, bestC = -1;
      for (const [v, c] of b.lineHeights) { if (c > bestC) { best = v; bestC = c; } }
      return best;
    })(),
  }));
  stats.fontSizes = sizeList.sort((a, b) => b.fontSize - a.fontSize || b.count - a.count || a.fontWeight - b.fontWeight);

  // ---- 间距 / 圆角 / 阴影 ----
  stats.spacing = finalizeValueBuckets(spacingMap).sort((a, b) => b.count - a.count || a.value - b.value);
  stats.radius = finalizeValueBuckets(radiusMap).sort((a, b) => b.count - a.count || a.value - b.value);
  stats.shadow = finalizeValueBuckets(shadowMap).sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1));
  stats.borderWidths = finalizeValueBuckets(borderWidthMap).sort((a, b) => b.count - a.count || a.value - b.value);

  // 控件高度、卡片分组
  stats.controls = stats.controls.map(c => c.h);
  stats.layout.controlHeights = stats.controls.slice();
  stats.layout.cardGroups = [];
  const cardsByPage = new Map();
  for (const c of stats.cards) {
    if (!cardsByPage.has(c.pageId)) cardsByPage.set(c.pageId, []);
    cardsByPage.get(c.pageId).push(c);
  }
  for (const [pid, list] of cardsByPage) {
    const rows = new Map();
    for (const c of list) {
      const k = Math.round(c.y / 4) * 4;
      if (!rows.has(k)) rows.set(k, new Set());
      rows.get(k).add(Math.round(c.x / 8) * 8);
    }
    for (const cols of rows.values()) stats.layout.cardGroups.push({ pageId: pid, cols: cols.size });
  }

  return stats;
}

// 字重归一：字符串 'bold' → 700，其余尽量数字化
export function normalizeFontWeight(raw) {
  if (raw === undefined || raw === null || raw === '') return 400;
  if (raw === 'bold' || raw === 'bolder') return 700;
  if (raw === 'normal' || raw === 'regular') return 400;
  const n = parseLength(raw);
  if (n !== null && Number.isFinite(n) && n >= 100 && n <= 900) return Math.round(n / 100) * 100;
  return 400;
}

export { extractColorsFromText };

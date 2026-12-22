// 规范条款可量化值抽取（规则）：颜色 / 字号 / 间距 / 圆角 / 尺寸 / 画布宽度 / 对比度 / 概数 / 包含禁止。
// 输出统一形状：{ kind, value, unit, tolerance? }。

const COLOR_NAMES = Object.freeze({
  黑色: '#000000', 白色: '#FFFFFF', 灰色: '#808080', 红色: '#FF0000',
  蓝色: '#0000FF', 绿色: '#008000', 黄色: '#FFFF00', 橙色: '#FFA500', 紫色: '#800080', 粉色: '#FFC0CB',
  黑: '#000000', 白: '#FFFFFF', 灰: '#808080', 红: '#FF0000',
  蓝: '#0000FF', 绿: '#008000', 黄: '#FFFF00', 橙: '#FFA500', 紫: '#800080',
});

const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/g;
const RGB_RE = /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)/gi;
const CN_COLOR_RE = /(?:黑色|白色|灰色|红色|蓝色|绿色|黄色|橙色|紫色|粉色)|(?<=[为是：:、，,（(\s])(?:黑|白|灰|红|蓝|绿|黄|橙|紫)(?=[，,。；;、）)\s]|$)/g;

/** 归一颜色：hex（3 位展开）大写；rgb/rgba 归一；中文色名映射；无法识别返回 null。 */
export function normalizeColor(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;
  if (COLOR_NAMES[s]) return COLOR_NAMES[s];
  const hex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(s);
  if (hex) {
    let h = hex[1].toUpperCase();
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    return '#' + h;
  }
  const rgba = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i.exec(s);
  if (rgba) {
    const r = clamp255(rgba[1]), g = clamp255(rgba[2]), b = clamp255(rgba[3]);
    const a = rgba[4] === undefined ? 1 : Number(rgba[4]);
    if (a >= 1) return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('').toUpperCase();
    return `rgba(${r},${g},${b},${a})`;
  }
  return null;
}

function clamp255(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, n));
}

/** 抽取文本中所有颜色，按出现顺序返回 [{value, raw, index}]（value 已归一）。 */
export function extractColors(text) {
  const src = String(text ?? '');
  const hits = [];
  let m;
  HEX_RE.lastIndex = 0;
  while ((m = HEX_RE.exec(src))) {
    const value = normalizeColor(m[0]);
    if (value) hits.push({ value, raw: m[0], index: m.index, end: m.index + m[0].length });
  }
  RGB_RE.lastIndex = 0;
  while ((m = RGB_RE.exec(src))) {
    const value = normalizeColor(m[0]);
    if (value) hits.push({ value, raw: m[0], index: m.index, end: m.index + m[0].length });
  }
  CN_COLOR_RE.lastIndex = 0;
  while ((m = CN_COLOR_RE.exec(src))) {
    const value = normalizeColor(m[0]);
    if (value) hits.push({ value, raw: m[0], index: m.index, end: m.index + m[0].length });
  }
  hits.sort((a, b) => a.index - b.index);
  // 同一位置（如“蓝色”被单字规则重复命中）只留最长
  const out = [];
  for (const h of hits) {
    const prev = out[out.length - 1];
    if (prev && h.index < prev.end) continue;
    out.push(h);
  }
  return out;
}

function classifyContext(ctx) {
  const s = String(ctx || '').toLowerCase();
  if (/(字号|字体大小|字体尺寸|文字大小|文本大小|正文|body\s*text|body\s*font|titlefont|bodyfont|font[\s_-]*size|fontsizes?|font[\s_-]*sizes?)/.test(s)) return 'font-size';
  if (/(圆角|半径|border[\s_-]*radius|borderradius|rounded|radius)/.test(s)) return 'radius';
  if (/(间距|边距|内边距|外边距|间隙|留白|padding|margin|gap|spacing)/.test(s)) return 'spacing';
  if (/(对比度|contrast)/.test(s)) return 'contrast';
  if (/((画布|页面|设计稿|视口|屏幕|page|canvas|viewport|artboard)[^，,；;。\n]{0,14}(宽|width))|((宽|width)[^，,；;。\n]{0,14}(画布|页面|page|canvas|viewport))|(pagewidth|canvaswidth)/.test(s)) return 'page-width';
  if (/(宽度|高度|尺寸|大小|按钮|输入框|卡片|图标|头像|组件|width|height|size|button|input|card|icon)/.test(s)) return 'size';
  return null;
}

const UNIT_FOR = Object.freeze({
  color: '', 'font-size': 'px', spacing: 'px', radius: 'px', size: 'px', 'page-width': 'px',
  contrast: ':1', ratio: '%', count: '个', contains: '', forbids: '',
});

function segmentBefore(src, index) {
  let start = index;
  while (start > 0 && !/[，,；;。\n]/.test(src[start - 1])) start -= 1;
  return start;
}

function extractTolerance(src) {
  const m = /(?:±|\+\/-|容差\s*(?:为|是|：|:)?|误差\s*(?:不超过|不大于|≤|<=)?|允许偏差\s*(?:不超过|不大于|±)?)\s*(\d+(?:\.\d+)?)/.exec(src);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * 抽取文本中全部可量化值（按出现顺序），返回数组。
 * 每项：{kind, value, unit, tolerance?}
 */
export function extractAllQuantifiable(text) {
  const src = String(text ?? '');
  if (!src.trim()) return [];
  const tolerance = extractTolerance(src);
  const visual = [];
  const nonVisual = [];

  for (const c of extractColors(src)) {
    visual.push({ kind: 'color', value: c.value, unit: '', index: c.index, end: c.end });
  }
  // 对比度：4.5:1 或 “对比度不低于 4.5”
  const contrastRe = /(\d+(?:\.\d+)?)\s*[:：]\s*1(?!\d)|对比度\s*(?:不低于|不小于|至少|≥|>=|大于等于|要求|应达到|达到|为|值|：|:)?\s*(\d+(?:\.\d+)?)/g;
  let m;
  while ((m = contrastRe.exec(src))) {
    const num = m[1] !== undefined ? m[1] : m[2];
    const value = Number(num);
    if (Number.isFinite(value)) {
      visual.push({ kind: 'contrast', value, unit: ':1', index: m.index, end: m.index + m[0].length });
    }
  }
  // px / 像素
  const pxRe = /(\d+(?:\.\d+)?)\s*(?:px|像素|PX|Px)/g;
  while ((m = pxRe.exec(src))) {
    const value = Number(m[1]);
    if (!Number.isFinite(value)) continue;
    const segStart = segmentBefore(src, m.index);
    const seg = src.slice(segStart, m.index + m[0].length);
    const kind = classifyContext(seg);
    if (!kind || kind === 'contrast') continue;
    visual.push({ kind, value, unit: 'px', index: m.index, end: m.index + m[0].length });
  }
  // JSON 键值行里不带单位的数字：fontSizes.body: 14 / spacing.base: 8 / contrast: 4.5
  const bareRe = /(?:^|\n)\s*[^\n:：]{1,80}[:：]\s*(\d+(?:\.\d+)?)\s*(?=\n|$)/g;
  // 键不能以数字结尾（避免把 "对比度不低于 4.5:1" 的比值后缀 :1 误当键值对的数字）
  const lineStartRe = /(?:^|\n)\s*([^\n:：]{1,80}?)(?<!\d)\s*[:：]\s*(\d+(?:\.\d+)?)\s*(?=\n|$)/g;
  while ((m = lineStartRe.exec(src))) {
    const value = Number(m[2]);
    if (!Number.isFinite(value)) continue;
    const kind = classifyContext(m[1]);
    if (!kind) continue;
    const idx = m.index + m[0].lastIndexOf(m[2]);
    // 避免与已有 px 值重复（该行无单位才补）
    const dup = visual.some((v) => Math.abs(v.index - idx) <= 2 && v.value === value);
    if (dup) continue;
    if (kind === 'contrast') {
      visual.push({ kind: 'contrast', value, unit: ':1', index: m.index, end: m.index + m[0].length });
    } else {
      visual.push({ kind, value, unit: 'px', index: m.index, end: m.index + m[0].length });
    }
  }
  void bareRe;

  // 百分比 / 数量（非自动，归入人工）
  const pctRe = /(\d+(?:\.\d+)?)\s*%/g;
  while ((m = pctRe.exec(src))) {
    const value = Number(m[1]);
    if (Number.isFinite(value)) nonVisual.push({ kind: 'ratio', value, unit: '%', index: m.index, end: m.index + m[0].length });
  }
  const countRe = /(\d+)\s*(个字|个|字|项|条|处)/g;
  while ((m = countRe.exec(src))) {
    const value = Number(m[1]);
    if (Number.isFinite(value)) nonVisual.push({ kind: 'count', value, unit: '个', index: m.index, end: m.index + m[0].length, rawUnit: m[2] });
  }

  let result = visual;
  if (result.length === 0) {
    // 包含 / 禁止
    const forbidRe = /(?:禁止出现|禁止使用|不得出现|不能出现|不得包含|禁止|不得使用)[：:\s]*[「“"'《]?([^，,。；;」”"'《》\n]{1,40})/g;
    while ((m = forbidRe.exec(src))) {
      const val = m[1].trim();
      if (val && !/^[（(以下如下：:]/.test(val)) {
        result.push({ kind: 'forbids', value: val, unit: '', index: m.index, end: m.index + m[0].length });
      }
    }
    const containsRe = /(?:必须包含|应当包含|应包含|需包含|至少包含|包含)[：:\s]*[「“"'《]?([^，,。；;」”"'《》\n]{1,40})/g;
    while ((m = containsRe.exec(src))) {
      const val = m[1].trim();
      if (val && !/^[（(以下如下：:]/.test(val)) {
        result.push({ kind: 'contains', value: val, unit: '', index: m.index, end: m.index + m[0].length });
      }
    }
    if (result.length === 0) result = nonVisual;
  }

  result.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const seen = new Set();
  const out = [];
  for (const item of result) {
    const key = `${item.kind}|${item.value}|${item.unit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const q = { kind: item.kind, value: item.value, unit: UNIT_FOR[item.kind] ?? item.unit ?? '' };
    if (tolerance !== undefined && ['font-size', 'spacing', 'radius', 'size', 'page-width'].includes(item.kind)) {
      q.tolerance = tolerance;
    }
    out.push(q);
  }
  return out;
}

/** 抽取首要可量化值；不可量化返回 null。 */
export function extractQuantifiable(text) {
  const all = extractAllQuantifiable(text);
  return all.length ? all[0] : null;
}

export default { normalizeColor, extractColors, extractAllQuantifiable, extractQuantifiable };

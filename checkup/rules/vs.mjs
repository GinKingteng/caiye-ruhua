/**
 * 视觉类规则 VS-01 / 02 / 03 / 04（§5.3.4）
 * 另导出颜色/对比度工具（VS-12/13、spec/compare.mjs 可复用，避免循环依赖）。
 */
import { getRuleMeta } from './meta.mjs';
import {
  isHidden, isDisabled, isInputScrollable, hasText, nodeMapOf, ancestorsOf, isImageNode,
} from './exempt.mjs';
import { isLargeText } from './thresholds.mjs';

const meta = id => getRuleMeta(id);

/* --------------------------- 颜色与对比度工具 --------------------------- */

const NAMED = Object.freeze({
  white: [255, 255, 255, 1], black: [0, 0, 0, 1], transparent: [0, 0, 0, 0],
  red: [255, 0, 0, 1], green: [0, 128, 0, 1], blue: [0, 0, 255, 1], gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1], silver: [192, 192, 192, 1], yellow: [255, 255, 0, 1],
  orange: [255, 165, 0, 1], purple: [128, 0, 128, 1],
});

/** 解析颜色 → {r,g,b,a}（0-255, a 0-1）；无法解析返回 null */
export function parseColor(value) {
  if (value && typeof value === 'object' && value.r !== undefined) {
    const r = Number(value.r), g = Number(value.g), b = Number(value.b), a = value.a === undefined ? 1 : Number(value.a);
    if ([r, g, b, a].every(Number.isFinite)) return { r, g, b, a: Math.max(0, Math.min(1, a)) };
    return null;
  }
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw) return null;
  if (Object.hasOwn(NAMED, raw)) {
    const [r, g, b, a] = NAMED[raw];
    return { r, g, b, a };
  }
  let m = /^#([0-9a-f]{3})$/.exec(raw);
  if (m) {
    const [r, g, b] = m[1].split('').map(c => parseInt(c + c, 16));
    return { r, g, b, a: 1 };
  }
  m = /^#([0-9a-f]{4})$/.exec(raw);
  if (m) {
    const [r, g, b, a] = m[1].split('').map(c => parseInt(c + c, 16));
    return { r, g, b, a: a / 255 };
  }
  m = /^#([0-9a-f]{6})$/.exec(raw);
  if (m) {
    return { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16), a: 1 };
  }
  m = /^#([0-9a-f]{8})$/.exec(raw);
  if (m) {
    return {
      r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16),
      a: parseInt(m[1].slice(6, 8), 16) / 255,
    };
  }
  m = /^rgba?\(\s*([0-9.]+)\s*[, ]\s*([0-9.]+)\s*[, ]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+))?\s*\)$/.exec(raw);
  if (m) {
    const r = Math.max(0, Math.min(255, Number(m[1])));
    const g = Math.max(0, Math.min(255, Number(m[2])));
    const b = Math.max(0, Math.min(255, Number(m[3])));
    let a = m[4] === undefined ? 1 : Number(m[4]);
    if (m[4] !== undefined && m[4].trim().endsWith('%')) a = Number(m[4]) / 100;
    if (![r, g, b, a].every(Number.isFinite)) return null;
    return { r, g, b, a: Math.max(0, Math.min(1, a)) };
  }
  return null;
}

export function toHex(color) {
  const c = parseColor(color);
  if (!c) return null;
  const h = v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0').toUpperCase();
  if (c.a >= 0.999) return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
  return `#${h(c.r)}${h(c.g)}${h(c.b)}${h(c.a * 255)}`;
}

/** 把 fg 以自身 alpha 合成到不透明 bg 上，返回不透明 {r,g,b,a:1} */
export function compositeColor(fg, bg) {
  const f = parseColor(fg);
  const b = parseColor(bg);
  if (!f || !b) return null;
  const alpha = f.a * b.a;
  const base = b.a > 0 ? { r: b.r, g: b.g, b: b.b } : { r: 255, g: 255, b: 255 };
  return {
    r: f.r * alpha + base.r * (1 - alpha),
    g: f.g * alpha + base.g * (1 - alpha),
    b: f.b * alpha + base.b * (1 - alpha),
    a: 1,
  };
}

export function relativeLuminance(color) {
  const c = parseColor(color);
  if (!c) return null;
  const lin = v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** WCAG 2.x 对比度（1~21）；非法颜色返回 null */
export function contrastRatio(fg, bg) {
  const f = parseColor(fg);
  const b = parseColor(bg);
  if (!f || !b) return null;
  const base = b.a < 1 ? compositeColor(b, { r: 255, g: 255, b: 255, a: 1 }) : b;
  const composited = compositeColor(f, base);
  const l1 = relativeLuminance(composited);
  const l2 = relativeLuminance(base);
  if (l1 === null || l2 === null) return null;
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

/* ------------------------------- VS-01 ------------------------------- */
function isTextLike(n) {
  return ['text', 'label', 'heading', 'button', 'link', 'tab', 'menuItem', 'cell', 'tableHeader', 'listItem', 'input', 'input-text', 'input-password', 'textarea', 'select', 'formSubmit'].includes(n.type);
}

function effectiveBg(node, map, page) {
  const stack = [];
  let cur = node;
  let guard = 0;
  while (cur && guard++ < 100) {
    stack.push(cur);
    const pid = cur.parentId;
    cur = pid != null ? map.get(String(pid)) : null;
  }
  let base = page?.meta?.background || page?.meta?.bg || '#FFFFFF';
  // 从最外层到内层合成背景
  for (let i = stack.length - 1; i >= 0; i--) {
    const n = stack[i];
    let c = n.style?.bg;
    if (c === undefined || c === null) {
      c = isTextLike(n) ? undefined : (n.style?.fill ?? undefined);
    } else if (n === node && (c === undefined || c === null) && !isTextLike(n)) {
      c = n.style?.fill;
    }
    if (!c) continue;
    const parsed = parseColor(c);
    if (!parsed || parsed.a === 0) continue;
    if (parsed.a >= 1) base = c;
    else base = compositeColor(parsed, parseColor(base) || '#FFFFFF');
  }
  return parseColor(base) ? toHex(base) : '#FFFFFF';
}

function checkVs01(ir, ctx) {
  const out = [];
  const t = ctx.thresholds;
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    for (const n of nodes) {
      if (!n || !hasText(n) || isHidden(n) || isDisabled(n)) continue;
      if (n.meta?.isIconGlyph === true) continue;
      if (n.type === 'image' || n.type === 'icon') continue;
      const fgRaw = n.style?.color ?? n.meta?.color ?? '#000000';
      if (!parseColor(fgRaw)) continue;
      const bgRaw = effectiveBg(n, map, page);
      const bg = parseColor(bgRaw);
      if (!bg) continue;
      const fgParsed = parseColor(fgRaw);
      const opacity = Number.isFinite(Number(n.style?.opacity)) ? Number(n.style.opacity) : 1;
      const alpha = fgParsed.a * opacity;
      const composedFg = compositeColor({ ...fgParsed, a: Math.max(0, Math.min(1, alpha)) }, bg);
      const l1 = relativeLuminance(composedFg), l2 = relativeLuminance(bg);
      if (l1 === null || l2 === null) continue;
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const large = isLargeText(n.style, t);
      const threshold = large ? t.contrastLarge : t.contrastNormal;
      if (ratio + 1e-6 >= threshold) continue;
      const fgHex = toHex(composedFg), bgHex = toHex(bg);
      const alphaNote = alpha < 0.5 ? `（opacity/透明度 ${alpha.toFixed(2)}，按 alpha 合成后计算）` : '';
      out.push({
        ruleId: 'VS-01', severity: 'high',
        title: `文本对比度不足：${String(n.text).slice(0, 24) || n.name || n.id}`,
        detail: `「${String(n.text).slice(0, 40) || n.name || n.id}」文字色 ${fgHex} 在背景 ${bgHex} 上对比度 ${ratio.toFixed(2)}:1，低于 ${large ? '大字号' : '普通文本'}下限 ${threshold}:1${alphaNote}。`,
        suggestion: `把文字颜色加深/背景调亮，使对比度 ≥ ${threshold}:1（当前 ${ratio.toFixed(1)}:1）`,
        pageId: page.id, nodeIds: [n.id],
        snippet: String(n.text).slice(0, 120),
        confidence: alpha < 0.5 ? 'medium' : 'high',
        dedupeKey: `VS-01|${page.id}|${n.id}`,
        meta: { ratio: Math.round(ratio * 100) / 100, threshold, fg: fgHex, bg: bgHex, fontSize: n.style?.fontSize ?? null, fontWeight: n.style?.fontWeight ?? null, opacity: alpha, largeText: large },
      });
    }
  }
  return out;
}

/* ------------------------------- VS-02 ------------------------------- */
const TITLE_LIKE = /(标题|徽标|标签|角标|badge|tag|title|heading)/i;

function checkVs02(ir, ctx) {
  const out = [];
  const t = ctx.thresholds;
  for (const { page, nodes } of ctx.pages) {
    for (const n of nodes) {
      if (!n || isHidden(n)) continue;
      const fs = Number(n.style?.fontSize);
      if (!Number.isFinite(fs) || fs <= 0) continue;
      const text = String(n.text ?? '');
      if (!text.trim()) continue;
      let reason = null;
      if (fs < t.minFontSize) reason = `字号 ${fs}px < 最小字号 ${t.minFontSize}px`;
      else if (fs < 14) {
        const weight = Number(n.style?.fontWeight) || 400;
        const isBody = !['heading', 'tab'].includes(n.type) && weight < 600 && text.trim().length >= 8 && !TITLE_LIKE.test(String(n.name || ''));
        if (isBody) reason = `正文字号 ${fs}px < 建议的 14px`;
      }
      if (!reason) continue;
      out.push({
        ruleId: 'VS-02', severity: 'medium',
        title: `字号过小：${fs}px · ${text.slice(0, 20)}`,
        detail: `节点「${n.name || n.id}」（type=${n.type}）${reason}。`,
        suggestion: '字号调到 ≥ 12px；正文建议 ≥ 14px',
        pageId: page.id, nodeIds: [n.id],
        snippet: text.slice(0, 120),
        confidence: 'high',
        dedupeKey: `VS-02|${page.id}|${n.id}`,
        meta: { fontSize: fs, minFontSize: t.minFontSize },
      });
    }
  }
  return out;
}

/* ------------------------------- VS-03 ------------------------------- */
function charWidthEm(ch) {
  const code = ch.codePointAt(0);
  if (code >= 0x2e80) return 1; // CJK / 全角
  if (ch === ' ' || (code >= 48 && code <= 57)) return 0.5; // 数字/空格
  return 0.55;
}

export function estimateTextLayout(text, style = {}) {
  const fontSize = Number.isFinite(Number(style.fontSize)) && Number(style.fontSize) > 0 ? Number(style.fontSize) : 14;
  const lineHeight = Number.isFinite(Number(style.lineHeight)) && Number(style.lineHeight) > 0
    ? Number(style.lineHeight) : fontSize * 1.2;
  let padding = 0;
  const p = style.padding;
  if (typeof p === 'number' && Number.isFinite(p)) padding = p;
  else if (typeof p === 'string') {
    const nums = p.split(/\s+/).map(x => parseFloat(x)).filter(Number.isFinite);
    if (nums.length) padding = nums[0] * 2;
  }
  const lines = String(text ?? '').split('\n');
  let maxWidth = 0;
  for (const line of lines) {
    let w = 0;
    for (const ch of line) w += charWidthEm(ch) * fontSize;
    if (w > maxWidth) maxWidth = w;
  }
  return { width: maxWidth + padding * 2, height: lines.length * lineHeight + padding * 2, fontSize, lineHeight, lines: lines.length };
}

function checkVs03(ir, ctx) {
  const out = [];
  const t = ctx.thresholds;
  const tol = t.overflowTolerancePx;
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    const scrollable = (n) => {
      if (isInputScrollable(n) || n.meta?.scrollable === true) return true;
      const ov = String(n.style?.overflow || n.style?.overflowY || n.style?.overflowX || '');
      return /auto|scroll/i.test(ov);
    };
    for (const n of nodes) {
      if (!n || !hasText(n) || isHidden(n)) continue;
      // 本人或任一祖先为可滚动容器（overflow:auto/scroll）：内容超出可视区不是缺陷
      if (scrollable(n) || ancestorsOf(n, map).some(scrollable)) continue;
      const m = n.meta || {};
      const w = Number(n.w), h = Number(n.h);
      let hit = false;
      let detail = '';
      let confidence = 'high';
      let meta = {};
      let snippet = String(n.text).slice(0, 120);
      if (m.overflowX === true || m.overflowY === true) {
        hit = true;
        detail = `实测文本溢出（overflowX=${m.overflowX === true}, overflowY=${m.overflowY === true}）。`;
        meta = { overflowX: m.overflowX === true, overflowY: m.overflowY === true, measured: true };
      } else if (Number.isFinite(Number(m.scrollWidth)) && Number.isFinite(Number(m.clientWidth))) {
        const sw = Number(m.scrollWidth), cw = Number(m.clientWidth);
        const sh = Number(m.scrollHeight), chh = Number(m.clientHeight);
        const ox = sw > cw + tol;
        const oy = Number.isFinite(sh) && Number.isFinite(chh) && sh > chh + tol;
        if (ox || oy) {
          hit = true;
          detail = `实测滚动尺寸超过可视尺寸：scrollWidth ${sw} vs clientWidth ${cw}${Number.isFinite(sh) ? `，scrollHeight ${sh} vs clientHeight ${chh}` : ''}。`;
          meta = { overflowX: ox, overflowY: oy, scrollWidth: sw, clientWidth: cw, scrollHeight: Number.isFinite(sh) ? sh : null, clientHeight: Number.isFinite(chh) ? chh : null, measured: true };
        }
      } else if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        // 文本估算（.rp 或未实测的 HTML）
        const est = estimateTextLayout(n.text, n.style || {});
        const ox = est.width > w + tol;
        const oy = est.height > h + tol;
        if (ox || oy) {
          hit = true;
          confidence = 'low';
          snippet = `（按文本估算，可能偏差）${snippet}`;
          detail = `按文本估算：需要约 ${Math.round(est.width)}×${Math.round(est.height)}px，节点仅 ${Math.round(w)}×${Math.round(h)}px${ox ? `，宽度超出约 ${Math.round(est.width - w)}px` : ''}${oy ? `，高度超出约 ${Math.round(est.height - h)}px` : ''}。`;
          meta = { overflowX: ox, overflowY: oy, estimatedWidth: Math.round(est.width), estimatedHeight: Math.round(est.height), boxWidth: w, boxHeight: h, measured: false };
        }
      }
      if (!hit) continue;
      out.push({
        ruleId: 'VS-03', severity: 'high',
        title: `文本溢出/截断：${String(n.text).slice(0, 24) || n.name || n.id}`,
        detail: `节点「${n.name || n.id}」（${n.id}）${detail}`,
        suggestion: '加宽元件/容器，或缩小字号、换行；或改为省略号 + tooltip',
        pageId: page.id, nodeIds: [n.id],
        snippet,
        confidence,
        dedupeKey: `VS-03|${page.id}|${n.id}`,
        meta,
      });
    }
  }
  return out;
}

/* ------------------------------- VS-04 ------------------------------- */
function alphaOf(value) {
  const c = parseColor(value);
  return c ? c.a : 0;
}

function rect(n) {
  const x = Number(n.x), y = Number(n.y), w = Number(n.w), h = Number(n.h);
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function intersect(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function checkVs04(ir, ctx) {
  const out = [];
  const fullRatio = 0.8;
  const EXCLUDE_OCCLUDER = new Set(['text', 'label', 'heading']);
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    const contents = [];
    for (const n of nodes) {
      if (!n || isHidden(n)) continue;
      if (n.type === 'background' || n.type === 'mask' || n.type === 'page') continue;
      if (!(hasText(n) || isImageNode(n))) continue;
      const r = rect(n);
      if (!r) continue;
      contents.push({ n, r, area: r.w * r.h });
    }
    for (const C of contents) {
      for (const O of nodes) {
        if (!O || O.id === C.n.id || isHidden(O)) continue;
        if (EXCLUDE_OCCLUDER.has(O.type)) continue;
        if (Number(O.order) <= Number(C.n.order)) continue;
        const or = rect(O);
        if (!or) continue;
        const oArea = or.w * or.h;
        if (oArea < C.area) continue; // 遮挡面积不小于内容
        const opaque = alphaOf(O.style?.fill ?? O.style?.bg) >= 0.9 ||
          (Number.isFinite(Number(O.style?.opacity)) && Number(O.style.opacity) >= 0.9 && alphaOf(O.style?.fill ?? O.style?.bg) >= 0.5);
        if (!opaque) continue;
        // O 与 C 的祖先/后代关系豁免
        const cAnc = new Set(ancestorsOf(C.n, map).map(a => String(a.id)));
        if (cAnc.has(String(O.id))) continue;
        if (ancestorsOf(O, map).some(a => String(a.id) === String(C.n.id))) continue;
        const inter = intersect(C.r, or);
        if (!inter) continue;
        const ratio = (inter.w * inter.h) / C.area;
        if (ratio < fullRatio) continue;
        out.push({
          ruleId: 'VS-04', severity: 'high',
          title: `内容被浮层遮挡：${C.n.name || C.n.text || C.n.id} 被 ${O.name || O.id} 遮住`,
          detail: `内容节点「${C.n.name || C.n.id}」（${C.n.id}，order ${C.n.order}）被上层不透明节点「${O.name || O.id}」（${O.id}，order ${O.order}）遮挡 ${(ratio * 100).toFixed(0)}%（阈值 ${(fullRatio * 100).toFixed(0)}%）。`,
          suggestion: '把浮层/遮罩移到内容后面，或调整层级与位置',
          pageId: page.id,
          nodeIds: [String(C.n.id), String(O.id)].sort(),
          snippet: String(C.n.text || C.n.name || '').slice(0, 120),
          confidence: 'medium',
          dedupeKey: `VS-04|${page.id}|${String(C.n.id)}|${String(O.id)}`,
          meta: { coverRatio: Math.round(ratio * 1000) / 1000, occluderId: O.id, contentId: C.n.id, contentOrder: C.n.order, occluderOrder: O.order },
        });
      }
    }
  }
  return out;
}

export const RULES = [
  { meta: meta('VS-01'), check: checkVs01 },
  { meta: meta('VS-02'), check: checkVs02 },
  { meta: meta('VS-03'), check: checkVs03 },
  { meta: meta('VS-04'), check: checkVs04 },
];

export default RULES;

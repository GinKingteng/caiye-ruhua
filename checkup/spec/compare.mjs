// 规范比对：把条款与 IR 逐条比对，输出三态（pass/fail/manual）与 items（仅 fail/manual）。
// 只做 P0 视觉/数值类（VS-12 色板、VS-13 字号/间距/圆角/尺寸/画布宽度/对比度），
// 其余条款一律进入人工核对，绝不静默丢弃。
import { makeSpecItem } from '../rules/issue.mjs';
import { contrastRatio, parseColor } from '../rules/vs.mjs';
import { AUTO_KINDS, resolveManualReason } from './clauses.mjs';

const NUMERIC_KINDS = new Set(['font-size', 'spacing', 'radius', 'size', 'page-width', 'contrast']);
const MANUAL_TO_CAMEL = Object.freeze({
  subjective: 'subjective',
  'missing-data': 'missingData',
  'parse-limited': 'parseLimited',
});
const MANUAL_REASON_SET = new Set(Object.keys(MANUAL_TO_CAMEL));
const DECOR_TYPES = new Set(['page', 'background', 'shape', 'line', 'divider', 'mask', 'group']);
const TEXT_TYPES = new Set(['text', 'label', 'heading', 'button', 'link', 'tab', 'menuItem', 'cell', 'tableHeader', 'listItem', 'input', 'input-text', 'input-password', 'textarea', 'select', 'formSubmit']);
const COMPONENT_TYPES = new Set([
  'button', 'iconButton', 'formSubmit', 'input', 'input-text', 'input-password', 'select', 'textarea',
  'checkbox', 'radio', 'card', 'dialog', 'image', 'icon', 'table', 'tabs', 'tab', 'list', 'listItem',
]);
const SIZE_KEYWORDS = [
  { key: '按钮', types: new Set(['button', 'iconButton', 'formSubmit']) },
  { key: '输入框', types: new Set(['input', 'input-text', 'input-password', 'select', 'textarea']) },
  { key: '搜索框', types: new Set(['input', 'input-text']) },
  { key: '文本框', types: new Set(['input', 'input-text', 'textarea']) },
  { key: '下拉框', types: new Set(['select']) },
  { key: '卡片', types: new Set(['card']) },
  { key: '弹窗', types: new Set(['dialog']) },
  { key: '对话框', types: new Set(['dialog']) },
  { key: '模态框', types: new Set(['dialog']) },
  { key: '图标', types: new Set(['icon', 'iconButton']) },
  { key: '图片', types: new Set(['image']) },
  { key: '头像', types: new Set(['image']) },
  { key: '表格', types: new Set(['table', 'cell', 'tableHeader']) },
  { key: '复选框', types: new Set(['checkbox']) },
  { key: '单选框', types: new Set(['radio']) },
];

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function round(n, digits = 2) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function trimText(s, max = 60) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function nodeLabel(node) {
  return trimText(node?.name || node?.text || node?.id || '未命名元件', 40);
}

function bboxOf(node) {
  if (!node || typeof node !== 'object') return null;
  const x = Number(node.x), y = Number(node.y), w = Number(node.w), h = Number(node.h);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  return { x, y, w, h };
}

function toHexFromRgb({ r, g, b }) {
  const h = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))).toString(16).padStart(2, '0').toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** 归一化任意颜色表达式 → '#RRGGBB'（透明/无法解析 → null） */
export function toHex(value) {
  if (value == null) return null;
  let s = String(value).trim();
  if (!s) return null;
  if (/^(transparent|none|inherit|currentcolor)$/i.test(s)) return null;
  // 从混合字符串中取第一个颜色（如 border: "1px solid #D0D7DE"）
  const hexM = /#([0-9a-fA-F]{3,8})\b/.exec(s);
  if (hexM) {
    let h = hexM[1];
    if (h.length === 3 || h.length === 4) {
      if (h.length === 4 && parseInt(h[3], 16) === 0) return null;
      h = h.slice(0, 3).split('').map((c) => c + c).join('');
    } else if (h.length === 6 || h.length === 8) {
      if (h.length === 8 && parseInt(h.slice(6), 16) === 0) return null;
      h = h.slice(0, 6);
    } else {
      return null;
    }
    return `#${h.toUpperCase()}`;
  }
  const rgbM = /rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/i.exec(s);
  if (rgbM) {
    if (rgbM[4] !== undefined) {
      let a = rgbM[4].endsWith('%') ? parseFloat(rgbM[4]) / 100 : parseFloat(rgbM[4]);
      if (!(a > 0)) return null;
    }
    return toHexFromRgb({ r: parseFloat(rgbM[1]), g: parseFloat(rgbM[2]), b: parseFloat(rgbM[3]) });
  }
  // 纯 rgb 三通道数字数组
  const parsed = parseColor(s);
  if (parsed && typeof parsed === 'object' && Number.isFinite(Number(parsed.r))) {
    return toHexFromRgb(parsed);
  }
  return null;
}

function extractHexList(value) {
  if (value == null) return [];
  const s = String(value).trim();
  if (!s) return [];
  const re = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/gi;
  const found = s.match(re);
  if (!found) {
    const one = toHex(s);
    return one ? [one] : [];
  }
  return found.map((f) => toHex(f)).filter(Boolean);
}

// CIE76 ΔE（sRGB → XYZ D65 → Lab）
function srgbToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}
function rgbToLab({ r, g, b }) {
  const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
  const X = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) * 100;
  const Y = (R * 0.2126729 + G * 0.7151522 + B * 0.0721750) * 100;
  const Z = (R * 0.0193339 + G * 0.1191920 + B * 0.9503041) * 100;
  const xn = 95.047, yn = 100.0, zn = 108.883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X / xn), fy = f(Y / yn), fz = f(Z / zn);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}
function hexToRgb(hex) {
  const h = String(hex).replace('#', '');
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}
export function deltaE76(hexA, hexB) {
  const a = rgbToLab(hexToRgb(hexA));
  const b = rgbToLab(hexToRgb(hexB));
  return Math.sqrt((a.L - b.L) ** 2 + (a.a - b.a) ** 2 + (a.b - b.b) ** 2);
}

function fmtQuant(q) {
  if (!q) return null;
  if (q.unit === '') return String(q.value);
  if (q.kind === 'contrast') return `${q.value}:1`;
  return `${q.value}${q.unit || ''}`;
}

/** 条款属性（用于冲突检测与分组）：同 kind 下按语义细分 */
export function attributeOf(clause) {
  const q = clause?.quantifiable;
  if (!q || typeof q !== 'object') return null;
  const stmt = String(clause.statement || clause.quote || '');
  switch (q.kind) {
    case 'size': {
      const w = /宽度|宽/.test(stmt);
      const h = /高度|高/.test(stmt);
      if (w && !h) return 'size.width';
      if (h && !w) return 'size.height';
      return 'size';
    }
    case 'font-size': {
      // 正文字号与标题字号是不同语义属性，不能互相判为冲突
      if (/正文|body|段落|正文文本/i.test(stmt)) return 'font-size.body';
      if (/标题|heading|\bh[1-6]\b|大标题|副标题/i.test(stmt)) return 'font-size.heading';
      return 'font-size';
    }
    case 'color': {
      if (/主色|primary|品牌色/i.test(stmt)) return 'color.primary';
      if (/成功|success/i.test(stmt)) return 'color.success';
      if (/错误|危险|error|danger/i.test(stmt)) return 'color.error';
      if (/警告|warning/i.test(stmt)) return 'color.warning';
      if (/链接|link/i.test(stmt)) return 'color.link';
      if (/背景|background/i.test(stmt)) return 'color.background';
      if (/边框|border/i.test(stmt)) return 'color.border';
      if (/文字|文本|正文色|text/i.test(stmt)) return 'color.text';
      return 'color';
    }
    case 'spacing': {
      if (/内边距|padding|容器/.test(stmt)) return 'spacing.padding';
      if (/间隙|区块间距|块间距|间距/.test(stmt)) return 'spacing.gap';
      if (/边距|margin|页边距/.test(stmt)) return 'spacing.page-margin';
      return 'spacing';
    }
    default:
      return q.kind;
  }
}

// ---------------------------------------------------------------------------
// IR 读取（对缺失字段健壮）
// ---------------------------------------------------------------------------

function readIr(ir) {
  const pages = [];
  const rawPages = Array.isArray(ir?.pages) ? ir.pages : [];
  rawPages.forEach((rawPage, pi) => {
    if (!rawPage || typeof rawPage !== 'object') return;
    const pageId = rawPage.id != null && String(rawPage.id) !== '' ? String(rawPage.id) : `page-${pi + 1}`;
    const page = {
      id: pageId,
      name: String(rawPage.name ?? '').trim(),
      width: Number(rawPage.width),
      height: Number(rawPage.height),
    };
    const rawNodes = Array.isArray(rawPage.nodes) ? rawPage.nodes : [];
    const nodes = [];
    const byId = new Map();
    rawNodes.forEach((raw, ni) => {
      if (!raw || typeof raw !== 'object') return;
      const node = {
        id: raw.id != null && String(raw.id) !== '' ? String(raw.id) : `node-${ni}`,
        name: raw.name == null ? '' : String(raw.name),
        type: typeof raw.type === 'string' ? raw.type : 'other',
        text: raw.text == null ? '' : String(raw.text),
        x: Number(raw.x), y: Number(raw.y), w: Number(raw.w), h: Number(raw.h),
        parentId: raw.parentId == null ? null : String(raw.parentId),
        visible: raw.visible === undefined ? true : !!raw.visible,
        style: raw.style && typeof raw.style === 'object' ? raw.style : {},
        meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
      };
      if (![node.x, node.y, node.w, node.h].every(Number.isFinite)) {
        node.x = Number.isFinite(node.x) ? node.x : 0;
        node.y = Number.isFinite(node.y) ? node.y : 0;
        node.w = Number.isFinite(node.w) ? node.w : 0;
        node.h = Number.isFinite(node.h) ? node.h : 0;
      }
      nodes.push({ page, node });
      if (!byId.has(node.id)) byId.set(node.id, node);
    });
    pages.push({ page, nodes, byId });
  });
  const visibleNodes = [];
  for (const p of pages) {
    for (const entry of p.nodes) {
      if (entry.node.visible) visibleNodes.push(entry);
    }
  }
  return { pages, visibleNodes };
}

// ---------------------------------------------------------------------------
// Item 构造
// ---------------------------------------------------------------------------

function specRefOf(clause, { file, expected, actual }) {
  const loc = clause?.location && typeof clause.location === 'object'
    ? { ...clause.location, section: clause.location.section || '全文' }
    : { section: '全文' };
  return {
    file: file ?? null,
    location: loc,
    quote: clause?.quote || clause?.statement || '',
    expected: expected === undefined ? null : expected,
    actual: actual === undefined ? null : actual,
    clauseId: clause?.id ?? null,
  };
}

function makeFailDraft(clause, ctx, draft) {
  const { file } = ctx;
  return makeSpecItem({
    ruleId: draft.ruleId,
    category: 'VS',
    severity: 'high',
    title: draft.title,
    detail: draft.detail,
    pageId: draft.pageId ?? null,
    page: draft.page ?? null,
    nodeIds: draft.nodeIds || [],
    scope: draft.scope || (draft.nodeIds?.length ? 'node' : 'page'),
    bbox: draft.bbox ?? null,
    snippet: draft.snippet ?? '',
    suggestion: draft.suggestion || '',
    status: 'fail',
    specRef: specRefOf(clause, { file, expected: draft.specExpected, actual: draft.specActual }),
    quote: clause?.quote || clause?.statement || '',
    location: clause?.location || { section: '全文' },
    clauseId: clause?.id ?? null,
    meta: { ...(draft.meta || {}), clauseId: clause?.id ?? null, kind: clause?.quantifiable?.kind ?? null },
  });
}

function makeManualDraft(clause, ctx, reason, note = '') {
  const { file } = ctx;
  const quant = clause?.quantifiable || null;
  const expected = quant ? fmtQuant(quant) : null;
  const statement = String(clause?.statement || clause?.quote || '').trim();
  const kind = quant?.kind || null;
  const ruleId = kind === 'color' ? 'VS-12' : 'VS-13';
  return makeSpecItem({
    ruleId,
    category: 'VS',
    severity: 'low',
    title: `人工核对：${trimText(statement, 40) || '规范条款'}`,
    detail: `${statement}（无法自动判定，原因：${reason}${note ? `；${note}` : ''}）`,
    pageId: null,
    page: null,
    scope: 'project',
    nodeIds: [],
    bbox: null,
    snippet: clause?.quote || statement,
    suggestion: '请对照规范原文与原型人工核对',
    status: 'manual',
    manualReason: reason,
    specRef: specRefOf(clause, { file, expected, actual: null }),
    quote: clause?.quote || clause?.statement || '',
    location: clause?.location || { section: '全文' },
    clauseId: clause?.id ?? null,
    meta: { clauseId: clause?.id ?? null, kind, manualReason: reason, ...(note ? { conflict: note } : {}) },
  });
}

// ---------------------------------------------------------------------------
// 各组求值
// ---------------------------------------------------------------------------

function nearestEntry(actual, entries) {
  let best = null;
  for (const e of entries) {
    const d = Math.abs(Number(actual) - Number(e.value));
    if (!best || d < best.d - 1e-9) best = { d, entry: e };
  }
  return best ? best.entry : entries[0];
}

function matchGroupValue(actual, entries) {
  for (const e of entries) {
    const tol = isFiniteNum(e.tolerance) ? Math.abs(e.tolerance) : 0;
    if (Math.abs(Number(actual) - Number(e.value)) <= tol + 1e-6) return true;
  }
  return false;
}

function groupEntries(clauses) {
  return clauses.map((c) => ({
    value: Number(c.quantifiable.value),
    tolerance: isFiniteNum(c.quantifiable.tolerance) ? Math.abs(c.quantifiable.tolerance) : 0,
    clause: c,
  }));
}

function colorPropsOf(style) {
  const out = [];
  for (const prop of ['fill', 'color', 'border', 'borderColor', 'stroke']) {
    const v = style?.[prop];
    if (v == null) continue;
    const list = extractHexList(v);
    if (list.length) out.push({ prop, colors: list, raw: String(v) });
  }
  return out;
}

/**
 * 同一规范条款在多节点上违规时合并为一条不符合明细（保留全部节点与细节），
 * 这样「不符合数 = 明细数」且三态之和 = 可判定条款数（A7 复算成立）。
 */
function mergeItemsByClause(items) {
  const map = new Map();
  const out = [];
  for (const it of items) {
    const key = it?.clauseId ?? it?.meta?.clauseId ?? `__n${out.length}`;
    if (!map.has(key)) {
      map.set(key, it);
      out.push(it);
      continue;
    }
    const base = map.get(key);
    const extra = it.detail || '';
    base.detail = base.detail ? `${base.detail}；${extra}` : extra;
    base.nodeIds = [...new Set([...(base.nodeIds || []), ...(it.nodeIds || [])])];
    base.snippet = [base.snippet, it.snippet].filter(Boolean).join(' / ').slice(0, 300);
    base.meta = { ...(base.meta || {}), occurrences: (Number(base.meta?.occurrences) || 1) + 1 };
  }
  return out;
}

function evalColorGroup(clauses, ctx) {
  const palette = [];
  for (const c of clauses) {
    const hex = toHex(c.quantifiable.value);
    if (hex) palette.push({ hex, clause: c });
  }
  if (!palette.length) {
    return { outcome: 'manual', reason: 'missing-data', clauses };
  }
  if (!ctx.visibleNodes.length) {
    return { outcome: 'manual', reason: 'missing-data', clauses };
  }
  const closeAllowed = clauses.some((c) => /相近|接近|容差/.test(String(c.statement || '')) || isFiniteNum(c.quantifiable.tolerance));
  const paletteHexes = palette.map((p) => p.hex);
  const items = [];
  let violations = 0;
  let checked = 0;
  for (const { page, node } of ctx.visibleNodes) {
    for (const { prop, colors } of colorPropsOf(node.style)) {
      for (const hex of colors) {
        checked += 1;
        let matched = null;
        let nearest = null;
        let nearestDelta = Infinity;
        for (const p of palette) {
          const delta = hex === p.hex ? 0 : deltaE76(hex, p.hex);
          if (delta < nearestDelta) {
            nearestDelta = delta;
            nearest = p;
          }
          if (hex === p.hex || (closeAllowed && delta <= 2)) {
            matched = p;
            break;
          }
        }
        if (matched) continue;
        violations += 1;
        // 失败组里每个条款都要进入「不符合」三态：为组内每条色板条款各生成一条明细
        //（同一节点的同一条款由 mergeItemsByClause 合并），保证 fail = 不符合明细数 = 失败条款数。
        const nearHex = nearest?.hex || paletteHexes[0];
        for (const p of palette) {
          const expected = p.hex;
          items.push(makeFailDraft(p.clause, ctx, {
            ruleId: 'VS-12',
            title: '颜色不在规范色板内',
            detail: `「${nodeLabel(node)}」的 ${prop} 颜色 ${hex} 不在规范色板（${paletteHexes.join('、')}）内，最接近 ${nearHex}${hex !== nearHex ? `（ΔE ${round(nearestDelta, 1)}）` : ''}`,
            pageId: page.id,
            page: { id: page.id, name: page.name },
            nodeIds: [node.id],
            scope: 'node',
            bbox: bboxOf(node),
            snippet: node.text || node.name || '',
            suggestion: `把该颜色改为规范色板中的 ${expected}`,
            specExpected: expected,
            specActual: hex,
            meta: { actual: hex, expected, prop, palette: paletteHexes, deltaE: round(nearestDelta, 1) },
          }));
        }
      }
    }
  }
  if (!checked) return { outcome: 'manual', reason: 'missing-data', clauses };
  if (!violations) return { outcome: 'pass', clauses };
  return { outcome: 'fail', clauses, items: mergeItemsByClause(items) };
}

function sizeTargets(clauses, ctx) {
  const matchedTypes = new Set();
  const keywords = [];
  for (const c of clauses) {
    const stmt = String(c.statement || '');
    for (const kw of SIZE_KEYWORDS) {
      if (stmt.includes(kw.key)) {
        keywords.push(kw.key);
        for (const t of kw.types) matchedTypes.add(t);
      }
    }
  }
  const nodes = ctx.visibleNodes.filter(({ node }) => {
    if (matchedTypes.size) {
      if (matchedTypes.has(node.type)) return true;
      const label = `${node.name} ${node.text}`;
      return keywords.some((kw) => label.includes(kw));
    }
    return COMPONENT_TYPES.has(node.type);
  });
  return nodes;
}

function topLevelBlocks(ctx) {
  return ctx.visibleNodes.filter(({ node }) => node.parentId == null && !DECOR_TYPES.has(node.type));
}

function collectTargets(clauses, attr, kind, ctx) {
  const targets = [];
  const push = (clause, page, node, prop, actual, extra = {}) => {
    targets.push({ clause, page, node, prop, actual, ...extra });
  };
  if (kind === 'font-size') {
    const headingNode = (node) => {
      const t = String(node.type || '').toLowerCase();
      if (t === 'heading' || t === 'title' || /^h[1-6]$/.test(String(node.tag || '').toLowerCase())) return true;
      if (/标题|heading/i.test(String(node.name || ''))) return true;
      if (String(node.tag || '').toLowerCase() === 'h1' || String(node.tag || '').toLowerCase() === 'h2' || String(node.tag || '').toLowerCase() === 'h3') return true;
      return false;
    };
    for (const c of clauses) {
      const role = attributeOf(c);
      for (const { page, node } of ctx.visibleNodes) {
        const fs = Number(node.style?.fontSize);
        if (!isFiniteNum(node.style?.fontSize) || !(fs > 0)) continue;
        const hasText = String(node.text || '').trim() !== '';
        if (!hasText && !TEXT_TYPES.has(node.type)) continue;
        // 标题字号只核对标题类节点，正文字号只核对非标题类节点，避免互相误判
        if (role === 'font-size.heading' && !headingNode(node)) continue;
        if (role === 'font-size.body' && headingNode(node)) continue;
        push(c, page, node, 'fontSize', fs);
      }
    }
    return targets;
  }
  if (kind === 'radius') {
    for (const c of clauses) {
      for (const { page, node } of ctx.visibleNodes) {
        if (!isFiniteNum(node.style?.radius)) continue;
        push(c, page, node, 'radius', Number(node.style.radius));
      }
    }
    return targets;
  }
  if (kind === 'page-width') {
    for (const c of clauses) {
      for (const p of ctx.pages) {
        if (!(p.page.width > 0)) continue;
        push(c, p.page, null, 'page.width', p.page.width);
      }
    }
    return targets;
  }
  if (kind === 'size') {
    const matchedNodes = sizeTargets(clauses, ctx);
    for (const c of clauses) {
      for (const { page, node } of matchedNodes) {
        if (attr === 'size.height') {
          if (node.h > 0) push(c, page, node, 'height', node.h);
        } else if (attr === 'size.width') {
          if (node.w > 0) push(c, page, node, 'width', node.w);
        } else {
          if (node.w > 0) push(c, page, node, 'width', node.w);
          if (node.h > 0) push(c, page, node, 'height', node.h);
        }
      }
    }
    return targets;
  }
  if (kind === 'spacing') {
    if (attr === 'spacing.padding') {
      for (const c of clauses) {
        for (const { page, node } of ctx.visibleNodes) {
          const raw = node.meta?.padding ?? node.style?.padding;
          if (raw == null) continue;
          if (typeof raw === 'number' && Number.isFinite(raw)) {
            push(c, page, node, 'padding', raw);
          } else if (typeof raw === 'string' && /^\s*-?[\d.]+\s*px\s*$/.test(raw)) {
            push(c, page, node, 'padding', parseFloat(raw));
          } else if (raw && typeof raw === 'object') {
            for (const side of ['top', 'right', 'bottom', 'left']) {
              const v = Number(raw[side]);
              if (Number.isFinite(v)) push(c, page, node, `padding.${side}`, v);
            }
          }
        }
      }
      return targets;
    }
    if (attr === 'spacing.page-margin') {
      const blocks = topLevelBlocks(ctx);
      if (!blocks.length) return targets;
      let minX = null, minY = null;
      for (const b of blocks) {
        if (minX === null || b.node.x < minX.node.x) minX = b;
        if (minY === null || b.node.y < minY.node.y) minY = b;
      }
      for (const c of clauses) {
        push(c, minX.page, minX.node, 'marginX', minX.node.x);
        push(c, minY.page, minY.node, 'marginY', minY.node.y);
      }
      return targets;
    }
    // spacing / spacing.gap：相邻顶层块的垂直间隙
    const blocks = topLevelBlocks(ctx).slice().sort((a, b) => (a.node.y - b.node.y) || (a.node.x - b.node.x));
    const gaps = [];
    for (let i = 1; i < blocks.length; i += 1) {
      const prev = blocks[i - 1].node;
      const curr = blocks[i].node;
      if (curr.y >= prev.y + prev.h - 1) {
        const gap = curr.y - (prev.y + prev.h);
        if (gap >= 0) gaps.push({ page: blocks[i].page, node: curr, gap });
      }
    }
    for (const c of clauses) {
      for (const g of gaps) push(c, g.page, g.node, 'gap', g.gap);
    }
    return targets;
  }
  return targets;
}

function evalNumericGroup(clauses, attr, kind, ctx) {
  if (kind === 'contrast') return evalContrastGroup(clauses, ctx);
  const entries = groupEntries(clauses);
  if (!entries.length || entries.some((e) => !Number.isFinite(e.value))) {
    return { outcome: 'manual', reason: 'missing-data', clauses };
  }
  const targets = collectTargets(clauses, attr, kind, ctx);
  if (!targets.length) return { outcome: 'manual', reason: 'missing-data', clauses };

  // 每 (page, node, prop) 只产生一条；同时对一个节点多个条款只取最接近的规范值
  const seen = new Set();
  const items = [];
  for (const t of targets) {
    const dedupe = `${t.page.id}|${t.node?.id ?? 'page'}|${t.prop}|${round(t.actual, 3)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    if (matchGroupValue(t.actual, entries)) continue;
    const nearest = nearestEntry(t.actual, entries);
    const node = t.node;
    const page = t.page;
    // 失败组里每条条款都要进入三态：为组内每条条款各生成一条明细（同条款多节点由 mergeItemsByClause 合并）
    for (const e of entries) {
      const clause = e.clause;
      const expected = e.value;
      const unit = clause.quantifiable.unit || 'px';
      let title, detail, suggestion, propLabel;
      if (kind === 'font-size') {
        title = '字号与规范不一致';
        propLabel = '字号';
        detail = `「${nodeLabel(node)}」字号 ${t.actual}${unit}，规范为 ${expected}${unit}`;
        suggestion = `按规范把字号改为 ${expected}${unit}`;
      } else if (kind === 'radius') {
        title = '圆角与规范不一致';
        propLabel = '圆角';
        detail = `「${nodeLabel(node)}」圆角 ${t.actual}${unit}，规范为 ${expected}${unit}`;
        suggestion = `按规范把圆角改为 ${expected}${unit}`;
      } else if (kind === 'size') {
        title = '组件尺寸与规范不一致';
        const isH = t.prop === 'height';
        propLabel = isH ? '高度' : '宽度';
        detail = `「${nodeLabel(node)}」${propLabel} ${t.actual}${unit}，规范为 ${expected}${unit}`;
        suggestion = `按规范把${propLabel}改为 ${expected}${unit}`;
      } else if (kind === 'page-width') {
        title = '画布宽度与规范不一致';
        propLabel = '画布宽度';
        detail = `页面「${page.name || page.id}」宽度 ${t.actual}${unit}，规范为 ${expected}${unit}`;
        suggestion = `按规范把画布宽度改为 ${expected}${unit}`;
      } else if (kind === 'spacing') {
        const labels = {
          'spacing.page-margin': '页面边距',
          'spacing.padding': '容器内边距',
          'spacing.gap': '区块间距',
          spacing: '区块间距',
        };
        propLabel = labels[attr] || '间距';
        const side = t.prop === 'marginX' ? '（左）' : t.prop === 'marginY' ? '（上）' : t.prop.startsWith('padding.') ? `（${t.prop.split('.')[1]}）` : '';
        title = `${propLabel}与规范不一致`;
        detail = (node ? `「${nodeLabel(node)}」` : '') + `${propLabel}${side} ${t.actual}${unit}，规范为 ${expected}${unit}`;
        suggestion = `按规范把${propLabel}${side}改为 ${expected}${unit}`;
      } else {
        title = '与规范数值不一致';
        propLabel = t.prop;
        detail = `「${nodeLabel(node)}」${propLabel} ${t.actual}${unit}，规范为 ${expected}${unit}`;
        suggestion = `按规范把${propLabel}改为 ${expected}${unit}`;
      }
      items.push(makeFailDraft(clause, ctx, {
        ruleId: 'VS-13',
        title,
        detail,
        pageId: page.id,
        page: { id: page.id, name: page.name },
        nodeIds: node ? [node.id] : [],
        scope: node ? 'node' : 'page',
        bbox: node ? bboxOf(node) : null,
        snippet: node ? (node.text || node.name || '') : (page.name || ''),
        suggestion,
        specExpected: `${expected}${unit}`,
        specActual: `${t.actual}${unit}`,
        meta: { actual: t.actual, expected, unit, attribute: propLabel, prop: t.prop, pageId: page.id, nearestExpected: nearest ? `${nearest.value}${unit}` : undefined },
      }));
    }
  }
  if (!items.length) return { outcome: 'pass', clauses };
  return { outcome: 'fail', clauses, items: mergeItemsByClause(items) };
}

function effectiveBgHex(node, pageCtx) {
  let cur = node;
  const guard = new Set();
  while (cur && !guard.has(cur.id)) {
    guard.add(cur.id);
    const st = cur.style || {};
    const cand = st.fill ?? st.bg ?? st.background ?? st.backgroundColor;
    const hex = toHex(cand);
    if (hex) return hex;
    if (!cur.parentId) break;
    cur = pageCtx.byId.get(cur.parentId) || null;
  }
  return '#FFFFFF';
}

function evalContrastGroup(clauses, ctx) {
  const entries = groupEntries(clauses);
  const valid = entries.filter((e) => Number.isFinite(e.value) && e.value > 0);
  // 对比度阈值：条款显式给出时以条款为准（§VS-13），否则回退到 thresholds.contrast.minRatio / contrastNormal
  const fallback = Number(ctx.thresholds?.contrast?.minRatio ?? ctx.thresholds?.contrastNormal ?? 4.5);
  let maxThreshold;
  let clauseForThreshold;
  if (valid.length) {
    maxThreshold = Math.max(...valid.map((e) => e.value));
    clauseForThreshold = valid.find((e) => e.value === maxThreshold)?.clause || clauses[0];
  } else if (Number.isFinite(fallback) && fallback > 0) {
    maxThreshold = fallback;
    clauseForThreshold = clauses[0];
  } else {
    return { outcome: 'manual', reason: 'missing-data', clauses };
  }
  // 失败时每个相关条款都要进入三态：有条款阈值用条款阈值，无阈值回退到 fallback 时组内条款共用 fallback
  const failingEntries = valid.length
    ? valid
    : clauses.map((c) => ({ clause: c, value: maxThreshold }));
  const pageById = new Map(ctx.pages.map((p) => [p.id, p]));
  const items = [];
  let checked = 0;
  for (const { page, node } of ctx.visibleNodes) {
    const st = node.style || {};
    const fgRaw = st.color ?? st.fill;
    if (!fgRaw) continue;
    const fg = parseColor(String(fgRaw));
    if (!fg) continue;
    const bgHex = effectiveBgHex(node, pageById.get(page.id) || { byId: new Map() });
    const bg = parseColor(bgHex);
    if (!bg) continue;
    let ratio;
    try {
      ratio = contrastRatio(fg, bg);
    } catch {
      continue;
    }
    if (!Number.isFinite(ratio)) continue;
    checked += 1;
    if (ratio + 1e-6 >= maxThreshold) continue;
    const actual = `${round(ratio, 2)}:1`;
    // 只给实际低于阈值的条款生成不符合项（阈值更高的条款才算失败）
    for (const e of failingEntries) {
      if (ratio + 1e-6 >= e.value) continue;
      const expected = `${e.value}:1`;
      items.push(makeFailDraft(e.clause, ctx, {
        ruleId: 'VS-13',
        title: '对比度低于规范阈值',
        detail: `「${nodeLabel(node)}」文字色 ${toHex(st.color ?? st.fill) || fgRaw} 与背景 ${bgHex} 对比度 ${actual}，低于规范阈值 ${expected}`,
        pageId: page.id,
        page: { id: page.id, name: page.name },
        nodeIds: [node.id],
        scope: 'node',
        bbox: bboxOf(node),
        snippet: node.text || node.name || '',
        suggestion: `调整文字色或背景色，使对比度达到 ${expected} 以上`,
        specExpected: expected,
        specActual: actual,
        meta: { actual: round(ratio, 2), expected: e.value, unit: ':1', ratio: round(ratio, 2), background: bgHex, prop: 'contrast' },
      }));
    }
  }
  if (!checked) return { outcome: 'manual', reason: 'missing-data', clauses };
  if (!items.length) return { outcome: 'pass', clauses };
  return { outcome: 'fail', clauses, items: mergeItemsByClause(items) };
}

// ---------------------------------------------------------------------------
// 冲突检测
// ---------------------------------------------------------------------------

const ATTR_LABEL = {
  'font-size.body': '正文字号',
  'font-size.heading': '标题字号',
  'color.primary': '主色',
  'color.success': '成功色',
  'color.error': '错误色',
  'color.warning': '警告色',
  'color.link': '链接色',
  'color.background': '背景色',
  'color.border': '边框色',
  'color.text': '文字色',
  'size.width': '宽度',
  'size.height': '高度',
  'spacing.padding': '容器内边距',
  'spacing.gap': '区块间距',
  'spacing.page-margin': '页面边距',
};
function attrLabel(attr) { return ATTR_LABEL[attr] || attr; }

function detectConflicts(autoClauses) {
  const byKey = new Map();
  for (const c of autoClauses) {
    const q = c.quantifiable;
    if (!q) continue;
    const attr = attributeOf(c);
    if (!attr) continue;
    if (q.kind === 'color') {
      const hex = toHex(q.value);
      if (!hex) continue;
      const key = `color|${attr}`;
      if (!byKey.has(key)) byKey.set(key, { kind: 'color', attr, map: new Map() });
      const bucket = byKey.get(key);
      const vk = String(hex);
      if (!bucket.map.has(vk)) bucket.map.set(vk, { value: hex, unit: '', clauseIds: [] });
      bucket.map.get(vk).clauseIds.push(c.id);
      continue;
    }
    if (!NUMERIC_KINDS.has(q.kind)) continue;
    const value = Number(q.value);
    if (!Number.isFinite(value)) continue;
    const key = `${q.kind}|${attr}`;
    if (!byKey.has(key)) byKey.set(key, { kind: q.kind, attr, map: new Map() });
    const bucket = byKey.get(key);
    const vk = String(round(value, 4));
    if (!bucket.map.has(vk)) bucket.map.set(vk, { value, unit: q.unit, clauseIds: [] });
    bucket.map.get(vk).clauseIds.push(c.id);
  }
  const conflicts = [];
  for (const [key, bucket] of byKey) {
    if (bucket.map.size < 2) continue;
    const entries = [...bucket.map.values()];
    const values = entries.map((e) => (bucket.kind === 'contrast' ? `${e.value}:1` : `${e.value}${e.unit || ''}`));
    const clauseIds = [...new Set(entries.flatMap((e) => e.clauseIds))];
    const label = attrLabel(bucket.attr);
    conflicts.push({
      clauseIds,
      kind: bucket.kind,
      attribute: bucket.attr,
      attributeLabel: label,
      values,
      clauses: clauseIds.map((id) => {
        const c = autoClauses.find((x) => String(x.id) === String(id));
        return { id: String(id), statement: String(c?.statement || ''), quote: String(c?.quote || ''), value: c?.quantifiable ? fmtQuant(c.quantifiable) : '' };
      }),
      note: `规范中同属性「${label}」存在不同取值：${values.join('、')}，请确认以哪条为准`,
      merged: clauseIds.length > 1,
    });
  }
  conflicts.sort((a, b) => String(a.attribute).localeCompare(String(b.attribute)));
  return conflicts;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 规范 vs 原型比对（同步纯函数、幂等）。
 * @param {object} ir 规范化 IR（对缺失字段健壮）
 * @param {object|null} spec 规范解析结果 {clauses, sourceFile?, format?}
 * @param {{thresholds?: object}} [opts]
 * @returns {{clauses:number, auto:number, pass:number, fail:number, manual:number, autoRate:number, manualByReason:{subjective:number,missingData:number,parseLimited:number}, items:Array, conflicts:Array}}
 */
const UNSUPPORTED_CATEGORY_LABELS = { interaction: '交互', content: '内容', layout: '结构/布局', data: '数据' };
function categoryNote(clause, result) {
  const cat = String(clause?.category || '');
  const label = UNSUPPORTED_CATEGORY_LABELS[cat];
  if (!label) return '';
  if (!Array.isArray(result.unsupportedCategories)) result.unsupportedCategories = [];
  if (!result.unsupportedCategories.includes(cat)) result.unsupportedCategories.push(cat);
  return `该类条款（${label}类）暂不支持自动比对，需人工核对`;
}

export function compareSpec(ir, spec, opts = {}) {
  const thresholds = { ...(opts.thresholds || {}) };
  const rawClauses = Array.isArray(spec?.clauses) ? spec.clauses.filter((c) => c && typeof c === 'object') : [];
  const ctx = {
    ...readIr(ir),
    file: spec?.sourceFile ?? spec?.fileName ?? spec?.file ?? null,
    thresholds,
    spec,
  };
  const result = {
    total: rawClauses.length,
    conflictCount: 0,
    clauses: rawClauses.length,
    auto: 0,
    pass: 0,
    fail: 0,
    manual: 0,
    manualByReason: { subjective: 0, missingData: 0, parseLimited: 0 },
    autoRate: 0,
    items: [],
    conflicts: [],
    counts: {
      total: rawClauses.length, judgeable: rawClauses.length,
      pass: 0, fail: 0, manual: 0, conflict: 0, auto: 0, autoRate: 0,
    },
  };
  if (!rawClauses.length) return result;

  const autoAll = [];
  const manualClauses = [];
  for (const c of rawClauses) {
    const q = c.quantifiable;
    if (c.decision === 'auto' && q && AUTO_KINDS.includes(q.kind)) {
      autoAll.push(c);
    } else {
      manualClauses.push(c);
    }
  }

  // 冲突条款：同属性不同取值 → 不参与自动判定，单列冲突并转人工复核
  const conflicts = detectConflicts(autoAll);
  const conflictById = new Map();
  for (const cf of conflicts) {
    for (const cid of cf.clauseIds || []) conflictById.set(String(cid), cf.note);
  }
  const autoClauses = autoAll.filter((c) => !conflictById.has(String(c.id)));
  const conflictClauses = autoAll.filter((c) => conflictById.has(String(c.id)));

  // 人工核对条款
  for (const c of manualClauses) {
    let reason = MANUAL_REASON_SET.has(c.manualReason) ? c.manualReason : null;
    if (!reason) {
      reason = resolveManualReason(String(c.statement || ''), c.quantifiable || null, {
        format: spec?.format,
        mediaCount: Number(spec?.mediaCount) || 0,
      });
    }
    if (!MANUAL_REASON_SET.has(reason)) reason = 'missing-data';
    const notes = [];
    const catLabel = categoryNote(c, result);
    if (catLabel) notes.push(catLabel);
    result.manual += 1;
    result.manualByReason[MANUAL_TO_CAMEL[reason]] += 1;
    result.items.push(makeManualDraft(c, ctx, reason, notes.join('；')));
  }
  // 冲突条款单列（不计入三态）：仍保留人工复核项，写明冲突原因与双方取值
  for (const c of conflictClauses) {
    const notes = [conflictById.get(String(c.id))];
    const catLabel = categoryNote(c, result);
    if (catLabel) notes.push(catLabel);
    const draft = makeManualDraft(c, ctx, 'conflict', notes.filter(Boolean).join('；'));
    draft.manualReason = 'conflict';
    draft.conflict = true;
    draft.meta = { ...(draft.meta || {}), manualReason: 'conflict', conflict: conflictById.get(String(c.id)) };
    result.items.push(draft);
  }

  // 自动条款按 (kind, attribute) 分组
  const groups = new Map();
  for (const c of autoClauses) {
    const q = c.quantifiable;
    const attr = attributeOf(c);
    const key = `${q.kind}|${attr || ''}`;
    if (!groups.has(key)) groups.set(key, { kind: q.kind, attr, clauses: [] });
    groups.get(key).clauses.push(c);
  }

  for (const { kind, attr, clauses } of groups.values()) {
    let evalResult;
    if (kind === 'color') evalResult = evalColorGroup(clauses, ctx);
    else evalResult = evalNumericGroup(clauses, attr, kind, ctx);

    if (evalResult.outcome === 'manual') {
      const reason = MANUAL_REASON_SET.has(evalResult.reason) ? evalResult.reason : 'missing-data';
      for (const c of evalResult.clauses) {
        result.manual += 1;
        result.manualByReason[MANUAL_TO_CAMEL[reason]] += 1;
        result.items.push(makeManualDraft(c, ctx, reason));
      }
    } else if (evalResult.outcome === 'fail') {
      // 不通过数 = 不符合明细条数（与报告/结果页明细一致）
      const failCount = (evalResult.items || []).length;
      result.fail += failCount;
      // 组内未出现在失败明细里的条款视为符合（目前仅对比度阈值不同才可能出现部分符合）
      if (clauses.length > failCount) result.pass += clauses.length - failCount;
      for (const it of evalResult.items || []) result.items.push(it);
    } else {
      for (const c of evalResult.clauses) result.pass += 1;
    }
  }

  result.auto = result.pass + result.fail;
  // 可判定条款数 = 符合 + 不符合 + 人工核对（冲突条款单列，不计入三态）
  result.clauses = result.pass + result.fail + result.manual;
  result.total = rawClauses.length;
  result.conflictCount = conflictClauses.length;
  result.autoRate = result.clauses > 0 ? Number(Math.min(1, result.auto / result.clauses).toFixed(4)) : 0;
  result.conflicts = conflicts;
  result.counts = {
    total: result.total,
    judgeable: result.clauses,
    pass: result.pass,
    fail: result.fail,
    manual: result.manual,
    conflict: result.conflictCount,
    auto: result.auto,
    autoRate: result.autoRate,
  };
  if (Array.isArray(result.unsupportedCategories) && result.unsupportedCategories.length) {
    result.unsupportedNote = `结构/交互/内容/数据类条款暂不支持自动比对，已全部进入人工核对清单（涉及类别：${result.unsupportedCategories.join('、')}）`;
  }
  return result;
}

export default compareSpec;

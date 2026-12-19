/**
 * 元件类规则 WD-01 / 02 / 03 / 05 / 06 / 07 / 10（§5.3.2）
 */
import { getRuleMeta } from './meta.mjs';
import {
  isHidden, isDisabled, isDecor, isContainer, isCell, nodeMapOf, ancestorsOf,
  hasText, isImageNode,
} from './exempt.mjs';

const meta = id => getRuleMeta(id);

function nfkc(s) {
  return String(s ?? '').normalize('NFKC').trim();
}

function areaOf(n) {
  const w = Number(n?.w), h = Number(n?.h);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w * h : 0;
}

function overlapRect(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

const CANVAS_EXEMPT = new Set(['background', 'page', 'shape', 'line', 'mask']);

/* ------------------------------- WD-01 ------------------------------- */
function checkWd01(ir, ctx) {
  const out = [];
  const tol = ctx.thresholds.overflowTolerancePx;
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    const W = Number(page.width), H = Number(page.height);
    const hasCanvas = Number.isFinite(W) && W > 0 && Number.isFinite(H) && H > 0;
    for (const n of nodes) {
      if (!n || CANVAS_EXEMPT.has(n.type) || n.meta?.allowOverflow === true || n.visible === false) continue;
      const x = Number(n.x), y = Number(n.y), w = Number(n.w), h = Number(n.h);
      if (![x, y, w, h].every(Number.isFinite)) continue;
      const reasons = [];
      let maxExceed = 0;
      let clipParent = null;
      if (hasCanvas) {
        const left = -x, top = -y, right = x + w - W, bottom = y + h - H;
        const worst = Math.max(left, top, right, bottom);
        if (left > tol || top > tol || right > tol || bottom > tol) {
          maxExceed = Math.max(maxExceed, worst);
          const parts = [];
          if (left > tol) parts.push(`左越界 ${Math.round(left)}px`);
          if (top > tol) parts.push(`上越界 ${Math.round(top)}px`);
          if (right > tol) parts.push(`右越界 ${Math.round(right)}px`);
          if (bottom > tol) parts.push(`下越界 ${Math.round(bottom)}px`);
          reasons.push(`超出页面画布（${W}×${H}）${parts.join('、')}`);
        }
      }
      const parent = n.parentId != null ? map.get(String(n.parentId)) : null;
      if (parent && parent.meta?.clipOverflow === true) {
        const px = Number(parent.x), py = Number(parent.y), pw = Number(parent.w), ph = Number(parent.h);
        if ([px, py, pw, ph].every(Number.isFinite)) {
          const left = px - x, top = py - y, right = x + w - (px + pw), bottom = y + h - (py + ph);
          const worst = Math.max(left, top, right, bottom);
          if (left > tol || top > tol || right > tol || bottom > tol) {
            maxExceed = Math.max(maxExceed, worst);
            const parts = [];
            if (left > tol) parts.push(`左越界 ${Math.round(left)}px`);
            if (top > tol) parts.push(`上越界 ${Math.round(top)}px`);
            if (right > tol) parts.push(`右越界 ${Math.round(right)}px`);
            if (bottom > tol) parts.push(`下越界 ${Math.round(bottom)}px`);
            reasons.push(`超出被裁剪父容器「${parent.name || parent.id}」${parts.join('、')}`);
            clipParent = parent.id;
          }
        }
      }
      if (!reasons.length) continue;
      out.push({
        ruleId: 'WD-01', severity: 'high',
        title: `元件超出画布：${n.name || n.text || n.id}`,
        detail: `节点「${n.name || n.id}」（${n.id}）位置 (${Math.round(x)},${Math.round(y)}) 尺寸 ${Math.round(w)}×${Math.round(h)}：${reasons.join('；')}。`,
        suggestion: '把元件挪回画布/容器内，或关闭父容器的裁剪，或放大容器',
        pageId: page.id, nodeIds: [n.id],
        snippet: String(n.text || n.name || '').slice(0, 120),
        confidence: 0.92,
        dedupeKey: `WD-01|${page.id}|${n.id}`,
        meta: { maxExceedPx: Math.round(maxExceed * 100) / 100, clipParentId: clipParent, pageWidth: W || null, pageHeight: H || null },
      });
    }
  }
  return out;
}

/* ------------------------------- WD-02 ------------------------------- */
function colorAlpha(value) {
  if (value === undefined || value === null || value === '') return 1; // 未注明视为不透明
  const v = String(value).trim().toLowerCase();
  if (v === 'transparent' || v === 'none') return 0;
  if (v === 'rgba(0,0,0,0)') return 0;
  let m = /^#([0-9a-f]{4})$/.exec(v);
  if (m) return parseInt(m[1][3] + m[1][3], 16) / 255;
  m = /^#([0-9a-f]{8})$/.exec(v);
  if (m) return parseInt(m[1].slice(6, 8), 16) / 255;
  m = /^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)$/.exec(v);
  if (m) { const a = Number(m[1]); return Number.isFinite(a) ? a : 1; }
  return 1;
}

function isOpaqueUpper(n) {
  if (n.type === 'text' || n.type === 'label' || n.type === 'heading') return true; // 文字压文字
  const op = n.style?.opacity === undefined ? 1 : Number(n.style.opacity);
  if (Number.isFinite(op) && op < 0.9) return false;
  return colorAlpha(n.style?.fill ?? n.style?.bg) >= 0.9;
}

function sameFormOrTable(a, b, map) {
  if (isCell(a) || isCell(b)) return true;
  const ancA = new Set(ancestorsOf(a, map).map(x => x.id));
  for (const anc of ancestorsOf(b, map)) {
    if (ancA.has(anc.id) && (anc.type === 'form' || anc.type === 'table')) return true;
  }
  return false;
}

function isAncestorOrSelf(ancestorId, node, map) {
  if (String(ancestorId) === String(node.id)) return true;
  return ancestorsOf(node, map).some(a => String(a.id) === String(ancestorId));
}

function overlapSpace(n, map) {
  if (n.meta && typeof n.meta.container === 'string' && n.meta.container) return `container:${n.meta.container}`;
  let cur = n, space = 'page', depth = 0;
  const seen = new Set();
  while (cur && depth++ < 64) {
    const cid = String(cur.id ?? '');
    if (seen.has(cid)) break;
    seen.add(cid);
    if (cur.type === 'dynamicPanel' || cur.type === 'repeater' || cur.type === 'tabs' || cur.type === 'panel') space = `node:${cid}`;
    if (cur.parentId == null) break;
    cur = map.get(String(cur.parentId));
  }
  return space;
}

function checkWd02(ir, ctx) {
  const out = [];
  const ratioThreshold = ctx.thresholds.overlapRatio;
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    const cands = nodes.filter(n =>
      n && n.visible !== false && !isHidden(n) &&
      !CANVAS_EXEMPT.has(n.type) && !isContainer(n) &&
      hasText(n) && areaOf(n) > 0 &&
      Number.isFinite(Number(n.x)) && Number.isFinite(Number(n.y)));
    // 依据 order 升序
    cands.sort((a, b) => (a.order - b.order) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    const pairs = [];
    for (let i = 0; i < cands.length; i++) {
      const a = cands[i];
      for (let j = i + 1; j < cands.length; j++) {
        const b = cands[j];
        if (a.order === b.order) continue;
        if (isAncestorOrSelf(a.id, b, map) || isAncestorOrSelf(b.id, a, map)) continue;
        if (sameFormOrTable(a, b, map)) continue;
        // 不同容器/动态面板状态内的相对坐标不可比，跳过避免误报
        if (overlapSpace(a, map) !== overlapSpace(b, map)) continue;
        if (a.state && b.state && a.state !== b.state) continue;
        const inter = overlapRect(a, b);
        if (!inter) continue;
        const interArea = inter.w * inter.h;
        const minArea = Math.min(areaOf(a), areaOf(b));
        if (!(minArea > 0)) continue;
        const ratio = interArea / minArea;
        if (!(ratio > ratioThreshold)) continue;
        const upper = a.order > b.order ? a : b;
        const lower = upper === a ? b : a;
        if (!isOpaqueUpper(upper)) continue;
        pairs.push({ a, b, upper, lower, ratio, interArea });
      }
    }
    for (const p of pairs) {
      const idA = String(p.a.id), idB = String(p.b.id);
      out.push({
        ruleId: 'WD-02', severity: 'high',
        title: `疑似意外重叠：「${p.upper.name || p.upper.text || p.upper.id}」压住「${p.lower.name || p.lower.text || p.lower.id}」`,
        detail: `节点「${p.upper.name || p.upper.id}」（order ${p.upper.order}）与「${p.lower.name || p.lower.id}」（order ${p.lower.order}）重叠面积 ${Math.round(p.interArea)}px²，占较小节点面积 ${(p.ratio * 100).toFixed(0)}%（阈值 ${(ratioThreshold * 100).toFixed(0)}%），上层节点不透明或为文字，可能遮挡文字。`,
        suggestion: '调整两个元件的间距，避免文字互相遮挡',
        pageId: page.id,
        nodeIds: [idA, idB].sort(),
        snippet: `${String(p.upper.text || p.upper.name || '').trim()} ↔ ${String(p.lower.text || p.lower.name || '').trim()}`.slice(0, 120),
        confidence: 0.8,
        dedupeKey: `WD-02|${page.id}|${[idA, idB].sort().join('|')}`,
        meta: { overlapRatio: Math.round(p.ratio * 1000) / 1000, overlapArea: Math.round(p.interArea), upperId: p.upper.id, lowerId: p.lower.id },
      });
    }
  }
  return out;
}

/* ------------------------------- WD-03 ------------------------------- */
const CLICKABLE_TYPES = new Set(['button', 'link', 'tab', 'iconButton', 'menuItem', 'formSubmit']);

function isDefaultAccessibleName(name) {
  const n = nfkc(name);
  if (!n) return true;
  return /^(button|btn|link|icon|button\s*shape|按钮|链接|图标|按钮形状)\s*_?\s*\d*$/i.test(n);
}

function hasIconDescendant(node, map) {
  for (const n of map.values()) {
    if (n === node) continue;
    if (n.type !== 'image' && n.type !== 'icon') continue;
    if (ancestorsOf(n, map).some(a => String(a.id) === String(node.id))) return true;
  }
  return false;
}

function checkWd03(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    for (const n of nodes) {
      if (!n || isHidden(n) || isDisabled(n)) continue;
      const clickable = n.interactive === true || CLICKABLE_TYPES.has(n.type);
      if (!clickable) continue;
      if (String(n.text ?? '').trim() !== '') continue;
      if (hasIconDescendant(n, map)) continue;
      if (n.meta?.ariaLabel || n.meta?.tooltip || n.meta?.isIcon === true || n.meta?.icon && n.meta?.icon !== false) continue;
      if (n.meta?.accessibleName && !isDefaultAccessibleName(n.meta.accessibleName)) continue;
      if (isImageNode(n) && n.meta?.icon) continue;
      out.push({
        ruleId: 'WD-03', severity: 'high',
        title: `可点击元件无文案：${n.name || n.id}`,
        detail: `节点「${n.name || n.id}」（${n.id}，type=${n.type}）可点击/可交互，但文本为空，且没有图标、ariaLabel、tooltip 等替代语义。`,
        suggestion: '给按钮/链接加上文案，或提供图标并配 tooltip',
        pageId: page.id, nodeIds: [n.id],
        snippet: n.name || n.id,
        confidence: 0.9,
        dedupeKey: `WD-03|${page.id}|${n.id}`,
      });
    }
  }
  return out;
}

/* ------------------------------- WD-05 ------------------------------- */
function checkWd05(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    for (const n of nodes) {
      if (!n || n.type !== 'image') continue;
      const m = n.meta || {};
      const src = m.imageSrc ?? m.src ?? null;
      const missing = !src || m.imageExists === false || m.naturalWidth === 0;
      if (!missing) continue;
      const reason = !src ? '缺少图片地址' : m.imageExists === false ? `图片文件不存在（${src}）` : m.naturalWidth === 0 ? `图片加载失败（naturalWidth=0）` : '图片不可用';
      out.push({
        ruleId: 'WD-05', severity: 'high',
        title: `图片缺失或加载失败：${n.name || n.id}`,
        detail: `图片节点「${n.name || n.id}」（${n.id}）${reason}。`,
        suggestion: '补上图片文件，或换成本地 resources 里存在的图片',
        pageId: page.id, nodeIds: [n.id],
        snippet: String(src ?? n.name ?? '').slice(0, 120),
        confidence: 0.92,
        dedupeKey: `WD-05|${page.id}|${n.id}`,
        meta: { imageSrc: src },
      });
    }
  }
  return out;
}

/* ------------------------------- WD-06 ------------------------------- */
const WD06_PATTERNS = [
  /^(Button|Rectangle|Image|Group|Ellipse|Text|Panel|Repeater|Box|文本|矩形|按钮|图片|组|面板|矩形框)\s*_?\s*\d+$/i,
  /^u\d+$/i,
  /^image_\d+$/i,
  /^text_\d+$/i,
  /^[a-z]+[_ -]?\d+$/i,
];
const WD06_SKIP = new Set(['background', 'page', 'shape', 'line']);
// 这些元件类型默认没有名字（文本/标签/标题等由内容派生），未命名不算问题，避免干净页误报
const WD06_AUTO_NAMELESS = new Set(['text', 'label', 'heading', 'link', 'listItem', 'cell', 'tableHeader', 'image', 'icon']);

function checkWd06(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    for (const n of nodes) {
      if (!n || WD06_SKIP.has(n.type)) continue;
      const raw = nfkc(n.name);
      let reason = null;
      if (!raw) {
        if (WD06_AUTO_NAMELESS.has(n.type)) continue;
        reason = '未命名';
      }
      else {
        for (const re of WD06_PATTERNS) {
          if (re.test(raw)) { reason = `名称「${raw}」为默认名/序号名`; break; }
        }
      }
      if (!reason) continue;
      out.push({
        ruleId: 'WD-06', severity: 'low',
        title: raw ? `元件名无意义：${raw}` : `元件未命名：${n.id}`,
        detail: `节点「${raw || '(空)'}」（${n.id}，type=${n.type}）${reason}，后续定位/维护困难。`,
        suggestion: '用业务语义命名（如「按钮-新建订单」），方便后续维护',
        pageId: page.id, nodeIds: [n.id],
        snippet: raw || n.name || '',
        confidence: raw ? 0.85 : 0.9,
        dedupeKey: `WD-06|${page.id}|${n.id}`,
      });
    }
  }
  return out;
}

/* ------------------------------- WD-07 ------------------------------- */
const FORM_TYPES = new Set(['input', 'input-text', 'input-password', 'select', 'textarea', 'checkbox', 'radio']);
const LABEL_TYPES = new Set(['label', 'text', 'heading']);

function hasNearbyLabel(ctrl, nodes, map, thresholds) {
  const cx = Number(ctrl.x), cy = Number(ctrl.y), cw = Number(ctrl.w), ch = Number(ctrl.h);
  if (![cx, cy, cw, ch].every(Number.isFinite)) return false;
  const tol = ctxOverflowTol(thresholds);
  const fieldName = nfkc(ctrl.meta?.fieldName);
  const aboveMax = thresholds.labelAbovePx;
  const leftMax = thresholds.labelLeftPx;
  for (const l of nodes) {
    if (!l || l === ctrl || !LABEL_TYPES.has(l.type) || !hasText(l) || isHidden(l)) continue;
    if (isAncestorOrSelfId(l.id, ctrl, map)) continue;
    const lx = Number(l.x), ly = Number(l.y), lw = Number(l.w), lh = Number(l.h);
    if (![lx, ly, lw, lh].every(Number.isFinite)) continue;
    const text = nfkc(l.text);
    const colon = /[：:]$/.test(text);
    const fieldMatch = fieldName && (nfkc(text).replace(/[：:]$/, '') === fieldName || nfkc(text).replace(/[：:]$/, '').toLowerCase() === fieldName.toLowerCase());
    if (!colon && !fieldMatch) continue;
    // 上方：底边在控件顶边 ±tol，距离 ≤ 24px，水平有交叠
    const aboveGap = cy - (ly + lh);
    const horizontalOverlap = lx < cx + cw && lx + lw > cx;
    if (aboveGap >= -tol && aboveGap <= aboveMax && horizontalOverlap) return true;
    // 左方：右边在控件左边 ±tol，距离 ≤ 120px，垂直有交叠
    const leftGap = cx - (lx + lw);
    const verticalOverlap = ly < cy + ch && ly + lh > cy;
    if (leftGap >= -tol && leftGap <= leftMax && verticalOverlap) return true;
  }
  return false;
}

function ctxOverflowTol(thresholds) {
  return Number.isFinite(thresholds.overflowTolerancePx) ? thresholds.overflowTolerancePx : 1;
}

function isAncestorOrSelfId(ancestorId, node, map) {
  if (String(ancestorId) === String(node.id)) return true;
  return ancestorsOf(node, map).some(a => String(a.id) === String(ancestorId));
}

function checkWd07(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    for (const n of nodes) {
      if (!n || !FORM_TYPES.has(n.type) || isHidden(n)) continue;
      const m = n.meta || {};
      if (m.label || m.placeholder || m.ariaLabel) continue;
      if (hasNearbyLabel(n, nodes, map, ctx.thresholds)) continue;
      out.push({
        ruleId: 'WD-07', severity: 'high',
        title: `表单控件缺标签：${n.name || n.id}`,
        detail: `控件「${n.name || n.id}」（${n.id}，type=${n.type}）没有 label/placeholder/ariaLabel，且在控件上方 ${ctx.thresholds.labelAbovePx}px 或左方 ${ctx.thresholds.labelLeftPx}px 内未找到可关联的标签文本。`,
        suggestion: '给输入框加一个可见标签（或 placeholder + aria-label）',
        pageId: page.id, nodeIds: [n.id],
        snippet: n.name || n.id,
        confidence: 0.82,
        dedupeKey: `WD-07|${page.id}|${n.id}`,
      });
    }
  }
  return out;
}

/* ------------------------------- WD-10 ------------------------------- */
const WD10_SKIP_TYPES = new Set(['group', 'panel', 'background', 'page', 'shape', 'line']);

function checkWd10(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    // 名称 + 类型相同
    const groups = new Map();
    const idCounts = new Map();
    for (const n of nodes) {
      if (!n) continue;
      const idKey = String(n.id);
      idCounts.set(idKey, (idCounts.get(idKey) || 0) + 1);
      if (WD10_SKIP_TYPES.has(n.type)) continue;
      const name = nfkc(n.name).toLowerCase();
      if (!name) continue;
      const key = `${name}|${n.type}`;
      if (!groups.has(key)) groups.set(key, { name: nfkc(n.name), type: n.type, nodes: [] });
      groups.get(key).nodes.push(n);
    }
    for (const g of [...groups.values()].sort((a, b) => (a.name + '|' + a.type < b.name + '|' + b.type ? -1 : 1))) {
      if (g.nodes.length < 2) continue;
      const ids = g.nodes.map(n => String(n.id));
      out.push({
        ruleId: 'WD-10', severity: 'medium',
        title: `重复元件名称：${g.name}（${g.nodes.length} 个）`,
        detail: `页面「${page.name || page.id}」中 ${g.nodes.length} 个 ${g.type} 类型元件同名「${g.name}」：${ids.join('、')}。`,
        suggestion: '重命名其中一个元件，避免后续交互绑定到错误的元件',
        pageId: page.id, nodeIds: ids, scope: 'page',
        snippet: g.name,
        confidence: 0.95,
        dedupeKey: `WD-10|${page.id}|${g.name.toLowerCase()}|${g.type}`,
        meta: { name: g.name, type: g.type, count: g.nodes.length },
      });
    }
    // 同页 id 重复
    for (const [id, count] of [...idCounts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (count < 2) continue;
      out.push({
        ruleId: 'WD-10', severity: 'medium',
        title: `重复元件 ID：${id}（${count} 个）`,
        detail: `页面「${page.name || page.id}」中有 ${count} 个节点的 id 都是「${id}」，交互/证据定位会指向错误元件。`,
        suggestion: '重命名其中一个元件，避免后续交互绑定到错误的元件',
        pageId: page.id, nodeIds: [id], scope: 'page',
        snippet: id,
        confidence: 0.98,
        dedupeKey: `WD-10|${page.id}|id|${id}`,
        meta: { duplicateId: id, count },
      });
    }
  }
  return out;
}

export const RULES = [
  { meta: meta('WD-01'), check: checkWd01 },
  { meta: meta('WD-02'), check: checkWd02 },
  { meta: meta('WD-03'), check: checkWd03 },
  { meta: meta('WD-05'), check: checkWd05 },
  { meta: meta('WD-06'), check: checkWd06 },
  { meta: meta('WD-07'), check: checkWd07 },
  { meta: meta('WD-10'), check: checkWd10 },
];

export default RULES;

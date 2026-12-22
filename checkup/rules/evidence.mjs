/**
 * 证据构造：bbox / snippet / evidence 对象。
 * 全部为纯函数，缺字段安全。
 */

function finite(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 节点包围盒（有限数值才返回） */
export function nodeBbox(node) {
  if (!node || typeof node !== 'object') return null;
  const x = finite(node.x), y = finite(node.y), w = finite(node.w), h = finite(node.h);
  if (x === null || y === null || w === null || h === null) return null;
  if (w < 0 || h < 0) return null;
  return { x, y, w, h };
}

function unionBbox(boxes) {
  if (!boxes.length) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const b of boxes) {
    x1 = Math.min(x1, b.x);
    y1 = Math.min(y1, b.y);
    x2 = Math.max(x2, b.x + b.w);
    y2 = Math.max(y2, b.y + b.h);
  }
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
}

/**
 * 根据节点集合计算 bbox：
 * - 单节点：该节点 bbox
 * - 多节点：并集
 * - 向外扩 pad（默认阈值 bboxPad），并夹在页面画布内（页面宽高有效时）
 * - 无可用 bbox 时返回 null
 */
export function bboxForNodes(nodes, page, { pad = 8 } = {}) {
  let box = null;
  if (Array.isArray(nodes) && nodes.length) box = unionBbox(nodes.map(nodeBbox).filter(Boolean));
  if (!box) return null;
  const p = Number(pad);
  const padN = Number.isFinite(p) && p > 0 ? p : 0;
  let x = box.x - padN, y = box.y - padN, w = box.w + padN * 2, h = box.h + padN * 2;
  const pw = Number(page?.width), ph = Number(page?.height);
  if (Number.isFinite(pw) && pw > 0) {
    const x2 = Math.min(x + w, pw);
    x = Math.max(0, x);
    w = Math.max(0, x2 - x);
  }
  if (Number.isFinite(ph) && ph > 0) {
    const y2 = Math.min(y + h, ph);
    y = Math.max(0, y);
    h = Math.max(0, y2 - y);
  }
  return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, w: Math.round(w * 100) / 100, h: Math.round(h * 100) / 100 };
}

export function snippetOf(nodes, { maxLen = 120 } = {}) {
  const list = Array.isArray(nodes) ? nodes : (nodes ? [nodes] : []);
  for (const n of list) {
    const t = String(n?.text ?? n?.name ?? '').replace(/\s+/g, ' ').trim();
    if (t) return t.length > maxLen ? `${t.slice(0, maxLen)}…` : t;
  }
  return '';
}

/**
 * 构造 evidence 对象（§7.3）。
 * @param {object} p
 * @param {'node'|'page'|'project'} p.type
 * @param {object|null} p.page
 * @param {object[]} p.nodes
 * @param {object|null} p.bbox
 * @param {string} p.snippet
 * @param {number} [p.pad]
 */
export function makeEvidence({ type = 'node', page = null, nodes = [], nodeIds = undefined, bbox = undefined, snippet = undefined, pad = 8 } = {}) {
  const evidenceType = type === 'project' || type === 'page' || type === 'node' ? type : 'node';
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : [];
  const ids = Array.isArray(nodeIds) ? nodeIds.map(String) : list.map(n => String(n?.id)).filter(Boolean);
  const box = bbox === undefined ? bboxForNodes(list, page, { pad }) : bbox;
  const snip = snippet === undefined ? snippetOf(list) : String(snippet ?? '');
  const screenshot = page?.evidence?.screenshot ?? null;
  return {
    type: evidenceType,
    nodeIds: ids,
    bbox: box,
    pageId: page?.id ?? null,
    screenshot: screenshot ?? null,
    crop: null,
    snippet: snip,
    specRef: null,
    verify: 'rule',
  };
}

export default { nodeBbox, bboxForNodes, snippetOf, makeEvidence };

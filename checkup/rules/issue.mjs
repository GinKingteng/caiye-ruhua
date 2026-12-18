/**
 * Issue / SpecItem 构造器与稳定 id。
 *
 * 稳定 id：id = prefix + sha1(ruleId|pageId|sorted nodeIds|dedupeKey|...).slice(0,12)
 * - 同一输入重复运行得到同一 id（不依赖时间、随机数、对象属性顺序）
 * - 不修改传入的 draft
 */
import { createHash } from 'node:crypto';
import { bboxForNodes, snippetOf, makeEvidence } from './evidence.mjs';

const SEVERITIES = new Set(['high', 'medium', 'low']);
const CATEGORIES = new Set(['ST', 'WD', 'IX', 'VS', 'CT']);

function sha1Hex(s) {
  return createHash('sha1').update(String(s), 'utf8').digest('hex');
}

export function categoryOf(ruleId, fallback = 'ST') {
  const m = /^([A-Z]{2})-/.exec(String(ruleId || ''));
  const c = m ? m[1] : '';
  return CATEGORIES.has(c) ? c : fallback;
}

export function normalizeNodeIds(nodeIds) {
  if (!Array.isArray(nodeIds)) return [];
  const out = [];
  const seen = new Set();
  for (const n of nodeIds) {
    if (n === null || n === undefined) continue;
    const s = String(n);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out.sort();
}

export function defaultDedupeKey(ruleId, pageId, nodeIds) {
  const ids = normalizeNodeIds(nodeIds);
  return `${ruleId}|${pageId ?? ''}|${ids.join(',')}`;
}

/** issue id（iss_ + 12 位 sha1） */
export function issueId({ ruleId, pageId = null, nodeIds = [], dedupeKey = null } = {}) {
  const key = dedupeKey || defaultDedupeKey(ruleId, pageId, nodeIds);
  const ids = normalizeNodeIds(nodeIds);
  const payload = `${ruleId}|${pageId ?? ''}|${ids.join(',')}|${key}`;
  return `iss_${sha1Hex(payload).slice(0, 12)}`;
}

/** spec item id（spec_ + 12 位 sha1；同名条款跨页时用 pageId/nodeIds 区分） */
export function specItemId({ ruleId, pageId = null, nodeIds = [], dedupeKey = null, clauseId = null, manualReason = null } = {}) {
  const ids = normalizeNodeIds(nodeIds);
  const key = dedupeKey || defaultDedupeKey(ruleId, pageId, nodeIds);
  const payload = `${ruleId}|${pageId ?? ''}|${ids.join(',')}|${key}|${clauseId ?? ''}|${manualReason ?? ''}`;
  return `spec_${sha1Hex(payload).slice(0, 12)}`;
}

function normPage(page) {
  if (!page || typeof page !== 'object') return null;
  const id = page.id != null ? String(page.id) : null;
  if (!id) return null;
  return { id, name: String(page.name ?? '') };
}

function cleanNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** confidence 统一为 'high'|'medium'|'low'（§7.3）；数字按阈值折算 */
export function normalizeConfidence(v, fallback = 'high') {
  if (v === 'high' || v === 'medium' || v === 'low') return v;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return n >= 0.85 ? 'high' : n >= 0.65 ? 'medium' : 'low';
}

/**
 * 构造 issue 对象（§7.3 + 任务扁平字段）。
 *
 * @param {object} draft 规则草稿：至少 ruleId/severity/title/detail；可选 pageId/page/nodeIds/nodes/bbox/snippet/suggestion/dedupeKey/confidence/meta/scope
 * @param {object} [opts] { page, nodes, thresholds, pad }
 */
export function makeIssue(draft, opts = {}) {
  const d = draft && typeof draft === 'object' ? draft : {};
  const ruleId = String(d.ruleId ?? '').trim() || 'UNKNOWN';
  const category = CATEGORIES.has(d.category) ? d.category : categoryOf(ruleId);
  const severity = SEVERITIES.has(d.severity) ? d.severity : 'medium';
  const page = normPage(d.page) || normPage(opts.page);
  const pageId = d.pageId != null && d.pageId !== '' ? String(d.pageId) : (page?.id ?? null);
  const pageObj = page || (pageId ? { id: pageId, name: '' } : null);
  const nodeIds = normalizeNodeIds(d.nodeIds);
  const nodes = Array.isArray(d.nodes) ? d.nodes.filter(Boolean) : (Array.isArray(opts.nodes) ? opts.nodes.filter(Boolean) : []);
  const scope = ['node', 'page', 'project'].includes(d.scope)
    ? d.scope
    : (nodeIds.length ? 'node' : (pageId ? 'page' : 'project'));

  const pad = Number.isFinite(Number(opts.pad)) ? Number(opts.pad) : 8;
  let bbox;
  if (d.bbox !== undefined) bbox = d.bbox;
  else if (scope === 'project') bbox = null;
  else if (nodes.length) bbox = bboxForNodes(nodes, pageObj, { pad });
  else if (scope === 'page' && pageObj && Number(pageObj.width) > 0) {
    bbox = { x: 0, y: 0, w: cleanNum(pageObj.width) ?? 0, h: cleanNum(pageObj.height) ?? 0 };
  } else bbox = null;

  const snippet = d.snippet !== undefined ? String(d.snippet ?? '') : snippetOf(nodes);
  const dedupeKey = d.dedupeKey ? String(d.dedupeKey) : defaultDedupeKey(ruleId, pageId, nodeIds);
  const id = d.id ? String(d.id) : issueId({ ruleId, pageId, nodeIds, dedupeKey });

  const evType = scope === 'project' ? 'project' : (scope === 'page' && !nodeIds.length ? 'page' : 'node');
  const evidence = d.evidence && typeof d.evidence === 'object'
    ? { ...d.evidence }
    : makeEvidence({ type: evType, page: pageObj, nodes, nodeIds, bbox, snippet, pad });
  if (evidence.verify === undefined) evidence.verify = 'rule';
  if (evidence.type === undefined) evidence.type = evType;
  if (evidence.nodeIds === undefined) evidence.nodeIds = nodeIds;
  if (evidence.pageId === undefined) evidence.pageId = pageId;
  if (evidence.bbox === undefined) evidence.bbox = bbox;
  if (evidence.snippet === undefined) evidence.snippet = snippet;
  if (evidence.crop === undefined) evidence.crop = null;
  if (evidence.specRef === undefined) evidence.specRef = null;

  const confidence = normalizeConfidence(d.confidence, 'high');

  return {
    id,
    ruleId,
    category,
    severity,
    title: String(d.title ?? ruleId),
    detail: String(d.detail ?? ''),
    suggestion: String(d.suggestion ?? ''),
    pageId,
    page: pageObj,
    scope,
    nodeIds,
    snippet,
    bbox,
    evidence,
    verify: 'rule',
    confidence,
    dedupeKey,
    status: 'open',
    specRef: null,
    meta: d.meta && typeof d.meta === 'object' ? { ...d.meta } : {},
  };
}

/**
 * 构造 specCompare 的 item（§7.3 spec items；status 为 'fail' | 'manual'）。
 * 形状兼容 spec/compare.mjs 的调用（makeSpecItem({ruleId, category, severity, title, detail, pageId, page, nodeIds, scope, bbox, snippet, suggestion, status, manualReason, specRef, quote, location, clauseId, meta})）。
 */
export function makeSpecItem(draft) {
  const d = draft && typeof draft === 'object' ? draft : {};
  const ruleId = String(d.ruleId ?? 'VS-13').trim() || 'VS-13';
  const category = CATEGORIES.has(d.category) ? d.category : categoryOf(ruleId, 'VS');
  const severity = SEVERITIES.has(d.severity) ? d.severity : 'medium';
  const page = normPage(d.page);
  const pageId = d.pageId != null && d.pageId !== '' ? String(d.pageId) : (page?.id ?? null);
  const pageObj = page || (pageId ? { id: pageId, name: '' } : null);
  const nodeIds = normalizeNodeIds(d.nodeIds);
  const scope = ['node', 'page', 'project'].includes(d.scope)
    ? d.scope
    : (d.status === 'manual' ? 'project' : (nodeIds.length ? 'node' : (pageId ? 'page' : 'project')));
  const status = d.status === 'manual' ? 'manual' : 'fail';
  const manualReason = status === 'manual'
    ? (['subjective', 'missing-data', 'parse-limited'].includes(d.manualReason) ? d.manualReason : 'missing-data')
    : undefined;
  const clauseId = d.clauseId ?? d.specRef?.clauseId ?? null;
  const dedupeKey = d.dedupeKey ? String(d.dedupeKey) : defaultDedupeKey(ruleId, pageId, nodeIds);
  const id = d.id ? String(d.id) : specItemId({ ruleId, pageId, nodeIds, dedupeKey, clauseId, manualReason: manualReason ?? null });
  const bbox = d.bbox === undefined ? null : d.bbox;
  const snippet = d.snippet === undefined ? '' : String(d.snippet ?? '');
  const specRef = d.specRef && typeof d.specRef === 'object' ? { ...d.specRef } : null;

  const item = {
    id,
    ruleId,
    category,
    severity,
    title: String(d.title ?? ruleId),
    detail: String(d.detail ?? ''),
    pageId,
    page: pageObj,
    scope,
    nodeIds,
    snippet,
    bbox,
    suggestion: String(d.suggestion ?? ''),
    verify: 'rule',
    status,
    dedupeKey,
    confidence: normalizeConfidence(d.confidence, status === 'manual' ? 'medium' : 'high'),
    specRef,
    quote: String(d.quote ?? specRef?.quote ?? ''),
    location: d.location && typeof d.location === 'object' ? { ...d.location } : (specRef?.location ?? { section: '全文' }),
    clauseId,
    evidence: d.evidence && typeof d.evidence === 'object'
      ? { ...d.evidence }
      : { type: scope === 'node' ? 'node' : 'page', bbox, screenshot: null, crop: null, snippet, specRef, verify: 'rule' },
    meta: d.meta && typeof d.meta === 'object' ? { ...d.meta } : {},
  };
  if (manualReason) {
    item.manualReason = manualReason;
    item.meta = { ...item.meta, manualReason };
  }
  return item;
}

export const SEVERITY_VALUES = Object.freeze(['high', 'medium', 'low']);

export default { makeIssue, makeSpecItem, issueId, specItemId, categoryOf, normalizeNodeIds, defaultDedupeKey };

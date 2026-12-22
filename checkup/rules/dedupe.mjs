/**
 * 去重与稳定排序（§5.5 / §7.3）。
 *
 * 1. 同一 dedupeKey 只保留第一条（规则按固定顺序执行，结果确定）。
 * 2. 跨类冲突优先级：
 *    - VS-04 > VS-03 > WD-02 > WD-01（同一页、相同节点集合时只保留优先级高者）
 *    - WD-03 > CT-05（同一页、同一节点）
 *    - ST-05 > ST-06（ST-06 规则自身排除，不在此重复处理）
 * 3. 排序：severity(high→medium→low) → category(ST,WD,IX,VS,CT) → pageId 自然序 → ruleId 自然序 → 首个 nodeId → id。
 */

export const SEVERITY_RANK = Object.freeze({ high: 0, medium: 1, low: 2 });
export const CATEGORY_ORDER = Object.freeze(['ST', 'WD', 'IX', 'VS', 'CT']);

export const CONFLICT_CHAINS = Object.freeze([
  Object.freeze(['VS-04', 'VS-03', 'WD-02', 'WD-01']),
  Object.freeze(['WD-03', 'CT-05']),
]);

const CHAIN_RANK = new Map();
CONFLICT_CHAINS.forEach((chain, ci) => chain.forEach((ruleId, ri) => CHAIN_RANK.set(ruleId, { ci, ri })));

function natCompare(a, b) {
  const sa = String(a ?? ''), sb = String(b ?? '');
  if (sa === sb) return 0;
  const re = /(\d+|\D+)/g;
  const pa = sa.match(re) || [], pb = sb.match(re) || [];
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const xa = pa[i], xb = pb[i];
    const da = /^\d+$/.test(xa), db = /^\d+$/.test(xb);
    if (da && db) {
      const na = Number(xa), nb = Number(xb);
      if (na !== nb) return na - nb;
      if (xa.length !== xb.length) return xa.length - xb.length;
    } else if (xa !== xb) return xa < xb ? -1 : 1;
  }
  return sa.length - sb.length;
}

export function sortIssues(issues) {
  if (!Array.isArray(issues)) return [];
  return [...issues].sort((a, b) =>
    (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) ||
    (CATEGORY_ORDER.indexOf(a.category) + 1 || 99) - (CATEGORY_ORDER.indexOf(b.category) + 1 || 99) ||
    natCompare(a.pageId ?? '', b.pageId ?? '') ||
    natCompare(a.ruleId ?? '', b.ruleId ?? '') ||
    natCompare(a.nodeIds?.[0] ?? '', b.nodeIds?.[0] ?? '') ||
    natCompare(a.id ?? '', b.id ?? ''));
}

function conflictKey(issue, chainIndex) {
  // 只对同一链内规则比较；同页 + 完全相同节点集合视为同一问题
  return `${chainIndex}|${issue.pageId ?? ''}|${(issue.nodeIds || []).join(',')}`;
}

/**
 * 跨类冲突去重。保留输入顺序中优先级更高的条目；同优先级保留先出现者。
 */
export function resolveConflicts(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const keep = new Array(list.length).fill(true);
  for (const [ci, chain] of CONFLICT_CHAINS.entries()) {
    const members = new Map();
    list.forEach((it, idx) => {
      if (!it || !chain.includes(it.ruleId)) return;
      if (!(it.nodeIds || []).length) return;
      const key = conflictKey(it, ci);
      if (!members.has(key)) members.set(key, []);
      members.get(key).push({ idx, it });
    });
    for (const group of members.values()) {
      if (group.length < 2) continue;
      // 按优先级排序（ri 小者优先），其余丢弃
      group.sort((a, b) =>
        (CHAIN_RANK.get(a.it.ruleId)?.ri ?? 99) - (CHAIN_RANK.get(b.it.ruleId)?.ri ?? 99) || a.idx - b.idx);
      for (let i = 1; i < group.length; i++) keep[group[i].idx] = false;
    }
  }
  return list.filter((_, i) => keep[i]);
}

/**
 * 去重：按 dedupeKey（+ ruleId/pageId/nodeIds 兜底）去重，并做跨类冲突消解。
 * 返回按稳定顺序排好的新数组。
 */
export function dedupeIssues(issues, { sort = true } = {}) {
  const list = Array.isArray(issues) ? issues.filter(x => x && typeof x === 'object') : [];
  const seen = new Set();
  const out = [];
  for (const it of list) {
    const key = `${it.ruleId ?? ''}|${it.pageId ?? ''}|${(it.nodeIds || []).join(',')}|${it.dedupeKey ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  const resolved = resolveConflicts(out);
  return sort ? sortIssues(resolved) : resolved;
}

/**
 * 为缺少 id 的条目补 id；重复 id 时附加序号并保持稳定。
 * （正常构造器已生成 id，这里只兜底。）
 */
export function ensureStableIds(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const used = new Set();
  return list.map((it, idx) => {
    if (!it || typeof it !== 'object') return it;
    let id = it.id ? String(it.id) : `iss_${String(idx).padStart(4, '0')}`;
    if (used.has(id)) {
      let k = 1;
      while (used.has(`${id}_${k}`)) k += 1;
      id = `${id}_${k}`;
    }
    used.add(id);
    return it.id === id ? it : { ...it, id };
  });
}

export default { SEVERITY_RANK, CATEGORY_ORDER, CONFLICT_CHAINS, sortIssues, resolveConflicts, dedupeIssues, ensureStableIds };

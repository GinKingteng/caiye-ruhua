/**
 * 体检查询主入口（纯函数，§5.1 / F8.2）。
 *
 *   runCheckup(ir, { rules, options, specCompare, aiFindings, llmVerify }) →
 *     { issues, stats, unexecutedRules, rulesMeta, specCompare }
 *
 * - 不读时间、不用随机数；同一 IR + 规则版本 + AI 关 → 两次结果逐字段一致
 * - issues 排序：severity → category(ST,WD,IX,VS,CT) → pageId → ruleId → 首个 nodeId
 * - stats.total 只含通用问题（specCompare.items 不计入）；byCategory 恒含 5 个类别
 * - aiFindings 来自 ai/verify.mjs（verify:'llm'）：WD-06 语义建议并入规则条目 detail，
 *   CT-03/CT-04 作为独立 verify:'llm' 条目；任何条目都不改写成 rule
 */
import { buildRulesMeta } from './rules/meta.mjs';
import { RULE_MODULES } from './rules/registry.mjs';
import { runAllRules } from './rules/context.mjs';
import { makeIssue, normalizeNodeIds } from './rules/issue.mjs';
import { finalizeIssues } from './rules/context.mjs';
import { RULES_VERSION } from './version.mjs';

/**
 * 合并 AI 语义结论（不修改传入数组）。
 * @returns {Array} 合并后的 issues（未排序/未最终去重）
 */
function mergeAiFindings(ruleIssues, aiFindings, llmVerify, ctxPy) {
  const issues = [...ruleIssues];
  if (!Array.isArray(aiFindings) || !aiFindings.length) return issues;
  const byNode = new Map(); // nodeId -> rule issue (仅 WD-06 用)
  for (const it of issues) {
    if (it && it.ruleId === 'WD-06') {
      for (const nid of it.nodeIds || []) {
        const k = String(nid);
        if (!byNode.has(k)) byNode.set(k, it);
      }
    }
  }
  const ruleIssueIds = new Set(issues.map(it => it.id));
  for (const raw of aiFindings) {
    if (!raw || typeof raw !== 'object') continue;
    let finding = raw;
    if (typeof llmVerify === 'function') {
      let verdict;
      try { verdict = llmVerify(finding); } catch { verdict = false; }
      if (verdict === false || verdict == null) continue;
      if (verdict && typeof verdict === 'object') finding = { ...finding, ...verdict };
    }
    const task = finding.meta?.task || (finding.ruleId === 'CT-03' ? 'ct03' : finding.ruleId === 'CT-04' ? 'ct04' : 'wd06');
    const nodeIds = normalizeNodeIds(finding.nodeIds);
    if (finding.ruleId === 'WD-06' || task === 'wd06') {
      // WD-06 规则优先：只在已命中的规则条目 detail 里追加语义建议，不新增条目
      const hit = nodeIds.map(n => byNode.get(n)).find(Boolean);
      if (hit) {
        const suggestion = String(finding.suggestion || finding.meta?.suggestion || '').trim();
        const note = suggestion ? `语义建议：${suggestion}` : `语义建议：${String(finding.detail || finding.title || '').trim()}`;
        if (note && !String(hit.detail || '').includes(note)) {
          hit.detail = `${hit.detail || ''}（${note}）`;
        }
        continue;
      }
      // 规则未命中但模型给出结论：仍保留为 llm 条目（人工复核）
    }
    const draft = {
      ...finding,
      ruleId: finding.ruleId || (task === 'ct03' ? 'CT-03' : task === 'ct04' ? 'CT-04' : 'WD-06'),
      verify: 'llm',
      confidence: 'medium',
      status: 'open',
    };
    const issue = makeIssue(draft);
    issue.verify = 'llm';
    issue.evidence = { ...(issue.evidence || {}), verify: 'llm' };
    issue.confidence = 'medium';
    issue.meta = { ...(issue.meta || {}), verify: 'llm' };
    if (finding.id && !ruleIssueIds.has(String(finding.id))) issue.meta.llmId = String(finding.id);
    if (!['CT-03', 'CT-04', 'WD-06'].includes(issue.ruleId)) issue.ruleId = issue.ruleId || 'CT-03';
    if (!ruleIssueIds.has(issue.id)) {
      issues.push(issue);
      ruleIssueIds.add(issue.id);
    }
  }
  return issues;
}

function computeStats(issues) {
  const bySeverity = { high: 0, medium: 0, low: 0 };
  const byCategory = { ST: 0, WD: 0, IX: 0, VS: 0, CT: 0 };
  let auto = 0;
  let llm = 0;
  for (const it of issues) {
    if (it.severity && bySeverity[it.severity] !== undefined) bySeverity[it.severity] += 1;
    if (it.category && byCategory[it.category] !== undefined) byCategory[it.category] += 1;
    if (it.verify === 'llm') llm += 1;
    else auto += 1;
  }
  return {
    total: issues.length,
    high: bySeverity.high,
    medium: bySeverity.medium,
    low: bySeverity.low,
    bySeverity,
    byCategory,
    auto,
    llm,
    manual: 0,
  };
}

/**
 * @param {object} ir 规范化或未规范化 IR（内部会 normalizeIr）
 * @param {object} [opts]
 * @param {Array} [opts.rules] 规则模块列表，默认全部 34 条
 * @param {object} [opts.options] 选项（options.ai.semantic / options.thresholds）
 * @param {object|null} [opts.specCompare] 预先计算的规范比对结果
 * @param {Array} [opts.aiFindings] ai/verify.mjs 产出的 llm 结论
 * @param {Function} [opts.llmVerify] llm 条目复核钩子
 */
export async function runCheckup(ir, opts = {}) {
  const { rules = RULE_MODULES, options = {}, specCompare = null, aiFindings = [], llmVerify = null } = opts || {};
  const thresholds = options?.thresholds;
  const run = runAllRules(ir, {
    rules,
    options,
    thresholds,
    specCompare,
    aiFindings,
    llmVerify,
  });
  const merged = mergeAiFindings(run.issues, aiFindings, llmVerify);
  // 最终去重/冲突消解/排序（llm 条目与规则条目同表）
  const issues = finalizeIssues(merged);
  const stats = computeStats(issues);
  const unexecutedRules = run.unexecutedRules;
  return {
    issues,
    stats,
    unexecutedRules,
    rulesMeta: buildRulesMeta(),
    specCompare: run.specCompare || specCompare || null,
    rulesVersion: RULES_VERSION,
  };
}

/** 同步版本（无 AI 合并时可直接调用；供纯确定性单测） */
export function runCheckupSync(ir, opts = {}) {
  let result = null;
  // runCheckup 内部没有真正 await，同步调用也能在同一 tick 完成；
  // 这里通过复用同一逻辑保证返回同步结果。
  const { rules = RULE_MODULES, options = {}, specCompare = null, aiFindings = [], llmVerify = null } = opts || {};
  const run = runAllRules(ir, { rules, options, thresholds: options?.thresholds, specCompare, aiFindings, llmVerify });
  const merged = mergeAiFindings(run.issues, aiFindings, llmVerify);
  const issues = finalizeIssues(merged);
  result = {
    issues,
    stats: computeStats(issues),
    unexecutedRules: run.unexecutedRules,
    rulesMeta: buildRulesMeta(),
    specCompare: run.specCompare || specCompare || null,
    rulesVersion: RULES_VERSION,
  };
  return result;
}

export default runCheckup;

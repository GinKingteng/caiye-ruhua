/**
 * 规则注册表：固定注册顺序 ST → WD → IX → VS → CT（VS-12/13 在 VS 组末尾），不依赖 Map/对象顺序。
 *
 * 导出：
 *  - RULE_MODULES / RULES：34 条规则模块数组（每项 { meta, check }）
 *  - RULE_IDS：按注册顺序的 id 列表
 *  - loadRules()：返回 RULE_MODULES（兼容 §5.1 伪代码）
 *  - ruleById(id)
 *  - runAllRules(ir, opts)：按 §5.1 门控逻辑执行全部规则
 */
import { RULES as ST_RULES } from './st.mjs';
import { RULES as WD_RULES } from './wd.mjs';
import { RULES as IX_RULES } from './ix.mjs';
import { RULES as VS_RULES } from './vs.mjs';
import { RULES as SPEC_RULES } from './spec-rules.mjs';
import { RULES as CT_RULES } from './ct.mjs';
import { RULES_META, RULE_IDS, getRuleMeta } from './meta.mjs';
import { runAllRules as _runAllRules } from './context.mjs';

export const RULE_MODULES = Object.freeze([
  ...ST_RULES,
  ...WD_RULES,
  ...IX_RULES,
  ...VS_RULES,
  ...SPEC_RULES,
  ...CT_RULES,
]);

export const RULES = RULE_MODULES;
export { RULE_IDS };

const BY_ID = new Map();
for (const mod of RULE_MODULES) {
  const id = mod?.meta?.id;
  if (id) BY_ID.set(String(id), mod);
}

export function loadRules() {
  return RULE_MODULES;
}

export function ruleById(id) {
  return BY_ID.get(String(id)) || null;
}

/** 校验注册表与元数据表一致：34 条、id 不重复、注册顺序符合 ST→WD→IX→VS→CT */
export function validateRegistry() {
  const errors = [];
  const ids = RULE_MODULES.map(m => m?.meta?.id).filter(Boolean);
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) errors.push(`重复注册规则 ${id}`);
    seen.add(id);
  }
  const metaIds = RULES_META.map(m => m.id);
  for (const id of metaIds) if (!seen.has(id)) errors.push(`元数据有规则但未实现：${id}`);
  for (const id of ids) if (!metaIds.includes(id)) errors.push(`实现了未登记的规则：${id}`);
  const catOrder = ['ST', 'WD', 'IX', 'VS', 'CT'];
  let lastCat = -1;
  for (const mod of RULE_MODULES) {
    const c = mod?.meta?.category;
    const idx = catOrder.indexOf(c);
    if (idx < lastCat) errors.push(`规则注册顺序不符合 ST→WD→IX→VS→CT：${mod?.meta?.id}`);
    if (idx >= 0) lastCat = Math.max(lastCat, idx);
    if (!mod?.meta || typeof mod.check !== 'function') errors.push(`规则模块缺少 meta/check：${mod?.meta?.id || '?'}`);
  }
  return { ok: errors.length === 0, errors, count: ids.length };
}

export function runAllRules(ir, opts = {}) {
  return _runAllRules(ir, opts);
}

export default {
  RULE_MODULES, RULES, RULE_IDS, loadRules, ruleById, validateRegistry, runAllRules, getRuleMeta,
};

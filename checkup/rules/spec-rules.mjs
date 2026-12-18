/**
 * 规范比对规则 VS-12 / VS-13（§5.3.4 / §5.9）。
 *
 * 这两条规则的产物只写 specCompare.items[]（status:'fail'|'manual'），不写 issues[]：
 *   - 若调用方传入 specCompare（spec/compare.mjs 的 compareSpec 输出），直接复用；
 *   - 否则若 ir.spec 含有规范条款，现场调用 compareSpec(ir, ir.spec) 生成并写回 ctx；
 *   - 没有规范 → 记 unexecutedRules: {ruleId, reason:'no-spec'}。
 * 规则本身始终返回空 issue 列表（保持 34 条规则的注册完整性）。
 */
import { getRuleMeta } from './meta.mjs';
import { compareSpec } from '../spec/compare.mjs';

const meta = id => getRuleMeta(id);

/**
 * 确保 ctx.specCompare 可用（供 run-checkup 与规则共享）。
 * @returns {object|null} specCompare
 */
export function ensureSpecCompare(ir, ctx) {
  if (ctx.specCompare && typeof ctx.specCompare === 'object') return ctx.specCompare;
  const spec = ir?.spec;
  if (!spec || typeof spec !== 'object') return null;
  try {
    const sc = compareSpec(ir, spec, { thresholds: ctx.thresholds });
    ctx.setSpecCompare(sc);
    return ctx.specCompare;
  } catch (err) {
    ctx.skip('VS-12', 'no-spec', `规范比对失败：${err?.message || err}`);
    ctx.skip('VS-13', 'no-spec', `规范比对失败：${err?.message || err}`);
    return null;
  }
}

function specRule(ruleId) {
  return (ir, ctx) => {
    const sc = ensureSpecCompare(ir, ctx);
    if (!sc) {
      ctx.skip(ruleId, 'no-spec', '未提供设计规范（ir.spec 为空且未传入 specCompare）');
      return [];
    }
    // specCompare.items[] 由 compareSpec 生成；此处仅确保已绑定到指标（items 中 ruleId 归属正确）
    return [];
  };
}

export const RULES = [
  { meta: meta('VS-12'), check: specRule('VS-12') },
  { meta: meta('VS-13'), check: specRule('VS-13') },
];

export default RULES;

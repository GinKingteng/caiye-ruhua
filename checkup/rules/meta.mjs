/**
 * 34 条规则元数据（rules-meta 的唯一来源，§5.3 / rules-meta.schema.json）。
 * 规则实现模块通过 ruleById() 引用这里的元数据；registry 以这里为准。
 */
import { RULES_VERSION } from '../version.mjs';
import { LIMITS, LIMIT_TEXT, limitsForMeta } from '../input/limits.mjs';
import { THRESHOLDS } from './thresholds.mjs';

export const RULES_META_SCHEMA = 'caiye/checkup-rules-meta/1';
export const PROMPTS = Object.freeze({
  'checkup-semantic': 'sem-20261218-1',
  'spec-parse': 'sparse-20261218-1',
  'spec-draft': 'spdraft-20261218-1',
});

const ALL = Object.freeze(['rp', 'html-zip', 'html-single']);
const INTERACTIVE = Object.freeze(['rp', 'html-zip']);

const base = (id, category, name, severity, opts = {}) => Object.freeze({
  id,
  category,
  name,
  severity,
  mode: opts.mode || 'rule',
  scope: opts.scope || 'node',
  enabled: true,
  version: RULES_VERSION,
  source: 'builtin',
  appliesTo: Object.freeze(opts.appliesTo || ALL),
  requiresSpec: !!opts.requiresSpec,
  exemptions: Object.freeze(opts.exemptions || []),
  params: Object.freeze(opts.params || {}),
});

export const RULES_META = Object.freeze([
  // ---- ST ----
  base('ST-01', 'ST', '空页面', 'high', { scope: 'page', exemptions: ['hiddenPage'], params: { textRequired: true, allowRectOnly: false } }),
  base('ST-02', 'ST', '页面标题缺失或默认名', 'medium', { scope: 'page', params: { defaultNamePatterns: ['^page\\s*\\d+$', '^未命名.*$', '^index$', '^首页?\\s*\\d*$', '^\\d+$'] } }),
  base('ST-03', 'ST', '页面重名', 'medium', { scope: 'project' }),
  base('ST-04', 'ST', '孤立页面', 'high', { scope: 'project', appliesTo: INTERACTIVE, params: { homePage: 'first' } }),
  base('ST-05', 'ST', '跳转目标不存在或空链接', 'high', { appliesTo: INTERACTIVE }),
  base('ST-06', 'ST', '导航与页面不一致', 'medium', { scope: 'project', appliesTo: INTERACTIVE, params: { navTypes: ['nav', 'menu', 'sidebar', 'topbar', 'tabs'] } }),
  base('ST-08', 'ST', '解析完整性告警', 'high', { scope: 'project', exemptions: ['limitsAreNotIssues'] }),

  // ---- WD ----
  base('WD-01', 'WD', '元件超出画布或父容器', 'high', { exemptions: ['background', 'page', 'shape', 'line', 'mask', 'allowOverflow', 'hidden'] }),
  base('WD-02', 'WD', '疑似意外重叠', 'high', { params: { overlapRatio: 0.3 } }),
  base('WD-03', 'WD', '可点击元件空文本', 'high', { exemptions: ['iconSemantic', 'ariaLabel', 'tooltip', 'accessibleName', 'hidden', 'disabled'] }),
  base('WD-05', 'WD', '图片缺失或加载失败', 'high', {}),
  base('WD-06', 'WD', '默认名或无意义命名', 'low', { mode: 'rule+llm', exemptions: ['background', 'page', 'shape', 'line'] }),
  base('WD-07', 'WD', '表单控件缺标签', 'high', { params: { labelAbovePx: 24, labelLeftPx: 120 } }),
  base('WD-10', 'WD', '重复元件名称或 ID', 'medium', { scope: 'page', exemptions: ['group', 'panel', 'background'] }),

  // ---- IX ----
  base('IX-01', 'IX', '按钮或可点击元件无交互', 'high', { appliesTo: INTERACTIVE, exemptions: ['hidden', 'disabled', 'nonDefaultState', 'static'] }),
  base('IX-02', 'IX', '显示动作被隐藏祖先遮蔽', 'medium', { appliesTo: INTERACTIVE }),
  base('IX-03', 'IX', '条件恒真或恒假', 'medium', { appliesTo: INTERACTIVE }),
  base('IX-07', 'IX', '不可达隐藏层', 'medium', { appliesTo: INTERACTIVE, exemptions: ['mask', 'background', 'page', 'meta.static'] }),
  base('IX-08', 'IX', '弹窗打开后无关闭出口', 'high', { appliesTo: INTERACTIVE }),
  base('IX-09', 'IX', '表单提交无校验或无反馈', 'high', { appliesTo: INTERACTIVE }),
  base('IX-10', 'IX', '同一元件同一事件重复绑定', 'medium', { appliesTo: INTERACTIVE }),

  // ---- VS ----
  base('VS-01', 'VS', '文本对比度不足', 'high', { exemptions: ['isIconGlyph', 'disabled', 'opacityBelowHalf'], params: { contrastNormal: 4.5, contrastLarge: 3.0, largeTextPx: 18, boldLargeTextPx: 14 } }),
  base('VS-02', 'VS', '字号过小', 'medium', { params: { minFontSize: 12, bodyMinFontSize: 14 } }),
  base('VS-03', 'VS', '文本溢出或截断', 'high', { exemptions: ['inputScrollable', 'scrollable', 'hidden'] }),
  base('VS-04', 'VS', '内容被背景或浮层遮挡', 'high', { params: { fullOcclusionRatio: 0.8 } }),
  base('VS-12', 'VS', '颜色不在规范色板内', 'high', { requiresSpec: true, exemptions: ['noSpec'] }),
  base('VS-13', 'VS', '与规范数值偏差', 'high', { requiresSpec: true, exemptions: ['noSpec'] }),

  // ---- CT ----
  base('CT-01', 'CT', '占位文案或未替换', 'high', { params: { repeatMinCount: 5, repeatMaxLen: 20 } }),
  base('CT-02', 'CT', '测试数据', 'medium', {}),
  base('CT-03', 'CT', '错别字或用词错误', 'medium', { mode: 'llm', exemptions: ['aiDisabled'] }),
  base('CT-04', 'CT', '术语不一致', 'medium', { mode: 'rule+llm', params: { termGroups: THRESHOLDS.termGroups } }),
  base('CT-05', 'CT', '文案缺失', 'medium', { exemptions: ['buttonOverlapsWD03', 'ariaLabel', 'tooltip', 'isIcon'] }),
  base('CT-07', 'CT', '敏感或隐私信息', 'high', { params: { mask: true } }),
  base('CT-11', 'CT', '链接或 URL 占位与格式问题', 'medium', {}),
]);

export const RULE_IDS = Object.freeze(RULES_META.map(r => r.id));

const BY_ID = new Map(RULES_META.map(r => [r.id, r]));

export function getRuleMeta(id) {
  return BY_ID.get(String(id)) || null;
}

/** 返回 rules-meta.json 对象（确定性；不含时间） */
export function buildRulesMeta() {
  return {
    schema: RULES_META_SCHEMA,
    rulesVersion: RULES_VERSION,
    engine: 'checkup/1',
    thresholds: { ...THRESHOLDS },
    rules: RULES_META.map(r => ({
      id: r.id, category: r.category, name: r.name, severity: r.severity, mode: r.mode, scope: r.scope,
      enabled: r.enabled, version: r.version, source: r.source, appliesTo: [...r.appliesTo],
      requiresSpec: r.requiresSpec, exemptions: [...r.exemptions], params: r.params,
    })),
    prompts: { ...PROMPTS },
    limits: { ...limitsForMeta() },
  };
}

export function validateRuleMeta(meta) {
  const errors = [];
  if (!meta || typeof meta !== 'object') return { ok: false, errors: [{ path: '$', message: 'meta 必须是对象' }] };
  if (meta.schema !== RULES_META_SCHEMA) errors.push({ path: 'schema', message: `schema 必须为 '${RULES_META_SCHEMA}'` });
  const seen = new Set();
  const validCat = new Set(['ST', 'WD', 'IX', 'VS', 'CT']);
  const validMode = new Set(['rule', 'rule+llm', 'llm']);
  const validSev = new Set(['high', 'medium', 'low']);
  (meta.rules || []).forEach((r, i) => {
    const p = `rules[${i}]`;
    if (!r || typeof r !== 'object') { errors.push({ path: p, message: '规则必须是对象' }); return; }
    if (!r.id) errors.push({ path: `${p}.id`, message: '缺少 id' });
    else if (seen.has(r.id)) errors.push({ path: `${p}.id`, message: `重复规则 id ${r.id}` });
    else seen.add(r.id);
    if (!validCat.has(r.category)) errors.push({ path: `${p}.category`, message: `非法 category ${r.category}` });
    if (!validMode.has(r.mode)) errors.push({ path: `${p}.mode`, message: `非法 mode ${r.mode}` });
    if (!validSev.has(r.severity)) errors.push({ path: `${p}.severity`, message: `非法 severity ${r.severity}` });
    if (!Array.isArray(r.appliesTo) || !r.appliesTo.length) errors.push({ path: `${p}.appliesTo`, message: 'appliesTo 不能为空' });
    if (r.enabled !== true) errors.push({ path: `${p}.enabled`, message: 'enabled 必须为 true' });
    if (!r.version) errors.push({ path: `${p}.version`, message: '缺少 version' });
    if (!r.source) errors.push({ path: `${p}.source`, message: '缺少 source' });
  });
  return { ok: errors.length === 0, errors };
}

export { LIMITS, LIMIT_TEXT };

export default { RULES_META, RULE_IDS, PROMPTS, RULES_META_SCHEMA, getRuleMeta, buildRulesMeta, validateRuleMeta };

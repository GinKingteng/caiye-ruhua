// checkup/tests/unit/report-model.test.mjs — 报告模型 buildReportModel / groupIssues / formatTime 单测（T18，§7.1）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReportModel, groupIssues, formatTime, durationText, localIsoNow,
  SEVERITY_ORDER, STATUS_ORDER, severityLabel, statusLabel, categoryLabel, verifyLabel, aiStatusLabel,
  computeIssueSummary,
} from '../../report/model.mjs';

function issue(over = {}) {
  return {
    id: 'i1', ruleId: 'ST-001', severity: 'high', category: 'ST', status: 'open', verify: 'rule',
    page: { id: 'home', name: '订单首页' }, title: '主色不统一', detail: '检测到 3 种蓝色', suggestion: '统一主色',
    ...over,
  };
}

test('formatTime / durationText / 标签函数', () => {
  assert.equal(formatTime(null), '—');
  assert.equal(formatTime(''), '—');
  assert.equal(formatTime('2026-12-19T09:05:00+08:00'), '2026-12-19 09:05');
  assert.equal(formatTime('2026-12-19T09:05:07+08:00', { seconds: true }), '2026-12-19 09:05:07');
  assert.equal(formatTime('not-a-date'), 'not-a-date');
  assert.equal(formatTime(new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02 03:04');
  assert.equal(durationText(420), '420ms');
  assert.equal(durationText(4200), '4.2s');
  assert.equal(durationText(65000), '1分5秒');
  assert.equal(durationText(-1), '—');
  assert.match(localIsoNow(new Date(2026, 11, 19, 0, 7, 37)), /^2026-12-19T00:07:37[+-]\d{2}:\d{2}$/);
  assert.equal(severityLabel('high'), '高');
  assert.equal(statusLabel('false-positive'), '误报');
  assert.equal(categoryLabel('ST'), '结构（ST）');
  assert.equal(verifyLabel('llm'), '模型');
  assert.equal(aiStatusLabel('executed'), '已执行');
  assert.deepEqual(SEVERITY_ORDER, ['high', 'medium', 'low']);
  assert.deepEqual(STATUS_ORDER, ['open', 'confirmed', 'false-positive', 'ignored']);
});

test('groupIssues：按 ruleId+pageId 聚合，不改 total', () => {
  const issues = [
    issue({ id: 'i1', ruleId: 'ST-001', page: { id: 'home', name: '订单首页' }, severity: 'medium' }),
    issue({ id: 'i2', ruleId: 'ST-001', page: { id: 'home', name: '订单首页' }, severity: 'high' }),
    issue({ id: 'i3', ruleId: 'ST-001', page: { id: 'list', name: '订单列表' } }),
    issue({ id: 'i4', ruleId: 'IX-002', page: { id: 'home', name: '订单首页' } }),
  ];
  const groups = groupIssues(issues);
  assert.equal(groups.length, 3);
  const g = groups.find(x => x.ruleId === 'ST-001' && x.pageId === 'home');
  assert.equal(g.count, 2);
  assert.equal(g.items.length, 2);
  assert.equal(g.severity, 'high', '组内严重度取最高');
  assert.equal(g.items.map(x => x.id).join(','), 'i1,i2');
  // 聚合不影响原数组及总数
  assert.equal(issues.length, 4);
  const model = buildReportModel({ issues }, { now: new Date(2026, 11, 19, 0, 10, 0) });
  assert.equal(model.summary.total, 4);
  assert.equal(model.issues.length, 4);
  assert.equal(model.groups.length, 3);
  assert.equal(model.groups.reduce((s, x) => s + x.count, 0), 4);
  assert.deepEqual(groupIssues([]), []);
  assert.deepEqual(groupIssues(null), []);
});

test('buildReportModel：标题、meta、source、summary、排序与状态分组', () => {
  const checkup = {
    schema: 'caiye/checkup-report/1', mode: 'checkup',
    tool: { name: '裁页入画', version: '2.0.0', rulesVersion: '2026.12.1' },
    input: { kind: 'url', fileName: 'https://example.com/order', size: 1234 },
    generatedAt: '2026-12-19T00:10:00+08:00', createdAt: '2026-12-19T00:00:00+08:00', elapsedMs: 4200,
    pages: [{ id: 'home', name: '订单首页' }],
    irSummary: { pageCount: 2, widgetCount: 12 },
    issues: [
      issue({ id: 'a', ruleId: 'ST-001', severity: 'low', status: 'ignored', category: 'ST' }),
      issue({ id: 'b', ruleId: 'IX-002', severity: 'high', status: 'confirmed', category: 'IX' }),
      issue({ id: 'c', ruleId: 'VS-003', severity: 'medium', status: 'open', category: 'VS', verify: 'llm' }),
      issue({ id: 'd', ruleId: 'WD-004', severity: 'high', status: 'open', category: 'WD' }),
      issue({ id: 'e', ruleId: 'CT-005', severity: 'medium', status: 'open', category: 'CT', verify: 'manual' }),
    ],
  };
  const model = buildReportModel(checkup, { assets: null, now: new Date(2026, 11, 19, 0, 10, 0) });
  assert.equal(model.title, '「https://example.com/order」原型体检报告');
  assert.equal(model.meta.kind, 'report');
  assert.equal(model.meta.checkedAt, '2026-12-19T00:10:00+08:00');
  assert.equal(model.meta.checkedAtText, '2026-12-19 00:10');
  assert.equal(model.meta.generatedAtText, '2026-12-19 00:10');
  assert.equal(model.meta.elapsedText, '4.2s');
  assert.equal(model.meta.pages, 2);
  assert.equal(model.meta.widgets, 12);
  assert.equal(model.meta.rulesVersion, '2026.12.1');
  assert.equal(model.meta.toolName, '裁页入画');
  assert.equal(model.source.fileName, 'https://example.com/order');
  assert.equal(model.source.kind, 'url');
  assert.equal(model.source.size, 1234);
  // summary
  assert.equal(model.summary.total, 5);
  assert.deepEqual(model.summary.bySeverity, { high: 2, medium: 2, low: 1 });
  assert.equal(model.summary.byCategory.ST, 1);
  assert.equal(model.summary.byCategory.IX, 1);
  assert.equal(model.summary.auto, 3);
  assert.equal(model.summary.llm, 1);
  assert.equal(model.summary.manual, 1);
  // 排序：open 在前 → severity → category → page → rule
  assert.deepEqual(model.issues.map(i => i.id), ['d', 'c', 'e', 'b', 'a']);
  // 状态分组
  assert.equal(model.byStatus.open.length, 3);
  assert.equal(model.byStatus.confirmed.length, 1);
  assert.equal(model.byStatus['false-positive'].length, 0);
  assert.equal(model.byStatus.ignored.length, 1);
  // 状态分组在各状态内按严重度排序
  assert.deepEqual(model.byStatus.open.map(i => i.id), ['d', 'c', 'e']);
  // suggestion → advice 归一
  assert.equal(model.issues[0].advice, '统一主色');
  // 规则版本不一致 warning
  const stale = buildReportModel(checkup, { rulesMeta: { rulesVersion: '2026.12.2' } });
  assert.ok(stale.warnings.some(w => w.includes('本报告由规则版本 2026.12.1 生成') && w.includes('2026.12.2')));
});

test('buildReportModel：统计不一致 warning、未知状态归一、非数组 issues 容错', () => {
  const model = buildReportModel({
    issues: [issue({ id: 'x', status: 'weird' })],
    stats: { total: 9, bySeverity: { high: 0, medium: 0, low: 0 }, auto: 0, llm: 0, manual: 0 },
  });
  assert.equal(model.issues[0].status, 'open');
  assert.ok(model.warnings.some(w => w.includes('状态值不在')));
  assert.ok(model.warnings.some(w => w.includes('统计与问题明细重算结果不一致')));
  assert.equal(model.summary.total, 1);
  const bad = buildReportModel({ issues: 'oops' });
  assert.equal(bad.summary.total, 0);
  assert.ok(bad.warnings.some(w => w.includes('issues 字段不是数组')));
  const empty = buildReportModel(null);
  assert.equal(empty.summary.total, 0);
  assert.equal(empty.title, '「未命名原型」原型体检报告');
});

test('buildReportModel：规范比对三态、人工清单、conflict/specCompare 优先 checkup', () => {
  const specCompare = {
    clauses: 5, auto: 2, pass: 1, fail: 1, manual: 3, autoRate: 0.4,
    items: [
      { id: 'spec_1', clauseId: 'C-1', status: 'pass' },
      {
        id: 'spec_2', clauseId: 'C-2', status: 'fail', severity: 'high', title: '主色不符合规范',
        specRef: { file: '规范.md', location: { section: '色彩', page: 3, paragraph: 12 }, quote: '主色统一使用 #1677FF', expected: '#1677FF', actual: '#1890FF', clauseId: 'C-2' },
        page: { id: 'home', name: '订单首页' },
      },
      { id: 'spec_3', clauseId: 'C-3', status: 'manual', manualReason: 'subjective', title: '视觉层次', specRef: { file: '规范.md', location: { section: '布局' }, quote: '层次清晰', clauseId: 'C-3' } },
      { id: 'spec_4', clauseId: 'C-4', status: 'manual', manualReason: 'missing-data', title: '动效数据缺失', specRef: { file: '规范.md', location: { section: '动效' }, quote: '不超过 300ms', clauseId: 'C-4' } },
      { id: 'spec_5', clauseId: 'C-5', status: 'manual', manualReason: 'parse-limited', title: '解析受限项' },
    ],
  };
  const checkup = {
    issues: [issue({ id: 'x' })],
    specCompare,
    unexecutedRules: [{ ruleId: 'CT-03', reason: 'ai-disabled' }, 'VS-009'],
  };
  const model = buildReportModel(checkup, { specClauses: [{ id: 'C-1' }, { id: 'C-2' }, { id: 'C-3' }, { id: 'C-4' }, { id: 'C-5' }] });
  const sc = model.specCompare;
  assert.ok(sc);
  assert.equal(sc.clauses, 5);
  assert.equal(sc.pass, 1);
  assert.equal(sc.fail, 1);
  assert.equal(sc.manual, 3);
  assert.equal(sc.auto, 2);
  assert.equal(sc.autoRate, 0.4);
  assert.equal(sc.failItems.length, 1);
  assert.equal(sc.manualItems.length, 3);
  assert.equal(sc.passItems.length, 1);
  assert.equal(sc.failItems[0].specRef.quote, '主色统一使用 #1677FF');
  assert.equal(sc.failItems[0].specRef.location.page, 3);
  // manualChecklist 分桶归一
  assert.equal(model.manualChecklist.items.length, 3);
  assert.equal(model.manualChecklist.byReason.subjective.length, 1);
  assert.equal(model.manualChecklist.byReason.missingData.length, 1);
  assert.equal(model.manualChecklist.byReason.parseLimited.length, 1);
  // 条款三态合计一致
  assert.equal(sc.pass + sc.fail + sc.manual, sc.clauses);
  assert.equal(sc.auto, sc.pass + sc.fail);
  // 未执行规则归一
  assert.deepEqual(model.unexecutedRules, [{ ruleId: 'CT-03', reason: 'ai-disabled' }, { ruleId: 'VS-009', reason: '' }]);
  // spec-compare.json 与 checkup.json 不一致 → 以 checkup.json 为准并告警
  const other = { ...specCompare, fail: 99, items: [{ id: 'spec_1', clauseId: 'C-1', status: 'pass' }] };
  const m2 = buildReportModel(checkup, { specCompare: other });
  assert.equal(m2.specCompare.fail, 1);
  assert.ok(m2.warnings.some(w => w.includes('spec-compare.json 与 checkup.json 中的规范比对不一致')));
  // 只有 specCompare 选项（checkup.json 未记录）→ 使用并告警
  const m3 = buildReportModel({ issues: [] }, { specCompare });
  assert.equal(m3.specCompare.fail, 1);
  assert.ok(m3.warnings.some(w => w.includes('checkup.json 未记录规范比对')));
  // 规范项未命中条款清单 → 告警
  const m4 = buildReportModel(checkup, { specClauses: { clauses: [{ id: 'C-1' }] } });
  assert.ok(m4.warnings.some(w => w.includes('规范项未命中')));
});

test('buildReportModel：aiStatus / aiMeta / parseReport / topRisks / appendix', () => {
  const model = buildReportModel({
    issues: [
      issue({ id: 'r1', severity: 'high', status: 'open', title: '高风险问题一', detail: '详细说明很长很长', ruleId: 'ST-001' }),
      issue({ id: 'r2', severity: 'high', status: 'confirmed', title: '高风险问题二', ruleId: 'ST-002' }),
      issue({ id: 'r3', severity: 'high', status: 'ignored', title: '已忽略', ruleId: 'ST-003' }),
    ],
    aiStatus: { semantic: 'executed', specParse: 'rule', specDraft: 'ai' },
    aiMeta: { semantic: { model: 'deepseek-chat', promptVersion: 'p1', calls: 1, candidates: 6, conclusions: 2, verified: 2, dropped: 1, truncated: false } },
    parseReport: { warnings: [{ code: 'PS-01', message: '样式计算值缺失', pageId: 'home', pageName: '订单首页' }], limits: [{ code: 'LIM-01', message: 'JS 渲染内容未捕获' }] },
    unexecutedRules: [{ ruleId: 'CT-03', reason: 'ai-disabled' }],
  }, { pages: [{ id: 'home', name: '订单首页' }, '第二页'], rulesMeta: { rules: [{ id: 'ST-001', name: '主色统一', category: 'ST', severity: 'high', mode: 'auto' }], thresholds: { maxColors: 6 } } });
  assert.equal(model.aiStatus.semantic, 'executed');
  assert.equal(model.aiStatus.specParse, 'rule');
  assert.equal(model.aiStatus.specDraft, 'ai');
  assert.equal(model.aiStatus.model, 'deepseek-chat');
  assert.equal(model.aiStatus.calls, 1);
  assert.equal(model.aiStatus.verified, 2);
  assert.equal(model.aiStatus.dropped, 1);
  assert.equal(model.aiDropped, 1);
  assert.equal(model.parseReport.warnings.length, 1);
  assert.equal(model.parseReport.warnings[0].message, '样式计算值缺失');
  assert.equal(model.parseReport.limits.length, 1);
  // topRisks 只含 open/confirmed 的 high
  assert.deepEqual(model.topRisks.map(r => r.issueId), ['r1', 'r2']);
  // appendix
  assert.equal(model.appendix.coveredPages.length, 2);
  assert.equal(model.appendix.coveredPages[0], '订单首页');
  assert.equal(model.appendix.modelDropped, 1);
  assert.equal(model.appendix.rules.length, 1);
  assert.equal(model.appendix.rules[0].name, '主色统一');
  assert.equal(model.appendix.thresholds.maxColors, 6);
  assert.ok(Array.isArray(model.appendix.ignored) && model.appendix.ignored.some(i => i.id === 'r3'));
  // 默认 aiStatus
  const d = buildReportModel({});
  assert.equal(d.aiStatus.semantic, 'disabled');
  assert.equal(d.aiStatus.specParse, 'disabled');
  assert.equal(d.aiStatus.specDraft, 'disabled');
});

test('computeIssueSummary 与 buildReportModel.summary 一致', () => {
  const issues = [issue({ id: '1', severity: 'low', verify: 'llm' }), issue({ id: '2', severity: 'high', status: 'ignored', verify: 'manual' })];
  const model = buildReportModel({ issues });
  const direct = computeIssueSummary(model.issues);
  assert.equal(model.summary.total, direct.total);
  assert.deepEqual(model.summary.bySeverity, direct.bySeverity);
  assert.equal(model.summary.auto, direct.auto);
  assert.equal(model.summary.llm, direct.llm);
  assert.equal(model.summary.manual, direct.manual);
});

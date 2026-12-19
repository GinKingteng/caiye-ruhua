// checkup/tests/unit/spec-compare.test.mjs — 规范三态比对测试（T8 / T15）
import test from 'node:test';
import assert from 'node:assert/strict';

import { compareSpec, toHex } from '../../spec/compare.mjs';
import { parseClauses } from '../../spec/clauses.mjs';

/** 构造最小条款（避免依赖读取文件） */
function clause(id, quant, { statement, manualReason, decision } = {}) {
  const auto = !!quant && !manualReason;
  const stmt = statement || `条款 ${id}`;
  const c = {
    id,
    category: quant ? (quant.kind === 'color' ? 'color' : quant.kind === 'font-size' ? 'typography' : 'size') : 'other',
    statement: stmt,
    quote: stmt,
    location: { section: '规范', paragraph: 1 },
    checkable: true,
    quantifiable: quant || null,
    decision: decision || (auto ? 'auto' : 'manual'),
    extractor: 'rule',
  };
  if (c.decision === 'manual') c.manualReason = manualReason || 'missing-data';
  return c;
}

function spec(clauses) {
  return { sourceFile: '规范.md', format: 'md', clauses };
}

function node(id, extra = {}) {
  return {
    id,
    type: 'text',
    name: id,
    text: '',
    x: 10,
    y: 10,
    w: 100,
    h: 40,
    visible: true,
    style: {},
    ...extra,
  };
}

function irOf(nodes, pageExtra = {}) {
  return {
    pages: [{ id: 'p1', name: '首页', width: 1440, height: 900, nodes, ...pageExtra }],
  };
}

test('三态：全部通过 + 人工条款计数/比率/结构', () => {
  const sp = spec([
    clause('c1', { kind: 'color', value: '#1677FF', unit: '' }, { statement: '主色统一使用 #1677FF' }),
    clause('c2', { kind: 'font-size', value: 14, unit: 'px' }, { statement: '正文字号 14px' }),
    clause('c3', { kind: 'radius', value: 8, unit: 'px' }, { statement: '按钮圆角 8px' }),
    clause('c4', null, { statement: '界面应简洁美观', manualReason: 'subjective' }),
    clause('c5', null, { statement: '点击按钮后弹出确认弹窗', manualReason: 'missing-data' }),
  ]);
  const ir = irOf([
    node('n1', { type: 'button', name: '提交按钮', text: '提交', style: { fill: '#1677FF', fontSize: 14, radius: 8 } }),
  ]);
  const r = compareSpec(ir, sp);
  assert.equal(r.clauses, 5);
  assert.equal(r.auto, 3);
  assert.equal(r.pass, 3);
  assert.equal(r.fail, 0);
  assert.equal(r.manual, 2);
  assert.deepEqual(r.manualByReason, { subjective: 1, missingData: 1, parseLimited: 0 });
  assert.equal(r.autoRate, 0.6);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.conflicts, []);

  const subj = r.items.find((it) => it.manualReason === 'subjective');
  assert.ok(subj);
  assert.equal(subj.status, 'manual');
  assert.equal(subj.verify, 'rule');
  assert.match(subj.id, /^spec_/);
  assert.equal(subj.specRef.quote, '界面应简洁美观');
  assert.equal(subj.specRef.clauseId, 'c4');
  assert.deepEqual(subj.location, { section: '规范', paragraph: 1 });
  assert.equal(subj.specRef.file, '规范.md');
  assert.equal(subj.scope, 'project');
});

test('三态：颜色/字号/圆角 fail → VS-12 / VS-13 items 结构与期望值', () => {
  const sp = spec([
    clause('c1', { kind: 'color', value: '#1677FF', unit: '' }, { statement: '主色统一使用 #1677FF' }),
    clause('c2', { kind: 'font-size', value: 14, unit: 'px' }, { statement: '正文字号 14px' }),
    clause('c3', { kind: 'radius', value: 8, unit: 'px' }, { statement: '按钮圆角 8px' }),
  ]);
  const ir = irOf([
    node('n1', { type: 'button', name: '提交按钮', text: '提交', style: { fill: '#FF0000', fontSize: 12, radius: 4 } }),
  ]);
  const r = compareSpec(ir, sp);
  assert.equal(r.clauses, 3);
  assert.equal(r.auto, 3);
  assert.equal(r.pass, 0);
  assert.equal(r.fail, 3);
  assert.equal(r.manual, 0);
  assert.equal(r.autoRate, 1);
  assert.equal(r.items.length, 3);

  const colorItem = r.items.find((it) => it.ruleId === 'VS-12');
  assert.ok(colorItem, '应有 VS-12 颜色项');
  assert.equal(colorItem.status, 'fail');
  assert.equal(colorItem.verify, 'rule');
  assert.equal(colorItem.category, 'VS');
  assert.equal(colorItem.severity, 'high');
  assert.equal(colorItem.pageId, 'p1');
  assert.deepEqual(colorItem.nodeIds, ['n1']);
  assert.deepEqual(colorItem.bbox, { x: 10, y: 10, w: 100, h: 40 });
  assert.equal(colorItem.specRef.expected, '#1677FF');
  assert.equal(colorItem.specRef.actual, '#FF0000');
  assert.equal(colorItem.specRef.quote, '主色统一使用 #1677FF');
  assert.equal(colorItem.specRef.clauseId, 'c1');
  assert.ok(colorItem.detail.includes('提交按钮'));
  assert.ok(colorItem.detail.includes('#FF0000'));
  assert.ok(colorItem.suggestion.includes('#1677FF'));

  const fontItem = r.items.find((it) => it.ruleId === 'VS-13' && /字号/.test(it.title));
  assert.ok(fontItem, '应有字号 VS-13 项');
  assert.equal(fontItem.specRef.expected, '14px');
  assert.equal(fontItem.specRef.actual, '12px');
  assert.equal(fontItem.status, 'fail');
  assert.equal(fontItem.specRef.clauseId, 'c2');

  const radiusItem = r.items.find((it) => it.ruleId === 'VS-13' && /圆角/.test(it.title));
  assert.ok(radiusItem, '应有圆角 VS-13 项');
  assert.equal(radiusItem.specRef.expected, '8px');
  assert.equal(radiusItem.specRef.actual, '4px');
});

test('三态：自动条款缺少 IR 数据 → 转 manual（不静默）', () => {
  const sp = spec([
    clause('c1', { kind: 'font-size', value: 14, unit: 'px' }, { statement: '正文字号 14px' }),
    clause('c2', { kind: 'color', value: '#1677FF', unit: '' }, { statement: '主色 #1677FF' }),
  ]);
  // 节点没有任何样式 / 没有文字
  const ir = irOf([node('n1', { name: '容器', text: '', style: {} })]);
  const r = compareSpec(ir, sp);
  assert.equal(r.clauses, 2);
  assert.equal(r.auto, 0);
  assert.equal(r.pass, 0);
  assert.equal(r.fail, 0);
  assert.equal(r.manual, 2);
  assert.equal(r.manualByReason.missingData, 2);
  assert.equal(r.autoRate, 0);
  assert.equal(r.items.length, 2);
  assert.ok(r.items.every((it) => it.status === 'manual' && it.manualReason === 'missing-data'));
  // 无 IR 数据时颜色组是 pass（没有可检查颜色）还是 manual 取决于实现：空节点无颜色属性 → 无违规
  assert.ok(r.items.every((it) => it.ruleId === 'VS-12' || it.ruleId === 'VS-13'));
});

test('对比度：低于阈值 fail，阈值可由 thresholds 覆盖', () => {
  // #777777 在 #FFFFFF 上约 4.48:1
  const sp = spec([
    clause('c1', { kind: 'contrast', value: 4.5, unit: ':1' }, { statement: '正文对比度不低于 4.5:1' }),
  ]);
  const ir = irOf([
    node('n1', { type: 'text', name: '正文', text: '正文内容', style: { color: '#777777', fill: '#FFFFFF' } }),
  ]);
  const r = compareSpec(ir, sp);
  assert.equal(r.auto, 1);
  assert.equal(r.fail, 1);
  assert.equal(r.pass, 0);
  const it = r.items[0];
  assert.equal(it.ruleId, 'VS-13');
  assert.equal(it.status, 'fail');
  assert.match(it.title, /对比度/);
  assert.equal(it.specRef.expected, '4.5:1');
  assert.match(it.specRef.actual, /:1$/);

  // 规范条款给出更低阈值 3:1 时（条款阈值为准）应通过
  const sp3 = spec([
    clause('c1', { kind: 'contrast', value: 3, unit: ':1' }, { statement: '正文对比度不低于 3:1' }),
  ]);
  const r2 = compareSpec(ir, sp3);
  assert.equal(r2.auto, 1);
  assert.equal(r2.pass, 1);
  assert.equal(r2.fail, 0);
  assert.equal(r2.items.length, 0);

  // 高对比度通过
  const r3 = compareSpec(irOf([node('n2', { text: '正文', style: { color: '#000000', fill: '#FFFFFF' } })]), sp);
  assert.equal(r3.pass, 1);
  assert.equal(r3.fail, 0);

  // 条款未给阈值时回退到 thresholds.contrast.minRatio / contrastNormal
  const spNoVal = spec([
    clause('c1', { kind: 'contrast', value: undefined, unit: ':1' }, { statement: '正文对比度不低于阈值' }),
  ]);
  const r4 = compareSpec(ir, spNoVal);
  assert.equal(r4.fail, 1);
  assert.equal(r4.items[0].specRef.expected, '4.5:1');
  const r5 = compareSpec(ir, spNoVal, { thresholds: { contrast: { minRatio: 3 } } });
  assert.equal(r5.pass, 1);
  assert.equal(r5.fail, 0);
  const r6 = compareSpec(ir, spNoVal, { thresholds: { contrastNormal: 3 } });
  assert.equal(r6.pass, 1);
  assert.equal(r6.fail, 0);
});

test('冲突检测：同属性不同取值', () => {
  const sp = spec([
    clause('c1', { kind: 'font-size', value: 14, unit: 'px' }, { statement: '正文字号 14px' }),
    clause('c2', { kind: 'font-size', value: 16, unit: 'px' }, { statement: '正文字号 16px' }),
  ]);
  const r = compareSpec(irOf([node('n1', { text: '正文', style: { fontSize: 14 } })]), sp);
  assert.equal(r.conflicts.length, 1);
  const c = r.conflicts[0];
  assert.equal(c.kind, 'font-size');
  assert.equal(c.attribute, 'font-size.body');
  assert.equal(c.attributeLabel, '正文字号');
  assert.equal(c.clauses.length, 2);
  assert.ok(c.clauses.every(x => x.statement && x.id));
  assert.deepEqual(c.values, ['14px', '16px']);
  assert.deepEqual(c.clauseIds, ['c1', 'c2']);
  assert.ok(c.note.includes('14px'));
});

test('IR 健壮性：缺 pages/nodes/style 不崩溃，空规范返回零值', () => {
  const sp = spec([
    clause('c1', { kind: 'color', value: '#1677FF', unit: '' }, { statement: '主色 #1677FF' }),
    clause('c2', null, { statement: '界面应简洁', manualReason: 'subjective' }),
  ]);
  for (const badIr of [undefined, null, {}, { pages: null }, { pages: [null, { id: 'p1' }] }, { pages: [{ id: 'p1', nodes: [{ id: 'x' }, null] }] }]) {
    const r = compareSpec(badIr, sp);
    assert.equal(r.clauses, 2);
    assert.equal(r.manual >= 1, true);
    assert.ok(Array.isArray(r.items));
  }
  const empty = compareSpec(irOf([]), { clauses: [] });
  assert.deepEqual(empty, {
    total: 0, conflictCount: 0,
    clauses: 0, auto: 0, pass: 0, fail: 0, manual: 0,
    manualByReason: { subjective: 0, missingData: 0, parseLimited: 0 },
    autoRate: 0, items: [], conflicts: [],
    counts: { total: 0, judgeable: 0, pass: 0, fail: 0, manual: 0, conflict: 0, auto: 0, autoRate: 0 },
  });
  const noSpec = compareSpec(irOf([]), null);
  assert.equal(noSpec.clauses, 0);
  assert.equal(noSpec.items.length, 0);
  // 幂等：两次调用结果一致
  const a = compareSpec(irOf([node('n1', { style: { fill: '#FF0000' } })]), sp);
  const b = compareSpec(irOf([node('n1', { style: { fill: '#FF0000' } })]), sp);
  assert.deepEqual(a, b);
});

test('端到端：parseClauses(md) → compareSpec 使用真实条款', () => {
  const md = `## 色彩
- 主色统一使用 #1677FF。
## 字体
正文字号 14px。
## 交互
点击按钮后弹出确认弹窗。
界面应简洁清晰。
`;
  const { clauses } = parseClauses(md, { format: 'md' });
  const sp = { sourceFile: '规范.md', format: 'md', clauses };
  const ir = irOf([node('n1', { type: 'button', name: '提交', text: '提交', style: { fill: '#1677FF', fontSize: 14 } })]);
  const r = compareSpec(ir, sp);
  assert.equal(r.clauses, clauses.length);
  assert.equal(r.auto, 2);
  assert.equal(r.pass, 2);
  assert.equal(r.fail, 0);
  assert.equal(r.manual, r.clauses - 2);
  assert.equal(r.manualByReason.missingData >= 1, true);
  assert.equal(r.manualByReason.subjective >= 1, true);
  assert.equal(r.items.filter((it) => it.status === 'manual').length, r.manual);
  assert.equal(r.autoRate, Number((2 / r.clauses).toFixed(4)));
});

test('toHex 颜色归一', () => {
  assert.equal(toHex('#1677ff'), '#1677FF');
  assert.equal(toHex('rgb(22, 119, 255)'), '#1677FF');
  assert.equal(toHex('1px solid #D0D7DE'), '#D0D7DE');
  assert.equal(toHex('transparent'), null);
  assert.equal(toHex(''), null);
});


test('冲突单列不计三态：三态和=可判定条款数，冲突条款进入人工复核项', () => {
  const sp = spec([
    clause('c1', { kind: 'font-size', value: 14, unit: 'px' }, { statement: '正文字号 14px' }),
    clause('c2', { kind: 'font-size', value: 16, unit: 'px' }, { statement: '正文字号 16px' }),
    clause('c3', { kind: 'color', value: '#1677FF', unit: '' }, { statement: '主色 #1677FF' }),
    clause('c4', null, { statement: '界面应简洁', manualReason: 'subjective' }),
  ]);
  const r = compareSpec(irOf([node('n1', { text: '正文', style: { fontSize: 14, fill: '#1677FF' } })]), sp);
  assert.equal(r.total, 4);
  assert.equal(r.conflictCount, 2);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.clauses, r.pass + r.fail + r.manual);
  assert.equal(r.clauses, 2);
  assert.equal(r.pass, 1);
  assert.equal(r.manual, 1);
  const conflictItems = r.items.filter(it => it.manualReason === 'conflict');
  assert.equal(conflictItems.length, 2);
  assert.ok(conflictItems.every(it => it.conflict === true && it.meta.conflict));
});

test('正文与标题字号不同值不误报冲突', () => {
  const sp = spec([
    clause('c1', { kind: 'font-size', value: 14, unit: 'px' }, { statement: '正文字号 14px' }),
    clause('c2', { kind: 'font-size', value: 20, unit: 'px' }, { statement: '标题字号 20px' }),
  ]);
  const r = compareSpec(irOf([node('n1', { text: '正文', style: { fontSize: 14 } })]), sp);
  assert.deepEqual(r.conflicts, []);
  assert.equal(r.fail, 0);
});

test('多节点违规合并为一条明细：fail=明细数=失败条款数', () => {
  const sp = spec([clause('c1', { kind: 'color', value: '#1677FF', unit: '' }, { statement: '主色 #1677FF' })]);
  const ir = irOf([
    node('n1', { name: '按钮A', text: 'A', style: { fill: '#FF0000' } }),
    node('n2', { name: '按钮B', text: 'B', style: { fill: '#00FF00' } }),
  ]);
  const r = compareSpec(ir, sp);
  assert.equal(r.fail, 1);
  assert.equal(r.items.length, 1);
  assert.deepEqual(r.items[0].nodeIds.sort(), ['n1', 'n2']);
  assert.equal(r.items[0].meta.occurrences, 2);
});

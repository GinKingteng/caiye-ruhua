/**
 * issue 稳定 id / 去重 / 冲突消解 / 排序单测。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeIssue, issueId, defaultDedupeKey, normalizeConfidence,
  sortIssues, dedupeIssues, resolveConflicts, ensureStableIds, CONFLICT_CHAINS,
} from '../../index.mjs';

const mk = (over = {}) => makeIssue({
  ruleId: 'ST-01', severity: 'high', title: 't', detail: 'd',
  pageId: 'p1', nodeIds: ['n1'], dedupeKey: null, ...over,
});

test('CONFLICT_CHAINS 锁定：VS-04 > VS-03 > WD-02 > WD-01 与 WD-03 > CT-05', () => {
  assert.deepEqual(CONFLICT_CHAINS.map(c => [...c]), [
    ['VS-04', 'VS-03', 'WD-02', 'WD-01'],
    ['WD-03', 'CT-05'],
  ]);
});

test('issueId 与 dedupeKey 稳定：相同入参生成相同 id，不同入参不同 id', () => {
  const a = issueId({ ruleId: 'ST-01', pageId: 'p1', nodeIds: ['n2', 'n1'] });
  const b = issueId({ ruleId: 'ST-01', pageId: 'p1', nodeIds: ['n1', 'n2'] });
  assert.equal(a, b, 'nodeIds 顺序不影响 id');
  assert.match(a, /^iss_[0-9a-f]+$/);
  const c = issueId({ ruleId: 'ST-01', pageId: 'p2', nodeIds: ['n1', 'n2'] });
  assert.notEqual(a, c);
  assert.equal(defaultDedupeKey('ST-01', 'p1', ['n2', 'n1']), 'ST-01|p1|n1,n2');
  const i1 = mk();
  const i2 = mk();
  assert.equal(i1.id, i2.id);
  assert.equal(i1.dedupeKey, 'ST-01|p1|n1');
  assert.equal(i1.status, 'open');
  assert.equal(i1.verify, 'rule');
  assert.equal(i1.category, 'ST');
});

test('makeIssue 缺字段健壮：默认值补齐、confidence 归一为 high/medium/low', () => {
  const it = makeIssue({});
  assert.equal(it.ruleId, 'UNKNOWN');
  assert.equal(it.severity, 'medium');
  assert.equal(it.pageId, null);
  assert.deepEqual(it.nodeIds, []);
  assert.equal(it.bbox, null);
  assert.equal(it.evidence.verify, 'rule');
  assert.ok(['high', 'medium', 'low'].includes(it.confidence));
  assert.equal(normalizeConfidence(0.9), 'high');
  assert.equal(normalizeConfidence(0.7), 'medium');
  assert.equal(normalizeConfidence(0.2), 'low');
  assert.equal(normalizeConfidence('medium'), 'medium');
  assert.equal(normalizeConfidence(undefined, 'medium'), 'medium');
});

test('dedupeIssues 按 dedupeKey 去重且保留先出现的条目', () => {
  const first = mk({ title: 'first', dedupeKey: 'k|1' });
  const dup = mk({ title: 'second', dedupeKey: 'k|1' });
  const other = mk({ ruleId: 'ST-02', title: 'other', dedupeKey: 'k|2' });
  const out = dedupeIssues([first, dup, other]);
  assert.equal(out.length, 2);
  assert.ok(out.some(i => i.title === 'first'));
  assert.ok(!out.some(i => i.title === 'second'));
  assert.ok(out.some(i => i.title === 'other'));
});

test('交叉冲突消解：同页同节点集合只保留链上最高优先级规则（与输入顺序无关）', () => {
  const wd01 = mk({ ruleId: 'WD-01', severity: 'medium', dedupeKey: 'WD-01|p1|n1' });
  const wd02 = mk({ ruleId: 'WD-02', severity: 'high', dedupeKey: 'WD-02|p1|n1' });
  const vs03 = mk({ ruleId: 'VS-03', severity: 'medium', dedupeKey: 'VS-03|p1|n1' });
  const vs04 = mk({ ruleId: 'VS-04', severity: 'high', dedupeKey: 'VS-04|p1|n1' });
  const resolved = resolveConflicts([wd01, wd02, vs03, vs04]);
  assert.deepEqual(resolved.map(i => i.ruleId), ['VS-04']);

  const resolved2 = resolveConflicts([vs04, vs03, wd02, wd01]);
  assert.deepEqual(resolved2.map(i => i.ruleId), ['VS-04']);

  // 不同节点集合互不影响
  const otherNode = mk({ ruleId: 'WD-01', dedupeKey: 'WD-01|p1|n2', nodeIds: ['n2'] });
  const mixed = resolveConflicts([vs04, wd01, otherNode]);
  assert.deepEqual(mixed.map(i => i.ruleId).sort(), ['VS-04', 'WD-01']);

  // 不同页互不影响
  const otherPage = mk({ ruleId: 'WD-01', pageId: 'p2', dedupeKey: 'WD-01|p2|n1' });
  const mixed2 = resolveConflicts([vs03, otherPage]);
  assert.deepEqual(mixed2.map(i => i.ruleId).sort(), ['VS-03', 'WD-01']);
});

test('WD-03 优先于 CT-05（按钮空文本不被 CT-05 重复报出）', () => {
  const wd03 = mk({ ruleId: 'WD-03', severity: 'high', dedupeKey: 'WD-03|p1|n1' });
  const ct05 = mk({ ruleId: 'CT-05', severity: 'medium', dedupeKey: 'CT-05|p1|n1' });
  assert.deepEqual(resolveConflicts([ct05, wd03]).map(i => i.ruleId), ['WD-03']);
  assert.deepEqual(resolveConflicts([wd03, ct05]).map(i => i.ruleId), ['WD-03']);
});

test('sortIssues：severity → category(ST,WD,IX,VS,CT) → pageId → ruleId → nodeId → id', () => {
  const items = [
    mk({ ruleId: 'CT-01', severity: 'low', pageId: 'p2', nodeIds: ['n1'], dedupeKey: 'a' }),
    mk({ ruleId: 'ST-02', severity: 'medium', pageId: 'p1', nodeIds: [], dedupeKey: 'b' }),
    mk({ ruleId: 'WD-01', severity: 'high', pageId: 'p2', nodeIds: ['n2'], dedupeKey: 'c' }),
    mk({ ruleId: 'ST-01', severity: 'high', pageId: 'p2', nodeIds: ['n1'], dedupeKey: 'd' }),
    mk({ ruleId: 'ST-01', severity: 'high', pageId: 'p1', nodeIds: ['n9'], dedupeKey: 'e' }),
    mk({ ruleId: 'IX-01', severity: 'high', pageId: 'p1', nodeIds: ['n1'], dedupeKey: 'f' }),
  ];
  const out = sortIssues(items);
  assert.deepEqual(out.map(i => `${i.ruleId}|${i.pageId}`), [
    'ST-01|p1', 'ST-01|p2', 'WD-01|p2', 'IX-01|p1', 'ST-02|p1', 'CT-01|p2',
  ]);
});

test('ensureStableIds 兜底缺 id 并去重重复 id，顺序稳定', () => {
  const list = [
    { id: 'iss_x' }, { id: 'iss_x' }, { ruleId: 'ST-01' },
  ];
  const out = ensureStableIds(list);
  assert.equal(out[0].id, 'iss_x');
  assert.equal(out[1].id, 'iss_x_1');
  assert.match(out[2].id, /^iss_0002$/);
  assert.deepEqual(ensureStableIds(list).map(i => i.id), out.map(i => i.id));
});

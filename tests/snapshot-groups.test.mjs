import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSnapshotGroups, classifySnapshotCandidate, resolveSnapshotSelection,
  planSnapshotVolumes, normalizeVolumePolicy, snapshotOptionsHash, SNAPSHOT_KINDS,
} from '../lib/snapshot-groups.mjs';

function mk(id, label, extra = {}) {
  return { id, label, kind: 'action', group: '页面上的按钮 / 操作', steps: [{ label }], ...extra };
}
const TABS = [
  mk('s01', '总览', { kind: 'tab', group: '页签（切换后是不同内容）' }),
  mk('s02', '明细', { kind: 'tab', group: '页签（切换后是不同内容）' }),
  mk('s03', '日志', { kind: 'tab', group: '页签（切换后是不同内容）' }),
];
const ACTIONS = [
  mk('s04', '操作说明'), mk('s05', '设置'), mk('s06', '导出'),
  mk('s07', '高级筛选'), mk('s08', '搜索'), mk('s09', '重置'),
  mk('s10', '时间范围'), mk('s11', '阈值'), mk('s12', '模式切换'),
  mk('s13', '展开节点'), mk('s14', '折叠全部', { group: '「总览」里', steps: [{ label: '总览' }, { label: '折叠全部' }] }),
  mk('s15', '查看详情'), mk('s16', '删除'), mk('s17', '保存成功提示', { group: '「设置」里', steps: [{ label: '设置' }, { label: '保存成功提示' }] }),
  mk('s18', '新增记录'), mk('s19', '编辑'),
];

test('分类：页签/弹窗面板/筛选/参数/树形/详情/提示', () => {
  assert.equal(classifySnapshotCandidate({ kind: 'tab', label: '总览' }), 'tab');
  assert.equal(classifySnapshotCandidate({ label: '操作说明' }), 'dialog');
  assert.equal(classifySnapshotCandidate({ label: '设置' }), 'dialog');
  assert.equal(classifySnapshotCandidate({ label: '设置', group: '参数设置' }), 'params');
  assert.equal(classifySnapshotCandidate({ label: '导出' }), 'dialog');
  assert.equal(classifySnapshotCandidate({ label: '高级筛选' }), 'filter');
  assert.equal(classifySnapshotCandidate({ label: '搜索' }), 'filter');
  assert.equal(classifySnapshotCandidate({ label: '时间范围' }), 'params');
  assert.equal(classifySnapshotCandidate({ label: '模式切换' }), 'params');
  assert.equal(classifySnapshotCandidate({ label: '展开节点' }), 'tree');
  assert.equal(classifySnapshotCandidate({ label: '折叠全部' }), 'tree');
  assert.equal(classifySnapshotCandidate({ label: '查看详情' }), 'detail');
  assert.equal(classifySnapshotCandidate({ label: '提示' }), 'toast');
  assert.equal(classifySnapshotCandidate({ label: '保存成功提示' }), 'toast');
  assert.equal(classifySnapshotCandidate({ label: '打开弹窗' }), 'dialog');
});

test('分组：7 类、默认只挑 1–2 个代表、组和状态稳定', () => {
  const a = buildSnapshotGroups([...TABS, ...ACTIONS]);
  const b = buildSnapshotGroups([...TABS, ...ACTIONS]);
  assert.deepEqual(a.groups.map((g) => g.groupId), a.groups.map((g) => `g-${g.kind}`));
  assert.deepEqual(a.groups.map((g) => g.kind), SNAPSHOT_KINDS.map((k) => k.kind).filter((k) => a.countsByKind[k]));
  assert.equal(a.candidateCount, 19);
  assert.deepEqual(a.groups, b.groups);
  assert.deepEqual(a.defaultSelection, b.defaultSelection);
  for (const g of a.groups) {
    const reps = g.states.filter((s) => s.defaultSelected);
    // 页签是整页切换：默认全选（全部页签都要有对应页，点任何一个才能跳）；其余类别仍只挑 1–2 个代表。
    assert.ok(g.kind === 'tab' ? reps.length === g.states.length : (reps.length >= 1 && reps.length <= 2), `${g.kind} 默认代表应${g.kind === 'tab' ? '为全部页签' : '为 1–2 个'}`);
    assert.equal(g.defaultSelectedCount, reps.length);
    assert.equal(g.stateCount, g.states.length);
  }
  // 页签默认全选（整页切换要互相跳），不按分数跳
  const allTabs = a.groups.find((g) => g.kind === 'tab').states.map((s) => s.stateId);
  assert.deepEqual(a.groups.find((g) => g.kind === 'tab').states.filter((s) => s.defaultSelected).map((s) => s.stateId), allTabs);
  // 默认代表不挑删除/重置/保存/导出这类破坏性或动作型？至少不挑删除/重置
  const repIds = new Set(a.defaultSelection.stateIds);
  assert.equal(repIds.has('s16'), false, '删除不应成为默认代表');
  assert.equal(repIds.has('s09'), false, '重置不应成为默认代表');
  assert.ok(repIds.size < 19, '默认不应平铺全选');
  // 每个分类默认至多 2 个（页签类默认全选）
  assert.ok(a.defaultSelection.stateIds.length <= (a.groups.length - 1) * 2 + allTabs.length);
});

test('选择解析：默认 / 仅页签 / 指定类别 / 指定状态 / 空选择', () => {
  const b = buildSnapshotGroups([...TABS, ...ACTIONS]);
  const g = b.groups;
  assert.deepEqual(resolveSnapshotSelection(g, undefined).stateIds, b.defaultSelection.stateIds);
  assert.deepEqual(resolveSnapshotSelection(g, { onlyTabs: true }).stateIds, ['s01', 's02', 's03']);
  assert.deepEqual(resolveSnapshotSelection(g, { selectedStateIds: ['s07', 's10', 's07', 'nope'] }).stateIds, ['s07', 's10']);
  assert.deepEqual(resolveSnapshotSelection(g, { selectedStateIds: [] }).stateIds, []);
  const dialogs = g.find((x) => x.kind === 'dialog');
  assert.deepEqual(resolveSnapshotSelection(g, { selectedGroupIds: ['g-dialog'] }).stateIds, dialogs.states.map((s) => s.stateId));
  assert.deepEqual(resolveSnapshotSelection(g, { selectedGroupIds: [] }).stateIds, []);
  const r = resolveSnapshotSelection(g, { selectedStateIds: ['s07', 'bad'] });
  assert.deepEqual(r.unknownIds, ['bad']);
});

test('optionsHash：参数/选择/rpVersion 任一变化都换 hash，顺序无关', () => {
  const base = { sourceSha256: 'a'.repeat(64), rpVersion: 11, stateIds: ['s07', 's10'], selectionMode: 'stateIds' };
  const h1 = snapshotOptionsHash(base);
  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.equal(h1, snapshotOptionsHash({ ...base, stateIds: ['s10', 's07'] }));
  assert.equal(h1, snapshotOptionsHash({ ...base, stateIds: ['s10', 's07', 's10'] }));
  assert.notEqual(h1, snapshotOptionsHash({ ...base, rpVersion: 9 }));
  assert.notEqual(h1, snapshotOptionsHash({ ...base, stateIds: ['s07'] }));
  assert.notEqual(h1, snapshotOptionsHash({ ...base, selectionMode: 'default' }));
  assert.notEqual(h1, snapshotOptionsHash({ ...base, volumePolicy: { maxStatePagesPerVolume: 8 } }));
  assert.notEqual(h1, snapshotOptionsHash({ ...base, sourceSha256: 'b'.repeat(64) }));
  assert.equal(snapshotOptionsHash({ ...base, volumePolicy: { maxStatePagesPerVolume: 12 } }), snapshotOptionsHash({ ...base, volumePolicy: { maxStatePagesPerVolume: 12 } }));
});

test('分卷：按类别打包、不拆组、首页不计入状态页、阈值可覆盖', () => {
  const b = buildSnapshotGroups([...TABS, ...ACTIONS]);
  const allIds = b.groups.flatMap((g) => g.states.map((s) => s.stateId));
  const policy = { maxStatePagesPerVolume: 5, maxEstNodesPerVolume: 100000, estNodesPerState: 100 };
  const plan = planSnapshotVolumes({ groups: b.groups, selectedStateIds: allIds, volumePolicy: policy });
  assert.equal(plan.totalStatePages, allIds.length);
  assert.equal(plan.homePages, plan.volumeCount);
  assert.equal(plan.totalPages, allIds.length + plan.volumeCount);
  let next = 0;
  for (const v of plan.volumes) {
    assert.equal(v.part, ++next);
    assert.equal(v.pageCount, v.stateCount + 1);
    assert.ok(v.stateCount <= 5, '每卷状态页不应超过上限');
    assert.ok(v.stateCount >= 1);
    const sum = v.groups.reduce((n, g) => n + g.stateCount, 0);
    assert.equal(sum, v.stateCount);
    assert.equal(v.estNodes, v.stateCount * 100);
  }
  // 同一类不拆到两卷
  const seen = new Set();
  for (const v of plan.volumes) for (const g of v.groups) {
    assert.equal(seen.has(g.groupId), false, `类别 ${g.groupId} 被拆到多卷`);
    seen.add(g.groupId);
  }
  assert.ok(plan.volumeCount > 1);
  // 节点估算阈值也能触发分卷
  const p2 = planSnapshotVolumes({ groups: b.groups, selectedStateIds: allIds, volumePolicy: { maxStatePagesPerVolume: 100, maxEstNodesPerVolume: 1000, estNodesPerState: 250 } });
  assert.ok(p2.volumeCount > 1);
  for (const v of p2.volumes) assert.ok(v.estNodes <= 1000 || v.groups.length === 1);
  // 单组超过单卷上限：独占一卷 + warning（同属「弹窗/面板」的 3 个状态，上限 1）
  const dialogs = b.groups.find((g) => g.kind === 'dialog').states.map((s) => s.stateId);
  assert.ok(dialogs.length >= 2);
  const p3 = planSnapshotVolumes({ groups: b.groups, selectedStateIds: dialogs, volumePolicy: { maxStatePagesPerVolume: 1, maxEstNodesPerVolume: 100000 } });
  assert.equal(p3.volumeCount, 1);
  assert.equal(p3.volumes[0].groups.length, 1);
  assert.ok(p3.warnings.length >= 1);
  assert.ok(p3.volumes.every((v) => v.warnings && v.warnings.length >= 1));
});

test('默认选择可以正常分卷；空选择生成 0 卷', () => {
  const b = buildSnapshotGroups([...TABS, ...ACTIONS]);
  const p = planSnapshotVolumes({ groups: b.groups, selectedStateIds: b.defaultSelection.stateIds, volumePolicy: { maxStatePagesPerVolume: 24 } });
  assert.equal(p.totalStatePages, b.defaultSelection.stateIds.length);
  assert.ok(p.volumeCount >= 1);
  const empty = planSnapshotVolumes({ groups: b.groups, selectedStateIds: [], volumePolicy: {} });
  assert.equal(empty.volumeCount, 0);
  assert.equal(empty.totalPages, 0);
});

test('policy 规范化：非法值回退，合法值保留', () => {
  assert.deepEqual(normalizeVolumePolicy({ maxStatePagesPerVolume: 8, estNodesPerState: 300, maxEstNodesPerVolume: 9000 }), {
    policyVersion: 'snap-vol-v1', maxStatePagesPerVolume: 8, estNodesPerState: 300, maxEstNodesPerVolume: 9000,
  });
  const d = normalizeVolumePolicy({});
  assert.ok(d.maxStatePagesPerVolume >= 1);
  assert.equal(normalizeVolumePolicy({ maxStatePagesPerVolume: 'x' }).maxStatePagesPerVolume, d.maxStatePagesPerVolume);
  assert.equal(normalizeVolumePolicy({ maxStatePagesPerVolume: 0 }).maxStatePagesPerVolume, d.maxStatePagesPerVolume);
});

test('悬停 / 输入画面：独立归类，默认不自动勾选，显式或按类别可选', () => {
  const cands = [
    mk('h01', '悬停 · 订单管理', { kind: 'hover', trigger: 'hover', steps: [{ action: 'hover', selector: '#nav-order', label: '订单管理' }] }),
    mk('h02', '悬停 · 更多', { kind: 'hover', trigger: 'hover', steps: [{ action: 'hover', selector: '#js-more', label: '更多' }] }),
    mk('i01', '聚焦 · 搜索框', { kind: 'input', trigger: 'focus', steps: [{ action: 'focus', selector: '#kw', label: '搜索框' }] }),
    mk('i02', '输入后 · 搜索框', { kind: 'input', trigger: 'input', exampleText: 'test', steps: [{ action: 'input', selector: '#kw', label: '搜索框', text: 'test' }] }),
    mk('a01', '打开说明'),
  ];
  assert.equal(classifySnapshotCandidate(cands[0]), 'hover');
  assert.equal(classifySnapshotCandidate(cands[2]), 'input');
  const b = buildSnapshotGroups(cands);
  const hg = b.groups.find((g) => g.kind === 'hover');
  const ig = b.groups.find((g) => g.kind === 'input');
  assert.ok(hg && ig, '应有 hover 与 input 分组，不能落进 detail');
  assert.equal(hg.label, '悬停显示');
  assert.match(hg.desc, /默认不勾选/);
  assert.match(ig.desc, /默认不勾选/);
  assert.equal(hg.defaultSelectedCount, 0, '悬停画面默认不自动勾选');
  assert.equal(ig.defaultSelectedCount, 0, '输入/聚焦画面默认不自动勾选');
  assert.ok(hg.states.every((s) => s.defaultSelected === false));
  assert.ok(ig.states.every((s) => s.defaultSelected === false));
  const def = resolveSnapshotSelection(b.groups, undefined);
  assert.ok(!def.stateIds.includes('h01') && !def.stateIds.includes('i01') && !def.stateIds.includes('i02'));
  assert.ok(def.stateIds.includes('a01'), '旧类别的默认代表不受影响');
  // 类别全选 / 显式勾选可以纳入
  assert.deepEqual(resolveSnapshotSelection(b.groups, { selectedGroupIds: ['g-hover'] }).stateIds, ['h01', 'h02']);
  assert.deepEqual(resolveSnapshotSelection(b.groups, { selectedGroupIds: ['g-input'] }).stateIds, ['i01', 'i02']);
  assert.deepEqual(resolveSnapshotSelection(b.groups, { selectedStateIds: ['h01', 'i02'] }).stateIds, ['h01', 'i02']);
  // trigger / exampleText / 步骤 action 保留
  const s = ig.states.find((x) => x.stateId === 'i02');
  assert.equal(s.trigger, 'input');
  assert.equal(s.exampleText, 'test');
  assert.equal(s.steps[0].action, 'input');
  assert.equal(hg.states[0].steps[0].action, 'hover');
  // 分卷：显式勾选的新画面也按组打包、首页不计入状态页
  const p = planSnapshotVolumes({ groups: b.groups, selectedStateIds: ['h01', 'i01', 'i02'], volumePolicy: { maxStatePagesPerVolume: 24 } });
  assert.equal(p.totalStatePages, 3);
  assert.equal(p.totalPages, 4);
  assert.deepEqual(p.volumes[0].stateIds, ['h01', 'i01', 'i02']);
});

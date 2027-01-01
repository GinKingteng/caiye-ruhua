// R-03（2027-01-01）：u7 动作治理——「列表项整组显隐」折叠。
// 筛选把卡片每个子控件单独 show/hide（每卡 18 节点 × 40 个按钮 = 22k 动作）时，
// 把卡片包成单状态 dynamic-panel：块内对子树节点的 show/hide → 对面板 1 条（去重）；move 卡片根 → move 面板；
// set-text 等指向子树节点 → panel/s1/节点。判据：子树全部节点被整组同向同属性 show/hide；
// 且同父下 ≥2 个满足条件的兄弟（列表项成组）才折叠——孤立的单个容器（如表单）不折。
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyVisibilityGroups } from '../vendor/zee-rp/scripts/html-import.mjs';

const mkCard = (n) => ({ id: `card${n}`, type: 'box', layout: 'stack', x: 164, y: 100 + (n - 1) * 244, w: 1100, h: 180, name: `卡片-岗位${n}`, children: [
  { id: `t${n}1`, type: 'label', text: '标题', x: 10, y: 10, w: 100, h: 20 },
  { id: `t${n}2`, type: 'label', text: '城市', x: 10, y: 40, w: 100, h: 20 },
  { id: `t${n}3`, type: 'label', text: '薪资', x: 10, y: 70, w: 100, h: 20 },
] });
const showAll = () => [
  { type: 'show', target: 'card1' }, { type: 'show', target: 't11' }, { type: 'show', target: 't12' }, { type: 'show', target: 't13' },
  { type: 'show', target: 'card2' }, { type: 'show', target: 't21' }, { type: 'show', target: 't22' }, { type: 'show', target: 't23' },
];
const hideAll = () => showAll().map((a) => ({ ...a, type: 'hide' }));
const mkState = (clickShow, clickHide) => {
  const btn1 = { id: 'btnShow', type: 'button', name: '全部', x: 0, y: 0, w: 60, h: 30, on: { click: clickShow } };
  const btn2 = { id: 'btnHide', type: 'button', name: '北京', x: 70, y: 0, w: 60, h: 30, on: { click: clickHide } };
  const root = { id: 'root', type: 'box', w: 1440, h: 900, children: [btn1, btn2, mkCard(1), mkCard(2)] };
  return { rootNode: root, pageOn: { keyup: { cases: [{ when: { fn: 'keyPressed' }, actions: showAll() }] } } };
};

test('整组同向 show/hide 的两张卡片折叠成单状态 dynamic-panel，动作收敛并对齐面板', () => {
  const st = mkState([...showAll(), { type: 'move', target: 'card1', mode: 'location', x: 164, y: { variable: 'f_pos' }, duration: 0 }, { type: 'set-text', target: 't11', text: 'X' }], hideAll());
  const n = applyVisibilityGroups(st);
  assert.equal(n, 2, '应折叠 2 张卡片');
  const root = st.rootNode;
  const panels = root.children.filter((c) => c.type === 'dynamic-panel');
  assert.equal(panels.length, 2);
  const panel = panels.find((p) => p.id === 'grp_card1');
  assert.ok(panel, '应有 grp_card1');
  assert.deepEqual([panel.x, panel.y, panel.w, panel.h], [164, 100, 1100, 180], '面板位置/尺寸=原卡片');
  assert.equal(panel.hidden, undefined, '原卡片可见 → 面板初始可见');
  const inner = panel.states[0].root.children[0];
  assert.equal(inner.id, 'card1', '状态内容根仍是原卡片');
  assert.deepEqual([inner.x, inner.y], [0, 0], '卡片在面板内归一到 (0,0)');
  const b1 = root.children.find((c) => c.id === 'btnShow');
  assert.equal(b1.on.click.length, 4, '8 条 show + move + set-text → show 两面板 2 条 + move 1 条 + set-text(路径) 1 条，实际：' + JSON.stringify(b1.on.click).slice(0, 260));
  assert.deepEqual(b1.on.click[0], { type: 'show', target: 'grp_card1' });
  assert.deepEqual(b1.on.click[1], { type: 'show', target: 'grp_card2' });
  assert.ok(b1.on.click.some((a) => a.type === 'move' && a.target === 'grp_card1'), 'move 卡片根 → move 面板');
  assert.ok(b1.on.click.some((a) => a.type === 'set-text' && a.target === 'grp_card1/s1/t11'), 'set-text 指向子树节点 → 面板/s1/节点（box 不占 scope 段）');
  const b2 = root.children.find((c) => c.id === 'btnHide');
  assert.equal(b2.on.click.length, 2, '整组 hide 收敛为面板各 1 条');
  assert.ok(b2.on.click.every((a) => a.type === 'hide' && /^grp_card\d$/.test(a.target)));
  const pg = st.pageOn.keyup.cases[0].actions;
  assert.equal(pg.length, 2, '页面级 pageOn 的整组 show 同样收敛为 2 条');
});

test('块内只动部分子节点（非整组）→ 不折叠，动作保持原样', () => {
  const partial = [{ type: 'show', target: 'card1' }, { type: 'show', target: 't11' }, { type: 'show', target: 't12' }];
  const st = mkState(partial, hideAll());
  const n = applyVisibilityGroups(st);
  assert.equal(n, 0, '部分 show 不属于整组，不能折叠');
  assert.equal(st.rootNode.children.filter((c) => c.type === 'dynamic-panel').length, 0);
  assert.equal(st.rootNode.children.find((c) => c.id === 'btnShow').on.click.length, 3);
});

test('块内同组既 show 又 hide（混向）→ 不折叠', () => {
  const mixed = [...showAll(), { type: 'hide', target: 't12' }, { type: 'hide', target: 't22' }];
  const st = mkState(mixed, hideAll());
  const n = applyVisibilityGroups(st);
  assert.equal(n, 0, '同块混向操作整组，不能折叠');
});

test('孤立的单个整组容器（同父只有 1 个）→ 不折叠（表单等）', () => {
  const st = mkState(showAll(), hideAll());
  st.rootNode.children.pop();
  const n = applyVisibilityGroups(st);
  assert.equal(n, 0, '同父只有 1 个候选（孤立容器）不折叠');
  assert.equal(st.rootNode.children.filter((c) => c.type === 'dynamic-panel').length, 0);
});

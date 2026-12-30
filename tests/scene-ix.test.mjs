// M1：按操作还原「交互版」——已采集的 hover / focus / input 状态写成 Axure 原生交互。
// 纯函数单测（rp1 文本树解析、新增目标定位、base 页补块 hidden、事件注入、无把握 warning）
// + 默认关不变 / 前端选项存在且默认不勾 / i18n 词典 / optionsHash 参与。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRp1, applySceneInteractions, sceneIxEnabled } from '../lib/scene-ix.mjs';
import { snapshotOptionsHash } from '../lib/snapshot-groups.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEAD = `rp/1 target=9 name="t" domain=web theme=enterprise-light\npalette:\n  $text = #374151\n`;

const HOVER_BASE = HEAD + `page #page_1 [800x600] name="01 初始页面"
  box #root [800x600] x=0 y=0 layout=stack name="页面"
    box #nav [420x66] x=24 y=24 layout=stack name="导航"
      label #js-more-label [39x20] "更多" x=217 y=23 name="更多"
`;

const HOVER_STATE = HEAD + `page #page_1 [800x600] name="悬停 · 订单管理"
  box #root [800x600] x=0 y=0 layout=stack name="页面"
    box #nav [420x66] x=24 y=24 layout=stack name="导航"
      box #nav-order [80x40] x=17 y=13 layout=stack name="区块 3"
        box #sub-order [184x122] x=0 y=44 layout=stack name="列表 1" fill=#FFFFFF
          label #html_label_2 [179x36] "订单列表" x=7 y=7 name="订单列表"
        label #html_label_3 [65x20] "订单管理" x=12 y=10 name="订单管理"
      label #js-more-label [39x20] "更多" x=217 y=23 name="更多"
`;

const FOCUS_BASE = HEAD + `page #page_1 [800x600] name="01 初始页面"
  box #root [800x600] x=0 y=0 layout=stack name="页面"
    box #kw-field [360x62] x=28 y=116 layout=stack name="区块 3"
      label #html_label_2 [369x20] "搜索框" x=0 y=0 name="搜索框"
      input #kw [360x36] x=0 y=26 name="输入框" fill=#FFFFFF
`;

const FOCUS_STATE = HEAD + `page #page_1 [800x600] name="聚焦 · 搜索框"
  box #root [800x600] x=0 y=0 layout=stack name="页面"
    box #kw-field [360x148] x=28 y=116 layout=stack name="区块 3"
      label #html_label_2 [369x20] "搜索框" x=0 y=0 name="搜索框"
      input #kw [360x36] x=0 y=26 name="输入框" fill=#FFFFFF
      box #suggest [360x78] x=0 y=70 layout=stack name="列表"
        label #html_label_5 [179x36] "热门搜索：订单" x=7 y=7 name="热门搜索：订单"
`;

const INPUT_BASE = HEAD + `page #page_1 [800x600] name="01 初始页面"
  box #root [800x600] x=0 y=0 layout=stack name="页面"
    box #code-field [360x62] x=28 y=200 layout=stack name="区块 4"
      label #html_label_3 [369x20] "数量" x=0 y=0 name="数量"
      input #code [360x36] x=0 y=26 name="输入框 2" fill=#FFFFFF
`;

const INPUT_STATE = HEAD + `page #page_1 [800x600] name="输入后 · 数量"
  box #root [800x600] x=0 y=0 layout=stack name="页面"
    box #code-field [360x148] x=28 y=200 layout=stack name="区块 4"
      label #html_label_3 [369x20] "数量" x=0 y=0 name="数量"
      input #code [360x36] x=0 y=26 name="输入框 2" fill=#FFFFFF
      label #code-tip [369x38] "请输入 6 位以上内容" x=0 y=70 name="请输入 6 位以上内"
`;

test('parseRp1：解析页面、节点树、父子关系与 id 索引', () => {
  const p = parseRp1(HOVER_STATE);
  assert.equal(p.pages.length, 1);
  const pg = p.pages[0];
  assert.equal(pg.pageNo, 1);
  assert.ok(pg.byId.has('root') && pg.byId.has('nav') && pg.byId.has('nav-order') && pg.byId.has('sub-order'));
  const sub = pg.byId.get('sub-order');
  assert.equal(sub.parent.id, 'nav-order');
  const navOrder = pg.byId.get('nav-order');
  assert.equal(navOrder.parent.id, 'nav');
  const nav = pg.byId.get('nav');
  assert.deepEqual(nav.children.map(c => c.id), ['nav-order', 'js-more-label']);
  assert.equal(navOrder.endLine - navOrder.line, 4, 'nav-order 子树 4 行（含自身：nav-order、sub-order、2 个 label）');
});

test('sceneIxEnabled：只有显式 ix:true 开启，默认关', () => {
  assert.equal(sceneIxEnabled(undefined), false);
  assert.equal(sceneIxEnabled({}), false);
  assert.equal(sceneIxEnabled({ ix: false }), false);
  assert.equal(sceneIxEnabled({ ix: 'true' }), false, '非布尔 true 不当作开启');
  assert.equal(sceneIxEnabled({ ix: true }), true);
});

test('hover：初始页没有触发元素 → 从悬停状态页补入触发块；目标初始隐藏；mouseover 显示 / mouseout 隐藏', () => {
  const st = { key: 's05', label: '悬停 · 订单管理', kind: 'hover', trigger: 'hover', triggerId: 'nav-order', steps: [{ action: 'hover', selector: 'body:nth-of-type(1) > div:nth-of-type(1)', label: '订单管理' }], rp1Text: HOVER_STATE };
  const res = applySceneInteractions({ baseRp1Text: HOVER_BASE, states: [st] });
  assert.deepEqual(res.warnings, []);
  assert.equal(res.applied, 1);
  assert.equal(res.interactions.length, 1);
  const ix = res.interactions[0];
  assert.equal(ix.kind, 'hover');
  assert.equal(ix.triggerId, 'nav-order');
  assert.deepEqual(ix.events.map(e => e.event), ['mouseover', 'mouseout']);
  assert.deepEqual(ix.events[0].actions, [{ type: 'show', target: 'sub-order' }]);
  assert.deepEqual(ix.events[1].actions, [{ type: 'hide', target: 'sub-order' }]);
  const p = parseRp1(res.text);
  const pg = p.pages[0];
  assert.ok(pg.byId.has('nav-order') && pg.byId.has('sub-order'), '初始页应补入触发块与目标块');
  assert.equal(pg.byId.get('nav-order').parent.id, 'nav');
  assert.match(pg.lines ? '' : '', /^$/); // noop
  const text = res.text;
  assert.match(text, /box #nav-order \[80x40\]/);
  assert.match(text, /box #sub-order \[184x122\][^\n]*hidden=true/, '目标下拉初始应隐藏');
  assert.match(text, /\+on\.mouseover:\n\s+show target=sub-order/);
  assert.match(text, /\+on\.mouseout:\n\s+hide target=sub-order/);
  // 插入位置：state 里 nav-order 在 js-more-label 之前，初始页也应插在它前面
  const lines = text.split('\n');
  const iNav = lines.findIndex(l => /#nav-order/.test(l));
  const iMore = lines.findIndex(l => /#js-more-label/.test(l));
  assert.ok(iNav >= 0 && iNav < iMore, '插入顺序应与状态页一致（订单管理在 更多 之前）');
});

test('hover：冲突的内部 id 自动改名且不改变外部引用', () => {
  const base = HOVER_BASE.replace('label #js-more-label', 'label #html_label_2 [39x20] "更多" x=0 y=0 name="更多"\n      label #js-more-label');
  const res = applySceneInteractions({ baseRp1Text: base, states: [{ key: 's05', label: '悬停 · 订单管理', kind: 'hover', triggerId: 'nav-order', steps: [{ action: 'hover', selector: '#x', label: '订单管理' }], rp1Text: HOVER_STATE }] });
  assert.deepEqual(res.warnings, []);
  const p = parseRp1(res.text);
  const ids = p.pages[0].nodes.map(n => n.id);
  assert.equal(ids.filter(x => x === 'html_label_2').length, 1, 'base 原有 html_label_2 保持唯一');
  assert.ok(ids.includes('ix_html_label_2'), '新增块里冲突的 id 改为 ix_ 前缀');
  assert.ok(ids.includes('sub-order'), '目标业务 id 不冲突时保留原名');
});

test('focus：初始页已有输入框 → focus 显示 / blur 隐藏建议框（目标初始隐藏）', () => {
  const st = { key: 's08', label: '聚焦 · 搜索框', kind: 'input', trigger: 'focus', triggerId: 'kw', steps: [{ action: 'focus', selector: 'body:nth-of-type(1) > div:nth-of-type(1) > input:nth-of-type(1)', label: '搜索框' }], rp1Text: FOCUS_STATE };
  const res = applySceneInteractions({ baseRp1Text: FOCUS_BASE, states: [st] });
  assert.deepEqual(res.warnings, []);
  assert.equal(res.applied, 1);
  const ix = res.interactions[0];
  assert.deepEqual(ix.events.map(e => e.event), ['focus', 'blur']);
  assert.deepEqual(ix.events[0].actions, [{ type: 'show', target: 'suggest' }]);
  assert.deepEqual(ix.events[1].actions, [{ type: 'hide', target: 'suggest' }]);
  assert.match(res.text, /box #suggest \[360x78\][^\n]*hidden=true/);
  assert.match(res.text, /\+on\.focus:\n\s+show target=suggest/);
  assert.match(res.text, /\+on\.blur:\n\s+hide target=suggest/);
  // 初始页自身原有的 #kw 样式不被聚焦状态的固化样式污染
  assert.ok(!/input #kw \[360x36\][^\n]*#1A56DB/.test(res.text), '初始页输入框不应被聚焦态样式覆盖');
  // suggest 插在 #kw-field 末尾
  const lines = res.text.split('\n');
  const iKwField = lines.findIndex(l => /box #kw-field/.test(l));
  const iSuggest = lines.findIndex(l => /#suggest/.test(l));
  assert.ok(iSuggest > iKwField);
});

test('input：输入后出现提示 → change 显示目标（目标初始隐藏）', () => {
  const st = { key: 's10', label: '输入后 · 数量', kind: 'input', trigger: 'input', exampleText: '12', triggerId: 'code', steps: [{ action: 'input', selector: 'body:nth-of-type(1) > div:nth-of-type(1) > input:nth-of-type(1)', label: '数量', text: '12' }], rp1Text: INPUT_STATE };
  const res = applySceneInteractions({ baseRp1Text: INPUT_BASE, states: [st] });
  assert.deepEqual(res.warnings, []);
  assert.equal(res.applied, 1);
  const ix = res.interactions[0];
  assert.deepEqual(ix.events.map(e => e.event), ['change']);
  assert.deepEqual(ix.events[0].actions, [{ type: 'show', target: 'code-tip' }]);
  assert.match(res.text, /label #code-tip \[369x38\][^\n]*hidden=true/);
  assert.match(res.text, /\+on\.change:\n\s+show target=code-tip/);
});

test('focus + input 两个状态共用一个触发元素：去重插入目标、分别补 focus/blur 与 change', () => {
  const stF = { key: 's08', label: '聚焦 · 搜索框', kind: 'input', trigger: 'focus', triggerId: 'kw', steps: [{ action: 'focus', selector: '#kw', label: '搜索框' }], rp1Text: FOCUS_STATE };
  const stI = { key: 's09', label: '输入后 · 搜索框', kind: 'input', trigger: 'input', triggerId: 'kw', steps: [{ action: 'input', selector: '#kw', label: '搜索框', text: 'test' }], rp1Text: FOCUS_STATE };
  const res = applySceneInteractions({ baseRp1Text: FOCUS_BASE, states: [stF, stI] });
  assert.deepEqual(res.warnings, []);
  assert.equal(res.applied, 2);
  const p = parseRp1(res.text);
  assert.equal(p.pages[0].nodes.filter(n => n.id === 'suggest').length, 1, '目标只插入一次');
  assert.match(res.text, /\+on\.focus:\n\s+show target=suggest/);
  assert.match(res.text, /\+on\.blur:\n\s+hide target=suggest/);
  assert.match(res.text, /\+on\.change:\n\s+show target=suggest/);
});

test('无把握场景：找不到触发元素稳定 id / 只有样式变化 → 保留画面页并给出 warning（不静默失败）', () => {
  const noId = applySceneInteractions({ baseRp1Text: HOVER_BASE, states: [{ key: 's05', label: '悬停 · 订单管理', kind: 'hover', triggerId: '', steps: [{ action: 'hover', selector: 'body:nth-of-type(1) > div:nth-of-type(1)', label: '订单管理' }], rp1Text: HOVER_STATE }] });
  assert.equal(noId.applied, 0);
  assert.equal(noId.text, HOVER_BASE, '降级时初始页原样保留');
  assert.equal(noId.warnings.length, 1);
  assert.match(noId.warnings[0], /交互版/);
  assert.match(noId.warnings[0], /保留画面页/);
  // 聚焦只有边框变色（state 与 base 的 id 相同，没有可显隐目标）
  const styleOnly = applySceneInteractions({ baseRp1Text: FOCUS_BASE, states: [{ key: 's08', label: '聚焦 · 搜索框', kind: 'input', trigger: 'focus', triggerId: 'kw', steps: [{ action: 'focus', selector: '#kw', label: '搜索框' }], rp1Text: FOCUS_BASE }] });
  assert.equal(styleOnly.applied, 0);
  assert.equal(styleOnly.text, FOCUS_BASE);
  assert.match(styleOnly.warnings[0], /保留画面页/);
});

test('optionsHash：ix 参与哈希（开/关不会互相复用产物），默认关哈希不变', () => {
  const base = { sourceSha256: 'abc', rpVersion: 11, selectionMode: 'stateIds', stateIds: ['s05'], layout: 'collection' };
  const off = snapshotOptionsHash(base);
  const offExplicit = snapshotOptionsHash({ ...base, ix: false });
  const on = snapshotOptionsHash({ ...base, ix: true });
  assert.equal(off, offExplicit, '默认关（不传 ix）与 ix:false 哈希一致 → 老任务幂等复用不受影响');
  assert.notEqual(off, on, '开交互版生成不同产物组');
});

test('前端：按操作还原页有交互版选项、默认不勾、生成时传 options.ix；i18n 词典有英文', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public', 'scene.js'), 'utf8');
  assert.match(js, /data-r="ix"/, 'scene.js 必须有交互版选项控件');
  assert.ok(!/data-r="ix"[^>]*\bchecked\b/.test(js), '交互版选项默认不能勾选');
  assert.match(js, /st\.ix \? \{ ix: true \} : \{\}/, '开启时才在生成提交里带 options.ix:true');
  assert.match(js, /ix:\s*false/, 'st 默认关（ix:false）与复位为 false');
  assert.match(js, /st\.ix = !!ixToggle\.checked/, '勾选交互版选项要写入状态');
  const m0 = fs.readFileSync(path.join(ROOT, 'public', 'm0.js'), 'utf8');
  assert.match(m0, /ixNotes/, '结果页头部要直接显示交互版的降级提示（不只藏在 tooltip）');
  assert.match(m0, /ixOn \? L\(' \u00b7 交互版', ' \u00b7 Interactive'\) : ''/, '结果页头部要标出「交互版」');
  const dict = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'i18n', 'en-US.json'), 'utf8'));
  const flat = JSON.stringify(dict);
  assert.match(flat, /interactive/i, 'en-US.json 应有交互版英文文案');
  assert.match(flat, /悬停|聚焦|输入/);
});

test('夹具 expectation 文件存在且标注了源意图', () => {
  for (const f of ['hover-ix', 'focus-ix', 'input-ix']) {
    const html = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', f + '.html'), 'utf8');
    assert.match(html, /expect-source-intent/, f + ' 必须在 HTML 里标注源意图');
    const exp = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', f + '.expect.json'), 'utf8'));
    assert.ok(Array.isArray(exp.intent) && exp.intent.length >= 1, f + ' expect 必须有 intent');
    assert.ok(exp.expect && Array.isArray(exp.expect.ixEvents) && exp.expect.ixEvents.length >= 1);
  }
});

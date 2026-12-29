// 悬停 / 聚焦 / 输入画面捕获：分类与默认策略 + 伪类视觉固化（无脚本重开）+ 恢复 + 隔离实例扫描/预览/生成/隐私
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
import { SCENE_PAGE_HELPERS, SNAPSHOT_HOVER_MAX, SNAPSHOT_INPUT_MAX } from '../scene-snapshot.mjs';
import { buildSnapshotGroups, classifySnapshotCandidate, resolveSnapshotSelection } from '../lib/snapshot-groups.mjs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/focus-input.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

test('分类与默认策略：悬停/输入独立归类，默认不自动勾选，可手动/按类别选择', () => {
  const cands = [
    { id: 's01', label: '打开说明', kind: 'action', steps: [{ label: '打开说明' }] },
    { id: 's02', label: '页面', kind: 'tab', steps: [{ label: '页面' }] },
    { id: 's03', label: '悬停 · 订单管理', kind: 'hover', trigger: 'hover', steps: [{ action: 'hover', selector: '#a', label: '订单管理' }] },
    { id: 's04', label: '聚焦 · 搜索框', kind: 'input', trigger: 'focus', steps: [{ action: 'focus', selector: '#b', label: '搜索框' }] },
    { id: 's05', label: '输入后 · 搜索框', kind: 'input', trigger: 'input', exampleText: 'test', steps: [{ action: 'input', selector: '#b', label: '搜索框', text: 'test' }] },
  ];
  // 新 kind 直接归类，不按中文标签正则乱猜（不能落进 detail）
  assert.equal(classifySnapshotCandidate(cands[2]), 'hover');
  assert.equal(classifySnapshotCandidate(cands[3]), 'input');
  assert.equal(classifySnapshotCandidate(cands[4]), 'input');
  assert.equal(classifySnapshotCandidate(cands[0]), 'detail');
  const built = buildSnapshotGroups(cands);
  const hg = built.groups.find((g) => g.kind === 'hover');
  const ig = built.groups.find((g) => g.kind === 'input');
  assert.ok(hg && ig, '应有 hover 与 input 两个分组');
  assert.equal(hg.label, '悬停显示');
  assert.match(hg.desc, /默认不勾选/);
  assert.match(ig.desc, /默认不勾选/);
  assert.equal(hg.defaultSelectedCount, 0, '悬停画面默认不自动勾选');
  assert.equal(ig.defaultSelectedCount, 0, '输入/聚焦画面默认不自动勾选');
  assert.ok(hg.states.every((s) => s.defaultSelected === false));
  assert.ok(ig.states.every((s) => s.defaultSelected === false));
  assert.equal(built.defaultSelection.stateIds.includes('s03'), false);
  assert.equal(built.defaultSelection.stateIds.includes('s04'), false);
  assert.equal(built.defaultSelection.stateIds.includes('s05'), false);
  const def = resolveSnapshotSelection(built.groups, undefined);
  assert.equal(def.stateIds.includes('s03'), false);
  assert.equal(def.stateIds.includes('s05'), false);
  // 类别全选 / 显式勾选可以纳入
  const byGroup = resolveSnapshotSelection(built.groups, { selectedGroupIds: ['g-hover'] });
  assert.deepEqual(byGroup.stateIds, ['s03']);
  const explicit = resolveSnapshotSelection(built.groups, { selectedStateIds: ['s03', 's05'] });
  assert.deepEqual(explicit.stateIds, ['s03', 's05']);
  // trigger/exampleText/步骤 action 保留
  const st5 = ig.states.find((s) => s.stateId === 's05');
  assert.equal(st5.trigger, 'input');
  assert.equal(st5.exampleText, 'test');
  assert.equal(st5.steps[0].action, 'input');
  assert.equal(hg.states[0].steps[0].action, 'hover');
});

test('上限常量：默认 ≤30，环境变量可配置但最大 30', () => {
  assert.ok(SNAPSHOT_HOVER_MAX >= 1 && SNAPSHOT_HOVER_MAX <= 30);
  assert.ok(SNAPSHOT_INPUT_MAX >= 1 && SNAPSHOT_INPUT_MAX <= 30);
  const code = "import('./scene-snapshot.mjs').then(m=>console.log(JSON.stringify({h:m.SNAPSHOT_HOVER_MAX,i:m.SNAPSHOT_INPUT_MAX})))";
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: DIR, env: { ...process.env, PROTO_SNAPSHOT_HOVER_MAX: '99', PROTO_SNAPSHOT_INPUT_MAX: '2' },
  }).toString().trim();
  const j = JSON.parse(out);
  assert.equal(j.h, 30, '超过 30 的配置被夹到 30');
  assert.equal(j.i, 2, '合法配置生效');
});

test('无脚本重开快照仍呈现悬停/聚焦视觉；输入值固化；复位干净', { timeout: 120000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-focus-input-helper-'));
  const url = pathToFileURL(FIXTURE).href;
  let b = null, page = null, p2 = null, p3 = null;
  try {
    b = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
    page = await b.openPage('about:blank');
    // 监听记录和扫描流程一样，在首次导航前注入
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + SCENE_PAGE_HELPERS.probeHook.toString() + ')();' });
    await page.navigate(url, 30000);
    await page.evaluate('document.fonts && document.fonts.ready').catch(() => {});
    await sleep(350);

    // ---- CSS :hover 菜单：真实鼠标移入 → 固化 → 快照（无脚本）重开仍展开 ----
    const hoverTargets = await page.evaluate(`(${SCENE_PAGE_HELPERS.hoverTargets.toString()})(20)`);
    assert.ok(hoverTargets.some((t) => t.label === '订单管理' && t.reason === 'css'), 'CSS :hover 规则应被发现');
    assert.ok(hoverTargets.some((t) => t.label === '更多' && t.reason === 'js'), 'JS mouseover 监听元素应被发现');
    const order = hoverTargets.find((t) => t.label === '订单管理');
    const pt = await page.evaluate(`(${SCENE_PAGE_HELPERS.pointOf.toString()})(${JSON.stringify(order.path)},${JSON.stringify(order.label)})`);
    assert.equal(pt.ok, true);
    const sigBefore = await page.evaluate(`(${SCENE_PAGE_HELPERS.stateSig.toString()})()`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1, button: 'none' });
    await sleep(50);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none' });
    await sleep(180);
    assert.equal(await page.evaluate(`document.querySelector('#nav-order').matches(':hover')`), true, '真实鼠标移动应命中元素');
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('#sub-order')).display`), 'block', '悬停后菜单应展开');
    const sigHover = await page.evaluate(`(${SCENE_PAGE_HELPERS.stateSig.toString()})()`);
    assert.notEqual(sigHover, sigBefore, '悬停出现菜单应带来画面签名变化');
    const frz = await page.evaluate(`(${SCENE_PAGE_HELPERS.freezeHover.toString()})('#nav-order')`);
    assert.equal(frz.ok, true);
    const snapHover = await page.evaluate(`(${SCENE_PAGE_HELPERS.snapshotHtml.toString()})(${JSON.stringify({ marks: [], selfKey: 'hover' })})`);
    assert.ok(!/<script/i.test(snapHover), '快照不得包含 <script>');
    assert.ok(snapHover.includes('zi-force-hover'));
    assert.ok(!snapHover.includes('PwdSecret-2026-not-saved'), '密码框的值不得进入快照');
    const hoverFile = path.join(iso, 'snap-hover.html');
    fs.writeFileSync(hoverFile, snapHover, 'utf8');
    p2 = await b.openPage('about:blank');
    await p2.navigate(pathToFileURL(hoverFile).href, 30000);
    await sleep(120);
    assert.equal(await p2.evaluate(`getComputedStyle(document.querySelector('#sub-order')).display`), 'block', '无脚本重开后悬停菜单仍应展开');
    await p2.close(); p2 = null;
    // 复位（移开鼠标 + mouseout/mouseleave + 撤掉固化类/规则）
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1, button: 'none' });
    await page.evaluate(`(${SCENE_PAGE_HELPERS.resetProbe.toString()})('#nav-order','hover',${JSON.stringify({ scrollY: 0 })})`);
    await sleep(100);
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('#sub-order')).display`), 'none', '复位后悬停菜单应收起');

    // ---- 聚焦高亮 + 输入建议：边框/outline 固化，输入值写进 value 属性 ----
    await page.navigate(url, 30000);
    await page.evaluate('document.fonts && document.fonts.ready').catch(() => {});
    await sleep(350);
    const inputTargets = await page.evaluate(`(${SCENE_PAGE_HELPERS.inputTargets.toString()})(20)`);
    assert.ok(inputTargets.some((t) => t.label === '搜索框'));
    assert.ok(inputTargets.some((t) => t.label === '数量'));
    assert.ok(inputTargets.every((t) => t.label !== '密码' && t.placeholder !== '密码'), '密码框不出候选');
    assert.ok(inputTargets.every((t) => t.type !== 'password'), '密码框不采集');
    assert.ok(inputTargets.every((t) => t.label !== '令牌' && t.placeholder !== '令牌'), '名字带 token 的敏感输入也不出候选');
    const focusTargets = await page.evaluate(`(${SCENE_PAGE_HELPERS.focusTargets.toString()})(20)`);
    assert.ok(focusTargets.every((t) => t.label !== '密码' && t.label !== '令牌'), '密码/令牌框即使有 :focus 规则也不出候选');
    const kwT = inputTargets.find((t) => t.label === '搜索框');
    const kwPt = await page.evaluate(`(${SCENE_PAGE_HELPERS.pointOf.toString()})(${JSON.stringify(kwT.path)},${JSON.stringify(kwT.label)})`);
    const beforeFocus = await page.evaluate(`(${SCENE_PAGE_HELPERS.stateSig.toString()})(${JSON.stringify(kwT.path)})`);
    await page.mouseClick(kwPt.x, kwPt.y);
    await sleep(100);
    const ens = await page.evaluate(`(${SCENE_PAGE_HELPERS.ensureFocus.toString()})(${JSON.stringify(kwT.path)})`);
    assert.equal(ens.ok, true);
    const afterFocus = await page.evaluate(`(${SCENE_PAGE_HELPERS.stateSig.toString()})(${JSON.stringify(kwT.path)})`);
    assert.notEqual(afterFocus, beforeFocus, '聚焦高亮/建议列表应带来画面签名变化');
    await page.evaluate(`(${SCENE_PAGE_HELPERS.prepareTyping.toString()})(${JSON.stringify(kwT.path)})`);
    await page.send('Input.insertText', { text: 'test' });
    await sleep(200);
    assert.equal(await page.evaluate(`document.querySelector('#kw').value`), 'test', '真实键入应写入输入框');
    const afterInput = await page.evaluate(`(${SCENE_PAGE_HELPERS.stateSig.toString()})(${JSON.stringify(kwT.path)})`);
    assert.notEqual(afterInput, afterFocus, '输入后建议列表变化应带来画面签名变化');
    await page.evaluate(`(${SCENE_PAGE_HELPERS.freezeFocus.toString()})(${JSON.stringify(kwT.path)})`);
    const snapInput = await page.evaluate(`(${SCENE_PAGE_HELPERS.snapshotHtml.toString()})(${JSON.stringify({ marks: [], selfKey: 'input', freezeValues: true })})`);
    assert.ok(!/<script/i.test(snapInput), '快照不得包含 <script>');
    assert.ok(snapInput.includes('zi-force-focus'));
    assert.ok(snapInput.includes('value="test"'), '输入值应写进静态快照的 value 属性');
    assert.ok(snapInput.includes('搜索“test”的建议一'));
    assert.ok(!snapInput.includes('PwdSecret-2026-not-saved'), '密码框的值不得进入快照');
    assert.ok(!snapInput.includes('TokenX-2026-not-saved'), '敏感命名输入框的预填值不得进入快照');
    const inputFile = path.join(iso, 'snap-input.html');
    fs.writeFileSync(inputFile, snapInput, 'utf8');
    p3 = await b.openPage('about:blank');
    await p3.navigate(pathToFileURL(inputFile).href, 30000);
    await sleep(120);
    const reopened = await p3.evaluate(`(() => { const el = document.querySelector('#kw'); const cs = getComputedStyle(el); const s = document.querySelector('#suggest'); return { border: cs.borderTopColor, outline: cs.outlineColor, value: el.value, suggestDisplay: getComputedStyle(s).display, suggestText: s.innerText }; })()`);
    assert.equal(reopened.border, 'rgb(26, 86, 219)', '无脚本重开后聚焦边框仍是高亮色');
    assert.equal(reopened.value, 'test', '无脚本重开后输入值仍在');
    assert.equal(reopened.suggestDisplay, 'block', '无脚本重开后建议列表仍显示');
    assert.ok(reopened.suggestText.includes('test'));
    await p3.close(); p3 = null;
    // 复位输入框：恢复原值 + 失焦；再重载页面确认无残留
    await page.evaluate(`(${SCENE_PAGE_HELPERS.resetProbe.toString()})(${JSON.stringify(kwT.path)},'input',${JSON.stringify({ value: '', scrollY: 0 })})`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1, button: 'none' });
    await sleep(100);
    const resetVal = await page.evaluate(`(() => ({ value: document.querySelector('#kw').value, active: document.activeElement ? document.activeElement.tagName : '' }))()`);
    assert.equal(resetVal.value, '', '复位后输入框 value 应复原');
    assert.notEqual(resetVal.active, 'INPUT', '复位后输入框应失焦');
    await page.navigate(url, 30000);
    await sleep(350);
    const afterReload = await page.evaluate(`(() => ({ value: document.querySelector('#kw').value, suggest: getComputedStyle(document.querySelector('#suggest')).display, menu: getComputedStyle(document.querySelector('#sub-order')).display }))()`);
    assert.deepEqual(afterReload, { value: '', suggest: 'none', menu: 'none' }, '重载后页面应回到干净初始状态');

    // ---- 校验提示（输入短内容出现）：focus 不变化、input 变化 ----
    const codeT = inputTargets.find((t) => t.label === '数量');
    const cpt = await page.evaluate(`(${SCENE_PAGE_HELPERS.pointOf.toString()})(${JSON.stringify(codeT.path)},${JSON.stringify(codeT.label)})`);
    const c0 = await page.evaluate(`(${SCENE_PAGE_HELPERS.stateSig.toString()})(${JSON.stringify(codeT.path)})`);
    await page.mouseClick(cpt.x, cpt.y);
    await sleep(100);
    await page.evaluate(`(${SCENE_PAGE_HELPERS.ensureFocus.toString()})(${JSON.stringify(codeT.path)})`);
    const c1 = await page.evaluate(`(${SCENE_PAGE_HELPERS.stateSig.toString()})(${JSON.stringify(codeT.path)})`);
    assert.equal(c1, c0, '该输入框聚焦不产生视觉变化（不应产生聚焦候选）');
    await page.evaluate(`(${SCENE_PAGE_HELPERS.prepareTyping.toString()})(${JSON.stringify(codeT.path)})`);
    await page.send('Input.insertText', { text: '12' });
    await sleep(180);
    const c2 = await page.evaluate(`(${SCENE_PAGE_HELPERS.stateSig.toString()})(${JSON.stringify(codeT.path)})`);
    assert.notEqual(c2, c1, '输入后校验提示出现应带来画面签名变化');
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('#code-tip')).display`), 'block');
  } finally {
    try { if (p2) await p2.close(); } catch {}
    try { if (p3) await p3.close(); } catch {}
    try { if (page) await page.close(); } catch {}
    try { if (b) await b.close(); } catch {}
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

test('隔离实例：扫描出悬停/聚焦/输入候选（去重/上限/默认不勾选）→ 预览 → 多页跳转与平铺一页生成含固化状态', { timeout: 360000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-focus-input-e2e-'));
  const port = await freePort();
  const HTML = fs.readFileSync(FIXTURE);
  const TOKEN = 'focus-input-e2e-token';
  const HOVER_MAX = 4, INPUT_MAX = 3;
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', ZEE_PYTHON: process.env.ZEE_PYTHON || '/usr/bin/python3',
      PROTO_SNAPSHOT_HOVER_MAX: String(HOVER_MAX), PROTO_SNAPSHOT_INPUT_MAX: String(INPUT_MAX),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (b) => { err += String(b); });
  const base = `http://127.0.0.1:${port}`;
  const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };
  const api = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    let j = null;
    try { j = await r.json(); } catch {}
    return { status: r.status, json: j };
  };
  const waitArtifact = async (tid, aid) => {
    let art = null;
    for (let i = 0; i < 260; i++) {
      await sleep(700);
      const t = await api('GET', `/api/tasks/${tid}`);
      const list = (t.json && (t.json.artifacts || (t.json.task && t.json.task.artifacts) || (t.json.version && t.json.version.artifacts))) || [];
      art = list.find((a) => a.id === aid) || null;
      if (art && ['done', 'failed', 'canceled', 'interrupted'].includes(art.status)) return art;
    }
    return art;
  };
  let browser = null, bpage = null;
  try {
    let up = false;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) break;
      try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
      await sleep(150);
    }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));
    const created = await api('POST', '/api/tasks', {
      htmlBase64: HTML.toString('base64'), name: 'focus-input.html', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true,
    });
    assert.equal(created.status, 200, JSON.stringify(created.json).slice(0, 300));
    const tid = created.json.taskId, vid = created.json.versionId;

    const g = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-groups`);
    assert.equal(g.status, 200, JSON.stringify(g.json).slice(0, 300));
    assert.equal(g.json.ok, true);
    const groups = g.json.groups || [];
    const hoverGroup = groups.find((x) => x.kind === 'hover');
    const inputGroup = groups.find((x) => x.kind === 'input');
    assert.ok(hoverGroup, '应出现悬停分组：' + JSON.stringify(groups.map((x) => x.kind)));
    assert.ok(inputGroup, '应出现输入/聚焦分组');
    assert.equal(hoverGroup.label, '悬停显示');
    assert.ok(hoverGroup.desc.includes('默认不勾选'));
    assert.ok(inputGroup.desc.includes('默认不勾选'));
    const hoverStates = hoverGroup.states || [];
    const inputStates = inputGroup.states || [];
    // 上限 + 去重（CSS 两个菜单 + JS mouseover 外层/内层同一浮层只留一条）
    assert.ok(hoverStates.length >= 2 && hoverStates.length <= HOVER_MAX, '悬停候选数量应在 [2,上限]：' + hoverStates.length);
    assert.ok(hoverStates.every((s) => s.label.startsWith('悬停 · ')), '悬停标签可辨认：' + hoverStates.map((s) => s.label).join('|'));
    assert.ok(hoverStates.some((s) => s.label === '悬停 · 订单管理'), 'CSS :hover 菜单应被捕获：' + hoverStates.map((s) => s.label).join('|'));
    assert.ok(hoverStates.some((s) => s.label === '悬停 · 商品管理'));
    assert.equal(hoverStates.filter((s) => s.label.includes('更多')).length, 1, 'JS mouseover 同浮层多入口去重后只剩一条');
    assert.ok(inputStates.length >= 3 && inputStates.length <= INPUT_MAX, '输入/聚焦候选数量应在上限内：' + inputStates.length + ' / ' + inputStates.map((s) => s.label).join('|'));
    assert.ok(inputStates.every((s) => s.label.startsWith('聚焦 · ') || s.label.startsWith('输入后 · ')), '输入/聚焦标签可辨认：' + inputStates.map((s) => s.label).join('|'));
    assert.ok(inputStates.some((s) => s.label === '聚焦 · 搜索框'), '聚焦高亮/建议画面应被捕获：' + inputStates.map((s) => s.label).join('|'));
    assert.ok(inputStates.some((s) => s.label === '输入后 · 搜索框'));
    assert.ok(inputStates.some((s) => s.label === '输入后 · 数量'), '输入后校验提示应被捕获');
    // 默认策略：不自动勾选；默认 selection 不含新类
    assert.equal(hoverGroup.defaultSelectedCount, 0);
    assert.equal(inputGroup.defaultSelectedCount, 0);
    assert.ok(hoverStates.every((s) => !s.defaultSelected));
    assert.ok(inputStates.every((s) => !s.defaultSelected));
    const allStates = groups.flatMap((x) => x.states || []);
    assert.ok(allStates.every((s) => !/密码|pwd|令牌|token/i.test(s.label + ' ' + (s.context || ''))), '密码/令牌输入框不出候选');
    assert.equal(g.json.candidateCount, allStates.length, '候选计数与列表一致');
    assert.equal(g.json.groups.length, groups.length, '分类数一致');
    for (const id of [...hoverStates.map((s) => s.stateId), ...inputStates.map((s) => s.stateId)]) {
      assert.equal(g.json.defaultSelection.stateIds.includes(id), false, '默认选择不应包含悬停/输入画面：' + id);
    }
    const click = allStates.find((s) => s.label === '打开说明');
    assert.ok(click, '既有点击候选仍在：' + allStates.map((s) => s.label).join('|'));
    const oldGroups = groups.filter((x) => x.kind !== 'hover' && x.kind !== 'input');
    assert.ok(oldGroups.length > 0 && oldGroups.some((x) => x.defaultSelectedCount >= 1), '旧类别默认勾选逻辑不变');

    // 新候选追加在旧编号之后；编号连续
    const sha16 = crypto.createHash('sha256').update(HTML).digest('hex').slice(0, 16);
    const workDir = path.join(iso, 'data', 'scene-work', 'task-scan-' + sha16);
    const meta = JSON.parse(fs.readFileSync(path.join(workDir, 'meta.json'), 'utf8'));
    assert.equal(meta.scanVersion, 5, '扫描版本递增，旧缓存会重扫');
    const newIds = new Set([...hoverStates, ...inputStates].map((s) => s.stateId));
    const firstNewIdx = Math.min(...meta.candidates.map((c, i) => (newIds.has(c.id) ? i : Infinity)));
    const lastOldIdx = Math.max(...meta.candidates.map((c, i) => (c.kind === 'tab' || c.kind === 'action') && !newIds.has(c.id) ? i : -1));
    assert.ok(firstNewIdx > lastOldIdx, '悬停/输入候选应追加在既有候选之后，旧编号保持');
    meta.candidates.forEach((c, i) => assert.equal(c.id, 's' + String(i + 1).padStart(2, '0'), '候选编号应连续'));
    const metaText = fs.readFileSync(path.join(workDir, 'meta.json'), 'utf8');
    assert.ok(!metaText.includes('PwdSecret-2026-not-saved'), '密码框的值不得进入扫描 meta');
    assert.ok(!metaText.includes('TokenX-2026-not-saved'), '敏感输入预填值不得进入扫描 meta');
    assert.ok(!metaText.includes('"kind":"password"'), '密码框不得作为候选');

    // 预览：悬停 / 聚焦 / 输入 / 点击 都应成功且有变化；画面不同
    const h1 = hoverStates.find((s) => s.label === '悬停 · 订单管理');
    const focus = inputStates.find((s) => s.label === '聚焦 · 搜索框');
    const input = inputStates.find((s) => s.label === '输入后 · 搜索框');
    const pvIds = [h1.stateId, focus.stateId, input.stateId, click.stateId];
    const pv = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=${encodeURIComponent(pvIds.join(','))}`);
    assert.equal(pv.status, 200, JSON.stringify(pv.json).slice(0, 300));
    assert.equal(pv.json.ok, true);
    for (const id of pvIds) {
      const p = pv.json.previews[id];
      assert.equal(p.ok, true, `${id} 应有预览：${p.error || ''}`);
      assert.match(p.dataUrl, /^data:image\/jpeg;base64,/);
      assert.ok(Buffer.from(p.dataUrl.split(',')[1], 'base64').length > 5000, '预览图不应是空白小图');
      assert.equal(p.changed, true, `${id} 预览应识别出画面变化`);
    }
    assert.equal(new Set(pvIds.map((id) => pv.json.previews[id].dataUrl)).size, pvIds.length, '不同画面应有不同预览图');
    const basePv = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=__base__`);
    assert.equal(basePv.json.previews.__base__.ok, true);

    // 生成多页跳转：hover + input + click（次序按界面分组顺序：先旧类别，再悬停/输入）
    const selected = [click.stateId, h1.stateId, input.stateId];
    const sub = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, {
      method: 'snapshot', rpVersion: 9, clientRequestId: 'focus-input-collection',
      options: { selectedStateIds: selected, layout: 'collection' },
    });
    assert.equal(sub.status, 200, JSON.stringify(sub.json).slice(0, 300));
    assert.equal(sub.json.ok, true);
    assert.deepEqual(sub.json.selection.selectedStateIds, selected, '服务端选择与提交次序一致');
    const aid = sub.json.artifactIds[0];
    const art = await waitArtifact(tid, aid);
    assert.ok(art, '应能查到提交的产物');
    assert.equal(art.status, 'done', '多页跳转应生成成功：' + JSON.stringify(art.error || art.failedStates || '').slice(0, 300) + ' / ' + err.slice(-400));
    assert.equal(art.snapshot.layout, 'collection');
    assert.deepEqual(art.snapshot.stateLabels, [click.label, h1.label, input.label], '页名顺序与选择/页序一致');
    assert.deepEqual(art.snapshot.partStateIds, [click.stateId, h1.stateId, input.stateId], '状态 id 与页名一一对应');
    assert.equal(Number(art.pageCount), 4, '1 初始页 + 3 个勾选画面');
    assert.ok(!(art.snapshot.failedStates && art.snapshot.failedStates.length), '不应有采集失败的画面');

    // 快照静态 HTML：无脚本、含固化类/规则、输入值在 value 属性里、点击页不含固化标记
    const snapHover = fs.readFileSync(path.join(workDir, `snap-${h1.stateId}.html`), 'utf8');
    assert.ok(!/<script/i.test(snapHover), '悬停快照不得含脚本');
    assert.ok(snapHover.includes('zi-force-hover') && snapHover.includes('订单列表'), '悬停快照应固化菜单并带菜单内容');
    const snapInput = fs.readFileSync(path.join(workDir, `snap-${input.stateId}.html`), 'utf8');
    assert.ok(!/<script/i.test(snapInput), '输入快照不得含脚本');
    assert.ok(snapInput.includes('zi-force-focus'), '输入快照应固化聚焦视觉');
    assert.ok(snapInput.includes('value="test"'), '输入值应写入静态快照的 value 属性');
    assert.ok(snapInput.includes('搜索“test”的建议一'), '输入后建议列表应出现在快照里');
    const snapClick = fs.readFileSync(path.join(workDir, `snap-${click.stateId}.html`), 'utf8');
    assert.ok(snapClick.includes('这里是《订单管理说明》的详情内容'), '点击对照页应显示面板内容');
    assert.ok(!snapClick.includes('zi-force-hover') && !snapClick.includes('zi-force-focus'), '纯点击画面不应混入悬停/聚焦固化标记');
    const snapBase = fs.readFileSync(path.join(workDir, 'snap-__base__.html'), 'utf8');
    assert.ok(!snapBase.includes('zi-force-hover') && !snapBase.includes('zi-force-focus'), '初始页不应混入固化标记');
    const snapFiles = fs.readdirSync(workDir).filter((f) => /^snap-.*\.html$/.test(f));
    for (const f of snapFiles) {
      const txt = fs.readFileSync(path.join(workDir, f), 'utf8');
      assert.ok(!txt.includes('PwdSecret-2026-not-saved'), `密码框的值不得进入快照 ${f}`);
      assert.ok(!txt.includes('TokenX-2026-not-saved'), `敏感输入预填值不得进入快照 ${f}`);
    }

    // 无脚本重开生成出来的快照：computed style 仍是悬停/聚焦后的视觉
    browser = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
    bpage = await browser.openPage('about:blank');
    await bpage.navigate(pathToFileURL(path.join(workDir, `snap-${h1.stateId}.html`)).href, 30000);
    await sleep(120);
    assert.equal(await bpage.evaluate(`getComputedStyle(document.querySelector('#sub-order')).display`), 'block', '生成产物里的悬停快照无脚本重开仍展开');
    await bpage.navigate(pathToFileURL(path.join(workDir, `snap-${input.stateId}.html`)).href, 30000);
    await sleep(120);
    const inReopened = await bpage.evaluate(`(() => { const el = document.querySelector('#kw'); const cs = getComputedStyle(el); const s = document.querySelector('#suggest'); return { border: cs.borderTopColor, value: el.value, suggest: getComputedStyle(s).display }; })()`);
    assert.equal(inReopened.border, 'rgb(26, 86, 219)', '生成产物里的输入快照无脚本重开仍有聚焦高亮');
    assert.equal(inReopened.value, 'test');
    assert.equal(inReopened.suggest, 'block');
    await bpage.close(); bpage = null; await browser.close(); browser = null;

    // 生成平铺一页：hover + input 进入同一页
    const subFlat = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, {
      method: 'snapshot', rpVersion: 9, clientRequestId: 'focus-input-flat',
      options: { selectedStateIds: [h1.stateId, input.stateId], layout: 'flat' },
    });
    assert.equal(subFlat.status, 200, JSON.stringify(subFlat.json).slice(0, 300));
    assert.equal(subFlat.json.ok, true);
    const artFlat = await waitArtifact(tid, subFlat.json.artifactIds[0]);
    assert.ok(artFlat);
    assert.equal(artFlat.status, 'done', '平铺一页应生成成功：' + JSON.stringify(artFlat.error || artFlat.failedStates || '').slice(0, 300) + ' / ' + err.slice(-400));
    assert.equal(artFlat.snapshot.layout, 'flat');
    assert.equal(Number(artFlat.pageCount), 1, '平铺一页只生成 1 页');
    assert.deepEqual(artFlat.snapshot.stateLabels, [h1.label, input.label], '平铺页名顺序与勾选一致');
    assert.equal(Number(artFlat.snapshot.stateCount), 2);

    // 只勾点击候选（用一个不含 :hover 规则点击页做对照）：页数/页名与旧行为一致，快照不混入固化标记
    // 注：含 CSS :hover 菜单的页面在 3872619 基线里多页生成会因导入器 OnLoad 隐藏分组而失败（既有问题），
    // 所以这里用独立的纯点击页面验证「只开点击」路径不受新功能影响。
    const CLICK_HTML = fs.readFileSync(path.join(DIR, 'tests/fixtures/click-control.html'));
    const created2 = await api('POST', '/api/tasks', {
      htmlBase64: CLICK_HTML.toString('base64'), name: 'click-control.html', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true,
    });
    assert.equal(created2.status, 200, JSON.stringify(created2.json).slice(0, 200));
    const tid2 = created2.json.taskId, vid2 = created2.json.versionId;
    const g2 = await api('GET', `/api/tasks/${tid2}/versions/${vid2}/snapshot-groups`);
    assert.equal(g2.status, 200);
    const clickOnlyStates = g2.json.groups.flatMap((x) => x.states || []);
    assert.ok(!g2.json.groups.some((x) => x.kind === 'hover' || x.kind === 'input'), '纯点击页不应凭空出现悬停/输入候选');
    const click2 = clickOnlyStates.find((s) => s.label === '打开说明');
    assert.ok(click2, '纯点击页仍识别点击候选');
    const subClick = await api('POST', `/api/tasks/${tid2}/versions/${vid2}/artifacts`, {
      method: 'snapshot', rpVersion: 9, clientRequestId: 'click-only-control',
      options: { selectedStateIds: [click2.stateId], layout: 'collection' },
    });
    assert.equal(subClick.status, 200, JSON.stringify(subClick.json).slice(0, 300));
    const artClick = await waitArtifact(tid2, subClick.json.artifactIds[0]);
    assert.equal(artClick.status, 'done', '只勾点击也应生成成功：' + JSON.stringify(artClick.error || '').slice(0, 200));
    assert.deepEqual(artClick.snapshot.stateLabels, [click2.label]);
    assert.equal(Number(artClick.pageCount), 2, '只勾点击：1 初始页 + 1 点击页（与旧版一致）');
    const sha16b = crypto.createHash('sha256').update(CLICK_HTML).digest('hex').slice(0, 16);
    const workDir2 = path.join(iso, 'data', 'scene-work', 'task-scan-' + sha16b);
    assert.ok(fs.existsSync(path.join(workDir2, 'meta.json')), '纯点击页扫描缓存存在');
    const snapClickOnly = fs.readFileSync(path.join(workDir2, `snap-${click2.stateId}.html`), 'utf8');
    assert.ok(snapClickOnly.includes('这里是点击后出现的内容'), '点击快照仍包含点击后出现的面板');
    assert.ok(!snapClickOnly.includes('zi-force-hover') && !snapClickOnly.includes('zi-force-focus'), '只勾点击时快照不含悬停/聚焦固化标记');
    assert.ok(!fs.readFileSync(path.join(workDir2, 'snap-__base__.html'), 'utf8').includes('zi-force-hover'), '纯点击初始页不含固化标记');
  } finally {
    try { if (bpage) await bpage.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

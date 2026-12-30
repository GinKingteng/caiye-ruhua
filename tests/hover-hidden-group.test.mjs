// E_CONVERT_FAILED 回归：CSS :hover 规则 + 隐藏分组下拉（tests/fixtures/hover-hidden-group.html）
//
// 修复前（基线 fa1508b / 1.1.0）的实跑行为：
//   只勾选点击候选「打开说明」做多页合集（collection，Axure 9）→ artifact failed：
//   page 02 打开说明 / OnLoad / Case 1 "初始隐藏" / 动作 1 (hide): Expected exactly one widget
//   "grp-sub-goods" in page "02 打开说明", found 0
// 根因：
//   rplang/frontend.py 的原生名（Axure 图层面板里的元件名）去重 _used_native_names 是整份文档级，
//   而物化层 proto_engine/layout.py 的 unique_emit_name 是按页级。第 2 页起同名元件（name="列表 2"）
//   在 frontend 退化成 grp-sub-goods（页面作用域里找不到这个名字），在 layout 仍叫 列表 2；
//   自动合成的 OnLoad「初始隐藏」动作按 frontend 的符号名引用 → buildInteractiveRp 阶段
//   ix-actions 按名字在 page 02 里找不到目标，抛 found 0，整单 E_CONVERT_FAILED。
// 修复：
//   1) vendor/zee-rp/scripts/rplang/frontend.py register()：原生名唯一性改为 (page_id, name) 页面级；
//   2) scene-snapshot.mjs 的 mergePagesRp1 / mergeFlatPagesRp1 之后跑 pruneRp1DanglingRefs：
//      合并后逐页校验 rp1 内 target= / goto page_N / 内联事件引用，目标不存在就丢弃对应动作并记 warning。
// 修复后的期望：同一夹具同一操作 status=done、2 页、rp-read problems=0 / danglingRefs=0，
//   interactionSummary 透出（pages=2 / actions=9 / interactiveWidgets=5 / states=0 / warnings=[]）。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergePagesRp1, pruneRp1DanglingRefs } from '../scene-snapshot.mjs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const RP_READ = fs.realpathSync(path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs'));
const FIXTURE = path.join(DIR, 'tests/fixtures/hover-hidden-group.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

test('pruneRp1DanglingRefs：目标不在本页的动作丢弃为 wait 0 并记 warning，健康引用与文本参数不动', () => {
  const text = [
    'rp/1 target=9 name="t"',
    'page #page_1 [100x100] name="01 第一页"',
    '  box #root [100x100] x=0 y=0',
    '    box #a [10x10] x=0 y=0 name="A"',
    '      +on.mouseover:',
    '        show target=a',
    '        hide target=missing',
    '      +on.click:',
    '        goto page_2',
    '        goto page_9',
    '    button #btn [10x10] "去" +click="goto page_2"',
    '    button #btn2 [10x10] "坏" +click="goto page_7" +on.click=[{"type":"hide","target":"nope"},{"type":"link","page":"page_2"}]',
    '    label #lab [10x10] "文字里的 target=notref goto page_99" x=0 y=0',
    'page #page_2 [100x100] name="02 第二页"',
    '  box #root [100x100] x=0 y=0',
    '    box #a [10x10] x=0 y=0 name="A"',
    '    +on.click:',
    '      show target=a',
  ].join('\n');
  const r = pruneRp1DanglingRefs(text);
  assert.ok(!/target=missing/.test(r.text), '失效 target 不得残留');
  assert.ok(!/goto page_9\b/.test(r.text), '失效 goto 不得残留（文本参数里的 page_99 不算）');
  assert.ok(!/goto page_7\b/.test(r.text), '内联事件里失效 goto 不得残留');
  assert.ok(!/target":"nope/.test(r.text), 'JSON 内联事件里失效 target 不得残留');
  assert.ok(/show target=a/.test(r.text), '本页存在的 target 保留');
  assert.ok(/goto page_2/.test(r.text), '合法页跳保留');
  assert.ok(r.text.includes('"文字里的 target=notref goto page_99"'), '文本参数里的字样不能被当引用');
  assert.ok(/^\s*wait 0$/m.test(r.text), '被丢弃的动作以 wait 0 占位（保持缩进/分支可解析）');
  const refs = r.warnings.map((w) => `${w.kind}:${w.ref}`).sort();
  assert.deepEqual(refs, ['goto:page_7', 'goto:page_9', 'target:missing', 'target:nope']);
  for (const w of r.warnings) {
    assert.ok(w.page >= 1 && w.pageName && w.line > 0 && w.message, 'warning 带页面/行号/说明：' + JSON.stringify(w));
  }
});

test('mergePagesRp1：合并后按页清掉失效引用并回传 warning', () => {
  const page = (n, body) => [
    'rp/1 target=9 name="x"',
    `page #page_${n} [100x100] name="0${n} p${n}"`,
    '  box #root [100x100] x=0 y=0',
    ...body,
  ].join('\n');
  const p1 = page(1, [
    '    box #ok [10x10] x=0 y=0',
    '    box #drop [10x10] x=0 y=0',
    '      +on.click:',
    '        hide target=drop',
    '        show target=ghost',
    '        goto page_9',
    '    button #go [10x10] "去" +click="goto page_2"',
  ]);
  const p2 = page(2, [
    '    box #ok [10x10] x=0 y=0',
    '    button #go [10x10] "去" +click="goto page_1"',
  ]);
  const warnings = [];
  const merged = mergePagesRp1([{ label: 'p1', rp1Text: p1 }, { label: 'p2', rp1Text: p2 }], '合集-测试', { warnings });
  assert.ok(!/target=ghost/.test(merged) && !/goto page_9\b/.test(merged), '合并产物不得有 dangling 引用');
  assert.ok(/hide target=drop/.test(merged), '本页健康动作保留');
  assert.equal((merged.match(/^page #page_/gm) || []).length, 2, '页数不变');
  assert.equal(warnings.length, 2, '两条失效引用各记一条 warning：' + JSON.stringify(warnings));
  assert.ok(warnings.every((w) => w.page === 1 && /ghost|page_9/.test(w.ref)), JSON.stringify(warnings));
});

test('隔离实例：hover+隐藏分组夹具，只选点击「打开说明」多页合集不再 E_CONVERT_FAILED，引用合法且摘要透出', { timeout: 420000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-hhg-e2e-'));
  const port = await freePort();
  const HTML = fs.readFileSync(FIXTURE);
  const TOKEN = 'hover-hidden-group-e2e-token';
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (b) => { err += String(b); });
  const base = `http://127.0.0.1:${port}`;
  const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };
  const api = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, json: j };
  };
  const waitArtifact = async (tid, aid) => {
    let art = null;
    for (let i = 0; i < 300; i++) {
      await sleep(700);
      const t = await api('GET', `/api/tasks/${tid}`);
      const list = (t.json && (t.json.artifacts || (t.json.task && t.json.task.artifacts))) || [];
      art = list.find((a) => a.id === aid) || null;
      if (art && ['done', 'failed', 'canceled', 'interrupted'].includes(art.status)) return art;
    }
    return art;
  };
  try {
    let up = false;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) break;
      try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
      await sleep(150);
    }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));
    const created = await api('POST', '/api/tasks', {
      htmlBase64: HTML.toString('base64'), name: 'hover-hidden-group.html', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true,
    });
    assert.equal(created.status, 200, JSON.stringify(created.json).slice(0, 300));
    const tid = created.json.taskId, vid = created.json.versionId;
    let g = null;
    for (let i = 0; i < 200; i++) {
      g = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-groups`);
      if (g.status === 200 && g.json && g.json.ok) break;
      await sleep(700);
    }
    assert.ok(g && g.json && g.json.ok, 'snapshot-groups 应成功：' + JSON.stringify(g && g.json).slice(0, 300));
    const groups = g.json.groups || [];
    const all = groups.flatMap((x) => x.states || []);
    assert.ok(groups.some((x) => x.kind === 'hover'), '页面含 :hover 下拉，应有悬停分组：' + JSON.stringify(groups.map((x) => x.kind)));
    assert.ok(all.some((s) => s.label === '悬停 · 商品管理'), '应识别出商品管理的 :hover 下拉');
    const click = all.find((s) => s.label === '打开说明');
    assert.ok(click, '应识别出点击候选「打开说明」：' + all.map((s) => s.label).join('|'));
    // 关键复现路径：只勾点击候选、多页合集（collection），不含 hover/input（不会触发 1.1.0 的 :hover 中和绕过）
    const sub = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, {
      method: 'snapshot', rpVersion: 9, clientRequestId: 'hover-hidden-group-collection',
      options: { selectedStateIds: [click.stateId], layout: 'collection' },
    });
    assert.equal(sub.status, 200, JSON.stringify(sub.json).slice(0, 300));
    const aid = sub.json.artifactIds[0];
    const art = await waitArtifact(tid, aid);
    assert.ok(art, '应能查到提交的产物');
    assert.equal(art.status, 'done', '修复后同一操作应成功（修复前 page 02 报 grp-sub-goods found 0）：'
      + JSON.stringify(art.error || art.failures || '').slice(0, 400) + ' / ' + err.slice(-400));
    assert.equal(Number(art.pageCount), 2, '1 初始页 + 1 个点击画面');
    assert.equal(art.snapshot.layout, 'collection');
    assert.deepEqual(art.snapshot.stateLabels, ['打开说明']);
    assert.ok(!(art.snapshot.failedStates && art.snapshot.failedStates.length), '不应有采集失败的画面');

    // rp1 文本：两页、页内引用齐全、无 grp-sub-goods 名字残留
    const sha16 = crypto.createHash('sha256').update(HTML).digest('hex').slice(0, 16);
    const workDir = path.join(iso, 'data', 'scene-work', 'task-scan-' + sha16);
    const rp1 = fs.readFileSync(path.join(workDir, `task-${aid}.rp1`), 'utf8');
    const pageBlocks = rp1.split(/^page #page_\d+/m).slice(1);
    assert.equal(pageBlocks.length, 2, 'rp1 应含 2 页');
    for (const [i, blk] of pageBlocks.entries()) {
      assert.ok(/box #sub-goods \[[^\]]*\]/.test(blk), `第 ${i + 1} 页应声明隐藏分组 #sub-goods`);
      assert.ok(/hide target=sub-goods/.test(blk) && /show target=sub-goods/.test(blk), `第 ${i + 1} 页 hover 动作应指向本页 #sub-goods`);
    }
    assert.ok(!/grp-sub-goods/.test(rp1), 'rp1 不应出现内部名 grp-sub-goods');

    // 结构化读回 .rp：引用合法、无问题、两页都带 OnLoad 初始隐藏与悬停显隐
    const rpPath = path.join(iso, 'out', art.relPath);
    const rr = spawnSync(process.execPath, [RP_READ, rpPath, '--json', '--full'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    assert.equal(rr.status, 0, 'rp-read 应成功：' + String(rr.stderr || '').slice(0, 300));
    const rp = JSON.parse(rr.stdout);
    assert.equal(rp.problems.length, 0, 'rp-read problems 应为空：' + JSON.stringify(rp.problems).slice(0, 300));
    assert.equal(rp.counts.danglingRefs, 0, '不得有 dangling 引用');
    assert.equal(rp.counts.pages, 2);
    assert.deepEqual(rp.pages.map((p) => p.name), ['01 初始页面', '02 打开说明']);
    for (const p of rp.pages) {
      const onLoad = (p.interactions || []).find((ix) => ix.event === 'OnLoad');
      assert.ok(onLoad, p.name + ' 应有 OnLoad 初始隐藏（由 hidden=true 合成）');
      const acts = (onLoad.cases || []).flatMap((c) => (c.actions || []).map((a) => a.human || ''));
      // run2-hidden 起，页面里其他初始隐藏内容块（如说明面板）也会进入原生稿并生成初始隐藏动作；
      // 这里只要求两个导航项对应的「列表」隐藏动作各有且只有一个、且指到本页的名字。
      const listActs = acts.filter((s) => /隐藏 列表/.test(s));
      assert.ok(listActs.length === 2, p.name + ' 两个导航项对应的 OnLoad 动作应指到本页的 列表 组：' + JSON.stringify(acts));
      const hoverWidgets = (p.widgets || []).filter((w) => (w.interactions || []).some((ix) => ix.event === 'OnMouseOver'));
      assert.equal(hoverWidgets.length, 2, p.name + ' 两个导航项各有悬停显示');
      const names = (p.widgets || []).map((w) => w.name || '');
      assert.ok(names.includes('列表') && names.includes('列表 2'), p.name + ' 下拉分组用可读名（列表 / 列表 2）');
    }

    // interactionSummary：任务详情顶层 + 产物上都可读
    const detail = await api('GET', `/api/tasks/${tid}`);
    assert.equal(detail.status, 200);
    const sum = detail.json.interactionSummary;
    assert.ok(sum && typeof sum === 'object', '任务详情应透出 interactionSummary');
    assert.equal(sum.schemaVersion, 1);
    assert.equal(sum.pages, 2);
    assert.equal(sum.actions, 9, '2 页 × (2 show + 2 hide) + 1 goto');
    assert.equal(sum.interactiveWidgets, 5, '2 页 × 2 个 hover 触发器 + 1 个点击按钮');
    assert.equal(sum.states, 0, '场景快照没有动态面板状态');
    assert.deepEqual(sum.events, { mouseover: 4, mouseout: 4, click: 1 });
    assert.deepEqual(sum.actionsByType, { show: 4, hide: 4, goto: 1 });
    assert.deepEqual(sum.warnings, [], '修复后不应有被丢弃的动作/告警');
    assert.equal(sum.warningsCount, 0);
    assert.equal(sum.droppedActions, 0);
    assert.equal(sum.layout, 'collection');
    assert.equal(sum.statesCaptured, 2);
    assert.equal(sum.statesFailed, 0);
    const artNow = (detail.json.artifacts || []).find((a) => a.id === aid);
    assert.deepEqual(artNow.interactionSummary, sum, '产物上的 interactionSummary 与详情顶层一致');
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

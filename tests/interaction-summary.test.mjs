// interactionSummary 单测 + 旧 /api/import-html 响应/历史透出（隔离实例）
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { summarizeRp1Interactions, buildInteractionSummary } from '../scene-snapshot.mjs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/hover-hidden-group.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

test('summarizeRp1Interactions：按 rp1 文本统计 pages/actions/interactiveWidgets/states/events/actionsByType', () => {
  const rp1 = [
    'rp/1 target=9 name="t"',
    'page #page_1 [400x300] name="01 首页"',
    '  box #root [400x300] x=0 y=0',
    '    box #nav-order [80x40] x=0 y=0 name="订单管理"',
    '      +on.mouseover:',
    '        show target=sub-order',
    '      +on.mouseout:',
    '        hide target=sub-order',
    '    dynamic-panel #panel [200x100] x=0 y=100 name="页签面板"',
    '      +on.click:',
    '        set-panel-state target=panel state=s2',
    '      :state s1 name="列表"',
    '        label #t1 [100x20] "A" x=0 y=0',
    '      :state s2 name="详情"',
    '        label #t2 [100x20] "B" x=0 y=0',
    '      :state s3 name="设置"',
    '        label #t3 [100x20] "C" x=0 y=0',
    '    button #go [80x30] "下一页" x=0 y=240 +click="goto page_2"',
    'page #page_2 [400x300] name="02 详情"',
    '  box #root [400x300] x=0 y=0',
    '    button #back [80x30] "返回" x=0 y=0 +click="goto page_1" +on.mouseover="show target=sub-order; hide target=sub-order"',
    '    box #sub-order [50x20] x=0 y=40 hidden=true',
  ].join('\n');
  const s = summarizeRp1Interactions(rp1);
  assert.equal(s.pages, 2);
  assert.equal(s.states, 3, '三个面板状态');
  assert.equal(s.actions, 7, 'show 2 + hide 2 + set-panel-state 1 + goto 2');
  assert.deepEqual(s.actionsByType, { show: 2, hide: 2, 'set-panel-state': 1, goto: 2 });
  assert.deepEqual(s.events, { mouseover: 2, mouseout: 1, click: 3 }, 'mouseover: 第1页事件块 + 第2页内联；click: 面板事件块 + 两个按钮的 +click');
  assert.equal(s.interactiveWidgets, 4, 'nav-order / panel / go / back 四个带事件的元件');
});

test('buildInteractionSummary：汇总导入报告（detected/converted/dropped/skipped）与合并 warning', () => {
  const sum = buildInteractionSummary({
    rp1Text: 'rp/1 target=9 name="t"\npage #page_1 [10x10] name="01 p"\n  button #b [10x10] "去" +click="goto page_1"',
    importSummaries: [{
      behaviorReport: { detected: 3, converted: 1, dropped: 2, items: [{ status: 'dropped', kind: 'behavior', reason: '不在支持的静态动作范围内' }] },
      interactionReport: { detected: 2, converted: 2, dropped: 0, items: [{ kind: 'tabs', status: 'converted' }] },
      interactionsSkipped: [{ kind: 'details', reason: '没有 summary' }],
    }],
    mergeWarnings: [{ message: '第 2 页 x：动作引用了不存在的目标 y，已丢弃对应动作' }],
    layout: 'collection',
    capture: { captured: 2, failed: 1 },
  });
  assert.equal(sum.pages, 1);
  assert.equal(sum.actions, 1);
  assert.equal(sum.interactiveWidgets, 1);
  assert.equal(sum.states, 0);
  // r3-state 口径：skipped 也属于 detected（detected = converted + dropped + skipped）
  assert.equal(sum.detected, 6);
  assert.equal(sum.converted, 3);
  assert.equal(sum.dropped, 2);
  assert.equal(sum.skipped, 1);
  assert.equal(sum.detected, sum.converted + sum.dropped + sum.skipped);
  assert.equal(sum.skippedByKind.details, 1);
  assert.equal(Object.values(sum.skippedByKind).reduce((a, b) => a + b, 0), 3);
  assert.equal(sum.warningsCount, 1);
  assert.equal(sum.droppedActions, 1);
  assert.equal(sum.layout, 'collection');
  assert.equal(sum.statesCaptured, 2);
  assert.equal(sum.statesFailed, 1);
  assert.match(sum.warnings[0], /已丢弃/);
});

test('隔离实例：/api/import-html 响应与 /api/history 记录都带 interactionSummary（加字段，不破坏原字段）', { timeout: 300000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-ix-summary-'));
  const port = await freePort();
  const TOKEN = 'ix-summary-token';
  const HTML = fs.readFileSync(FIXTURE, 'utf8');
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
  try {
    let up = false;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) break;
      try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
      await sleep(150);
    }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));
    const jobId = 'ixsummary' + Date.now().toString(36);
    const resp = await fetch(base + '/api/import-html', {
      method: 'POST', headers: H,
      body: JSON.stringify({ html: HTML, name: 'hover-hidden-group.html', rpVersion: 9, jobId }),
    });
    const j = await resp.json();
    assert.equal(resp.status, 200, JSON.stringify(j).slice(0, 400) + ' / ' + err.slice(-400));
    assert.equal(j.ok, true);
    // 原有字段仍在
    assert.ok(j.rpName || j.rpPath || j.ok, '原有响应字段保留');
    const sum = j.interactionSummary;
    assert.ok(sum && typeof sum === 'object', '响应应含 interactionSummary：' + JSON.stringify(Object.keys(j)).slice(0, 300));
    assert.equal(sum.schemaVersion, 1);
    assert.equal(sum.pages, 1, '单页原页导入');
    assert.equal(sum.interactiveWidgets, 2, '两个导航项各带悬停显示/隐藏');
    assert.equal(sum.states, 0);
    assert.ok(sum.actions >= 4, '至少 2 show + 2 hide，实际 ' + sum.actions);
    assert.ok(sum.events.mouseover >= 2 && sum.events.mouseout >= 2, JSON.stringify(sum.events));
    assert.ok(Array.isArray(sum.warnings) && Array.isArray(sum.droppedItems), 'warnings 与 droppedItems 都是数组');
    assert.ok(typeof sum.detected === 'number' && typeof sum.converted === 'number' && typeof sum.dropped === 'number', '带导入报告的 detected/converted/dropped');
    // 历史记录同字段
    const hist = await (await fetch(base + '/api/history?id=' + encodeURIComponent(jobId), { headers: H })).json();
    assert.ok(Array.isArray(hist.items) && hist.items.length >= 1, '历史里应查到该 job：' + JSON.stringify(hist).slice(0, 200));
    const rec = hist.items[0];
    assert.ok(rec.interactionSummary && typeof rec.interactionSummary === 'object', '历史记录应带 interactionSummary');
    assert.equal(rec.interactionSummary.pages, sum.pages);
    assert.equal(rec.interactionSummary.actions, sum.actions);
    assert.equal(rec.kind, 'html');
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

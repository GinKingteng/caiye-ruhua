// 按操作还原：页面没有任何可点击内部状态时，仍可保留初始画面并生成一页（API 契约）
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const TOKEN = 'snapshot-initial-only-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const HTML = `<!doctype html><meta charset="utf-8"><title>后台门户</title>
<div class="h">青藤坊 · 后台门户</div>
<div class="cards">
  <div class="c"><h3>AI 聊天</h3><p>DeepSeek 聊天站</p><a href="https://example.com/chat" target="_blank">进入</a></div>
  <div class="c"><h3>青藤坊</h3><p>应用下载站</p><a href="https://example.com/site" target="_blank">进入</a></div>
  <a href="https://example.com/logout">退出</a>
</div>`;

test('按操作还原：0 个内部状态时允许初始画面单独生成（initialOnly）', { timeout: 60000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-snapshot-initial-'));
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: { ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_DISABLE_TASK_WORKER: '1', ZEE_PYTHON: '/usr/bin/python3' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = ''; child.stderr.on('data', (b) => { err += String(b); });
  const base = `http://127.0.0.1:${port}`;
  const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };
  const api = async (method, p, body) => { const r = await fetch(base + p, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, json: j }; };
  try {
    let up = false;
    for (let i = 0; i < 120; i++) { if (child.exitCode !== null) break; try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {} await sleep(150); }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));

    const created = await api('POST', '/api/tasks', { htmlBase64: Buffer.from(HTML, 'utf8').toString('base64'), name: '后台门户.html', title: '后台门户', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true });
    assert.equal(created.status, 200); assert.equal(created.json.ok, true);
    const { taskId: tid, versionId: vid } = created.json;
    const g = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-groups`);
    assert.equal(g.status, 200); assert.equal(g.json.ok, true);
    assert.equal(g.json.candidateCount, 0, '外部链接不应被当成内部状态候选');
    assert.deepEqual(g.json.groups, []);
    assert.deepEqual(g.json.defaultSelection.stateIds, []);

    // 显式 initialOnly：即使候选为 0 也接受空状态，生成一页初始画面
    const initial = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'snapshot', rpVersion: 11, clientRequestId: 'initial-only-1', options: { selectedStateIds: [], initialOnly: true, layout: 'flat' } });
    assert.equal(initial.status, 200); assert.equal(initial.json.ok, true);
    assert.equal(initial.json.parts.length, 1);
    assert.equal(initial.json.plan.initialOnly, true);
    assert.equal(initial.json.plan.flat, false, '仅初始画面只输出一份，不按平铺/多页各出一份');
    assert.equal(initial.json.plan.totalPages, 1);
    assert.deepEqual(initial.json.plan.selectedStateIds, []);
    assert.equal(initial.json.parts[0].part, 1);
    const art = initial.json.artifacts[0];
    assert.equal(art.label, '按操作还原 · 初始画面');
    assert.equal(art.snapshot.initialOnly, true);
    assert.equal(art.options.initialOnly, true);
    assert.equal(art.snapshot.layout, 'collection');

    // 旧客户端未带 initialOnly：0 候选页也自动按初始画面处理，不再返回 E_EMPTY_SELECTION
    const legacy = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'snapshot', rpVersion: 11, clientRequestId: 'initial-legacy-1', options: { selectedStateIds: [], layout: 'collection' } });
    assert.equal(legacy.status, 200); assert.equal(legacy.json.ok, true);
    assert.equal(legacy.json.plan.initialOnly, true);
    assert.equal(legacy.json.artifacts[0].label, '按操作还原 · 初始画面');

    // 有候选的页面，空选且未指定 initialOnly 仍须报 E_EMPTY_SELECTION（防误生成）
    const HTML2 = `<button role="tab">页签一</button><button role="tab">页签二</button><div hidden>内容</div>`;
    const c2 = await api('POST', '/api/tasks', { htmlBase64: Buffer.from(HTML2, 'utf8').toString('base64'), name: '有候选.html', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true });
    assert.equal(c2.status, 200);
    const g2 = await api('GET', `/api/tasks/${c2.json.taskId}/versions/${c2.json.versionId}/snapshot-groups`);
    assert.ok(g2.json.candidateCount >= 2);
    const bad = await api('POST', `/api/tasks/${c2.json.taskId}/versions/${c2.json.versionId}/artifacts`, { method: 'snapshot', clientRequestId: 'empty-still-bad', options: { selectedStateIds: [] } });
    assert.equal(bad.status, 400); assert.equal(bad.json.code, 'E_EMPTY_SELECTION');
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

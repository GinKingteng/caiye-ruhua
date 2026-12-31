// 场景快照 · 新任务 API 集成测试（真实 HTTP + 隔离 DATA/OUT/端口；worker 关闭，仅验证任务/分组/选卷契约）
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
const TOKEN = 'snapshot-task-api-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const HTML = `<!doctype html><meta charset="utf-8"><title>分组测试页</title>
<button id="tab1" role="tab">总览</button><button id="tab2" role="tab">列表</button><button id="tab3" role="tab">设置</button>
<section id="p1">总览面板</section><section id="p2" hidden>列表面板</section><section id="p3" hidden>设置面板</section>
<button id="open">新增项目</button><button id="filter">高级筛选</button>
<script>
const t=(a,b)=>document.querySelectorAll('[role=tab]').forEach(x=>x.setAttribute('aria-selected',x.id===a));
document.getElementById('tab1').onclick=()=>{document.getElementById('p1').hidden=false;document.getElementById('p2').hidden=true;document.getElementById('p3').hidden=true;t('tab1')};
document.getElementById('tab2').onclick=()=>{document.getElementById('p1').hidden=true;document.getElementById('p2').hidden=false;document.getElementById('p3').hidden=true;t('tab2')};
document.getElementById('tab3').onclick=()=>{document.getElementById('p1').hidden=true;document.getElementById('p2').hidden=true;document.getElementById('p3').hidden=false;t('tab3')};
</script>`;

test('场景快照新任务 API：deferArtifact / 分类候选推荐 / 空选与未知校验 / 按选择提交 / onlyTabs 计划', { timeout: 60000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-snapshot-api-'));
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
  let tid = '', vid = '';
  try {
    let up = false;
    for (let i = 0; i < 120; i++) { if (child.exitCode !== null) break; try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {} await sleep(150); }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));

    const created = await api('POST', '/api/tasks', { htmlBase64: Buffer.from(HTML, 'utf8').toString('base64'), name: '分组测试页.html', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true });
    assert.equal(created.status, 200); assert.equal(created.json.ok, true);
    tid = created.json.taskId; vid = created.json.versionId;
    assert.deepEqual(created.json.artifactIds, []);
    assert.deepEqual(created.json.jobIds, []);

    const g = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-groups`);
    assert.equal(g.status, 200); assert.equal(g.json.ok, true);
    assert.ok(g.json.candidateCount >= 5, '至少识别出页签/操作候选');
    assert.ok(g.json.groups.length >= 2, '候选要归类');
    const tab = g.json.groups.find((x) => x.kind === 'tab');
    assert.ok(tab && tab.states.length === 3, '三个页签归入页签类');
    assert.equal(tab.defaultSelectedCount, 3, '页签是整页切换：默认全选（3 个页签都要有页，点击才能互相跳）');
    // 页签整页切换默认全选（都要有对应页才能互相跳）；非页签类别仍只挑最多 2 个代表
    assert.ok(tab.states.every((s) => s.defaultSelected), '全部页签默认选中');
    for (const gr of g.json.groups.filter((x) => x.kind !== 'tab')) assert.ok(gr.states.filter((s) => s.defaultSelected).length <= 2, '非页签类别默认最多 2 个代表');
    assert.equal(g.json.defaultPlan.plan.volumeCount, 1);

    const empty = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'snapshot', clientRequestId: 'empty-1', options: { selectedStateIds: [] } });
    assert.equal(empty.status, 400); assert.equal(empty.json.code, 'E_EMPTY_SELECTION');
    const unknown = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'snapshot', clientRequestId: 'unknown-1', options: { selectedStateIds: ['s01', 'no-such-state'] } });
    assert.equal(unknown.status, 400); assert.equal(unknown.json.code, 'E_STATE_UNKNOWN');

    const limit = 2;
    const sub = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'snapshot', rpVersion: 11, clientRequestId: 'default-limit', options: { selectedStateIds: g.json.defaultSelection.stateIds, volumePolicy: { maxStatePagesPerVolume: limit } } });
    assert.equal(sub.status, 200); assert.equal(sub.json.ok, true);
    // 页签整组默认全选（3 个）超过单卷上限 2 → 按策略独占一卷（3 页）不硬拆，其余状态一巻 → 2 卷
    assert.ok(sub.json.parts.length >= 2 && sub.json.parts.length <= Math.ceil(g.json.defaultSelection.stateIds.length / limit), '超过每卷上限自动分卷（整组超限独占一卷）');
    assert.equal(sub.json.plan.totalPages, g.json.defaultSelection.stateIds.length + sub.json.parts.length, '每卷带初始页');
    const re = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'snapshot', rpVersion: 11, clientRequestId: 'default-limit', options: { selectedStateIds: g.json.defaultSelection.stateIds, volumePolicy: { maxStatePagesPerVolume: limit } } });
    assert.equal(re.status, 200); assert.deepEqual(re.json.artifactIds, sub.json.artifactIds, '同请求幂等复用');

    const only = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'snapshot', rpVersion: 9, clientRequestId: 'only-tabs', options: { selectedGroupIds: ['g-tab'], onlyTabs: true } });
    assert.equal(only.status, 200); assert.equal(only.json.selection.mode, 'onlyTabs');
    assert.deepEqual(only.json.plan.selectedStateIds, tab.states.map((s) => s.stateId), '只选页签时全取页签类');
    assert.equal(only.json.plan.totalPages, tab.states.length + only.json.plan.volumeCount);

    const renameId = tab.states[0].stateId;
    const renamed = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'snapshot', rpVersion: 11, clientRequestId: 'renamed-tabs', options: { selectedStateIds: tab.states.slice(0, 2).map((s) => s.stateId), layout: 'collection', stateLabels: { [renameId]: '我的页签画面' } } });
    assert.equal(renamed.status, 200); assert.equal(renamed.json.ok, true);
    assert.notEqual(renamed.json.optionsHash, re.json.optionsHash, '改名后应产生新的产物组，不复用旧名字的原型');
    assert.equal(renamed.json.artifacts[0].snapshot.stateLabels[0], '我的页签画面');
    assert.equal(renamed.json.artifacts[0].snapshot.stateLabelOverrides[renameId], '我的页签画面');
    assert.equal(renamed.json.plan.volumes[0].stateLabels[0], '我的页签画面');
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

// 「按操作还原」扫描能力：安全点开设置/筛选类入口，发现二层操作；危险按钮不收；扫描点击不能触发网络写入
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const TOKEN = 'snapshot-nested-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

test('按操作还原：安全二/三层操作可被发现，危险动作被排除，扫描时不发网络请求', { timeout: 90000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-snapshot-nested-'));
  let hits = 0;
  const hitSrv = http.createServer((req, res) => { hits++; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
  await new Promise((r) => hitSrv.listen(0, '127.0.0.1', r));
  const hitPort = hitSrv.address().port;
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_DISABLE_TASK_WORKER: '1', ZEE_PYTHON: '/usr/bin/python3',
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
  try {
    let up = false;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) break;
      try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
      await sleep(150);
    }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));
    const HTML = `<!doctype html><meta charset="utf-8"><title>二级操作测试</title>
<style>body{padding:20px;font:16px sans-serif}.modal{position:fixed;inset:0;background:rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center}.box{background:#fff;padding:24px;border-radius:12px;width:360px}</style>
<button id="openSet">设置</button>
<div id="dlg" class="modal" hidden><div class="box"><h2>设置面板</h2><button id="advOpt">高级选项</button><button id="save">保存</button><button id="del">删除</button><button id="closeDlg">关闭</button><div id="advBox" hidden><button id="devOpt">开发者选项</button><button id="applyOpt">应用</button></div></div></div>
<script>document.getElementById('openSet').onclick=()=>{dlg.hidden=false; fetch('http://127.0.0.1:${hitPort}/side-effect').catch(()=>{});}; document.getElementById('advOpt').onclick=()=>{advBox.hidden=false;}; document.getElementById('closeDlg').onclick=()=>{dlg.hidden=true;};</script>`;
    const created = await api('POST', '/api/tasks', {
      htmlBase64: Buffer.from(HTML).toString('base64'), name: 'nested-test.html', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true,
    });
    assert.equal(created.status, 200);
    const tid = created.json.taskId, vid = created.json.versionId;
    const g = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-groups`);
    assert.equal(g.status, 200);
    const states = g.json.groups.flatMap((x) => x.states);
    const nested = states.find((s) => s.label === '高级选项');
    assert.ok(nested, '应发现设置面板里的高级选项：' + JSON.stringify(states.map((s) => s.label)));
    assert.deepEqual((nested.steps || []).map((x) => x.label), ['设置', '高级选项']);
    const deep = states.find((s) => s.label === '开发者选项');
    assert.ok(deep, '应发现两层入口里的开发者选项：' + JSON.stringify(states.map((s) => s.label)));
    assert.deepEqual((deep.steps || []).map((x) => x.label), ['设置', '高级选项', '开发者选项']);
    for (const bad of ['保存', '删除', '关闭', '应用']) {
      assert.ok(!states.some((s) => s.label === bad), '不应自动收集危险按钮：' + bad);
    }
    assert.equal(hits, 0, '扫描阶段的点击不应触发真实网络请求');
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    try { hitSrv.close(); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

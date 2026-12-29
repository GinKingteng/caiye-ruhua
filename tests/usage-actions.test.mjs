// 裁页入画 · 动作计数接入测试：真实接口调用后应上报 run_tool + save_result（schema 2 action）。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const SUPPORTED = ['launch', 'active_start', 'heartbeat', 'active_end', 'exit', 'action'];

test('api/import-html 成功后上报 run_tool + save_result', { timeout: 90000 }, async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let p = {}; try { p = JSON.parse(body); seen.push(...(p.events || [])); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, schema: 2, supported_events: SUPPORTED, results: (p.events || []).map((e) => ({ eid: e.eid, status: 'accepted' })) }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const usageUrl = `http://127.0.0.1:${srv.address().port}/qingtengfang/api/usage.php`;
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-actions-'));
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: { ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: 'act-tok', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: usageUrl },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = ''; child.stderr.on('data', (b) => { err += String(b); });
  try {
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 120; i++) { if (child.exitCode !== null) break; try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {} await sleep(150); }
    assert.ok(up, '隔离 server 启动\n' + err.slice(-1050));
    const r = await fetch(base + '/api/import-html', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': 'act-tok' },
      body: JSON.stringify({ html: '<!doctype html><html><head><meta charset="utf-8"><title>T</title></head><body><h1>Hello</h1></body></html>', name: 'act.html' }),
      signal: AbortSignal.timeout(60000),
    });
    const bodyTxt = await r.text(); assert.equal(r.status, 200, bodyTxt);
    const start = Date.now();
    while (Date.now() - start < 6000) {
      if (seen.some((e) => e.type === 'action' && e.action === 'save_result')) break;
      await sleep(100);
    }
    const actions = seen.filter((e) => e.type === 'action');
    const run = actions.find((e) => e.action === 'run_tool');
    const save = actions.find((e) => e.action === 'save_result');
    assert.ok(run, '应有 run_tool action：' + JSON.stringify(actions));
    assert.ok(save, '应有 save_result action：' + JSON.stringify(actions));
    assert.equal(run.props.tool, 'html-to-axure');
    assert.equal(run.props.ok, true);
    assert.equal(save.props.tool, 'html-to-axure');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => { srv.close(r); });
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('崩溃遗留的 active_start 在下次启动补 active_end(other)', async () => {
  const { createUsage } = await import('../usage.mjs');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let p = {}; try { p = JSON.parse(body); seen.push(...(p.events || [])); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, schema: 2, supported_events: SUPPORTED, results: (p.events || []).map((e) => ({ eid: e.eid, status: 'accepted' })) }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-crash-'));
  fs.mkdirSync(path.join(dir, 'usage'), { recursive: true });
  const aid = 'abcdef1234567890';
  const sess = 'abcdef1234567890';
  fs.writeFileSync(path.join(dir, 'usage', 'queue.json'), JSON.stringify({ schema: 2, protocol: 'v2', events: [
    { eid: 'aaaaaaaaaaaaaaaa', type: 'active_start', t: Math.floor(Date.now() / 1000), version: '1.0.4', session: sess, aid, reason: 'open' },
    { eid: 'bbbbbbbbbbbbbbbb', type: 'heartbeat', t: Math.floor(Date.now() / 1000), version: '1.0.4', session: sess, aid, seq: 1, active_s: 42 },
  ] }));
  const usage = createUsage({ dataDir: dir, version: '1.0.4', endpoint: `http://127.0.0.1:${srv.address().port}/qingtengfang/api/usage.php`, test: true, flushDelayMs: 5, timeoutMs: 2000 });
  usage.start();
  try {
    const t0 = Date.now();
    while (Date.now() - t0 < 4000 && !seen.some((e) => e.type === 'active_end')) await sleep(50);
    const end = seen.find((e) => e.type === 'active_end' && e.aid === aid);
    assert.ok(end, '应补发 active_end：' + JSON.stringify(seen.map((e) => e.type)));
    assert.equal(end.reason, 'other');
    assert.equal(end.active_s, 42);
    assert.equal(end.seq, 2);
    await usage.shutdown({ reason: 'quit', timeoutMs: 2000 });
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

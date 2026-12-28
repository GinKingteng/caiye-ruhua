// 操作快照选择列表的缩略预览：按需生成、返回真实操作后的截图、可缓存、失败不影响其他画面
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
const TOKEN = 'snapshot-previews-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const HTML = fs.readFileSync(path.join(DIR, 'tests/fixtures/overlay-form-matrix.html'));

test('按操作还原：选择列表的预览接口返回不同操作后的截图并缓存', { timeout: 90000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-snapshot-previews-'));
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
    const created = await api('POST', '/api/tasks', {
      htmlBase64: HTML.toString('base64'), name: 'overlay-form-matrix.html', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true,
    });
    assert.equal(created.status, 200);
    const tid = created.json.taskId;
    const vid = created.json.versionId;
    const g = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-groups`);
    assert.equal(g.status, 200);
    const states = g.json.groups.flatMap((x) => x.states);
    assert.ok(states.length >= 2);
    const ids = states.slice(0, 5).map((s) => s.stateId);
    const url = `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=${encodeURIComponent(ids.join(','))}`;
    const pv = await api('GET', url);
    assert.equal(pv.status, 200);
    assert.equal(pv.json.ok, true);
    const urls = [];
    for (const id of ids) {
      const p = pv.json.previews[id];
      assert.equal(p.ok, true, `${id} 应有预览：${p.error || ''}`);
      assert.match(p.dataUrl, /^data:image\/jpeg;base64,/);
      const buf = Buffer.from(p.dataUrl.split(',')[1], 'base64');
      assert.ok(buf.length > 5000, '预览图不应是空白小图');
      assert.equal(buf[0], 0xFF); assert.equal(buf[1], 0xD8); // JPEG
      urls.push(p.dataUrl);
    }
    assert.equal(new Set(urls).size, ids.length, '不同操作画面应有不同预览图');
    assert.ok(ids.some((id) => pv.json.previews[id].changed === true), '应识别出会带来画面变化的操作');
    const basePv = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=__base__`);
    assert.equal(basePv.status, 200);
    assert.equal(basePv.json.previews.__base__.ok, true);
    assert.match(basePv.json.previews.__base__.dataUrl, /^data:image\/jpeg;base64,/);
    const again = await api('GET', url);
    assert.equal(again.status, 200);
    assert.ok(ids.every((id) => again.json.previews[id].cached === true), '第二次应直接读取缓存');
    const bad = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=${encodeURIComponent('bad id')}`);
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'E_INVALID_ARG');
    const unknown = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=no-such-state`);
    assert.equal(unknown.status, 200);
    assert.equal(unknown.json.previews['no-such-state'].ok, false);
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

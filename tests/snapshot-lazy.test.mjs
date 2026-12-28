// 「按操作还原」扫描/预览/采集前滚动预热：长页懒加载出来的内容与操作不能在首屏之后被漏掉
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const TOKEN = 'snapshot-lazy-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

test('按操作还原：滚动后才出现的操作能被发现、预览并生成', { timeout: 150000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-snapshot-lazy-'));
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', ZEE_PYTHON: '/usr/bin/python3',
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
    const HTML = `<!doctype html><meta charset="utf-8"><title>懒加载测试</title>
<style>body{margin:0;font:16px sans-serif}.sp{height:2200px}.box{display:none;position:fixed;inset:35% 0 auto 0;text-align:center;font-size:28px;color:#1a56db}</style>
<button id="topBtn">顶部操作</button>
<div class="sp"></div>
<div id="lazy"></div>
<div id="box" class="box">懒加载出来的内容</div>
<script>
window.addEventListener('scroll', () => {
  if ((window.scrollY || 0) < 1200) return;
  if (document.getElementById('lazyBtn')) return;
  const b = document.createElement('button');
  b.id = 'lazyBtn'; b.textContent = '懒加载操作';
  b.onclick = () => { document.getElementById('box').style.display = 'block'; };
  document.getElementById('lazy').appendChild(b);
});
document.getElementById('topBtn').onclick = () => { document.getElementById('topBtn').textContent = '顶部操作（已点）'; };
</script>`;
    const created = await api('POST', '/api/tasks', {
      htmlBase64: Buffer.from(HTML).toString('base64'), name: 'lazy-test.html', kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true,
    });
    assert.equal(created.status, 200);
    const tid = created.json.taskId, vid = created.json.versionId;
    const g = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-groups`);
    assert.equal(g.status, 200, JSON.stringify(g.json).slice(0, 200));
    const states = g.json.groups.flatMap((x) => x.states);
    const lazy = states.find((s) => s.label === '懒加载操作');
    assert.ok(lazy, '应发现滚动后才出现的操作：' + JSON.stringify(states.map((s) => s.label)));
    // 预览回放也要先滚动预热，否则懒加载按钮根本点不到
    const pv = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=${encodeURIComponent(lazy.stateId)}`);
    assert.equal(pv.status, 200);
    assert.equal(pv.json.ok, true);
    const one = pv.json.previews[lazy.stateId];
    assert.equal(one.ok, true, '懒加载操作的预览应成功：' + (one.error || ''));
    assert.match(one.dataUrl, /^data:image\/jpeg;base64,/);
    assert.equal(one.changed, true, '预览应识别出这个操作打开了内容');
    // 最终采集同样要预热：生成结果必须包含初始页 + 懒加载画面，且没有跳过
    const sub = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, {
      method: 'snapshot', rpVersion: 9, clientRequestId: 'lazy-generate', options: { selectedStateIds: [lazy.stateId] },
    });
    assert.equal(sub.status, 200, JSON.stringify(sub.json).slice(0, 200));
    assert.equal(sub.json.ok, true);
    const aid = sub.json.artifactIds[0];
    let art = null;
    for (let i = 0; i < 120; i++) {
      await sleep(700);
      const t = await api('GET', `/api/tasks/${tid}`);
      const list = t.json.artifacts || (t.json.task && t.json.task.artifacts) || (t.json.version && t.json.version.artifacts) || [];
      art = list.find((a) => a.id === aid) || null;
      if (art && ['done', 'failed', 'canceled', 'interrupted'].includes(art.status)) break;
    }
    assert.ok(art, '应能查到提交的产物');
    assert.equal(art.status, 'done', '懒加载画面应生成成功：' + JSON.stringify(art.error || art.failedStates || '').slice(0, 200) + ' / ' + err.slice(-300));
    assert.ok(!(art.snapshot && Array.isArray(art.snapshot.failedStates) && art.snapshot.failedStates.length), '不应有采集失败的画面');
    // stateCount 只数勾选的场景（不含初始页）；总页数 = 场景数 + 初始页
    const scenes = Number(art.snapshot && art.snapshot.stateCount) || 0;
    const pages = Number(art.pageCount) || 0;
    assert.ok(scenes >= 1 || pages >= 2, '应生成初始页 + 懒加载操作页，实际：scenes=' + scenes + ' pages=' + pages);
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

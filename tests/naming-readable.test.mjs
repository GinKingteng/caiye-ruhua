// 命名可读：tabs 动态面板用页签组名、状态用页签名称、按钮用文字（中文名）
// 修复前：tabs 面板 name=panel_html_div_3、状态名恒为「状态N」、button 默认落到「区块 N」（KIND_CN 没有 button 的文案）。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const RP_READ = fs.realpathSync(path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

const TABS_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>订单中心</title>
<style>
body{margin:0;padding:24px;font:14px sans-serif}
.tabs{display:flex;gap:8px}
.tabs button{padding:8px 14px;border:1px solid #cbd5e1;background:#fff}
.panel{padding:12px;border:1px solid #e5e7eb;margin-top:8px}
</style></head><body>
<div role="tablist" aria-label="订单管理页签" class="tabs">
  <button id="t1" role="tab" aria-controls="p1" aria-expanded="true">订单列表</button>
  <button id="t2" role="tab" aria-controls="p2" aria-expanded="false">售后工单</button>
  <button id="t3" role="tab" aria-controls="p3" aria-expanded="false">发货管理</button>
</div>
<div id="p1" class="panel">订单列表的内容</div>
<div id="p2" class="panel" style="display:none">售后工单的内容</div>
<div id="p3" class="panel" style="display:none">发货管理的内容</div>
<button id="submit" type="button">提交订单</button>
</body></html>`;

test('隔离实例：tabs 面板=页签组名、状态=页签名称、按钮=文字；rp-read 读回同名', { timeout: 300000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-naming-readable-'));
  const port = await freePort();
  const TOKEN = 'naming-readable-token';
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
    const jobId = 'naming' + Date.now().toString(36);
    const resp = await fetch(base + '/api/import-html', {
      method: 'POST', headers: H,
      body: JSON.stringify({ html: TABS_HTML, name: 'naming-tabs.html', rpVersion: 11, jobId }),
    });
    const j = await resp.json();
    assert.equal(resp.status, 200, JSON.stringify(j).slice(0, 400) + ' / ' + err.slice(-600));
    assert.equal(j.ok, true);
    const rp1 = fs.readFileSync(path.join(iso, 'out', 'import-' + jobId + '.rp1'), 'utf8');
    // 面板：name=页签组名（role=tablist 的 aria-label）
    const panel = /dynamic-panel #(\S+) \[[^\]]*\] name="([^"]*)"/.exec(rp1);
    assert.ok(panel, 'rp1 应包含 tabs 折叠出的 dynamic-panel：' + rp1.split('\n').filter((l) => /dynamic-panel/.test(l)).join(' | ').slice(0, 300));
    assert.equal(panel[2], '订单管理页签', '面板名应为页签组名（aria-label）');
    // 状态：name=页签名称
    const stateNames = [...rp1.matchAll(/:state (s\d+) name="([^"]*)"/g)].map((m) => m[2]);
    assert.deepEqual(stateNames, ['订单列表', '售后工单', '发货管理'], '状态名应为页签名称');
    assert.ok(!/状态[1-3]/.test(stateNames.join('|')), '状态名不应再是「状态N」');
    // 按钮：name=按钮文字（中文名），不再是「区块 N」
    const submit = /button #submit \[[^\]]*\] "提交订单"[^\n]*name="([^"]*)"/.exec(rp1);
    assert.ok(submit, 'rp1 应包含提交按钮');
    assert.equal(submit[1], '提交订单', '按钮名应为按钮文字');
    assert.ok(!/button #submit[^\n]*name="区块/.test(rp1), '按钮不应叫「区块 N」');
    // .rp 读回：面板/状态名一致
    const rpPath = j.rpPath || j.built?.rpPath;
    assert.ok(rpPath && fs.existsSync(rpPath), '应产出 .rp：' + String(rpPath));
    const rr = spawnSync(process.execPath, [RP_READ, rpPath, '--json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.equal(rr.status, 0, String(rr.stderr || '').slice(0, 300));
    const rp = JSON.parse(rr.stdout);
    assert.equal(rp.problems.length, 0, JSON.stringify(rp.problems).slice(0, 300));
    const page = rp.pages[0];
    const dp = (page.widgets || []).find((w) => w.type === 'DynamicPanel' || (w.panel && w.panel.length));
    assert.ok(dp, 'rp 里应有动态面板：' + (page.widgets || []).map((w) => w.type).join(','));
    assert.equal(dp.name, '订单管理页签', '面板name 应为页签组名');
    assert.deepEqual((dp.panel || []).map((s) => s.name), ['订单列表', '售后工单', '发货管理'], '面板状态名应为页签名称');
    const submitW = (page.widgets || []).find((w) => w.name === '提交订单');
    assert.ok(submitW, '按钮在 .rp 里应按文字命名（提交订单）');
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

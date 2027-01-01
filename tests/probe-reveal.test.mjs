// R-01（2027-01-01）：探针 probe-reveal——点击后隐藏元素出现（或可见元素消失）、再点不恢复、也不是浮层
// （如「保存」→ 显示表单错误提示）。修复前这类点击被当 click-no-overlay / drifted 丢掉（houtai 保存/确认删除无动作）。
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
const TOKEN = 'probe-reveal-token';
const FREE_PORT = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('保存按钮点击显示隐藏的错误提示 → probe-reveal 转成 show（错误提示初始 hidden）', { timeout: 180000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-probe-reveal-'));
  const port = await FREE_PORT();
  const env = { ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN, PROTO_USAGE_DISABLED: '1', PROTO_DISABLE_TASKS: '1' };
  if (!env.CHROME_PATH) env.CHROME_PATH = process.env.CHROME_PATH || process.env.CHROME_BIN || '';
  const child = spawn(process.execPath, [SERVER], { cwd: DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (b) => { stderr += String(b); });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 120; i++) { if (child.exitCode !== null) break; try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {} await sleep(200); }
    assert.ok(up, '隔离 server 未启动：' + stderr.slice(-800));
    const html = fs.readFileSync(path.join(DIR, 'tests/fixtures/click-reveal.html')).toString('utf8');
    const r = await fetch(base + '/api/import-html', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN }, body: JSON.stringify({ html, name: 'click-reveal.html', rpVersion: 11 }) });
    const j = await r.json();
    assert.equal(j.ok, true, '转换应成功：' + JSON.stringify(j).slice(0, 300));
    const outDir = path.join(iso, 'out');
    const rp1s = fs.readdirSync(outDir).filter((f) => f.endsWith('.rp1')).map((f) => path.join(outDir, f));
    assert.ok(rp1s.length, '应有生成的 rp1');
    const text = fs.readFileSync(rp1s.at(-1), 'utf8');
    const lines = text.split('\n');
    // 保存按钮的 click 里应有 show target=err
    const bi = lines.findIndex((l) => /button #/.test(l) && /"保存"/.test(l) && /name="保存"/.test(l));
    assert.ok(bi >= 0, '应能找到「保存」按钮：' + text.split('\n').filter((l) => /button #/.test(l)).slice(0, 4).join(' | ').slice(0, 200));
    const block = lines.slice(bi, bi + 10).join('\n');
    assert.match(block, /show target=err\b|"type":"show","target":"err"/, '保存按钮应有 show target=err（行内或内联 JSON）：' + block.slice(0, 300));
    // 错误提示初始 hidden（否则常驻显示）
    const el = lines.find((l) => /label #err\b/.test(l));
    assert.ok(el, '应能找到 err 元素');
    assert.match(el, /hidden=true/, '错误提示初始应 hidden：' + el.slice(0, 160));
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

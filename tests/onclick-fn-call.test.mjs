// R-01（2027-01-01）：内联 onclick 只是调用页面函数（onclick="askDelete(1)"，函数体里 openModal('deleteModal') / classList.add）
// 时，探针必须把它当候选点开并采集：删除 → 显示确认删除弹窗；取消 → 隐藏。
// 修复前：探针候选打分只看按钮文字/open/show 等关键字 → 「删除」score 0 → 从不点击 → 弹窗触发丢失。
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
const TOKEN = 'onclick-fn-token';
const FREE_PORT = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('onclick 调用页面函数（askDelete）→ 探针点开折叠弹窗并生成 show/hide', { timeout: 180000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-onclick-fn-'));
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
    const html = fs.readFileSync(path.join(DIR, 'tests/fixtures/onclick-fn-call.html')).toString('utf8');
    const r = await fetch(base + '/api/import-html', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN }, body: JSON.stringify({ html, name: 'onclick-fn-call.html', rpVersion: 11 }) });
    const j = await r.json();
    assert.equal(j.ok, true, '转换应成功：' + JSON.stringify(j).slice(0, 300));
    const outDir = path.join(iso, 'out');
    const rp1s = fs.readdirSync(outDir).filter((f) => f.endsWith('.rp1')).map((f) => path.join(outDir, f));
    assert.ok(rp1s.length, '应有生成的 rp1');
    const text = fs.readFileSync(rp1s[0], 'utf8');
    // 弹窗折叠成动态面板（名字含「确认删除」，hidden）
    const panelLine = text.split('\n').find((l) => /^\s*dynamic-panel #panel_/.test(l) && /确认删除/.test(l));
    assert.ok(panelLine, '确认删除弹窗应被折叠成动态面板并 hidden；rp1 面板：' + text.split('\n').filter((l) => /dynamic-panel #/.test(l)).join(' | ').slice(0, 200));
    const pid = /dynamic-panel #(\S+)/.exec(panelLine)[1];
    // 删除按钮的 click 里应有 show 目标面板 + 置顶
    const lines = text.split('\n');
    const delIdx = lines.findIndex((l) => /button #[^\s]+ \[[^\]]*\] "删除"/.test(l) || /name="删除"/.test(l));
    assert.ok(delIdx >= 0, '应能找到「删除」按钮');
    const block = lines.slice(delIdx, delIdx + 8).join('\n');
    assert.ok(new RegExp('show target=' + pid + '(\\s|$| )').test(block), '删除按钮应有 show 目标 ' + pid + '，实际：' + block.slice(0, 220));
    assert.ok(/bring-to-front target=/.test(block), '删除按钮 show 后应有 bring-to-front 置顶：' + block.slice(0, 220));
    // 取消按钮 hide 目标面板 + send-to-back
    const cancelIdx = lines.findIndex((l) => /取消/.test(l) && /button #/.test(l));
    assert.ok(cancelIdx >= 0, '应能找到「取消」按钮');
    const cblock = lines.slice(cancelIdx, cancelIdx + 6).join('\n');
    assert.ok(new RegExp('hide target=' + pid + '(\\s|$| )').test(cblock), '取消按钮应有 hide 目标 ' + pid + '，实际：' + cblock.slice(0, 200));
    assert.ok(/send-to-back target=/.test(cblock), '取消按钮 hide 后应有 send-to-back：' + cblock.slice(0, 200));
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

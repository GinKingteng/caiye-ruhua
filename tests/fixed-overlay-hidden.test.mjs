// 回归（2027-01-01 真实命中遮挡事故）：交互才出现的固定浮层（弹窗 / toast）的固定包装 dynamic-panel
// 必须初始 hidden 且置于底层（box #root 第一个子），否则它是「可见空壳面板」盖住页面、菜单点不动。
// 另覆盖：页面普通元素不应被 hidden。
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
const TOKEN = 'fixed-overlay-token';
const FREE_PORT = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('固定浮层（弹窗/toast）面板初始 hidden 并置于底层；普通元素不 hidden', { timeout: 180000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-fixed-overlay-'));
  const port = await FREE_PORT();
  const env = { ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN, PROTO_USAGE_DISABLED: '1', PROTO_DISABLE_TASK_WORKER: '1' };
  if (!env.CHROME_PATH) env.CHROME_PATH = process.env.CHROME_PATH || process.env.CHROME_BIN || '';
  const child = spawn(process.execPath, [SERVER], { cwd: DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (b) => { stderr += String(b); });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 120; i++) { if (child.exitCode !== null) break; try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {} await sleep(200); }
    assert.ok(up, '隔离 server 未启动：' + stderr.slice(-800));
    const html = fs.readFileSync(path.join(DIR, 'tests/fixtures/fixed-overlay-hidden.html'));
    const r = await fetch(base + '/api/import-html', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN }, body: JSON.stringify({ html: html.toString('utf8'), name: 'fixed-overlay-hidden.html', rpVersion: 11 }) });
    const j = await r.json();
    assert.equal(j.ok, true, '转换应成功：' + JSON.stringify(j).slice(0, 300));
    // rp1 与 rp 不同前缀：OUT 下取最新 *.rp1
    const outDir = path.join(iso, 'out');
    const rp1s = fs.readdirSync(outDir).filter((f) => f.endsWith('.rp1')).map((f) => path.join(outDir, f));
    assert.ok(rp1s.length, '应有生成的 rp1');
    const text = fs.readFileSync(rp1s[0], 'utf8');
    const lines = text.split('\n');
    // 弹窗折叠成 lightbox 动态面板：必须初始 hidden（否则可见空壳盖住页面）
    const lightboxPanels = lines.filter((l) => /^\s*dynamic-panel #panel_/.test(l));
    assert.ok(lightboxPanels.length >= 1, '弹窗应折叠成 panel_* dynamic-panel');
    for (const l of lightboxPanels) assert.match(l, /hidden=true/, '弹窗面板必须初始隐藏：' + l.slice(0, 100));
    // 固定浮层（如 houtai 的 pinPanel_toastWrap / pinPanel_userModal）：若被包装成 pinPanel_*，
    // 必须初始 hidden 且位于 box #root 的第一个子位置（置于底层）——否则真实鼠标会被空壳面板挡住。
    const panelLines = lines.filter((l) => /^\s*dynamic-panel #pinPanel_/.test(l));
    for (const l of panelLines) assert.match(l, /hidden=true/, '固定浮层面板必须初始隐藏：' + l.slice(0, 100));
    if (panelLines.length) {
      const rootIdx = lines.findIndex((l) => /^  box #root\b/.test(l));
      assert.ok(rootIdx >= 0, '应能找到 box #root');
      const firstChild = lines.slice(rootIdx + 1).find((l) => /^    [a-z]/.test(l));
      assert.match(firstChild || '', /dynamic-panel #pinPanel_/, '固定浮层面板应放在 box #root 的第一个子位置（置于底层），实际：' + String(firstChild).slice(0, 90));
    }
    // 普通元素（菜单文字「首页」等）不应 hidden
    const homeLines = lines.filter((l) => /首页/.test(l) && /^ {4,}[a-z]/.test(l));
    assert.ok(homeLines.length > 0, '应能定位到普通菜单元素「首页」');
    for (const l of homeLines) assert.ok(!/hidden=true/.test(l), '普通菜单/文字不应被 hidden：' + l.slice(0, 100));
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

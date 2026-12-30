// run2-disclose：第二轮修复包 C 回归（交互丢失披露 + 移动视口 + 官方预览默认视口）
// 红→绿：先在旧代码上跑，前两组断言应失败；修复后全绿。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const FIX = (n) => path.join(DIR, 'tests/fixtures', n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const BUNDLED_PY = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
const BUNDLED_SITE = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
const PYBIN = fs.existsSync(BUNDLED_PY) ? BUNDLED_PY : null;

let child = null;
let iso = null;
let BASE = '';
let errText = '';
const TOKEN = 'run2-disclose-token';
const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };

async function postImport(name, opts = {}) {
  const html = fs.readFileSync(FIX(name), 'utf8');
  const jobId = 'r2' + Math.random().toString(36).slice(2, 10);
  const resp = await fetch(BASE + '/api/import-html', {
    method: 'POST', headers: H,
    body: JSON.stringify({ html, name, rpVersion: '11', jobId, ...opts }),
    signal: AbortSignal.timeout(180000),
  });
  const t = await resp.text();
  let data; try { data = JSON.parse(t); } catch { data = { raw: t.slice(0, 400) }; }
  return { status: resp.status, data, jobId };
}

before(async () => {
  iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-run2-disclose-'));
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
    PROTO_API_TOKEN: TOKEN, PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
    PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
    ZEE_CHROME_NO_SANDBOX: process.env.ZEE_CHROME_NO_SANDBOX ?? '1',
  };
  if (PYBIN) {
    fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
    fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: PYBIN }));
    env.PYTHONPATH = [BUNDLED_SITE, process.env.PYTHONPATH].filter(Boolean).join(':');
  }
  child = spawn(process.execPath, [SERVER], { cwd: DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', (b) => { errText += String(b); });
  BASE = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 160; i++) {
    if (child.exitCode !== null) break;
    try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  assert.ok(up, '隔离 server 未启动\n' + errText.slice(-1500));
});

after(async () => {
  try { child && child.kill('SIGTERM'); } catch {}
  await sleep(300);
  try { iso && fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
});

const droppedWarning = (ws) => (Array.isArray(ws) ? ws : []).find((w) => /交互还原提示/.test(w) && /未转换/.test(w));

test('交互丢失必须进 warnings：detected>0 且 dropped>0 时生成人话提示（响应 + 历史）', { timeout: 300000 }, async () => {
  const r = await postImport('run2-disclose-drop.html');
  const d = r.data || {};
  assert.equal(r.status, 200, JSON.stringify(d).slice(0, 400));
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 400));
  const sum = d.interactionSummary || {};
  assert.ok(Number(sum.detected) > 0, '应检测到交互：' + JSON.stringify(sum).slice(0, 300));
  assert.ok(Number(sum.dropped) > 0, '应有未转换交互：' + JSON.stringify(sum).slice(0, 300));
  const w = droppedWarning(d.warnings);
  assert.ok(w, 'result.warnings 应含「交互还原提示 … 未转换 …」：' + JSON.stringify(d.warnings));
  assert.match(w, new RegExp(`检测到\\s*${sum.detected}\\s*个交互`));
  assert.match(w, new RegExp(`已转换为\\s*${sum.converted}\\s*个`));
  assert.match(w, new RegExp(`${sum.dropped}\\s*个未转换`));
  assert.ok(/手动补/.test(w), '要明确告知未转换交互需要手动补：' + w);
  // 多视图汇总去重：只有一条交互提示
  const hits = (d.warnings || []).filter((x) => /交互还原提示/.test(x));
  assert.equal(hits.length, 1, '交互提示只应有一条（多视图汇总去重）');

  // 历史记录同样带这条 warning（已有 warnings 链路）
  const hist = await (await fetch(BASE + '/api/history?id=' + encodeURIComponent(r.jobId), { headers: H })).json();
  const rec = (hist.items || [])[0];
  assert.ok(rec, '历史应可查到该 job：' + JSON.stringify(hist).slice(0, 300));
  assert.ok(droppedWarning(rec.warnings), '历史记录 warnings 应含交互提示：' + JSON.stringify(rec.warnings));
});

test('没有丢弃交互的页面不新增噪音 warning', { timeout: 300000 }, async () => {
  const r = await postImport('cards.html');
  const d = r.data || {};
  assert.equal(r.status, 200, JSON.stringify(d).slice(0, 300));
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 300));
  const sum = d.interactionSummary || {};
  assert.ok(!(Number(sum.detected) > 0 && Number(sum.dropped) > 0), 'cards.html 不应有丢弃交互：' + JSON.stringify(sum).slice(0, 300));
  assert.equal(droppedWarning(d.warnings), undefined, '无丢弃时不应出现交互提示：' + JSON.stringify(d.warnings));
});

test('移动视口识别：meta device-width + .app max-width:430 → 按移动出稿', { timeout: 300000 }, async () => {
  const r = await postImport('mobile-meta-maxwidth.html');
  const d = r.data || {};
  assert.equal(r.status, 200, JSON.stringify(d).slice(0, 400));
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 400));
  assert.ok(d.source && Number(d.source.w) <= 480, 'source.w 应 ≤ 480，实际：' + JSON.stringify(d.source));
  assert.equal(Number(d.source.w), 430, '应取页面设计的 max-width 430');
  assert.ok((d.warnings || []).some((w) => /按移动端视口\s*430×812\s*出稿/.test(w)), '应有移动端出稿提示：' + JSON.stringify(d.warnings));
  // 画布（rp1）按移动尺寸，不出现 1440 画布
  const rp1File = fs.readdirSync(path.dirname(d.rpPath)).filter((f) => f.startsWith('import-') && f.endsWith('.rp1'))
    .map((f) => ({ f, m: fs.statSync(path.join(path.dirname(d.rpPath), f)).mtimeMs })).sort((a, b) => b.m - a.m)[0];
  assert.ok(rp1File, '应产出 rp1');
  const rp1 = fs.readFileSync(path.join(path.dirname(d.rpPath), rp1File.f), 'utf8');
  const pm = rp1.match(/^page\s+#page_1\s+\[(\d+)x(\d+)\]/m);
  assert.ok(pm, 'rp1 应含 page #page_1 画布定义');
  assert.equal(Number(pm[1]), 430, '画布宽应为 430 而不是 1440：' + pm[0]);
  assert.equal(Number(pm[2]), 812, '画布高应为 812：' + pm[0]);
});

test('官方预览默认视口为 1440×900，且 M7b 显式传 1440 不被改动', () => {
  const src = fs.readFileSync(path.join(DIR, 'scripts/fidelity/axure-official-preview.mjs'), 'utf8');
  assert.match(src, /viewport:\s*\{\s*width:\s*1440,\s*height:\s*900\s*\}/, '默认 viewport 应为 1440×900');
  assert.ok(!/viewport:\s*\{\s*width:\s*1280,\s*height:\s*900\s*\}/.test(src), '不应再默认 1280×900');
  // 帮助文本同步
  assert.ok(!/默认\s*1280x900/.test(src), '帮助文本应同步为 1440x900');
  assert.match(src, /默认\s*1440x900/, '帮助文本应说明默认 1440x900');
  const m7b = fs.readFileSync(path.join(DIR, 'scripts/fidelity/m7b.mjs'), 'utf8');
  assert.match(m7b, /M7B_VIEWPORT\s*=\s*\{\s*width:\s*1440,\s*height:\s*900/, 'M7b 视口常量应保持 1440×900');
  assert.match(m7b, /'--viewport',\s*`\$\{M7B_VIEWPORT\.width\}x\$\{M7B_VIEWPORT\.height\}`/, 'M7b 应显式传 --viewport 1440x900');
});

// 可选：真实用户页回归（CI 无证据目录时 skip；本地设 CAIYE_EVIDENCE_DIR=.../2026-12-30-caiye-core 即可跑）
const EVIDENCE_DIR = process.env.CAIYE_EVIDENCE_DIR || '';
const realPage = (u) => path.join(EVIDENCE_DIR, 'user-trials', u, 'page.html');
const HAS_REAL = !!EVIDENCE_DIR && ['u3', 'u5', 'u10'].every((u) => fs.existsSync(realPage(u)));

async function postReal(u) {
  const html = fs.readFileSync(realPage(u), 'utf8');
  const jobId = 'r2real' + Math.random().toString(36).slice(2, 8);
  const resp = await fetch(BASE + '/api/import-html', {
    method: 'POST', headers: H,
    body: JSON.stringify({ html, name: u + '-page.html', rpVersion: '11', jobId }),
    signal: AbortSignal.timeout(300000),
  });
  const t = await resp.text();
  let data; try { data = JSON.parse(t); } catch { data = { raw: t.slice(0, 300) }; }
  return { status: resp.status, data };
}

test('真实用户页（可选）：u3/u5 交互丢失进 warnings，u10 按移动 430 出稿', { skip: !HAS_REAL, timeout: 900000 }, async () => {
  for (const u of ['u3', 'u5']) {
    const r = await postReal(u);
    const d = r.data || {};
    assert.equal(r.status, 200, u + ' ' + JSON.stringify(d).slice(0, 300));
    assert.equal(d.ok, true, u + ' ' + JSON.stringify(d).slice(0, 300));
    const sum = d.interactionSummary || {};
    assert.ok(Number(sum.detected) > 0 && Number(sum.dropped) > 0, u + ' 应有丢弃交互：' + JSON.stringify(sum).slice(0, 300));
    const w = droppedWarning(d.warnings);
    assert.ok(w, u + ' warnings 应含交互还原提示：' + JSON.stringify(d.warnings));
    assert.match(w, new RegExp(`检测到\\s*${sum.detected}\\s*个交互`), u);
    assert.match(w, new RegExp(`${sum.dropped}\\s*个未转换`), u);
  }
  const r10 = await postReal('u10');
  const d10 = r10.data || {};
  assert.equal(r10.status, 200, 'u10 ' + JSON.stringify(d10).slice(0, 300));
  assert.equal(d10.ok, true, 'u10 ' + JSON.stringify(d10).slice(0, 300));
  assert.ok(d10.source && Number(d10.source.w) <= 480, 'u10 source.w 应 ≤480，实际 ' + JSON.stringify(d10.source));
  assert.equal(Number(d10.source.w), 430, 'u10 应取 max-width 430');
  assert.ok((d10.warnings || []).some((w) => /按移动端视口\s*430×812\s*出稿/.test(w)), 'u10 应有移动端出稿提示：' + JSON.stringify(d10.warnings));
});

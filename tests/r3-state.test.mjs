// r3-state：第三轮修复包 C（视图误克隆 / 分页器 / 筛选芯片 / 交互口径 / JS 事件监听检测）
// 红→绿：先在旧代码上跑，前四组断言应失败；修复后全绿。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildInteractionSummary } from '../scene-snapshot.mjs';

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
const TOKEN = 'r3-state-token';
const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };

async function postImport(name, opts = {}) {
  const html = fs.readFileSync(FIX(name), 'utf8');
  const jobId = 'r3s' + Math.random().toString(36).slice(2, 10);
  const resp = await fetch(BASE + '/api/import-html', {
    method: 'POST', headers: H,
    body: JSON.stringify({ html, name, rpVersion: '11', jobId, ...opts }),
    signal: AbortSignal.timeout(180000),
  });
  const t = await resp.text();
  let data; try { data = JSON.parse(t); } catch { data = { raw: t.slice(0, 400) }; }
  return { status: resp.status, data, jobId };
}

// 读最新产出的 rp1 文本（与 run2-disclose 同法）
function newestRp1(d) {
  const dir = d.rpPath ? path.dirname(d.rpPath) : '';
  if (!dir || !fs.existsSync(dir)) return '';
  const f = fs.readdirSync(dir).filter((x) => x.startsWith('import-') && x.endsWith('.rp1'))
    .map((x) => ({ x, m: fs.statSync(path.join(dir, x)).mtimeMs })).sort((a, b) => b.m - a.m)[0];
  return f ? fs.readFileSync(path.join(dir, f.x), 'utf8') : '';
}
const rp1PageCount = (rp1) => (rp1.match(/^page #page_\d+ \[/gm) || []).length;

before(async () => {
  iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-r3-state-'));
  const port = await freePort();
  const env = {
    ...process.env,
    PATH: (PYBIN ? path.dirname(PYBIN) + ':' : '') + (process.env.PATH || ''),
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

test('分页器 data-page 不拆成多视图：1 页且全部行仍在', { timeout: 300000 }, async () => {
  const r = await postImport('pager-data-page.html');
  const d = r.data || {};
  assert.equal(r.status, 200, JSON.stringify(d).slice(0, 400));
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 400));
  const rp1 = newestRp1(d);
  assert.ok(rp1, '应产出 rp1');
  const pages = rp1PageCount(rp1);
  assert.equal(pages, 1, '分页器 data-page 不应被当作视图拆页，实际页数：' + pages + ' / ' +
    JSON.stringify((rp1.match(/^page #page_\d+ \[[^\]]+\] name="[^"]*"/gm) || [])));
  assert.equal(Number(d.source && d.source.pages), 1, 'source.pages 应为 1：' + JSON.stringify(d.source));
  for (let i = 1; i <= 12; i++) {
    const tag = 'R' + String(i).padStart(2, '0');
    assert.ok(rp1.includes(tag), '单页应仍包含全部行（缺 ' + tag + '）');
  }
});

test('筛选芯片（.chips / data-city）不拆成多视图：1 页且卡片仍在', { timeout: 300000 }, async () => {
  const r = await postImport('filter-chips.html');
  const d = r.data || {};
  assert.equal(r.status, 200, JSON.stringify(d).slice(0, 400));
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 400));
  const rp1 = newestRp1(d);
  assert.ok(rp1, '应产出 rp1');
  const pages = rp1PageCount(rp1);
  assert.equal(pages, 1, '筛选芯片不应被当作视图拆页，实际页数：' + pages + ' / ' +
    JSON.stringify((rp1.match(/^page #page_\d+ \[[^\]]+\] name="[^"]*"/gm) || [])));
  assert.ok(rp1.includes('前端工程师') && rp1.includes('产品经理') && rp1.includes('数据分析师'), '筛选不应丢卡片内容');
});

test('真正多视图不回归：spa-tabs 仍生成两页并注入 goto', { timeout: 300000 }, async () => {
  const r = await postImport('spa-tabs.html');
  const d = r.data || {};
  assert.equal(r.status, 200, JSON.stringify(d).slice(0, 400));
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 400));
  const rp1 = newestRp1(d);
  const pages = rp1PageCount(rp1);
  assert.ok(pages >= 2, 'spa-tabs 应仍是多视图（≥2 页），实际：' + pages);
  assert.ok(/name="[^"]*负荷配置[^"]*"/.test(rp1) && /name="[^"]*发电配置[^"]*"/.test(rp1),
    '应保留 负荷配置/发电配置 两页：' + JSON.stringify((rp1.match(/^page #page_\d+ \[[^\]]+\] name="[^"]*"/gm) || [])));
  assert.ok((rp1.match(/goto page_\d+/g) || []).length >= 2, '多视图间应仍注入 goto 跳转');
});

test('交互口径自洽：detected = converted + dropped + skipped，skippedByKind 合计 ≤ detected', () => {
  const rp1 = 'rp/1 target=9 name="t"\npage #page_1 [100x100] name="01 p"\n  button #b [20x20] "去" x=0 y=0';
  const sum = buildInteractionSummary({
    rp1Text: rp1,
    importSummaries: [{
      behaviorReport: {
        detected: 3, converted: 0, dropped: 3,
        items: [
          { trigger: 'href', status: 'dropped', reason: '超出受支持的静态 DOM 动作范围。' },
          { trigger: 'href', status: 'dropped', reason: '超出受支持的静态 DOM 动作范围。' },
          { trigger: 'href', status: 'dropped', reason: '超出受支持的静态 DOM 动作范围。' },
        ],
      },
      interactionReport: {
        detected: 1, converted: 0, dropped: 1,
        items: [
          { kind: 'form', status: 'dropped', reason: '触发元素没有对应的可编辑元件' },
          // 面板折叠失败的诊断条目：不是一次独立的 detected 交互，不能重复计入 skippedByKind
          { kind: 'tabs', status: 'panel-skipped', reason: '同一个内容被多个标签页共用，无法拆成互斥状态' },
          { kind: 'tabs', status: 'panel-skipped', reason: '同一个内容被多个标签页共用，无法拆成互斥状态' },
        ],
      },
      interactionsSkipped: [{ kind: 'tabs', reason: 'aria 标签组只有 1 个可切换按钮，形成不了互斥切换' }],
    }],
  });
  assert.equal(sum.detected, 5, 'detected 应把 skipped 也计入：' + JSON.stringify(sum));
  assert.equal(sum.converted, 0);
  assert.equal(sum.dropped, 4);
  assert.equal(sum.skipped, 1);
  assert.equal(sum.detected, sum.converted + sum.dropped + sum.skipped, 'detected = converted + dropped + skipped');
  const kindTotal = Object.values(sum.skippedByKind || {}).reduce((a, b) => a + Number(b || 0), 0);
  assert.ok(kindTotal <= sum.detected, 'skippedByKind 合计（' + kindTotal + '）不能超过 detected（' + sum.detected + '）：' + JSON.stringify(sum.skippedByKind));
  assert.equal(sum.skippedByKind.href, 3, JSON.stringify(sum.skippedByKind));
  assert.equal(sum.skippedByKind.tabs, 1, '面板折叠失败诊断条目不应重复计入 tabs：' + JSON.stringify(sum.skippedByKind));
  assert.equal(sum.skippedByKind.form, 1, JSON.stringify(sum.skippedByKind));
});

test('JS 事件监听（变量/querySelectorAll 绑定）计入 detected 并披露', { timeout: 300000 }, async () => {
  const r = await postImport('r3-js-listeners.html');
  const d = r.data || {};
  assert.equal(r.status, 200, JSON.stringify(d).slice(0, 400));
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 400));
  const sum = d.interactionSummary || {};
  assert.ok(Number(sum.detected) >= 4, '变量与 querySelectorAll 绑定的 click/keydown 监听应计入 detected：' + JSON.stringify(sum).slice(0, 500));
  assert.ok(Number(sum.dropped) >= 4, '未转换的 JS 监听应计入 dropped：' + JSON.stringify(sum).slice(0, 500));
  assert.ok(sum.listenersByEvent && Number(sum.listenersByEvent.click) >= 3, '应识别 3 个 click 监听（1 按钮 + 2 开关）：' + JSON.stringify(sum.listenersByEvent));
  assert.ok(sum.listenersByEvent && Number(sum.listenersByEvent.keydown) >= 1, '应识别 document keydown 监听：' + JSON.stringify(sum.listenersByEvent));
  const w = (d.warnings || []).find((x) => /JS 事件监听未转换/.test(x));
  assert.ok(w, 'warnings 应明确披露「JS 事件监听未转换」：' + JSON.stringify(d.warnings));
  assert.match(w, /JS 事件监听未转换/);
});

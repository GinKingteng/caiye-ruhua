// 第二轮 D 包（布局定位）红→绿断言：
//   ① sticky/fixed 保留首屏位置：长页面（>1500px）+ html{scroll-behavior:smooth} +
//      sticky 页头 + fixed 底栏/悬浮按钮。修复前：回顶的 smooth 动画未结束就采集（sticky/fixed
//      被量到页面底部附近），且 fixed 底栏被 __ziFixedShift 整体平移到整页底部。
//      修复后：页头 y≈0–80，底栏 y≈视口底部（900 视口下 820–900），不再落到页尾；
//      原有「滚动时不会固定在视口」warning 文案不变。
//   ② 中继器横向锚点对齐：数据行前几列是嵌套多行结构（嵌套 Layer），修复前用
//      「首个直接子 VectorShape」坐标当锚点 → 取到第 4 列 x（整表右移）；修复后与
//      表头行左边界/表格容器左边界对齐，右边界不超出设计宽。
// 隔离实例（随机 PORT + 临时 PROTO_DATA/PROTO_OUT/PROTO_API_TOKEN），测完清理。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

let iso, port, child, base, childErr = '';
const TOKEN = 'run2-layout-token';

before(async () => {
  iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-run2-layout-'));
  fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
  port = await freePort();
  const py = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
  const pySite = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
  const hasPy = fs.existsSync(py);
  if (hasPy) fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: py }));
  child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
      PROTO_API_TOKEN: TOKEN, PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
      PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
      ZEE_CHROME_NO_SANDBOX: process.env.ZEE_CHROME_NO_SANDBOX || '1',
      ...(hasPy ? { PYTHONPATH: [pySite, process.env.PYTHONPATH].filter(Boolean).join(':'), ZEE_PYTHON: py } : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', b => { childErr += String(b); });
  base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) break;
    try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  assert.ok(up, '隔离 server 未启动\n' + childErr.slice(-1500));
});

after(async () => {
  try { if (child && child.exitCode === null) child.kill('SIGTERM'); } catch {}
  await sleep(300);
  try { if (iso) fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
});

const convert = async (fixture, rpVersion = 11) => {
  const html = fs.readFileSync(path.join(fixture.startsWith('tests/') ? DIR : path.join(DIR, 'tests', 'fixtures'), fixture), 'utf8');
  const r = await fetch(base + '/api/import-html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN },
    body: JSON.stringify({ html, name: path.basename(fixture), rpVersion }),
    signal: AbortSignal.timeout(240000),
  });
  const t = await r.text();
  let data; try { data = JSON.parse(t); } catch { data = { ok: false, error: t.slice(0, 400) }; }
  return { status: r.status, data };
};

const loadRp = async rpPath => {
  const { readRp } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs')).href);
  const rp = readRp(fs.readFileSync(rpPath), { full: true, path: rpPath, includeMasterWidgets: true });
  // fixed→pin 后 fixed 元素在面板状态里 → containedWidgets（面板状态内元件）一并纳入按文字查找
  return { rp, widgets: [...rp.pages.flatMap(p => p.widgets || []), ...(rp.containedWidgets || [])] };
};

test('D1 sticky/fixed：sticky 页头与 fixed 底栏/悬浮按钮保留首屏视口初始位置（不在页尾）', { timeout: 300000 }, async () => {
  const { status, data } = await convert('sticky-fixed-pos.html', 11);
  assert.equal(status, 200, JSON.stringify(data).slice(0, 300) + ' / ' + childErr.slice(-800));
  assert.equal(data.ok, true, 'sticky-fixed-pos v11 转换应成功: ' + JSON.stringify(data).slice(0, 500));
  assert.ok(data.rpPath && fs.existsSync(data.rpPath), '应产出 .rp');
  assert.ok(Number(data.source?.h) > 1500, '夹具页高应 > 1500（实际 source.h=' + data.source?.h + '）');
  // 预热必须真正回到顶部再采集：smooth 滚动动画没结束时 atTop 为 false
  assert.equal(data.source?.scroll?.atTop, true, 'scroll 预热回顶后应确实位于顶部: ' + JSON.stringify(data.source?.scroll));

  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  const stickyWarn = warnings.find(w => /sticky/.test(w) && w.includes('按初始位置静态还原'));
  assert.ok(stickyWarn, '应保留 sticky/fixed 静态还原 warning（文案不变）: ' + warnings.join(' | ').slice(0, 400));
  assert.ok(stickyWarn.includes('滚动时不会固定在视口'), 'warning 仍说明滚动时不会固定: ' + stickyWarn);

  const { rp, widgets } = await loadRp(data.rpPath);
  assert.equal(rp.counts.danglingRefs, 0, '不应有悬空引用');

  const findByText = re => widgets.filter(w => re.test(String(w.text || '')) || re.test(String(w.name || '')));
  // fixed→pin 后 fixed 元素在单态 DynamicPanel 里（containedWidgets 的 container 记面板名，坐标是面板内相对坐标）：
  // 按文字定位时要叠加面板的 y 才是页面绝对 y。
  const pageLevel = rp.pages.flatMap(p => p.widgets || []);
  const absYOf = (w) => {
    let y = Number(w.y) || 0;
    for (const c of (w.container || [])) {
      const nm = String(c).replace(/\([^)]*\)\s*$/, '');
      const par = pageLevel.find(x => x.name === nm && !(x.container && x.container.length));
      if (par) y += Number(par.y) || 0;
    }
    return y;
  };

  // sticky 页头：首屏顶部 y≈0–80
  const headerHits = findByText(/STICKY HEADER/);
  assert.ok(headerHits.length >= 1, 'rp 中应能按文字找到 sticky 页头');
  const headerY = Math.min(...headerHits.map(absYOf));
  assert.ok(headerY >= 0 && headerY <= 80, `sticky 页头 y 应在首屏顶部 [0,80]，实际 ${headerY}`);

  // fixed 底栏：900 视口底部附近 y≈820–900，且不能落到整页底部
  const barHits = findByText(/FIXED BOTTOM BAR/);
  assert.ok(barHits.length >= 1, 'rp 中应能按文字找到 fixed 底栏');
  const bar = barHits.slice().sort((a, b) => absYOf(a) - absYOf(b))[0];
  const barY = absYOf(bar);
  assert.ok(barY >= 820 && barY <= 900, `fixed 底栏 y 应在 900 视口底部附近 [820,900]，实际 ${barY}`);
  assert.ok(barY + (bar.h || 0) <= 905, `fixed 底栏不应超出 900 视口底部：y=${barY}, h=${bar.h}`);
  assert.ok(barY < Number(data.source.h) - 1000, `fixed 底栏不得被搬到整页底部：y=${barY}, pageH=${data.source.h}`);

  // 悬浮按钮（fixed）：首屏下半部，不能被平移到页尾
  const floatHits = findByText(/FLOAT HELP/);
  if (floatHits.length) {
    const fy = Math.min(...floatHits.map(absYOf));
    assert.ok(fy >= 600 && fy <= 880, `fixed 悬浮按钮 y 应在首屏下部 [600,880]，实际 ${fy}`);
    assert.ok(fy < Number(data.source.h) - 1000, `fixed 悬浮按钮不得被搬到整页底部：y=${fy}, pageH=${data.source.h}`);
  }
});

test('D2 中继器锚点：行首嵌套组时 Repeater x 与表头/表格容器左边界对齐，不撑宽页面', { timeout: 300000 }, async () => {
  const { status, data } = await convert('repeater-nested-row.html', 11);
  assert.equal(status, 200, JSON.stringify(data).slice(0, 300) + ' / ' + childErr.slice(-800));
  assert.equal(data.ok, true, 'repeater-nested-row v11 转换应成功: ' + JSON.stringify(data).slice(0, 500));
  const repReport = (data.nativeRepeaters || []).find(r => r.ok);
  assert.ok(repReport, '应物化出至少一个中继器: ' + JSON.stringify(data.nativeRepeaters || []).slice(0, 400));
  assert.ok(data.rpPath && fs.existsSync(data.rpPath), '应产出 .rp');

  const { widgets } = await loadRp(data.rpPath);
  const rep = widgets.find(w => w.type === 'Repeater');
  assert.ok(rep, '页级应有原生 Repeater 元件');

  // 表头行 Group 的左边界 = 表格容器左边界（DOM padding 100 + 卡片 padding 40 = 140）
  const headerLayer = widgets.find(w => /^表头行/.test(String(w.name || '')));
  assert.ok(headerLayer, '应有提升为页级 Layer 的表头行: ' + widgets.map(w => w.name).filter(Boolean).slice(0, 40).join('、'));
  const headerX = Number(headerLayer.x);
  assert.ok(headerX >= 130 && headerX <= 150, `表头行左边界应为 140（实际 ${headerX}）`);
  assert.ok(Math.abs(Number(rep.x) - headerX) <= 2,
    `Repeater x(${rep.x}) 应与表头行左边界(${headerX}) 对齐，修复前取到首个直接子形状坐标而右移`);
  assert.ok(Number(rep.x) >= 130 && Number(rep.x) <= 150, `Repeater x 应落在表格容器左边界 ~140，实际 ${rep.x}`);
  assert.ok(Number(rep.x) + Number(rep.w) <= 1440,
    `中继器右边界 ${Number(rep.x) + Number(rep.w)} 不应超出设计宽 1440（修复前整表右移撑宽页面）`);
  // 数据行仍应在表头下方，不能盖住表头
  assert.ok(Number(rep.y) >= Number(headerLayer.y) + 20,
    `Repeater y(${rep.y}) 应在表头行(y=${headerLayer.y}) 下方`);
});

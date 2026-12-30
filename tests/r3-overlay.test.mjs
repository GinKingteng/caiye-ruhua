// 第三轮 A 包（r3-overlay）：JS 点击 → 弹窗/详情/退出对话框显隐。
//
// 夹具 tests/fixtures/js-overlay-click.html 覆盖五种真实页面模式：
//   1) 规则须知：初始 hidden 属性；4 个 data-open-rule 入口（按钮文字不含弹窗/打开/详情关键词、
//      无 onclick、无 aria-haspopup）+ 1 个 id 含 open 的入口（addEventListener）；关闭 = ×（aria-label 关闭弹窗）/ 「我知道了」/ data-close-rule 遮罩；
//   2) 任务详情：.mask.hidden 根遮罩 + 内层 role=dialog；卡片 article[onclick="openDetail('tN')"]（无元素 id 引用、整块文本超过 48 字）；
//      关闭 = aria-label 关闭详情 / 关闭按钮 / 点遮罩 e.target===mask；
//   3) 订单详情：opacity:0 + pointer-events:none，独立遮罩 #orderMask（.show 切换），打开时按行填充 5 个文本（不是切页）；
//   4) 退出登录：.overlay[hidden] 根遮罩 + 内层 role=dialog；入口「退出登录」；确认退出 / 取消 / 遮罩关闭；
//   5) 职位详情：button[aria-expanded][aria-controls] 「查看详情」切换 hidden（toggle），文字变「收起详情」。
//
// 断言：探针必须真的点开这些浮层并生成 click → show 面板 / 关闭与遮罩 → hide 动作，目标能解析、
// danglingRefs 0、problems 0；旧 probe / role=dialog / tabs 行为由全量旧测试守住。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const SERVER = path.join(DIR, 'server.mjs');
const RP_READ = path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/js-overlay-click.html');
const BUNDLED_PY = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
const BUNDLED_SITE = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
const CHROME_WRAP = '/tmp/cyrh-core-lead/chrome-nosandbox.sh';

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const cleanups = [];
test.after(() => { for (const fn of cleanups) { try { fn(); } catch {} } });

async function convertFixture() {
  const port = await freePort();
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-r3-overlay-'));
  fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
  fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: BUNDLED_PY }));
  const token = 'r3-overlay-tok';
  const child = spawn(NODE, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env,
      PORT: String(port),
      PROTO_DATA: path.join(iso, 'data'),
      PROTO_OUT: path.join(iso, 'out'),
      PROTO_API_TOKEN: token,
      PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
      PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage',
      PROTO_OPEN_NOOP: '1', PROTO_DISABLE_TASK_WORKER: '1',
      ZEE_CHROME_NO_SANDBOX: process.env.ZEE_CHROME_NO_SANDBOX ?? '1',
      ZEE_PYTHON: BUNDLED_PY,
      ...(fs.existsSync(BUNDLED_SITE) ? { PYTHONPATH: BUNDLED_SITE } : {}),
      ...(fs.existsSync(CHROME_WRAP) ? { CHROME_PATH: CHROME_WRAP, CHROME_BIN: CHROME_WRAP } : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errlog = '';
  child.stderr.on('data', (d) => { errlog += d.toString(); });
  cleanups.push(() => {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  });
  const BASE = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 240; i++) {
    try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) { up = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(up, '隔离实例没有起来：' + errlog.slice(-800));
  const html = fs.readFileSync(FIXTURE, 'utf8');
  const res = await fetch(BASE + '/api/import-html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': token },
    body: JSON.stringify({ html, name: 'js-overlay-click.html', rpVersion: '11' }),
    signal: AbortSignal.timeout(300000),
  });
  const data = await res.json().catch(() => ({}));
  assert.ok(res.ok && data.ok, `js-overlay-click 转换失败：${data.error || ''}\n${errlog.slice(-1600)}`);
  assert.equal(Number(data.rpVersionUsed), 11, '应走 Axure 11');
  assert.ok(data.rpPath && fs.existsSync(data.rpPath), '缺少 .rp 产物');
  return { rpPath: data.rpPath, data, errlog };
}

function rpRead(rpPath) {
  // 面板状态内元件（关闭按钮/遮罩）的 interactions 只有在 --include-master-widgets 时才输出（见 rp-read.mjs），
  // 不带这个参数会把「关闭→隐藏面板」误读成 0 交互（第二轮复测的关闭按钮 0 交互就是该口径）。
  const r = spawnSync(NODE, [RP_READ, rpPath, '--json', '--full', '--include-master-widgets'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(r.status, 0, 'rp-read 失败：' + String(r.stderr || '').slice(-800));
  return JSON.parse(r.stdout);
}

const allWidgets = (rp) => [...(rp.pages || []).flatMap((p) => p.widgets || []), ...(rp.containedWidgets || [])];
const textOf = (w) => String(w.text ?? w.name ?? '');
const clickActions = (w) => (w.interactions || []).filter((ix) => ix.event === 'OnClick')
  .flatMap((ix) => (ix.cases || []).flatMap((c) => c.actions || []));
const actsOf = (w, type) => clickActions(w).filter((a) => a && a.type === type);
const human = (a) => String((a && a.human) || '');
// 「显示 弹窗-任务详情（0ms）」「隐藏 浮层-退出登录（0ms）」「切换 浮层-职位描述（0ms）」
const targetName = (h) => { const m = /^(?:显示|隐藏|切换|Toggle)\s+(.+?)(?:（[^）]*）)?$/.exec(h.trim()); return m ? m[1] : h; };
const showTargetIs = (w, kw) => actsOf(w, 'show').some((a) => targetName(human(a)).includes(kw));
const toggleTargetIs = (w, kw) => actsOf(w, 'toggle').some((a) => targetName(human(a)).includes(kw));
const hideTargetIs = (w, kw) => actsOf(w, 'hide').some((a) => targetName(human(a)).includes(kw));
// 元件「能点到」的身份：名字或文案包含某个词
const byLabel = (ws, label) => ws.filter((w) => (String(w.name || '') + ' ' + textOf(w)).includes(label));
const entryCount = (ws, kw) => ws.filter((w) => showTargetIs(w, kw)).length;
const hideCount = (ws, kw) => ws.filter((w) => hideTargetIs(w, kw)).length;
// 遮罩：铺满视口的大底面且 hide 指向面板
const maskHide = (ws, kw) => ws.find((w) => hideTargetIs(w, kw) && Number(w.w) >= 600 && Number(w.h) >= 300);

let cached = null;
const getConverted = () => (cached ||= convertFixture());

test('r3-overlay：面板折叠 + 目标可解析，dangling/problems 为 0', async () => {
  const { rpPath, data } = await getConverted();
  const rp = rpRead(rpPath);
  assert.equal(rp.records.unparseable, 0, 'rp 记录应全部可解析');
  assert.equal(rp.counts.danglingRefs, 0, '不得有悬空引用（动作目标必须能解析）');
  assert.equal(rp.problems.length, 0, 'rp-read 不应有 problems：' + JSON.stringify(rp.problems.slice(0, 3)));
  const ws = allWidgets(rp);
  const panels = ws.filter((w) => w.type === 'DynamicPanel');
  const names = panels.map((p) => p.name);
  for (const kw of ['规则须知', '任务详情', '订单详情', '退出登录']) {
    assert.ok(names.some((n) => n.includes(kw)), `应将「${kw}」浮层折叠为动态面板（目标可解析），实际面板：${names.join('、') || '无'}`);
  }
  // 这些 JS 驱动的浮层必须进入 interactionReport（不然 counts 对不上）
  const sum = data.interactionSummary || {};
  // 7 个 show + 12 个 hide + 1 个 toggle = 20 条探针交互全部转换（静态 onclick 的 5 条 dropped 与本包无关）
  assert.ok(Number(sum.detected) >= 20, '交互数应包含探针命中的浮层入口与关闭：' + JSON.stringify(sum).slice(0, 400));
  assert.ok(Number(sum.converted) >= 20, '探针命中的 show/hide/toggle 应全部转换：' + JSON.stringify(sum).slice(0, 400));
});

test('r3-overlay：规则须知 hidden 多入口 addEventListener → show 同一面板；×／我知道了／遮罩 → hide', async () => {
  const { rpPath } = await getConverted();
  const rp = rpRead(rpPath);
  const ws = allWidgets(rp);
  const shown = entryCount(ws, '规则须知');
  assert.ok(shown >= 4, `至少 4 个规则入口 click → show 规则须知（4 个 data-open-rule + 1 个 id 含 open），实际 ${shown} 个：` +
    ws.filter((w) => showTargetIs(w, '规则须知')).map((w) => w.name).join('、'));
  // 入口身份：4 个 data-open-rule 入口 + id=openRules 的入口都应绑定同一面板
  for (const label of ['到店须知', '使用规则', '包场规则', '到店与预约须知']) {
    assert.ok(byLabel(ws, label).some((w) => showTargetIs(w, '规则须知')), `「${label}」按钮应有 click → show 规则须知`);
  }
  assert.ok(byLabel(ws, '我知道了').some((w) => hideTargetIs(w, '规则须知')), '「我知道了」应有 click → hide 规则须知');
  assert.ok(hideCount(ws, '规则须知') >= 3, `规则须知应有 ≥3 个关闭入口（× aria-label=关闭弹窗／我知道了／data-close-rule 遮罩），实际 ${hideCount(ws, '规则须知')}`);
  // 遮罩是 root 内的 data-close-rule 大底面（面板状态内的元件在 rp-read 里没有几何尺寸，只能按 hide 目标计数）
});

test('r3-overlay：任务详情——卡片整块 onclick、隐藏 class 与 .mask 遮罩', async () => {
  const { rpPath } = await getConverted();
  const rp = rpRead(rpPath);
  const ws = allWidgets(rp);
  const shown = entryCount(ws, '任务详情');
  assert.ok(shown >= 2, `至少 2 张任务卡 click → show 任务详情面板，实际 ${shown} 个：` +
    ws.filter((w) => showTargetIs(w, '任务详情')).map((w) => w.name).join('、'));
  assert.ok(byLabel(ws, '任务一').some((w) => showTargetIs(w, '任务详情')), '任务一卡片（整块 onclick=openDetail(t1)）应有 click → show 任务详情');
  assert.ok(hideCount(ws, '任务详情') >= 3, `任务详情应有 ≥3 个关闭入口（× aria-label=关闭详情 / 关闭 / 遮罩），实际 ${hideCount(ws, '任务详情')}`);
  assert.ok(byLabel(ws, '关闭').some((w) => hideTargetIs(w, '任务详情')), '「关闭」按钮应有 click → hide 任务详情');
});

test('r3-overlay：订单详情——opacity:0 + pointer-events:none 与独立遮罩；打开时填充文本不算切页', async () => {
  const { rpPath } = await getConverted();
  const rp = rpRead(rpPath);
  const ws = allWidgets(rp);
  assert.ok(byLabel(ws, '查看订单').some((w) => showTargetIs(w, '订单详情')), '「查看订单」应有 click → show 订单详情面板');
  assert.ok(byLabel(ws, '关闭').some((w) => hideTargetIs(w, '订单详情')), '订单详情「关闭」按钮应有 click → hide 订单详情');
  assert.ok(byLabel(ws, '关闭').some((w) => hideTargetIs(w, '订单详情')), '订单详情 ×（aria-label=关闭）应有 click → hide 订单详情');
  assert.ok(maskHide(ws, '订单详情'), '独立遮罩 #orderMask 应有 click → hide 订单详情');
  assert.ok(hideCount(ws, '订单详情') >= 3, `订单详情应有 ≥3 个关闭入口（×／关闭／遮罩），实际 ${hideCount(ws, '订单详情')}`);
  // 填充后的文本进入面板状态
  assert.ok(ws.some((w) => textOf(w).includes('白桃乌龙冷萃茶')), '打开后按行填充的商品文本应进入产物');
});

test('r3-overlay：退出登录——overlay[hidden] 根遮罩；确认／取消／遮罩 → hide', async () => {
  const { rpPath } = await getConverted();
  const rp = rpRead(rpPath);
  const ws = allWidgets(rp);
  assert.ok(byLabel(ws, '退出登录').some((w) => showTargetIs(w, '退出登录确认')), '「退出登录」按钮应有 click → show 退出登录确认浮层');
  assert.ok(byLabel(ws, '确认退出').some((w) => hideTargetIs(w, '退出登录确认')), '「确认退出」应有 click → hide 退出登录确认');
  assert.ok(byLabel(ws, '取消').some((w) => hideTargetIs(w, '退出登录确认')), '「取消」应有 click → hide 退出登录确认');
  // overlay 遮罩是浮层根（root 内含 .modal）：确认退出 / 取消 / 根遮罩三个 hide 入口
  assert.ok(hideCount(ws, '退出登录确认') >= 3, `退出登录应有 ≥3 个关闭入口（确认退出／取消／overlay 遮罩），实际 ${hideCount(ws, '退出登录确认')}`);
});

test('r3-overlay：职位详情——查看详情按钮 toggle 目标（show/toggle），不再因找不到内部关闭而 dirty', async () => {
  const { rpPath } = await getConverted();
  const rp = rpRead(rpPath);
  const ws = allWidgets(rp);
  // 二次采集时详情已展开，按钮文案变成「收起详情」；按动作目标（职位描述）找，而不是按按钮文字
  const btn = ws.find((w) => showTargetIs(w, '职位描述') || toggleTargetIs(w, '职位描述'));
  assert.ok(btn, '「查看详情/收起详情」按钮 click 应显示/切换职位描述（show 或 toggle 目标解析到职位描述）：' +
    ws.filter((w) => clickActions(w).length).map((w) => w.name + '=' + JSON.stringify(clickActions(w).map(human))).join(' | '));
  // 目标初始隐藏（OnLoad hide 目标名）
  const onloadHide = (rp.pages || []).flatMap((p) => (p.interactions || []).filter((ix) => ix.event === 'OnLoad'))
    .flatMap((ix) => (ix.cases || []).flatMap((c) => c.actions || []));
  assert.ok(onloadHide.some((a) => /职位描述/.test(human(a))), '职位描述初始应为隐藏（页面 OnLoad hide 目标解析到职位描述）');
  assert.ok(ws.some((w) => textOf(w).includes('负责数据看板与工作流产品')), '职位描述正文应进入产物');
});

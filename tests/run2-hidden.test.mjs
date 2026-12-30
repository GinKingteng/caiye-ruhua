// run2-hidden：第二轮修复包 B —— 初始隐藏（display:none / visibility:hidden / hidden 属性 /
// aria-hidden 的隐藏块）里有内容的块，要作为初始隐藏的原生元件进入产物，而不是被 walk 跳过只记 warning。
//
// 夹具 tests/fixtures/hidden-state-include.html 覆盖：
//   1) display:none 的成功块（标题 + 报名编号 + 按钮）与 .err 错误提示静态文本；
//   2) visibility:hidden 的说明文字；
//   3) class 隐藏 + aria-hidden="true" + !important 的弹窗（子任务 / 活动记录）；
//   4) hidden 属性 + [hidden]{display:none} 的退出确认弹窗；
//   5) opacity:0 的订单详情；
//   6) 隐藏块里嵌套隐藏块。
// 断言：文案进入 rp-read、均带「初始隐藏」OnLoad hide 动作、可见内容不受影响、
// 已纳入的块不再报「初始隐藏的内容未纳入原生稿」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const RP_READ = path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/hidden-state-include.html');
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
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-run2-hidden-'));
  fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
  fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: BUNDLED_PY }));
  const token = 'run2-hidden-tok';
  const child = spawn(process.execPath, [SERVER], {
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
    body: JSON.stringify({ html, name: 'hidden-state-include.html', rpVersion: '11' }),
    signal: AbortSignal.timeout(240000),
  });
  const data = await res.json().catch(() => ({}));
  assert.ok(res.ok && data.ok, `hidden-state-include 转换失败：${data.error || ''}\n${errlog.slice(-1600)}`);
  assert.equal(Number(data.rpVersionUsed), 11, '应走 Axure 11');
  assert.ok(data.rpPath && fs.existsSync(data.rpPath), '缺少 .rp 产物');
  return { rpPath: data.rpPath, data, errlog };
}

function rpRead(rpPath) {
  const r = spawnSync(process.execPath, [RP_READ, rpPath, '--json', '--full'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(r.status, 0, 'rp-read 失败：' + String(r.stderr || '').slice(-800));
  return JSON.parse(r.stdout);
}

const allWidgets = (rp) => [...(rp.pages || []).flatMap((p) => p.widgets || []), ...(rp.containedWidgets || [])];
const textOf = (w) => String(w.text ?? w.name ?? '');

// 「初始隐藏」在原生 RP 里等价为页面 OnLoad 的 hide 动作（hidden=true 编译产物）。
function initialHiddenHumans(rp) {
  const out = [];
  for (const p of rp.pages || []) {
    for (const ix of p.interactions || []) {
      if (ix.event !== 'OnLoad') continue;
      for (const c of ix.cases || []) {
        for (const a of c.actions || []) {
          if (a && a.type === 'hide') out.push(String(a.human || ''));
        }
      }
    }
  }
  return out;
}
const isHiddenWidget = (humans, w) => humans.some((h) => w.name && h.includes(w.name));

let cached = null;
const getConverted = () => (cached ||= convertFixture());

test('run2-hidden：初始隐藏块里的文案进入原生稿，且带初始隐藏（OnLoad hide）标记', async () => {
  const { rpPath, data } = await getConverted();
  const rp = rpRead(rpPath);
  assert.equal(rp.records.unparseable, 0, 'rp 记录应全部可解析');
  assert.equal(rp.counts.danglingRefs, 0, '不得有悬空引用');
  assert.equal(rp.problems.length, 0, 'rp-read 不应有 problems：' + JSON.stringify(rp.problems.slice(0, 2)));

  const widgets = allWidgets(rp);
  const humans = initialHiddenHumans(rp);
  assert.ok(humans.length > 0, '应有 OnLoad 初始隐藏动作');

  // 每项隐藏内容：文案存在 + 初始隐藏。
  const hiddenTexts = [
    '报名信息已提交',
    '报名编号',
    '重新填写一份',
    '请填写家长手机号',
    '仅视觉隐藏的说明文字',
    '子任务',
    '活动记录',
    '确认退出',
    '退出后需重新登录',
    '订单详情',
    '嵌套隐藏外层',
    '嵌套隐藏内层',
  ];
  for (const kw of hiddenTexts) {
    const hits = widgets.filter((w) => textOf(w).includes(kw));
    assert.ok(hits.length >= 1, `初始隐藏内容「${kw}」必须进入原生稿（rp-read 未命中）`);
    assert.ok(hits.some((w) => isHiddenWidget(humans, w)),
      `初始隐藏内容「${kw}」的元件必须带初始隐藏标记（OnLoad hide）：hits=${hits.map((w) => w.name + '|' + w.type).join(', ')} humans=${humans.slice(0, 6).join(' | ')}`);
  }

  // 可见内容仍在且不被误标隐藏。
  const visible = widgets.filter((w) => textOf(w).includes('可见活动标题'));
  assert.ok(visible.length >= 1, '可见内容不应丢失');
  assert.ok(!visible.some((w) => isHiddenWidget(humans, w)), '可见标题不应被标记初始隐藏');

  // 隐藏块不重复采集。
  assert.equal(widgets.filter((w) => textOf(w).includes('请填写家长手机号')).length, 1, '同一隐藏块不得重复进入产物');

  // 已纳入的块不再告警「未纳入原生稿」。
  const warns = [...(Array.isArray(data.warnings) ? data.warnings : []), ...(Array.isArray(data.srcWarnings) ? data.srcWarnings : [])];
  assert.ok(!warns.some((w) => String(w).includes('初始隐藏的内容未纳入原生稿')),
    '已纳入原生稿的隐藏块不应再报未纳入警告：' + warns.join(' | ').slice(0, 300));
});

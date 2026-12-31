// r3-form：第三轮修复包 B（JS 表单提交校验 / 成功失败反馈）回归。
// 夹具 js-form-submit.html 覆盖：
//   · form[novalidate] + 真实 submit 监听（不是浏览器原生 required 校验）
//   · 错误提示是字段邻近的 .field-err（没有 data-error-for / aria-describedby）
//   · 成功块在 form 外面、初始隐藏（.form-success / .success）
//   · 错误文案运行时写入的空 span（.err[role=alert]）——不能伪造文案，只能 focus + warning
// 修复后断言：提交按钮 OnClick 多 Case（when 空/长度/格式/勾选）→ show 对应错误提示 + focus；
// 合法分支 hide 错误 + show 成功块 + hide 表单。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const RP_READ = path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs');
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
const TOKEN = 'r3-form-token';
const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };

async function postImport(name) {
  const html = fs.readFileSync(FIX(name), 'utf8');
  const resp = await fetch(BASE + '/api/import-html', {
    method: 'POST', headers: H,
    body: JSON.stringify({ html, name, rpVersion: '11' }),
    signal: AbortSignal.timeout(180000),
  });
  const t = await resp.text();
  let data; try { data = JSON.parse(t); } catch { data = { raw: t.slice(0, 400) }; }
  return { status: resp.status, data };
}

before(async () => {
  iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-r3-form-'));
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

let conv = null;
async function convert() {
  if (conv) return conv;
  const r = await postImport('js-form-submit.html');
  conv = r;
  return conv;
}
function rpRead(rpPath) {
  const r = spawnSync(process.execPath, [RP_READ, rpPath, '--json', '--full'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(r.status, 0, 'rp-read 失败：' + (r.stderr || '').slice(-600));
  return JSON.parse(r.stdout);
}
function allWidgets(rp) {
  return [
    ...(rp.pages || []).flatMap(p => (p.widgets || []).map(w => ({ ...w, _page: p.name }))),
    ...(rp.containedWidgets || []),
  ];
}
function clickCasesOf(rp, text) {
  const ws = allWidgets(rp);
  const w = ws.find(x => String(x.text || '').trim() === text || String(x.name || '') === text)
    || ws.find(x => String(x.name || x.text || '').includes(text));
  assert.ok(w, `找不到提交按钮「${text}」`);
  const click = (w.interactions || []).find(ix => ix.event === 'OnClick');
  assert.ok(click, `提交按钮「${text}」没有 OnClick 交互：${JSON.stringify((w.interactions || []).map(i => i.event))}`);
  return click.cases || [];
}
const acts = (cases, type) => cases.flatMap(c => (c.actions || []).filter(a => a.type === type));
const human = list => list.map(a => String(a.human || '')).join('\n');

test('r3-form：novalidate + submit 监听 + 邻近 .field-err → 提交按钮多 Case、show 错误提示、合法 → show 成功 + hide 表单', { timeout: 300000 }, async () => {
  const r = await convert();
  const d = r.data || {};
  assert.equal(r.status, 200, JSON.stringify(d).slice(0, 400));
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 400));
  assert.equal(Number(d.rpVersionUsed), 11);
  assert.ok(d.rpPath && fs.existsSync(d.rpPath), '缺少 .rp 产物');
  const rp = rpRead(d.rpPath);
  assert.equal(rp.records.unparseable, 0, 'rp 记录应全部可解析');
  assert.equal(rp.counts.danglingRefs, 0, '不应有悬空引用');
  assert.equal((rp.problems || []).length, 0, 'rp-read 不应有 problems：' + JSON.stringify((rp.problems || []).slice(0, 2)));

  const warnings = (d.warnings || []).join('\n');
  // 错误提示是邻近 .field-err，不得再报「缺少错误提示元素」
  assert.ok(!/表单控件「(姓名|手机号|邮箱)」缺少错误提示元素/.test(warnings), '邻近 .field-err 已被识别，不应再报缺少错误提示元素：' + warnings);

  const cases = clickCasesOf(rp, '提交报名');
  const conditional = cases.filter(c => c.hasCondition === true);
  const fallback = cases.filter(c => c.hasCondition === false);
  assert.ok(conditional.length >= 5, `when 条件 case 应 ≥5（空值/长度/格式/勾选），实际 ${conditional.length}`);
  // 新语义：合法分支不再是 if/else-if 链的 else，而是独立一组、条件为「所有违规条件都不成立」
  const successCases = cases.filter(c => /校验通过/.test(String(c.description || '')));
  assert.equal(successCases.length, 1, '应恰好 1 个合法分支（校验通过）');
  assert.equal(successCases[0].hasCondition, true, '合法分支应是条件组（所有违规条件取反）');
  const successCase = successCases[0];

  // 非法分支：空/格式不符 → show 对应错误提示 + focus
  const badCase = conditional.find(c => /请填写至少 2 个字/.test(human((c.actions || []).filter(a => a.type === 'show'))));
  assert.ok(badCase, '姓名空/长度分支应 show「请填写至少 2 个字的姓名」');
  assert.ok((badCase.actions || []).some(a => a.type === 'focus'), '姓名错误分支应 focus 姓名输入框');
  const showAll = human(acts(cases, 'show'));
  for (const hint of ['请填写至少 2 个字', '请输入正确的 11', '请输入正确的邮箱地址', '请先勾选同意活动规则', '提交成功']) {
    assert.ok(showAll.includes(hint), `show 动作应包含错误/成功提示「${hint}」：` + showAll.slice(0, 500));
  }
  const condText = conditional.map(c => c.conditionText || '').join('\n');
  assert.ok(/GetWidgetText/.test(condText), '应生成原生 GetWidgetText 谓词：' + condText);
  assert.ok(/GetWidgetValueLength/.test(condText), 'minlength 应生成原生 GetWidgetValueLength 谓词：' + condText);
  assert.ok(/GetCheckState/.test(condText), 'checkbox required 应生成原型 GetCheckState 谓词：' + condText);
  assert.ok(/charAt|indexOf/.test(condText), 'pattern 应转换为字符判定公式：' + condText);

  // 合法分支：hide 错误 + show 成功 + hide 表单（成功块在 form 外，hide 表单安全）
  assert.ok((successCase.actions || []).some(a => a.type === 'show'), '合法分支应 show 成功块');
  const fallbackHide = human((successCase.actions || []).filter(a => a.type === 'hide'));
  for (const hint of ['请填写至少 2 个字', '请输入正确的 11', '请输入正确的邮箱地址', '请先勾选同意活动规则']) {
    assert.ok(fallbackHide.includes(hint), `合法分支应 hide 错误提示「${hint}」：` + fallbackHide.slice(0, 500));
  }
  assert.ok(fallbackHide.split('\n').length >= 5, '合法分支应同时 hide 错误提示与表单容器：' + fallbackHide.slice(0, 500));
});

test('r3-form：错误提示是运行时写入的空 span（u3 模式）→ 不伪造文案，只 focus 并在 warnings 如实说明', { timeout: 300000 }, async () => {
  const r = await convert();
  const d = r.data || {};
  assert.equal(d.ok, true, JSON.stringify(d).slice(0, 400));
  const rp = rpRead(d.rpPath);
  assert.equal(rp.counts.danglingRefs, 0);
  assert.equal((rp.problems || []).length, 0, JSON.stringify((rp.problems || []).slice(0, 2)));

  const cases = clickCasesOf(rp, '立即报名');
  const conditional = cases.filter(c => c.hasCondition === true);
  assert.ok(conditional.length >= 3, `空 span 表单也应有 空值/勾选 分支，实际 ${conditional.length}`);
  assert.ok(conditional.some(c => (c.actions || []).some(a => a.type === 'focus')), '非法分支应保留 focus 动作');
  // 空 span 没有文案/尺寸，不入稿 → 不能有指向它的 show（更不能造文案）
  const condShow = human(conditional.flatMap(c => (c.actions || []).filter(a => a.type === 'show')));
  assert.ok(!/err|错误|请填写/.test(condShow), '空错误提示不得伪造 show/文案：' + condShow.slice(0, 300));
  const successCases = cases.filter(c => /校验通过/.test(String(c.description || '')));
  assert.equal(successCases.length, 1, '应恰好 1 个合法分支（校验通过）');
  assert.ok((successCases[0].actions || []).some(a => a.type === 'show' && /报名信息已提交/.test(String(a.human || ''))), '合法分支应 show form 外的 .success 成功块');

  const warnings = (d.warnings || []).join('\n');
  assert.match(warnings, /运行时|文案为空|空.*未入稿/, 'warnings 应如实说明错误提示文案由脚本运行时写入/为空、未入稿：' + warnings);
});

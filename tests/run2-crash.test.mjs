// 第二轮修复包 A（崩溃）：红→绿回归测试
// 1) 圆角+阴影（8×8 圆点 / 52px 胶囊 / 渐变胶囊 / 50% 圆形内+外阴影）不得让小尺寸圆角蒙版抛错；
// 2) 错误分类：ValueError/RuntimeError 等编译/渲染异常归 E_COMPILE 并保留真实 message，
//    只有真正的源文件 IO（OSError/UnicodeError）才是 E_SOURCE_IO；server 不再把编译错误说成读源文件；
// 3) 正文/代码块里的 ${...} 按字面量保留（不触发 E_EXPRESSION），真实 rp1 模板表达式仍求值。
import test, { after } from 'node:test';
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
const SCRIPTS = path.join(DIR, 'vendor/zee-rp/scripts');
const PILL_FIXTURE = path.join(DIR, 'tests/fixtures/pill-shadow-crash.html');
const TEMPLATE_FIXTURE = path.join(DIR, 'tests/fixtures/template-literal-text.html');
const BUNDLED_PY = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
const BUNDLED_SITE = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
const CHROME_WRAP = '/tmp/cyrh-core-lead/chrome-nosandbox.sh';

function findPython() {
  const cands = [];
  if (process.env.ZEE_PYTHON) cands.push({ bin: process.env.ZEE_PYTHON, env: {} });
  if (fs.existsSync(BUNDLED_PY)) cands.push({ bin: BUNDLED_PY, env: { PYTHONPATH: BUNDLED_SITE } });
  cands.push({ bin: 'python3', env: {} });
  for (const c of cands) {
    const r = spawnSync(c.bin, ['-c', 'import PIL; print(PIL.__version__)'], { encoding: 'utf8', env: { ...process.env, ...c.env } });
    if (r.status === 0) return c;
  }
  throw new Error('找不到带 Pillow 的 Python 3（可设 ZEE_PYTHON）');
}
const PY = findPython();

function runPy(code, stdin) {
  const r = spawnSync(PY.bin, ['-B', '-c', code], {
    cwd: SCRIPTS, input: stdin, encoding: 'utf8',
    env: { ...process.env, ...PY.env, PYTHONUTF8: '1' }, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error('python failed: ' + (r.stderr || r.stdout || r.error));
  return r.stdout;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// 共享一个隔离实例（临时 PROTO_DATA/PROTO_OUT/令牌），不碰正式数据。
let shared = null;
async function ensureServer() {
  if (shared) return shared;
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-run2-crash-'));
  // server.mjs 会用 effectivePython() 覆盖 ZEE_PYTHON（worktree 里没有内置 pyenv），
  // 所以把找到的 python3 放进隔离实例自己的 PATH 最前面。
  const pbin = path.join(iso, 'bin');
  fs.mkdirSync(pbin, { recursive: true });
  try { fs.symlinkSync(PY.bin, path.join(pbin, 'python3')); fs.symlinkSync(PY.bin, path.join(pbin, 'python')); } catch {}
  const port = await freePort();
  const TOKEN = 'run2-crash-token';
  const env = {
    ...process.env,
    PATH: pbin + ':/Applications/裁页入画.app/Contents/Resources/bin:' + path.join(process.env.HOME || '', '.dotnet') + ':' + (process.env.PATH || ''),
    PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
    PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
    ZEE_PYTHON: PY.bin,
    ...(PY.env.PYTHONPATH ? { PYTHONPATH: PY.env.PYTHONPATH } : (fs.existsSync(BUNDLED_SITE) ? { PYTHONPATH: BUNDLED_SITE } : {})),
  };
  if (fs.existsSync(CHROME_WRAP)) { env.ZEE_CHROME_NO_SANDBOX = '1'; env.CHROME_PATH = CHROME_WRAP; env.CHROME_BIN = CHROME_WRAP; }
  const child = spawn(NODE, [SERVER], { cwd: DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (b) => { stderr += String(b); });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) break;
    try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  if (!up) { try { child.kill(); } catch {} throw new Error('隔离 server 未启动\n' + stderr.slice(-1500)); }
  shared = { iso, child, base, TOKEN, stderr: () => stderr };
  return shared;
}
after(() => {
  if (shared) {
    try { shared.child.kill(); } catch {}
    try { fs.rmSync(shared.iso, { recursive: true, force: true }); } catch {}
  }
});

async function convertFixture(fixture, jobId) {
  const s = await ensureServer();
  const resp = await fetch(s.base + '/api/import-html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': s.TOKEN },
    body: JSON.stringify({ html: fs.readFileSync(fixture, 'utf8'), name: path.basename(fixture), rpVersion: 11, jobId }),
  });
  const j = await resp.json();
  return { resp, j };
}

function rpRead(rpPath) {
  const rr = spawnSync(NODE, [RP_READ, rpPath, '--json', '--full'], {
    cwd: DIR, encoding: 'utf8', timeout: 120000, maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, ...(fs.existsSync(BUNDLED_SITE) ? { PYTHONPATH: BUNDLED_SITE } : {}) },
  });
  assert.equal(rr.status, 0, 'rp-read 应成功：' + String(rr.stderr).slice(-800));
  return JSON.parse(rr.stdout);
}

function allTexts(rp) {
  const texts = [];
  for (const pg of rp.pages || []) {
    for (const w of pg.widgets || []) {
      if (typeof w.text === 'string') texts.push(w.text);
      if (w.text && typeof w.text === 'object') texts.push(JSON.stringify(w.text));
    }
  }
  return texts;
}

// ---------------------------------------------------------------------------
// 1. 圆角蒙版：小尺寸 / 胶囊 / 圆形 / 混合圆角不得抛错
// ---------------------------------------------------------------------------
test('圆角蒙版：8×8 圆点、52px 胶囊、50% 圆形与混合圆角都能生成有效蒙版', () => {
  const out = runPy(`
import json, sys
sys.path.insert(0, '.')
from proto_engine import layout
cases = [
    ((16, 16), [8, 8, 8, 8], 'dot-8px-50%'),
    ((160, 104), [52, 52, 52, 52], 'pill-52px-999px'),
    ((160, 72), [36, 36, 36, 36], 'pill-36px-999px'),
    ((240, 240), [120, 120, 120, 120], 'circle-50%'),
    ((20, 20), [10, 0, 10, 0], 'mixed-radii'),
    ((1, 1), [0, 0, 0, 0], 'tiny-1px'),
]
res = {}
for size, radii, name in cases:
    try:
        m = layout._rounded_mask(size, radii)
        w, h = size
        res[name] = {
            'ok': True, 'size': m.size,
            'center': m.getpixel((w // 2, h // 2)),
            'tl': m.getpixel((0, 0)),
            'br': m.getpixel((w - 1, h - 1)),
        }
    except Exception as e:
        res[name] = {'ok': False, 'error': type(e).__name__ + ': ' + str(e)}
print(json.dumps(res))
`);
  const r = JSON.parse(out);
  for (const [name, v] of Object.entries(r)) {
    assert.equal(v.ok, true, `${name} 生成圆角蒙版不得抛错：${v.error || ''}`);
    assert.equal(v.center, 255, `${name} 中心应不透明`);
  }
  assert.equal(r['dot-8px-50%'].tl, 0, '圆点左上角应透明');
  assert.equal(r['pill-52px-999px'].tl, 0, '胶囊左上角应透明');
  assert.equal(r['circle-50%'].br, 0, '50% 圆形右下角应透明');
  assert.equal(r['mixed-radii'].tl, 0, '混合圆角左上角应透明');
  assert.equal(r['tiny-1px'].size[0], 1, '1px 蒙版应保持 1px');
});

test('圆角+阴影页面（8×8 圆点 / 52px 胶囊 / 渐变胶囊 / 内+外阴影）转换成功', { timeout: 300000 }, async () => {
  const { resp, j } = await convertFixture(PILL_FIXTURE, 'run2pill' + Date.now().toString(36));
  assert.equal(resp.status, 200, '圆角+阴影夹具应 HTTP 200，实际 ' + resp.status + '：' + JSON.stringify(j).slice(0, 500));
  assert.equal(j.ok, true, '圆角+阴影夹具应 ok:true：' + JSON.stringify(j).slice(0, 500));
  assert.notEqual(j.code, 'E_SOURCE_IO', '不得把渲染崩溃误报为 E_SOURCE_IO');
  assert.ok((j.rpBytes || 0) > 0, '应产出 .rp（rpBytes>0）');
  assert.ok(j.rpPath && fs.existsSync(j.rpPath), '响应应给出存在的 rpPath');
  const rp = rpRead(j.rpPath);
  const counts = rp.counts || {};
  assert.equal(counts.problems, 0, 'rp-read problems 应为 0');
  assert.equal(counts.danglingRefs, 0, 'rp-read danglingRefs 应为 0');
  // 四个元素都进入原生稿（按钮文字仍是可编辑文本，不是空白）
  const texts = allTexts(rp).join('\n');
  assert.ok(texts.includes('预约留座'), '胶囊按钮文字应进入原型');
  assert.ok(texts.includes('月付'), '渐变胶囊按钮文字应进入原型');
});

// ---------------------------------------------------------------------------
// 2. 正文 ${...} 字面量保留
// ---------------------------------------------------------------------------
test('正文/代码块里的 ${...} 字面量不触发 E_EXPRESSION，转换成功且原样保留', { timeout: 300000 }, async () => {
  const { resp, j } = await convertFixture(TEMPLATE_FIXTURE, 'run2tpl' + Date.now().toString(36));
  assert.equal(resp.status, 200, '模板字面量夹具应 HTTP 200，实际 ' + resp.status + '：' + JSON.stringify(j).slice(0, 500));
  assert.equal(j.ok, true, '模板字面量夹具应 ok:true：' + JSON.stringify(j).slice(0, 500));
  assert.ok((j.rpBytes || 0) > 0, '应产出 .rp（rpBytes>0）');
  const rp = rpRead(j.rpPath);
  assert.equal(rp.counts?.problems, 0, 'rp-read problems 应为 0');
  assert.equal(rp.counts?.danglingRefs, 0, 'rp-read danglingRefs 应为 0');
  const texts = allTexts(rp);
  const joined = texts.join('\n');
  for (const needle of ['Hello ${name}', '${notClosed', '${price}']) {
    assert.ok(joined.includes(needle), `正文应原样保留 ${needle}（rp-read 文本）`);
  }
  assert.ok(texts.some((t) => t.includes('repeat(level - 2)') && t.includes('${text}')), '代码块应保留模板字符串字面量 ${text}');
  assert.ok(texts.some((t) => t.includes('minutes') && t.includes('${minutes}')), '代码块应保留 ${minutes} 字面量');
});

test('rp1 模板表达式：\\${...} 字面量保留，真实 ${...} 仍求值且 spec_to_dsl 往返不破坏表达式', () => {
  const code = [
    "import json, sys",
    "sys.path.insert(0, '.')",
    "from rp_dsl import spec_to_dsl, dsl_to_spec",
    "from rp_language import compile_language",
    "BS = chr(92)",
    "dsl = 'rp/1\\nvar $name = \"Ada\"\\npage #p1 \"Demo\" [400x300]\\n  box #root [400x300] x=0 y=0\\n'",
    "dsl += '    label #l1 [300x40] \"Hello ' + BS + BS + '${name} 与 ' + BS + BS + '${price}\" x=0 y=0\\n'",
    "dsl += '    label #l2 [300x40] \"Hi ${$name}\" x=0 y=50\\n'",
    "back = dsl_to_spec(dsl)",
    "_, ir = compile_language(back)",
    "kids = ir['pages'][0]['root']['children']",
    "spec = {'language': 'rp/1', 'variables': {'name': {'type': 'text', 'value': 'Ada'}},",
    "  'pages': [{'name': 'Demo', 'slug': 'p1', 'canvas': {'w': 400, 'h': 300},",
    "    'root': {'type': 'box', 'id': 'root', 'w': 400, 'h': 300, 'x': 0, 'y': 0,",
    "      'children': [{'type': 'label', 'id': 'l3', 'x': 0, 'y': 0, 'w': 300, 'h': 40, 'text': 'Hi ${$name}'}]}}]}",
    "rt = compile_language(dsl_to_spec(spec_to_dsl(spec)))[1]",
    "print(json.dumps({'texts': [k.get('text') for k in kids], 'rt': rt['pages'][0]['root']['children'][0].get('text')}, ensure_ascii=False))",
  ].join('\n');
  const out = runPy(code);
  const r = JSON.parse(out);
  assert.equal(r.texts[0], 'Hello ${name} 与 ${price}', '字面量 ${...} 读回/编译后应保持原样');
  assert.equal(r.texts[1], 'Hi Ada', '真实模板表达式 ${$name} 仍应按变量求值');
  assert.equal(r.rt, 'Hi Ada', 'spec_to_dsl 往返不得把真实模板表达式变成字面量');
});

// ---------------------------------------------------------------------------
// 3. 错误分类：proto.py 与 server humanize
// ---------------------------------------------------------------------------
test('proto.py 错误分类：渲染异常 E_COMPILE 带真实 message，源文件 IO 仍 E_SOURCE_IO', () => {
  const out = runPy(`
import contextlib, io, json, sys
sys.path.insert(0, '.')
import proto
cases = {
    'value': ValueError('y1 must be greater than or equal to y0'),
    'runtime': RuntimeError('render layer exploded'),
    'os': FileNotFoundError(2, 'No such file or directory', 'missing.rp1'),
    'unicode': UnicodeDecodeError('utf-8', b'\\\\xff', 0, 1, 'invalid start byte'),
}
res = {}
for name, exc in cases.items():
    def boom(argv, _exc=exc):
        raise _exc
    proto.main = boom
    stdout, stderr = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        rc = proto.run_cli(['compile'])
    payload = (stderr.getvalue() or stdout.getvalue()).strip().splitlines()[-1]
    diag = json.loads(payload)['diagnostics'][0]
    res[name] = {'rc': rc, 'code': diag.get('code'), 'message': diag.get('message')}
print(json.dumps(res, ensure_ascii=False))
`);
  const r = JSON.parse(out);
  assert.equal(r.value.code, 'E_COMPILE', 'ValueError 属于编译/渲染异常，不应归 E_SOURCE_IO');
  assert.equal(r.value.rc, 1, '失败应返回非 0');
  assert.ok(String(r.value.message).includes('y1 must be greater than or equal to y0'), '应保留真实异常 message：' + r.value.message);
  assert.equal(r.runtime.code, 'E_COMPILE', 'RuntimeError 应归 E_COMPILE');
  assert.ok(String(r.runtime.message).includes('render layer exploded'), '应保留 RuntimeError message');
  assert.equal(r.os.code, 'E_SOURCE_IO', '真正的源文件缺失仍是 E_SOURCE_IO');
  assert.equal(r.unicode.code, 'E_SOURCE_IO', '源文件解码失败仍是 E_SOURCE_IO');
});

test('server humanize：E_COMPILE 不提示读源文件，E_SOURCE_IO 仍保留真实 IO 文案', () => {
  const src = fs.readFileSync(SERVER, 'utf8');
  const start = src.indexOf('function humanizeError(');
  const end = src.indexOf('function errorPayload(', start);
  assert.ok(start >= 0 && end > start, 'server.mjs 应包含 humanizeError 函数');
  const humanizeError = new Function(src.slice(start, end) + '\nreturn humanizeError;')();
  const raw = JSON.stringify({ ok: false, language: 'rp/1', diagnostics: [{ code: 'E_COMPILE', pointer: '/', severity: 'error', message: 'ValueError: y1 must be greater than or equal to y0' }] });
  const h = humanizeError(new Error(raw));
  assert.equal(h.code, 'E_COMPILE', '编译错误应保持 E_COMPILE 码，实际 ' + h.code);
  assert.ok(h.error.includes('y1 must be greater than or equal to y0'), '对外提示应带真实原因，便于定位：' + h.error);
  assert.ok(!/读源文件|复制到本地磁盘/.test(h.error + ' ' + (h.hint || '')), '编译错误不得说成读源文件失败：' + h.error + ' / ' + h.hint);
  const io = humanizeError(Object.assign(new Error('E_SOURCE_IO: source missing'), { code: 'E_SOURCE_IO' }));
  assert.equal(io.code, 'E_SOURCE_IO', '真实 IO 场景仍保留 E_SOURCE_IO');
  assert.ok(/读源文件/.test(io.error), '真实 IO 场景仍保留原读源文件提示');
});

// run2 视觉包（E）红→绿回归：
//   1) Checkbox 自带文本与独立 label 文字形状重复 → 复选框不再重复整句，链接文字/下划线/两行保留；
//   2) 依赖页面 CSS（currentColor / .feature-icon svg）的描边 SVG 图标转 PNG 后变实心黑块 → 描边颜色保留且不再是黑块；
//   3) 带 url(#gradient) 与 rgba 透明度的内联 SVG 不再被拆成实心白块/黑块矢量组 → 回退为一张保留透明度的位图；
//   4) 纯色/线性渐变 + 阴影 + 圆角的按钮不再整块栅格化 → 原生形状 + 原生阴影 +（渐变）原生渐变。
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
const FIXTURE = path.join(DIR, 'tests/fixtures/svg-stroke-icon.html');
const BUNDLED_PY = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
const BUNDLED_SITE = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';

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
function runPy(code, args = []) {
  const r = spawnSync(PY.bin, ['-B', '-c', code, ...args], {
    cwd: path.join(DIR, 'vendor/zee-rp/scripts'), encoding: 'utf8',
    env: { ...process.env, ...PY.env, PYTHONUTF8: '1' }, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error('python failed: ' + (r.stderr || r.stdout || r.error));
  return r.stdout;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

let ctxPromise = null;
const cleanups = [];
after(() => { for (const fn of cleanups) { try { fn(); } catch {} } });

function startServer() {
  if (ctxPromise) return ctxPromise;
  ctxPromise = (async () => {
    const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-run2-visual-'));
    fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
    fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: PY.bin }));
    const port = await freePort();
    const token = 'run2-visual-token';
    const child = spawn(NODE, [SERVER], {
      cwd: DIR,
      env: {
        ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
        PROTO_API_TOKEN: token, PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
        PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1', PROTO_DISABLE_TASK_WORKER: '1',
        ZEE_CHROME_NO_SANDBOX: process.env.ZEE_CHROME_NO_SANDBOX ?? '1',
        ZEE_PYTHON: PY.bin, ...(PY.env.PYTHONPATH ? { PYTHONPATH: PY.env.PYTHONPATH } : {}),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errlog = '';
    child.stderr.on('data', d => { errlog += d.toString(); });
    cleanups.push(() => { try { child.kill(); } catch {} try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) { up = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(up, '隔离实例没有起来：' + errlog.slice(-800));
    return { base, token, errlog: () => errlog };
  })();
  return ctxPromise;
}

let convPromise = null;
function convertFixture() {
  if (convPromise) return convPromise;
  convPromise = (async () => {
    const { base, token, errlog } = await startServer();
    let res;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        res = await fetch(base + '/api/import-html', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': token },
          body: JSON.stringify({ html: fs.readFileSync(FIXTURE, 'utf8'), name: 'svg-stroke-icon.html', rpVersion: '11' }),
          signal: AbortSignal.timeout(240000),
        });
        break;
      } catch (e) {
        if (attempt === 2) throw new Error(`转换请求失败：${e.message}\nserver err: ${errlog().slice(-1500)}`);
        await new Promise(r => setTimeout(r, 300));
      }
    }
    const data = await res.json();
    assert.ok(res.ok && data.ok, `svg-stroke-icon 转换失败：${data.error || ''}\n${errlog().slice(-1200)}`);
    assert.equal(Number(data.rpVersionUsed), 11);
    assert.ok(data.rpPath && fs.existsSync(data.rpPath), '缺少 .rp 产物');
    const outRoot = path.dirname(data.rpPath);
    const stem = path.basename(data.rpPath, '.rp');
    const axvgDir = path.join(outRoot, stem);
    const rp1F = fs.readdirSync(outRoot).filter(f => f.endsWith('.rp1'))
      .sort((a, b) => fs.statSync(path.join(outRoot, b)).mtimeMs - fs.statSync(path.join(outRoot, a)).mtimeMs)[0];
    assert.ok(rp1F, '缺少 .rp1');
    const rp1 = fs.readFileSync(path.join(outRoot, rp1F), 'utf8');
    const axvgFile = path.join(axvgDir, 'page_1.axvg.json');
    assert.ok(fs.existsSync(axvgFile), '缺少 axvg 场景：' + axvgFile);
    const axvg = JSON.parse(fs.readFileSync(axvgFile, 'utf8'));
    return { data, rpPath: data.rpPath, rp1, axvg, outRoot };
  })();
  return convPromise;
}

function flattenItems(axvg) {
  const out = [];
  const walk = n => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.itemType !== undefined || n.name) out.push(n);
    for (const k of Object.keys(n)) if (k !== 'text' && k !== 'imageMap') walk(n[k]);
  };
  walk(axvg.scene);
  return out;
}
function saveImage(axvg, hash, dir, name) {
  const b64 = axvg.imageMap && axvg.imageMap[hash];
  assert.ok(b64, 'imageMap 缺少图片 ' + hash);
  const file = path.join(dir, name + '.png');
  fs.writeFileSync(file, Buffer.from(b64, 'base64'));
  return file;
}

test('Checkbox 文本去重：独立 label 已采集时复选框不再自带整句，链接文字/下划线/两行保留', async () => {
  const { rp1 } = await convertFixture();
  const lines = rp1.split('\n');
  const ckLine = lines.find(l => /\bcheckbox\s+#agree\b/.test(l)) || '';
  assert.ok(ckLine, '复选框节点缺失');
  assert.ok(!/我已阅读/.test(ckLine), '复选框仍自带整句文本，与独立文字形状重复：' + ckLine.slice(0, 180));
  const ckBox = ckLine.match(/\[(\d+)x(\d+)\]/);
  assert.ok(ckBox && Number(ckBox[1]) <= 24, '复选框未收窄到控件本身，仍占整段标签宽度：' + (ckBox && ckBox[0]));
  // 第三轮视觉包 D：链接文字不再各自成独立形状（与 label 的裸文本叠在同一坐标 → 重叠乱码），
  // 而是并入同一个多 run 文本（kind 为 paragraph，链接是带 underline 的 span run）。
  // 旧断言要求「独立 label 形状 + 单独一条链接 label 行」正是重叠的来源，这里按新语义更新。
  const mainLine = lines.find(l => /(?:label|paragraph)\s+#/.test(l) && /我已阅读并同意/.test(l)) || '';
  assert.ok(mainLine, '独立标签文字形状缺失（不能只留复选框自带文本）');
  const mb = mainLine.match(/\[(\d+)x(\d+)\]/);
  assert.ok(mb && Number(mb[2]) >= 30, '主标签未保持两行高度：' + (mb && mb[0]));
  assert.equal(lines.filter(l => l.includes('《课程报名须知》')).length, 1, '《课程报名须知》应只在同一个文本元件里出现一次');
  assert.equal(lines.filter(l => l.includes('《退费规则》')).length, 1, '《退费规则》应只在同一个文本元件里出现一次');
  const hasLinkRun = (line, txt) => {
    const rx = new RegExp('"text":"' + txt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"[^}]*"underline":true');
    return rx.test(line);
  };
  assert.ok(mainLine.includes('《课程报名须知》') && hasLinkRun(mainLine, '《课程报名须知》'), '《课程报名须知》链接 run/下划线丢失：' + mainLine.slice(0, 260));
  assert.ok(mainLine.includes('《退费规则》') && hasLinkRun(mainLine, '《退费规则》'), '《退费规则》链接 run/下划线丢失：' + mainLine.slice(0, 260));
});

test('SVG 描边图标：CSS currentColor 描边保留，不再是实心黑块', async () => {
  const { axvg } = await convertFixture();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-run2-icon-'));
  cleanups.push(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  const items = flattenItems(axvg);
  const iconItems = items.filter(it => it.backgroundFills?.[0]?.type === 3
    && it.rect?.size?.width === 22 && it.rect?.size?.height === 22);
  assert.ok(iconItems.length >= 2, '两个 22×22 SVG 图标应各自保持图片节点，实际：' + iconItems.map(i => i.name).join(','));
  const files = iconItems.map((it, i) => saveImage(axvg, it.backgroundFills[0].image, tmp, 'icon' + i));
  const stats = JSON.parse(runPy(`
import json, sys
from PIL import Image
out = []
for f in sys.argv[1:]:
    im = Image.open(f).convert('RGBA'); px = im.load(); W, H = im.size
    ink = colored = black = 0
    for y in range(H):
        for x in range(W):
            r, g, b, a = px[x, y]
            if a <= 12: continue
            ink += 1
            if r < 70 and g < 70 and b < 70: black += 1
            if g > r + 20 and g > b + 5: colored += 1
    out.append({'w': W, 'h': H, 'ink': ink, 'black': black, 'colored': colored})
print(json.dumps(out))
`, files));
  for (const s of stats) {
    assert.ok(s.w >= 40 && s.h >= 40, `SVG 图标位图仍按 1x 光栅化（${s.w}x${s.h}），细描边会被糊掉`);
    assert.ok(s.ink > 80, 'SVG 图标是空图：ink=' + JSON.stringify(s));
    assert.ok(s.colored > s.ink * 0.5, '描边颜色未保留（仍是黑色/灰块）：' + JSON.stringify(s));
    assert.ok(s.black < s.ink * 0.25, 'SVG 图标仍大量实心黑像素：' + JSON.stringify(s));
  }
});

test('带渐变/半透明的内联 SVG 不再拆成实心白块黑卡：回退为保留透明度的单张位图', async () => {
  const { axvg } = await convertFixture();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-run2-chart-'));
  cleanups.push(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  const items = flattenItems(axvg);
  const chart = items.filter(it => it.backgroundFills?.[0]?.type === 3
    && it.rect?.size?.width === 300 && it.rect?.size?.height === 200);
  assert.equal(chart.length, 1, '渐变/半透明 SVG 应回退为一张 300×200 位图，而不是拆成多块矢量组');
  const leftover = items.filter(it => it.rect?.size?.width === 300 && it.rect?.size?.height === 200
    && it.backgroundFills?.[0]?.type === 1);
  assert.equal(leftover.length, 0, '同一 SVG 仍残留同位置矢量块（会叠成白块/黑卡）');
  const file = saveImage(axvg, chart[0].backgroundFills[0].image, tmp, 'chart');
  const s = JSON.parse(runPy(`
import json, sys
from PIL import Image
im = Image.open(sys.argv[1]).convert('RGBA'); px = im.load(); W, H = im.size
semi = opaque_white = opaque_black = 0
for y in range(H):
    for x in range(W):
        r, g, b, a = px[x, y]
        if 8 < a < 250: semi += 1
        if a >= 250 and r > 235 and g > 235 and b > 235: opaque_white += 1
        if a >= 250 and r < 20 and g < 20 and b < 20: opaque_black += 1
print(json.dumps({'w': W, 'h': H, 'semi': semi, 'white': opaque_white, 'black': opaque_black}))
`, [file]));
  assert.ok(s.w >= 600, 'SVG 图表位图未超采样：' + JSON.stringify(s));
  assert.ok(s.semi > 1000, '半透明层丢失（没有 alpha 过渡像素）：' + JSON.stringify(s));
  assert.ok(s.white < s.w * s.h * 0.12, '半透明面板被画成了不透明白块：' + JSON.stringify(s));
  assert.ok(s.black < s.w * s.h * 0.03, '半透明阴影被画成了不透明黑块：' + JSON.stringify(s));
});

test('按钮底图：纯色+阴影+圆角与渐变+阴影都保持原生形状/原生阴影，不再产生 bg-box 位图', async () => {
  const { axvg } = await convertFixture();
  const items = flattenItems(axvg);
  const solid = items.find(it => it.name === '提交报名');
  assert.ok(solid, '提交报名按钮节点缺失');
  assert.ok(!items.some(it => it.name === 'bg-box-提交报名'), '仍生成 bg-box-提交报名 底图节点');
  assert.ok((solid.backgroundFills || []).some(f => f.type === 1 && f.color), '纯色按钮背景不再是原生实色填充');
  assert.ok(!(solid.backgroundFills || []).some(f => f.type === 3), '纯色按钮背景仍是位图');
  assert.deepEqual(solid.corners, [11, 11, 11, 11], '按钮圆角丢失：' + JSON.stringify(solid.corners));
  assert.ok((solid.effects || []).some(e => e.enabled !== false && e.shadowType === 0), '按钮原生外阴影丢失');
  assert.ok(solid.text, '按钮文字被拆走（应留在同一原生形状内）');
  const grad = items.find(it => it.name === '预约免费诊断');
  assert.ok(grad, '渐变按钮节点缺失');
  assert.ok((grad.backgroundFills || []).some(f => f.type === 2), '渐变按钮不再是原生渐变填充');
  assert.ok(!(grad.backgroundFills || []).some(f => f.type === 3), '渐变按钮被整块栅格化成位图');
  assert.ok((grad.effects || []).some(e => e.enabled !== false && e.shadowType === 0), '渐变按钮的原生外阴影丢失（渐变+阴影组合应同时原生）');
});

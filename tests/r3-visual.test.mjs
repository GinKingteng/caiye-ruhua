// 第三轮视觉包（D）红→绿回归：
//   1) background-clip:text 渐变文字不再被当成「渐变填充的矩形」发射，文字可读（取渐变首色标）、
//      且同一段标题里的普通文字与渐变行内文字合并成一个多 run 文本元件（不再拆成重叠两件）；
//   2) Checkbox 的 label 内链接不再各自成为独立文字形状叠在同一坐标，而是同一多 run 文本里带下划线的 runs；
//   3) u9：有序列表不再被 flushRight 误判成右对齐；引用/统计的左/右边线按正确的边掩码（left=1 top=2 right=4 bottom=8）
//      发射，不再把 left 画到底边、right 画到顶边；radial-gradient 的 transparent 色标可解析（不再纯色兜底）。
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
const FIX_GRADIENT = path.join(DIR, 'tests/fixtures/text-gradient-title.html');
const FIX_CHECKBOX = path.join(DIR, 'tests/fixtures/checkbox-label-links.html');
const FIX_LISTQUOTE = path.join(DIR, 'tests/fixtures/r3-list-quote.html');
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
    const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-r3-visual-'));
    fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
    fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: PY.bin }));
    const port = await freePort();
    const token = 'r3-visual-token';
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

const convCache = new Map();
function convertFixture(file) {
  if (convCache.has(file)) return convCache.get(file);
  const p = (async () => {
    const { base, token, errlog } = await startServer();
    let res;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        res = await fetch(base + '/api/import-html', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': token },
          body: JSON.stringify({ html: fs.readFileSync(file, 'utf8'), name: path.basename(file), rpVersion: '11' }),
          signal: AbortSignal.timeout(240000),
        });
        break;
      } catch (e) {
        if (attempt === 2) throw new Error(`转换请求失败：${e.message}\nserver err: ${errlog().slice(-1500)}`);
        await new Promise(r => setTimeout(r, 300));
      }
    }
    const data = await res.json();
    assert.ok(res.ok && data.ok, `${path.basename(file)} 转换失败：${data.error || ''}\n${errlog().slice(-1200)}`);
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
  convCache.set(file, p);
  return p;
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
const isText = it => it && it.text && Array.isArray(it.text.paragraphs);
const textOf = it => (it?.text?.paragraphs || []).flatMap(p => (p.inlines || []).map(r => r.text || '')).join('');
const runsOf = it => (it?.text?.paragraphs || []).flatMap(p => p.inlines || []);
const colorOfRun = r => r && r.textColor;
// axvg 的 textColor/color 是 0..1 浮点 {r,g,b,a}
function nearColor(c, hex, tol = 0.035) {
  if (!c) return false;
  const h = String(hex).replace('#', '');
  const n = parseInt(h.slice(0, 6), 16);
  return Math.abs((c.r ?? 0) - ((n >> 16) & 255) / 255) <= tol
    && Math.abs((c.g ?? 0) - ((n >> 8) & 255) / 255) <= tol
    && Math.abs((c.b ?? 0) - (n & 255) / 255) <= tol;
}
function rectOf(it) {
  const l = it?.rect?.location, s = it?.rect?.size;
  if (!l || !s) return null;
  return { x: l.x, y: l.y, w: s.width, h: s.height };
}
function overlapArea(a, b) {
  if (!a || !b) return 0;
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 1 && h > 1 ? w * h : 0;
}

test('渐变文字：不再发射为渐变填充矩形，文字取渐变首色且同一标题合并为一个多 run 文本', async () => {
  const { axvg } = await convertFixture(FIX_GRADIENT);
  const items = flattenItems(axvg);
  const texts = items.filter(isText);

  // u2 型：h1 里 <br> + <em> 渐变字 → 整段合并为一个文本元件，含两段文字，不再拆成重叠两件
  const h1 = texts.find(it => textOf(it).includes('隐藏费用'));
  assert.ok(h1, '找不到含「隐藏费用」的文本元件');
  assert.ok(textOf(h1).includes('随团队成长的价格'), '标题被拆成两件（渐变字未与同段文字合并）：' + JSON.stringify(textOf(h1)));
  assert.ok((h1.text.paragraphs || []).length >= 2, '显式 <br> 的换行丢了，标题被挤成一行：' + JSON.stringify(textOf(h1)));
  const emRun = runsOf(h1).find(r => (r.text || '').includes('隐藏费用'));
  assert.ok(emRun, '「隐藏费用」不在多 run 文本里');
  assert.ok(nearColor(colorOfRun(emRun), '#2F5BEA'), '「隐藏费用」run 颜色不是渐变首色 #2F5BEA：' + JSON.stringify(colorOfRun(emRun)));
  assert.ok(!(h1.backgroundFills || []).some(f => f.type === 2), '渐变文字节点仍被填成渐变矩形（文字会被色块压住）');
  assert.ok(!items.some(it => it.backgroundFills?.some(f => f.type === 2) && textOf(it).includes('隐藏费用')), '仍有含「隐藏费用」的渐变填充形状');

  // u6 型：深底金色渐变字，颜色取首色标 #F5DDB4（不再是金色实心块）
  const h2 = texts.find(it => textOf(it).includes('有清晰的解法'));
  assert.ok(h2, '找不到含「有清晰的解法」的文本元件');
  assert.ok(textOf(h2).includes('让复杂的企业问题'), 'Hero 标题被拆成两件：' + JSON.stringify(textOf(h2)));
  const goldRun = runsOf(h2).find(r => (r.text || '').includes('有清晰的解法'));
  assert.ok(goldRun && nearColor(colorOfRun(goldRun), '#F5DDB4'), '金色渐变字颜色不对：' + JSON.stringify(colorOfRun(goldRun)));
  assert.ok(!(h2.backgroundFills || []).some(f => f.type === 2), 'Hero 渐变标题仍被填成色块');

  // -webkit-text-fill-color:transparent 单独元素（没有 <em> 兄弟）：仍可读、无渐变底
  const solo = texts.find(it => textOf(it).includes('独立渐变标题'));
  assert.ok(solo, '找不到独立渐变标题文本');
  const soloRun = runsOf(solo).find(r => (r.text || '').includes('独立渐变标题'));
  assert.ok(soloRun && nearColor(colorOfRun(soloRun), '#1D4ED8'), '独立渐变标题颜色不对：' + JSON.stringify(colorOfRun(soloRun)));
  assert.ok(!(solo.backgroundFills || []).some(f => f.type === 2), '独立渐变标题仍有渐变填充');

  // 非文字的普通渐变卡片必须保持原生渐变（不能把渐变整体禁用）
  const card = texts.find(it => textOf(it).includes('这张卡片仍是原生渐变背景'));
  assert.ok(card && (card.backgroundFills || []).some(f => f.type === 2), '普通渐变卡片的原生渐变被误删');
});

test('Checkbox 标签：文字只在同一多 run 形状里出现一次，链接不再是独立重叠形状', async () => {
  const { axvg, rp1 } = await convertFixture(FIX_CHECKBOX);
  const lines = rp1.split('\n');
  const ckLine = lines.find(l => /\bcheckbox\s+#agree\b/.test(l)) || '';
  assert.ok(ckLine, '复选框节点缺失');
  assert.ok(!/我已阅读/.test(ckLine), '复选框仍自带整句文本：' + ckLine.slice(0, 180));
  const ckBox = ckLine.match(/\[(\d+)x(\d+)\]/);
  assert.ok(ckBox && Number(ckBox[1]) <= 24, '复选框未收窄到控件本身：' + (ckBox && ckBox[0]));

  const items = flattenItems(axvg);
  const texts = items.filter(isText);
  const merged = texts.filter(it => textOf(it).includes('我已阅读并同意'));
  assert.equal(merged.length, 1, '标签文字应只存在于一个文本元件，实际 ' + merged.length + ' 个');
  const node = merged[0];
  assert.equal(textOf(node).replace(/\s+/g, ''), '我已阅读并同意《课程报名须知》与《退费规则》，并确认以上信息真实有效。',
    '合并后的标签文字不完整：' + JSON.stringify(textOf(node)));
  const runs = runsOf(node);
  const link1 = runs.find(r => (r.text || '').includes('《课程报名须知》'));
  const link2 = runs.find(r => (r.text || '').includes('《退费规则》'));
  assert.ok(link1 && link1.underline === true, '《课程报名须知》链接下划线丢失：' + JSON.stringify(link1));
  assert.ok(link2 && link2.underline === true, '《退费规则》链接下划线丢失：' + JSON.stringify(link2));
  assert.ok(nearColor(colorOfRun(link1), '#1F5FD0'), '链接颜色丢失：' + JSON.stringify(colorOfRun(link1)));

  // 不允许再有独立的链接文字形状
  assert.ok(!texts.some(it => /^《(课程报名须知|退费规则)》$/.test(textOf(it).trim())),
    '链接文字仍是独立形状：' + texts.map(textOf).filter(t => /《(课程报名须知|退费规则)》/.test(t)).join(' | '));
  // 与合并文本矩形重叠的其他文本元件（会导致重叠乱码）
  const nr = rectOf(node);
  const overlaps = texts.filter(it => it !== node && textOf(it).trim() && overlapArea(nr, rectOf(it)) > 0)
    .map(it => textOf(it).slice(0, 30));
  assert.deepEqual(overlaps, [], '仍有文本元件与 Checkbox 标签重叠：' + overlaps.join(' | '));
});

test('u9：有序列表左对齐、引用左竖线与统计右竖线按正确边掩码发射、径向渐变透明色标可解析', async () => {
  const { axvg, rp1 } = await convertFixture(FIX_LISTQUOTE);
  const lines = rp1.split('\n');
  // 1) 有序列表 li 不再被 flushRight 误判成右对齐
  for (const t of ['80g 的纸', '蜡线或棉线', '一块硬纸板', '一整个不被打扰']) {
    const l = lines.find(l => l.includes(t));
    assert.ok(l, '找不到有序列表项：' + t);
    assert.ok(!/align="right"/.test(l), `列表项被误判为右对齐：${l.slice(0, 200)}`);
  }
  // 第二处引用（单行 paragraph）此前同样被 flushRight 误判
  const q2 = lines.find(l => l.includes('慢不是效率低'));
  assert.ok(q2, '找不到第二处引用文字');
  assert.ok(!/align="right"/.test(q2), '第二处引用被误判为右对齐：' + q2.slice(0, 200));

  // 2) 边线掩码：left=1 top=2 right=4 bottom=8（与 layout.py/native-scene.mjs 一致）
  const items = flattenItems(axvg);
  const withStroke = items.filter(it => (it.strokes || []).length);
  const quoteBorder = withStroke.find(it => it.borderSides === 1 && it.strokeThickness === 3 && nearColor(it.strokes[0]?.fill?.color, '#A8462B'));
  assert.ok(quoteBorder, '引用块左竖线缺失（borderSides 应为 1=left）：' + JSON.stringify(withStroke.map(it => ({
    name: it.name, borderSides: it.borderSides, thick: it.strokeThickness, c: it.strokes?.[0]?.fill?.color,
  })).slice(0, 12)));
  assert.ok(!withStroke.some(it => it.borderSides === 8 && it.strokeThickness === 3 && nearColor(it.strokes[0]?.fill?.color, '#A8462B')),
    '引用块左竖线仍被错画到底边（borderSides=8）');
  const statBorder = withStroke.find(it => it.borderSides === 4 && it.strokeThickness === 1
    && (it.strokes[0]?.fill?.color?.a ?? 0) > 0.05 && (it.strokes[0]?.fill?.color?.r ?? 0) > 0.9);
  assert.ok(statBorder, '统计项右竖线缺失（borderSides 应为 4=right）');
  assert.ok(!withStroke.some(it => it.borderSides === 2 && it.strokeThickness === 1
    && (it.strokes[0]?.fill?.color?.r ?? 0) > 0.9 && (it.strokes[0]?.fill?.color?.g ?? 0) > 0.9),
    '统计右竖线仍被错画到顶边（borderSides=2）');

  // 3) hero radial-gradient(… rgba, transparent 62%) 不再纯色兜底
  const radial = items.find(it => (it.backgroundFills || []).some(f => f.type === 2 && f.gradientType === 1
    && (f.stops || []).length >= 2 && (f.stops || []).some(s => (s.color?.a ?? 1) < 0.05)));
  assert.ok(radial, 'hero 径向渐变仍被纯色兜底（transparent 色标未解析）：'
    + JSON.stringify(items.map(it => ({ n: it.name, f: (it.backgroundFills || []).map(x => x.type) })).filter(x => x.f.includes(2))));
});

// 渐变与图标保真（M7c）回归：
// 1) 渐变解析单测：停靠点百分比（55% 不能被抹成 50%）、方向关键字、CSS 精确端点；
// 2) baseline-full v11 转换 → rp1 声明保留原位停靠点，.rp 里写的是 Axure 原生
//    fill-type:linear-gradient（fill-center-point/fill-axis1/fill-offsets/fill-colors）；
// 3) 侧栏单色符号/emoji 以 4x 超采样图片保留（尺寸断言 → 不是空图/低分辨率小方块）；
// 4) 有 Axure 11 运行时则走官方导出渲染 e2e（截图 + 像素断言）；没有运行时显式 skip。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRecords } from '../vendor/zee-rp/scripts/rp-records.mjs';
import { parsePayload, walkNodes, field } from '../vendor/zee-rp/scripts/parse-payload.mjs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const SERVER = path.join(DIR, 'server.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/baseline-full.html');
const OFFICIAL = path.join(DIR, 'scripts/fidelity/axure-official-preview.mjs');
const BUNDLED_PY = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
const BUNDLED_SITE = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
const AXURE11_APP = '/Applications/Axure RP 11.app';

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

// ---------------------------------------------------------------------------
// 1. 渐变解析单测（Python）
// ---------------------------------------------------------------------------
test('渐变解析：显式停靠点百分比/方向关键字/CSS 精确端点/默认等分', () => {
  const out = runPy(`
import json, sys
sys.path.insert(0, '.')
from proto_engine import layout
r = {}
r['hero'] = layout._parse_gradient_spec({'gradient': '135deg,#1D4ED8 0%,#7C3AED 55%,#EC4899 100%'}, {})
r['no_pos'] = layout._parse_gradient_spec({'gradient': '135deg,#38BDF8,#6366F1'}, {})
r['three_nopos'] = layout._parse_gradient_spec({'gradient': '45deg,#111827,#FFFFFF,#000000'}, {})
r['dir'] = layout._parse_gradient_spec({'gradient': 'to right,#22C55E,#3B82F6'}, {})
r['dict'] = layout._parse_gradient_spec({'gradient': {'angle': 90, 'colors': ['#22C55E', '#3B82F6'], 'offsets': [0, 1]}}, {})
r['vec'] = layout._grad_vec(r['hero'], 1180, 92)
r['vec90'] = layout._grad_vec({'angle': 90}, 200, 100)
r['single'] = layout._parse_gradient_spec({'gradient': '135deg,#111827'}, {})
r['bare'] = layout._parse_gradient_spec({}, {})
print(json.dumps(r))
`);
  const r = JSON.parse(out);
  assert.deepEqual(r.hero, { type: 'linear', angle: 135, colors: ['#1D4ED8', '#7C3AED', '#EC4899'], offsets: [0, 0.55, 1] },
    '55% 停靠点必须保留，不能变成等分 0/0.5/1');
  assert.deepEqual(r.no_pos.offsets, [0, 1], '两色且无位置时是 0/1');
  assert.deepEqual(r.three_nopos.offsets, [0, 0.5, 1], '三色且无位置时保持旧的等分语义');
  assert.deepEqual(r.dir.colors, ['#22C55E', '#3B82F6']);
  assert.equal(r.dir.angle, 90, 'to right 应折算成 90deg（CSS 0=上、顺时针）');
  assert.deepEqual(r.dict.offsets, [0, 1]);
  // 135deg 在 1180x92 扁盒上：渐变线 L=|w·sin|+|h·cos| → y 轴会越出 0..1（与浏览器一致）
  assert.ok(Math.abs(r.vec.from.x - 0.2305) < 0.001, 'from.x 应约 0.2305，实际 ' + r.vec.from.x);
  assert.ok(Math.abs(r.vec.from.y + 2.9565) < 0.001, 'from.y 应约 -2.9565（CSS 扁盒渐变线），实际 ' + r.vec.from.y);
  assert.ok(r.vec.from.y < 0 && r.vec.to.y > 1, '135deg 扁盒端点必须越出 [0,1]');
  assert.deepEqual(r.vec90, { from: { x: 0, y: 0.5 }, to: { x: 1, y: 0.5 } });
  assert.equal(r.single, null, '不足两色不是渐变');
  assert.equal(r.bare, null);
});

// ---------------------------------------------------------------------------
// 2/3. baseline-full v11 隔离转换 + rp1/.rp 编码断言（共享一次转换）
// ---------------------------------------------------------------------------
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

let convPromise = null;
const cleanups = [];
after(() => { for (const fn of cleanups) { try { fn(); } catch {} } });

function convertBaseline() {
  if (convPromise) return convPromise;
  convPromise = (async () => {
    const port = await freePort();
    const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-grad-icon-'));
    fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
    fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: PY.bin }));
    const token = 'grad-icon-tok';
    const child = spawn(NODE, [SERVER], {
      cwd: DIR,
      env: {
        ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
        PROTO_API_TOKEN: token, PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
        PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1', PROTO_DISABLE_TASK_WORKER: '1',
        ZEE_PYTHON: PY.bin, ...(PY.env.PYTHONPATH ? { PYTHONPATH: PY.env.PYTHONPATH } : {}),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errlog = '';
    child.stderr.on('data', d => { errlog += d.toString(); });
    cleanups.push(() => { try { child.kill(); } catch {} try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
    const BASE = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) { up = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(up, '隔离实例没有起来：' + errlog.slice(-800));
    const html = fs.readFileSync(FIXTURE, 'utf8');
    const res = await fetch(BASE + '/api/import-html', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': token },
      body: JSON.stringify({ html, name: 'baseline-full.html', rpVersion: '11' }), signal: AbortSignal.timeout(240000),
    });
    const data = await res.json();
    assert.ok(res.ok && data.ok, `转换失败：${data.error || ''}\n${errlog.slice(-1200)}`);
    assert.equal(Number(data.rpVersionUsed), 11);
    assert.ok(data.rpPath && fs.existsSync(data.rpPath), '缺少 .rp 产物');
    const outDir = path.dirname(data.rpPath);
    const rp1File = fs.readdirSync(outDir).find(f => f.endsWith('.rp1'));
    assert.ok(rp1File, '缺少 .rp1');
    return { rpPath: data.rpPath, outDir, rp1: fs.readFileSync(path.join(outDir, rp1File), 'utf8') };
  })();
  return convPromise;
}

function collectGradientFills(rpPath) {
  const records = readRecords(fs.readFileSync(rpPath));
  const fills = [];
  for (const r of records) {
    // fixed→pin 把 fixed 元素包进了 PanelState 记录，渐变形状也可能在面板状态里 → 一并统计
    if (r.className !== 'Axure:Page' && r.className !== 'Axure:PanelState') continue;
    let g;
    try { g = parsePayload(r); } catch { continue; }
    walkNodes(g.roots, n => {
      if (n.tag !== 1) return;
      const ft = field(n, 'fill-type');
      if (ft && ft.tag === 8 && ft.text !== 'solid') {
        fills.push({
          type: ft.text,
          offsets: field(n, 'fill-offsets')?.items.map(x => x.value),
          colors: field(n, 'fill-colors')?.items.map(x => x.value),
          center: field(n, 'fill-center-point'),
          axis: field(n, 'fill-axis1'),
        });
      }
    });
  }
  return fills;
}

function imageSizeStats(rpPath) {
  const records = readRecords(fs.readFileSync(rpPath));
  const stats = new Map();
  for (const r of records) {
    if (r.className !== 'Axure:Page' && r.className !== 'Axure:PanelState') continue;
    let g;
    try { g = parsePayload(r); } catch { continue; }
    for (const o of g.objects.values()) {
      if (!o.className.includes('ImageBox')) continue;
      const st = g.objects.get(field(o.body, 'MyStyle')?.value);
      const props = st?.body ? field(st.body, 'PropList') : null;
      let stream = null;
      for (const p of props?.items || []) {
        const n = field(p, 'DOAName');
        if (!n || ((n.value & 0x3fffffff) !== 27)) continue;
        const v = field(p, 'Value');
        const s = v && v.tag === 1 ? field(v, 'Stream') : null;
        const ext = v && v.tag === 1 ? field(v, 'Extension') : null;
        if (s && ext && ext.text === '.png') stream = Buffer.from(s.value, 'base64');
      }
      if (!stream || stream.length < 24 || !stream.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) continue;
      const key = `${stream.readUInt32BE(16)}x${stream.readUInt32BE(20)}`;
      stats.set(key, (stats.get(key) || 0) + 1);
    }
  }
  return stats;
}

test('baseline-full v11：渐变走 Axure 原生 linear-gradient，停靠点/端点/颜色正确；侧栏符号为高分辨率图标', async () => {
  const { rpPath, rp1 } = await convertBaseline();

  // rp1 声明级：hero 的 55% 停靠点必须被采集保留；logo/头像/进度条渐变也要在
  assert.match(rp1, /gradient="135deg,#1D4ED8 0%,#7C3AED 55%,#EC4899 100%"/, 'rp1 的 hero 渐变丢了停靠点位置');
  assert.match(rp1, /gradient="135deg,#38BDF8,#6366F1"/, 'logo 渐变未采集');
  assert.match(rp1, /gradient="135deg,#F59E0B,#EF4444"/, '头像渐变未采集');
  assert.match(rp1, /gradient="90deg,#22C55E,#3B82F6"/, '进度条渐变未采集');
  // 图标：☰ 在左侧文本里（≡ 在官方渲染可正常显示）；其余单色符号转成图片
  assert.ok(rp1.includes('☰ 订单管理'), '☰ 订单管理文本丢失');

  // .rp 编码级：DOA 7 的填充必须是原生 linear-gradient（不是 solid 退首色）
  const fills = collectGradientFills(rpPath);
  assert.ok(fills.length >= 16, `渐变节点太少：${fills.length}（5 页 × 品牌 logo/头像/hero/3 进度条 应 ≥ 30）`);
  for (const f of fills) {
    assert.equal(f.type, 'linear-gradient', 'fill-type 必须是 Axure 真实识别的 linear-gradient（带连字符）');
    assert.ok(f.center && f.axis && f.center.tag === 1 && f.axis.tag === 1, '缺少 fill-center-point / fill-axis1');
    assert.ok(f.colors.length === f.offsets.length && f.colors.length >= 2, 'fill-colors 与 fill-offsets 必须一一对应');
  }
  const has = (colors, offsets) => fills.some(f => JSON.stringify(f.colors) === JSON.stringify(colors) && JSON.stringify(f.offsets) === JSON.stringify(offsets));
  assert.ok(has([0xFF1D4ED8, 0xFF7C3AED, 0xFFEC4899], [0, 0.55, 1]), 'hero 三色渐变（含 0.55 停靠点）未写成原生渐变');
  assert.ok(has([0xFF38BDF8, 0xFF6366F1], [0, 1]), 'logo 渐变未写成原生渐变');
  assert.ok(has([0xFFF59E0B, 0xFFEF4444], [0, 1]), '头像渐变未写成原生渐变');
  assert.ok(has([0xFF22C55E, 0xFF3B82F6], [0, 1]), '进度条渐变未写成原生渐变');
  // hero 是 1180x92 的 135deg：端点按 CSS 渐变线长度越出 [0,1]（y 轴约 ±2.96）
  const hero = fills.find(f => JSON.stringify(f.colors) === JSON.stringify([0xFF1D4ED8, 0xFF7C3AED, 0xFFEC4899]));
  const y = field(hero.center, 'Y').value;
  assert.ok(y < -2.5, 'hero 渐变端点未按 CSS 扁盒规则展开：center.Y=' + y);

  // 图标编码级：4x 超采样图片存在且尺寸正确（不是 0 墨水空图，也不是 1x 小图）
  const sizes = imageSizeStats(rpPath);
  assert.ok((sizes.get('52x76') || 0) >= 5, '▦ 图标（13x19@4x）缺失：' + JSON.stringify([...sizes]));
  assert.ok((sizes.get('56x76') || 0) >= 10, '☺/↗ 图标（14x19@4x）缺失：' + JSON.stringify([...sizes]));
  assert.ok((sizes.get('40x76') || 0) >= 5, '⚙ 图标（10x19@4x）缺失：' + JSON.stringify([...sizes]));
  assert.ok((sizes.get('40x80') || 0) >= 5, '⌕ 搜索图标（10x20@4x）缺失：' + JSON.stringify([...sizes]));
  assert.ok((sizes.get('76x80') || 0) >= 5, '🔔 铃铛图标（19x20@4x）缺失：' + JSON.stringify([...sizes]));
  const big = [...sizes.entries()].filter(([k]) => { const [w, h] = k.split('x').map(Number); return w >= 100 && h >= 100; });
  assert.ok(big.length >= 2, 'KPI 卡片 emoji 图片缺失：' + JSON.stringify([...sizes]));
});

// ---------------------------------------------------------------------------
// 4. 官方 Axure 11 导出渲染 e2e（无运行时显式 skip，不假装通过）
// ---------------------------------------------------------------------------
function axure11Ready() {
  if (!fs.existsSync(AXURE11_APP)) return false;
  const dotnet = process.env.AXURE_DOTNET || path.join(os.homedir(), '.dotnet', 'dotnet');
  return fs.existsSync(dotnet);
}

const PIXEL_CHECK = `
import json, sys
from PIL import Image
from collections import Counter
im = Image.open(sys.argv[1]).convert('RGB'); px = im.load(); W, H = im.size
def c(x, y): return px[int(x), int(y)]
def dist(a, b): return sum(abs(a[i] - b[i]) for i in range(3))
hero = [c(x, 120) for x in (300, 500, 700, 900, 1100, 1300, 1400)]
def icon_score(x0, y0, x1, y1):
    cols = Counter(px[x, y] for y in range(y0, y1) for x in range(x0, x1))
    bg = cols.most_common(1)[0][0]
    return sum(1 for y in range(y0, y1) for x in range(x0, x1) if sum(abs(px[x, y][i] - bg[i]) for i in range(3)) > 70)
res = {
  'size': [W, H],
  'heroSpread': max(dist(a, b) for a in hero for b in hero),
  'logoSpread': dist(c(18, 17), c(40, 40)),
  'avatarSpread': dist(c(1330, 28), c(1350, 28)),
  'barSpread': dist(c(1060, 774), c(1380, 774)),
  'icons': {
    'diamond': icon_score(8, 100, 36, 140),
    'menu': icon_score(8, 140, 40, 175),
    'smile': icon_score(8, 270, 40, 305),
    'arrow': icon_score(8, 310, 40, 345),
    'gear': icon_score(8, 380, 40, 415),
    'search': icon_score(338, 16, 360, 40),
    'bell': icon_score(1300, 14, 1328, 42),
  },
}
print(json.dumps(res))
`;

test('官方 Axure 11 导出渲染 e2e：概览页 hero/logo/头像/进度条为渐变，侧栏 5 符号 + 搜索 + 铃铛可见', {
  skip: !axure11Ready() && '本机无 Axure RP 11 / dotnet，官方渲染 e2e 未运行（skip，不算通过）',
}, async (t) => {
  const { rpPath } = await convertBaseline();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-grad-icon-e2e-'));
  cleanups.push(() => { try { fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
  const r = spawnSync(NODE, [OFFICIAL, '--rp', rpPath, '--out', outDir, '--version', '11', '--viewport', '1440x900', '--pages', '概览'], {
    cwd: DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000,
    env: { ...process.env, ...(PY.env.PYTHONPATH ? { PYTHONPATH: PY.env.PYTHONPATH } : {}) },
  });
  if (r.status === 2) {
    t.skip('Axure 11 官方导出运行时不可用（脚本 exit 2）：' + ((r.stdout || '') + (r.stderr || '')).slice(-500));
    return;
  }
  assert.equal(r.status, 0, `官方导出失败（exit ${r.status}）：${(r.stderr || r.stdout || '').slice(-1500)}`);
  const report = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
  assert.equal(report.status, 'completed');
  assert.ok(report.export && report.export.htmlDir && fs.existsSync(report.export.htmlDir), '官方导出 html 目录缺失');
  const shot = path.join(outDir, '概览-first.png');
  assert.ok(fs.existsSync(shot), '缺少概览首屏截图');
  // 留证：把并排对比留给人工复核（截图路径进测试日志）
  const m = JSON.parse(runPy(PIXEL_CHECK, [shot]));
  console.log('[gradient-icon-e2e] shot=' + shot + ' metrics=' + JSON.stringify(m));
  assert.deepEqual(m.size, [1440, 900], '官方截图视口不对');
  assert.ok(m.heroSpread >= 150, 'hero 横幅不是渐变（整块纯色）：spread=' + m.heroSpread);
  assert.ok(m.logoSpread >= 40, 'logo 不是渐变：spread=' + m.logoSpread);
  assert.ok(m.avatarSpread >= 50, '头像不是渐变：spread=' + m.avatarSpread);
  assert.ok(m.barSpread >= 60, '进度条不是渐变：spread=' + m.barSpread);
  for (const [name, min] of Object.entries({ diamond: 60, menu: 60, smile: 25, arrow: 8, gear: 25, search: 12, bell: 50 })) {
    assert.ok(m.icons[name] >= min, `官方渲染里图标「${name}」不可见/丢字：非背景像素=${m.icons[name]}（要求≥${min}）`);
  }
});

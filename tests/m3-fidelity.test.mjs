// M3 保真残余回归（2026-12-30）：
//   ① bg-fx.html：径向渐变走 Axure 原生 radial-gradient（fill-center-point/fill-axis1/fill-axis2）；
//      多 stop 线性渐变保留；conic/repeating 原生表达不了 → 纯色兜底 + 明确 warning；
//      虚线/逐边不同边框/四角独立圆角 → Axure 原生无对应槽位，保持原生近似（实线/首边/最大圆角）+ 明确 warning
//      （rp1 仍带 borderDetail/cornerRadii 元数据，供后续升级原生编码；不为了这点差异整块栅格丢可编辑性/原生率）；
//      多重阴影给出 warning；统一圆角/边框仍走原生（不栅格）。
//   ② order-stacking.html：z-index 决定 .rp/axvg 的元件顺序（DOM 在前但 z 更低 → 画在下面）；
//      opacity、CSS transform rotate 写入原生属性。
//   ③ images.html：object-fit 固化成裁好的像素；srcset 按当前源采样；高分辨率图保留原始像素（2x）；
//      元素级 background-image:url() 作为底层图片节点还原。
// 有 Axure 11 + dotnet 时再加官方导出渲染的像素断言；缺运行时显式 skip。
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
const SERVER = path.join(DIR, 'server.mjs');
const OFFICIAL = path.join(DIR, 'scripts/fidelity/axure-official-preview.mjs');
const FIX = n => path.join(DIR, 'tests/fixtures', n);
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
    const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-m3-'));
    fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
    fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: PY.bin }));
    const port = await freePort();
    const token = 'm3-token';
    const child = spawn(process.execPath, [SERVER], {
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

async function convert(name) {
  const { base, token, errlog } = await startServer();
  let res;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      res = await fetch(base + '/api/import-html', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': token },
        body: JSON.stringify({ html: fs.readFileSync(FIX(name), 'utf8'), name, rpVersion: '11' }), signal: AbortSignal.timeout(240000),
      });
      break;
    } catch (e) {
      // 前一个测试若用 spawnSync 长时间阻塞事件循环，服务端已关闭空闲 keep-alive（5s）→ 复用死连接 ECONNRESET；重试一次
      if (attempt === 2) throw new Error(`转换 ${name} 请求失败：${e.message}\nserver err: ${errlog().slice(-1500)}`);
      await new Promise(r => setTimeout(r, 300));
    }
  }
  const data = await res.json();
  assert.ok(res.ok && data.ok, `${name} 转换失败：${data.error || ''}\n${errlog().slice(-1200)}`);
  assert.equal(Number(data.rpVersionUsed), 11);
  assert.ok(data.rpPath && fs.existsSync(data.rpPath), '缺少 .rp 产物');
  const outRoot = path.dirname(data.rpPath);
  const stem = path.basename(data.rpPath, '.rp');            // html-xxxx
  const rp1File = path.join(outRoot, 'import-' + stem.replace(/^html-/, '') + '.rp1');
  const rp1 = fs.existsSync(rp1File) ? fs.readFileSync(rp1File, 'utf8') : fs.readFileSync(path.join(outRoot, fs.readdirSync(outRoot).filter(f => f.endsWith('.rp1')).sort((a, b) => fs.statSync(path.join(outRoot, b)).mtimeMs - fs.statSync(path.join(outRoot, a)).mtimeMs)[0]), 'utf8');
  return { data, rpPath: data.rpPath, rp1, axvgDir: path.join(outRoot, stem) };
}

function collectFillProps(rpPath) {
  const records = readRecords(fs.readFileSync(rpPath));
  const fills = [];
  for (const r of records) {
    if (r.className !== 'Axure:Page') continue;
    let g; try { g = parsePayload(r); } catch { continue; }
    walkNodes(g.roots, n => {
      if (n.tag !== 1) return;
      const ft = field(n, 'fill-type');
      if (ft && ft.tag === 8) {
        const map = k => { const v = field(n, k); return v && v.tag === 1 ? Object.fromEntries(v.entries.map(([a, b]) => [a.text, b.value])) : undefined; };
        fills.push({
          type: ft.text,
          offsets: field(n, 'fill-offsets')?.items?.map(x => x.value),
          colors: field(n, 'fill-colors')?.items?.map(x => x.value),
          center: map('fill-center-point'), axis: map('fill-axis1'), axis2: map('fill-axis2'),
        });
      }
    });
  }
  return fills;
}

function collectStyleDOA(rpPath, doa) {
  const out = [];
  for (const r of readRecords(fs.readFileSync(rpPath))) {
    if (r.className !== 'Axure:Page') continue;
    let g; try { g = parsePayload(r); } catch { continue; }
    for (const o of g.objects.values()) {
      if (o.className !== 'Axure:Style') continue;
      const pl = field(o.body, 'PropList');
      for (const p of pl?.items || []) {
        const n = field(p, 'DOAName');
        if (n && (n.value & 0x3fffffff) === doa) {
          const v = field(p, 'Value');
          out.push(v && v.tag === 1 ? Object.fromEntries(v.entries.map(([a, b]) => [a.text, b.value])) : v?.value);
        }
      }
    }
  }
  return out;
}

function flattenAxvgItems(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir).filter(f => /^page_\d+\.axvg\.json$/.test(f)).sort()) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n.itemType !== undefined || n.name) out.push(n);
      for (const k of Object.keys(n)) if (k !== 'text' && k !== 'imageMap') walk(n[k]);
    };
    walk(data.scene);
  }
  return out;
}

function pngSize(file) {
  const b = fs.readFileSync(file);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

// ── 1. bg-fx：渐变/阴影/边框/圆角 ──────────────────────────────────────────
test('bg-fx v11：径向渐变原生、conic/repeating 兜底+warning、虚线/逐边/四角原生近似+warning、多阴影位图兜底', { timeout: 300000 }, async () => {
  const { data, rpPath, rp1, axvgDir } = await convert('bg-fx.html');
  const w = data.warnings || [];
  const joined = w.join('\n');
  assert.match(joined, /锥形渐变（conic-gradient）/, '缺少 conic 兜底 warning');
  assert.match(joined, /重复渐变（repeating/, '缺少 repeating 兜底 warning');
  assert.match(joined, /虚线\/点线边框/, '缺少虚线边框栅格 warning');
  assert.match(joined, /逐边颜色或线宽不同/, '缺少逐边边框栅格 warning');
  assert.match(joined, /四角圆角半径不一致/, '缺少独立圆角栅格 warning');
  assert.match(joined, /多重阴影/, '缺少多重阴影 warning');

  // rp1：径向声明带几何 + 停靠点；兜底细节随节点带下去；统一圆角不触发兜底
  assert.match(rp1, /gradient="radial:50,50,53\.72,136\.74,#FDE68A 0%,#F97316 60%,#B91C1C 100%"/, 'rad1 径向圆心/半轴/停靠点不对');
  assert.match(rp1, /gradient="radial:30,40,60,80,#93C5FD 0%,#1D4ED8 100%"/, 'rad2 径向椭圆百分比不对');
  assert.match(rp1, /gradient="radial:70,50,42\.86,54\.55,#A7F3D0 0%,#047857 100%"/, 'rad3 径向 px 尺寸归一化不对');
  assert.match(rp1, /gradient="135deg,#1D4ED8 0%,#7C3AED 40%,#EC4899 100%"/, '三色线性渐变停靠点丢失');
  assert.match(rp1, /#corners[^\n]*cornerRadii=\[28,4,16,2\]/, '四角独立圆角未采集');
  assert.match(rp1, /#dashed[^\n]*borderDetail=/, '虚线边框细节未采集');
  const sidesLine = rp1.split('\n').find(l => /#sides\b/.test(l)) || '';
  assert.match(sidesLine, /"side":"left","w":6,"c":"#EF4444"/, '逐边边框缺左边 6px 红');
  assert.match(sidesLine, /"side":"right","w":2,"c":"#22C55E"/, '逐边边框缺右边 2px 绿');
  assert.match(sidesLine, /"side":"bottom","w":4,"c":"#3B82F6"/, '逐边边框缺底边 4px 蓝');
  const uniLine = rp1.split('\n').find(l => /#uni\b/.test(l)) || '';
  assert.ok(uniLine && !/cornerRadii|borderDetail/.test(uniLine), '统一圆角/边框节点不应进入栅格兜底');

  // .rp：3 个原生 radial-gradient 带 center/axis1/axis2；线性 3 停靠；兜底位图 ImageBox 至少 3 张
  const fills = collectFillProps(rpPath);
  const radials = fills.filter(f => f.type === 'radial-gradient');
  assert.equal(radials.length, 3, '原生 radial-gradient 数量应 3，实际 ' + radials.length);
  for (const r of radials) {
    assert.ok(r.center && r.axis && r.axis2, 'radial 缺 fill-center-point/fill-axis1/fill-axis2');
  }
  const r1 = radials.find(r => JSON.stringify(r.offsets) === JSON.stringify([0, 0.6, 1]));
  assert.ok(r1, '径向三停靠未写成原生');
  assert.equal(r1.center.X, 0.5); assert.equal(r1.center.Y, 0.5);
  assert.ok(Math.abs(r1.axis.X - (0.5 + 0.5372)) < 0.001, 'axis1 应为 center+rx');
  assert.ok(Math.abs(r1.axis2.Y - (0.5 + 1.3674)) < 0.001, 'axis2 应为 center+ry');
  assert.ok(fills.some(f => f.type === 'linear-gradient' && JSON.stringify(f.offsets) === JSON.stringify([0, 0.4, 1])), '线性三停靠未写成原生');
  assert.ok(radials.every(r => r.axis2), 'radial 缺 axis2');
  // 原生阴影（单阴影的 gradshadow / inset）：DOA 72/73 存在
  const outer = collectStyleDOA(rpPath, 72), inner = collectStyleDOA(rpPath, 73);
  assert.ok(outer.length >= 2, '外阴影 DOA 72 缺失');
  assert.ok(inner.length >= 1, '内阴影 DOA 73 缺失');
  // conic/repeating 不写成原生渐变（纯色兜底）
  assert.ok(!fills.some(f => f.type === 'conic-gradient' || f.type === 'repeating-linear-gradient'), '不应伪造原生 conic/repeating');
  // axvg 里统一圆角节点仍是矢量矩形
  const items = flattenAxvgItems(axvgDir);
  assert.ok(items.some(it => it.name === '统一圆角与边框'), '统一圆角与边框的文字元件缺失');
  const uniBg = items.find(it => it.name && it.name.startsWith('bg-区块') && Array.isArray(it.corners) && it.corners[0] === 12
    && (it.backgroundFills || []).some(b => b.type === 1));
  assert.ok(uniBg, '统一圆角与边框的背景应保持原生矢量矩形（corners=12 + solid 填充），不被栅格化');
  // 虚线/逐边/四角：原生近似（保持矢量，不整块栅格化）：
  //   四角独立圆角取最大半径 28 近似；虚线按实线；逐边取首边描边——都由 warning 明说
  const bgOf = nm => items.find(it => it.name === nm);
  for (const nm of ['bg-box-虚线边框', 'bg-box-逐边不同边框', 'bg-box-四角独立圆角']) {
    const it = bgOf(nm);
    assert.ok(it, nm + ' 缺失');
    assert.ok(!(it.backgroundFills || []).some(b => b.type === 3), nm + ' 不应被整块栅格化成图片');
  }
  assert.deepEqual(bgOf('bg-box-四角独立圆角').corners, [28, 28, 28, 28], '四角独立圆角应按最大半径 28 近似（可用 warning 看到）');
});

// ── 1b. 官方导出渲染（Axure 11）：径向渐变中心/边缘颜色正确、虚线/逐边/四角兜底可见 ──
function axureReady() {
  if (!fs.existsSync(AXURE11_APP)) return false;
  const dotnet = process.env.AXURE_DOTNET || path.join(os.homedir(), '.dotnet', 'dotnet');
  return fs.existsSync(dotnet);
}
test('bg-fx 官方导出渲染：径向渐变不是纯色（原生 radial-gradient 生效）', { timeout: 300000 }, async (t) => {
  if (!axureReady()) { t.skip('缺 Axure RP 11 或 dotnet，官方渲染断言跳过'); return; }
  const { rpPath, axvgDir } = await convert('bg-fx.html');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-m3-axure-'));
  cleanups.push(() => { try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {} });
  const dot = path.dirname(process.env.AXURE_DOTNET || path.join(os.homedir(), '.dotnet', 'dotnet'));
  const r = spawnSync(process.execPath, [OFFICIAL, '--rp', rpPath, '--out', outDir, '--viewport', '1440x900', '--dpr', '1'], {
    cwd: DIR, encoding: 'utf8', timeout: 240000, env: { ...process.env, PATH: dot + path.delimiter + (process.env.PATH || '') },
  });
  if (r.status === 2) { t.skip('官方导出/渲染运行时不可用：' + (r.stderr || r.stdout).slice(-200)); return; }
  assert.equal(r.status, 0, '官方导出失败：' + (r.stderr || r.stdout).slice(-600));
  const rep = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
  assert.equal(rep.status, 'completed');
  const first = rep.pages.find(p => p.first && p.first.path);
  assert.ok(first, '没有首屏截图');
  const items = flattenAxvgItems(axvgDir);
  const rectOf = pred => { const it = items.find(pred); assert.ok(it && it.rect, '找不到元件 rect'); const r = it.rect; return { x: r.location.x, y: r.location.y, w: r.size.width, h: r.size.height }; };
  // axvg 里 label 的 name 就是文本
  const rad1 = rectOf(it => it.name === '径向圆 3 停靠' || (it.text && JSON.stringify(it.text).includes('径向圆 3 停靠')));
  const out = runPy(`
import json, sys
from PIL import Image
im = Image.open(sys.argv[1]).convert('RGB')
r = json.loads(sys.argv[2])
def px(x, y): return im.getpixel((int(x), int(y)))
def dist(a, b): return sum(abs(a[i] - b[i]) for i in range(3))
cx, cy = r['x'] + r['w'] / 2, r['y'] + r['h'] / 2
center = px(cx, cy)
edge = px(r['x'] + 6, r['y'] + 6)
print(json.dumps({'center': center, 'edge': edge, 'dist': dist(center, edge), 'size': im.size}))
`, [first.first.path, JSON.stringify(rad1)]);
  const m = JSON.parse(out);
  assert.ok(m.dist > 80, '径向渐变在官方渲染里看不出中心→边缘变化（可能退化成纯色）：' + JSON.stringify(m));
  // 中心应对应首色 #FDE68A（253,230,138），边缘趋近末色 #B91C1C
  assert.ok(m.center[0] > 200 && m.center[1] > 150 && m.center[2] > 80, '径向渐变中心颜色不对：' + JSON.stringify(m.center));
});

// ── 2. order-stacking：z-index / opacity / transform ─────────────────────────
test('order-stacking v11：z-index 决定元件顺序、opacity 与 CSS 旋转写入原生', { timeout: 300000 }, async () => {
  const { rp1, axvgDir, rpPath } = await convert('order-stacking.html');
  assert.match(rp1, /#above[^\n]*\bz=9\b/, 'z-index 9 未采集到 #above');
  assert.match(rp1, /#below[^\n]*\bz=1\b/, 'z-index 1 未采集到 #below');
  assert.match(rp1, /#neg[^\n]*\bz=-1\b/, '负 z-index 未采集到 #neg');
  assert.match(rp1, /#rot[^\n]*rotation=12\b/, 'CSS rotate(12deg) 未还原成 rotation=12');
  assert.match(rp1, /#faded[^\n]*opacity=0\.35\b/, 'opacity 0.35 未采集');
  const items = flattenAxvgItems(axvgDir);
  const idx = pred => items.findIndex(pred);
  const iAbove = idx(it => it.name === '上层 z9' || (it.text && JSON.stringify(it.text).includes('上层 z9')));
  const iBelow = idx(it => it.name === '下层 z1' || (it.text && JSON.stringify(it.text).includes('下层 z1')));
  assert.ok(iAbove >= 0 && iBelow >= 0, '找不到上下层元件');
  assert.ok(iBelow < iAbove, `z-index 排序错误：下层 z1 应画在 上层 z9 之前（index ${iBelow} vs ${iAbove}）`);
  // 3(ctx) 容器应在 z5 之前（容器整体 z=3 < 5），且其内部 z100 不影响外层顺序
  const iCtx = idx(it => it.name === '上下文' || (it.text && JSON.stringify(it.text).includes('上下文')));
  const iSib = idx(it => it.name === 'z5' || (it.text && JSON.stringify(it.text).includes('z5')));
  assert.ok(iCtx >= 0 && iSib >= 0 && iCtx < iSib, `层叠上下文外排序错误：ctx(z3) 应在外层 z5 之前（${iCtx} vs ${iSib}）`);
  assert.ok(items.some(it => Number(it.rotation) === 12), 'axvg 没有 rotation=12 的元件');
  assert.ok(items.some(it => Math.abs(Number(it.opacity) - 0.35) < 0.01), 'axvg 没有 opacity=0.35 的元件');
  // .rp 原生 DOA 50 旋转
  const rots = collectStyleDOA(rpPath, 50).filter(v => typeof v === 'number');
  assert.ok(rots.some(v => Math.abs(v - 12) < 0.5), 'rp 里没有 DOA 50 旋转≈12°');
});

// ── 3. images：object-fit / srcset / 原始分辨率 / 元素背景图 ─────────────────
test('images v11：object-fit 固化、srcset 当前源、高分辨率保留原始像素、元素级背景图还原', { timeout: 300000 }, async () => {
  const { data, rp1 } = await convert('images.html');
  assert.ok(!(data.warnings || []).some(w => /背景图未能提取/.test(w)), '元素级背景图不应再报提取失败');
  assert.match(rp1, /image #cov \[200x100\][^\n]*radius=10/, 'cover 图缺失/圆角丢失');
  // 4 张 <img> + 2 张 ELEMENT_BG
  const bgLines = rp1.split('\n').filter(l => /name="?ELEMENT_BG/.test(l));
  assert.equal(bgLines.length, 2, '元素级背景图应还原 2 张（bg/bgrep），实际 ' + bgLines.length);
  assert.match(rp1, /box #bg\b/, '#bg 外层 box 缺失');
  // 依据 rp1 的 src 找到资源并检查像素尺寸
  const srcOf = id => {
    const line = rp1.split('\n').find(l => new RegExp('image #' + id + '\\b').test(l)) || '';
    const m = line.match(/src=(\S+)/); return m ? m[1] : null;
  };
  const assetsRoot = path.resolve(axvgDirOf(rp1, data));
  const natSrc = srcOf('nat');
  assert.ok(natSrc, '#nat 源图缺失');
  const nat = pngSize(path.join(assetsRoot, natSrc));
  assert.equal(nat.w, 64, '#nat 原图 64px 宽应保留原始像素（不再压成 32px 框尺寸）');
  assert.equal(nat.h, 64);
  const covSrc = srcOf('cov');
  assert.ok(covSrc, '#cov 缺失');
  const cov = pngSize(path.join(assetsRoot, covSrc));
  // 源图 400x400 → 200x100 框 cover 裁切；并按原始分辨率 2x 采样（400x200），保持 2:1 裁切比例
  assert.equal(cov.w, 400); assert.equal(cov.h, 200, 'cover 图应按 200x100 框裁成 2:1，再 2x 采样成 400x200');
  const ssSrc = srcOf('ss1');
  assert.ok(ssSrc, '#ss1 缺失');
  const ss = pngSize(path.join(assetsRoot, ssSrc));
  assert.equal(ss.w, 240, 'srcset 在 dpr=1 下应选 1x 源（240x120）');
  assert.equal(ss.h, 120);
  // 元素背景图尺寸 = 元素盒尺寸
  const bgImgLine = rp1.split('\n').find(l => /name="?ELEMENT_BG/.test(l)) || '';
  const bgSrc = (bgImgLine.match(/src=(\S+)/) || [])[1];
  assert.ok(bgSrc, 'ELEMENT_BG 资源缺失');
  const bgPng = pngSize(path.join(assetsRoot, bgSrc));
  assert.deepEqual([bgPng.w, bgPng.h], [200, 120]);
});

function axvgDirOf(rp1, data) {
  // rp1 的 assets/... 相对 OUT 根（= path.dirname(rpPath)）
  return path.dirname(data.rpPath);
}

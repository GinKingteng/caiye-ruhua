// 页面级背景色 / 左对齐 / 卡片阴影（Axure 原生）：
//   ① 结构断言：visual-gradient.html 转出的 v11 .rp 里 Axure:PageStyle.PropList 含
//        DOA 7  (= fill，ARGB = body 背景 #F5F6F7) 与 DOA 26 (= 页面对齐 near/left)；
//        卡片的 Axure:Style.PropList 含 DOA 72 (外阴影 On=true, offsetY 6, blur 20, alpha 0.08)；
//   ② 本机有 Axure 11 + dotnet + Chrome 时再跑官方 HTML 导出，断言官方导出页
//        page.style.fill 为 #F5F6F7、pageAlignment='near'（body 不再 margin auto 居中）、
//        卡片 bg-区块 2 的 outerShadow 为原生阴影（而不是缺阴影/整块栅格）。缺环境只 skip ② 并标注。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/visual-gradient.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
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
const fieldOf = (node, key) => node?.entries?.find(([k]) => k.text === key)?.[1];
const listOf = (node) => node?.items ?? [];
const loadPageData = (file) => {
  let captured = null;
  const sandbox = { $axure: { loadCurrentPage: (d) => { captured = d; } } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox);
  return captured;
};

test('页面背景色/左对齐/原生阴影：rp 结构 + 官方渲染', { timeout: 300000 }, async (t) => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-page-style-'));
  const port = await freePort();
  const TOKEN = 'page-style-token';
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
      ZEE_PYTHON: PY.bin, ...(PY.env.PYTHONPATH ? { PYTHONPATH: PY.env.PYTHONPATH } : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (b) => { err += String(b); });
  const base = `http://127.0.0.1:${port}`;
  const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };
  try {
    let up = false;
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null) break;
      try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
      await sleep(150);
    }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));
    const resp = await fetch(base + '/api/import-html', {
      method: 'POST', headers: H,
      body: JSON.stringify({ html: fs.readFileSync(FIXTURE, 'utf8'), name: 'visual-gradient.html', rpVersion: 11, jobId: 'pagestyle' + Date.now().toString(36) }),
    });
    const j = await resp.json();
    assert.equal(resp.status, 200, JSON.stringify(j).slice(0, 400) + ' / ' + err.slice(-600));
    assert.equal(j.ok, true, 'visual-gradient v11 转换应成功: ' + JSON.stringify(j).slice(0, 400));
    assert.ok(j.rpPath && fs.existsSync(j.rpPath), '响应应给出 rpPath');
    const rpPath = j.rpPath;

    // ---- 结构断言：Axure:PageStyle.PropList ----
    const { readRecords } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/rp-records.mjs')).href);
    const { parsePayload } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/parse-payload.mjs')).href);
    const pageRecs = readRecords(fs.readFileSync(rpPath)).filter(r => r.className === 'Axure:Page');
    assert.ok(pageRecs.length >= 1, 'rp 应有 Axure:Page 记录');
    let foundFill = null, foundAlign = false;
    const stylesWithOuterShadow = [];
    for (const rec of pageRecs) {
      const graph = parsePayload(rec);
      for (const o of graph.objects.values()) {
        if (o.className === 'Axure:PageStyle') {
          for (const p of listOf(fieldOf(o.body, 'PropList'))) {
            const key = fieldOf(p, 'DOAName')?.value & 0x3fffffff;
            const value = fieldOf(p, 'Value');
            if (key === 7) {
              foundFill = (fieldOf(value, 'fill-color')?.value >>> 0) ?? null;
            }
            if (key === 26) foundAlign = value && value.entries && value.entries.length === 0;
          }
        }
        if (o.className === 'Axure:Style') {
          let outer = null, radius = null;
          for (const p of listOf(fieldOf(o.body, 'PropList'))) {
            const key = fieldOf(p, 'DOAName')?.value & 0x3fffffff;
            const value = fieldOf(p, 'Value');
            if (key === 72) outer = value;
            if (key === 71) radius = value?.value;
          }
          if (outer && fieldOf(outer, 'On')?.value === true) {
            stylesWithOuterShadow.push({
              offsetX: fieldOf(outer, 'OffsetX')?.value, offsetY: fieldOf(outer, 'OffsetY')?.value,
              blur: fieldOf(outer, 'BlurRadius')?.value, color: fieldOf(outer, 'Color')?.value >>> 0, spread: fieldOf(outer, 'Spread')?.value,
              radius,
            });
          }
        }
      }
    }
    assert.equal(foundFill, 0xfff5f6f7, 'PageStyle DOA 7 应为 body 背景 #F5F6F7（ARGB 0xFFF5F6F7）');
    assert.equal(foundAlign, true, 'PageStyle DOA 26（空 map）应写入：页面对齐设为 near/left，官方导出 body 不再 margin auto 居中');
    assert.ok(stylesWithOuterShadow.length >= 1, '应有元件把外阴影写成 Axure 原生 effects（Style DOA 72 On=true）');
    assert.ok(stylesWithOuterShadow.some(s => s.offsetX === 0 && s.offsetY === 6 && s.blur === 20 && s.color === 0x140f172a && s.radius === 14),
      '卡片阴影应保留源页 .card 的 0 6px 20px rgba(15,23,42,.08) 与圆角 14：' + JSON.stringify(stylesWithOuterShadow));

    // ---- 官方渲染断言：缺 Axure 11 环境时 skip 并标注 ----
    const runtime = JSON.parse(spawnSync(process.execPath, [path.join(DIR, 'scripts/fidelity/detect-axure-runtime.mjs')], { encoding: 'utf8', timeout: 60000 }).stdout || '{}');
    if (!runtime.usable?.[11] || !runtime.chrome?.path) {
      t.skip('本机缺 Axure 11 官方导出依赖（dotnet/Axure 11/Chrome），已跳过官方 HTML 渲染断言；结构断言已通过');
      return;
    }
    const previewOut = path.join(iso, 'preview');
    const exported = spawnSync(process.execPath, [path.join(DIR, 'scripts/fidelity/axure-official-preview.mjs'), '--rp', rpPath, '--out', previewOut, '--version', '11', '--viewport', '1440x900'],
      { encoding: 'utf8', timeout: 240000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(exported.status, 0, '官方 HTML 导出应成功（exit 0）：' + String(exported.stderr || exported.stdout).slice(-800));
    const htmlDir = path.join(previewOut, 'html');
    const pageName = '渐变与图片自检样本';
    const pageData = loadPageData(path.join(htmlDir, 'files', pageName, 'data.js'));
    const pageStyle = pageData.page.style;
    assert.equal(pageStyle.pageAlignment, 'near', '官方导出 data.js 的 pageAlignment 应为 near（左对齐）');
    assert.equal(pageStyle.fill?.fillType, 'solid');
    assert.equal(pageStyle.fill?.color >>> 0, 0xfff5f6f7, '官方导出 data.js 的 page.fill 应为 #F5F6F7');
    const css = fs.readFileSync(path.join(htmlDir, 'files', pageName, 'styles.css'), 'utf8');
    const bodyCss = /body\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    assert.match(bodyCss, /background-color:\s*rgba\(245,\s*246,\s*247,\s*1\)/, '官方导出样式 body 应带背景色 rgba(245,246,247,1)');
    assert.match(bodyCss, /margin-left:\s*0/, '官方导出样式 body 应 margin-left:0（不居中）');
    assert.doesNotMatch(bodyCss, /margin-left:\s*auto/, '官方导出样式 body 不应再有 margin-left:auto');
    // 官方 data.js 里卡片的 outerShadow 应为原生阴影。M4a 起带标题+边界的卡片组按「卡片-<标题>」
    // 命名，背景随之叫 bg-卡片-*；旧命名 bg-区块 2 仍作为未语义化页面的兼容回退。
    let card = null;
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (o.label === 'bg-区块 2') card = card || o;
      if (typeof o.label === 'string' && o.label.startsWith('bg-卡片-')) card = o;
      for (const k of Object.keys(o)) walk(o[k]);
    };
    walk(pageData.page);
    assert.ok(card, '官方导出 data.js 应含卡片背景元件（bg-卡片-* 或旧名 bg-区块 2）');
    // 裁剪窄页面时保留源页视口里的偏移（body padding 28px）：卡片 location 应是 (28,28)
    assert.equal(card.style.location?.x, 28, '官方导出卡片 x 应为 28（源页 body padding，不再被裁到 0）');
    assert.equal(card.style.location?.y, 28, '官方导出卡片 y 应为 28（源页 body padding，不再被裁到 0）');
    const os2 = card.style.outerShadow;
    assert.ok(os2 && os2.on === true, '官方导出 data.js 卡片 outerShadow.on 应为 true（原生阴影，不是空）');
    assert.equal(os2.offsetX, 0); assert.equal(os2.offsetY, 6); assert.equal(os2.blurRadius, 20); assert.equal(os2.spread, 0);
    assert.ok(Math.abs((os2.color?.a ?? 0) - 0.08) < 0.02, '阴影 alpha 应约 0.08，实际 ' + os2.color?.a);
  } finally {
    try { child.kill('SIGTERM'); } catch {}
  }
});

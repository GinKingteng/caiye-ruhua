#!/usr/bin/env node
/**
 * fidelity 产物侧采集（产品侧 → 首屏 1280×800 PNG + capture JSON）。
 *
 * 三种来源：
 *   1) --product-dir <产物目录>                读 <目录>/page_1.png（1x，优先）或 <目录>/01-preview.png（2x 整页，offline-proxy）
 *   2) --api-preview-name <name> --port <端口>  调 GET /api/preview?name=... 取预览 PNG（同样是 offline-proxy）
 *   3) --axure-preview <首屏PNG> 或 --mode axure-render
 *       真实 Axure 渲染截图（官方 HTML → 同一 1280×800 Chrome 首屏）。拿不到就写 status:"not-run" 并 exit 2，
 *       绝不假 pass。
 *
 * 明确标注：
 *   · 01-preview.png（以及 /api/preview 返回的它）是引擎 Pillow 离线代理预览（compiler.py 的 preview2x
 *     复制为 01-preview.png），不是 Axure 打开 .rp 后的真实渲染。
 *   · offline-proxy 只有首屏像素可比；元素 DOM / 文本属性 / 几何误差 → 无数据，写 not-run。
 *   · 产物图按 CSS 像素 1:1 放到 1280×800 首屏画布（2x 图先除以 2，不缩放），超出裁掉、不足用底色补齐。
 *
 * 用法：
 *   node scripts/fidelity/capture-product.mjs --product-dir <out>/html-xxxx --out <输出目录> [--width 1280] [--height 800]
 *   node scripts/fidelity/capture-product.mjs --mode axure-render --axure-preview /tmp/axure-first.png --out <输出目录>
 * 输出：<out>/product.json + <out>/product-firstscreen.png
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs, opt, numOpt, ensureDir, pngSize, runImg, basename } from './lib.mjs';

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.error('用法: node scripts/fidelity/capture-product.mjs (--product-dir <dir> | --api-preview-name <name> --port <p> | --mode axure-render --axure-preview <png>) --out <输出目录> [--fixture <name>] [--width 1280] [--height 800]');
  process.exit(2);
}
const outDir = resolve(process.cwd(), opt(args, 'out') || '');
if (!opt(args, 'out')) { console.error('缺少 --out <输出目录>'); process.exit(2); }
ensureDir(outDir);
const width = numOpt(args, 'width', 1280), height = numOpt(args, 'height', 800);
const jsonPath = join(outDir, 'product.json');
const firstPng = join(outDir, 'product-firstscreen.png');
const viewport = { width, height };

function writeNotRun(kind, reason, extra = {}) {
  const payload = {
    schema: 'caiye-fidelity-capture/1',
    kind,
    status: 'not-run',
    reason,
    viewport,
    capturedAt: new Date().toISOString(),
    elementCount: 0,
    elements: [],
    notes: ['not-run 不是 pass：真实 Axure 渲染不可用时不得当作保真通过'],
    ...extra,
  };
  writeFileSync(jsonPath, JSON.stringify(payload, null, 2), 'utf8');
  console.log(JSON.stringify({ ok: false, status: 'not-run', json: jsonPath, kind, reason }));
}

const mode = opt(args, 'mode', null);
const axure = opt(args, 'axure-preview', null);
const wantAxure = mode === 'axure-render' || !!axure;

let kind, rawPng, apiName = null, productDir = null, divisor = 1, rawLabel = '';

if (wantAxure) {
  kind = 'axure-render';
  if (!axure || !existsSync(resolve(process.cwd(), axure))) {
    writeNotRun('axure-render', '真实 Axure 渲染不可用：未提供有效的 --axure-preview 首屏截图（需先用 native-check --compile / exportPrototype 导出官方 HTML，再用同一 1280×800 Chrome 截图）');
    process.exit(2);
  }
  rawPng = resolve(process.cwd(), axure);
} else {
  kind = 'offline-proxy';
  if (opt(args, 'product-dir')) {
    productDir = resolve(process.cwd(), opt(args, 'product-dir'));
    // 1x 优先（page_1.png 是 1x 整页/首屏图）；只有 01-preview.png（2x）时按 2x 处理
    const p1 = join(productDir, 'page_1.png');
    const ov = join(productDir, '01-preview.png');
    if (existsSync(p1)) { rawPng = p1; divisor = 1; rawLabel = 'page_1.png (1x)'; }
    else { rawPng = ov; divisor = 2; rawLabel = '01-preview.png (2x)'; }
    if (!existsSync(rawPng)) {
      writeNotRun('offline-proxy', `产物目录里没有 page_1.png / 01-preview.png：${productDir}`, { source: { productDir } });
      process.exit(1);
    }
  } else if (opt(args, 'api-preview-name') && opt(args, 'port')) {
    apiName = String(opt(args, 'api-preview-name'));
    const port = numOpt(args, 'port', 0);
    const base = `http://127.0.0.1:${port}`;
    try {
      let token = '';
      try {
        const r = await fetch(base + '/');
        const html = await r.text();
        const m = /window\.__CAIYE_TOKEN\s*=\s*("(?:[^"\\]|\\.)*")/.exec(html);
        if (m) token = JSON.parse(m[1]);
      } catch { /* 老版本无令牌 */ }
      const headers = {};
      if (token) headers['X-Caiye-Token'] = token;
      const r = await fetch(`${base}/api/preview?name=${encodeURIComponent(apiName)}`, { headers, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error(`/api/preview?name=${apiName} 返回 HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('/api/preview 返回的不是 PNG');
      rawPng = join(outDir, 'preview-from-api.png');
      writeFileSync(rawPng, buf);
      divisor = 2; // /api/preview 返回的 01-preview.png 是 2x；pages-sheet.png 是 1x，无法从尺寸可靠区分
      rawLabel = `api /api/preview?name=${apiName}`;
    } catch (e) {
      writeNotRun('offline-proxy', `按接口取预览失败：${e.message}`, { source: { apiPreview: apiName, port } });
      process.exit(1);
    }
  } else {
    console.error('需要 --product-dir <dir> 或 --api-preview-name <name> --port <端口>（或 --axure-preview <png> / --mode axure-render）');
    process.exit(2);
  }
}

if (opt(args, 'divisor')) { divisor = numOpt(args, 'divisor', divisor); rawLabel = rawLabel || basename(rawPng); }
const imgRes = runImg(['firstscreen', '--in', rawPng, '--out', firstPng, '--width', String(width), '--height', String(height), '--divisor', String(divisor)]);
if (!imgRes.ok) {
  writeNotRun(kind, `首屏图处理失败：${imgRes.error || '未知错误'}`, { source: { rawImage: rawPng } });
  process.exit(1);
}
const fixture = opt(args, 'fixture', productDir ? basename(productDir) : basename(rawPng));
const isAxure = kind === 'axure-render';
const payload = {
  schema: 'caiye-fidelity-capture/1',
  kind,
  status: 'measured',
  label: isAxure ? 'Axure 官方渲染（首屏）' : '引擎 Pillow 离线代理预览 01-preview.png（首屏，缩放后）',
  fixture,
  source: { productDir, rawImage: rawPng, rawLabel: rawLabel || basename(rawPng), apiPreview: apiName, divisor },
  viewport,
  capturedAt: new Date().toISOString(),
  originalSize: { w: imgRes.srcSize[0], h: imgRes.srcSize[1] },
  divisor: imgRes.divisor,
  cssSize: { w: imgRes.cssSize[0], h: imgRes.cssSize[1] },
  croppedWidth: imgRes.croppedWidth,
  croppedHeight: imgRes.croppedHeight,
  padded: imgRes.padded,
  firstScreenPng: firstPng,
  firstScreenSize: pngSize(firstPng),
  elementCount: 0,
  elements: [],
  notes: isAxure
    ? ['产物侧 = 外部提供的真实 Axure 官方渲染首屏截图（同一 1280×800 视口）']
    : [
      '产物侧 = page_1.png（1x，优先）或 01-preview.png（2x）/api/preview，是引擎 Pillow 离线代理预览（compiler.py 的 preview2x 复制为 01-preview.png），不是 Axure 打开 .rp 后的真实渲染。',
      '只有首屏像素可比；元素 DOM / 文本属性等值率 / 几何误差 / M7b 真实渲染 → 无数据，由 compare.mjs 写 not-run，不得当 PASS。',
      '首屏处理：2x 图先除以 2 回到 1x CSS 像素，再 1:1 放到 1280×800 画布左上（超出裁掉、不足用左上角底色补齐），不缩放。',
    ],
};
if (!isAxure) {
  payload.axureRender = {
    status: 'not-run',
    reason: '未接入真实 Axure 渲染：需要 native-check --compile / exportPrototype 导出官方 HTML 后用同一 1280×800 Chrome 截图；本文件的像素来自 Pillow 离线代理预览，不是 Axure 渲染',
  };
}
writeFileSync(jsonPath, JSON.stringify(payload, null, 2), 'utf8');
console.log(JSON.stringify({
  ok: true, kind, status: 'measured', json: jsonPath, firstScreenPng: firstPng,
  originalSize: payload.originalSize, firstScreenSize: payload.firstScreenSize,
  elements: 0, axureRender: isAxure ? 'measured' : 'not-run',
}));

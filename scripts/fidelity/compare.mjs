#!/usr/bin/env node
/**
 * fidelity 对比：输入两份 capture JSON（ref.json / product.json，含首屏 PNG），输出 fidelity-<ver>.json。
 *
 * 算什么：
 *   · 首屏区域均值差（1280×800，逐像素 RGB 通道均值 /255×100%；按 grid×grid 分块，整体 = 块均值再平均）
 *   · 最差块（mean 最大的块，row/col/index）
 *   · 文本属性等值率（fontFamily/fontSize/fontWeight/lineHeight/letterSpacing/textAlign/
 *     textDecorationLine/color/backgroundColor）—— 需要两侧都有 elements（DOM 采集）；offline-proxy 没有 → not-run
 *   · 几何误差（匹配元素 rect 的 |dx| |dy| |dw| |dh| 均值；位置 ±1px、尺寸 ±2px 内的比例）—— 同上，无 → not-run
 *
 * 结论口径（诚实优先）：
 *   · 只有 m7b（真实 Axure 渲染）可量、且有 DOM 时，verdict 才可能是 pass；
 *   · 产物侧是 offline-proxy（Pillow 离线代理预览 01-preview.png）时，m7b = not-run，verdict 最多 'partial'；
 *     首屏视觉差超过阈值 → 'fail'。not-run 永远不是 pass。
 *
 * 用法：
 *   node scripts/fidelity/compare.mjs --ref <dir>/ref.json --product <dir>/product.json \
 *        --ver 1.1.0 [--out-dir /tmp/caiye-fidelity] [--grid 3] [--threshold 2]
 * 输出：<out-dir>/fidelity-<ver>.json，并把摘要打印到 stdout。
 */
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, opt, numOpt, runImg, readFileSync } from './lib.mjs';

const STYLE_KEYS = ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'textAlign', 'textDecorationLine', 'color', 'backgroundColor'];
const TEXT_STYLE_TARGET = 0.98;      // 规划 M9：文本属性等值率 ≥ 98%
const GEOMETRY_TARGET = 0.98;        // 规划 M10：几何容差内比例 ≥ 98%
const DEFAULT_VISUAL_THRESHOLD = 2.0; // 规划 M7b：首屏均值 ≤ 2%

const normText = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();

/** 把某个 computed 样式值归一化后再比（不改变语义，只消除等价写法） */
function styleValue(v, key) {
  const s = String(v == null ? '' : v).trim();
  if (key === 'fontFamily') return s.split(',')[0].replace(/["']/g, '').trim().toLowerCase();
  if (key === 'fontWeight') return s === 'normal' ? '400' : s === 'bold' ? '700' : s;
  if (key === 'letterSpacing') return s === 'normal' ? '0px' : s;
  if (key === 'backgroundColor') return (s === 'rgba(0, 0, 0, 0)' || s === 'transparent') ? 'transparent' : s;
  return s;
}

/**
 * 纯函数：比较两份 capture 的 elements（供 CLI 与 selftest 共用）。
 * 匹配：同文本（归一化）里取 rect 距离（|dx|+|dy|）最小且 ≤200px 的候选；不重复使用。
 */
export function compareElements(refEls, prodEls) {
  const refs = (refEls || []).filter(e => normText(e.text));
  const prods = (prodEls || []).filter(e => normText(e.text));
  const used = new Set();
  let matched = 0, eq = 0, total = 0, within = 0, geoT = 0;
  const dxs = [], dys = [], dws = [], dhs = [];
  const unmatchedRefs = [];
  for (const r of refs) {
    const t = normText(r.text);
    let best = -1, bestD = Infinity;
    for (let i = 0; i < prods.length; i++) {
      if (used.has(i)) continue;
      const p = prods[i];
      if (normText(p.text) !== t) continue;
      const d = Math.abs((p.rect?.x || 0) - (r.rect?.x || 0)) + Math.abs((p.rect?.y || 0) - (r.rect?.y || 0));
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best < 0 || bestD > 200) { unmatchedRefs.push({ text: r.text, rect: r.rect }); continue; }
    used.add(best);
    matched++;
    const p = prods[best];
    for (const k of STYLE_KEYS) {
      total++;
      if (styleValue(r.style?.[k], k) === styleValue(p.style?.[k], k)) eq++;
    }
    const dx = +((p.rect?.x || 0) - (r.rect?.x || 0)).toFixed(2);
    const dy = +((p.rect?.y || 0) - (r.rect?.y || 0)).toFixed(2);
    const dw = +((p.rect?.w || 0) - (r.rect?.w || 0)).toFixed(2);
    const dh = +((p.rect?.h || 0) - (r.rect?.h || 0)).toFixed(2);
    dxs.push(dx); dys.push(dy); dws.push(dw); dhs.push(dh);
    geoT++;
    if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1 && Math.abs(dw) <= 2 && Math.abs(dh) <= 2) within++;
  }
  const absMean = a => (a.length ? +(a.reduce((s, v) => s + Math.abs(v), 0) / a.length).toFixed(2) : null);
  return {
    status: 'measured',
    refTextElements: refs.length,
    prodTextElements: prods.length,
    matched,
    unmatchedRefCount: unmatchedRefs.length,
    unmatchedRefs: unmatchedRefs.slice(0, 8),
    textStyle: { status: 'measured', comparedProperties: total, equalProperties: eq, equalRate: total ? +(eq / total).toFixed(4) : null },
    geometry: {
      status: 'measured', matched: geoT, withinTolerance: within,
      withinToleranceRate: geoT ? +(within / geoT).toFixed(4) : null,
      meanAbsDx: absMean(dxs), meanAbsDy: absMean(dys), meanAbsDw: absMean(dws), meanAbsDh: absMean(dhs),
      tolerance: { positionPx: 1, sizePx: 2 },
    },
  };
}

function loadCapture(p) {
  const j = JSON.parse(readFileSync(p, 'utf8'));
  if (!j || !j.schema || !String(j.schema).startsWith('caiye-fidelity-capture/')) throw new Error(`不是 capture JSON（缺 schema）：${p}`);
  return j;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !opt(args, 'ref') || !opt(args, 'product')) {
    console.error('用法: node scripts/fidelity/compare.mjs --ref <ref.json> --product <product.json> --ver <版本> [--out-dir <dir>] [--grid 3] [--threshold 2]');
    process.exit(2);
  }
  const refPath = resolve(process.cwd(), opt(args, 'ref'));
  const prodPath = resolve(process.cwd(), opt(args, 'product'));
  const ver = String(opt(args, 'ver', 'dev')).replace(/[^0-9A-Za-z._-]/g, '_');
  const outDir = resolve(process.cwd(), opt(args, 'out-dir', join(tmpdir(), 'caiye-fidelity')));
  const grid = numOpt(args, 'grid', 3);
  const threshold = numOpt(args, 'threshold', DEFAULT_VISUAL_THRESHOLD);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `fidelity-${ver}.json`);

  const ref = loadCapture(refPath);
  const product = loadCapture(prodPath);
  const refPng = resolve(opt(args, 'ref-png', ref.screenshot || ''));
  const prodPng = resolve(opt(args, 'product-png', product.firstScreenPng || ''));
  if (!EXISTS(refPng) || !EXISTS(prodPng)) {
    console.error(`首屏 PNG 不存在：ref=${refPng} product=${prodPng}`);
    process.exit(1);
  }

  const vis = runImg(['compare', '--ref', refPng, '--cur', prodPng, '--grid', String(grid)]);
  const visual = vis.ok ? {
    status: 'measured', grid: vis.grid, mean: vis.mean, blocks: vis.blocks, worstBlock: vis.worstBlock,
    refSize: vis.refSize, curSize: vis.curSize, alignSize: vis.alignSize,
  } : { status: 'failed', error: vis.error || '图像对比失败' };

  const hasProdElements = Array.isArray(product.elements) && product.elements.length > 0;
  const hasRefElements = Array.isArray(ref.elements) && ref.elements.length > 0;
  const elem = (hasProdElements && hasRefElements)
    ? compareElements(ref.elements, product.elements)
    : null;

  const isAxure = product.kind === 'axure-render';
  const checks = [];
  if (visual.status === 'measured') {
    checks.push({
      id: isAxure ? 'm7bAxureFirstScreenMean' : 'm7aOfflineProxyFirstScreenMean',
      status: visual.mean <= threshold ? 'pass' : 'fail',
      value: visual.mean, unit: '%', threshold,
      note: isAxure ? '真实 Axure 渲染首屏均值差' : 'Pillow 离线代理预览首屏均值差（不是 Axure 渲染）',
    });
  } else {
    checks.push({ id: 'firstScreenMean', status: 'failed', error: visual.error });
  }
  if (elem) {
    checks.push({ id: 'textStyleEqualRate', status: (elem.textStyle.equalRate ?? 0) >= TEXT_STYLE_TARGET ? 'pass' : 'fail', value: elem.textStyle.equalRate, target: TEXT_STYLE_TARGET });
    checks.push({ id: 'geometryWithinToleranceRate', status: (elem.geometry.withinToleranceRate ?? 0) >= GEOMETRY_TARGET ? 'pass' : 'fail', value: elem.geometry.withinToleranceRate, target: GEOMETRY_TARGET });
  }

  const notRun = [];
  if (!isAxure) {
    notRun.push({ id: 'm7bAxureRender', reason: (product.axureRender && product.axureRender.reason) || '产物侧是 offline-proxy（Pillow 离线代理预览），没有真实 Axure 渲染数据；需 native-check --compile / exportPrototype 出官方 HTML 后用同一视口截图' });
  }
  if (!elem) {
    notRun.push({ id: 'textStyleEqualRate', reason: hasRefElements && !hasProdElements ? '产物侧没有 DOM 元素数据（offline-proxy 只有位图 PNG），文本属性等值率无法测量' : !hasRefElements ? '参考侧 capture 没有 elements（不是 capture-ref 产出的 JSON）' : '两侧都没有 elements' });
    notRun.push({ id: 'geometryWithinTolerance', reason: hasRefElements && !hasProdElements ? '产物侧没有 DOM 元素数据（offline-proxy 只有位图 PNG），几何误差无法测量' : '缺一侧的 elements' });
  }

  const anyFail = checks.some(c => c.status === 'fail' || c.status === 'failed');
  const hasNotRun = notRun.length > 0;
  const verdict = anyFail ? 'fail' : (hasNotRun ? 'partial' : 'pass');

  const report = {
    schema: 'caiye-fidelity-report/1',
    version: ver,
    generatedAt: new Date().toISOString(),
    fixture: product.fixture || ref.fixture || null,
    viewport: ref.viewport || product.viewport || null,
    thresholdPct: threshold,
    ref: { path: refPath, kind: ref.kind, screenshot: refPng, elementCount: ref.elementCount ?? (ref.elements || []).length },
    product: { path: prodPath, kind: product.kind, status: product.status, screenshot: prodPng, elementCount: product.elementCount ?? (product.elements || []).length, source: product.source || null },
    visual,
    textStyle: elem ? { status: elem.textStyle.status, comparedProperties: elem.textStyle.comparedProperties, equalProperties: elem.textStyle.equalProperties, equalRate: elem.textStyle.equalRate, matched: elem.matched, unmatchedRefCount: elem.unmatchedRefCount, unmatchedRefs: elem.unmatchedRefs } : { status: 'not-run' },
    geometry: elem ? elem.geometry : { status: 'not-run' },
    checks,
    notRun,
    verdict,
    verdictMeaning: verdict === 'pass' ? '所有已定义检查都 measured 且通过'
      : verdict === 'fail' ? '有 measured 的检查失败'
        : '只有部分指标可量；存在 not-run（未验证）项，不能当作整体保真通过',
  };
  writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({
    ok: verdict !== 'fail', verdict, report: outFile, fixture: report.fixture,
    visual: visual.status === 'measured' ? { mean: visual.mean, worstBlock: visual.worstBlock, grid: visual.grid } : { status: visual.status, error: visual.error },
    textStyle: report.textStyle.status, geometry: report.geometry.status,
    checks: checks.map(c => `${c.id}=${c.status}${c.value !== undefined ? '(' + c.value + ')' : ''}`),
    notRun: notRun.map(n => n.id),
  }, null, 2));
  process.exitCode = verdict === 'fail' ? 1 : 0;
}

const EXISTS = p => existsSync(p);

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

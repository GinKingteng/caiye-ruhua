// M7b：Axure 官方渲染（.rp → Axure 官方 HTML → Chrome 1280×900 首屏）与源页首屏的像素差异。
//
// 与 M7a（源页截图 vs 引擎 Pillow 离线代理 01-preview.png）分开记录：
//   M7a 只是代理值；M7b 才是「Axure 打开 .rp 后真实渲染」的判据。
//   not-run / failed 绝不算 pass；未带 --m7b 时 audit-metrics 不调用本模块，旧门禁行为不变。
//
// 口径（与 scripts/fidelity/img.py compare 同口径）：
//   · 源页：capture-ref.mjs 在 1280×900、dpr 1 下截首屏 ref.png（真实 Chrome）；
//   · 产物：axure-official-preview.mjs 用 Axure 官方程序集无头导出官方 HTML，
//     再用同一 Chrome（CDP）在 1280×900 下截「首屏页」的 -first.png；
//   · 差异：逐像素 RGB 通道均值差 /255×100%，3×3 分块，整体 = 9 块均值再平均；mean 越低越好。
//   · 「首屏页」= sitemap 根顺序的第一页。注意 axure-official-preview.mjs 的 listPages()
//     用 stack.pop() 遍历 rootNodes，report.pages 的顺序是反转的（首屏页在最后），
//     所以这里从 data/document.js 重新取 sitemap 顺序来匹配，而不是拿 pages[0]。
//
// 输出结构（单样本 m7b，挂在 results[i].m7b 上）：
//   completed: { status:'completed', mean, worstBlock, grid, thresholdPct, page, pageSelection,
//                pages[], source{ref, elementCount, viewport}, rpVersion, axureBuild, timings, elapsedMs }
//   not-run:   { status:'not-run', mean:null, worstBlock:null, reason, thresholdPct, timedOut? }
//   failed:    { status:'failed', mean:null, worstBlock:null, error{code,message}, stage, thresholdPct }
// 本模块只写 /tmp（mkdtemp 新目录：官方 HTML + 截图 + ref.json，留作证据，不自动清理）。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDir, runImg } from './lib.mjs';

export const M7B_DIR = dirname(fileURLToPath(import.meta.url));
export const M7B_VIEWPORT = { width: 1280, height: 900, dpr: 1 };
export const M7B_GRID = 3;
export const M7B_DEFAULT_THRESHOLD_PCT = 3;   // 首屏 3×3 均值差绝对阈值（%）——与 M7a 的 3% 初值同口径，实测值见报告
export const M7B_PREV_TOL_PCT = 0.5;          // 与上一份 baseline 比允许的退化（pp），写进 gates.mjs

/** 绝对阈值：默认 3%，可用环境变量 M7B_GATE_PCT 覆盖（正数才生效） */
export function m7bThresholdPct() {
  const n = Number(process.env.M7B_GATE_PCT);
  return Number.isFinite(n) && n > 0 ? n : M7B_DEFAULT_THRESHOLD_PCT;
}

/** sitemap.rootNodes（数组顺序）按深度优先前序取页面：返回 [{name,url}]，第一个即首屏页 */
export function sitemapPageOrder(rootNodes) {
  const out = [];
  const walk = (n) => {
    if (!n) return;
    if (n.pageName && /^[^/\\?#]+\.html$/i.test(n.url ?? '')) out.push({ name: n.pageName, url: n.url });
    for (const c of n.children || []) walk(c);
  };
  for (const r of rootNodes || []) walk(r);
  return out;
}

/**
 * 在官方 report.pages 里找首屏页（纯函数，便于 selftest）。
 * 优先按 sitemap 第一页的 url/name 匹配；匹配不到时回退 report.pages 的最后一项
 * （axure-official-preview.mjs 的 listPages 用 stack.pop，顺序反转）。返回 {page, basis}。
 */
export function pickFirstPage(pages, firstFromSitemap) {
  const arr = Array.isArray(pages) ? pages : [];
  if (!arr.length) return { page: null, basis: 'none' };
  if (firstFromSitemap) {
    const hit = (firstFromSitemap.url && arr.find(p => p.url === firstFromSitemap.url))
      || (firstFromSitemap.name && arr.find(p => p.name === firstFromSitemap.name));
    if (hit) return { page: hit, basis: 'sitemap-first' };
  }
  return { page: arr[arr.length - 1], basis: 'pages-last-fallback' };
}

/** 子进程环境：补随包 headless chrome（capture-ref 用 CHROME_BIN），其余继承 */
function childEnv() {
  const env = { ...process.env };
  const bundled = '/Applications/裁页入画.app/Contents/Resources/chrome/chrome-headless-shell-mac-arm64/chrome-headless-shell';
  if (!env.CHROME_BIN && existsSync(bundled)) env.CHROME_BIN = bundled;
  return env;
}

function runNodeScript(name, args, timeoutMs) {
  const r = spawnSync(process.execPath, [join(M7B_DIR, name), ...args], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: childEnv(),
  });
  return {
    status: r.status, signal: r.signal || null,
    timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'),
    error: r.error ? String(r.error.message || r.error) : '',
    stdout: r.stdout || '', stderr: r.stderr || '',
  };
}

function parseLastJson(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  const i = s.indexOf('{');
  if (i >= 0) { try { return JSON.parse(s.slice(i)); } catch {} }
  // 多段输出：从后往前找最后一个可解析的 JSON 对象（限 40 行）
  const lines = s.split('\n');
  for (let k = lines.length - 1; k >= Math.max(0, lines.length - 40); k--) {
    const t = lines.slice(k).join('\n').trim();
    if (!t.startsWith('{')) continue;
    try { return JSON.parse(t); } catch {}
  }
  return null;
}

/** 只描述本次运行的失败原因（不含本机路径以外的敏感信息；report.json 里 runtime 不落进 baseline） */
function errText(r) {
  const tail = (r.stderr || r.stdout || '').trim().slice(-400);
  return r.timedOut ? '子进程超时' : (r.error || tail || `exit ${r.status}`);
}

async function loadSitemapOrder(htmlDir) {
  try {
    const raw = readFileSync(join(htmlDir, 'data', 'document.js'), 'utf8');
    const mod = await import('../../vendor/zee-rp/scripts/official-interactions.mjs');
    const doc = mod.decodeAxureData(raw);
    const order = sitemapPageOrder(doc.sitemap?.rootNodes || []);
    return order;
  } catch { return null; }
}

/**
 * 测一个样本的 M7b。需要：
 *   rpPath    转换接口返回的 .rp（/api/import-html 的 rpPath）
 *   srcHtml   源页（import-*.html），由 audit 的 locateSourceHtml 找回
 *   workRoot  /tmp 下工作根（默认 tmpdir()/cyrh-m7b-audit）；每次在其下 mkdtemp 一个新目录
 * 失败/未满足条件时返回 status:'not-run'|'failed'，绝不返回 completed + 假数字。
 */
export async function measureM7b({ rpPath, srcHtml, workRoot, label }) {
  const t0 = Date.now();
  const thresholdPct = m7bThresholdPct();
  const base = {
    viewport: M7B_VIEWPORT, grid: M7B_GRID, thresholdPct,
    mean: null, worstBlock: null, pages: [], page: null, pageSelection: null,
  };
  const failed = (stage, code, message, extra = {}) => ({
    ...base, status: 'failed', stage, error: { code, message: String(message || '') }, elapsedMs: Date.now() - t0, ...extra,
  });

  if (!rpPath || !existsSync(rpPath)) {
    return failed('input', 'E_NO_RP', `转换响应没有可用的 .rp 路径：${rpPath || '（空）'}`);
  }
  const root = workRoot || join(tmpdir(), 'cyrh-m7b-audit');
  try { if (!existsSync(root)) mkdirSync(root, { recursive: true }); } catch {}
  let runDir;
  try { runDir = mkdtempSync(join(root, 'm7b-')); }
  catch (e) { return failed('workdir', 'E_WORKDIR', `建 M7b 工作目录失败：${e.message}`); }
  const previewOut = join(runDir, 'preview');

  // 1) .rp → Axure 官方 HTML → Chrome 首屏/整页截图（退出码 0/1/2 语义由 axure-official-preview 定义）
  const tPv = Date.now();
  const pv = runNodeScript('axure-official-preview.mjs', [
    '--rp', rpPath, '--out', previewOut,
    '--viewport', `${M7B_VIEWPORT.width}x${M7B_VIEWPORT.height}`, '--dpr', String(M7B_VIEWPORT.dpr),
  ], 300000);
  const pvMs = Date.now() - tPv;
  let report = null;
  try { report = JSON.parse(readFileSync(join(previewOut, 'report.json'), 'utf8')); } catch {}
  if (!report) report = parseLastJson(pv.stdout);

  if (pv.timedOut) return failed('preview', 'E_TIMEOUT', 'axure-official-preview 超时（300s）', { previewOut });
  if (report && report.status === 'not-run') {
    return {
      ...base, status: 'not-run', elapsedMs: Date.now() - t0, previewOut,
      reason: report.reason || 'axure-official-preview 返回 not-run（本机运行时/组件不满足）',
      missing: Array.isArray(report.requirements?.missing) ? report.requirements.missing : undefined,
    };
  }
  if (pv.status !== 0 || !report || report.status !== 'completed') {
    const e = report && report.error ? report.error : null;
    return failed(report && report.stage ? report.stage : 'preview', e && e.code || 'E_PREVIEW',
      e && e.message || `axure-official-preview 未完成（exit ${pv.status === null ? 'null' : pv.status}）：${errText(pv)}`, { previewOut });
  }
  if (!Array.isArray(report.pages) || !report.pages.length) {
    return failed('preview', 'E_NO_PAGES', 'axure-official-preview 报告 completed 但 pages 为空', { previewOut });
  }

  // 2) 选首屏页（sitemap 第一页；report.pages 顺序被 listPages 反转）
  const htmlDir = report.export && report.export.htmlDir ? report.export.htmlDir : join(previewOut, 'html');
  const sitemap = await loadSitemapOrder(htmlDir);
  const firstFromSitemap = sitemap && sitemap.length ? sitemap[0] : null;
  const picked = pickFirstPage(report.pages, firstFromSitemap);
  const page = picked.page;
  if (!page || !page.first || !page.first.path || !existsSync(page.first.path)) {
    return failed('preview', 'E_NO_FIRST', '官方渲染报告里没有首屏页的 first 截图', { previewOut });
  }

  // 3) 源页首屏截图 + 元素数据（与官方预览同视口 1280×900 dpr1）
  if (!srcHtml || !existsSync(srcHtml)) {
    return failed('source', 'E_NO_SOURCE', '找不到对应源页 import-*.html，M7b 无法对比', { previewOut });
  }
  const refOut = join(runDir, 'ref');
  ensureDir(refOut);
  const tRef = Date.now();
  const cr = runNodeScript('capture-ref.mjs', [
    '--html', srcHtml, '--out', refOut,
    '--width', String(M7B_VIEWPORT.width), '--height', String(M7B_VIEWPORT.height), '--dpr', String(M7B_VIEWPORT.dpr),
  ], 120000);
  const refMs = Date.now() - tRef;
  const refJsonPath = join(refOut, 'ref.json');
  const refPngPath = join(refOut, 'ref.png');
  if (cr.status !== 0 || !existsSync(refJsonPath) || !existsSync(refPngPath)) {
    return failed('source', cr.timedOut ? 'E_TIMEOUT' : 'E_REF', `capture-ref 失败：${errText(cr)}`, { previewOut, refOut });
  }
  let refMeta = null;
  try { refMeta = JSON.parse(readFileSync(refJsonPath, 'utf8')); } catch {}

  // 4) 首屏图对比（img.py compare：3×3 块 RGB 通道均值差，整体 = 块均值再平均）
  const vis = runImg(['compare', '--ref', refPngPath, '--cur', page.first.path, '--grid', String(M7B_GRID)]);
  if (!vis.ok || !Number.isFinite(Number(vis.mean))) {
    return failed('compare', 'E_COMPARE', `首屏图对比失败：${vis.error || '未知原因'}`, { previewOut, refOut });
  }

  const pages = report.pages.map(p => ({
    name: p.name, url: p.url,
    first: p.first ? { path: p.first.path, width: p.first.width, height: p.first.height } : null,
    full: p.full ? { width: p.full.width, height: p.full.height, segmented: !!p.full.segmented, pngs: p.full.pngs || [] } : null,
    isFirst: p === page || (p.url && p.url === page.url && p.name === page.name),
  }));

  return {
    ...base,
    status: 'completed',
    mean: Number(vis.mean),
    worstBlock: vis.worstBlock || null,
    page: page.name,
    pageSelection: picked.basis,
    sitemapFirst: firstFromSitemap,
    pages,
    source: {
      ref: refPngPath, json: refJsonPath,
      elementCount: refMeta && Number.isFinite(Number(refMeta.elementCount)) ? Number(refMeta.elementCount) : null,
      viewport: refMeta && refMeta.viewport ? refMeta.viewport : M7B_VIEWPORT,
      screenshotSize: refMeta && refMeta.screenshotSize ? refMeta.screenshotSize : null,
    },
    rpVersion: report.version ?? null,
    axureBuild: report.export && report.export.identity ? report.export.identity.build || null : null,
    timings: {
      previewMs: pvMs, captureRefMs: refMs,
      exportMs: report.export ? report.export.elapsedMs ?? null : null,
      shotsMs: report.shotsElapsedMs ?? null,
      elapsedMs: Date.now() - t0,
    },
    elapsedMs: Date.now() - t0,
    previewOut,
  };
}

/** 汇总（M7b 开启时写进 total 与顶层 m7b；只统计 completed 的 mean，不把 not-run 当 0） */
export function summarizeM7b(results) {
  const ok = (results || []).filter(r => r.ok);
  const withM7b = ok.filter(r => r.m7b);
  const completed = withM7b.filter(r => r.m7b.status === 'completed' && Number.isFinite(r.m7b.mean));
  const avgMean = completed.length
    ? +(completed.reduce((s, r) => s + r.m7b.mean, 0) / completed.length).toFixed(2) : null;
  return {
    total: ok.length,
    completed: completed.length,
    notRun: withM7b.filter(r => r.m7b.status === 'not-run').length,
    failed: withM7b.filter(r => r.m7b.status === 'failed').length,
    missing: ok.length - withM7b.length,
    avgMean,
    thresholdPct: m7bThresholdPct(),
    prevTolerancePp: M7B_PREV_TOL_PCT,
  };
}

/**
 * 硬门禁（--m7b 时始终执行，与 --prev 无关）：
 *   completed 且 mean ≤ thresholdPct → 通过；
 *   completed 且 mean > thresholdPct → FAIL；
 *   failed → FAIL；
 *   not-run / 缺失 m7b / completed 但 mean 缺失 → 未验证（不是 PASS，整体非通过）。
 * 返回 { ok, conclusion: 'PASS'|'FAIL'|'UNVERIFIED', ... }
 */
export function evaluateM7bGate(results, thresholdPct = m7bThresholdPct()) {
  const ok = (results || []).filter(r => r.ok);
  const samples = ok.map(r => {
    const m = r.m7b || null;
    const status = m ? m.status : 'missing';
    const mean = m && status === 'completed' && Number.isFinite(Number(m.mean)) ? Number(m.mean) : null;
    const over = mean === null ? null : mean > thresholdPct;
    const reason = !m ? '没有 m7b 记录（未测）'
      : status === 'not-run' ? (m.reason || 'not-run')
        : status === 'failed' ? (m.error && (m.error.code ? `${m.error.code}: ${m.error.message}` : m.error.message) || 'failed')
          : (mean === null ? 'completed 但 mean 缺失' : '');
    return {
      file: r.file, status, mean, thresholdPct, over, reason,
      page: m ? m.page || null : null,
    };
  });
  const over = samples.filter(s => s.over === true);
  const failed = samples.filter(s => s.status === 'failed');
  const notRun = samples.filter(s => s.status === 'not-run');
  const unknown = samples.filter(s => s.status === 'missing' || (s.status === 'completed' && s.mean === null));
  const conclusion = (over.length || failed.length) ? 'FAIL'
    : (notRun.length || unknown.length || samples.length === 0) ? 'UNVERIFIED' : 'PASS';
  return {
    generatedAt: new Date().toISOString(),
    metric: 'M7b Axure 官方渲染首屏视觉差异（.rp → Axure 官方 HTML → Chrome 1280×900 vs 源页首屏；3×3 块均值，mean %，越低越好）',
    thresholdPct,
    conclusion,
    ok: conclusion === 'PASS',
    total: samples.length,
    passedCount: samples.filter(s => s.status === 'completed' && s.over === false).length,
    failedCount: over.length + failed.length,
    unknownCount: notRun.length + unknown.length,
    samples,
    failed: [...over.map(s => s.file), ...failed.map(s => s.file)],
    unknown: [...notRun.map(s => s.file), ...unknown.map(s => s.file)],
  };
}

/** 一行摘要（audit 打印用） */
export function m7bGateDetail(gate) {
  if (gate.conclusion === 'PASS') return `全部 ${gate.total} 个样本 completed 且在 ${gate.thresholdPct}% 阈值内`;
  const parts = [];
  const over = gate.samples.filter(s => s.over === true);
  if (over.length) parts.push('超阈值：' + over.map(s => `${s.file} ${s.mean}%>${gate.thresholdPct}%`).join('、'));
  if (gate.failed.length) parts.push('失败：' + gate.failed.join('、'));
  const unk = [...new Set(gate.unknown)];
  if (unk.length) parts.push('未验证：' + unk.map(f => {
    const s = gate.samples.find(x => x.file === f);
    return `${f}（${s.status}${s.reason ? '：' + String(s.reason).slice(0, 120) : ''}）`;
  }).join('、'));
  return parts.join('；');
}

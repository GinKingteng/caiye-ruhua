#!/usr/bin/env node
/**
 * 度量门禁自检（scripts/fidelity/selftest.mjs）：全部真跑，不 mock。
 *
 *   (a) 同一 manifest 双跑两次，可比指标逐字段一致（剔除 stamp/耗时/产物目录/诊断明细等易变字段）；
 *   (b) 人为注入退化 → 构造小 JSON（纯函数）+ 单样本真实 audit CLI 两种路径都必须判定退化、exit 非 0；
 *   (c) 缺失指标（prev 缺字段 / 当前缺字段）→ 判定「未验证」、不得 pass（exit 非 0）；
 *   (b2) 样本集指纹不同 → 总量指标不可比（未验证，exit 非 0）。
 *
 * 用法：
 *   node scripts/fidelity/selftest.mjs [--out /tmp/caiye-selftest] [--skip-a] [--port <已有实例端口>]
 * 默认自起隔离实例（随机端口 + 临时 PROTO_DATA/PROTO_OUT/PROTO_API_TOKEN），不碰正式数据/7788/7799。
 * 输出：<out>/ 下的 selftest-report.json 与各次 audit 结果 JSON（都在 /tmp 或指定目录，不进 git）。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeGates } from './gates.mjs';
import { evaluateM7bGate, pickFirstPage, summarizeM7b } from './m7b.mjs';
import { evaluateCase, IX_CASES } from '../ix-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const AUDIT = path.join(ROOT, 'scripts', 'audit-metrics.mjs');

function parseCli(argv) {
  const o = { out: '/tmp/caiye-selftest', skipA: false, port: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') o.out = argv[++i] || o.out;
    else if (a === '--skip-a') o.skipA = true;
    else if (a === '--port') o.port = Number(argv[++i]) || 0;
  }
  return o;
}
const cli = parseCli(process.argv.slice(2));
fs.mkdirSync(cli.out, { recursive: true });

const checks = [];
function record(id, ok, detail) {
  checks.push({ id, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${id}：${detail}`);
}

// ── 隔离实例 ──
let PORT = cli.port;
let BASE = '';
let child = null;
let isoDir = null;
let childErr = '';
const serverEnv = { ...process.env };
async function boot() {
  if (PORT) { BASE = `http://127.0.0.1:${PORT}`; }
  else {
    await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { PORT = s.address().port; s.close(resolve); }); });
    isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-selftest-srv-'));
    const dataDir = path.join(isoDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const py = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
    const pySite = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
    const hasPy = fs.existsSync(py);
    if (hasPy) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ python: py }));
    child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: ROOT,
      env: {
        ...process.env, PORT: String(PORT), PROTO_DATA: dataDir, PROTO_OUT: path.join(isoDir, 'out'),
        PROTO_API_TOKEN: 'gate-tok', PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
        PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
        ...(hasPy ? { PYTHONPATH: [pySite, process.env.PYTHONPATH].filter(Boolean).join(':') } : {}),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', d => { childErr += d; });
  }
  BASE = `http://127.0.0.1:${PORT}`;
  Object.assign(serverEnv, process.env, { PORT: String(PORT) });
  let up = false;
  for (let i = 0; i < 160; i++) {
    try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) { up = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  if (!up) throw new Error(`隔离实例没有起来（端口 ${PORT}）：${childErr.trim().slice(-500)}`);
}

function cleanup() {
  try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch {}
  try { if (isoDir) fs.rmSync(isoDir, { recursive: true, force: true }); } catch {}
}

function runAudit(args, timeoutMs = 900000) {
  const r = spawnSync(process.execPath, [AUDIT, ...args], { env: { ...serverEnv, PORT: String(PORT) }, encoding: 'utf8', cwd: ROOT, timeout: timeoutMs });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** (a) 双跑稳定性：剔除易变/诊断字段后逐字段比较；返回差异列表 */
function stableDiff(A, B) {
  const diffs = [];
  const tA = { ...A.total }, tB = { ...B.total };
  delete tA.maxElapsedMs; delete tB.maxElapsedMs;
  for (const k of new Set([...Object.keys(tA), ...Object.keys(tB)])) {
    if (JSON.stringify(tA[k]) !== JSON.stringify(tB[k])) diffs.push(`total.${k}: ${JSON.stringify(tA[k])} vs ${JSON.stringify(tB[k])}`);
  }
  const stripRes = r => {
    const s = { ...r };
    // 易变字段：耗时、产物目录名、rp 字节（时间戳/目录相关）；诊断明细 imageBreakdown（双跑 colors 可能差几个，不参与门禁）
    for (const k of ['elapsedMs', 'wallMs', 'dir', 'rpBytes', 'imageBreakdown', 'visual']) delete s[k];
    return s;
  };
  const va = v => ({ mean: v?.mean, blocks: v?.blocks, blockOrder: v?.blockOrder, srcSize: v?.srcSize, previewSize: v?.previewSize, alignSize: v?.alignSize, sizeMismatch: v?.sizeMismatch });
  for (let i = 0; i < Math.max(A.results.length, B.results.length); i++) {
    const a = A.results[i], b = B.results[i];
    if (!a || !b) { diffs.push(`results[${i}] 缺失`); continue; }
    const sa = stripRes(a), sb = stripRes(b);
    for (const k of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
      if (JSON.stringify(sa[k]) !== JSON.stringify(sb[k])) diffs.push(`${a.file}.${k}: ${JSON.stringify(sa[k])} vs ${JSON.stringify(sb[k])}`);
    }
    if (JSON.stringify(va(a.visual)) !== JSON.stringify(va(b.visual))) diffs.push(`${a.file}.visual 指标不一致`);
  }
  return diffs;
}

// ── 纯函数构造小 JSON（不依赖实例）──
function pureJsonTests() {
  const manifestInfo = { rel: 'tests/baseline/manifest.json', schema: 'x', version: 1, fingerprint: 'a'.repeat(64), fixtures: [{ id: 'f1', file: 'f1.html', hasExpect: true }] };
  const mkResult = (visMean = 0.2) => ({ file: 'f1.html', ok: true, nativeRatio: 1.0, contentRasterRatio: 0.0, plateRasterRatio: 0.0, textCoverage: 1.0, multiPageRate: 1.0, textBasis: 'dom', visual: { mean: visMean } });
  const mkTotal = (over = {}) => ({ files: 1, failed: 0, avgNativeRatio: 1.0, avgContentRasterRatio: 0.0, avgPlateRasterRatio: 0.0, avgTextCoverage: 1.0, avgVisualDiff: 0.2, visualCount: 1, totalLinks: 0, totalPages: 1, maxElapsedMs: 1000, textBasis: 'dom', ...over });
  const mkPrev = (over = {}, res = mkResult(), fp = manifestInfo.fingerprint) => ({ path: '构造-prev.json', stamp: 't', total: mkTotal(over), results: [res], manifestFingerprint: fp, fileSet: ['f1.html'] });
  const out = [];

  // (b) 注入退化：上一份 avgVisualDiff=0.2，当前 0.9（+0.7 超出 0.5 容差）→ FAIL
  {
    const g = computeGates(manifestInfo, mkPrev(), [mkResult(0.9)], mkTotal({ avgVisualDiff: 0.9 }));
    const failRows = g.rows.filter(r => r.status === 'fail').map(r => r.metric);
    const ok = g.ok === false && g.conclusion === 'FAIL' && failRows.includes('avgVisualDiff');
    out.push({ id: '(b-json) 构造退化 JSON', ok, detail: `conclusion=${g.conclusion} ok=${g.ok} fail=${failRows.join(',') || '无'}` });
  }
  // (c1) 上一份缺 avgTextCoverage / textCoverage → 未验证，不得 pass
  {
    const prevRes = mkResult(); delete prevRes.textCoverage;
    const prevTotal = mkTotal(); delete prevTotal.avgTextCoverage;
    const prevMissing = { path: '构造-prev.json', stamp: 't', total: prevTotal, results: [prevRes], manifestFingerprint: manifestInfo.fingerprint, fileSet: ['f1.html'] };
    const g = computeGates(manifestInfo, prevMissing, [mkResult()], mkTotal());
    const row = g.rows.find(r => r.metric === 'avgTextCoverage');
    const srow = g.rows.find(r => r.level === 'sample' && r.metric === 'textCoverage');
    const ok = g.ok === false && g.conclusion === 'UNVERIFIED' && row.status === 'unverified' && srow.status === 'unverified';
    out.push({ id: '(c1-json) 上一份缺 textCoverage 指标', ok, detail: `avgTextCoverage=${row.status} sample.textCoverage=${srow.status} conclusion=${g.conclusion} ok=${g.ok}` });
  }
  // (c2) 当前缺 avgNativeRatio / nativeRatio → 未验证，不得 pass
  {
    const curRes = mkResult(); delete curRes.nativeRatio;
    const curTotal = mkTotal(); delete curTotal.avgNativeRatio;
    const g = computeGates(manifestInfo, mkPrev(), [curRes], curTotal);
    const row = g.rows.find(r => r.metric === 'avgNativeRatio');
    const srow = g.rows.find(r => r.level === 'sample' && r.metric === 'nativeRatio');
    const ok = g.ok === false && row.status === 'unverified' && srow.status === 'unverified';
    out.push({ id: '(c2-json) 当前缺 nativeRatio 指标', ok, detail: `avgNativeRatio=${row.status} sample.nativeRatio=${srow.status} conclusion=${g.conclusion} ok=${g.ok}` });
  }
  // (b2) 样本集指纹不同 → 不可比（未验证），不得 pass
  {
    const g = computeGates(manifestInfo, mkPrev({}, mkResult(), 'b'.repeat(64)), [mkResult()], mkTotal());
    const ok = g.ok === false && g.conclusion === 'UNVERIFIED' && g.comparability.ok === false && g.rows.every(r => r.status === 'unverified');
    out.push({ id: '(b2-json) 样本集指纹不同', ok, detail: `comparability.ok=${g.comparability.ok} conclusion=${g.conclusion} unverifiedRows=${g.rows.filter(r => r.status === 'unverified').length}/${g.rows.length}` });
  }
  return out;
}

// ── M7b（Axure 官方渲染）门禁纯函数构造（不依赖实例，不真跑 Axure）──
function m7bPureTests() {
  const out = [];
  const manifestInfo = { rel: 'tests/baseline/manifest.json', schema: 'x', version: 1, fingerprint: 'a'.repeat(64), fixtures: [{ id: 'f1', file: 'f1.html', hasExpect: true }] };
  const mkRes = (m7b) => ({ file: 'f1.html', ok: true, nativeRatio: 1.0, contentRasterRatio: 0, plateRasterRatio: 0, textCoverage: 1.0, multiPageRate: 1.0, textBasis: 'dom', visual: { mean: 0.2 }, ...(m7b !== undefined ? { m7b } : {}) });
  const mkTotal = (m = {}) => ({ files: 1, failed: 0, avgNativeRatio: 1.0, avgContentRasterRatio: 0, avgPlateRasterRatio: 0, avgTextCoverage: 1.0, avgVisualDiff: 0.2, visualCount: 1, totalLinks: 0, totalPages: 1, maxElapsedMs: 1000, textBasis: 'dom', ...m });
  const mkPrev = (res, total = {}) => ({ path: '构造-m7b-prev.json', stamp: 't', total: mkTotal(total), results: [res], manifestFingerprint: manifestInfo.fingerprint, fileSet: ['f1.html'] });
  const completed = (mean) => ({ status: 'completed', mean, worstBlock: { index: 2, row: 0, col: 2, mean: +(mean + 1).toFixed(2) }, pages: [] });
  const notRun = () => ({ status: 'not-run', mean: null, worstBlock: null, reason: '缺 Axure RP 9（构造）' });
  const failed = () => ({ status: 'failed', mean: null, worstBlock: null, error: { code: 'E_PREVIEW', message: '构造的官方导出失败' } });

  // (m7b-b1) 上一份 m7b.mean=4.0 → 当前 4.8（+0.8pp > 0.5pp 容差）→ FAIL，总量与逐样本两行都记退化
  {
    const g = computeGates(
      manifestInfo,
      mkPrev(mkRes(completed(4.0)), { avgM7bMean: 4.0, m7bCompleted: 1, m7bNotRun: 0, m7bFailed: 0 }),
      [mkRes(completed(4.8))],
      mkTotal({ avgM7bMean: 4.8, m7bCompleted: 1, m7bNotRun: 0, m7bFailed: 0 }),
    );
    const fails = g.rows.filter(r => r.status === 'fail').map(r => `${r.level}:${r.metric}`);
    const ok = g.ok === false && g.conclusion === 'FAIL'
      && fails.includes('total:avgM7bMean') && fails.includes('sample:m7b.mean');
    out.push({ id: '(m7b-b1) 构造 m7b.mean 变差 +0.8pp → --prev 判定 FAIL', ok, detail: `conclusion=${g.conclusion} ok=${g.ok} fail=${fails.join(',') || '无'}` });
  }
  // (m7b-b2) 当前 m7b not-run（mean=null）→ avgM7bMean / m7b.mean 卡在未验证，整体 UNVERIFIED 且非 pass
  {
    const g = computeGates(
      manifestInfo,
      mkPrev(mkRes(completed(4.0)), { avgM7bMean: 4.0, m7bCompleted: 1, m7bNotRun: 0, m7bFailed: 0 }),
      [mkRes(notRun())],
      mkTotal({ avgM7bMean: null, m7bCompleted: 0, m7bNotRun: 1, m7bFailed: 0 }),
    );
    const row = g.rows.find(r => r.metric === 'avgM7bMean');
    const srow = g.rows.find(r => r.level === 'sample' && r.metric === 'm7b.mean');
    const ok = g.ok === false && g.conclusion === 'UNVERIFIED' && row && row.status === 'unverified' && srow && srow.status === 'unverified';
    out.push({ id: '(m7b-b2) 当前 m7b not-run → 未验证且非 pass', ok, detail: `avgM7bMean=${row && row.status} sample.m7b.mean=${srow && srow.status} conclusion=${g.conclusion} ok=${g.ok}` });
  }
  // (m7b-b3) 上一份 m7b not-run（prev mean=null）→ 当前 completed 也判未验证（不能假装比上份好）
  {
    const g = computeGates(
      manifestInfo,
      mkPrev(mkRes(notRun()), { avgM7bMean: null, m7bCompleted: 0, m7bNotRun: 1, m7bFailed: 0 }),
      [mkRes(completed(4.3))],
      mkTotal({ avgM7bMean: 4.3, m7bCompleted: 1, m7bNotRun: 0, m7bFailed: 0 }),
    );
    const row = g.rows.find(r => r.metric === 'avgM7bMean');
    const srow = g.rows.find(r => r.level === 'sample' && r.metric === 'm7b.mean');
    const ok = g.ok === false && g.conclusion === 'UNVERIFIED' && row && row.status === 'unverified' && srow && srow.status === 'unverified';
    out.push({ id: '(m7b-b3) 上一份 m7b not-run → 未验证且非 pass', ok, detail: `avgM7bMean=${row && row.status} sample.m7b.mean=${srow && srow.status} conclusion=${g.conclusion} ok=${g.ok}` });
  }
  // (m7b-b4) 两侧都没有 m7b 记录 → 不产生任何 m7b 行，旧门禁（51 项）形状与结论不变
  {
    const res = mkRes(undefined);
    const g = computeGates(manifestInfo, mkPrev(res), [res], mkTotal());
    const m7bRows = g.rows.filter(r => r.metric === 'avgM7bMean' || r.metric === 'm7b.mean');
    const ok = m7bRows.length === 0 && g.conclusion === 'PASS' && g.ok === true;
    out.push({ id: '(m7b-b4) 两侧无 m7b → 不产生 m7b 行（旧门禁不变）', ok, detail: `m7bRows=${m7bRows.length} conclusion=${g.conclusion} rows=${g.rows.length}` });
  }
  // (m7b-gate) 硬门禁纯函数：阈值内 PASS；超阈值 FAIL；not-run 未验证；failed FAIL
  {
    const pass = evaluateM7bGate([{ file: 'a.html', ok: true, m7b: completed(2.5) }], 3);
    const over = evaluateM7bGate([{ file: 'a.html', ok: true, m7b: completed(3.2) }], 3);
    const nr = evaluateM7bGate([{ file: 'a.html', ok: true, m7b: notRun() }], 3);
    const fl = evaluateM7bGate([{ file: 'a.html', ok: true, m7b: failed() }], 3);
    const ok = pass.conclusion === 'PASS' && pass.ok === true
      && over.conclusion === 'FAIL' && over.ok === false
      && nr.conclusion === 'UNVERIFIED' && nr.ok === false
      && fl.conclusion === 'FAIL' && fl.ok === false;
    out.push({ id: '(m7b-gate) 官方渲染硬门禁：阈值内 PASS / 超阈 FAIL / not-run 未验证 / failed FAIL', ok, detail: `pass=${pass.conclusion} over=${over.conclusion} notRun=${nr.conclusion} failed=${fl.conclusion}` });
  }
  // (m7b-pick) 首屏页选择：report.pages 反转（首屏页在末尾）时按 sitemap 第一页 url 匹配；无 sitemap 时回退末尾
  {
    const pages = [{ name: '设置', url: '设置.html' }, { name: '概览', url: '概览.html' }];
    const p1 = pickFirstPage(pages, { name: '概览', url: '概览.html' });
    const p2 = pickFirstPage(pages, null);
    const ok = p1.page && p1.page.name === '概览' && p1.basis === 'sitemap-first'
      && p2.page && p2.page.name === '概览' && p2.basis === 'pages-last-fallback';
    out.push({ id: '(m7b-pick) report.pages 反转时首屏页选择正确', ok, detail: `sitemap-first=${p1.page && p1.page.name}(${p1.basis}) fallback=${p2.page && p2.page.name}(${p2.basis})` });
  }
  // (m7b-summary) 汇总：只按 completed 求均值，not-run/failed 不参与也不填 0
  {
    const s = summarizeM7b([
      { file: 'a.html', ok: true, m7b: completed(4.0) },
      { file: 'b.html', ok: true, m7b: notRun() },
      { file: 'c.html', ok: true, m7b: failed() },
    ]);
    const ok = s.total === 3 && s.completed === 1 && s.notRun === 1 && s.failed === 1 && s.avgMean === 4;
    out.push({ id: '(m7b-summary) 汇总只统计 completed 均值', ok, detail: `completed=${s.completed}/${s.total} notRun=${s.notRun} failed=${s.failed} avgMean=${s.avgMean}` });
  }
  return out;
}

// ── ix-gate 的纯函数可失败断言（构造 rp-read 结构，不依赖实例）──
function ixGatePureTests() {
  const out = [];
  const c = IX_CASES.find(x => x.file === 'spa-tabs.html');
  const linkWidget = name => ({
    name,
    interactions: [{ event: 'OnClick', cases: [{ actions: [{ type: 'link', human: `打开页面「${name}」（当前窗口）` }] }] }],
  });
  const goodRp = {
    sitemap: { pages: [{ name: '负荷配置' }, { name: '发电配置' }] },
    pages: [
      { name: '负荷配置', widgets: [linkWidget('负荷配置')], interactions: [] },
      { name: '发电配置', widgets: [linkWidget('发电配置')], interactions: [] },
    ],
    counts: { pages: 2, dynamicPanels: 0, panelStates: 0, interactions: 2, actions: 2, danglingRefs: 0 },
    problems: [], records: { unparseable: 0 },
  };
  const evGood = evaluateCase(c, goodRp, true, '');
  out.push({ id: '(ix-good) 构造合法 2 页 + 2 页面跳转 rp 结构', ok: evGood.ok === true, detail: `ok=${evGood.ok} failures=${evGood.failures.join('；') || '无'}` });

  const badRp = {
    sitemap: { pages: [{ name: '负荷配置' }] },
    pages: [{ name: '负荷配置', widgets: [{ name: '', interactions: [] }], interactions: [] }],
    counts: { pages: 1, dynamicPanels: 0, panelStates: 0, interactions: 0, actions: 0, danglingRefs: 3 },
    problems: [{ kind: 'dangling-ref', message: '构造的悬空引用' }], records: { unparseable: 0 },
  };
  const evBad = evaluateCase(c, badRp, true, '');
  out.push({
    id: '(ix-bad) 构造缺页/缺动作/悬空引用的 rp 结构 → 必须失败',
    ok: evBad.ok === false && evBad.failures.length >= 5,
    detail: `ok=${evBad.ok} failures(${evBad.failures.length})=${evBad.failures.slice(0, 5).join('；')}`,
  });
  return out;
}

async function main() {
  const report = { generatedAt: new Date().toISOString(), port: 0, checks: [], outputs: {} };
  try {
    await boot();
    report.port = PORT;
    console.log(`自检实例端口 ${PORT}；输出目录 ${cli.out}`);

    // ── 纯函数构造小 JSON（不依赖实例）──
    console.log('\n== (b)(c) 构造小 JSON 走门禁逻辑 ==');
    const pure = pureJsonTests();
    for (const p of pure) record(p.id, p.ok, p.detail);
    const ixPure = ixGatePureTests();
    for (const p of ixPure) record(p.id, p.ok, p.detail);
    const m7bPure = m7bPureTests();
    for (const p of m7bPure) record(p.id, p.ok, p.detail);

    // ── (a) 同一 manifest 双跑 ──
    const manifestArg = path.join('tests', 'baseline', 'manifest.json');
    const outA = path.join(cli.out, 'audit-runA.json');
    const outB = path.join(cli.out, 'audit-runB.json');
    if (!cli.skipA) {
      console.log('\n== (a) 同一 manifest 双跑（6 样本）==');
      const rA = runAudit(['--manifest', manifestArg, '--out', outA]);
      console.log('  runA exit=' + rA.status + ' | ' + rA.stdout.trim().split('\n').slice(-1)[0]);
      const rB = runAudit(['--manifest', manifestArg, '--out', outB]);
      console.log('  runB exit=' + rB.status + ' | ' + rB.stdout.trim().split('\n').slice(-1)[0]);
      report.outputs.runA = outA; report.outputs.runB = outB;
      if (rA.status !== 0 || rB.status !== 0) {
        record('(a) 双跑退出码', false, `runA=${rA.status} runB=${rB.status}；stderr: ${(rA.stderr + rB.stderr).trim().slice(-300)}`);
      } else {
        const A = JSON.parse(fs.readFileSync(outA, 'utf8'));
        const B = JSON.parse(fs.readFileSync(outB, 'utf8'));
        const diffs = stableDiff(A, B);
        record('(a) 同 manifest 双跑指标稳定', diffs.length === 0,
          diffs.length ? `差异 ${diffs.length} 处：${diffs.slice(0, 5).join('；')}` :
            `剔除 stamp/elapsedMs/wallMs/dir/rpBytes/imageBreakdown/visual 路径后，total 与 6 样本全部可比指标逐字段一致；runA avgNative=${A.total.avgNativeRatio} avgContentRaster=${A.total.avgContentRasterRatio} avgText=${A.total.avgTextCoverage} avgVisual=${A.total.avgVisualDiff}`);
        report.outputs.runA_total = A.total; report.outputs.runB_total = B.total;
      }
    } else {
      record('(a) 同 manifest 双跑指标稳定', true, 'SKIP（--skip-a，未验证双跑一致）');
    }

    // ── CLI 级：(b)(c) 用单样本 manifest + 构造 prev JSON 真跑 audit，看 exit code ──
    console.log('\n== CLI 级：(b)(c) 用单样本 manifest + 构造 prev JSON 真跑 audit ==');
    const singleManifest = {
      schema: 'caiye-baseline-manifest/1', version: 1,
      _note: 'selftest 临时单样本 manifest（不进仓库）',
      fixtures: [{ id: 'table-basic', file: 'table-basic.html', hasExpect: true, expectJson: 'table-basic.expect.json', category: 'table' }],
    };
    const singleManifestPath = path.join(cli.out, 'manifest-single.json');
    fs.writeFileSync(singleManifestPath, JSON.stringify(singleManifest, null, 2), 'utf8');
    const baseOut = path.join(cli.out, 'single-base.json');
    const rBase = runAudit(['--manifest', singleManifestPath, '--out', baseOut]);
    const base = fs.existsSync(baseOut) ? JSON.parse(fs.readFileSync(baseOut, 'utf8')) : null;
    record('(cli-base) 单样本 manifest audit', rBase.status === 0 && !!base && base.total.files === 1, `exit=${rBase.status} files=${base && base.total.files} visual=${base && base.total.avgVisualDiff}`);
    let prevDegradedPath = '', prevMissingPath = '';
    if (base) {
      // (b) 把上一份的 visual 改好 0.8%（= 当前相对它的退化 0.8pp > 0.5pp 容差）→ 必须 FAIL、exit 1
      const degraded = JSON.parse(JSON.stringify(base));
      degraded.stamp = 'selftest-prev-degraded';
      degraded.total.avgVisualDiff = +(degraded.total.avgVisualDiff - 0.8).toFixed(4);
      if (degraded.results[0] && degraded.results[0].visual) degraded.results[0].visual.mean = +(degraded.results[0].visual.mean - 0.8).toFixed(4);
      prevDegradedPath = path.join(cli.out, 'prev-degraded.json');
      fs.writeFileSync(prevDegradedPath, JSON.stringify(degraded, null, 2), 'utf8');
      const rDeg = runAudit(['--manifest', singleManifestPath, '--prev', prevDegradedPath, '--out', path.join(cli.out, 'cli-degraded.json')]);
      const degOut = fs.existsSync(path.join(cli.out, 'cli-degraded.json')) ? JSON.parse(fs.readFileSync(path.join(cli.out, 'cli-degraded.json'), 'utf8')) : null;
      const okDeg = rDeg.status === 1 && degOut && degOut.gates && degOut.gates.ok === false && degOut.gates.conclusion === 'FAIL';
      record('(b-cli) 注入退化（prev visual 改好 0.8pp）→ audit exit 1', okDeg,
        `exit=${rDeg.status} gates.conclusion=${degOut && degOut.gates && degOut.gates.conclusion} prev.avgVisualDiff=${degraded.total.avgVisualDiff} curr.avgVisualDiff=${base.total.avgVisualDiff} | ${rDeg.stdout.trim().split('\n').filter(l => l.includes('avgVisualDiff') || l.includes('门禁汇总')).slice(0, 2).join(' / ')}`);

      // (c) 上一份删掉 textCoverage 指标 → 未验证（不得 pass）、exit 1
      const missing = JSON.parse(JSON.stringify(base));
      missing.stamp = 'selftest-prev-missing';
      delete missing.total.avgTextCoverage;
      if (missing.results[0]) delete missing.results[0].textCoverage;
      prevMissingPath = path.join(cli.out, 'prev-missing.json');
      fs.writeFileSync(prevMissingPath, JSON.stringify(missing, null, 2), 'utf8');
      const rMiss = runAudit(['--manifest', singleManifestPath, '--prev', prevMissingPath, '--out', path.join(cli.out, 'cli-missing.json')]);
      const missOut = fs.existsSync(path.join(cli.out, 'cli-missing.json')) ? JSON.parse(fs.readFileSync(path.join(cli.out, 'cli-missing.json'), 'utf8')) : null;
      const missRow = missOut && missOut.gates ? missOut.gates.rows.find(x => x.metric === 'avgTextCoverage') : null;
      const okMiss = rMiss.status === 1 && missOut && missOut.gates && missOut.gates.ok === false && missOut.gates.conclusion === 'UNVERIFIED' && missRow && missRow.status === 'unverified';
      record('(c-cli) 上一份缺 textCoverage → 未验证、audit exit 1', okMiss,
        `exit=${rMiss.status} gates.conclusion=${missOut && missOut.gates && missOut.gates.conclusion} avgTextCoverage=${missRow && missRow.status} | ${rMiss.stdout.trim().split('\n').filter(l => l.includes('avgTextCoverage') || l.includes('门禁汇总')).slice(0, 2).join(' / ')}`);
    } else {
      record('(b-cli)(c-cli)', false, '单样本 base 都没有产出，跳过 CLI 级退化/缺失验证');
    }
    report.outputs.cli = { singleManifest: singleManifestPath, base: baseOut, prevDegraded: prevDegradedPath, prevMissing: prevMissingPath };
  } catch (e) {
    record('selftest 执行', false, String(e.stack || e.message || e));
  } finally {
    cleanup();
  }
  const failed = checks.filter(c => !c.ok);
  report.checks = checks;
  report.ok = failed.length === 0;
  fs.writeFileSync(path.join(cli.out, 'selftest-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n自检汇总：${checks.length - failed.length} pass / ${failed.length} fail → ${report.ok ? 'ALL PASS' : 'FAIL'}（${path.join(cli.out, 'selftest-report.json')}）`);
  process.exit(failed.length ? 1 : 0);
}

main();

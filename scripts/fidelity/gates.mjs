// 裁页入画的退化门禁逻辑（audit-metrics.mjs 与 scripts/fidelity/selftest.mjs 共用）。
// 独立成模块的原因：selftest 要用构造的小 JSON 直接验证「注入退化必失败 / 缺失指标不算 pass」。
import { readFileSync, existsSync } from 'node:fs';
import { basename, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';

// ───────────────────────────────────────────────────────────────
// 退化门禁表 GATES（--prev 时使用）
//   · dir：指标方向。'higher' = 越大越好（下降超过 tol 即退化）；
//          'lower' = 越小越好（上升超过 tol 即退化）。
//   · tol：允许的退化容差，按指标自身单位：ratio 用 0~1 的绝对值（0.005 = 0.5pp）；
//          percent 用百分数绝对值（0.5 = 0.5 个百分点）；count 用个数；ms 用毫秒。
//   · 这里只是「先立起来的保守容差」，不是纸面结论，也不等于质量目标：
//     每一项都需要用同集真实样本双跑（见 scripts/fidelity/selftest.mjs）的抖动数据校准；
//     calibrated:false 的项在正式启用前必须复核，必要时调宽/收紧。
//   · 指标缺失 / null / unknown / not-run 一律记「未验证（unverified）」，不算 PASS，整体也不得判通过。
//   · M7a 是 Chrome 源页 vs 引擎 Pillow 离线预览（01-preview.png）的差异，不是 Axure 渲染真值。
//   · M7b 是 Chrome 源页 vs Axure 官方 HTML 渲染（axure-official-preview.mjs 导出 + Chrome 1440×900 首屏）的差异，
//     才是真实渲染判据。带 m7b:true 的指标行只在「任一侧存在 m7b 记录」时出现：旧 baseline（无 m7b）继续走旧的 51 项门禁，
//     不被 M7b 拖成未验证；一旦任一侧带 m7b，缺测 / not-run / failed（mean=null）一律未验证，不算 pass。
// ───────────────────────────────────────────────────────────────
export const GATES = {
  version: 1,
  total: {
    failed: { dir: 'lower', tol: 0, unit: 'count', label: '转换失败数（M0）', calibrated: true },
    avgNativeRatio: { dir: 'higher', tol: 0.005, unit: 'ratio', label: 'M2 原生元件率均值（−0.5pp 容差）', calibrated: false },
    avgContentRasterRatio: { dir: 'lower', tol: 0.01, unit: 'ratio', label: 'M3 内容贴图面积占比均值（+1pp 容差）', calibrated: false },
    avgPlateRasterRatio: { dir: 'lower', tol: 0.01, unit: 'ratio', label: 'M3b 底板贴图面积占比均值（+1pp 容差）', calibrated: false },
    avgTextCoverage: { dir: 'higher', tol: 0.005, unit: 'ratio', label: 'M4 文字还原率均值（−0.5pp 容差）', calibrated: false },
    avgVisualDiff: { dir: 'lower', tol: 0.5, unit: 'percent', label: 'M7a 离线代理视觉差异均值（+0.5pp 容差）', calibrated: false, note: 'Pillow 代理预览，不是 Axure 渲染真值' },
    visualCount: { dir: 'higher', tol: 0, unit: 'count', label: '算出 M7a 的样本数（少 1 个即退化）', calibrated: true },
    avgM7bMean: { dir: 'lower', tol: 0.5, unit: 'percent', label: 'M7b Axure 官方渲染首屏视觉差异均值（+0.5pp 容差）', calibrated: false, m7b: true, note: 'Axure 官方 HTML → Chrome 1440×900 首屏 vs 源页首屏；与 M7a 是两把尺，不可混比' },
    totalLinks: { dir: 'higher', tol: 0, unit: 'count', label: 'M6 跳转/交互动作总数（不得减少）', calibrated: false },
    totalPages: { dir: 'higher', tol: 0, unit: 'count', label: '产物页数总数（M5，不得减少）', calibrated: true },
    maxElapsedMs: { dir: 'lower', tol: 15000, unit: 'ms', label: '最慢样本耗时（+15s 容差；负载抖动大，未校准）', calibrated: false },
    textBasis: { kind: 'basis', label: 'M4 口径（dom / static）' },
  },
  sample: {
    nativeRatio: { dir: 'higher', tol: 0.005, unit: 'ratio', label: 'M2 原生元件率（−0.5pp）', calibrated: false },
    contentRasterRatio: { dir: 'lower', tol: 0.01, unit: 'ratio', label: 'M3 内容贴图面积（+1pp）', calibrated: false },
    plateRasterRatio: { dir: 'lower', tol: 0.01, unit: 'ratio', label: 'M3b 底板贴图面积（+1pp）', calibrated: false },
    textCoverage: { dir: 'higher', tol: 0.005, unit: 'ratio', label: 'M4 文字还原率（−0.5pp）', calibrated: false },
    multiPageRate: { dir: 'higher', tol: 0, unit: 'ratio', label: 'M5 多页识别率（不得下降；要求有 expect.json）', applicable: f => f.hasExpect, notApplicable: 'manifest 标注无 expect.json，M5 不适用', calibrated: true },
    'visual.mean': { dir: 'lower', tol: 0.5, unit: 'percent', label: 'M7a 离线代理视觉差异（+0.5pp）', calibrated: false },
    'm7b.mean': { dir: 'lower', tol: 0.5, unit: 'percent', label: 'M7b Axure 官方渲染首屏视觉差异（+0.5pp）', calibrated: false, m7b: true },
  },
};

// ───────────────────────────────────────────────────────────────
// manifest / prev / 退化门禁（--manifest / --prev）
// ───────────────────────────────────────────────────────────────
/** 读 manifest：解析 fixtures（file 相对 tests/fixtures / path 相对仓库 / 绝对路径），核对 expect.json，算样本集指纹 */
export function loadManifest(absPath, root) {
  const m = JSON.parse(readFileSync(absPath, 'utf8'));
  if (!m || !Array.isArray(m.fixtures) || !m.fixtures.length) throw new Error(`manifest 没有 fixtures 数组：${absPath}`);
  const seen = new Set();
  const fixtures = m.fixtures.map((f, i) => {
    let p = null;
    if (f.path) p = resolve(root, f.path);
    else if (f.file) p = resolve(root, 'tests', 'fixtures', f.file);
    else if (f.id) p = resolve(root, 'tests', 'fixtures', f.id + '.html');
    if (!p) throw new Error(`manifest fixtures[${i}] 缺少 file/path/id`);
    if (!existsSync(p)) throw new Error(`manifest 样本不存在：${f.id || p} → ${p}`);
    const id = f.id || basename(p);
    if (seen.has(id)) throw new Error(`manifest id 重复：${id}`);
    seen.add(id);
    const sha256 = createHash('sha256').update(readFileSync(p)).digest('hex');
    const expectPath = p.replace(/\.html?$/i, '') + '.expect.json';
    const expectExists = existsSync(expectPath);
    const hasExpect = f.hasExpect !== undefined ? !!f.hasExpect : expectExists;
    if (f.hasExpect === true && !expectExists) throw new Error(`manifest 声明 ${id} 带 expect.json，但文件不存在：${expectPath}`);
    return {
      id, file: basename(p), abs: p, sha256,
      category: f.category || '',
      hasExpect,
      expectJson: f.expectJson || null,
      sizeMismatchHistory: !!f.sizeMismatchHistory,
      notes: f.notes || '',
    };
  });
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(fixtures.map(f => ({ id: f.id, file: f.file, sha256: f.sha256 }))))
    .digest('hex');
  return {
    schema: m.schema || '', version: m.version === undefined ? null : m.version,
    abs: absPath, rel: relative(root, absPath), fixtures, fingerprint,
  };
}

/** 读上一份 baseline（只读 total/results 与样本集证据） */
export function loadPrev(absPath) {
  const raw = JSON.parse(readFileSync(absPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || !raw.total || !Array.isArray(raw.results)) {
    throw new Error(`上一份 baseline 结构不对（需要 {stamp,total,warnings,results}）：${absPath}`);
  }
  return {
    path: absPath,
    stamp: raw.stamp || null,
    total: raw.total,
    results: raw.results,
    manifestFingerprint: raw.manifest && raw.manifest.fingerprint ? raw.manifest.fingerprint : null,
    fileSet: raw.results.map(r => r.file).sort(),
  };
}

export const numOrNull = x => {
  if (x === null || x === undefined || x === '') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};

/** 逐样本指标取值；缺失/unknown/not-run 一律返回 null（→ 未验证） */
function sampleValue(r, metric) {
  if (!r) return null;
  if (metric === 'visual.mean') return r.visual && Number.isFinite(r.visual.mean) ? r.visual.mean : null;
  if (metric === 'm7b.mean') {
    const m = r.m7b;
    return m && m.status === 'completed' && Number.isFinite(m.mean) ? m.mean : null;
  }
  if (metric === 'multiPageRate') return numOrNull(r.multiPageRate);
  return numOrNull(r[metric]);
}

function fmtMetricValue(v, unit) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (unit === 'ratio') return Number(v).toFixed(4);
  if (unit === 'percent') return Number(v).toFixed(2) + '%';
  if (unit === 'ms') return Math.round(Number(v)) + 'ms';
  return String(v);
}

const statusText = s => (s === 'pass' ? 'PASS' : s === 'fail' ? 'FAIL' : s === 'unverified' ? '未验证' : 'N/A');

/**
 * 单指标比较：给出方向（higher/lower）+ 容差，退化即 fail；
 * 缺失（任一侧为 null/undefined/NaN）一律 unverified，不得算 pass；
 * opts.applicable=false → na（manifest 明确声明不适用）；opts.blocked 非空 → unverified（样本集不可比/口径不一致）。
 */
export function compareMetric(level, sample, metric, spec, prevVal, currVal, opts = {}) {
  const row = {
    level, sample: sample || null, metric,
    label: spec.label || metric,
    dir: spec.dir || null,
    tol: spec.tol === undefined ? null : spec.tol,
    unit: spec.unit || '',
    prev: prevVal === undefined ? null : prevVal,
    curr: currVal === undefined ? null : currVal,
    delta: null, status: 'unverified', note: '',
  };
  if (opts.blocked) { row.note = opts.blocked; return row; }
  if (opts.applicable === false) { row.status = 'na'; row.note = opts.reason || '不适用'; return row; }
  if (spec.kind === 'basis') {
    const p = prevVal === null || prevVal === undefined ? null : String(prevVal);
    const c = currVal === null || currVal === undefined ? null : String(currVal);
    if (p === null && c === null) { row.note = 'prev 与当前都缺失 M4 口径标记（未验证）'; return row; }
    if (c === null) { row.note = `当前缺失 M4 口径标记（prev=${p}）→ 未验证`; return row; }
    if (p === null) { row.note = `上一份 baseline 没有 M4 口径标记（当前=${c}）→ 未验证`; return row; }
    if (p === c) { row.status = 'pass'; row.note = `口径一致（${c}）`; return row; }
    if (p === 'dom' && c === 'static') { row.status = 'fail'; row.note = 'M4 口径从 dom 降级为 static（数字不可比）'; return row; }
    row.status = 'pass'; row.note = `口径从 ${p} 变为 ${c}（改善）`; return row;
  }
  const pvRaw = spec.kind === 'bool' ? (prevVal === null || prevVal === undefined ? null : (prevVal ? 1 : 0)) : prevVal;
  const cvRaw = spec.kind === 'bool' ? (currVal === null || currVal === undefined ? null : (currVal ? 1 : 0)) : currVal;
  const pv = numOrNull(pvRaw), cv = numOrNull(cvRaw);
  if (pv === null && cv === null) { row.note = 'prev 与当前都缺失该指标（未验证，不算通过）'; return row; }
  if (cv === null) { row.note = `当前缺失该指标（prev=${fmtMetricValue(pv, spec.unit)}）→ 未验证，不算通过`; return row; }
  if (pv === null) { row.note = `上一份 baseline 没有该指标（当前=${fmtMetricValue(cv, spec.unit)}）→ 无法判断是否退化（未验证）`; return row; }
  const delta = cv - pv;
  row.delta = +delta.toFixed(6);
  const tol = Number(spec.tol) || 0;
  const worse = spec.dir === 'higher' ? (pv - cv) : (cv - pv);
  if (worse > tol + 1e-9) {
    row.status = 'fail';
    row.note = `${spec.dir === 'higher' ? '低于' : '高于'}上一份 ${fmtMetricValue(Math.abs(worse), spec.unit)}，超出容差 ${fmtMetricValue(tol, spec.unit)}`;
  } else {
    row.status = 'pass';
    row.note = spec.note || (spec.dir === 'higher' ? '未下降超出容差' : '未上升超出容差');
  }
  return row;
}

/** 对总量级 + 逐样本的每个可量化指标做退化判断（含样本集可比性检查） */
export function computeGates(manifestInfo, prev, results, total) {
  const curFiles = results.map(r => r.file).sort();
  const manifestFiles = manifestInfo.fixtures.map(f => f.file).sort();
  let comparability;
  if (prev.manifestFingerprint) {
    comparability = prev.manifestFingerprint === manifestInfo.fingerprint
      ? { ok: true, basis: 'manifest-fingerprint', detail: `样本集指纹一致（${manifestInfo.fingerprint.slice(0, 12)}…）` }
      : { ok: false, basis: 'manifest-fingerprint', detail: `样本集指纹不同（prev ${prev.manifestFingerprint.slice(0, 12)}… / 当前 ${manifestInfo.fingerprint.slice(0, 12)}…）→ 样本集或样本内容变了，不可直接比 delta` };
  } else {
    const same = curFiles.length === manifestFiles.length
      && curFiles.every((f, i) => f === manifestFiles[i])
      && prev.fileSet.length === manifestFiles.length
      && prev.fileSet.every((f, i) => f === manifestFiles[i]);
    comparability = same
      ? { ok: true, basis: 'legacy-file-set', detail: '上一份 baseline 没有 manifest 指纹；按样本文件名集合与数量一致判为同集（弱证据）' }
      : { ok: false, basis: 'legacy-file-set', detail: `上一份 baseline 没有 manifest 指纹，且样本集不一致（prev: ${prev.fileSet.join(',') || '空'} / 当前: ${manifestFiles.join(',')}）→ 不可比` };
  }

  const rows = [];
  const blockedAll = comparability.ok ? '' : `样本集不可比：${comparability.detail}`;
  // M7b 指标行只在任一侧存在 m7b 记录时启用：旧的 --manifest --prev（两侧都没有 m7b）行数与结论保持不变。
  const hasM7b = (arr) => (arr || []).some(r => r && r.m7b !== undefined);
  const m7bRelevant = hasM7b(results) || hasM7b(prev.results)
    || (total && Object.prototype.hasOwnProperty.call(total, 'avgM7bMean'))
    || (prev.total && Object.prototype.hasOwnProperty.call(prev.total, 'avgM7bMean'));
  // ── 总量级 ──
  for (const [metric, spec] of Object.entries(GATES.total)) {
    if (spec.m7b && !m7bRelevant) continue;
    let blocked = blockedAll;
    if (!blocked && metric === 'avgTextCoverage' && prev.total.textBasis !== total.textBasis) {
      blocked = `M4 口径不一致（prev=${prev.total.textBasis} / 当前=${total.textBasis}），数字不可比`;
    }
    rows.push(compareMetric('total', null, metric, spec, prev.total[metric], total[metric], { blocked }));
  }
  // ── 逐样本 ──
  for (const f of manifestInfo.fixtures) {
    const cur = results.find(r => r.file === f.file) || null;
    const pr = prev.results.find(r => r.file === f.file) || null;
    rows.push(compareMetric('sample', f.file, 'convertOk',
      { kind: 'bool', dir: 'higher', tol: 0, label: '转换成功（M0）' },
      pr ? !!pr.ok : null, cur ? !!cur.ok : null, { blocked: blockedAll }));
    for (const [metric, spec] of Object.entries(GATES.sample)) {
      if (spec.m7b && !m7bRelevant) continue;
      let blocked = blockedAll;
      const applicable = spec.applicable ? spec.applicable(f) : true;
      let reason = '';
      if (!applicable) reason = spec.notApplicable || '该样本不适用（manifest 标注）';
      if (!blocked && applicable && metric === 'textCoverage' && pr && cur && pr.textBasis !== cur.textBasis) {
        blocked = `M4 口径不一致（prev=${pr.textBasis} / 当前=${cur.textBasis}），数字不可比`;
      }
      rows.push(compareMetric('sample', f.file, metric, spec,
        pr ? sampleValue(pr, metric) : null, cur ? sampleValue(cur, metric) : null,
        { blocked, applicable, reason }));
    }
  }

  const summary = { pass: 0, fail: 0, unverified: 0, na: 0, total: rows.length };
  for (const r of rows) summary[r.status]++;
  const conclusion = summary.fail > 0 ? 'FAIL'
    : (summary.unverified > 0 || summary.pass === 0 ? 'UNVERIFIED' : 'PASS');
  return {
    version: GATES.version,
    generatedAt: new Date().toISOString(),
    prev: { path: prev.path, stamp: prev.stamp, files: prev.total.files ?? prev.results.length, manifestFingerprint: prev.manifestFingerprint },
    manifest: { path: manifestInfo.rel, schema: manifestInfo.schema, version: manifestInfo.version, fingerprint: manifestInfo.fingerprint, fixtureCount: manifestInfo.fixtures.length },
    comparability,
    ok: conclusion === 'PASS',
    conclusion,
    summary,
    rows,
  };
}

export function printGates(gates, verbose = false) {
  const mark = gates.conclusion === 'PASS' ? 'PASS' : gates.conclusion === 'FAIL' ? 'FAIL' : '未验证（不能算通过）';
  console.log('\n  ── 退化门禁（--prev）── ' + mark);
  console.log(`  上一份 baseline：${gates.prev.path}（stamp=${gates.prev.stamp || '?'}，样本数 ${gates.prev.files}，manifest 指纹 ${gates.prev.manifestFingerprint ? gates.prev.manifestFingerprint.slice(0, 12) + '…' : '无（旧 baseline）'}）`);
  console.log(`  当前样本集：${gates.manifest.path}（${gates.manifest.fixtureCount} 样本，指纹 ${gates.manifest.fingerprint.slice(0, 12)}…）`);
  console.log(`  样本集可比性：${gates.comparability.ok ? '可比' : '不可比'}（${gates.comparability.basis}：${gates.comparability.detail}）`);
  const line = (a, b, c, d, e, f, g) => '  ' + String(a).padEnd(30) + String(b).padEnd(13) + String(c).padEnd(13) + String(d).padEnd(12) + String(e).padEnd(11) + String(f).padEnd(8) + (g || '');
  console.log('\n  [总量指标]');
  console.log(line('指标', '上一份', '当前', '变化', '容差', '状态', '说明'));
  for (const r of gates.rows.filter(x => x.level === 'total')) {
    const delta = r.delta === null ? '—' : (r.delta > 0 ? '+' : '') + r.delta;
    console.log(line(r.metric, fmtMetricValue(r.prev, r.unit), fmtMetricValue(r.curr, r.unit), delta,
      r.tol === null ? '—' : String(r.tol), statusText(r.status), r.note || r.label || ''));
  }
  console.log('\n  [逐样本]（每样本一行汇总；非 PASS 明细默认列出，--verbose 列全部）');
  const samples = [...new Set(gates.rows.filter(x => x.level === 'sample').map(x => x.sample))];
  for (const s of samples) {
    const rows = gates.rows.filter(x => x.level === 'sample' && x.sample === s);
    const cnt = { pass: 0, fail: 0, unverified: 0, na: 0 };
    for (const r of rows) cnt[r.status]++;
    console.log(`  ${String(s).padEnd(24)} 项 ${String(rows.length).padStart(2)}  PASS ${cnt.pass}  FAIL ${cnt.fail}  未验证 ${cnt.unverified}  N/A ${cnt.na}`);
    const show = verbose ? rows : rows.filter(r => r.status === 'fail' || r.status === 'unverified');
    for (const r of show) {
      const delta = r.delta === null ? '—' : (r.delta > 0 ? '+' : '') + r.delta;
      console.log(line('    ' + r.metric, fmtMetricValue(r.prev, r.unit), fmtMetricValue(r.curr, r.unit), delta,
        r.tol === null ? '—' : String(r.tol), statusText(r.status), r.note || r.label || ''));
    }
  }
  const sm = gates.summary;
  console.log(`\n  门禁汇总：PASS ${sm.pass} / FAIL ${sm.fail} / 未验证 ${sm.unverified} / N/A ${sm.na} → 结论 ${gates.conclusion}`);
  if (!gates.ok) console.log('  ! 退化门禁未通过（FAIL 或 未验证 都不算通过）');
}

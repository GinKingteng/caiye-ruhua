/**
 * 裁页入画 · 原型体检 —— 重新导出（§3.4 / §7.7）
 *
 * 只读已有产物重渲染：不重跑规则、不重算统计、不调模型、不改 generatedAt。
 *   validateReexportInputs(dir, { mode, formats, specDoc }) —— 写前校验，缺项抛 E_MISSING_ARTIFACT（hint 固定）
 *   reexport(dir, { formats, model, checkup, opts }) → { files, failed, warnings, durationMs, formats, mode }
 *
 * 流程：
 *   1) 校验：报告 = checkup.json + rules-meta.json + assets/（有规范比对时 + spec-clauses.json + spec-compare.json）；
 *      规范文档 = design-tokens.json + design-spec.md + rules-meta.json + assets/（规范模式不要求 checkup.json）。
 *   2) 报告：buildReportModel(checkup, {assets, rulesMeta, specClauses, specCompare}) → HTML 永远重新生成，
 *      docx/pdf 按勾选；规范文档：buildSpecModel(tokens, md) → design-spec.html/.docx/.pdf（md 原样保留）。
 *   3) 原子写（.tmp-<hex> + rename），更新 checkup.json.options.exportFormats（并集）与 checkup.json.files。
 *   4) 返回 { files, failed, warnings, durationMs }；PDF 失败不抛：files.pdf=null + warnings 含 PDF_FAILED/NO_PRINT_BRIDGE。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../errors.mjs';
import { buildReportModel } from './model.mjs';
import { renderReportHtml } from './html.mjs';
import { buildDocx } from './docx.mjs';
import { exportFormats, writeFileAtomic } from './pdf.mjs';
import { existingArtifacts } from './migrate.mjs';
import { buildSpecModel, normalizeSpecModel } from '../tokens/build-spec.mjs';

export const REEXPORT_HINT = '缺少可重新导出所需产物，请重新检查';
export const ALL_EXPORT_FORMATS = Object.freeze(['html', 'docx', 'pdf']);

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
function readJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function missingError(missing) {
  const err = fail('E_MISSING_ARTIFACT', { missing });
  // 规格要求 hint 固定原文（errors.mjs 的 hint 文案与验收口径不同，这里按 §3.4 覆盖，不改错误码表）
  err.hint = REEXPORT_HINT;
  return err;
}

/** 归一 formats：只保留 html/docx/pdf；去重（保持顺序）；无效时默认三格式 */
export function normalizeFormats(formats) {
  if (!Array.isArray(formats)) return ['html', 'docx', 'pdf'];
  const out = [];
  for (const f of formats) {
    const s = String(f || '').toLowerCase();
    if (ALL_EXPORT_FORMATS.includes(s) && !out.includes(s)) out.push(s);
  }
  if (!out.length) return ['html', 'docx', 'pdf'];
  if (!out.includes('html')) out.unshift('html'); // HTML 固定生成
  return out;
}

/**
 * 重新导出入参校验（§3.4 表）。
 * @param {string} dir 报告目录
 * @param {{mode?: 'checkup'|'spec', formats?: string[], specDoc?: boolean}} opts
 * @returns {{ok:true, mode:string, required:string[], missing:[]}}
 * @throws {AppError} E_MISSING_ARTIFACT（detail.missing 列缺项，hint 固定 REEXPORT_HINT）
 */
export function validateReexportInputs(dir, opts = {}) {
  const baseDir = path.resolve(String(dir || ''));
  const mode = opts.mode === 'spec' ? 'spec' : 'checkup';
  const specDoc = opts.specDoc === true;
  const required = [];
  const add = name => { if (!required.includes(name)) required.push(name); };

  if (mode === 'spec') {
    add('design-tokens.json');
    add('design-spec.md');
    add('rules-meta.json');
  } else {
    add('checkup.json');
    add('rules-meta.json');
    // 有规范比对（checkup.json.specCompare 存在或 spec-clauses.json 存在）
    const cj = readJsonFile(path.join(baseDir, 'checkup.json'));
    const hasSpecCompare = !!(cj && cj.specCompare && typeof cj.specCompare === 'object');
    const hasSpecClauses = isFile(path.join(baseDir, 'spec-clauses.json'));
    if (hasSpecCompare || hasSpecClauses) {
      add('spec-clauses.json');
      add('spec-compare.json');
    }
    if (specDoc) {
      add('design-tokens.json');
      add('design-spec.md');
    }
  }

  const missing = [];
  for (const f of required) {
    if (!isFile(path.join(baseDir, f))) missing.push(f);
  }
  if (!isDir(path.join(baseDir, 'assets'))) missing.push('assets/');
  if (missing.length) throw missingError(missing);
  return { ok: true, mode, required, missing: [] };
}

/**
 * 重新导出（不抛业务错误：缺产物抛 E_MISSING_ARTIFACT；PDF 失败走 warnings）。
 * @param {string} dir 报告目录
 * @param {{formats?: string[], model?: object, checkup?: object, opts?: object}} args
 *   opts 可含：mode:'checkup'|'spec'、specDoc:boolean、chromePath、shellBridge、timeoutMs、assetsDir、
 *              updateHistory(fn)、onFiles(fn)、maxInline
 * @returns {Promise<{ok:boolean, files:object, failed:Array, warnings:Array, durationMs:number, formats:string[], mode:string}>}
 */
export async function reexport(dir, { formats, model = null, checkup = null, opts = {} } = {}) {
  const t0 = Date.now();
  const baseDir = path.resolve(String(dir || ''));
  const o = opts && typeof opts === 'object' ? opts : {};
  const assetsDir = o.assetsDir || path.join(baseDir, 'assets');

  // ---- 模式判定 ----
  let cj = checkup && typeof checkup === 'object' ? checkup : null;
  if (!cj) cj = readJsonFile(path.join(baseDir, 'checkup.json'));
  let mode = o.mode === 'checkup' || o.mode === 'spec' ? o.mode : null;
  if (!mode) {
    if (isFile(path.join(baseDir, 'checkup.json'))) mode = cj && cj.mode === 'spec' ? 'spec' : 'checkup';
    else mode = 'spec';
  }
  const specDoc = mode === 'spec' || o.specDoc === true;
  const fmt = normalizeFormats(formats);

  // ---- 写前校验（缺项抛 409 E_MISSING_ARTIFACT） ----
  validateReexportInputs(baseDir, { mode, formats: fmt, specDoc });

  const rulesMeta = readJsonFile(path.join(baseDir, 'rules-meta.json')) || {};
  const failed = [];
  const warnings = [];
  const files = { html: null, docx: null, pdf: null };

  // ---- 报告（checkup 模式，或报告产物存在且要求生成报告） ----
  const wantReport = mode === 'checkup';
  let reportModel = model;
  if (wantReport && !reportModel) {
    const specClausesRaw = readJsonFile(path.join(baseDir, 'spec-clauses.json'));
    const specCompareFile = readJsonFile(path.join(baseDir, 'spec-compare.json'));
    reportModel = buildReportModel(cj || {}, {
      assets: assetsDir,
      rulesMeta,
      specClauses: specClausesRaw ?? undefined,
      specCompare: specCompareFile ?? undefined,
      pages: Array.isArray(cj?.pages) ? cj.pages : undefined,
      // 报告里的 SP Token 表必须来自完整 design-tokens.json 产物；checkup.json 里的 designTokens 只是摘要
      designTokens: o.designTokens ?? readJsonFile(path.join(baseDir, 'design-tokens.json')) ?? undefined,
      designSpec: o.designSpec,
      maxInline: o.maxInline,
      generatedAt: o.generatedAt,
    });
  }

  if (wantReport && reportModel) {
    let html = null;
    try {
      html = renderReportHtml(reportModel, { kind: 'report' });
    } catch (e) {
      failed.push({ format: 'html', code: 'EXPORT_FAILED', detail: String(e?.message || e) });
    }
    let docxBuffer = null;
    if (fmt.includes('docx')) {
      try {
        docxBuffer = buildDocx(reportModel, { assetsDir });
      } catch (e) {
        failed.push({ format: 'docx', code: 'EXPORT_FAILED', detail: String(e?.message || e) });
      }
    }
    const r = await exportFormats(baseDir, {
      formats: fmt.filter(f => !(f === 'docx' && !docxBuffer) && !(f === 'html' && !html) && !(f === 'pdf' && !html)),
      model: reportModel,
      html,
      docxBuffer,
      opts: {
        ...o,
        assetsDir,
        names: { html: 'report.html', docx: 'report.docx', pdf: 'report.pdf' },
      },
    });
    if (r.files.html) files.html = 'report.html';
    if (r.files.docx) files.docx = 'report.docx';
    if (r.files.pdf) files.pdf = 'report.pdf';
    failed.push(...r.failed);
    warnings.push(...r.warnings);
  }

  // ---- 规范文档（spec 模式，或 checkup 模式且 specDoc） ----
  let specFiles = null;
  if (specDoc) {
    const tokens = readJsonFile(path.join(baseDir, 'design-tokens.json'));
    let md = '';
    try { md = fs.readFileSync(path.join(baseDir, 'design-spec.md'), 'utf8'); } catch { md = ''; }
    let specModel = null;
    try {
      specModel = normalizeSpecModel(buildSpecModel(tokens || {}, md, { checkup: cj || {}, toolName: o.toolName, toolVersion: o.toolVersion }));
    } catch (e) {
      failed.push({ format: 'spec-html', code: 'EXPORT_FAILED', detail: String(e?.message || e) });
    }
    if (specModel) {
      let specHtml = null;
      try {
        specHtml = renderReportHtml(specModel, { kind: 'spec' });
      } catch (e) {
        failed.push({ format: 'spec-html', code: 'EXPORT_FAILED', detail: String(e?.message || e) });
      }
      let specDocx = null;
      if (fmt.includes('docx')) {
        try {
          specDocx = buildDocx(specModel, { assetsDir });
        } catch (e) {
          failed.push({ format: 'spec-docx', code: 'EXPORT_FAILED', detail: String(e?.message || e) });
        }
      }
      const r = await exportFormats(baseDir, {
        formats: fmt.filter(f => !(f === 'docx' && !specDocx) && !(f === 'html' && !specHtml) && !(f === 'pdf' && !specHtml)),
        model: specModel,
        html: specHtml,
        docxBuffer: specDocx,
        opts: {
          ...o,
          assetsDir,
          names: { html: 'design-spec.html', docx: 'design-spec.docx', pdf: 'design-spec.pdf' },
        },
      });
      specFiles = { html: r.files.html || null, docx: r.files.docx || null, pdf: r.files.pdf || null };
      failed.push(...r.failed);
      warnings.push(...r.warnings);
      // md 原样保留（母版不重写）；若缺失由校验拦截
      if (mode === 'spec') {
        // 规范模式（无报告）时把规格文件映射到 files.html/docx/pdf
        files.html = specFiles.html;
        files.docx = specFiles.docx;
        files.pdf = specFiles.pdf;
      } else {
        files.specHtml = specFiles.html;
        files.specDocx = specFiles.docx;
        files.specPdf = specFiles.pdf;
      }
    }
  }

  // ---- 更新 checkup.json（options.exportFormats 并集 + files 清单）；不改 stats/issues/specCompare/generatedAt ----
  const cjPath = path.join(baseDir, 'checkup.json');
  if (isFile(cjPath)) {
    try {
      const latest = readJsonFile(cjPath) || cj;
      if (latest && typeof latest === 'object') {
        const produced = [];
        if (files.html) produced.push('html');
        if (files.docx) produced.push('docx');
        if (files.pdf) produced.push('pdf');
        if (specFiles) {
          if (specFiles.html) produced.push('specHtml');
          if (specFiles.docx) produced.push('specDocx');
          if (specFiles.pdf) produced.push('specPdf');
        }
        const prevOpts = latest.options && typeof latest.options === 'object' ? latest.options : {};
        const prevFmt = Array.isArray(prevOpts.exportFormats) ? prevOpts.exportFormats.slice() : [];
        for (const f of fmt) if (!prevFmt.includes(f)) prevFmt.push(f);
        latest.options = { ...prevOpts, exportFormats: prevFmt };
        const prevFiles = Array.isArray(latest.files) ? latest.files.slice() : [];
        const present = existingArtifacts(baseDir);
        // 以实际存在的产物清单为准（保留已有顺序）
        const nextFiles = [...new Set([...present, ...prevFiles.filter(f => present.includes(f))])];
        for (const f of present) if (!nextFiles.includes(f)) nextFiles.push(f);
        latest.files = nextFiles;
        writeFileAtomic(cjPath, Buffer.from(JSON.stringify(latest, null, 2), 'utf8'));
      }
    } catch { /* 更新登记失败不影响导出结果 */ }
  }

  const out = {
    ok: failed.length === 0,
    files,
    failed,
    warnings,
    durationMs: Date.now() - t0,
    formats: fmt,
    mode,
    generatedAt: cj?.generatedAt || null,
  };
  try {
    if (typeof o.onFiles === 'function') o.onFiles(out);
    if (typeof o.updateHistory === 'function') o.updateHistory({ files: out.files, formats: fmt, mode, durationMs: out.durationMs });
  } catch { /* 回调失败不影响导出 */ }
  return out;
}

export default { reexport, validateReexportInputs, normalizeFormats, REEXPORT_HINT };

// 原型体检流水线与输入检查；HTTP 边界在 http.mjs。
import { mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { spawn } from 'node:child_process';
import {
  runCheckup, validateInput, parseRpToIr, parseHtmlToIr, irSummary, assertIr,
  RULES_META, RULES_VERSION, REPORT_SCHEMA,
} from './index.mjs';
import { fail, isAppError } from './errors.mjs';
import { parseSpec, formatOf } from './spec/read.mjs';
import { compareSpec } from './spec/compare.mjs';
import { parseClauses } from './spec/clauses.mjs';
import { runSpecParseAi } from './ai/spec-parse.mjs';
import { runSemanticCheck } from './ai/semantic.mjs';
import { renderIrPages } from './input/render.mjs';
import { cropIssueImage, issueAssetRel } from './report/crop.mjs';
import { resolvePython, resolvePythonEnv } from './python.mjs';
import { extractDesignTokens } from './tokens/extract.mjs';
import { buildDesignSpec, serializeSpecMarkdown } from './tokens/build-spec.mjs';
import { reexport } from './report/export.mjs';
import {
  safeDirName, writeJsonAtomic, upsertCheckupHistory, updateCheckupHistory,
  loadCheckupHistory, checkupRoot, resolveJobDir,
} from './history.mjs';

function stamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function cleanTitle(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  const arr = Array.from(s);
  if (arr.length > 20) s = arr.slice(0, 20).join('').trim();
  return s || '体检';
}

function makeJobDir(ctx, title) {
  const root = checkupRoot(ctx);
  mkdirSync(root, { recursive: true });
  const base = `${cleanTitle(title)}-${stamp()}`;
  for (let i = 1; i < 100; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    const safe = safeDirName(name);
    if (!safe) continue;
    const dir = join(root, safe);
    if (existsSync(dir)) continue;
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, 'assets', 'pages'), { recursive: true });
    mkdirSync(join(dir, 'assets', 'issues'), { recursive: true });
    return { dir, dirName: safe };
  }
  throw fail('E_INTERNAL', { message: '无法创建体检目录' });
}

function runProcess(cmd, args, { env, timeoutMs = 60000, cwd } = {}) {
  return new Promise(resolve => {
    let out = '', err = '', done = false;
    let p;
    try { p = spawn(cmd, args, { cwd, env: { ...env, PYTHONIOENCODING: 'utf-8' }, windowsHide: true }); }
    catch (e) { return resolve({ code: -1, out: '', err: String(e && e.message || e) }); }
    const timer = setTimeout(() => { if (done) return; done = true; try { p.kill('SIGKILL'); } catch {} resolve({ code: -1, out, err: err + '\n超时' }); }, timeoutMs);
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('error', e => { if (done) return; done = true; clearTimeout(timer); resolve({ code: -1, out, err: err + String(e.message || e) }); });
    p.on('close', code => { if (done) return; done = true; clearTimeout(timer); resolve({ code, out, err }); });
  });
}

function specRunOpts(ctx, cfg) {
  let python = 'python3';
  try { python = ctx.effectivePython ? ctx.effectivePython(cfg) : ((cfg && cfg.python) || 'python3'); } catch {}
  let env = { ...process.env };
  try {
    const e = ctx.pythonEnv ? ctx.pythonEnv(cfg) : null;
    if (e && typeof e === 'object') env = { ...env, ...e };
  } catch {}
  return {
    python,
    env,
    timeoutMs: 60 * 1000,
    runCommand: async (py, args, opts = {}) => {
      const r = await runProcess(py, args, { env: opts.env || env, timeoutMs: opts.timeoutMs || 60000, cwd: ctx.rootDir || ctx.HERE || process.cwd() });
      if (r.code !== 0) {
        const e = new Error(r.err || ('python exited ' + r.code));
        e.stdout = r.out; e.stderr = r.err; e.code = r.code;
        throw e;
      }
      return { stdout: r.out, stderr: r.err, code: 0 };
    },
  };
}

export async function inspectPrototype(ctx, cfg, upload, { mode = 'standard' } = {}) {
  let buf;
  try { buf = readFileSync(upload.path); } catch { throw fail('E_BAD_RP', { message: '原型文件读取失败' }); }
  const v = validateInput({ fileName: upload.fileName, fileSize: buf.length, buffer: buf });
  const sourceHash = upload.sha256 || v.sourceHash || '';
  let ir;
  if (v.kind === 'rp') {
    ir = await parseRpToIr(upload.path, { name: upload.fileName, sourceHash, timeoutMs: 120000 });
  } else {
    ir = await parseHtmlToIr(upload.path, { name: upload.fileName, sourceHash });
  }
  assertIr(ir);
  const summary = irSummary(ir);
  const parseWarnings = (ir.parseReport && ir.parseReport.warnings) || [];
  const limits = (ir.parseReport && ir.parseReport.limits) || [];
  const axureVersion = (ir.project && (ir.project.axureVersion || ir.project.version)) || (ir.source && ir.source.axureVersion) || null;
  let willSkipRules = [];
  try {
    const r = await runCheckup(ir, { options: { mode, ai: { semantic: false } } });
    willSkipRules = (r.unexecutedRules || []).map(x => (typeof x === 'string' ? { ruleId: x, reason: 'not_applicable' } : x)).filter(Boolean);
  } catch {}
  return {
    kind: v.kind, fileName: upload.fileName, sourceHash, size: buf.length,
    ir, irSummary: summary, parseWarnings, limits, axureVersion,
    widgetCount: summary.widgetCount || 0, willSkipRules,
  };
}

export async function inspectSpec(ctx, cfg, upload) {
  const ext = String(upload.ext || '').toLowerCase() || ((/\.([A-Za-z0-9]+)$/.exec(String(upload.fileName || '')) || [])[1] ? '.' + /\.([A-Za-z0-9]+)$/.exec(String(upload.fileName || ''))[1].toLowerCase() : '');
  const irSpec = ['.html', '.htm', '.rp', '.zip'].includes(ext);
  if (irSpec) {
    let ir;
    if (ext === '.rp') ir = await parseRpToIr(upload.path, { name: upload.fileName, sourceHash: upload.sha256, timeoutMs: 120000 });
    else ir = await parseHtmlToIr(upload.path, { name: upload.fileName, sourceHash: upload.sha256 });
    assertIr(ir);
    const tokens = extractDesignTokens(ir, { generatedAt: new Date().toISOString() });
    let text = '';
    try { text = buildDesignSpec({}, tokens, {}).md || ''; } catch {}
    if (!text) text = JSON.stringify(tokens, null, 2);
    const parsed = parseClauses(text, { format: 'md', limits: [] });
    const clauses = parsed.clauses || [];
    const byCategory = {};
    let quantifiable = 0, manual = 0;
    for (const c of clauses) {
      byCategory[c.category] = (byCategory[c.category] || 0) + 1;
      if (c.quantifiable) quantifiable += 1;
      if (c.decision === 'manual') manual += 1;
    }
    return {
      format: ext.slice(1), text, pages: [], clauses,
      counts: { total: clauses.length, quantifiable, manual, byCategory },
      limits: parsed.limits || [], fileName: upload.fileName, tokens,
    };
  }
  const fmt = formatOf(upload.fileName);
  if (!fmt) throw fail('E_BAD_TYPE', { message: '规范文件类型不支持（支持 .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json）' });
  const sp = await parseSpec(upload.path, { ...specRunOpts(ctx, cfg), ext: fmt });
  return {
    format: sp.format, text: sp.text, pages: sp.pages || [],
    clauses: sp.clauses || [], counts: sp.counts || { total: 0, quantifiable: 0, manual: 0, byCategory: {} },
    limits: sp.limits || [], fileName: upload.fileName,
  };
}

export async function rulesSummary() {
  return {
    rulesVersion: RULES_VERSION,
    rules: RULES_META.map(r => ({ id: r.id, name: r.name, category: r.category, severity: r.severity, description: r.description || '', exemptions: r.exemptions || [] })),
  };
}

export function ensureJobSlot() { return true; }

function buildAsk(ctx, cfg) {
  if (typeof ctx.askModelJson !== 'function') return null;
  return async (cfgArg, promptPath, userText, opts = {}) => {
    const c = cfgArg || cfg;
    return ctx.askModelJson(c, promptPath, userText, { ...opts, jobId: opts.jobId });
  };
}

function normalizeExportResult(r) {
  const files = {};
  if (r && r.files) {
    for (const k of ['html', 'docx', 'pdf', 'specHtml', 'specDocx', 'specPdf']) {
      if (r.files[k]) files[k] = r.files[k];
    }
  }
  return { files, failed: (r && r.failed) || [], warnings: (r && r.warnings) || [], durationMs: (r && r.durationMs) || 0 };
}

function aiTaskStatus(r, okValue) {
  if (!r) return 'disabled';
  if (r.aiStatus) return r.aiStatus;
  return r.aiStatus === okValue ? okValue : 'disabled';
}

async function cropIssueEvidence(ir, issues, outputDir, ctx, cfg) {
  const pages = new Map((ir.pages || []).map(p => [p.id, p]));
  const python = resolvePython(ctx, cfg);
  const env = resolvePythonEnv(ctx, cfg);
  let cropped = 0;
  for (const issue of issues || []) {
    const page = pages.get(issue.pageId);
    const shot = page && page.evidence && page.evidence.screenshot;
    if (!page || !shot || !issue.bbox) continue;
    if (!issue.evidence || issue.evidence.crop) continue;
    const rel = issueAssetRel(issue.id);
    const outPath = join(outputDir, rel);
    const r = await cropIssueImage({
      pageImagePath: join(outputDir, shot), outPath, bbox: issue.bbox,
      scale: Number(page.evidence.scale) || 1, pad: 4, maxWidth: 800, quality: 80,
      imgW: Number(page.evidence.imageW) || undefined, imgH: Number(page.evidence.imageH) || undefined,
      python, env, timeoutMs: 20000,
    });
    if (r && r.ok) {
      issue.evidence = { ...(issue.evidence || {}), screenshot: shot, crop: rel, cropSize: { w: r.width || 0, h: r.height || 0 } };
      cropped++;
    } else {
      issue.evidence = { ...(issue.evidence || {}), screenshot: shot, crop: null, evidenceMissing: 'render-failed' };
    }
  }
  return cropped;
}

export async function runCheckupJob(ctx, job, { hasModel, exportJob, log = () => {} } = {}) {
  const started = Date.now();
  const cfg = typeof ctx.cfg === 'function' ? ctx.cfg() : ctx.cfg;
  const isCanceled = () => !!job.canceled;
  const checkCancel = () => { if (isCanceled()) { const e = new Error('已取消'); e.code = 'E_CANCELED'; e.canceled = true; throw e; } };
  const tmpDir = job.tmpDir;
  let resultDir = null;
  const setStage = (key, detail = '') => {
    job.stageKey = key;
    const stages = job.stages || [];
    const idx = stages.findIndex(s => s.key === key);
    if (idx >= 0) {
      job.step = idx + 1;
      stages.forEach((s, i) => {
        const st = i < idx ? 'done' : i === idx ? 'current' : 'pending';
        s.status = st;
      });
      job.stageStatus = stages.map(s => s.status);
      job.label = stages[idx].label;
      job.detailLabel = stages[idx].label;
    }
    if (detail) job.detail = String(detail).slice(0, 80);
  };
  const markDone = (key) => {
    const stages = job.stages || [];
    const idx = stages.findIndex(s => s.key === key);
    if (idx >= 0) {
      stages[idx].status = 'done';
      if (Array.isArray(job.stageStatus)) job.stageStatus[idx] = 'done';
    }
  };
  const updProgress = () => { job.elapsed = Date.now() - started; job.duration = job.elapsed; job.elapsedMs = job.elapsed; };
  const toolVersion = () => (typeof ctx.appVersion === 'function' ? ctx.appVersion() : (ctx.appVersion || '')) || '';

  try {
    const mode = job.options.mode === 'spec' ? 'spec' : 'checkup';
    const proto = job.workInput;
    const specIn = job.workSpec;
    let resultDirInfo = null;
    let checkup;
    let files = {};
    let designSpec = null;

    if (mode === 'spec') {
      // ---- 规范模式：从上传的规范文档提炼设计规范 ----
      setStage('read', '读取规范文件');
      const sp = await inspectSpec(ctx, cfg, proto);
      checkCancel();
      setStage('parse', '解析规范');
      let clauses = sp.clauses;
      let specParseStatus = 'rule';
      let specParseMeta = null;
      if (job.options.ai.specEnhance && hasModel()) {
        try {
          const r = await runSpecParseAi({ text: sp.text, clauses, ask: buildAsk(ctx, cfg), cfg, jobId: job.id, isCanceled, options: { ...job.options.ai } });
          if (r && Array.isArray(r.clauses) && r.clauses.length) clauses = r.clauses;
          specParseStatus = r?.aiStatus || 'rule';
          specParseMeta = r?.aiMeta || null;
        } catch (e) {
          if (e && (e.code === 'E_CANCELED' || e.canceled)) throw e;
          specParseStatus = 'rule';
          specParseMeta = { reason: String(e && e.message || e).slice(0, 200) };
        }
      }
      checkCancel();
      setStage('tokens', '统计设计 Token');
      let tokens;
      try { tokens = sp.tokens || extractDesignTokens({ pages: [] }, { generatedAt: new Date().toISOString() }); }
      catch { tokens = { schema: 'caiye/design-tokens/1', generatedAt: new Date().toISOString(), confidence: {}, manualReview: [] }; }
      checkCancel();
      setStage('draft', '生成规范文档');
      const made = makeJobDir(ctx, job.options.title || proto.fileName || '设计规范');
      resultDirInfo = made; resultDir = made.dir;
      job.resultDir = resultDir; job.dirName = made.dirName;
      const pseudoCheckup = {
        schema: REPORT_SCHEMA,
        meta: { mode: 'spec' },
        tool: { name: '裁页入画', version: toolVersion(), rulesVersion: RULES_VERSION },
        input: { kind: 'spec', fileName: proto.fileName, sha256: proto.sha256 || '' },
        options: { ai: { ...job.options.ai }, exportFormats: job.options.exports || ['html'] },
        aiStatus: { semantic: 'disabled', specParse: specParseStatus === 'ai' ? 'ai' : 'rule', specDraft: 'template' },
        aiMeta: { specParse: specParseMeta, specDraft: null, semantic: null },
        generatedAt: new Date().toISOString(),
      };
      let md = '';
      let ds;
      try {
        ds = buildDesignSpec(pseudoCheckup, tokens, { toolName: '裁页入画', toolVersion: toolVersion() });
        md = ds.md || '';
      } catch { md = sp.text || ''; ds = null; }
      // 规范原文作为附录保留
      const specAppendix = `\n\n---\n\n## 规范原文\n\n${String(sp.text || '').slice(0, 20000)}\n`;
      md = (md + specAppendix).trim();
      designSpec = { html: ds ? ds.html : '', md, model: ds ? ds.model : null, tokens };
      writeJsonAtomic(join(resultDir, 'design-tokens.json'), tokens);
      writeJsonAtomic(join(resultDir, 'spec-clauses.json'), {
        schema: 'caiye/checkup-spec-clauses/1', sourceFile: proto.fileName, format: sp.format,
        counts: { total: clauses.length, quantifiable: clauses.filter(c => c.quantifiable).length, manual: clauses.filter(c => c.decision === 'manual').length, byCategory: sp.counts?.byCategory || {} },
        limits: sp.limits || [], clauses,
      });
      writeJsonAtomic(join(resultDir, 'rules-meta.json'), (await runCheckup({ pages: [] }, { options: { mode } })).rulesMeta);
      writeFileSync(join(resultDir, 'design-spec.md'), md, 'utf8');
      if (designSpec.html) writeFileSync(join(resultDir, 'design-spec.html'), designSpec.html, 'utf8');
      const exp = await reexport(resultDir, {
        formats: job.options.exports || ['html'],
        checkup: null,
        opts: { mode: 'spec', specDoc: true, assetsDir: join(resultDir, 'assets'), toolName: '裁页入画', toolVersion: toolVersion() },
      });
      files = normalizeExportResult(exp).files;
      checkup = {
        ...pseudoCheckup, stats: { total: 0, bySeverity: { high: 0, medium: 0, low: 0 }, byCategory: {}, auto: 0, llm: 0, manual: 0 },
        issues: [], specCompare: null, unexecutedRules: [],
        spec: { format: sp.format, clauses, counts: { total: clauses.length } },
        designTokens: { schema: tokens.schema, generatedAt: tokens.generatedAt, confidence: tokens.confidence || {}, draftMethod: 'template' },
        designSpec: { generatedAt: new Date().toISOString(), draftMethod: 'template' },
      };
      writeJsonAtomic(join(resultDir, 'checkup.json'), checkup);
      markDone('report');
      updProgress();
      const histItem = {
        id: job.id, mode: 'spec', title: cleanTitle(job.options.title || proto.fileName || '设计规范'), fileName: proto.fileName, inputKind: 'spec',
        dirName: made.dirName, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), generatedAt: checkup.generatedAt,
        stats: { total: 0, high: 0, medium: 0, low: 0, manual: 0 }, openHigh: 0,
        aiStatus: checkup.aiStatus, specCompare: false, files, warnings: exp.warnings || [], failed: exp.failed || [], durationMs: Date.now() - started,
      };
      upsertCheckupHistory(ctx, histItem);
      job.status = 'done'; job.done = true; job.running = false; updProgress();
      return job;
    }

    // ---- 体检模式 ----
    setStage('parse', '读取原型与规范');
    const ins = await inspectPrototype(ctx, cfg, proto, { mode: job.options.mode });
    checkCancel();
    const ir = ins.ir;
    const irSum = ins.irSummary;

    let specData = null;
    let specParseAi = null;
    if (specIn) {
      const sp = await inspectSpec(ctx, cfg, specIn);
      let clauses = sp.clauses;
      let specParseStatus = 'rule';
      if (job.options.ai.specEnhance && hasModel()) {
        try {
          const r = await runSpecParseAi({ text: sp.text, clauses, ask: buildAsk(ctx, cfg), cfg, jobId: job.id, isCanceled, options: { ...job.options.ai } });
          if (r && Array.isArray(r.clauses) && r.clauses.length) clauses = r.clauses;
          specParseStatus = r?.aiStatus || 'rule';
          specParseAi = { aiStatus: specParseStatus, aiMeta: r?.aiMeta || null, reason: r?.reason || null };
        } catch (e) {
          if (e && (e.code === 'E_CANCELED' || e.canceled)) throw e;
          specParseStatus = 'rule';
          specParseAi = { aiStatus: 'rule', aiMeta: null, reason: String(e && e.message || e).slice(0, 200) };
        }
      }
      specData = { ...sp, clauses };
      specData.counts = {
        total: clauses.length,
        quantifiable: clauses.filter(c => c.quantifiable).length,
        manual: clauses.filter(c => c.decision === 'manual').length,
        byCategory: specData.counts.byCategory || {},
      };
      checkCancel();
    }
    markDone('parse');

    setStage('rules', '运行 34 条规则');
    let cmp = null;
    if (specData) cmp = compareSpec(ir, { clauses: specData.clauses });
    checkCancel();
    markDone('rules');

    setStage('ai', 'AI 检查与规范比对');
    let aiFindings = [];
    let aiStatus = { semantic: 'disabled', specParse: specData ? (specParseAi && specParseAi.aiStatus === 'ai' ? 'ai' : 'rule') : 'disabled', specDraft: 'template' };
    let aiMeta = { semantic: null, specParse: specParseAi ? specParseAi.aiMeta : null, specDraft: null };
    if (job.options.ai.semantic && hasModel() && (ir.pages || []).length) {
      try {
        const r = await runSemanticCheck({ ir, ask: buildAsk(ctx, cfg), cfg, jobId: job.id, isCanceled, options: { ...job.options.ai } });
        aiFindings = (r && r.findings) || [];
        aiStatus.semantic = (r && r.aiStatus) === 'executed' ? 'executed' : ((r && r.aiStatus) === 'failed' ? 'failed' : 'disabled');
        aiMeta.semantic = r?.aiMeta || null;
      } catch (e) {
        if (e && (e.code === 'E_CANCELED' || e.canceled)) throw e;
        aiStatus.semantic = 'failed';
        aiMeta.semantic = { reason: String(e && e.message || e).slice(0, 200) };
      }
    }
    checkCancel();
    const result = await runCheckup(ir, { options: { ...job.options }, specCompare: cmp, aiFindings });
    const issues = result.issues || [];
    const stats = result.stats || { total: issues.length, bySeverity: { high: 0, medium: 0, low: 0 }, byCategory: {}, auto: 0, llm: 0, manual: 0 };
    markDone('ai');
    checkCancel();

    setStage('visual', '截图与提取设计令牌');
    const titleBase = job.options.title || proto.fileName || basename(tmpDir || '体检');
    const made = makeJobDir(ctx, titleBase);
    resultDirInfo = made; resultDir = made.dir;
    job.resultDir = resultDir; job.dirName = made.dirName;
    let renderWarnings = [];
    try {
      const rr = await renderIrPages(ir, {
        sourcePath: proto.path, kind: ins.kind,
        renderDir: join(tmpDir, 'render'), outputDir: resultDir,
        log, isCanceled: checkCancel,
      });
      renderWarnings = (rr && rr.warnings) || [];
      for (const w of renderWarnings) {
        ins.parseWarnings.push(w);
        if (ir.parseReport && Array.isArray(ir.parseReport.warnings)) ir.parseReport.warnings.push(w);
      }
      checkCancel();
    } catch (e) {
      if (e && (e.code === 'E_CANCELED' || e.canceled)) throw e;
      log('render failed', e && e.message);
    }
    let tokens = null;
    try {
      tokens = extractDesignTokens(ir, { generatedAt: new Date().toISOString() });
      checkCancel();
      const ds = buildDesignSpec(
        { tool: { name: '裁页入画', version: toolVersion() }, input: { fileName: proto.fileName, sha256: ins.sourceHash, kind: ins.kind }, options: { ai: job.options.ai }, pages: ir.pages || [] },
        tokens, { toolName: '裁页入画', toolVersion: toolVersion() }
      );
      designSpec = { html: ds.html, md: ds.md, model: ds.model, tokens };
    } catch (e) {
      if (e && (e.code === 'E_CANCELED' || e.canceled)) throw e;
      log('design spec failed', e && e.message);
    }
    markDone('visual');
    checkCancel();

    // 证据裁剪：整页图只截一次，问题证据从整页图按 bbox 裁剪
    try { await cropIssueEvidence(ir, issues, resultDir, ctx, cfg); } catch (e) { log('crop failed', e && e.message); }
    setStage('report', '生成报告');
    updProgress();

    if (specData) {
      writeJsonAtomic(join(resultDir, 'spec-clauses.json'), {
        schema: 'caiye/checkup-spec-clauses/1', sourceFile: specData.fileName || specIn.fileName, format: specData.format,
        counts: specData.counts, limits: specData.limits || [], clauses: specData.clauses,
      });
    }
    if (cmp) writeJsonAtomic(join(resultDir, 'spec-compare.json'), cmp);
    writeJsonAtomic(join(resultDir, 'rules-meta.json'), result.rulesMeta);
    if (tokens) writeJsonAtomic(join(resultDir, 'design-tokens.json'), tokens);
    if (designSpec) {
      writeFileSync(join(resultDir, 'design-spec.md'), designSpec.md, 'utf8');
      if (designSpec.html) writeFileSync(join(resultDir, 'design-spec.html'), designSpec.html, 'utf8');
    }

    const unexecuted = (result.unexecutedRules || []).map(x => (typeof x === 'string' ? { ruleId: x, reason: '' } : x));
    checkup = {
      schema: REPORT_SCHEMA,
      meta: { mode: 'checkup' },
      tool: { name: '裁页入画', version: toolVersion(), rulesVersion: result.rulesVersion || RULES_VERSION },
      input: { kind: ins.kind === 'rp' ? 'rp' : (ins.kind === 'html-zip' ? 'html-zip' : 'html-single'), fileName: proto.fileName, sha256: ins.sourceHash, size: ins.size || proto.size },
      irSummary: { pageCount: irSum.pageCount, widgetCount: irSum.widgetCount, parseWarnings: ins.parseWarnings, limits: ins.limits },
      warnings: [...(ins.parseWarnings || []), ...renderWarnings],
      options: { ai: { ...job.options.ai }, specCompare: !!cmp, exportFormats: job.options.exports || ['html'] },
      aiStatus, aiMeta, unexecutedRules: unexecuted, stats, issues,
      specCompare: cmp || null,
      designTokens: tokens ? { generatedAt: tokens.generatedAt, schema: tokens.schema, confidence: tokens.confidence, draftMethod: tokens.generation && tokens.generation.draftMethod } : null,
      designSpec: designSpec ? { generatedAt: new Date().toISOString(), draftMethod: 'template' } : null,
      pages: (ir.pages || []).map(p => ({ id: p.id, name: p.name, width: p.width, height: p.height })),
      generatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(join(resultDir, 'checkup.json'), checkup);
    checkCancel();

    let exp = { files: {}, failed: [], warnings: [] };
    try {
      exp = await reexport(resultDir, {
        formats: job.options.exports || ['html'],
        checkup,
        opts: {
          mode: 'checkup',
          specDoc: !!designSpec,
          toolName: '裁页入画',
          toolVersion: checkup.tool.version,
          assetsDir: join(resultDir, 'assets'),
        },
      });
    } catch (e) {
      if (e && (e.code === 'E_CANCELED' || e.canceled)) throw e;
      log('reexport error', e && e.message);
      exp = { files: {}, failed: [{ format: 'export', code: 'EXPORT_FAILED', detail: String(e && e.message || e) }], warnings: [] };
    }
    files = normalizeExportResult(exp).files;
    job.exportResult = normalizeExportResult(exp);
    markDone('report');
    checkCancel();

    const highOpen = issues.filter(i => i.severity === 'high' && i.status === 'open').length;
    const histItem = {
      id: job.id, mode: 'checkup', title: (job.options.title || proto.fileName || cleanTitle(titleBase)), fileName: proto.fileName, inputKind: ins.kind,
      dirName: made.dirName, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      generatedAt: checkup.generatedAt, stats: { total: issues.length, high: stats.bySeverity?.high || 0, medium: stats.bySeverity?.medium || 0, low: stats.bySeverity?.low || 0, manual: stats.manual || 0 },
      openHigh: highOpen, aiStatus, specCompare: !!cmp, files, warnings: exp.warnings || [],
      failed: exp.failed || [], durationMs: Date.now() - started,
    };
    upsertCheckupHistory(ctx, histItem);

    job.status = 'done'; job.done = true; job.running = false;
    updProgress();
  } catch (e) {
    const canceled = (e && (e.canceled || e.code === 'E_CANCELED'));
    if (canceled) {
      job.canceled = true; job.status = 'canceled'; job.done = true; job.running = false;
      if (resultDir) { try { rmSync(resultDir, { recursive: true, force: true }); } catch {} }
      job.resultDir = null;
    } else {
      job.status = 'failed'; job.done = true; job.running = false;
      job.error = String(e && e.message || e).slice(0, 500);
      job.errorCode = (isAppError(e) && e.code) || (e && e.code) || 'E_INTERNAL';
      if (resultDir) { try { rmSync(resultDir, { recursive: true, force: true }); } catch {} }
      job.resultDir = null;
    }
    updProgress();
  } finally {
    try { if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    try { if (job.workInput && job.workInput.dir) rmSync(job.workInput.dir, { recursive: true, force: true }); } catch {}
    try { if (job.workSpec && job.workSpec.dir) rmSync(job.workSpec.dir, { recursive: true, force: true }); } catch {}
    job.running = false;
    updProgress();
  }
  return job;
}

export async function reexportJob(ctx, cfg, job, opts = {}) {
  const { id, item, formats } = opts || {};
  let dir = null;
  let mode = opts.mode || null;
  if (job && job.resultDir) dir = job.resultDir;
  else if (item) dir = resolveJobDir(ctx, item.id)?.dir || null;
  else if (id) {
    const r = resolveJobDir(ctx, id);
    if (r) { dir = r.dir; item = r.item; }
  }
  if (!dir || !existsSync(dir)) throw fail('E_NOT_FOUND');
  if (!mode) {
    const j = JOBS_getResult(ctx, id || (job && job.id) || (item && item.id));
    const ck = readCheckup(dir);
    mode = ck?.meta?.mode || ((item && item.mode === 'spec') ? 'spec' : (ck && ck.input && ck.input.kind === 'spec' ? 'spec' : 'checkup'));
  }
  const fmt = Array.isArray(formats) && formats.length ? formats : ['html', 'docx', 'pdf'];
  const r = await reexport(dir, {
    formats: fmt,
    checkup: null,
    opts: { mode, specDoc: mode === 'spec' || opts.specDoc === true, toolName: '裁页入画' },
  });
  const out = normalizeExportResult(r);
  try {
    const iid = id || (item && item.id) || (job && job.id);
    if (iid) updateCheckupHistory(ctx, iid, {
      files: { ...((item && item.files) || {}), ...out.files },
      warnings: out.warnings, failed: out.failed, updatedAt: new Date().toISOString(),
    });
  } catch {}
  return out;
}

function JOBS_getResult(ctx, id) { return null; }
function readCheckup(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'checkup.json'), 'utf8')); } catch { return null; }
}

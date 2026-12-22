// 原型体检 HTTP 路由：只负责 HTTP 边界、校验与调度；检查逻辑在 run-job.mjs / 子模块。
import { existsSync, statSync, readFileSync, renameSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fail, errorBody, httpFor, isAppError } from './errors.mjs';
import { handleUpload, getUpload, consumeUpload, cleanupUploads, uploadRoot, UPLOADS } from './uploads.mjs';
import {
  ARTIFACT_SET, safeChild, safeAssetPath, listArtifactFiles, contentTypeFor, fileExists,
} from './artifacts.mjs';
import {
  checkupRoot, loadCheckupHistory, queryCheckupHistory, deleteCheckupHistory, updateCheckupHistory,
  resolveJobDir, removeJobDir, writeJsonAtomic,
} from './history.mjs';
import {
  inspectPrototype, inspectSpec, runCheckupJob, reexportJob, ensureJobSlot,
} from './run-job.mjs';
import { parseSpec } from './spec/read.mjs';
import { readFile } from 'node:fs/promises';

const JOB_ID_RE = /^chk_[0-9a-f]{8,32}$/;
const ALLOWED_MODES = new Set(['quick', 'standard', 'deep']);
const ALLOWED_FORMATS = new Set(['html', 'docx', 'pdf']);
const ALLOWED_STATUS = new Set(['open', 'confirmed', 'false-positive', 'ignored']);

function nowMs() { return Date.now(); }

export function mountCheckup(ctx) {
  const JOBS = ctx.JOBS;
  const log = (...a) => { try { ctx.log && ctx.log('[checkup]', ...a); } catch {} };

  function hasModel() {
    const cfg = ctx.cfg instanceof Function ? ctx.cfg() : ctx.cfg;
    const active = ctx.activeModel ? ctx.activeModel(cfg) : null;
    if (active) return !!((active.apiBase || active.base) && (active.apiKey || active.key) && active.model);
    if (Array.isArray(cfg && cfg.models)) {
      const m = cfg.models.find(x => x.id === cfg.activeModelId) || cfg.models[0];
      if (m && (m.apiBase || m.base) && (m.apiKey || m.key) && m.model) return true;
    }
    return !!(cfg && cfg.apiBase && cfg.apiKey && cfg.model);
  }

  function hasActiveJob() {
    for (const [id, j] of JOBS) {
      if (j && j.kind === 'checkup' && (j.running || j.status === 'running')) return true;
    }
    return false;
  }

  async function sendJson(res, status, obj) { ctx.send(res, status, obj); }
  function getCfg() { return typeof ctx.cfg === 'function' ? ctx.cfg() : ctx.cfg; }
  function histItem(id) { return loadCheckupHistory(ctx).items.find(x => x.id === id) || null; }
  function dirFor(id) {
    const j = JOBS.get(id);
    if (j && j.resultDir) return j.resultDir;
    const r = resolveJobDir(ctx, id);
    return r ? r.dir : null;
  }

  async function readJsonBody(req, res) {
    try {
      const raw = await ctx.readBody(req);
      if (raw === null || raw === undefined) return {};
      let obj;
      if (Buffer.isBuffer(raw) || typeof raw === 'string') {
        if (!raw.length) return {};
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
        obj = JSON.parse(text);
      } else {
        obj = raw;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not object');
      return obj;
    } catch (e) {
      sendJson(res, 400, errorBody('E_BAD_NAME', { message: '请求体不是合法 JSON' }));
      return null;
    }
  }

  function jobFromDB(id) {
    return (ctx.jobs && typeof ctx.jobs.get === 'function') ? ctx.jobs.get(id) : JOBS.get(id);
  }

  function parseResultView(checkup, extra = {}) {
    const view = {
      checkup, issues: checkup.issues || [], stats: checkup.stats || {},
      groups: checkup.groups || [], specCompare: checkup.specCompare || null,
      designTokens: checkup.designTokens || null,
      unexecutedRules: checkup.unexecutedRules || [],
      aiStatus: checkup.aiStatus || null, aiMeta: checkup.aiMeta || null,
      parseWarnings: (checkup.irSummary && checkup.irSummary.parseWarnings) || [],
      files: extra.files || [],
    };
    return view;
  }

  function fileList(dir) {
    const out = [];
    for (const name of ARTIFACT_SET) {
      try {
        const st = statSync(join(dir, name));
        if (st.isFile()) out.push({ name, size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch {}
    }
    try {
      const assetsDir = join(dir, 'assets');
      if (existsSync(assetsDir)) out.push({ name: 'assets/', dir: true });
    } catch {}
    return out;
  }

  async function handle(req, res, { pathname, url }) {
    const method = req.method || 'GET';
    try {
      // ---- upload ----
      if (pathname === '/api/checkup/upload' && method === 'POST') {
        await handleUpload(ctx, req, res, url);
        return true;
      }

      // ---- rules ----
      if (pathname === '/api/checkup/rules' && method === 'GET') {
        const { rulesSummary } = await import('./run-job.mjs');
        sendJson(res, 200, { ok: true, ...(await rulesSummary()) });
        return true;
      }

      // ---- history ----
      if (pathname === '/api/checkup/history' && method === 'GET') {
        const page = Number(url.searchParams.get('page') || 1);
        const size = Math.min(100, Math.max(1, Number(url.searchParams.get('size') || 20)));
        const q = String(url.searchParams.get('q') || '').trim();
        const mode = String(url.searchParams.get('mode') || '').trim();
        const all = loadCheckupHistory(ctx);
        const ranged = queryCheckupHistory(all.items || [], { page, size, q, mode });
        sendJson(res, 200, { ok: true, items: ranged.items || ranged.list || [], total: ranged.total ?? (all.items || []).length, page, size, root: checkupRoot(ctx) });
        return true;
      }
      if (pathname === '/api/checkup/history/delete' && method === 'POST') {
        const body = await readJsonBody(req, res); if (!body) return true;
        const id = String(body.id || '');
        if (!id) { sendJson(res, 400, errorBody('E_NOT_FOUND')); return true; }
        const item = loadCheckupHistory(ctx).items.find(x => x.id === id);
        if (item) removeJobDir(ctx, item);
        deleteCheckupHistory(ctx, id);
        sendJson(res, 200, { ok: true, id });
        return true;
      }

      // ---- validate ----
      if (pathname === '/api/checkup/validate' && method === 'POST') {
        const body = await readJsonBody(req, res); if (!body) return true;
        const cfg = getCfg();
        const proto = getUpload(ctx, body.prototypeUploadId);
        const modelReady = hasModel();
        const mode = body.mode === 'spec' ? 'spec' : (ALLOWED_MODES.has(body.mode) ? body.mode : 'standard');
        const ai = { semantic: modelReady ? 'ready' : 'no-model', specEnhance: modelReady ? 'ready' : 'no-model' };
        let protoPreview = null, specPreview = null;
        if (mode === 'spec') {
          if (proto.kind !== 'spec') throw fail('E_BAD_KIND', { message: '不是规范文件' });
          const sp = await inspectSpec(ctx, cfg, proto);
          specPreview = {
            fileName: proto.fileName, format: sp.format, clauseCount: sp.clauses.length,
            clauses: sp.clauses.length, quantifiable: sp.counts?.quantifiable || 0,
            manual: sp.counts?.manual || 0, counts: sp.counts || {}, parseWarnings: sp.limits || [],
            limits: sp.limits || [], willSkipRules: [],
          };
          protoPreview = { fileName: proto.fileName, kind: 'spec', detected: 'spec' };
        } else {
          if (proto.kind !== 'prototype') throw fail('E_BAD_KIND', { message: '不是原型文件' });
          const ins = await inspectPrototype(ctx, cfg, proto, { mode });
          protoPreview = {
            fileName: proto.fileName, kind: ins.kind, detected: ins.kind,
            axureVersion: ins.axureVersion || null,
            pageCount: ins.ir.pages.length, widgetCount: ins.irSummary ? ins.irSummary.widgetCount : (ins.widgetCount || 0),
            parseWarnings: ins.parseWarnings || [], limits: ins.limits || [],
            willSkipRules: (ins.willSkipRules || []).map(x => (typeof x === 'string' ? { ruleId: x, reason: 'not_applicable' } : x)),
          };
          if (body.specUploadId) {
            const su = getUpload(ctx, body.specUploadId);
            if (su.kind !== 'spec') throw fail('E_BAD_KIND', { message: '不是规范文件' });
            const sp = await inspectSpec(ctx, cfg, su);
            specPreview = {
              fileName: su.fileName, format: sp.format, clauseCount: sp.clauses.length,
              clauses: sp.clauses.length, quantifiable: sp.counts?.quantifiable || 0,
              manual: sp.counts?.manual || 0, counts: sp.counts || {}, parseWarnings: sp.limits || [],
              limits: sp.limits || [], willSkipRules: [],
            };
          }
        }
        const preview = { prototype: protoPreview, spec: specPreview, ai, options: { mode } };
        sendJson(res, 200, { ok: true, preview, prototype: protoPreview, spec: specPreview, ai, options: { mode } });
        return true;
      }

      // ---- spec parse ----
      if (pathname === '/api/checkup/spec/parse' && method === 'POST') {
        const body = await readJsonBody(req, res); if (!body) return true;
        const cfg = getCfg();
        const su = getUpload(ctx, body.uploadId);
        if (su.kind !== 'spec') throw fail('E_BAD_KIND');
        const sp = await inspectSpec(ctx, cfg, su);
        sendJson(res, 200, {
          ok: true, sourceFile: su.fileName, fileName: su.fileName, format: sp.format,
          clauses: sp.clauses, clauseCount: sp.clauses.length,
          counts: sp.counts, parseWarnings: sp.limits || [], limits: sp.limits || [],
          willSkipRules: [], ai: { used: false, fallback: false },
        });
        return true;
      }

      // ---- start ----
      if (pathname === '/api/checkup/start' && method === 'POST') {
        const body = await readJsonBody(req, res); if (!body) return true;
        const jobId = String(body.jobId || '');
        const jobIdShaped = JOB_ID_RE.test(jobId);
        if (!jobIdShaped) throw fail('E_BAD_NAME', { message: 'jobId 格式不对' });
        if (JOBS.has(jobId)) throw fail('E_DUP_JOB');
        if (hasActiveJob()) throw fail('E_BUSY', { message: '已有一个体检正在进行，请等它结束' });
        const runningCount = [...JOBS.values()].filter(j => j.kind === 'checkup' && (j.running || j.status === 'running')).length;
        if (runningCount >= 1) throw fail('E_BUSY');
        if (!ensureJobSlot(jobId)) throw fail('E_BUSY');
        const cfg = getCfg();
        if (body.ai && (body.ai.semantic || body.ai.specEnhance) && !hasModel()) throw fail('E_NO_MODEL');
        const mode = body.mode === 'spec' ? 'spec' : (ALLOWED_MODES.has(body.mode) ? body.mode : 'standard');
        const proto = consumeUpload(ctx, body.prototypeUploadId);
        if (mode === 'spec') { if (proto.kind !== 'spec') throw fail('E_BAD_KIND'); }
        else if (proto.kind !== 'prototype') throw fail('E_BAD_KIND');
        let spec = null;
        try {
          if (body.specUploadId) {
            spec = consumeUpload(ctx, body.specUploadId);
            if (spec.kind !== 'spec') throw fail('E_BAD_KIND');
          }
        } catch (e) {
          // 规范上传无效时把原型上传还回去，避免丢文件
          UPLOADS.set(proto.uploadId, proto);
          throw e;
        }
        const rawFormats = Array.isArray(body.formats) ? body.formats : (Array.isArray(body.exports) ? body.exports : []);
        const exportsReq = rawFormats.filter(x => ALLOWED_FORMATS.has(x));
        const exporter = exportsReq.length ? exportsReq : ['html'];
        if (!exporter.includes('html')) exporter.unshift('html');
        const stages = mode === 'spec' ? [
          { key: 'read', label: '读取规范文件', step: 0 },
          { key: 'parse', label: '解析规范', step: 1 },
          { key: 'tokens', label: '统计设计 Token', step: 2 },
          { key: 'draft', label: '生成规范文档', step: 3 },
          { key: 'report', label: '生成产物', step: 4 },
        ] : [
          { key: 'parse', label: '读取文件', step: 0 },
          { key: 'rules', label: '规则检查', step: 1 },
          { key: 'ai', label: 'AI 语义检查', step: 2 },
          { key: 'visual', label: '视觉与证据', step: 3 },
          { key: 'report', label: '生成报告', step: 4 },
        ];
        const job = ctx.beginJob(jobId, {
          kind: 'checkup',
          stages,
        });
        Object.assign(job, {
          kind: 'checkup', status: 'running', running: true, canceled: false, done: false,
          startedAt: nowMs(), duration: 0, elapsed: 0, dirName: '',
          input: { prototype: proto, spec },
          options: {
            mode, ai: {
              semantic: body.ai ? !!body.ai.semantic : true,
              specEnhance: body.ai ? !!body.ai.specEnhance : true,
            },
            exports: exporter, specDoc: body.specDoc !== false,
            title: String(body.title || '').slice(0, 60),
          },
        });
        // 工作目录：先占临时目录
        const tmpDir = join(uploadRoot(ctx), 'job-' + jobId);
        try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        mkdirSync(tmpDir, { recursive: true });
        try {
          const pd = join(tmpDir, 'prototype');
          renameSync(proto.dir, pd);
          const base = basename(proto.path);
          proto.dir = pd;
          proto.path = join(pd, base);
        } catch { /* 跨盘等失败时用原路径 */ }
        if (spec) {
          try {
            const sd = join(tmpDir, 'spec');
            renameSync(spec.dir, sd);
            const base = basename(spec.path);
            spec.dir = sd;
            spec.path = join(sd, base);
          } catch {}
        }
        job.tmpDir = tmpDir;
        job.workInput = proto;
        job.workSpec = spec;
        sendJson(res, 200, { ok: true, jobId, id: jobId, dirName: '', stages });
        // 异步执行，绝不阻塞响应
        setImmediate(() => {
          const actName = mode === 'spec' ? 'design-spec' : 'prototype-checkup';
          runCheckupJob(ctx, job, {
            hasModel, exportJob: (j, opts) => reexportJob(ctx, cfg, j, opts),
            log,
          }).then(() => {
            const ok = job.status === 'done' && !job.canceled;
            if (typeof ctx.usageAction === 'function') {
              ctx.usageAction('run_tool', { tool: actName, ok });
              if (ok) ctx.usageAction('save_result', { tool: actName, ok: true });
            }
          }).catch((e) => {
            log('runCheckupJob top error', e && e.stack || e);
            if (typeof ctx.usageAction === 'function') ctx.usageAction('run_tool', { tool: actName, ok: false });
          });
        });
        return true;
      }

      // ---- progress ----
      if (pathname === '/api/checkup/progress' && method === 'GET') {
        const id = String(url.searchParams.get('id') || '');
        const j = JOBS.get(id) || jobFromDB(id);
        if (!j) { sendJson(res, 404, errorBody('E_NOT_FOUND')); return true; }
        const stages = (j.stages || []).map((s, i) => ({
          key: s.key, label: s.label, step: s.step,
          status: Array.isArray(j.stageStatus) && j.stageStatus[i] ? j.stageStatus[i] : (j.step > i ? 'done' : j.step === i ? 'current' : 'pending'),
        }));
        sendJson(res, 200, {
          ok: true, step: j.step || 0, total: (j.stages || []).length || 4,
          elapsedMs: j.duration || (j.startedAt ? nowMs() - j.startedAt : 0),
          canceled: !!j.canceled, detail: j.detail || '',
          kind: 'checkup', stages, done: !!j.done, status: j.status || (j.done ? 'done' : 'running'),
          ...(j.error ? { error: j.error } : {}),
        });
        return true;
      }

      // ---- cancel ----
      if (pathname === '/api/checkup/cancel' && method === 'POST') {
        const body = await readJsonBody(req, res); if (!body) return true;
        const j = JOBS.get(String(body.id || ''));
        if (!j) { sendJson(res, 404, errorBody('E_NOT_FOUND')); return true; }
        if (j.done || j.running === false) { sendJson(res, 200, { ok: true, canceled: false }); return true; }
        j.canceled = true;
        sendJson(res, 200, { ok: true, canceled: true, killed: 0 });
        return true;
      }

      // ---- result ----
      if (pathname === '/api/checkup/result' && method === 'GET') {
        const id = String(url.searchParams.get('id') || '');
        const j = JOBS.get(id);
        // 任务尚未收尾时不能提前返回半成品结果：checkup.json 在导出完成前就落盘了，
        // 调用方拿到结果会立刻开始下一单，与仍在导出/写历史的本单撞上并发锁（409）。
        if (j && j.running && !j.done) { sendJson(res, 404, errorBody('E_NOT_FOUND')); return true; }
        const item = histItem(id);
        const dir = j && j.resultDir ? j.resultDir : (item ? dirFor(id) : null);
        if (!dir) { sendJson(res, 404, errorBody('E_NOT_FOUND')); return true; }
        const reportPath = join(dir, 'checkup.json');
        if (!existsSync(reportPath)) {
          if (j && j.error) { sendJson(res, 200, { ok: false, error: j.error, code: j.errorCode || 'E_INTERNAL', hint: '' }); return true; }
          sendJson(res, 404, errorBody('E_NOT_FOUND'));
          return true;
        }
        const checkup = JSON.parse(readFileSync(reportPath, 'utf8'));
        const files = fileList(dir);
        // 把历史里的补充字段（若存在）合并到 checkup 上
        if (item && item.extra) Object.assign(checkup, item.extra);
        // SP Token 表/JSON 必须显示完整 design-tokens.json，而不是 checkup.json 里的摘要
        try {
          const tf = join(dir, 'design-tokens.json');
          if (existsSync(tf)) checkup.designTokens = JSON.parse(readFileSync(tf, 'utf8'));
        } catch {}
        const view = parseResultView(checkup, { files });
        view.summary = checkup.stats || {};
        const specLimits = Array.isArray(checkup.spec?.limits) ? checkup.spec.limits : [];
        const protoLimits = Array.isArray(checkup.irSummary?.limits) ? checkup.irSummary.limits : [];
        view.specLimits = specLimits;
        view.limits = [...new Set([...protoLimits, ...specLimits])];
        sendJson(res, 200, { ok: true, id, jobId: id, mode: checkup.meta?.mode || (checkup.input?.kind === 'spec' ? 'spec' : 'checkup'), dirName: item ? item.dirName : (j && j.resultDir ? basename(dir) : ''), checkup, view, files, dir });
        return true;
      }

      // ---- issue status ----
      if (pathname === '/api/checkup/issue-status' && method === 'POST') {
        const body = await readJsonBody(req, res); if (!body) return true;
        const id = String(body.id || '');
        const status = String(body.status || '');
        const issueId = String(body.issueId || body.itemId || '');
        if (!ALLOWED_STATUS.has(status)) throw fail('E_BAD_STATUS');
        const item = histItem(id);
        if (!item) throw fail('E_NOT_FOUND');
        const dir = dirFor(id);
        if (!dir) throw fail('E_NOT_FOUND');
        const rp = join(dir, 'checkup.json');
        if (!existsSync(rp)) throw fail('E_NOT_FOUND');
        const checkup = JSON.parse(readFileSync(rp, 'utf8'));
        let found = false;
        for (const iss of checkup.issues || []) {
          if (iss.id === issueId) {
            if (iss.manual && status !== 'open' && status !== 'false-positive') {
              // 手工核对项允许任意标注
            }
            iss.status = status; iss.statusUpdatedAt = new Date().toISOString(); found = true; break;
          }
        }
        if (!found && checkup.specCompare && Array.isArray(checkup.specCompare.items)) {
          for (const it of checkup.specCompare.items) {
            if (it.id === issueId) {
              it.status = status; it.statusUpdatedAt = new Date().toISOString();
              if (it.manual || it.status === 'manual' || it.manualReason || it.checked === false || it.verify === 'manual') it.resolved = status === 'confirmed' || status === 'false-positive' || status === 'ignored';
              found = true; break;
            }
          }
        }
        if (!found) throw fail('E_NOT_FOUND');
        checkup.markedAt = new Date().toISOString();
        writeJsonAtomic(rp, checkup);
        // 历史列表同步
        updateCheckupHistory(ctx, id, {
          openHigh: (checkup.issues || []).filter(x => x.severity === 'high' && x.status === 'open').length,
          updatedAt: new Date().toISOString(),
        });
        sendJson(res, 200, { ok: true, id, issueId, status });
        return true;
      }

      // ---- export ----
      if (pathname === '/api/checkup/export' && method === 'POST') {
        const body = await readJsonBody(req, res); if (!body) return true;
        const id = String(body.id || '');
        const item = histItem(id);
        if (!item) throw fail('E_NOT_FOUND');
        const formats = Array.isArray(body.formats) ? body.formats.filter(x => ALLOWED_FORMATS.has(x)) : ['html', 'docx', 'pdf'];
        if (!formats.length) throw fail('E_BAD_TYPE', { message: '没有可导出的格式' });
        const cfg = ctx.getConfig ? await ctx.getConfig() : ctx.cfg;
        const t0 = nowMs();
        const result = await reexportJob(ctx, cfg, null, { id, item, formats, specDoc: body.specDoc });
        if (typeof ctx.usageAction === 'function') ctx.usageAction('save_result', { tool: item.mode === 'spec' ? 'design-spec' : 'prototype-checkup', ok: true });
        const exportFiles = (() => { const files = result.files || {}; return files; })();
        sendJson(res, 200, {
          ok: true, files: exportFiles,
          warnings: result.warnings || [], durationMs: nowMs() - t0,
        });
        return true;
      }

      // ---- open ----
      if (pathname === '/api/checkup/open' && method === 'POST') {
        const body = await readJsonBody(req, res); if (!body) return true;
        const id = String(body.id || '');
        const item = histItem(id);
        if (!item) throw fail('E_NOT_FOUND', { message: '这个体检任务已经不存在了（可能被清理，或输出目录换过）。请重新体检一次，或换一个历史任务打开。' });
        const dir = dirFor(id);
        if (!dir) throw fail('E_NOT_FOUND', { message: '这个任务的体检文件夹已经找不到了（可能被移动或删除）。请重新体检一次。' });
        const target = String(body.target || 'report');
        let p;
        if (target === 'dir') p = dir;
        else if (target === 'spec') p = safeChild(dir, 'design-spec.html');
        else if (target === 'file') {
          const name = String(body.file || '');
          if (!ARTIFACT_SET.has(name)) throw fail('E_PATH');
          p = safeChild(dir, name);
        } else {
          const name = ['report.html', 'report.docx', 'report.pdf'].find(n => fileExists(dir, n));
          if (!name) throw fail('E_MISSING_ARTIFACT');
          p = safeChild(dir, name);
        }
        if (!existsSync(p)) {
          throw fail('E_NOT_FOUND', { message: target === 'dir'
            ? '体检文件夹已经不在了（可能被移动或删除）。请重新体检一次。'
            : '要打开的文件已经不在了（可能被移动或删除）。请在结果页重新导出后再试，或手动打开体检文件夹查看。' });
        }
        let opened = true;
        try {
          if (body.reveal) opened = ctx.revealPath ? await ctx.revealPath(p) : false;
          else if (ctx.openPath) opened = await ctx.openPath(p);
          else throw new Error('no-opener');
        } catch (err) {
          throw fail('E_INTERNAL', { message: body.reveal ? '没能在访达/资源管理器里显示这个文件夹。请手动打开输出目录查看。' : '没能打开这个文件（可能系统没有可用的默认打开程序，或没有访问权限）。请手动打开体检文件夹查看，或在系统设置里检查默认程序。' });
        }
        if (opened === false) {
          throw fail('E_INTERNAL', { message: body.reveal ? '没能在访达/资源管理器里显示这个文件夹。请手动打开输出目录查看。' : '没能打开这个文件（可能系统没有可用的默认打开程序，或没有访问权限）。请手动打开体检文件夹查看，或在系统设置里检查默认程序。' });
        }
        sendJson(res, 200, { ok: true, path: p });
        return true;
      }

      // ---- artifact ----
      if (pathname === '/api/checkup/artifact' && method === 'GET') {
        const id = String(url.searchParams.get('id') || '');
        const file = String(url.searchParams.get('file') || '');
        if (!ARTIFACT_SET.has(file) && file !== 'design-spec.md') throw fail('E_PATH');
        const item = histItem(id);
        const j = JOBS.get(id);
        let dir = item ? dirFor(id) : (j && j.resultDir ? j.resultDir : null);
        if (!dir) throw fail('E_NOT_FOUND');
        const p = safeChild(dir, file);
        if (!existsSync(p)) throw fail('E_NOT_FOUND');
        const st = statSync(p);
        const ct = contentTypeFor(file);
        const buf = readFileSync(p);
        const headers = {
          'Content-Type': ct,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        };
        if (file.endsWith('.html')) headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
        res.writeHead(200, headers);
        res.end(buf);
        return true;
      }

      // ---- asset ----
      if (pathname === '/api/checkup/asset' && method === 'GET') {
        const id = String(url.searchParams.get('id') || '');
        const rel = String(url.searchParams.get('path') || '');
        const item = histItem(id);
        const j = JOBS.get(id);
        const dir = item ? dirFor(id) : (j && j.resultDir ? j.resultDir : null);
        if (!dir) throw fail('E_NOT_FOUND');
        if (!/^assets\/(pages|issues)\/[\w.\-]+\.(jpg|jpeg|png)$/i.test(rel)) throw fail('E_PATH');
        const p = safeAssetPath(dir, rel);
        if (!existsSync(p)) throw fail('E_NOT_FOUND');
        const st = statSync(p);
        if (st.size > 2 * 1024 * 1024) throw fail('E_NOT_FOUND');
        const ext = rel.split('.').pop().toLowerCase();
        res.writeHead(200, {
          'Content-Type': ext === 'png' ? 'image/png' : 'image/jpeg',
          'Content-Length': st.size,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(readFileSync(p));
        return true;
      }

      // 未知 /api/checkup/* 明确 404
      sendJson(res, 404, errorBody('E_NOT_FOUND'));
      return true;
    } catch (e) {
      if (res.headersSent) { try { res.end(); } catch {} return true; }
      let code = isAppError(e) ? e.code : (e && e.code) || 'E_INTERNAL';
      let detail = e && e.detail ? e.detail : {};
      if (!isAppError(e)) {
        const fsCode = e && e.code;
        if (fsCode === 'EACCES' || fsCode === 'EPERM') { code = 'E_INTERNAL'; detail = { message: '没有权限读写体检文件（输出目录可能是只读的，或系统未授权本应用访问）。请换一个可写的输出目录，或在系统设置里给本应用授权后重试。' }; }
        else if (fsCode === 'ENOSPC') { code = 'E_INTERNAL'; detail = { message: '磁盘空间不足，无法完成体检。请清理磁盘空间后重试。' }; }
        else if (fsCode === 'EROFS') { code = 'E_INTERNAL'; detail = { message: '输出目录所在的磁盘是只读的，无法写入体检结果。请换一个可写的输出目录后重试。' }; }
      }
      const body = errorBody(code, detail);
      sendJson(res, httpFor(code) || 500, body);
      return true;
    }
  }

  return { handle, hasActiveJob, hasModel };
}

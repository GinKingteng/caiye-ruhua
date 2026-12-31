/**
 * task-worker.mjs — 新任务 API（Task/Version/Artifact/Job）的后台执行器。
 *
 * 处理 kind=convert/derive 的 standard（本地转换）、snapshot（场景快照）Job：
 *   queued → running → done（写回 artifact 元数据/页面预览索引）或 failed / canceled。
 * full（完整交互）在通用引擎接入前显式失败为 E_NOT_READY，不伪造成功。
 *
 * 文件所有权：本文件是新文件；server.mjs 负责注入 convert（标准转换）与 snapshot（场景快照）。
 */
import { readFileSync, existsSync, statSync, copyFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function errInfo(e, fallbackCode = 'E_CONVERT_FAILED') {
  const code = (e && (e.code || e.cause && e.cause.code)) || fallbackCode;
  const message = (e && e.message) || String(e || '转换失败');
  const hint = (e && e.hint) || null;
  return { code: String(code), message, ...(hint ? { hint } : {}) };
}

export function createTaskWorker({ store, convert, snapshot, ai, outDir, pollMs = 500, logger = console, prepareHtml } = {}) {
  if (!store) throw new Error('createTaskWorker 需要 store');
  if (typeof convert !== 'function') throw new Error('createTaskWorker 需要 convert 函数');
  if (!outDir) throw new Error('createTaskWorker 需要 outDir');

  let timer = null;
  let stopped = true;
  let busy = false;

  function isCanceled(jobId) {
    try {
      const j = store.getJob(jobId);
      return !!(j && (j.canceledRequested || j.canceled || j.status === 'canceled'));
    } catch { return false; }
  }

  async function completeSuccess(job, res) {
    // 运行中被取消：TaskStore.cancelJob 只置 canceledRequested（不强行掐断正在跑的转换），
    // 执行器必须在阶段边界把它落为 canceled，不能把已取消的任务再写回 done / 覆盖产物的 canceled 状态。
    if (isCanceled(job.id)) {
      const canceledError = { code: 'E_CANCELED', message: '任务已取消' };
      try {
        store.transitionJob(job.id, 'canceled', { stage: 'canceled', error: canceledError });
      } catch (e2) { try { logger.error('[task-worker] 标记取消时出错：', (e2 && e2.stack) || e2); } catch { /* ignore */ } }
      return { ok: false, canceled: true, jobId: job.id, error: canceledError };
    }
    const rpPath = res.rpPath && existsSync(res.rpPath) ? res.rpPath : null;
    if (!rpPath) throw Object.assign(new Error('转换没有产出 .rp 文件'), { code: 'E_NO_OUTPUT' });
    const stampDir = res.internalDir || basename(rpPath).replace(/\.rp$/i, ''); // html-xxxx / a_xxxx
    const rpName = res.rpName || basename(rpPath);
    const published = join(outDir, rpName);
    // 以本次 res.rpPath 为准刷新可读文件名：AI 多轮候选 / 回退基线可能共用同一标题，
    // 若直接使用已存在的同名文件，可能把被拒绝候选或旧文件当成最终产物发布。
    try { if (published !== rpPath) copyFileSync(rpPath, published); } catch { /* 复制失败时下面仍会回退 rpPath */ }
    const finalRp = existsSync(published) ? published : rpPath;
    const internalDir = stampDir;
    let pages = [];
    if (Array.isArray(res.pages) && res.pages.length) {
      pages = res.pages.map((p, i) => ({
        page: Number.isFinite(p.page) ? p.page : i + 1,
        name: p.name || `第 ${i + 1} 页`,
        width: Number.isFinite(p.width) ? p.width : null,
        height: Number.isFinite(p.height) ? p.height : null,
        shotUrl: p.shotUrl || `${stampDir}/page_${i + 1}.png`,
      }));
    } else {
      try {
        const planPath = join(outDir, stampDir, 'compile-plan.json');
        if (existsSync(planPath)) {
          const plan = JSON.parse(readFileSync(planPath, 'utf8'));
          pages = (plan.pages || []).map((p, i) => ({
            page: i + 1,
            name: p.pageName || `第 ${i + 1} 页`,
            width: p.canvas && Number.isFinite(p.canvas.w) ? p.canvas.w : null,
            height: p.canvas && Number.isFinite(p.canvas.h) ? p.canvas.h : null,
            shotUrl: `${stampDir}/page_${i + 1}.png`,
          }));
        }
      } catch { pages = []; }
    }
    const bytes = statSync(finalRp).size;
    const sha256 = sha256File(finalRp);
    const patch = {
      ...(res.artifactPatch && typeof res.artifactPatch === 'object' ? res.artifactPatch : {}),
      relPath: rpName,
      rpName,
      internalDir,
      bytes,
      sha256,
      pageCount: pages.length,
      pages,
      ...(res.rpVersionUsed ? { rpVersionUsed: res.rpVersionUsed } : {}),
      ...(res.rpWarning ? { rpWarning: res.rpWarning } : {}),
      ...(res.interactionSummary ? { interactionSummary: res.interactionSummary } : {}),
      // 转换告警随产物保存：结果页「交互还原提示」默认折叠展示明细，回看历史时不丢提示。
      // （此前只写进 job result，产物与任务详情里没有，结果页根本拿不到 warnings。）
      ...(Array.isArray(res.warnings) ? { warnings: res.warnings.filter(w => w && String(w).trim()).slice(0, 60) } : {}),
      artifactName: rpName,
    };
    store.transitionJob(job.id, 'done', {
      stage: 'done',
      progress: { completed: 4, total: 4, label: '完成' },
      artifact: patch,
      result: {
        rpPath: finalRp,
        rpName,
        pageCount: pages.length,
        warnings: Array.isArray(res.warnings) ? res.warnings : [],
        interactionSummary: res.interactionSummary || null,
        elapsedMs: Number.isFinite(res.elapsedMs) ? res.elapsedMs : null,
      },
    });
    return { ok: true, jobId: job.id, rpName, pages: pages.length };
  }

  async function runJob(job) {
    let artifact = null;
    try { artifact = job.artifactId ? store.getArtifact(job.artifactId) : null; } catch { artifact = null; }
    const method = String(job.method || (artifact && artifact.method) || 'standard');

    // 领取：仅 queued → running 合法；被别人领走/ canceled 就跳过
    try {
      store.transitionJob(job.id, 'running', {
        stage: 'extract',
        progress: { completed: 1, total: 4, label: '准备网页' },
      });
    } catch (e) {
      return { ok: false, skipped: true, error: errInfo(e) };
    }

    try {
      // 按页面还原 = 优先自动识别页签/导航栏切换出的多个页面；识别不到再回退静态整页转换（不再让用户区分本地/自动）。
      const autoLike = method === 'auto' || method === 'standard';
      const isSnapLike = method === 'snapshot' || (autoLike && typeof snapshot === 'function');
      if (method === 'full' || (!isSnapLike && method !== 'standard' && method !== 'ai')) {
        const he = new Error(method === 'full'
          ? '完整交互版（full）尚未接入后台任务，请先用「按页面还原」'
          : '按操作还原（snapshot）尚未接入后台任务，请在「HTML 转原型 — 按操作还原」里生成');
        he.code = 'E_NOT_READY';
        throw he;
      }
      if (!artifact) throw Object.assign(new Error('任务缺少产物记录'), { code: 'E_NO_ARTIFACT' });
      const task = store.getTask(job.taskId);
      const version = (task.versions || []).find((v) => v.id === job.versionId) || null;
      if (!version) throw Object.assign(new Error('任务版本不存在'), { code: 'E_NOT_FOUND' });
      const src = version.source || {};
      if (!src.htmlPath || !existsSync(src.htmlPath)) {
        throw Object.assign(new Error('网页源文件缺失，请重新上传'), { code: 'E_SOURCE_MISSING' });
      }
      let htmlBuf = readFileSync(src.htmlPath);
      // 文件夹来源：source.html 里存的是保存时的服务端地址；由 server 注入的 prepareHtml 按当前
      // 运行时重新生成「资源引用走服务端 /src/<previewKey>/… 的绝对 URL + base」的入口 HTML。
      // 单文件来源 prepareHtml 返回原 Buffer，行为不变。
      if (typeof prepareHtml === 'function') {
        try {
          const hb = await prepareHtml({ htmlBuf, src, task, version });
          if (Buffer.isBuffer(hb)) htmlBuf = hb;
          else if (typeof hb === 'string') htmlBuf = Buffer.from(hb, 'utf8');
        } catch (e) {
          const pe = Object.assign(new Error((e && e.message) || '准备网页资源失败'), { code: (e && e.code) || 'E_SOURCE_PREPARE' });
          if (e && e.hint) pe.hint = e.hint;
          throw pe;
        }
      }
      const name = src.htmlName || (task.title ? `${task.title}.html` : 'index.html');
      const rpVersion = artifact.rpVersionRequested ?? task.rpVersion ?? null;

      if (method === 'ai') {
        if (typeof ai !== 'function') throw Object.assign(new Error('AI 增强暂不可用：执行器未接入'), { code: 'E_NOT_READY' });
        const hooks = {
          progress: ({ stage: st0, completed, total, label }) => {
            try {
              store.updateJob(job.id, {
                ...(st0 ? { stage: st0 } : {}),
                progress: { completed: Number(completed) || 0, total: Number(total) || 0, label: String(label || '') },
              });
            } catch (e) { try { logger.warn && logger.warn('[task-worker] ai 进度写入失败：', (e && e.message) || e); } catch { /* ignore */ } }
          },
          check: () => {
            if (isCanceled(job.id)) {
              const e = new Error('任务已取消');
              e.code = 'E_CANCELED';
              e.canceled = true;
              throw e;
            }
          },
        };
        store.transitionJob(job.id, 'running', {
          stage: 'ai_base',
          progress: { completed: 0, total: 10, label: 'AI 增强：先生成本地基线…' },
        });
        const res = await ai({ htmlBuf, name, rpVersion, job, task, version, artifact, options: artifact.options || {}, hooks });
        if (!res || res.ok !== true) {
          const he = new Error((res && (res.error || res.message)) || 'AI 增强失败');
          he.code = (res && res.code) || 'E_AI_FAILED';
          he.hint = res && res.hint;
          throw he;
        }
        return await completeSuccess(job, res);
      }

      if (isSnapLike) {
        store.transitionJob(job.id, 'running', {
          stage: 'capture',
          progress: { completed: 2, total: 4, label: autoLike ? '自动识别页面状态并生成多页原型' : '整理要保留的画面与多页原型' },
        });
        const hooks = {
          progress: (stage, completed, total, label) => {
            try {
              store.updateJob(job.id, {
                ...(stage ? { stage } : {}),
                progress: { completed, total, label: String(label || '') },
              });
            } catch (e) { try { logger.warn && logger.warn('[task-worker] snapshot 进度写入失败：', (e && e.message) || e); } catch { /* ignore */ } }
          },
          stage: (stage) => { try { store.updateJob(job.id, { stage }); } catch { /* ignore */ } },
          detail: (label) => { try { store.updateJob(job.id, { progress: { completed: 2, total: 4, label: String(label || '') } }); } catch { /* ignore */ } },
          check: () => {
            if (isCanceled(job.id)) {
              const e = new Error('任务已取消');
              e.code = 'E_CANCELED';
              e.canceled = true;
              throw e;
            }
          },
        };
        let res = null;
        try {
          // 新流程统一以 standard 提交：显式给快照器 auto 标记，让它自动只取页签/导航栏页面并命名「按页面还原」。
          const snapshotArtifact = method === 'standard'
            ? { ...artifact, options: { ...(artifact.options || {}), auto: true } }
            : artifact;
          res = await snapshot({ htmlBuf, name, rpVersion, job, task, version, artifact: snapshotArtifact, hooks });
        } catch (e0) {
          // 按页面还原：网页里没有可识别的页签/导航栏切换时，不报失败——直接按整页还原生成（长页自动拆多页）。
          if (autoLike && e0 && e0.code === 'E_AUTO_NO_PAGES' && typeof convert === 'function') {
            try { store.updateJob(job.id, { stage: 'convert', progress: { completed: 2, total: 4, label: '没有多页页签，改按按页面还原' } }); } catch { /* ignore */ }
            res = await convert({ htmlBuf, name, rpVersion, job, task, version, artifact });
          } else {
            throw e0;
          }
        }
        if (!res || res.ok !== true) {
          const he = new Error((res && (res.error || res.message)) || '快照生成失败');
          he.code = (res && res.code) || 'E_SNAPSHOT_FAILED';
          he.hint = res && res.hint;
          throw he;
        }
        return await completeSuccess(job, res);
      }

      store.transitionJob(job.id, 'running', {
        stage: 'convert',
        progress: { completed: 2, total: 4, label: '转换网页' },
      });
      const res = await convert({ htmlBuf, name, rpVersion, job, task, version, artifact });
      if (!res || res.ok !== true) {
        const he = new Error((res && (res.error || res.message)) || '转换失败');
        he.code = (res && res.code) || 'E_CONVERT_FAILED';
        he.hint = res && res.hint;
        throw he;
      }
      return await completeSuccess(job, res);
    } catch (e) {
      const error = errInfo(e);
      try {
        let latest = null;
        try { latest = store.getJob(job.id); } catch { latest = null; }
        const canceled = error.code === 'E_CANCELED' || (e && e.canceled) || (latest && (latest.canceledRequested || latest.canceled))
          || (job && (job.canceledRequested || job.canceled));
        if (canceled) {
          store.transitionJob(job.id, 'canceled', { stage: 'canceled', error: { code: 'E_CANCELED', message: '任务已取消' } });
        } else {
          store.transitionJob(job.id, 'failed', { stage: 'failed', error });
        }
      } catch (e2) {
        try { logger.error('[task-worker] 标记失败时出错：', (e2 && e2.stack) || e2); } catch { /* ignore */ }
      }
      return { ok: false, jobId: job.id, error };
    }
  }

  async function tick() {
    if (busy) return null;
    busy = true;
    try {
      const queued = store.listJobs({ status: 'queued' });
      const job = queued.find((j) => j.kind === 'convert' || j.kind === 'derive');
      if (!job) return null;
      return await runJob(job);
    } catch (e) {
      try { logger.error('[task-worker] tick 异常：', (e && e.stack) || e); } catch { /* ignore */ }
      return null;
    } finally {
      busy = false;
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    timer = setInterval(() => { tick(); }, Math.max(100, Number(pollMs) || 500));
    if (timer.unref) timer.unref();
    tick();
  }
  function stop() {
    stopped = true;
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { start, stop, tick, runJob, get busy() { return busy; } };
}

export default createTaskWorker;

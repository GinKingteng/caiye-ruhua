/**
 * task-worker.mjs — 新任务 API（Task/Version/Artifact/Job）的后台执行器（M0 接续）。
 *
 * 只处理 kind=convert|derive 且 method=standard 的 Job：
 *   queued → running → done（写回 artifact 元数据/页面预览索引）或 failed。
 * 其它方法（full 完整交互 / snapshot 多页快照）在本文件里显式失败为 E_NOT_READY，不伪造成功。
 *
 * 文件所有权：本文件是新文件；server.mjs 只做 5 行挂载，不改 convert 引擎。
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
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

export function createTaskWorker({ store, convert, outDir, pollMs = 500, logger = console } = {}) {
  if (!store) throw new Error('createTaskWorker 需要 store');
  if (typeof convert !== 'function') throw new Error('createTaskWorker 需要 convert 函数');
  if (!outDir) throw new Error('createTaskWorker 需要 outDir');

  let timer = null;
  let stopped = true;
  let busy = false;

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
      if (method !== 'standard') {
        const he = new Error(method === 'full'
          ? '完整交互版（full）尚未接入后台任务，请用「本地转换」标准模式'
          : '多页快照（snapshot）尚未接入后台任务，请用「场景快照」页面生成');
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
      const htmlBuf = readFileSync(src.htmlPath);
      const name = src.htmlName || (task.title ? `${task.title}.html` : 'index.html');
      const rpVersion = artifact.rpVersionRequested ?? task.rpVersion ?? null;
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
      // 运行中被取消：TaskStore.cancelJob 只置 canceledRequested（不强行掐断正在跑的转换），
      // 执行器必须在阶段边界把它落为 canceled，不能把已取消的任务再写回 done / 覆盖产物的 canceled 状态。
      let latestJob = null;
      try { latestJob = store.getJob(job.id); } catch { latestJob = null; }
      if (latestJob && (latestJob.canceledRequested || latestJob.canceled || latestJob.status === 'canceled')) {
        const canceledError = { code: 'E_CANCELED', message: '任务已取消' };
        try {
          store.transitionJob(job.id, 'canceled', { stage: 'canceled', error: canceledError });
        } catch (e2) { try { logger.error('[task-worker] 标记取消时出错：', (e2 && e2.stack) || e2); } catch { /* ignore */ } }
        return { ok: false, canceled: true, jobId: job.id, error: canceledError };
      }
      const rpPath = res.rpPath && existsSync(res.rpPath) ? res.rpPath : null;
      if (!rpPath) throw Object.assign(new Error('转换没有产出 .rp 文件'), { code: 'E_NO_OUTPUT' });
      const stampDir = basename(rpPath).replace(/\.rp$/i, ''); // html-xxxx
      const rpName = res.rpName || basename(rpPath);
      const published = join(outDir, rpName);
      const finalRp = existsSync(published) ? published : rpPath;
      const internalDir = stampDir;
      let pages = [];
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
      const bytes = statSync(finalRp).size;
      const sha256 = sha256File(finalRp);
      const patch = {
        relPath: rpName,
        rpName,
        internalDir,
        bytes,
        sha256,
        pageCount: pages.length,
        pages,
        ...(res.rpVersionUsed ? { rpVersionUsed: res.rpVersionUsed } : {}),
        ...(res.rpWarning ? { rpWarning: res.rpWarning } : {}),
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
          elapsedMs: Number.isFinite(res.elapsedMs) ? res.elapsedMs : null,
        },
      });
      return { ok: true, jobId: job.id, rpName, pages: pages.length };
    } catch (e) {
      const error = errInfo(e);
      try {
        if (job && (job.canceledRequested || job.canceled)) {
          store.transitionJob(job.id, 'canceled', { stage: 'canceled', error });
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

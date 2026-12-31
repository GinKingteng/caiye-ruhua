/**
 * task-store.mjs — 裁页入画「唯一事实源」任务存储（DATA_DIR）
 * ---------------------------------------------------------------------------
 * 设计说明：任务/版本/产物/Job 状态机，供本地任务 API 使用。
 *   §2 统一数据模型与落盘 / §3 API 契约 / §7 队列与恢复 / §12 V1,V4,V5,V6,V21,V22
 *
 * 落盘（DATA_DIR 是唯一事实源；OUT 只是交付副本/可重建缓存）：
 *   DATA_DIR/tasks/<taskId>/task.json     Task + versions[]（含 source/artifactIds/jobIds）
 *   DATA_DIR/artifacts/<aid>.json         Artifact（必属唯一 Version）
 *   DATA_DIR/jobs/<jobId>.json            Job（执行层：queued→running→done/failed/canceled/interrupted）
 *   DATA_DIR/index.json                   派生列表/查询索引（损坏或缺失时可由 rebuildIndex() 重建）
 *   DATA_DIR/idempotency/<hash>.json      clientRequestId 幂等记录（scope+key，TTL 24h）
 *
 * 只用 Node 内置模块（fs/path/crypto），同步原子写：临时文件 + rename。
 *
 * 用法：
 *   import { createTaskStore } from './lib/task-store.mjs';
 *   const store = createTaskStore({ dataDir: process.env.PROTO_DATA, outDir: process.env.PROTO_OUT });
 *   const { task, version, artifact, job } = store.createTask({
 *     title: '首页', method: 'full', clientRequestId: 'req-1',
 *     source: { htmlName: 'index.html', sha256, bytes, previewKey, previewUrl },
 *   });
 *   store.transitionJob(job.id, 'running');
 *   store.updateJob(job.id, { stage: 'compile', progress: { completed: 3, total: 10, label: '编译' } });
 *   store.transitionJob(job.id, 'done', { artifact: { relPath: 't_x/v1/full/a_x', rpName: '首页_完整交互_v1.rp', pages: [...] } });
 *
 * 导出的 store 方法（除特别说明都同步抛 TaskStoreError{code,status,hint}）：
 *   createTask(input) / getTask(taskId) / listTasks(filter?) / updateTask(taskId, patch)
 *   deleteTask(taskId) / restoreTask(taskId)
 *   getVersion(taskId, versionId) / addVersion(taskId, input)
 *   addArtifact(taskId, versionId, input) / updateArtifact(aid, patch) / getArtifact(aid)
 *   listArtifacts(filter?) / retireArtifact(aid)
 *   createJob(input) / getJob(jobId) / listJobs(filter?) / updateJob(jobId, patch)
 *   transitionJob(jobId, to, patch?) / cancelJob(jobId) / retryJob(jobId, opts?)
 *   recoverJobs() / recomputeTaskStatus(taskId)
 *   listLegacyEntries() / getLegacyTask(id) / rebuildIndex()
 *   findIdempotent(scope, clientRequestId) / pruneExpiredIdempotency()
 *
 * Job 状态机：queued→{running,canceled}；running→{done,failed,canceled,interrupted}；
 *   终态 done/failed/canceled/interrupted 不可再迁移（重试 = 新 Job，attempt+1，retryOfJobId=旧 jobId）。
 *   cancelJob：queued 直接 canceled；running 只置 canceledRequested/canceled=true，由执行器在阶段边界 transition 到 canceled。
 *   retryJob：仅 failed/canceled/interrupted（且 Artifact 无有效 done 产物）；kind==='ai-draft' → 400 E_USE_DRAFT_VERSIONS。
 *   recoverJobs：重启后 running→interrupted（不自动重跑）；queued 保持 queued（重入队由队列层处理）。
 *
 * 不变量（addArtifact/updateArtifact/retireArtifact 强制）：
 *   - Artifact 必属唯一 Version（versionId/taskId 挂载校验）；method∈full|standard|snapshot|runtime；
 *     group 由 method 推导（full/standard/snapshot→native，runtime→runtime），传入不一致报 E_INVALID_GROUP；
 *     runtime 不进 native 组。
 *   - 同 Version 同 method（非 AI enhanced）只允许一个未 superseded/retired 的产物；失败走同 Artifact 重试。
 *   - snapshot：同 snapshotGroupId 同 part 不得重复；新的 snapshotGroupId 会把旧 active 组所有卷置 superseded
 *     （只读保留，snapshot.supersededBySnapshotGroupId=新组）。
 *   - AI enhanced：只能 derivedFromArtifactId 指向同 Version 的「非增强、method full、group native、status done、
 *     未 retired/superseded、非 legacy」产物；同一原产物已有 active/进行中的增强版 → 409 E_ALREADY_ENHANCED；
 *     已增强产物不可再增强（E_ALREADY_ENHANCED）；retire 后原产物恢复可增强。
 *   - 有效 done 产物字节不可变：updateArtifact 改 relPath/rpName/sha256/bytes → 409 E_ARTIFACT_IMMUTABLE；
 *     superseded/retired/legacy 产物只读（E_ARTIFACT_READONLY / E_LEGACY_READONLY）。
 *
 * 旧任务只读适配（不改旧文件、不迁移、不写 DATA）：
 *   listLegacyEntries()/getLegacyTask(id)：从 DATA_DIR/history.json 与 DATA_DIR/scene-work/<workId>/ 惰性合成虚拟
 *   Task/Version/Artifact（id 前缀 legacy-h-/legacy-s-），method 只用 full/snapshot，legacy{isLegacy:true,...}，
 *   hasStructure:false，readOnly；带 mirrorOfTaskId 的 history 记录跳过；对 legacy 的任何写操作抛 E_LEGACY_READONLY。
 *   TODO(legacy-adapter)：预览只读视图目录 OUT/t_legacy_<hash>/v1/derived/runnable.html（V12/V20/V14）与
 *   promoteLegacyTask 由上层 legacy-adapter 实现；本模块只做元数据只读映射。
 *
 * 幂等：createTask / createJob / retryJob 传 clientRequestId 时，同 scope+同 key+同 payload 返回首次响应完全相同
 *   的 body（JSON 深拷贝）；同 key 不同 payload → 409 E_IDEMPOTENCY_CONFLICT；记录 TTL 24h（options.idempotencyTtlMs 可覆盖）。
 */

import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, openSync, closeSync,
  fsyncSync, readdirSync, statSync, unlinkSync,
} from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

export const SCHEMA_VERSION = 1;
export const METHODS = ['full', 'standard', 'snapshot', 'auto', 'ai', 'runtime'];
export const GROUPS = ['native', 'runtime'];
export const ARTIFACT_STATUSES = ['queued', 'running', 'done', 'failed', 'canceled', 'interrupted', 'superseded', 'retired'];
export const JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'canceled', 'interrupted'];
export const JOB_KINDS = ['convert', 'derive', 'snapshot-scan', 'ai-draft', 'ai-draft-convert', 'ai-enhance-suggest', 'enhance-apply', 'checkup', 'spec'];
export const TASK_KINDS = ['web', 'ai', 'checkup', 'spec'];
export const JOB_TRANSITIONS = {
  queued: ['running', 'canceled'],
  running: ['done', 'failed', 'canceled', 'interrupted'],
  done: [],
  failed: [],
  canceled: [],
  interrupted: [],
};
export const METHOD_LABELS = {
  full: '完整交互',
  standard: '按页面还原',
  auto: '按页面还原',
  snapshot: '按操作还原',
  ai: 'AI 增强',
  runtime: '运行时承载',
};
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVE_JOB_STATUSES = new Set(['queued', 'running']);
const ACTIVE_ARTIFACT_STATUSES = new Set(['queued', 'running', 'done', 'failed', 'canceled', 'interrupted']);
const ARTIFACT_READONLY_STATUSES = new Set(['superseded', 'retired']);
const LEGACY_PREFIX = 'legacy-';

/* ------------------------------------------------------------------ */
/* 错误                                                                */
/* ------------------------------------------------------------------ */

export class TaskStoreError extends Error {
  constructor(code, message, { status = 400, hint = null } = {}) {
    super(message);
    this.name = 'TaskStoreError';
    this.code = code;
    this.status = status;
    this.hint = hint;
  }
  toPayload() {
    const out = { ok: false, code: this.code, error: this.message };
    if (this.hint) out.hint = this.hint;
    return out;
  }
}

function err(code, message, status = 400, hint = null) {
  return new TaskStoreError(code, message, { status, hint });
}

/* ------------------------------------------------------------------ */
/* 纯工具                                                              */
/* ------------------------------------------------------------------ */

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') {
    if (!Number.isFinite(value)) throw err('E_INVALID_ARG', 'canonicalJson 不支持非有限数字');
    return JSON.stringify(value);
  }
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (t === 'undefined') return 'null';
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJson(v === undefined ? null : v)).join(',') + ']';
  }
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}

function sha256Json(value) {
  return sha256Hex(canonicalJson(value));
}

function deepClone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function nowIsoFrom(ms) {
  return new Date(ms).toISOString();
}

function timeValue(iso) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? t : 0;
}

function assertSafeId(value, label = 'id') {
  if (typeof value !== 'string' || !value) throw err('E_INVALID_ARG', `${label} 不合法`);
  if (value.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value) || value.includes('..') || value.endsWith('.')) {
    throw err('E_INVALID_ARG', `${label} 不合法：只允许字母数字开头、字母数字 _ . -，最长 64，禁止 / 与 ..`);
  }
  return value;
}

function validateTaskId(id) {
  assertSafeId(id, 'taskId');
  if (id.startsWith(LEGACY_PREFIX)) throw err('E_INVALID_ARG', `taskId 不能使用保留前缀 ${LEGACY_PREFIX}`);
  return id;
}

function isValidJobKind(kind) {
  return JOB_KINDS.includes(kind);
}

function artifactGroupForMethod(method) {
  return method === 'runtime' ? 'runtime' : 'native';
}

/* ------------------------------------------------------------------ */
/* 原子文件读写                                                        */
/* ------------------------------------------------------------------ */

function fsyncDirBestEffort(dir) {
  try {
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } catch { /* 某些平台不支持目录 fsync */ }
    try { closeSync(fd); } catch { /* ignore */ }
  } catch { /* ignore */ }
}

function atomicWriteJson(file, value, mode = 0o600) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const data = JSON.stringify(value, null, 2) + '\n';
  let fd;
  try {
    fd = openSync(tmp, 'w', mode);
    writeFileSync(fd, data, 'utf8');
    try { fsyncSync(fd); } catch { /* best effort */ }
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, file);
    fsyncDirBestEffort(dir);
  } catch (e) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function readJsonFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw err('E_CORRUPT', `数据文件损坏，无法解析：${basename(file)}`, 500, `请检查 ${basename(file)} 或从备份恢复。`);
  }
}

function fileExists(p) {
  try { return existsSync(p); } catch { return false; }
}

function fileBytes(p) {
  try { return statSync(p).size; } catch { return null; }
}

function sha256FileOrNull(p) {
  try { return createHash('sha256').update(readFileSync(p)).digest('hex'); } catch { return null; }
}

/* ------------------------------------------------------------------ */
/* 字段归一化                                                          */
/* ------------------------------------------------------------------ */

function normProgress(input, base) {
  const b = isObj(base) ? base : { completed: 0, total: 0, label: '', detail: '' };
  const p = isObj(input) ? input : {};
  return {
    completed: Number.isFinite(p.completed) ? p.completed : (b.completed ?? 0),
    total: Number.isFinite(p.total) ? p.total : (b.total ?? 0),
    label: typeof p.label === 'string' ? p.label : (b.label ?? ''),
    detail: typeof p.detail === 'string' ? p.detail : (b.detail ?? ''),
  };
}

function normSnapshotInput(input) {
  if (!isObj(input)) return null;
  const s = input;
  const snapshotGroupId = s.snapshotGroupId ?? s.groupId ?? null;
  const selectedCandidateGroupIds = s.selectedCandidateGroupIds ?? s.selectedGroupIds ?? null;
  return {
    ...s,
    snapshotGroupId,
    selectedCandidateGroupIds: Array.isArray(selectedCandidateGroupIds) ? [...selectedCandidateGroupIds] : (selectedCandidateGroupIds ?? null),
    part: Number.isFinite(s.part) ? s.part : 1,
    parts: Number.isFinite(s.parts) ? s.parts : 1,
    onlyTabs: !!s.onlyTabs,
    rpVersionRequested: s.rpVersionRequested ?? null,
    volumePolicy: s.volumePolicy ?? null,
    stateCount: s.stateCount ?? null,
    volumeWarnings: Array.isArray(s.volumeWarnings) ? s.volumeWarnings : [],
    supersededBySnapshotGroupId: s.supersededBySnapshotGroupId ?? null,
  };
}

function normPage(p, i) {
  const page = isObj(p) ? p : {};
  const index = Number.isFinite(page.index) ? page.index : i + 1;
  return {
    ...page,
    index,
    name: page.name ?? '',
    title: page.title ?? '',
    sig: page.sig ?? null,
    shotUrl: page.shotUrl ?? page.previewUrl ?? null,
    hasStructure: page.hasStructure === true,
    initialPanelState: isObj(page.initialPanelState) ? page.initialPanelState : {},
    snapshotPage: page.snapshotPage ?? null,
  };
}

function normSource(input = {}, defaultOrigin = 'upload') {
  const s = isObj(input) ? input : {};
  const previewKey = s.previewKey ?? randomBytes(16).toString('hex');
  return {
    htmlName: s.htmlName ?? null,
    htmlPath: s.htmlPath ?? null,
    sha256: s.sha256 ?? null,
    bytes: Number.isFinite(s.bytes) ? s.bytes : null,
    encoding: s.encoding ?? null,
    derivedPath: s.derivedPath ?? null,
    previewKey,
    previewUrl: s.previewUrl ?? null,
    initialPageName: s.initialPageName ?? null,
    origin: s.origin ?? defaultOrigin,
    sourceMissing: s.sourceMissing === true,
    // 文件夹整包上传：入口相对路径 + 版本资源树目录（相对 OUT）+ 清单统计。
    // 只存路径与统计，不把文件内容塞进任务 JSON；旧版本没有这些字段时保持 null/false。
    folder: s.folder === true,
    entry: s.entry ?? null,
    siteDir: s.siteDir ?? null,
    fileCount: Number.isFinite(s.fileCount) ? s.fileCount : null,
    totalBytes: Number.isFinite(s.totalBytes) ? s.totalBytes : null,
  };
}

const DEFAULT_DOWNGRADE_MESSAGE_9_FROM_11 = '已按 Axure 9 生成（11 不支持表单控件）';

function applyDowngradePatch(a, patch) {
  // 兼容 §2 的 downgraded 对象写法与 V21 的 downgraded:boolean + downgradeMessage
  let touched = false;
  if ('downgrade' in patch) {
    const d = patch.downgrade;
    if (isObj(d)) {
      a.downgrade = { from: d.from ?? null, to: d.to ?? null, reason: d.reason ?? null, message: d.message ?? '' };
      a.downgraded = true;
      if (typeof d.message === 'string') a.downgradeMessage = d.message;
      touched = true;
    } else if (d === null) {
      a.downgrade = null;
      touched = true;
    }
  }
  if ('downgraded' in patch) {
    const d = patch.downgraded;
    if (isObj(d)) {
      a.downgrade = { from: d.from ?? null, to: d.to ?? null, reason: d.reason ?? null, message: d.message ?? '' };
      a.downgraded = true;
      if (typeof d.message === 'string') a.downgradeMessage = d.message;
      touched = true;
    } else if (typeof d === 'boolean') {
      a.downgraded = d;
      if (d === false) { /* 保留历史 downgrade 对象，但 downgraded=false 表示本次未降级 */ }
      touched = true;
    }
  }
  if ('downgradeMessage' in patch) a.downgradeMessage = patch.downgradeMessage == null ? '' : String(patch.downgradeMessage);
  if ('rpVersionRequested' in patch && patch.rpVersionRequested !== undefined) {
    a.rpVersionRequested = patch.rpVersionRequested ?? null;
    touched = true;
  }
  if ('rpVersionUsed' in patch && patch.rpVersionUsed !== undefined) {
    a.rpVersionUsed = patch.rpVersionUsed ?? null;
    touched = true;
  }
  if (touched) {
    const requested = a.rpVersionRequested ?? null;
    const used = a.rpVersionUsed ?? null;
    if (requested != null && used != null && requested !== used) {
      a.downgraded = true;
      const message = (a.downgrade && a.downgrade.message) || a.downgradeMessage
        || (requested === 11 && used === 9 ? DEFAULT_DOWNGRADE_MESSAGE_9_FROM_11 : `已按 Axure ${used} 生成（请求 ${requested}）`);
      a.downgradeMessage = message;
      a.downgrade = {
        from: a.downgrade && a.downgrade.from != null ? a.downgrade.from : requested,
        to: a.downgrade && a.downgrade.to != null ? a.downgrade.to : used,
        reason: (a.downgrade && a.downgrade.reason) ?? null,
        message,
      };
    } else if ('downgraded' in patch || 'downgrade' in patch) {
      if (a.downgraded && !a.downgrade) {
        a.downgrade = { from: requested, to: used, reason: null, message: a.downgradeMessage || '' };
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Store 工厂                                                          */
/* ------------------------------------------------------------------ */

export function createTaskStore(options = {}) {
  const dataDir = options.dataDir || process.env.PROTO_DATA || null;
  if (!dataDir) throw err('E_INVALID_ARG', '缺少 DATA_DIR：传 options.dataDir 或设置 PROTO_DATA');
  const outDir = options.outDir || process.env.PROTO_OUT || null;
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const ttlMs = Number.isFinite(options.idempotencyTtlMs) ? options.idempotencyTtlMs : IDEMPOTENCY_TTL_MS;

  mkdirSync(dataDir, { recursive: true });
  const tasksRoot = join(dataDir, 'tasks');
  const artifactsRoot = join(dataDir, 'artifacts');
  const jobsRoot = join(dataDir, 'jobs');
  const idemRoot = join(dataDir, 'idempotency');
  const indexPath = join(dataDir, 'index.json');

  const nowMs = () => clock();
  const nowIso = () => nowIsoFrom(nowMs());
  const taskPath = (taskId) => join(tasksRoot, assertSafeId(taskId, 'taskId'), 'task.json');
  const artifactPath = (aid) => join(artifactsRoot, `${assertSafeId(aid, 'artifactId')}.json`);
  const jobPath = (jobId) => join(jobsRoot, `${assertSafeId(jobId, 'jobId')}.json`);

  const isLegacyId = (id) => typeof id === 'string' && id.startsWith(LEGACY_PREFIX);

  function newTaskId() { return 't_' + randomBytes(8).toString('hex'); }
  function newArtifactId() { return 'a_' + randomBytes(8).toString('hex'); }
  function newJobId() { return 'j_' + randomBytes(8).toString('hex'); }

  /* ---------------- 索引（派生缓存，可重建） ---------------- */

  function emptyIndex() {
    return { schemaVersion: SCHEMA_VERSION, updatedAt: null, tasks: {}, artifacts: {}, jobs: {} };
  }

  function taskSummary(task) {
    const versions = Array.isArray(task.versions) ? task.versions : [];
    let artifactCount = 0;
    for (const v of versions) artifactCount += Array.isArray(v.artifactIds) ? v.artifactIds.length : 0;
    return {
      id: task.id,
      title: task.title,
      name: task.name ?? task.title,
      kind: task.kind,
      subkind: task.subkind ?? null,
      status: task.status,
      experimental: !!task.experimental,
      currentVersionId: task.currentVersionId ?? null,
      viewedVersionId: task.viewedVersionId ?? null,
      createdAt: task.createdAt ?? null,
      updatedAt: task.updatedAt ?? null,
      versionCount: versions.length,
      artifactCount,
      jobCount: Array.isArray(task.jobIds) ? task.jobIds.length : 0,
      legacy: task.legacy ?? null,
      origin: task.origin ?? null,
      deletedAt: task.deletedAt ?? null,
    };
  }

  function rebuildIndex() {
    const idx = emptyIndex();
    // tasks
    if (fileExists(tasksRoot)) {
      for (const name of readdirSync(tasksRoot)) {
        const p = join(tasksRoot, name, 'task.json');
        if (!fileExists(p)) continue;
        const task = readJsonFile(p);
        if (!task || !task.id) continue;
        idx.tasks[task.id] = taskSummary(task);
      }
    }
    // artifacts
    if (fileExists(artifactsRoot)) {
      for (const name of readdirSync(artifactsRoot)) {
        if (!name.endsWith('.json')) continue;
        const a = readJsonFile(join(artifactsRoot, name));
        if (!a || !a.id) continue;
        idx.artifacts[a.id] = { taskId: a.taskId, versionId: a.versionId };
      }
    }
    // jobs
    if (fileExists(jobsRoot)) {
      for (const name of readdirSync(jobsRoot)) {
        if (!name.endsWith('.json')) continue;
        const j = readJsonFile(join(jobsRoot, name));
        if (!j || !j.id) continue;
        idx.jobs[j.id] = { taskId: j.taskId, versionId: j.versionId ?? null, artifactId: j.artifactId ?? null, kind: j.kind, status: j.status };
      }
    }
    idx.updatedAt = nowIso();
    atomicWriteJson(indexPath, idx);
    return idx;
  }

  function loadIndex() {
    let idx = null;
    try {
      idx = readJsonFile(indexPath);
    } catch { idx = null; }
    if (!idx || !isObj(idx.tasks) || !isObj(idx.artifacts) || !isObj(idx.jobs)) {
      return rebuildIndex();
    }
    if (!isObj(idx.tasks)) idx.tasks = {};
    if (!isObj(idx.artifacts)) idx.artifacts = {};
    if (!isObj(idx.jobs)) idx.jobs = {};
    return idx;
  }

  function syncIndex({ task = null, artifacts = [], jobs = [] } = {}) {
    const idx = loadIndex();
    if (task) idx.tasks[task.id] = taskSummary(task);
    for (const a of artifacts) {
      idx.artifacts[a.id] = { taskId: a.taskId, versionId: a.versionId };
      idx.jobs = idx.jobs || {};
    }
    for (const j of jobs) {
      idx.jobs[j.id] = { taskId: j.taskId, versionId: j.versionId ?? null, artifactId: j.artifactId ?? null, kind: j.kind, status: j.status };
    }
    idx.updatedAt = nowIso();
    atomicWriteJson(indexPath, idx);
    return idx;
  }

  /* ---------------- 幂等 ---------------- */

  function idemPath(scope, key) {
    return join(idemRoot, sha256Hex(`${scope}\u0000${key}`).slice(0, 32) + '.json');
  }

  function readIdem(scope, key) {
    const p = idemPath(scope, key);
    let rec = null;
    try { rec = readJsonFile(p); } catch { rec = null; }
    if (!rec) return null;
    if (Number.isFinite(rec.expiresAtMs) ? rec.expiresAtMs <= nowMs() : timeValue(rec.expiresAt) <= nowMs()) {
      try { unlinkSync(p); } catch { /* ignore */ }
      return null;
    }
    return rec;
  }

  function writeIdem(scope, key, taskId, payloadHash, response) {
    const ms = nowMs();
    const rec = {
      schemaVersion: SCHEMA_VERSION,
      scope,
      key,
      taskId: taskId ?? null,
      payloadHash,
      response,
      createdAt: nowIsoFrom(ms),
      expiresAt: nowIsoFrom(ms + ttlMs),
      expiresAtMs: ms + ttlMs,
    };
    atomicWriteJson(idemPath(scope, key), rec);
  }

  function findIdempotent(scope, clientRequestId) {
    if (!clientRequestId) return null;
    return readIdem(scope, String(clientRequestId));
  }

  function pruneExpiredIdempotency() {
    let removed = 0;
    if (!fileExists(idemRoot)) return removed;
    for (const name of readdirSync(idemRoot)) {
      if (!name.endsWith('.json')) continue;
      const p = join(idemRoot, name);
      try {
        const rec = readJsonFile(p);
        if (!rec) continue;
        const exp = Number.isFinite(rec.expiresAtMs) ? rec.expiresAtMs : timeValue(rec.expiresAt);
        if (exp <= nowMs()) { unlinkSync(p); removed += 1; }
      } catch { /* ignore */ }
    }
    return removed;
  }

  function omitClientRequestId(input) {
    const out = {};
    for (const k of Object.keys(input || {})) if (k !== 'clientRequestId') out[k] = input[k];
    return out;
  }

  function withIdempotency(scope, clientRequestId, payload, fn) {
    if (!clientRequestId) return fn();
    const key = String(clientRequestId);
    if (key.length > 200) throw err('E_INVALID_ARG', 'clientRequestId 过长（最长 200）');
    const payloadHash = sha256Json(payload);
    const rec = readIdem(scope, key);
    if (rec) {
      if (rec.payloadHash !== payloadHash) {
        throw err('E_IDEMPOTENCY_CONFLICT', '同一个 clientRequestId 对应了不同的请求内容', 409, '换一个 clientRequestId，或保持请求内容一致后重试。');
      }
      return deepClone(rec.response);
    }
    const response = fn();
    writeIdem(scope, key, response && (response.taskId || (response.task && response.task.id) || null), payloadHash, response);
    return response;
  }

  /* ---------------- Task 读取 ---------------- */

  function readRealTaskRecord(taskId) {
    if (isLegacyId(taskId)) throw err('E_LEGACY_READONLY', '旧任务是只读的，如需新能力请先重转/换文件生成新版本', 409);
    assertSafeId(taskId, 'taskId');
    const task = readJsonFile(taskPath(taskId));
    if (!task) throw err('E_NOT_FOUND', `任务不存在：${taskId}`, 404);
    if (!Array.isArray(task.versions)) task.versions = [];
    if (!Array.isArray(task.jobIds)) task.jobIds = [];
    return task;
  }

  function loadRealTaskOrNull(taskId) {
    try {
      if (!taskId || isLegacyId(taskId)) return null;
      const p = taskPath(taskId);
      if (!fileExists(p)) return null;
      return readRealTaskRecord(taskId);
    } catch { return null; }
  }

  function assertWritableTask(taskId) {
    const task = readRealTaskRecord(taskId);
    if (task.legacy && task.legacy.isLegacy) {
      throw err('E_LEGACY_READONLY', '旧任务是只读的，如需新能力请先重转/换文件生成新版本', 409);
    }
    if (task.deletedAt) {
      throw err('E_TASK_DELETED', '任务已软删（在回收站），不能修改', 409);
    }
    return task;
  }

  function touchTask(task, iso = nowIso()) {
    task.updatedAt = iso;
  }

  function readArtifactRaw(aid) {
    if (!aid || isLegacyId(aid)) return null;
    const p = artifactPath(aid);
    if (!fileExists(p)) return null;
    return readJsonFile(p);
  }

  function readJobRaw(jobId) {
    if (!jobId || isLegacyId(jobId)) return null;
    const p = jobPath(jobId);
    if (!fileExists(p)) return null;
    return readJsonFile(p);
  }

  function getVersionRecord(task, versionId) {
    const v = (task.versions || []).find((x) => x.id === versionId);
    if (!v) throw err('E_NOT_FOUND', `版本不存在：${versionId}`, 404);
    return v;
  }

  /* ---------------- Task 公共 API ---------------- */

  function getTask(taskId) {
    if (isLegacyId(taskId)) return getLegacyTask(taskId);
    const task = readRealTaskRecord(taskId);
    const artifacts = [];
    for (const v of task.versions) {
      for (const aid of (v.artifactIds || [])) {
        const a = readArtifactRaw(aid);
        if (a) artifacts.push(a);
      }
    }
    const jobs = [];
    for (const jid of (task.jobIds || [])) {
      const j = readJobRaw(jid);
      if (j) jobs.push(j);
    }
    return {
      ...deepClone(task),
      versions: deepClone(task.versions),
      artifacts,
      jobs,
      activeJobIds: jobs.filter((j) => ACTIVE_JOB_STATUSES.has(j.status)).map((j) => j.id),
    };
  }

  function listTasks(filter = {}) {
    const idx = loadIndex();
    const out = [];
    const includeDeleted = filter.includeDeleted === true;
    const includeLegacy = filter.includeLegacy !== false;
    const legacyOnly = filter.legacyOnly === true;
    let rows = legacyOnly ? [] : Object.values(idx.tasks);
    if (!includeDeleted) rows = rows.filter((t) => !t.deletedAt);
    if (filter.kind) {
      const kinds = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
      rows = rows.filter((t) => kinds.includes(t.kind));
    }
    if (filter.filter === 'checkup') rows = rows.filter((t) => t.kind === 'checkup' || t.kind === 'spec');
    if (filter.filter === 'spec') rows = rows.filter((t) => t.kind === 'spec');
    if (filter.filter === 'web') rows = rows.filter((t) => t.kind === 'web');
    if (filter.filter === 'ai') rows = rows.filter((t) => t.kind === 'ai');
    if (filter.subkind) rows = rows.filter((t) => t.subkind === filter.subkind);
    for (const t of rows) out.push(deepClone(t));
    if (includeLegacy) {
      let legacy;
      try { legacy = listLegacyEntries(); } catch { legacy = []; }
      for (const t of legacy) {
        if (filter.legacyOnly === false && legacyOnly) continue;
        if (!includeDeleted && t.deletedAt) continue;
        out.push(taskSummary(t));
      }
    }
    out.sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
    if (Number.isFinite(filter.limit) && filter.limit > 0) return out.slice(0, filter.limit);
    return out;
  }

  function updateTask(taskId, patch = {}) {
    const task = assertWritableTask(taskId);
    if (!isObj(patch)) throw err('E_INVALID_ARG', 'patch 必须是对象');
    const editable = ['title', 'name', 'kind', 'subkind', 'status', 'experimental', 'currentVersionId', 'viewedVersionId', 'deletedAt', 'origin'];
    for (const k of editable) {
      if (!(k in patch)) continue;
      if (k === 'kind') {
        if (!TASK_KINDS.includes(patch.kind)) throw err('E_INVALID_ARG', `不支持的 kind：${patch.kind}`);
        task.kind = patch.kind;
      } else if (k === 'title') {
        task.title = String(patch.title ?? '');
        task.name = task.title;
      } else if (k === 'name') {
        task.name = String(patch.name ?? '');
        task.title = task.name;
      } else if (k === 'currentVersionId' || k === 'viewedVersionId') {
        if (patch[k] != null) {
          getVersionRecord(task, patch[k]);
          task[k] = patch[k];
        } else if (k === 'viewedVersionId') {
          task.viewedVersionId = null;
        } else {
          throw err('E_INVALID_ARG', 'currentVersionId 不能为空');
        }
      } else if (k === 'experimental') {
        task.experimental = !!patch.experimental;
      } else if (k === 'deletedAt') {
        task.deletedAt = patch.deletedAt || null;
        if (task.deletedAt) task.status = 'deleted';
      } else if (k === 'subkind') {
        task.subkind = patch.subkind ?? null;
      } else if (k === 'status') {
        if (task.deletedAt) { /* 删除态由 deletedAt 控制 */ } else if (patch.status != null) task.status = String(patch.status);
      } else if (k === 'origin') {
        task.origin = patch.origin ?? task.origin;
      }
    }
    if (patch.deletedAt === null) recomputeTaskStatusInto(task);
    touchTask(task);
    atomicWriteJson(taskPath(taskId), task);
    syncIndex({ task });
    return deepClone(task);
  }

  function deleteTask(taskId) {
    const task = assertWritableTask(taskId);
    if (task.deletedAt) return deepClone(task);
    task.deletedAt = nowIso();
    task.status = 'deleted';
    touchTask(task);
    atomicWriteJson(taskPath(taskId), task);
    syncIndex({ task });
    return deepClone(task);
  }

  function restoreTask(taskId) {
    if (isLegacyId(taskId)) throw err('E_LEGACY_READONLY', '旧任务是只读的', 409);
    const task = readRealTaskRecord(taskId);
    if (!task.deletedAt) return deepClone(task);
    task.deletedAt = null;
    recomputeTaskStatusInto(task);
    touchTask(task);
    atomicWriteJson(taskPath(taskId), task);
    syncIndex({ task });
    return deepClone(task);
  }

  /* ---------------- Version ---------------- */

  function getVersion(taskId, versionId) {
    const task = getTask(taskId);
    return (task.versions || []).find((v) => v.id === versionId) || null;
  }

  function addVersion(taskId, input = {}) {
    const task = assertWritableTask(taskId);
    if (!isObj(input)) throw err('E_INVALID_ARG', 'addVersion input 必须是对象');
    const maxN = task.versions.reduce((m, v) => Math.max(m, Number(v.n) || 0), 0);
    const n = maxN + 1;
    const id = `v${n}`;
    const iso = nowIso();
    const source = normSource(input.source, input.origin || 'reconvert');
    for (const v of task.versions) {
      if (v.source && v.source.previewKey && v.source.previewKey === source.previewKey) {
        throw err('E_DUPLICATE_PREVIEW_KEY', '新版本必须使用新的 previewKey（预览源按 Version 隔离）', 400);
      }
      if (v.id === id) throw err('E_DUPLICATE_ID', `版本 id 冲突：${id}`, 409);
    }
    const version = {
      id,
      n,
      taskId,
      label: input.label ?? `v${n}`,
      status: 'active',
      source,
      createdAt: iso,
      artifactIds: [],
      jobIds: [],
      optionsHash: input.optionsHash ?? null,
      origin: input.origin ?? 'reconvert',
      rpVersionRequested: input.rpVersionRequested ?? input.rpVersion ?? null,
    };
    if (input.makeCurrent !== false) {
      const prev = task.versions.find((v) => v.id === task.currentVersionId);
      if (prev) prev.status = 'archived';
      task.versions.push(version);
      task.currentVersionId = id;
      task.viewedVersionId = id;
    } else {
      task.versions.push(version);
    }
    touchTask(task, iso);
    atomicWriteJson(taskPath(taskId), task);
    syncIndex({ task });
    return deepClone(version);
  }

  /* ---------------- Artifact ---------------- */

  function makeArtifactShell(input, ctx) {
    const { taskId, versionId, version, nowIsoStr } = ctx;
    const method = input.method ?? 'full';
    if (!METHODS.includes(method)) throw err('E_INVALID_ARG', `不支持的 method：${method}`);
    const expectedGroup = artifactGroupForMethod(method);
    const group = input.group ?? expectedGroup;
    if (!GROUPS.includes(group)) throw err('E_INVALID_GROUP', `不支持的 group：${group}`, 400);
    if (group !== expectedGroup) {
      throw err('E_INVALID_GROUP', `${method} 产物的 group 必须是 ${expectedGroup}（runtime 不进 native 组）`, 400);
    }
    const status = input.status ?? 'queued';
    if (!ARTIFACT_STATUSES.includes(status)) throw err('E_INVALID_ARG', `不支持的 Artifact 状态：${status}`);
    const label = input.label ?? METHOD_LABELS[method];
    let snapshot = null;
    let optionsHash = input.optionsHash ?? null;
    if (method === 'snapshot') {
      snapshot = normSnapshotInput(input.snapshot);
      if (!snapshot) throw err('E_INVALID_ARG', 'method=snapshot 必须提供 snapshot{snapshotGroupId,part,parts,...}');
      if (optionsHash && !snapshot.snapshotGroupId) snapshot.snapshotGroupId = String(optionsHash).slice(0, 16);
      if (!snapshot.snapshotGroupId) throw err('E_INVALID_ARG', 'snapshot 缺少 snapshotGroupId（或提供 optionsHash 自动截取前 16 位）');
      if (optionsHash && snapshot.snapshotGroupId !== String(optionsHash).slice(0, 16)) {
        throw err('E_INVALID_ARG', 'snapshotGroupId 必须等于 optionsHash 的前 16 位（V22）');
      }
      if (snapshot.rpVersionRequested == null) snapshot.rpVersionRequested = input.rpVersionRequested ?? version.rpVersionRequested ?? null;
    } else if (input.snapshot != null) {
      throw err('E_INVALID_ARG', `method=${method} 的产物不能带 snapshot`);
    }
    const pages = Array.isArray(input.pages) ? input.pages.map(normPage) : [];
    const a = {
      schemaVersion: SCHEMA_VERSION,
      id: input.id ? assertSafeId(input.id, 'artifactId') : newArtifactId(),
      taskId,
      versionId,
      method,
      group,
      label,
      status,
      stage: input.stage ?? (status === 'queued' ? 'queued' : ''),
      progress: normProgress(input.progress),
      relPath: input.relPath ?? null,
      internalDir: input.internalDir ?? null,
      rpName: input.rpName ?? null,
      artifactName: input.artifactName ?? (input.rpName ? String(input.rpName).replace(/\.rp$/i, '') : null),
      sha256: input.sha256 ?? null,
      bytes: Number.isFinite(input.bytes) ? input.bytes : null,
      rpVersionRequested: input.rpVersionRequested ?? version.rpVersionRequested ?? null,
      rpVersionUsed: input.rpVersionUsed ?? null,
      downgraded: false,
      downgrade: null,
      downgradeMessage: '',
      aiEnhanced: input.aiEnhanced === true,
      derivedFromArtifactId: input.derivedFromArtifactId ?? null,
      legacy: input.legacy ?? null,
      snapshot,
      pages,
      pageCount: Number.isFinite(input.pageCount) ? input.pageCount : pages.length,
      layers: {
        native: [], representative: [], runtime: [], uncovered: [],
        ...(isObj(input.layers) ? input.layers : {}),
      },
      reportUrl: input.reportUrl ?? null,
      failures: Array.isArray(input.failures) ? input.failures : [],
      error: input.error ?? null,
      attempts: [],
      optionsHash,
      options: input.options ?? null,
      experimental: input.experimental === true,
      createdAt: input.createdAt ?? nowIsoStr,
      updatedAt: input.createdAt ?? nowIsoStr,
      finishedAt: input.finishedAt ?? null,
      retiredAt: null,
      supersededAt: null,
      hasStructure: typeof input.hasStructure === 'boolean' ? input.hasStructure : undefined,
    };
    applyDowngradePatch(a, {
      rpVersionRequested: a.rpVersionRequested,
      rpVersionUsed: a.rpVersionUsed,
      ...(input.downgrade !== undefined ? { downgrade: input.downgrade } : {}),
      ...(input.downgraded !== undefined ? { downgraded: input.downgraded } : {}),
      ...(input.downgradeMessage !== undefined ? { downgradeMessage: input.downgradeMessage } : {}),
    });
    if (a.hasStructure === undefined) delete a.hasStructure;
    return a;
  }

  function versionArtifacts(task, version) {
    const list = [];
    for (const aid of (version.artifactIds || [])) {
      const a = readArtifactRaw(aid);
      if (a) list.push(a);
    }
    return list;
  }

  function findArtifactInTask(task, aid) {
    for (const v of task.versions) {
      for (const x of (v.artifactIds || [])) {
        if (x === aid) return { version: v, artifact: readArtifactRaw(aid) };
      }
    }
    return null;
  }

  function validateNewArtifact(task, version, a) {
    const existing = versionArtifacts(task, version).filter((x) => x.id !== a.id);
    if (a.legacy && a.legacy.isLegacy) throw err('E_INVALID_ARG', '新写入的产物不能标记为 legacy（legacy 只能由只读适配层合成）');
    if (existing.some((x) => x.id === a.id)) throw err('E_DUPLICATE_ID', `产物 id 冲突：${a.id}`, 409);

    if (a.aiEnhanced) {
      if (a.method !== 'full') throw err('E_ENHANCE_NOT_ELIGIBLE', 'AI 增强产物必须是 method=full 的原生产物', 400);
      if (a.group !== 'native') throw err('E_ENHANCE_NOT_ELIGIBLE', 'AI 增强产物必须是 native 组', 400);
      if (!a.derivedFromArtifactId) throw err('E_ENHANCE_NOT_ELIGIBLE', 'AI 增强必须指明 derivedFromArtifactId', 400);
      const src = existing.find((x) => x.id === a.derivedFromArtifactId);
      if (!src) throw err('E_ENHANCE_NOT_ELIGIBLE', 'derivedFromArtifactId 必须指向同 Version 的已有产物', 400);
      if (src.aiEnhanced) throw err('E_ALREADY_ENHANCED', '已增强的产物不能再次作为增强源（不可链式增强）', 409);
      if (src.method !== 'full' || src.group !== 'native') throw err('E_ENHANCE_NOT_ELIGIBLE', '仅 method=full 且 native 组的产物可被 AI 增强', 400);
      if (src.legacy && src.legacy.isLegacy) throw err('E_ENHANCE_NOT_ELIGIBLE', '旧产物不可 AI 增强', 400);
      if (src.status !== 'done' || src.retiredAt || src.supersededAt) throw err('E_ENHANCE_NOT_ELIGIBLE', '仅 done 且未 retired/superseded 的产物可被 AI 增强', 400);
      const activeEnh = existing.find((x) => x.aiEnhanced && x.derivedFromArtifactId === src.id
        && (x.status === 'done' && !x.retiredAt || ACTIVE_JOB_STATUSES.has(x.status)));
      if (activeEnh) throw err('E_ALREADY_ENHANCED', '该原产物已有生效中或进行中的 AI 增强版；先 retire 增强版再重新增强', 409);
    } else {
      if (a.derivedFromArtifactId) throw err('E_INVALID_ARG', 'derivedFromArtifactId 只能用于 aiEnhanced=true 的产物');
      if (a.method === 'snapshot') {
        const gid = a.snapshot.snapshotGroupId;
        if (!Number.isFinite(a.snapshot.part) || a.snapshot.part < 1 || !Number.isFinite(a.snapshot.parts) || a.snapshot.parts < 1) {
          throw err('E_INVALID_ARG', 'snapshot.part/parts 必须 >= 1');
        }
        if (a.snapshot.part > a.snapshot.parts) throw err('E_INVALID_ARG', 'snapshot.part 不能大于 snapshot.parts');
        const sameGroup = existing.filter((x) => x.snapshot && x.snapshot.snapshotGroupId === gid && !ARTIFACT_READONLY_STATUSES.has(x.status));
        if (sameGroup.length) {
          if (sameGroup.some((x) => x.snapshot.part === a.snapshot.part)) {
            throw err('E_DUPLICATE_ARTIFACT', `快照组 ${gid} 的第 ${a.snapshot.part} 卷已存在`, 409);
          }
          const parts = new Set([...sameGroup.map((x) => x.snapshot.part), a.snapshot.part]);
          if (parts.size > a.snapshot.parts) throw err('E_INVALID_ARG', '快照卷数超过 snapshot.parts', 400);
        }
      } else {
        const dup = existing.find((x) => x.method === a.method && !x.aiEnhanced && !ARTIFACT_READONLY_STATUSES.has(x.status));
        if (dup) {
          throw err('E_DUPLICATE_ARTIFACT', `该版本已有 method=${a.method} 的产物（${dup.id}，状态 ${dup.status}）；同一产物请重试（retryJob），不新建`, 409,
            '已失败的产物用 retryJob 重试；要换选项请用重转生成新版本。');
        }
      }
    }
  }

  function supersedeOldSnapshotGroups(version, newGroupId, iso, newLayout) {
    const changed = [];
    const seen = new Set();
    for (const aid of (version.artifactIds || [])) {
      if (seen.has(aid)) continue;
      seen.add(aid);
      const old = readArtifactRaw(aid);
      if (!old || !old.snapshot) continue;
      if (!old.snapshot.snapshotGroupId || old.snapshot.snapshotGroupId === newGroupId) continue;
      // 多页跳转与平铺一页是同一版本的两种并列产物：新生成一种不能把另一种置为 superseded。
      // 只有同一个生成方式（layout）换了一组画面重新生成时，旧才退位。
      if (newLayout && ((old.snapshot.layout === 'flat') ? 'flat' : 'collection') !== newLayout) continue;
      if (ARTIFACT_READONLY_STATUSES.has(old.status)) continue;
      old.status = 'superseded';
      old.supersededAt = iso;
      old.updatedAt = iso;
      old.snapshot = { ...old.snapshot, supersededBySnapshotGroupId: newGroupId };
      atomicWriteJson(artifactPath(old.id), old);
      changed.push(old);
    }
    return changed;
  }

  function addArtifact(taskId, versionId, input = {}) {
    const task = assertWritableTask(taskId);
    if (!isObj(input)) throw err('E_INVALID_ARG', 'addArtifact input 必须是对象');
    const version = getVersionRecord(task, versionId);
    const iso = nowIso();
    const a = makeArtifactShell(input, { taskId, versionId, version, nowIsoStr: iso });
    if (fileExists(artifactPath(a.id))) throw err('E_DUPLICATE_ID', `产物 id 已存在：${a.id}`, 409);
    validateNewArtifact(task, version, a);
    const superseded = [];
    if (a.method === 'snapshot' && a.snapshot && a.snapshot.snapshotGroupId) {
      const newLayout = (a.snapshot.layout === 'flat') ? 'flat' : 'collection';
      superseded.push(...supersedeOldSnapshotGroups(version, a.snapshot.snapshotGroupId, iso, newLayout));
    }
    // 先写 artifact 文件（事实源），再挂到 version / task
    atomicWriteJson(artifactPath(a.id), a);
    version.artifactIds.push(a.id);
    touchTask(task, iso);
    atomicWriteJson(taskPath(taskId), task);
    syncIndex({ task, artifacts: [a, ...superseded] });
    return deepClone(a);
  }

  function getArtifact(aid) {
    assertSafeId(aid, 'artifactId');
    const a = readArtifactRaw(aid);
    if (a) return a;
    if (isLegacyId(aid)) {
      for (const t of listLegacyEntries()) {
        const found = t.artifacts.find((x) => x.id === aid);
        if (found) return found;
      }
    }
    throw err('E_NOT_FOUND', `产物不存在：${aid}`, 404);
  }

  function listArtifacts(filter = {}) {
    let rows = [];
    if (fileExists(artifactsRoot)) {
      for (const name of readdirSync(artifactsRoot)) {
        if (!name.endsWith('.json')) continue;
        try {
          const a = readJsonFile(join(artifactsRoot, name));
          if (a) rows.push(a);
        } catch { /* 跳过坏文件，由显式读取报错 */ }
      }
    }
    if (filter.includeLegacy === true || filter.legacyOnly === true) {
      for (const t of listLegacyEntries()) rows.push(...t.artifacts);
    }
    if (filter.legacyOnly === true) rows = rows.filter((a) => a.legacy && a.legacy.isLegacy);
    if (filter.taskId) rows = rows.filter((a) => a.taskId === filter.taskId);
    if (filter.versionId) rows = rows.filter((a) => a.versionId === filter.versionId);
    if (filter.method) rows = rows.filter((a) => a.method === filter.method);
    if (filter.group) rows = rows.filter((a) => a.group === filter.group);
    if (filter.status) rows = rows.filter((a) => a.status === filter.status);
    if (filter.aiEnhanced != null) rows = rows.filter((a) => !!a.aiEnhanced === !!filter.aiEnhanced);
    if (filter.activeOnly === true) {
      rows = rows.filter((a) => a.status === 'done' && !a.retiredAt && !a.supersededAt);
    }
    rows.sort((x, y) => timeValue(x.createdAt) - timeValue(y.createdAt));
    return rows;
  }

  function updateArtifact(aid, patch = {}) {
    if (isLegacyId(aid)) {
      let legacyExists = false;
      try { const ga = getArtifact(aid); legacyExists = !!(ga && ga.legacy && ga.legacy.isLegacy); } catch { legacyExists = false; }
      if (legacyExists) throw err('E_LEGACY_READONLY', '旧产物是只读的', 409);
      throw err('E_NOT_FOUND', `产物不存在：${aid}`, 404);
    }
    const a = readArtifactRaw(aid);
    if (!a) throw err('E_NOT_FOUND', `产物不存在：${aid}`, 404);
    if (a.legacy && a.legacy.isLegacy) throw err('E_LEGACY_READONLY', '旧产物是只读的', 409);
    const task = assertWritableTask(a.taskId);
    if (ARTIFACT_READONLY_STATUSES.has(a.status)) {
      throw err('E_ARTIFACT_READONLY', `产物状态为 ${a.status}，只读保留，不能再修改`, 409);
    }
    if (!isObj(patch)) throw err('E_INVALID_ARG', 'patch 必须是对象');
    const iso = nowIso();
    const statusBefore = a.status;

    // 状态：只允许从非终态直接设定（供路由层标记）；已 done 的有效产物不可回退
    if ('status' in patch && patch.status !== undefined && patch.status !== a.status) {
      if (!ARTIFACT_STATUSES.includes(patch.status)) throw err('E_INVALID_ARG', `不支持的 Artifact 状态：${patch.status}`);
      if (a.status === 'done' && patch.status !== 'done') {
        throw err('E_ARTIFACT_IMMUTABLE', '已完成的产物不可回退状态（有效产物不可变；重跑请新 Version 或 AI 增强新产物）', 409);
      }
      a.status = patch.status;
      if (patch.status === 'done' && !a.finishedAt) a.finishedAt = patch.finishedAt ?? iso;
      if (['failed', 'canceled', 'interrupted'].includes(patch.status) && !a.finishedAt) a.finishedAt = patch.finishedAt ?? iso;
    }
    if ('finishedAt' in patch && patch.status !== 'done') a.finishedAt = patch.finishedAt ?? a.finishedAt;

    // 有效 done 产物：字节不可变
    if (statusBefore === 'done' && a.status === 'done') {
      for (const k of ['relPath', 'sha256', 'bytes', 'rpName']) {
        if (k in patch && patch[k] !== undefined && patch[k] !== a[k]) {
          throw err('E_ARTIFACT_IMMUTABLE', `已完成产物的 ${k} 不可覆盖（字节写后不可变）`, 409);
        }
      }
    }

    const simple = ['label', 'stage', 'relPath', 'internalDir', 'rpName', 'artifactName', 'sha256', 'bytes',
      'reportUrl', 'error', 'failures', 'pages', 'pageCount', 'layers', 'options', 'optionsHash',
      'artifactName', 'experimental', 'derivedFromArtifactId'];
    for (const k of simple) {
      if (!(k in patch)) continue;
      if (k === 'pages') {
        a.pages = Array.isArray(patch.pages) ? patch.pages.map(normPage) : [];
        if (!('pageCount' in patch)) a.pageCount = a.pages.length;
      } else if (k === 'pageCount') {
        if (Number.isFinite(patch.pageCount)) a.pageCount = patch.pageCount;
      } else if (k === 'layers') {
        if (isObj(patch.layers)) a.layers = { native: [], representative: [], runtime: [], uncovered: [], ...patch.layers };
      } else if (k === 'bytes') {
        if (patch.bytes == null || Number.isFinite(patch.bytes)) a.bytes = patch.bytes ?? null;
      } else if (k === 'derivedFromArtifactId') {
        if (patch.derivedFromArtifactId !== a.derivedFromArtifactId) throw err('E_INVALID_ARG', 'derivedFromArtifactId 不可修改');
      } else if (k === 'experimental') {
        a.experimental = patch.experimental === true;
      } else {
        a[k] = patch[k];
      }
    }
    if ('progress' in patch) a.progress = normProgress(patch.progress, a.progress);
    if ('snapshot' in patch && a.snapshot && isObj(patch.snapshot)) {
      // 只允许更新非身份字段；身份字段（snapshotGroupId/part/parts）不可改
      for (const k of ['selectedCandidateGroupIds', 'onlyTabs', 'rpVersionRequested', 'volumePolicy', 'stateCount', 'volumeWarnings']) {
        if (k in patch.snapshot) a.snapshot[k] = patch.snapshot[k];
      }
    }
    if (!('status' in patch) || patch.status === a.status) a.status = a.status || statusBefore;
    if (patch.aiEnhanced !== undefined && patch.aiEnhanced !== a.aiEnhanced) throw err('E_INVALID_ARG', 'aiEnhanced 不可修改');
    applyDowngradePatch(a, patch);
    a.updatedAt = iso;
    atomicWriteJson(artifactPath(aid), a);
    touchTask(task, iso);
    atomicWriteJson(taskPath(a.taskId), task);
    syncIndex({ task, artifacts: [a] });
    return deepClone(a);
  }

  function retireArtifact(aid) {
    const a = readArtifactRaw(aid);
    if (!a) {
      if (isLegacyId(aid)) throw err('E_LEGACY_READONLY', '旧产物是只读的，不可 retire', 409);
      throw err('E_NOT_FOUND', `产物不存在：${aid}`, 404);
    }
    if (a.legacy && a.legacy.isLegacy) throw err('E_LEGACY_READONLY', '旧产物是只读的，不可 retire', 409);
    const task = assertWritableTask(a.taskId);
    if (!a.aiEnhanced) throw err('E_NOT_ENHANCED', '只有 AI 增强产物可以 retire（回滚请切回原产物 chip）', 400);
    if (a.status === 'retired') return deepClone(a);
    if (a.status === 'superseded') throw err('E_ARTIFACT_READONLY', '已 superseded 的产物只读', 409);
    const iso = nowIso();
    a.status = 'retired';
    a.retiredAt = iso;
    a.updatedAt = iso;
    atomicWriteJson(artifactPath(aid), a);
    touchTask(task, iso);
    atomicWriteJson(taskPath(a.taskId), task);
    syncIndex({ task, artifacts: [a] });
    return deepClone(a);
  }

  /* ---------------- Job ---------------- */

  function makeJobShell(input, ctx) {
    const { iso } = ctx;
    const kind = input.kind ?? 'convert';
    if (!isValidJobKind(kind)) throw err('E_INVALID_ARG', `不支持的 Job kind：${kind}`);
    const id = input.id ? assertSafeId(input.id, 'jobId') : newJobId();
    const attempt = Number.isFinite(input.attempt) ? input.attempt : (ctx.attemptDefault ?? 1);
    return {
      schemaVersion: SCHEMA_VERSION,
      id,
      jobId: id,
      taskId: input.taskId,
      versionId: input.versionId ?? null,
      artifactId: input.artifactId ?? null,
      kind,
      method: input.method ?? (ctx.artifact ? ctx.artifact.method : null),
      status: 'queued',
      stage: input.stage ?? 'queued',
      progress: normProgress(input.progress),
      attempt: Math.max(1, attempt),
      retryOfJobId: input.retryOfJobId ?? null,
      canceled: false,
      canceledRequested: false,
      error: null,
      result: input.result ?? null,
      request: input.request ?? null,
      clientRequestId: input.clientRequestId ?? null,
      logsRef: input.logsRef ?? null,
      createdAt: iso,
      updatedAt: iso,
      startedAt: null,
      finishedAt: null,
    };
  }

  function indexArtifactAttempts(artifact, jobId, entry) {
    if (!artifact) return;
    if (!Array.isArray(artifact.attempts)) artifact.attempts = [];
    let found = artifact.attempts.find((x) => x.jobId === jobId);
    if (!found) {
      found = { jobId, attempt: entry.attempt ?? 1, status: entry.status ?? 'queued', startedAt: null, finishedAt: null };
      artifact.attempts.push(found);
    }
    for (const k of ['attempt', 'status', 'startedAt', 'finishedAt', 'error']) {
      if (k in entry && entry[k] !== undefined) found[k] = entry[k];
    }
  }

  function activeJobOfArtifact(artifactId) {
    if (!artifactId) return null;
    const idx = loadIndex();
    const ids = Object.keys(idx.jobs || {}).filter((jid) => idx.jobs[jid] && idx.jobs[jid].artifactId === artifactId);
    for (const jid of ids) {
      const j = readJobRaw(jid);
      if (j && ACTIVE_JOB_STATUSES.has(j.status)) return j;
    }
    return null;
  }

  function createJob(input = {}) {
    if (!isObj(input)) throw err('E_INVALID_ARG', 'createJob input 必须是对象');
    const clientRequestId = input.clientRequestId ?? null;
    const payload = omitClientRequestId(input);
    return withIdempotency('createJob', clientRequestId, payload, () => {
      const taskId = input.taskId;
      if (!taskId) throw err('E_INVALID_ARG', 'createJob 需要 taskId');
      const task = assertWritableTask(taskId);
      let version = null;
      let artifact = null;
      if (input.versionId) version = getVersionRecord(task, input.versionId);
      if (input.artifactId) {
        const found = findArtifactInTask(task, input.artifactId);
        if (!found || !found.artifact) throw err('E_NOT_FOUND', `产物不存在：${input.artifactId}`, 404);
        artifact = found.artifact;
        if (artifact.taskId !== taskId) throw err('E_INVALID_ARG', '产物不属于该任务');
        if (input.versionId && artifact.versionId !== input.versionId) throw err('E_INVALID_ARG', '产物不属于该版本');
        if (!version) version = found.version;
        if (!input.versionId) {
          // 允许只传 artifactId：versionId 由产物推出
        }
        if (artifact.legacy && artifact.legacy.isLegacy) throw err('E_LEGACY_READONLY', '旧产物只读，不可建 Job', 409);
        if (ARTIFACT_READONLY_STATUSES.has(artifact.status) || artifact.status === 'done') {
          throw err('E_ARTIFACT_IMMUTABLE', `产物已是 ${artifact.status}，不可再建 Job（重跑请新 Version 或新产物）`, 409);
        }
        const active = activeJobOfArtifact(artifact.id);
        if (active) throw err('E_JOB_ALREADY_ACTIVE', `该产物已有进行中的 Job：${active.id}`, 409);
      }
      const attemptDefault = artifact ? (artifact.attempts || []).reduce((m, x) => Math.max(m, Number(x.attempt) || 0), 0) + 1 : 1;
      const iso = nowIso();
      const job = makeJobShell({
        ...input,
        taskId,
        versionId: version ? version.id : null,
        artifactId: artifact ? artifact.id : (input.artifactId ?? null),
      }, { iso, artifact, attemptDefault });
      if (fileExists(jobPath(job.id))) throw err('E_DUPLICATE_ID', `Job id 已存在：${job.id}`, 409);

      const writes = [];
      try {
        if (artifact) {
          artifact.status = 'queued';
          artifact.stage = job.stage;
          artifact.progress = { ...job.progress };
          artifact.error = null;
          artifact.finishedAt = null;
          artifact.updatedAt = iso;
          indexArtifactAttempts(artifact, job.id, { attempt: job.attempt, status: 'queued', startedAt: null, finishedAt: null });
          atomicWriteJson(artifactPath(artifact.id), artifact);
          writes.push(artifactPath(artifact.id));
        }
        task.jobIds.push(job.id);
        if (version) {
          if (!Array.isArray(version.jobIds)) version.jobIds = [];
          version.jobIds.push(job.id);
        }
        recomputeTaskStatusInto(task, artifact ? [artifact] : [], [job]);
        touchTask(task, iso);
        atomicWriteJson(jobPath(job.id), job);
        writes.push(jobPath(job.id));
        atomicWriteJson(taskPath(taskId), task);
      } catch (e) {
        for (const p of writes) { try { unlinkSync(p); } catch { /* ignore */ } }
        throw e;
      }
      syncIndex({ task, artifacts: artifact ? [artifact] : [], jobs: [job] });
      return deepClone(job);
    });
  }

  function getJob(jobId) {
    assertSafeId(jobId, 'jobId');
    const j = readJobRaw(jobId);
    if (!j) throw err('E_NOT_FOUND', `Job 不存在：${jobId}`, 404);
    return j;
  }

  function listJobs(filter = {}) {
    let rows = [];
    if (fileExists(jobsRoot)) {
      for (const name of readdirSync(jobsRoot)) {
        if (!name.endsWith('.json')) continue;
        try {
          const j = readJsonFile(join(jobsRoot, name));
          if (j) rows.push(j);
        } catch { /* ignore broken file here; getJob will throw */ }
      }
    }
    if (filter.taskId) rows = rows.filter((j) => j.taskId === filter.taskId);
    if (filter.versionId) rows = rows.filter((j) => j.versionId === filter.versionId);
    if (filter.artifactId) rows = rows.filter((j) => j.artifactId === filter.artifactId);
    if (filter.kind) rows = rows.filter((j) => j.kind === filter.kind);
    if (filter.status) rows = rows.filter((j) => j.status === filter.status);
    if (filter.activeOnly === true) rows = rows.filter((j) => ACTIVE_JOB_STATUSES.has(j.status));
    rows.sort((a, b) => timeValue(a.createdAt) - timeValue(b.createdAt));
    return rows;
  }

  function transitionJob(jobId, to, patch = {}) {
    assertSafeId(jobId, 'jobId');
    const job = readJobRaw(jobId);
    if (!job) throw err('E_NOT_FOUND', `Job 不存在：${jobId}`, 404);
    if (!JOB_STATUSES.includes(to)) throw err('E_INVALID_ARG', `不支持的 Job 状态：${to}`);
    if (!isObj(patch)) throw err('E_INVALID_ARG', 'patch 必须是对象');
    const from = job.status;
    if (to !== from && !(JOB_TRANSITIONS[from] || []).includes(to)) {
      throw err('E_INVALID_TRANSITION', `非法状态迁移：${from} → ${to}`, 409, `允许：${(JOB_TRANSITIONS[from] || ['无']).join('、')}`);
    }
    const task = readRealTaskRecord(job.taskId);
    if (task.legacy && task.legacy.isLegacy) throw err('E_LEGACY_READONLY', '旧任务只读', 409);
    if (task.deletedAt) throw err('E_TASK_DELETED', '任务已软删（在回收站），不能推进其 Job', 409);
    const iso = nowIso();

    let artifact = job.artifactId ? readArtifactRaw(job.artifactId) : null;
    if (artifact && artifact.legacy && artifact.legacy.isLegacy) throw err('E_LEGACY_READONLY', '旧产物只读', 409);

    // 1) job 字段
    if (to !== from) {
      job.status = to;
      if (to === 'running' && !job.startedAt) job.startedAt = patch.startedAt ?? iso;
      if (['done', 'failed', 'canceled', 'interrupted'].includes(to)) {
        job.finishedAt = patch.finishedAt ?? iso;
      }
      if (to === 'canceled') { job.canceled = true; job.canceledRequested = true; }
      if (to === 'done' && patch.error === undefined) job.error = null;
    }
    for (const k of ['stage', 'result', 'logsRef', 'error']) {
      if (k in patch && patch[k] !== undefined) job[k] = patch[k];
    }
    if ('progress' in patch && patch.progress !== undefined) job.progress = normProgress(patch.progress, job.progress);
    if ('canceled' in patch && to !== 'canceled') {
      job.canceled = !!patch.canceled;
      job.canceledRequested = !!patch.canceled;
    }
    job.updatedAt = iso;

    // 2) artifact 同步（只读产物保持 superseded/retired；其 attempt 记录仍更新）
    let artifactWrites = null;
    if (artifact) {
      const readOnly = ARTIFACT_READONLY_STATUSES.has(artifact.status);
      indexArtifactAttempts(artifact, job.id, {
        attempt: job.attempt,
        status: to,
        startedAt: job.startedAt ?? null,
        finishedAt: job.finishedAt ?? null,
        error: to === 'failed' || to === 'canceled' || to === 'interrupted' ? job.error ?? null : undefined,
      });
      if (!readOnly) {
        // patch.artifact 仅在非 done 时允许写入（done 时字节不可变，只允许 pages/layers/reportUrl 等 non-byte 字段）
        if (isObj(patch.artifact)) {
          const allowed = ['relPath', 'internalDir', 'rpName', 'artifactName', 'sha256', 'bytes', 'rpVersionUsed', 'rpVersionRequested',
            'downgraded', 'downgrade', 'downgradeMessage', 'pages', 'pageCount', 'layers', 'reportUrl', 'failures',
            'error', 'stage', 'snapshot', 'pageCount', 'finishedAt', 'optionsHash', 'options', 'experimental', 'label', 'progress',
            'interactionSummary', 'warnings'];
          for (const k of allowed) {
            if (!(k in patch.artifact)) continue;
            if (k === 'pages') artifact.pages = Array.isArray(patch.artifact.pages) ? patch.artifact.pages.map(normPage) : artifact.pages;
            else if (k === 'pageCount') { if (Number.isFinite(patch.artifact.pageCount)) artifact.pageCount = patch.artifact.pageCount; }
            else if (k === 'layers') { if (isObj(patch.artifact.layers)) artifact.layers = { native: [], representative: [], runtime: [], uncovered: [], ...patch.artifact.layers }; }
            else if (k === 'progress') artifact.progress = normProgress(patch.artifact.progress, artifact.progress);
            else if (k === 'snapshot') {
              // 快照身份字段（分组、选项、分卷号、选择集）不可改；
              // 但采集完成后，实际成功的画面与失败的画面必须能写回，才能不丢失败信息。
              if (isObj(patch.artifact.snapshot) && isObj(artifact.snapshot)) {
                for (const sk of ['stateLabels', 'stateCount', 'partStateIds', 'failedStates', 'warnings']) {
                  if (sk in patch.artifact.snapshot) artifact.snapshot[sk] = patch.artifact.snapshot[sk];
                }
              }
            }
            else if (k === 'relPath' || k === 'internalDir' || k === 'rpName' || k === 'artifactName' || k === 'sha256' || k === 'bytes') {
              if (artifact.status === 'done') {
                const cur = artifact[k];
                const nxt = patch.artifact[k];
                if (cur !== nxt && cur != null) throw err('E_ARTIFACT_IMMUTABLE', `已完成产物的 ${k} 不可覆盖`, 409);
              }
              artifact[k] = patch.artifact[k] ?? null;
              if (k === 'bytes' && artifact.bytes == null) artifact.bytes = null;
            } else {
              artifact[k] = patch.artifact[k] ?? null;
            }
          }
          if ('pages' in patch.artifact && !('pageCount' in patch.artifact)) artifact.pageCount = artifact.pages.length;
          applyDowngradePatch(artifact, patch.artifact);
        }
        if (to !== from || ['stage', 'progress'].some((k) => k in patch)) {
          if (to !== 'done' || artifact.status !== 'done') {
            // status 同步（queued→running→done/failed/canceled/interrupted）
          }
          artifact.status = to;
          artifact.stage = job.stage;
          artifact.progress = { ...job.progress };
          if (to === 'done') { artifact.error = null; artifact.finishedAt = job.finishedAt; }
          if (to === 'failed' || to === 'canceled' || to === 'interrupted') {
            artifact.error = job.error ?? null;
            artifact.finishedAt = job.finishedAt;
          }
          artifact.updatedAt = iso;
        }
      } else {
        artifact.updatedAt = iso;
      }
      atomicWriteJson(artifactPath(artifact.id), artifact);
      artifactWrites = [artifact];
    }

    // 3) task 聚合
    const jobsForTask = [];
    for (const jid of (task.jobIds || [])) {
      if (jid === job.id) { jobsForTask.push(job); continue; }
      const j = readJobRaw(jid);
      if (j) jobsForTask.push(j);
    }
    recomputeTaskStatusInto(task, artifactWrites || [], [job]);
    touchTask(task, iso);

    atomicWriteJson(jobPath(job.id), job);
    atomicWriteJson(taskPath(task.id), task);
    syncIndex({ task, artifacts: artifactWrites || [], jobs: [job] });
    return deepClone(job);
  }

  function updateJob(jobId, patch = {}) {
    assertSafeId(jobId, 'jobId');
    const job = readJobRaw(jobId);
    if (!job) throw err('E_NOT_FOUND', `Job 不存在：${jobId}`, 404);
    if (!isObj(patch)) throw err('E_INVALID_ARG', 'patch 必须是对象');
    if ('status' in patch && patch.status !== undefined && patch.status !== job.status) {
      return transitionJob(jobId, patch.status, patch);
    }
    const task = readRealTaskRecord(job.taskId);
    if (task.legacy && task.legacy.isLegacy) throw err('E_LEGACY_READONLY', '旧任务只读', 409);
    if (task.deletedAt) throw err('E_TASK_DELETED', '任务已软删（在回收站），不能修改其 Job', 409);
    const iso = nowIso();
    for (const k of ['stage', 'result', 'logsRef', 'error', 'request']) {
      if (k in patch && patch[k] !== undefined) job[k] = patch[k];
    }
    if ('progress' in patch && patch.progress !== undefined) job.progress = normProgress(patch.progress, job.progress);
    let artifact = job.artifactId ? readArtifactRaw(job.artifactId) : null;
    let artifactChanged = null;
    if (artifact && !ARTIFACT_READONLY_STATUSES.has(artifact.status) && ACTIVE_JOB_STATUSES.has(job.status)) {
      if ('stage' in patch && patch.stage !== undefined) artifact.stage = patch.stage;
      if ('progress' in patch && patch.progress !== undefined) artifact.progress = { ...job.progress };
      artifact.updatedAt = iso;
      atomicWriteJson(artifactPath(artifact.id), artifact);
      artifactChanged = artifact;
    }
    job.updatedAt = iso;
    atomicWriteJson(jobPath(job.id), job);
    touchTask(task, iso);
    atomicWriteJson(taskPath(task.id), task);
    syncIndex({ task, artifacts: artifactChanged ? [artifactChanged] : [], jobs: [job] });
    return deepClone(job);
  }

  function cancelJob(jobId) {
    assertSafeId(jobId, 'jobId');
    const job = readJobRaw(jobId);
    if (!job) throw err('E_NOT_FOUND', `Job 不存在：${jobId}`, 404);
    if (job.status === 'queued') {
      return transitionJob(jobId, 'canceled');
    }
    if (job.status === 'running') {
      if (!job.canceledRequested || !job.canceled) {
        job.canceledRequested = true;
        job.canceled = true;
        job.updatedAt = nowIso();
        atomicWriteJson(jobPath(job.id), job);
        syncIndex({ jobs: [job] });
      }
      return deepClone(job);
    }
    throw err('E_JOB_NOT_CANCELABLE', `Job 已是 ${job.status}，不能取消`, 409);
  }

  function retryJob(jobId, opts = {}) {
    assertSafeId(jobId, 'jobId');
    if (!isObj(opts)) throw err('E_INVALID_ARG', 'retryJob opts 必须是对象');
    const clientRequestId = opts.clientRequestId ?? null;
    const payload = { jobId, request: opts.request ?? undefined };
    return withIdempotency('retryJob', clientRequestId, payload, () => {
      const old = readJobRaw(jobId);
      if (!old) throw err('E_NOT_FOUND', `Job 不存在：${jobId}`, 404);
      if (old.kind === 'ai-draft') {
        throw err('E_USE_DRAFT_VERSIONS', 'AI 生成（ai-draft）失败请用 POST …/ai-drafts/:draftId/versions 新提示词重新生成，不走 retry', 400);
      }
      const task = assertWritableTask(old.taskId);
      if (!['failed', 'canceled', 'interrupted'].includes(old.status)) {
        throw err('E_JOB_NOT_RETRYABLE', `Job 状态为 ${old.status}，不可重试（仅 failed/canceled/interrupted 可重试）`, 409);
      }
      let artifact = old.artifactId ? readArtifactRaw(old.artifactId) : null;
      if (artifact && artifact.legacy && artifact.legacy.isLegacy) throw err('E_LEGACY_READONLY', '旧产物只读，不可重试', 409);
      if (artifact && ARTIFACT_READONLY_STATUSES.has(artifact.status)) {
        throw err('E_ARTIFACT_READONLY', `产物已 ${artifact.status}，不可重试`, 409);
      }
      if (artifact && artifact.status === 'done') {
        throw err('E_JOB_NOT_RETRYABLE', '该产物已完成（有效 done 产物不可覆盖/重试）；重跑请生成新 Version 或新产物', 409);
      }
      // 同一产物已有进行中的 Job → 复用，不重复入队
      const active = artifact ? activeJobOfArtifact(artifact.id) : null;
      if (active) return deepClone(active);

      const iso = nowIso();
      const newId = opts.id && typeof opts.id === 'string' ? assertSafeId(opts.id, 'jobId') : newJobId();
      if (fileExists(jobPath(newId))) throw err('E_DUPLICATE_ID', `Job id 已存在：${newId}`, 409);
      const job = makeJobShell({
        id: newId,
        taskId: old.taskId,
        versionId: old.versionId ?? null,
        artifactId: old.artifactId ?? null,
        kind: old.kind,
        method: old.method ?? null,
        stage: 'queued',
        progress: { completed: 0, total: 0, label: '', detail: '' },
        attempt: (Number(old.attempt) || 1) + 1,
        retryOfJobId: old.id,
        request: opts.request !== undefined ? opts.request : (old.request ?? null),
        clientRequestId: clientRequestId ?? null,
      }, { iso, attemptDefault: (Number(old.attempt) || 1) + 1 });

      const writes = [];
      try {
        if (artifact) {
          artifact.status = 'queued';
          artifact.stage = 'queued';
          artifact.progress = { completed: 0, total: 0, label: '', detail: '' };
          artifact.error = null;
          artifact.finishedAt = null;
          artifact.updatedAt = iso;
          indexArtifactAttempts(artifact, job.id, { attempt: job.attempt, status: 'queued', startedAt: null, finishedAt: null });
          // 旧 attempt 记录保持其终态（已由 transition 写入）；确保存在
          if (!artifact.attempts.some((x) => x.jobId === old.id)) {
            indexArtifactAttempts(artifact, old.id, { attempt: old.attempt, status: old.status, startedAt: old.startedAt ?? null, finishedAt: old.finishedAt ?? null });
          }
          atomicWriteJson(artifactPath(artifact.id), artifact);
          writes.push(artifactPath(artifact.id));
        }
        task.jobIds.push(job.id);
        const version = (task.versions || []).find((v) => v.id === job.versionId);
        if (version) { if (!Array.isArray(version.jobIds)) version.jobIds = []; version.jobIds.push(job.id); }
        recomputeTaskStatusInto(task, artifact ? [artifact] : [], [job]);
        touchTask(task, iso);
        if (!fileExists(jobPath(job.id))) {
          atomicWriteJson(jobPath(job.id), job);
          writes.push(jobPath(job.id));
        }
        atomicWriteJson(taskPath(task.id), task);
      } catch (e) {
        for (const p of writes) { try { unlinkSync(p); } catch { /* ignore */ } }
        throw e;
      }
      syncIndex({ task, artifacts: artifact ? [artifact] : [], jobs: [job] });
      return deepClone(job);
    });
  }

  /* ---------------- 任务状态聚合 ---------------- */

  function recomputeTaskStatusInto(task, _artifacts = [], jobsOverride = []) {
    if (task.deletedAt) { task.status = 'deleted'; return task.status; }
    const override = new Map((jobsOverride || []).filter(Boolean).map((j) => [j.id, j]));
    let jobs;
    try {
      jobs = (task.jobIds || []).map((jid) => override.get(jid) || readJobRaw(jid)).filter(Boolean);
    } catch { jobs = [...override.values()]; }
    let st;
    if (jobs.some((j) => j.status === 'running')) st = 'running';
    else if (jobs.some((j) => j.status === 'queued')) st = 'queued';
    else if (!jobs.length) st = task.status || 'idle';
    else {
      let latest = jobs[0];
      for (const j of jobs) if (timeValue(j.updatedAt || j.createdAt) >= timeValue(latest.updatedAt || latest.createdAt)) latest = j;
      st = latest.status;
    }
    task.status = st;
    return st;
  }

  function recomputeTaskStatus(taskId) {
    const task = assertWritableTask(taskId);
    recomputeTaskStatusInto(task);
    touchTask(task);
    atomicWriteJson(taskPath(taskId), task);
    syncIndex({ task });
    return deepClone(task);
  }

  /* ---------------- 重启恢复 ---------------- */

  function recoverJobs() {
    const interrupted = [];
    const queued = [];
    const iso = nowIso();
    let jobs = [];
    if (fileExists(jobsRoot)) {
      for (const name of readdirSync(jobsRoot)) {
        if (!name.endsWith('.json')) continue;
        const j = readJsonFile(join(jobsRoot, name));
        if (j) jobs.push(j);
      }
    }
    const touchedTasks = new Map();
    for (const job of jobs) {
      if (job.status === 'queued') {
        queued.push(job.id);
        if (job.canceledRequested) {
          // 极端情况：排队期间已请求取消但尚未落终态 → 直接 canceled
          const j2 = transitionJob(job.id, 'canceled');
          void j2;
          continue;
        }
        continue;
      }
      if (job.status !== 'running') continue;
      // running → interrupted
      const error = job.error || { code: 'E_INTERRUPTED', message: '服务重启导致任务中断（未自动重跑）；可点重试' };
      const updated = transitionJob(job.id, 'interrupted', { error, finishedAt: iso });
      void updated;
      interrupted.push(job.id);
      touchedTasks.set(job.taskId, true);
    }
    // 兜底：artifact 仍显示 running/queued 但已无 active job 的（例如上次写入半途）→ interrupted
    if (fileExists(artifactsRoot)) {
      for (const name of readdirSync(artifactsRoot)) {
        if (!name.endsWith('.json')) continue;
        let a;
        try { a = readJsonFile(join(artifactsRoot, name)); } catch { continue; }
        if (!a || !ACTIVE_JOB_STATUSES.has(a.status)) continue;
        if (a.taskId && isLegacyId(a.taskId)) continue;
        try {
          if (activeJobOfArtifact(a.id)) continue;
          a.status = 'interrupted';
          a.updatedAt = iso;
          a.finishedAt = iso;
          a.error = a.error || { code: 'E_INTERRUPTED', message: '服务重启导致任务中断（未自动重跑）；可点重试' };
          atomicWriteJson(artifactPath(a.id), a);
          touchedTasks.set(a.taskId, true);
        } catch { /* ignore */ }
      }
    }
    for (const taskId of touchedTasks.keys()) {
      try {
        const task = loadRealTaskOrNull(taskId);
        if (task) recomputeTaskStatusInto(task);
      } catch { /* ignore */ }
    }
    return { interrupted, queued };
  }

  /* ---------------- 旧任务只读适配 ---------------- */

  function legacyHistoryTasks() {
    const histPath = join(dataDir, 'history.json');
    let list = [];
    try {
      const data = readJsonFile(histPath);
      if (Array.isArray(data)) list = data;
    } catch { list = []; }
    const out = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i += 1) {
      const rec = list[i];
      if (!rec || typeof rec !== 'object') continue;
      if (rec.mirrorOfTaskId) continue; // 新任务写的兼容镜像，跳过防重复
      const rid = String(rec.id || rec.jobId || `h${i}`);
      const taskId = 'legacy-h-' + sha256Hex(`history:${rid}:${i}`).slice(0, 12);
      if (seen.has(taskId)) continue;
      seen.add(taskId);
      const aid = 'legacy-ha-' + sha256Hex(`history-a:${rid}:${i}`).slice(0, 12);
      const originalKind = rec.kind === 'prompt' ? 'ai' : 'html';
      const legacyLabel = rec.kind === 'prompt' ? '旧版 AI 转换' : '旧版转换';
      const status = mapLegacyStatus(rec);
      const rpName = typeof rec.rpName === 'string' && rec.rpName ? basename(rec.rpName) : null;
      const rpPath = rpName && outDir ? join(outDir, rpName) : null;
      const htmlName = typeof rec.htmlName === 'string' && rec.htmlName ? basename(rec.htmlName) : null;
      const htmlPath = htmlName && outDir ? join(outDir, htmlName) : null;
      const rpExists = rpPath ? fileExists(rpPath) : false;
      const htmlExists = htmlPath ? fileExists(htmlPath) : false;
      const pageCount = Number.isFinite(rec.pages) ? rec.pages : (Number.isFinite(rec.pageCount) ? rec.pageCount : 0);
      const createdAt = rec.time || rec.createdAt || null;
      const pages = [];
      for (let k = 0; k < pageCount; k += 1) {
        pages.push({ index: k + 1, name: '', title: '', sig: null, shotUrl: null, hasStructure: false, initialPanelState: {}, snapshotPage: null });
      }
      const artifact = {
        schemaVersion: SCHEMA_VERSION,
        id: aid,
        taskId,
        versionId: 'v1',
        method: 'full',
        group: 'native',
        label: legacyLabel,
        status,
        stage: '',
        progress: { completed: 0, total: 0, label: '', detail: '' },
        relPath: rpName,
        internalDir: null,
        rpName,
        artifactName: rpName ? rpName.replace(/\.rp$/i, '') : null,
        sha256: rpExists ? sha256FileOrNull(rpPath) : null,
        bytes: rpExists ? fileBytes(rpPath) : null,
        rpVersionRequested: null,
        rpVersionUsed: rec.rpVersionUsed ?? null,
        downgraded: false,
        downgrade: null,
        downgradeMessage: rec.rpWarning || '',
        aiEnhanced: false,
        derivedFromArtifactId: null,
        legacy: {
          isLegacy: true,
          source: 'history',
          originalKind,
          label: legacyLabel,
          legacyId: rid,
          preview: rec.preview || null,
          rpMissing: rpName ? !rpExists : true,
        },
        snapshot: null,
        pages,
        pageCount,
        layers: { native: [], representative: [], runtime: [], uncovered: [] },
        reportUrl: null,
        failures: [],
        error: status === 'failed' ? { code: null, message: rec.error || rec.err || '旧任务失败' } : null,
        attempts: [],
        optionsHash: null,
        options: null,
        experimental: false,
        hasStructure: false,
        createdAt,
        updatedAt: rec.time || createdAt,
        finishedAt: status === 'done' ? createdAt : null,
        retiredAt: null,
        supersededAt: null,
      };
      const version = {
        id: 'v1',
        n: 1,
        taskId,
        label: 'v1',
        status: 'legacy',
        source: {
          htmlName,
          htmlPath: htmlExists ? htmlPath : null,
          sha256: htmlExists ? sha256FileOrNull(htmlPath) : null,
          bytes: htmlExists ? fileBytes(htmlPath) : null,
          encoding: null,
          derivedPath: null,
          previewKey: null,
          previewUrl: null,
          initialPageName: null,
          origin: 'legacy',
          sourceMissing: !htmlExists,
        },
        createdAt,
        artifactIds: [aid],
        jobIds: [],
        optionsHash: null,
        origin: 'legacy',
        rpVersionRequested: null,
      };
      const title = String(rec.title || rec.source || '旧版任务').slice(0, 80) || '旧版任务';
      const task = {
        schemaVersion: SCHEMA_VERSION,
        id: taskId,
        kind: rec.kind === 'prompt' ? 'ai' : 'web',
        subkind: null,
        title,
        name: title,
        experimental: false,
        status,
        createdAt,
        updatedAt: rec.time || createdAt,
        currentVersionId: 'v1',
        viewedVersionId: 'v1',
        versions: [version],
        jobIds: [],
        origin: { type: 'legacy-history', legacyId: rid },
        legacy: { isLegacy: true, source: 'history', readOnly: true, legacyId: rid },
        deletedAt: null,
      };
      out.push({ ...task, artifacts: [artifact], jobs: [], activeJobIds: [] });
    }
    return out;
  }

  function mapLegacyStatus(rec) {
    const raw = String(rec.status || rec.state || '').toLowerCase();
    if (raw === 'done' || raw === 'success' || raw === 'ok') return 'done';
    if (raw === 'failed' || raw === 'error') return 'failed';
    if (raw === 'canceled' || raw === 'cancelled') return 'canceled';
    if (raw === 'running' || raw === 'queued' || raw === 'pending') return 'interrupted';
    if (raw === '') return rec.rpName ? 'done' : 'interrupted';
    return rec.rpName ? 'done' : 'interrupted';
  }

  function legacySceneTasks() {
    const root = join(dataDir, 'scene-work');
    if (!fileExists(root)) return [];
    let entries = [];
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const workId = ent.name;
      const dir = join(root, workId);
      const metaPath = join(dir, 'meta.json');
      let meta = {};
      try { meta = readJsonFile(metaPath) || {}; } catch { meta = {}; }
      const sourcePath = join(dir, 'source.html');
      const sourceExists = fileExists(sourcePath);
      let resultFiles = [];
      try { resultFiles = readdirSync(dir).filter((f) => /^result-.*\.json$/.test(f)).sort(); } catch { /* ignore */ }
      const outputs = [];
      for (const rf of resultFiles) {
        let parsed = null;
        try { parsed = readJsonFile(join(dir, rf)); } catch { parsed = null; }
        if (parsed && Array.isArray(parsed.outputs)) {
          parsed.outputs.forEach((o, idx) => { if (o && typeof o === 'object') outputs.push({ ...o, _idx: idx }); });
        }
      }
      const taskId = 'legacy-s-' + String(workId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
      const createdAt = meta.createdAt || (resultFiles[0] ? null : null);
      const artifacts = outputs.map((o, i) => {
        const part = Number.isFinite(o.part) && o.part >= 1 ? o.part : (i + 1);
        const parts = Number.isFinite(o.parts) && o.parts >= part ? o.parts : Math.max(outputs.length, part);
        const rpName = o.rpName ? basename(String(o.rpName)) : null;
        const rpPath = rpName && outDir ? join(outDir, rpName) : null;
        const rpExists = rpPath ? fileExists(rpPath) : false;
        const pageCount = Number.isFinite(o.pageCount) ? o.pageCount : 0;
        const pages = [];
        for (let k = 0; k < pageCount; k += 1) {
          pages.push({ index: k + 1, name: '', title: '', sig: null, shotUrl: null, hasStructure: false, initialPanelState: {}, snapshotPage: null });
        }
        return {
          schemaVersion: SCHEMA_VERSION,
          id: 'legacy-sa-' + sha256Hex(`${workId}:${part}:${i}`).slice(0, 12),
          taskId,
          versionId: 'v1',
          method: 'snapshot',
          group: 'native',
          label: '实验·多页结构快照',
          status: 'done',
          stage: '',
          progress: { completed: 0, total: 0, label: '', detail: '' },
          relPath: rpName,
          internalDir: null,
          rpName,
          artifactName: o.previewName ? String(o.previewName) : (rpName ? rpName.replace(/\.rp$/i, '') : null),
          sha256: rpExists ? sha256FileOrNull(rpPath) : null,
          bytes: rpExists ? fileBytes(rpPath) : null,
          rpVersionRequested: null,
          rpVersionUsed: o.rpVersionUsed ?? null,
          downgraded: false,
          downgrade: null,
          downgradeMessage: o.rpWarning || '',
          aiEnhanced: false,
          derivedFromArtifactId: null,
          legacy: {
            isLegacy: true,
            source: 'scene',
            originalKind: 'scene',
            label: '实验·多页结构快照',
            legacyId: workId,
            rpMissing: rpName ? !rpExists : true,
          },
          snapshot: {
            snapshotGroupId: 'legacy-scene:' + workId,
            selectedCandidateGroupIds: null,
            part,
            parts,
            onlyTabs: false,
            rpVersionRequested: null,
            volumePolicy: null,
            stateCount: o.scenarioCount ?? null,
            volumeWarnings: [],
            supersededBySnapshotGroupId: null,
          },
          pages,
          pageCount,
          layers: { native: [], representative: [], runtime: [], uncovered: [] },
          reportUrl: null,
          failures: [],
          error: null,
          attempts: [],
          optionsHash: null,
          options: null,
          experimental: true,
          hasStructure: false,
          createdAt,
          updatedAt: createdAt,
          finishedAt: createdAt,
          retiredAt: null,
          supersededAt: null,
        };
      });
      const title = String(meta.title || meta.baseName || workId).slice(0, 80) || workId;
      const version = {
        id: 'v1',
        n: 1,
        taskId,
        label: 'v1',
        status: 'legacy',
        source: {
          htmlName: 'source.html',
          htmlPath: sourceExists ? sourcePath : null,
          sha256: sourceExists ? sha256FileOrNull(sourcePath) : null,
          bytes: sourceExists ? fileBytes(sourcePath) : null,
          encoding: null,
          derivedPath: null,
          previewKey: null,
          previewUrl: null,
          initialPageName: null,
          origin: 'legacy',
          sourceMissing: !sourceExists,
        },
        createdAt,
        artifactIds: artifacts.map((a) => a.id),
        jobIds: [],
        optionsHash: null,
        origin: 'legacy',
        rpVersionRequested: null,
      };
      const task = {
        schemaVersion: SCHEMA_VERSION,
        id: taskId,
        kind: 'web',
        subkind: null,
        title,
        name: title,
        experimental: true,
        status: artifacts.length ? 'done' : 'interrupted',
        createdAt,
        updatedAt: createdAt,
        currentVersionId: 'v1',
        viewedVersionId: 'v1',
        versions: [version],
        jobIds: [],
        origin: { type: 'legacy-scene', legacyId: workId },
        legacy: { isLegacy: true, source: 'scene', readOnly: true, legacyId: workId },
        deletedAt: null,
      };
      out.push({ ...task, artifacts, jobs: [], activeJobIds: [] });
    }
    return out;
  }

  function listLegacyEntries() {
    let history = [];
    let scene = [];
    try { history = legacyHistoryTasks(); } catch { history = []; }
    try { scene = legacySceneTasks(); } catch { scene = []; }
    const seen = new Set();
    const out = [];
    for (const t of [...history, ...scene]) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
    }
    return out;
  }

  function getLegacyTask(id) {
    for (const t of listLegacyEntries()) if (t.id === id) return t;
    throw err('E_NOT_FOUND', `旧任务不存在：${id}`, 404);
  }

  /* ---------------- 返回 store 对象 ---------------- */

  // 初始化：确保索引存在（损坏则重建）
  try { loadIndex(); } catch { /* 初始化失败交由首次访问再报错 */ }

  return {
    dataDir,
    outDir,
    // task
    createTask,
    getTask,
    listTasks,
    updateTask,
    deleteTask,
    restoreTask,
    recomputeTaskStatus,
    // version
    getVersion,
    addVersion,
    // artifact
    addArtifact,
    getArtifact,
    listArtifacts,
    updateArtifact,
    retireArtifact,
    // job
    createJob,
    getJob,
    listJobs,
    updateJob,
    transitionJob,
    cancelJob,
    retryJob,
    recoverJobs,
    // legacy (read-only)
    listLegacyEntries,
    getLegacyTask,
    // index / idempotency
    rebuildIndex,
    findIdempotent,
    pruneExpiredIdempotency,
  };

  /* ---------------- createTask（闭包内定义，使用上面函数） ---------------- */

  function createTask(input = {}) {
    if (!isObj(input)) throw err('E_INVALID_ARG', 'createTask input 必须是对象');
    const clientRequestId = input.clientRequestId ?? null;
    const payload = omitClientRequestId(input);
    return withIdempotency('createTask', clientRequestId, payload, () => {
      const taskId = input.id ? validateTaskId(String(input.id)) : newTaskId();
      const idx = loadIndex();
      if (idx.tasks[taskId]) throw err('E_DUPLICATE_ID', `任务 id 已存在：${taskId}`, 409);
      const lower = taskId.toLowerCase();
      for (const k of Object.keys(idx.tasks)) {
        if (k.toLowerCase() === lower) throw err('E_DUPLICATE_ID', `任务 id 大小写冲突：${taskId}`, 409);
      }
      const kind = input.kind ?? 'web';
      if (!TASK_KINDS.includes(kind)) throw err('E_INVALID_ARG', `不支持的 Task kind：${kind}`);
      const iso = nowIso();
      const title = String(input.title ?? input.name ?? '未命名任务');
      const method = input.method ?? input.artifact?.method ?? 'full';
      const versionId = 'v1';
      const source = normSource(input.source, input.versionOrigin ?? (kind === 'ai' ? 'ai-draft' : 'upload'));
      const rpVersionRequested = input.rpVersionRequested ?? input.rpVersion ?? null;
      const version = {
        id: versionId,
        n: 1,
        taskId,
        label: input.versionLabel ?? 'v1',
        status: 'active',
        source,
        createdAt: iso,
        artifactIds: [],
        jobIds: [],
        optionsHash: input.optionsHash ?? null,
        origin: input.versionOrigin ?? 'initial',
        rpVersionRequested,
      };
      const task = {
        schemaVersion: SCHEMA_VERSION,
        id: taskId,
        kind,
        subkind: input.subkind ?? null,
        title,
        name: title,
        experimental: input.experimental === true,
        status: 'idle',
        createdAt: iso,
        updatedAt: iso,
        currentVersionId: versionId,
        viewedVersionId: versionId,
        versions: [version],
        jobIds: [],
        origin: input.origin ?? { type: kind === 'ai' ? 'ai-draft' : kind === 'web' ? 'upload' : kind },
        legacy: null,
        deletedAt: null,
      };
      // 场景快照：先建任务/版本用于扫描与分组，等用户勾好场景后再按卷 POST artifacts。
      // deferArtifact=true 时不创建占位产物与任务，避免出现“尚未选场景就生成 full 产物”的死记录。
      if (input.deferArtifact === true) {
        atomicWriteJson(taskPath(taskId), task);
        syncIndex({ task });
        return { ok: true, taskId, versionId, artifactIds: [], jobIds: [], task: deepClone(task), version: deepClone(version), artifact: null, job: null, reused: false };
      }
      const artifactInput = {
        ...(isObj(input.artifact) ? input.artifact : {}),
        method: (isObj(input.artifact) && input.artifact.method) || method,
        rpVersionRequested: (isObj(input.artifact) && input.artifact.rpVersionRequested !== undefined) ? input.artifact.rpVersionRequested : rpVersionRequested,
      };
      if (input.artifactId && !artifactInput.id) artifactInput.id = input.artifactId;
      const artifact = makeArtifactShell(artifactInput, { taskId, versionId, version, nowIsoStr: iso });
      if (fileExists(artifactPath(artifact.id))) throw err('E_DUPLICATE_ID', `产物 id 已存在：${artifact.id}`, 409);
      validateNewArtifact(task, version, artifact);

      let job = null;
      if (input.createJob !== false) {
        const jobInput = isObj(input.job) ? input.job : {};
        const jobKind = jobInput.kind ?? input.jobKind ?? 'convert';
        job = makeJobShell({
          ...jobInput,
          id: jobInput.id ?? input.jobId,
          taskId,
          versionId,
          artifactId: artifact.id,
          kind: jobKind,
          method: jobInput.method ?? artifact.method,
          clientRequestId: jobInput.clientRequestId ?? clientRequestId,
        }, { iso, artifact, attemptDefault: 1 });
        if (fileExists(jobPath(job.id))) throw err('E_DUPLICATE_ID', `Job id 已存在：${job.id}`, 409);
      }

      version.artifactIds.push(artifact.id);
      if (job) {
        version.jobIds.push(job.id);
        task.jobIds.push(job.id);
        indexArtifactAttempts(artifact, job.id, { attempt: job.attempt, status: 'queued', startedAt: null, finishedAt: null });
        task.status = 'queued';
      } else {
        task.status = 'idle';
      }
      task.updatedAt = iso;

      const writes = [];
      try {
        atomicWriteJson(artifactPath(artifact.id), artifact);
        writes.push(artifactPath(artifact.id));
        if (job) {
          atomicWriteJson(jobPath(job.id), job);
          writes.push(jobPath(job.id));
        }
        atomicWriteJson(taskPath(taskId), task);
      } catch (e) {
        for (const p of writes) { try { unlinkSync(p); } catch { /* ignore */ } }
        throw e;
      }
      syncIndex({ task, artifacts: [artifact], jobs: job ? [job] : [] });
      return {
        ok: true,
        taskId,
        versionId,
        artifactIds: [artifact.id],
        jobIds: job ? [job.id] : [],
        task: deepClone(task),
        version: deepClone(version),
        artifact: deepClone(artifact),
        job: job ? deepClone(job) : null,
        reused: false,
      };
    });
  }
}

export default createTaskStore;

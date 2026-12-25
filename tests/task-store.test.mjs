/**
 * task-store.test.mjs — 唯一事实源任务存储单测（node:test，无第三方依赖）
 * 运行：node --test tests/task-store.test.mjs
 * 每个用例用 os.tmpdir() 下的隔离目录，不触碰正式 DATA_DIR / OUT。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskStore, TaskStoreError, METHODS, JOB_TRANSITIONS, IDEMPOTENCY_TTL_MS } from '../lib/task-store.mjs';

/* ---------------- 测试工具 ---------------- */

function mkEnv(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cyrh-taskstore-'));
  const dataDir = join(root, 'data');
  const outDir = join(root, 'out');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const store = createTaskStore({ dataDir, outDir, ...extra });
  return { root, dataDir, outDir, store };
}

function baseInput(over = {}) {
  return {
    title: '首页转换',
    kind: 'web',
    rpVersionRequested: 11,
    source: { htmlName: 'index.html', sha256: 'aa'.repeat(32), bytes: 1024, previewKey: 'pk-' + Math.random().toString(36).slice(2) },
    ...over,
  };
}

function readJson(p) { return JSON.parse(readFileSync(p, 'utf8')); }
function readText(p) { return readFileSync(p, 'utf8'); }

function doneTask(store, over = {}) {
  const created = store.createTask(baseInput(over));
  const job = store.transitionJob(created.job.id, 'running', { stage: 'compile' });
  void job;
  const done = store.transitionJob(created.job.id, 'done', {
    artifact: {
      relPath: 't/' + created.taskId + '/v1/full/' + created.artifact.id,
      rpName: '首页_完整交互_v1.rp',
      sha256: 'bb'.repeat(32),
      bytes: 4096,
      pages: [{ name: 'index', title: '首页' }],
    },
  });
  return { created, done };
}

/* ---------------- 1. 持久化 / 重启恢复 ---------------- */

test('落盘位置：tasks/<taskId>/task.json、artifacts/<aid>.json、jobs/<jobId>.json 与索引', () => {
  const { dataDir, store } = mkEnv();
  const c = store.createTask(baseInput({ clientRequestId: 'req-1' }));
  assert.match(c.taskId, /^t_[0-9a-f]{16}$/);
  assert.match(c.artifact.id, /^a_[0-9a-f]{16}$/);
  assert.match(c.job.id, /^j_[0-9a-f]{16}$/);
  assert.equal(c.versionId, 'v1');
  assert.ok(existsSync(join(dataDir, 'tasks', c.taskId, 'task.json')));
  assert.ok(existsSync(join(dataDir, 'artifacts', c.artifact.id + '.json')));
  assert.ok(existsSync(join(dataDir, 'jobs', c.job.id + '.json')));
  assert.ok(existsSync(join(dataDir, 'index.json')));
  const t = store.getTask(c.taskId);
  assert.equal(t.versions.length, 1);
  assert.equal(t.versions[0].source.htmlName, 'index.html');
  assert.equal(t.versions[0].source.previewKey, c.source?.previewKey ?? t.versions[0].source.previewKey);
  assert.ok(t.versions[0].source.previewKey);
  assert.deepEqual(t.versions[0].artifactIds, [c.artifact.id]);
  assert.deepEqual(t.versions[0].jobIds, [c.job.id]);
  assert.equal(t.artifacts.length, 1);
  assert.equal(t.jobs.length, 1);
  assert.deepEqual(t.activeJobIds, [c.job.id]);
  assert.equal(t.status, 'queued');
  assert.equal(t.artifactIds, undefined); // task 不存 artifactIds（挂 version）
  assert.equal(c.artifact.status, 'queued');
  assert.equal(c.artifact.group, 'native');
  assert.equal(c.artifact.method, 'full');
  assert.equal(c.artifact.aiEnhanced, false);
  assert.equal(c.artifact.derivedFromArtifactId, null);
  assert.equal(c.artifact.rpName, null);
  assert.equal(c.job.status, 'queued');
  assert.equal(c.job.attempt, 1);
  assert.equal(c.job.retryOfJobId, null);
  assert.equal(c.job.canceled, false);
  assert.equal(c.job.clientRequestId, 'req-1');
  assert.equal(c.ok, true);
  assert.equal(c.reused, false);
  // 索引
  const idx = readJson(join(dataDir, 'index.json'));
  assert.equal(idx.tasks[c.taskId].title, '首页转换');
  assert.equal(idx.artifacts[c.artifact.id].versionId, 'v1');
  assert.equal(idx.jobs[c.job.id].status, 'queued');
});

test('重启后数据仍在；running→interrupted、queued 保留、终态不动', () => {
  const { dataDir, outDir, store } = mkEnv();
  const t1 = store.createTask(baseInput({ title: '跑着的任务' }));
  store.transitionJob(t1.job.id, 'running', { stage: 'compile' });
  const t2 = store.createTask(baseInput({ title: '排队的任务' }));
  const t3 = store.createTask(baseInput({ title: '已完成的任务' }));
  store.transitionJob(t3.job.id, 'running');
  store.transitionJob(t3.job.id, 'done', { artifact: { relPath: 't3/a.rp', rpName: 'a.rp', sha256: 'cc'.repeat(32), bytes: 10 } });

  // 新 store 实例模拟重启
  const store2 = createTaskStore({ dataDir, outDir });
  const rec = store2.recoverJobs();
  assert.deepEqual([...rec.interrupted].sort(), [t1.job.id].sort());
  assert.deepEqual(rec.queued, [t2.job.id]);

  const j1 = store2.getJob(t1.job.id);
  assert.equal(j1.status, 'interrupted');
  assert.equal(j1.error.code, 'E_INTERRUPTED');
  assert.ok(j1.finishedAt);
  assert.equal(store2.getArtifact(t1.artifact.id).status, 'interrupted');
  assert.equal(store2.getTask(t1.taskId).status, 'interrupted');

  const j2 = store2.getJob(t2.job.id);
  assert.equal(j2.status, 'queued');
  assert.equal(store2.getTask(t2.taskId).status, 'queued');

  const j3 = store2.getJob(t3.job.id);
  assert.equal(j3.status, 'done');
  assert.equal(store2.getTask(t3.taskId).status, 'done');

  // 再次 recover 幂等：没有新的 interrupted
  const rec2 = store2.recoverJobs();
  assert.deepEqual(rec2.interrupted, []);
  assert.deepEqual(rec2.queued, [t2.job.id]);
  // 持久化文件被改写
  assert.equal(readJson(join(dataDir, 'jobs', t1.job.id + '.json')).status, 'interrupted');
});

test('索引损坏/丢失可由事实源重建', () => {
  const { dataDir, store } = mkEnv();
  const c = store.createTask(baseInput());
  const indexFile = join(dataDir, 'index.json');
  writeFileSync(indexFile, '{broken', 'utf8');
  const list = store.listTasks({ includeLegacy: false });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, c.taskId);
  // 重建后的 index 合法
  const idx = readJson(indexFile);
  assert.equal(idx.tasks[c.taskId].id, c.taskId);
  assert.equal(idx.jobs[c.job.id].artifactId, c.artifact.id);
});

/* ---------------- 2. 幂等 ---------------- */

test('createTask 同 clientRequestId 同 payload 返回完全相同的响应体，不重复写盘', () => {
  const { dataDir, store } = mkEnv();
  const input = baseInput({ clientRequestId: 'idem-1' });
  const a = store.createTask(input);
  const b = store.createTask(input);
  assert.deepEqual(b, a);
  assert.equal(store.listTasks({ includeLegacy: false }).length, 1);
  assert.equal(readdirSync(join(dataDir, 'jobs')).filter((f) => f.endsWith('.json')).length, 1);
  assert.ok(existsSync(join(dataDir, 'idempotency')));
  // 记录里没有 payload 本体（只存 hash + response）
  const files = readdirSync(join(dataDir, 'idempotency')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  const rec = readJson(join(dataDir, 'idempotency', files[0]));
  assert.equal(rec.scope, 'createTask');
  assert.equal(rec.key, 'idem-1');
  assert.equal(rec.response.taskId, a.taskId);
  assert.equal(rec.payloadHash.length, 64);
  assert.equal(rec.payload, undefined);
});

test('同 clientRequestId 不同 payload → 409 E_IDEMPOTENCY_CONFLICT', () => {
  const { store } = mkEnv();
  const c1 = store.createTask(baseInput({ clientRequestId: 'idem-2' }));
  assert.throws(
    () => store.createTask(baseInput({ clientRequestId: 'idem-2', title: '换了标题' })),
    (e) => e instanceof TaskStoreError && e.code === 'E_IDEMPOTENCY_CONFLICT' && e.status === 409,
  );
  assert.equal(store.listTasks({ includeLegacy: false }).length, 1);
  void c1;
});

test('幂等记录过期（TTL）后同 key 重新创建；findIdempotent 可查', () => {
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const { store } = mkEnv({ clock: () => now, idempotencyTtlMs: 1000 });
  const input = baseInput({ clientRequestId: 'idem-ttl' });
  const a = store.createTask(input);
  assert.equal(store.findIdempotent('createTask', 'idem-ttl').response.taskId, a.taskId);
  assert.equal(store.findIdempotent('createTask', 'idem-ttl').key, 'idem-ttl');
  assert.equal(store.findIdempotent('createTask', 'missing'), null);
  now += 500;
  assert.equal(store.findIdempotent('createTask', 'idem-ttl').taskId, a.taskId);
  now += 600; // > TTL
  assert.equal(store.findIdempotent('createTask', 'idem-ttl'), null);
  const b = store.createTask(input);
  assert.notEqual(b.taskId, a.taskId);
  assert.equal(store.listTasks({ includeLegacy: false }).length, 2);
  // 默认 TTL 常量 = 24h
  assert.equal(IDEMPOTENCY_TTL_MS, 24 * 60 * 60 * 1000);
});

test('createJob / retryJob 也按 clientRequestId 幂等', () => {
  const { store } = mkEnv();
  const t = store.createTask(baseInput({ createJob: false }));
  assert.equal(t.job, null);
  assert.equal(t.task.status, 'idle');
  assert.equal(store.getArtifact(t.artifact.id).status, 'queued');
  const j = store.createJob({ taskId: t.taskId, versionId: 'v1', artifactId: t.artifact.id, kind: 'convert', clientRequestId: 'job-idem-1' });
  const j2 = store.createJob({ taskId: t.taskId, versionId: 'v1', artifactId: t.artifact.id, kind: 'convert', clientRequestId: 'job-idem-1' });
  assert.deepEqual(j2, j);
  assert.equal(store.listJobs({ taskId: t.taskId }).length, 1);
  assert.throws(
    () => store.createJob({ taskId: t.taskId, versionId: 'v1', artifactId: t.artifact.id, kind: 'derive', clientRequestId: 'job-idem-1' }),
    (e) => e.code === 'E_IDEMPOTENCY_CONFLICT',
  );
  // 同 artifact 已有 active job → 新 key 也拒绝
  assert.throws(
    () => store.createJob({ taskId: t.taskId, artifactId: t.artifact.id, kind: 'convert', clientRequestId: 'job-idem-2' }),
    (e) => e.code === 'E_JOB_ALREADY_ACTIVE',
  );
  // retry 幂等
  store.transitionJob(j.id, 'running');
  store.transitionJob(j.id, 'failed', { error: 'boom' });
  const r1 = store.retryJob(j.id, { clientRequestId: 'retry-idem-1' });
  const r2 = store.retryJob(j.id, { clientRequestId: 'retry-idem-1' });
  assert.deepEqual(r2, r1);
  assert.equal(store.listJobs({ taskId: t.taskId }).length, 2);
  assert.equal(r1.attempt, 2);
  assert.equal(r1.retryOfJobId, j.id);
  assert.equal(r1.status, 'queued');
});

/* ---------------- 3. 状态机 ---------------- */

test('Job 状态机：合法迁移与非法迁移', () => {
  const { store } = mkEnv();
  assert.deepEqual(JOB_TRANSITIONS.queued, ['running', 'canceled']);
  assert.deepEqual(JOB_TRANSITIONS.running, ['done', 'failed', 'canceled', 'interrupted']);
  for (const s of ['done', 'failed', 'canceled', 'interrupted']) assert.deepEqual(JOB_TRANSITIONS[s], []);

  const c = store.createTask(baseInput());
  // queued → done 非法
  assert.throws(() => store.transitionJob(c.job.id, 'done'), (e) => e.code === 'E_INVALID_TRANSITION' && e.status === 409);
  // queued → failed 非法
  assert.throws(() => store.transitionJob(c.job.id, 'failed'), (e) => e.code === 'E_INVALID_TRANSITION');
  // queued → running → done
  const r = store.transitionJob(c.job.id, 'running', { stage: 'compile', progress: { completed: 1, total: 4, label: '编译' } });
  assert.equal(r.status, 'running');
  assert.ok(r.startedAt);
  assert.equal(r.stage, 'compile');
  assert.equal(store.getArtifact(c.artifact.id).status, 'running');
  assert.equal(store.getTask(c.taskId).status, 'running');
  // running → queued 非法
  assert.throws(() => store.transitionJob(c.job.id, 'queued'), (e) => e.code === 'E_INVALID_TRANSITION');
  const d = store.transitionJob(c.job.id, 'done', { artifact: { relPath: 't/a.rp', rpName: 'a.rp', sha256: 'dd'.repeat(32), bytes: 20, pages: [{ name: 'index' }] } });
  assert.equal(d.status, 'done');
  assert.ok(d.finishedAt);
  assert.equal(d.error, null);
  const a = store.getArtifact(c.artifact.id);
  assert.equal(a.status, 'done');
  assert.equal(a.relPath, 't/a.rp');
  assert.equal(a.rpName, 'a.rp');
  assert.equal(a.pageCount, 1);
  assert.equal(store.getTask(c.taskId).status, 'done');
  // done → running / failed 非法
  assert.throws(() => store.transitionJob(c.job.id, 'running'), (e) => e.code === 'E_INVALID_TRANSITION');
  assert.throws(() => store.transitionJob(c.job.id, 'failed'), (e) => e.code === 'E_INVALID_TRANSITION');
  // 同状态重复调用幂等
  const d2 = store.transitionJob(c.job.id, 'done');
  assert.equal(d2.status, 'done');
  // 未知状态
  assert.throws(() => store.transitionJob(c.job.id, 'weird'), (e) => e.code === 'E_INVALID_ARG');
});

test('running → failed → retry：同 Artifact 新 Job，attempt+1，旧 attempt 保留', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput());
  store.transitionJob(c.job.id, 'running');
  const f = store.transitionJob(c.job.id, 'failed', { error: { code: 'E_X', message: '编译失败' }, stage: 'compile' });
  assert.equal(f.status, 'failed');
  assert.equal(f.error.message, '编译失败');
  const af = store.getArtifact(c.artifact.id);
  assert.equal(af.status, 'failed');
  assert.equal(af.error.message, '编译失败');
  assert.equal(af.attempts.length, 1);
  assert.equal(af.attempts[0].status, 'failed');

  // running 中的 job 不可 retry —— 用另一个任务验证 done 不可 retry、ai-draft 不可 retry
  const r = store.retryJob(c.job.id);
  assert.equal(r.id !== c.job.id, true);
  assert.equal(r.status, 'queued');
  assert.equal(r.attempt, 2);
  assert.equal(r.retryOfJobId, c.job.id);
  assert.equal(r.kind, 'convert');
  assert.equal(r.artifactId, c.artifact.id);
  assert.equal(r.taskId, c.taskId);
  assert.equal(r.startedAt, null);
  assert.equal(r.finishedAt, null);
  const ar = store.getArtifact(c.artifact.id);
  assert.equal(ar.status, 'queued');
  assert.equal(ar.error, null);
  assert.equal(ar.attempts.length, 2);
  assert.deepEqual(ar.attempts.map((x) => [x.attempt, x.status]), [[1, 'failed'], [2, 'queued']]);
  const t = store.getTask(c.taskId);
  assert.equal(t.status, 'queued');
  assert.equal(t.versions[0].artifactIds.length, 1); // 产物没变
  assert.equal(t.versions[0].jobIds.length, 2);
  assert.equal(t.jobs.length, 2);
  // 新 job 跑完
  store.transitionJob(r.id, 'running');
  const r3 = store.retryJob; // noop
  void r3;
  assert.throws(() => store.retryJob(r.id), (e) => e.code === 'E_JOB_NOT_RETRYABLE');
  store.transitionJob(r.id, 'done', { artifact: { relPath: 't/b.rp', rpName: 'b.rp', sha256: 'ee'.repeat(32), bytes: 30 } });
  // done 的 job 不可重试
  assert.throws(() => store.retryJob(r.id), (e) => e.code === 'E_JOB_NOT_RETRYABLE' && e.status === 409);
  // done 产物不可再 update 字节
  assert.throws(() => store.updateArtifact(c.artifact.id, { relPath: 't/c.rp' }), (e) => e.code === 'E_ARTIFACT_IMMUTABLE');
});

test('ai-draft 的 Job 失败后 retry → 400 E_USE_DRAFT_VERSIONS', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput({ kind: 'ai', job: { kind: 'ai-draft' } }));
  assert.equal(c.job.kind, 'ai-draft');
  store.transitionJob(c.job.id, 'running');
  store.transitionJob(c.job.id, 'failed', { error: 'bad prompt' });
  assert.throws(() => store.retryJob(c.job.id), (e) => e.code === 'E_USE_DRAFT_VERSIONS' && e.status === 400);
});

test('cancelJob：queued 直接 canceled；running 只打取消标记，由阶段边界迁到 canceled', () => {
  const { store } = mkEnv();
  const c1 = store.createTask(baseInput());
  const c1r = store.cancelJob(c1.job.id);
  assert.equal(c1r.status, 'canceled');
  assert.equal(c1r.canceled, true);
  assert.equal(c1r.canceledRequested, true);
  assert.equal(store.getArtifact(c1.artifact.id).status, 'canceled');
  assert.equal(store.getTask(c1.taskId).status, 'canceled');
  // 已取消不可再迁移、不可再取消
  assert.throws(() => store.transitionJob(c1.job.id, 'running'), (e) => e.code === 'E_INVALID_TRANSITION');
  assert.throws(() => store.cancelJob(c1.job.id), (e) => e.code === 'E_JOB_NOT_CANCELABLE');

  const c2 = store.createTask(baseInput());
  store.transitionJob(c2.job.id, 'running');
  const r = store.cancelJob(c2.job.id);
  assert.equal(r.status, 'running'); // 等执行器在阶段边界停
  assert.equal(r.canceledRequested, true);
  assert.equal(r.canceled, true);
  assert.equal(store.getArtifact(c2.artifact.id).status, 'running');
  const done = store.transitionJob(c2.job.id, 'canceled', { stage: 'boundary' });
  assert.equal(done.status, 'canceled');
  assert.equal(store.getArtifact(c2.artifact.id).status, 'canceled');
  assert.equal(store.getArtifact(c2.artifact.id).stage, 'boundary');
  assert.throws(() => store.cancelJob(c2.job.id), (e) => e.code === 'E_JOB_NOT_CANCELABLE');
  void done;
});

test('interrupted 可 retry；canceled 可 retry；queued 不可 retry', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput());
  assert.throws(() => store.retryJob(c.job.id), (e) => e.code === 'E_JOB_NOT_RETRYABLE');
  store.transitionJob(c.job.id, 'running');
  store.transitionJob(c.job.id, 'interrupted', { error: { code: 'E_INTERRUPTED', message: 'restart' } });
  const r = store.retryJob(c.job.id);
  assert.equal(r.status, 'queued');
  assert.equal(r.attempt, 2);
  assert.equal(r.retryOfJobId, c.job.id);
  // 旧 job 保留 interrupted 终态
  assert.equal(store.getJob(c.job.id).status, 'interrupted');
});

/* ---------------- 4. 不变量 ---------------- */

test('同 Version 同 method（非增强）只允许一个未 superseded/retired 的产物；失败走 retry 不新建', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput());
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'full' }), (e) => e.code === 'E_DUPLICATE_ARTIFACT' && e.status === 409);
  // 不存在的 version
  assert.throws(() => store.addArtifact(c.taskId, 'v9', { method: 'standard' }), (e) => e.code === 'E_NOT_FOUND' && e.status === 404);
  // 失败后仍不允许新建同 method
  store.transitionJob(c.job.id, 'running');
  store.transitionJob(c.job.id, 'failed', { error: 'x' });
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'full' }), (e) => e.code === 'E_DUPLICATE_ARTIFACT');
  // 不同 method 可共存（standard 与 full 是两个 method）
  const std = store.addArtifact(c.taskId, 'v1', { method: 'standard', label: '标准转换' });
  assert.equal(std.method, 'standard');
  assert.equal(std.group, 'native');
  assert.equal(store.getTask(c.taskId).versions[0].artifactIds.length, 2);
});

test('runtime 不进 native 组：group 由 method 推导并校验', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput());
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'runtime', group: 'native' }), (e) => e.code === 'E_INVALID_GROUP');
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'full', group: 'runtime' }), (e) => e.code === 'E_INVALID_GROUP');
  const rt = store.addArtifact(c.taskId, 'v1', { method: 'runtime' });
  assert.equal(rt.group, 'runtime');
  assert.equal(rt.method, 'runtime');
  // 同 Version 同 method（runtime）也只能有一个有效产物
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'runtime', group: 'runtime', label: '低配承载 2' }), (e) => e.code === 'E_DUPLICATE_ARTIFACT');
  // snapshot 默认 native
  const sn = store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: '0123456789abcdef0123456789abcdef', snapshot: { part: 1, parts: 1 } });
  assert.equal(sn.group, 'native');
  assert.equal(sn.snapshot.snapshotGroupId, '0123456789abcdef');
  // 自动多页（auto）同样属于 native 产物
  const au = store.addArtifact(c.taskId, 'v1', { method: 'auto', label: '自动多页还原' });
  assert.equal(au.group, 'native');
  // 不支持的 method / group
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'weird' }), (e) => e.code === 'E_INVALID_ARG');
  assert.deepEqual(METHODS, ['full', 'standard', 'snapshot', 'auto', 'ai', 'runtime']);
});

test('snapshot：同组同 part 拒绝；新组 supersede 旧组全部卷', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput());
  const g1 = 'aaaaaaaaaaaaaaaa';
  const g2 = 'bbbbbbbbbbbbbbbb';
  const p1 = store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: g1 + '1111111111111111', snapshot: { part: 1, parts: 2 } });
  assert.equal(p1.snapshot.snapshotGroupId, g1);
  assert.equal(p1.snapshot.parts, 2);
  // 同组同 part 重复
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: g1 + '1111111111111111', snapshot: { part: 1, parts: 2 } }), (e) => e.code === 'E_DUPLICATE_ARTIFACT');
  // 同组第 2 卷 ok
  const p2 = store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: g1 + '1111111111111111', snapshot: { part: 2, parts: 2 } });
  assert.equal(p2.snapshot.part, 2);
  // part>parts 拒绝
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: 'cccccccccccccccc0000', snapshot: { part: 3, parts: 2 } }), (e) => e.code === 'E_INVALID_ARG');
  // snapshotGroupId 与 optionsHash 前 16 位不一致拒绝
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: g2 + '2222222222222222', snapshot: { snapshotGroupId: 'zzzzzzzzzzzzzzzz', part: 1, parts: 1 } }), (e) => e.code === 'E_INVALID_ARG');
  // 缺 snapshotGroupId 且无 optionsHash 拒绝
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'snapshot', snapshot: { part: 1, parts: 1 } }), (e) => e.code === 'E_INVALID_ARG');
  // 新组 g2：旧组 active 卷全部 superseded
  const n1 = store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: g2 + '2222222222222222', snapshot: { part: 1, parts: 1 } });
  const old1 = store.getArtifact(p1.id);
  const old2 = store.getArtifact(p2.id);
  assert.equal(old1.status, 'superseded');
  assert.equal(old2.status, 'superseded');
  assert.equal(old1.snapshot.supersededBySnapshotGroupId, g2);
  assert.equal(old2.snapshot.supersededBySnapshotGroupId, g2);
  assert.equal(n1.status, 'queued');
  // 已 superseded 的卷不再计入重复；但新组 g2 内重复 part 仍拒绝
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: g2 + '2222222222222222', snapshot: { part: 1, parts: 1 } }), (e) => e.code === 'E_DUPLICATE_ARTIFACT');
  // superseded 产物只读
  assert.throws(() => store.updateArtifact(p1.id, { relPath: 'x' }), (e) => e.code === 'E_ARTIFACT_READONLY');
});

test('AI enhanced 只能 derivedFrom 同 Version 的非增强 done full native 产物；不可链式；retire 后可再增强', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput());
  // 原产物还是 queued → 不可增强
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: c.artifact.id }), (e) => e.code === 'E_ENHANCE_NOT_ELIGIBLE');
  store.transitionJob(c.job.id, 'running');
  store.transitionJob(c.job.id, 'done', { artifact: { relPath: 't/full/a.rp', rpName: 'a.rp', sha256: '11'.repeat(32), bytes: 100 } });
  // 缺 derivedFrom
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'full', aiEnhanced: true }), (e) => e.code === 'E_ENHANCE_NOT_ELIGIBLE');
  // 非增强却传 derivedFrom
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'standard', derivedFromArtifactId: c.artifact.id }), (e) => e.code === 'E_INVALID_ARG');
  // 合法增强
  const enh = store.addArtifact(c.taskId, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: c.artifact.id, label: 'AI 增强标注' });
  assert.equal(enh.aiEnhanced, true);
  assert.equal(enh.group, 'native');
  assert.equal(enh.derivedFromArtifactId, c.artifact.id);
  // 进行中的增强版 → 再建同源增强拒绝
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: c.artifact.id }), (e) => e.code === 'E_ALREADY_ENHANCED');
  // 跑完增强
  const ej = store.createJob({ taskId: c.taskId, versionId: 'v1', artifactId: enh.id, kind: 'enhance-apply' });
  store.transitionJob(ej.id, 'running');
  store.transitionJob(ej.id, 'done', { artifact: { relPath: 't/full/enh.rp', rpName: 'enh.rp', sha256: '22'.repeat(32), bytes: 120 } });
  // 已增强产物不可作为增强源（链式）
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: enh.id }), (e) => e.code === 'E_ALREADY_ENHANCED');
  // 原产物已有生效增强版 → 拒绝
  assert.throws(() => store.addArtifact(c.taskId, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: c.artifact.id }), (e) => e.code === 'E_ALREADY_ENHANCED');
  // 非增强产物不可 retire
  assert.throws(() => store.retireArtifact(c.artifact.id), (e) => e.code === 'E_NOT_ENHANCED');
  // retire 增强版后原产物恢复可增强
  const retired = store.retireArtifact(enh.id);
  assert.equal(retired.status, 'retired');
  assert.ok(retired.retiredAt);
  // 已 retired 产物只读
  assert.throws(() => store.updateArtifact(enh.id, { label: 'x' }), (e) => e.code === 'E_ARTIFACT_READONLY');
  const enh2 = store.addArtifact(c.taskId, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: c.artifact.id, label: 'AI 增强 2' });
  assert.equal(enh2.aiEnhanced, true);
  assert.notEqual(enh2.id, enh.id);
  // 另一个版本的原产物不能作为本版本增强源
  const v2 = store.addVersion(c.taskId, { source: { htmlName: 'v2.html', sha256: '33'.repeat(32), bytes: 5 } });
  assert.equal(v2.id, 'v2');
  assert.throws(() => store.addArtifact(c.taskId, 'v2', { method: 'full', aiEnhanced: true, derivedFromArtifactId: c.artifact.id }), (e) => e.code === 'E_ENHANCE_NOT_ELIGIBLE');
  // 只能增强 full：standard done 产物不可作为增强源
  const c2 = store.createTask(baseInput());
  const std = store.addArtifact(c2.taskId, 'v1', { method: 'standard' });
  const sj = store.createJob({ taskId: c2.taskId, versionId: 'v1', artifactId: std.id, kind: 'convert' });
  store.transitionJob(c2.job.id, 'canceled');
  store.transitionJob(sj.id, 'running');
  store.transitionJob(sj.id, 'done', { artifact: { relPath: 't/std.rp', rpName: 'std.rp', sha256: '44'.repeat(32), bytes: 50 } });
  assert.throws(() => store.addArtifact(c2.taskId, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: std.id }), (e) => e.code === 'E_ENHANCE_NOT_ELIGIBLE');
  // runtime done 产物也不可
  const rt = store.addArtifact(c2.taskId, 'v1', { method: 'runtime' });
  const rj = store.createJob({ taskId: c2.taskId, versionId: 'v1', artifactId: rt.id, kind: 'convert' });
  store.transitionJob(rj.id, 'running');
  store.transitionJob(rj.id, 'done', { artifact: { relPath: 't/rt.rp', rpName: 'rt.rp', sha256: '55'.repeat(32), bytes: 60 } });
  assert.throws(() => store.addArtifact(c2.taskId, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: rt.id }), (e) => e.code === 'E_ENHANCE_NOT_ELIGIBLE');
});

test('有效 done 产物字节不可变；正在运行时可写 relPath；降级标记（V21）', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput());
  store.transitionJob(c.job.id, 'running');
  const mid = store.updateArtifact(c.artifact.id, { relPath: 't/mid.rp', rpName: 'mid.rp', sha256: '66'.repeat(32), bytes: 5, stage: 'publish', progress: { completed: 2, total: 4, label: '发布' } });
  assert.equal(mid.relPath, 't/mid.rp');
  assert.equal(mid.progress.completed, 2);
  assert.equal(mid.progress.total, 4);
  const done = store.transitionJob(c.job.id, 'done', { artifact: { rpVersionRequested: 11, rpVersionUsed: 9 } });
  assert.equal(done.status, 'done');
  const a = store.getArtifact(c.artifact.id);
  assert.equal(a.downgraded, true);
  assert.equal(a.downgradeMessage, '已按 Axure 9 生成（11 不支持表单控件）');
  assert.equal(a.rpVersionRequested, 11);
  assert.equal(a.rpVersionUsed, 9);
  assert.deepEqual([a.downgrade.from, a.downgrade.to], [11, 9]);
  // done 之后改字节字段 → E_ARTIFACT_IMMUTABLE
  for (const [k, v] of [['relPath', 't/other.rp'], ['rpName', 'other.rp'], ['sha256', '77'.repeat(32)], ['bytes', 99]]) {
    assert.throws(() => store.updateArtifact(c.artifact.id, { [k]: v }), (e) => e.code === 'E_ARTIFACT_IMMUTABLE', `改 ${k} 应被拒绝`);
  }
  // 相同的值放行；可改非字节元数据
  const same = store.updateArtifact(c.artifact.id, { relPath: a.relPath, label: '完成后改名' });
  assert.equal(same.label, '完成后改名');
  assert.equal(same.relPath, a.relPath);
  // done 不可回退状态
  assert.throws(() => store.updateArtifact(c.artifact.id, { status: 'running' }), (e) => e.code === 'E_ARTIFACT_IMMUTABLE');
  // V21：downgraded 直接传布尔也接受
  const c2 = store.createTask(baseInput());
  const u = store.updateArtifact(c2.artifact.id, { downgraded: true, downgradeMessage: '自定义降级说明', rpVersionRequested: 11, rpVersionUsed: 9 });
  assert.equal(u.downgraded, true);
  assert.equal(u.downgradeMessage, '自定义降级说明');
});

test('Task 软删：删除后拒绝写入，restore 恢复；列表默认隐藏', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput());
  const del = store.deleteTask(c.taskId);
  assert.equal(del.status, 'deleted');
  assert.ok(del.deletedAt);
  assert.equal(store.listTasks({ includeLegacy: false }).length, 0);
  assert.equal(store.listTasks({ includeLegacy: false, includeDeleted: true }).length, 1);
  assert.throws(() => store.updateTask(c.taskId, { title: 'x' }), (e) => e.code === 'E_TASK_DELETED');
  assert.throws(() => store.addVersion(c.taskId, { source: {} }), (e) => e.code === 'E_TASK_DELETED');
  assert.throws(() => store.transitionJob(c.job.id, 'running'), (e) => e.code === 'E_TASK_DELETED');
  assert.throws(() => store.createJob({ taskId: c.taskId }), (e) => e.code === 'E_TASK_DELETED');
  const res = store.restoreTask(c.taskId);
  assert.equal(res.deletedAt, null);
  assert.equal(res.status, 'queued');
  assert.equal(store.listTasks({ includeLegacy: false }).length, 1);
});

test('addVersion：v2 递增、切换 current、旧版本 archived；previewKey 不复用', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput({ createJob: false, source: { htmlName: 'a.html', previewKey: 'pk-fixed' } }));
  const v2 = store.addVersion(c.taskId, { source: { htmlName: 'b.html', previewKey: 'pk-v2' }, rpVersionRequested: 9 });
  assert.equal(v2.id, 'v2');
  assert.equal(v2.n, 2);
  assert.equal(v2.status, 'active');
  assert.equal(v2.rpVersionRequested, 9);
  const t = store.getTask(c.taskId);
  assert.equal(t.currentVersionId, 'v2');
  assert.equal(t.viewedVersionId, 'v2');
  assert.equal(t.versions[0].status, 'archived');
  assert.equal(t.versions.length, 2);
  assert.deepEqual(t.versions[1].artifactIds, []);
  // 重复 previewKey 拒绝
  assert.throws(() => store.addVersion(c.taskId, { source: { htmlName: 'c.html', previewKey: 'pk-fixed' } }), (e) => e.code === 'E_DUPLICATE_PREVIEW_KEY');
  // makeCurrent:false 不切 current
  const v3 = store.addVersion(c.taskId, { source: { htmlName: 'd.html', previewKey: 'pk-v3' }, makeCurrent: false });
  assert.equal(v3.id, 'v3');
  assert.equal(store.getTask(c.taskId).currentVersionId, 'v2');
  // 在 v2 上加产物
  const a2 = store.addArtifact(c.taskId, 'v2', { method: 'full' });
  assert.equal(a2.versionId, 'v2');
  assert.equal(a2.taskId, c.taskId);
  // viewedVersionId 可独立切换
  const u = store.updateTask(c.taskId, { viewedVersionId: 'v1' });
  assert.equal(u.viewedVersionId, 'v1');
  assert.equal(u.currentVersionId, 'v2');
  assert.throws(() => store.updateTask(c.taskId, { viewedVersionId: 'v9' }), (e) => e.code === 'E_NOT_FOUND');
});

/* ---------------- 5. 旧任务只读适配 ---------------- */

test('legacy 只读：history 与 scene-work 映射为虚拟 Task/Version/Artifact，不改旧文件、不可写', () => {
  const { dataDir, outDir, store } = mkEnv();
  // --- 旧 OUT 文件 ---
  writeFileSync(join(outDir, '旧首页.rp'), 'RPBYTES-1', 'utf8');
  writeFileSync(join(outDir, 'old-index.html'), '<html>old</html>', 'utf8');
  writeFileSync(join(outDir, 'demo-p1.rp'), 'RP-P1', 'utf8');
  writeFileSync(join(outDir, 'demo-p2.rp'), 'RP-P2', 'utf8');
  // --- 旧 history.json ---
  const history = [
    { id: 'h1', kind: 'html', status: 'done', title: '旧首页', source: 'old-index.html', htmlName: 'old-index.html', rpName: '旧首页.rp', pages: 2, rpVersionUsed: 9, time: '2026-01-01T00:00:00.000Z', preview: '/api/preview?name=old' },
    { id: 'h2', kind: 'prompt', status: 'failed', title: '旧AI任务', error: 'boom', time: '2026-01-02T00:00:00.000Z' },
    { id: 'h3', kind: 'html', status: 'done', title: '新任务的镜像', rpName: 'mirror.rp', mirrorOfTaskId: 't_0123456789abcdef', time: '2026-01-03T00:00:00.000Z' },
  ];
  writeFileSync(join(dataDir, 'history.json'), JSON.stringify(history), 'utf8');
  // --- 旧 scene-work ---
  const w1 = join(dataDir, 'scene-work', 'w1');
  mkdirSync(w1, { recursive: true });
  writeFileSync(join(w1, 'source.html'), '<html>scene</html>', 'utf8');
  writeFileSync(join(w1, 'meta.json'), JSON.stringify({ baseName: 'demo', createdAt: '2026-02-01T00:00:00.000Z', title: '演示场景', stats: {} }), 'utf8');
  writeFileSync(join(w1, 'result-job1.json'), JSON.stringify({
    base: 'demo', workId: 'w1', at: '2026-02-01T01:00:00.000Z',
    outputs: [
      { rpName: 'demo-p1.rp', previewName: 'demo-p1', pageCount: 1, kind: 'snapshot', part: 1, parts: 2, scenarioCount: 3, rpVersionUsed: 11 },
      { rpName: 'demo-p2.rp', previewName: 'demo-p2', pageCount: 1, kind: 'snapshot', part: 2, parts: 2, scenarioCount: 2, rpVersionUsed: 11 },
    ],
  }), 'utf8');
  const beforeHistory = readText(join(dataDir, 'history.json'));
  const beforeScene = readText(join(w1, 'result-job1.json'));
  const beforeRpBytes = readFileSync(join(outDir, '旧首页.rp'));

  // --- 映射 ---
  const legacy = store.listLegacyEntries();
  assert.equal(legacy.length, 3, '2 条 history（跳过 mirror）+ 1 个 scene-work');
  assert.ok(legacy.every((t) => t.id.startsWith('legacy-') && t.legacy.isLegacy === true && t.legacy.readOnly === true));

  const h1 = legacy.find((t) => t.legacy.source === 'history' && t.legacy.legacyId === 'h1');
  assert.ok(h1);
  assert.equal(h1.kind, 'web');
  assert.equal(h1.title, '旧首页');
  assert.equal(h1.status, 'done');
  assert.equal(h1.versions.length, 1);
  assert.equal(h1.versions[0].artifactIds.length, 1);
  const a1 = h1.artifacts[0];
  assert.equal(a1.method, 'full');
  assert.equal(a1.group, 'native');
  assert.equal(a1.status, 'done');
  assert.equal(a1.aiEnhanced, false);
  assert.equal(a1.derivedFromArtifactId, null);
  assert.equal(a1.legacy.isLegacy, true);
  assert.equal(a1.legacy.source, 'history');
  assert.equal(a1.legacy.preview, '/api/preview?name=old');
  assert.equal(a1.legacy.rpMissing, false);
  assert.equal(a1.rpName, '旧首页.rp');
  assert.equal(a1.bytes, 9);
  assert.equal(a1.sha256.length, 64);
  assert.equal(a1.rpVersionUsed, 9);
  assert.equal(a1.hasStructure, false);
  assert.equal(a1.pages.length, 2);
  assert.equal(h1.versions[0].source.htmlName, 'old-index.html');
  assert.equal(h1.versions[0].source.sha256.length, 64);

  const h2 = legacy.find((t) => t.legacy.legacyId === 'h2');
  assert.equal(h2.kind, 'ai');
  assert.equal(h2.status, 'failed');
  assert.equal(h2.artifacts[0].status, 'failed');
  assert.equal(h2.artifacts[0].legacy.rpMissing, true);
  assert.equal(h2.artifacts[0].rpName, null);

  assert.equal(legacy.find((t) => t.legacy.legacyId === 'h3'), undefined, 'mirror 记录被跳过');

  const sc = legacy.find((t) => t.legacy.source === 'scene');
  assert.ok(sc);
  assert.equal(sc.id, 'legacy-s-w1');
  assert.equal(sc.experimental, true);
  assert.equal(sc.status, 'done');
  assert.equal(sc.artifacts.length, 2);
  assert.ok(sc.artifacts.every((a) => a.method === 'snapshot' && a.legacy.isLegacy === true && a.legacy.source === 'scene'));
  assert.ok(sc.artifacts.every((a) => a.snapshot.snapshotGroupId === 'legacy-scene:w1' && a.snapshot.parts === 2));
  assert.deepEqual(sc.artifacts.map((a) => a.snapshot.part).sort(), [1, 2]);
  assert.ok(sc.artifacts.every((a) => a.hasStructure === false && a.group === 'native'));
  assert.equal(sc.artifacts[0].bytes, 5);
  // 同组两卷同 method 但 legacy 适配不被不变量误伤（只读合成，不经 addArtifact）
  assert.equal(sc.versions[0].artifactIds.length, 2);

  // getTask 对 legacy 可查
  const got = store.getTask(h1.id);
  assert.equal(got.artifacts[0].id, a1.id);
  assert.deepEqual(got.jobs, []);
  // listTasks 默认含 legacy，可按 legacyOnly / includeLegacy 过滤
  assert.equal(store.listTasks().length, 3);
  assert.equal(store.listTasks({ includeLegacy: false }).length, 0);
  assert.equal(store.listTasks({ legacyOnly: true }).length, 3);
  // 不写 legacy 数据进 tasks/artifacts/jobs 目录
  assert.equal(existsSync(join(dataDir, 'tasks')), false);
  assert.equal(existsSync(join(dataDir, 'artifacts')), false);
  assert.equal(existsSync(join(dataDir, 'jobs')), false);
  const idx = readJson(join(dataDir, 'index.json'));
  assert.deepEqual(Object.keys(idx.tasks), []);
  assert.deepEqual(Object.keys(idx.artifacts), []);
  assert.deepEqual(Object.keys(idx.jobs), []);

  // --- 写操作全部拒绝 ---
  assert.throws(() => store.updateTask(h1.id, { title: '改名' }), (e) => e.code === 'E_LEGACY_READONLY' && e.status === 409);
  assert.throws(() => store.deleteTask(h1.id), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.restoreTask(h1.id), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.addVersion(h1.id, { source: { htmlName: 'x.html' } }), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.addArtifact(h1.id, 'v1', { method: 'standard' }), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.updateArtifact(a1.id, { label: 'x' }), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.retireArtifact(a1.id), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.addArtifact(h1.id, 'v1', { method: 'full', aiEnhanced: true, derivedFromArtifactId: a1.id }), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.createJob({ taskId: h1.id, artifactId: a1.id }), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.createJob({ taskId: sc.id, artifactId: sc.artifacts[0].id }), (e) => e.code === 'E_LEGACY_READONLY');
  assert.throws(() => store.retryJob('j_doesnotexist'), (e) => e.code === 'E_NOT_FOUND');
  // legacy artifact 可经 getArtifact 查到（只读）
  assert.equal(store.getArtifact(a1.id).legacy.isLegacy, true);
  assert.equal(store.getArtifact(sc.artifacts[0].id).method, 'snapshot');

  // 旧文件原样未动
  assert.equal(readText(join(dataDir, 'history.json')), beforeHistory);
  assert.equal(readText(join(w1, 'result-job1.json')), beforeScene);
  assert.deepEqual(readFileSync(join(outDir, '旧首页.rp')), beforeRpBytes);
});

test('legacy 与真实任务共存时列表清晰：legacy 始终只读，新任务正常写入', () => {
  const { dataDir, store } = mkEnv();
  writeFileSync(join(dataDir, 'history.json'), JSON.stringify([
    { id: 'old1', kind: 'html', status: 'done', title: '旧任务', rpName: 'old.rp', time: '2025-12-01T00:00:00.000Z' },
  ]), 'utf8');
  const c = store.createTask(baseInput({ title: '新任务' }));
  const all = store.listTasks();
  assert.equal(all.length, 2);
  assert.equal(all[0].id, c.taskId);
  assert.equal(all[1].legacy.isLegacy, true);
  assert.equal(all[1].legacy.readOnly, true);
  assert.equal(store.listTasks({ includeLegacy: false }).length, 1);
  const legacyTask = store.listLegacyEntries()[0];
  assert.equal(legacyTask.id, all[1].id);
  assert.throws(() => store.updateTask(legacyTask.id, { title: 'x' }), (e) => e.code === 'E_LEGACY_READONLY');
  // 新任务照常推进
  const done = store.transitionJob(c.job.id, 'running');
  assert.equal(done.status, 'running');
});

/* ---------------- 6. 杂项与错误 ---------------- */

test('参数与查找错误：不存在任务/Job/产物、非法 id、缺 DATA_DIR', () => {
  const { store, dataDir, outDir } = mkEnv();
  assert.throws(() => store.getTask('t_notexist'), (e) => e.code === 'E_NOT_FOUND' && e.status === 404);
  assert.throws(() => store.getTask('../evil'), (e) => e.code === 'E_INVALID_ARG');
  assert.throws(() => store.getJob('j_notexist'), (e) => e.code === 'E_NOT_FOUND');
  assert.throws(() => store.getArtifact('a_notexist'), (e) => e.code === 'E_NOT_FOUND');
  assert.throws(() => store.createTask({ id: 'legacy-x', title: 'x' }), (e) => e.code === 'E_INVALID_ARG');
  assert.throws(() => createTaskStore({ dataDir: '' }), (e) => e.code === 'E_INVALID_ARG');
  const c = store.createTask(baseInput());
  // 重复 id
  assert.throws(() => store.createTask(baseInput({ id: c.taskId })), (e) => e.code === 'E_DUPLICATE_ID');
  // 同 id 忽略大小写冲突
  const up = 'T_' + c.taskId.slice(2).toUpperCase();
  assert.throws(() => store.createTask(baseInput({ id: up })), (e) => e.code === 'E_DUPLICATE_ID');
  // 坏 kind
  assert.throws(() => store.createTask(baseInput({ kind: 'weird' })), (e) => e.code === 'E_INVALID_ARG');
  // 坏 method
  assert.throws(() => store.createTask(baseInput({ method: 'weird' })), (e) => e.code === 'E_INVALID_ARG');
  // 不存在的 version/task 的 job
  assert.throws(() => store.createJob({ taskId: c.taskId, versionId: 'v9', kind: 'convert' }), (e) => e.code === 'E_NOT_FOUND');
  // 坏 job kind
  assert.throws(() => store.createJob({ taskId: c.taskId, kind: 'weird' }), (e) => e.code === 'E_INVALID_ARG');
  // 损坏 JSON 文件 → E_CORRUPT
  writeFileSync(join(dataDir, 'jobs', c.job.id + '.json'), '{oops', 'utf8');
  assert.throws(() => store.getJob(c.job.id), (e) => e.code === 'E_CORRUPT' && e.status === 500);
  // 新实例也能发现损坏
  const store2 = createTaskStore({ dataDir, outDir });
  assert.throws(() => store2.getJob(c.job.id), (e) => e.code === 'E_CORRUPT');
});

test('createTask 支持 createJob:false、已有 job 参数、自定义 id；getTask 聚合 activeJobIds', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput({
    id: 't_custom_01', jobId: 'j_custom_01', artifactId: 'a_custom_01',
    job: { kind: 'convert', stage: 'queued', progress: { total: 5 }, request: { htmlBase64: 'x' } },
  }));
  assert.equal(c.taskId, 't_custom_01');
  assert.equal(c.job.id, 'j_custom_01');
  assert.equal(c.artifact.id, 'a_custom_01');
  assert.equal(c.job.progress.total, 5);
  assert.equal(c.job.request.htmlBase64, 'x');
  store.transitionJob(c.job.id, 'running');
  const t = store.getTask(c.taskId);
  assert.deepEqual(t.activeJobIds, [c.job.id]);
  assert.equal(t.status, 'running');
  const j = store.updateJob(c.job.id, { stage: 'derive', progress: { completed: 2, total: 5, label: '派生' }, logsRef: 'logs/x.log' });
  assert.equal(j.stage, 'derive');
  assert.equal(j.progress.completed, 2);
  assert.equal(store.getArtifact(c.artifact.id).stage, 'derive');
  assert.equal(store.getArtifact(c.artifact.id).progress.completed, 2);
  // updateJob 带 status 字段 → 走 transitionJob
  const fin = store.updateJob(c.job.id, { status: 'done', artifact: { relPath: 't/custom.rp', rpName: 'custom.rp', sha256: '88'.repeat(32), bytes: 1 } });
  assert.equal(fin.status, 'done');
  assert.equal(store.getArtifact(c.artifact.id).status, 'done');
  const t2 = store.getTask(c.taskId);
  assert.deepEqual(t2.activeJobIds, []);
  assert.equal(t2.status, 'done');
  // listTasks 摘要字段
  const s = store.listTasks({ includeLegacy: false })[0];
  assert.equal(s.id, 't_custom_01');
  assert.equal(s.artifactCount, 1);
  assert.equal(s.versionCount, 1);
  assert.equal(s.jobCount, 1);
});

test('done 后对 superseded 卷的旧 Job 继续写入不影响只读状态', () => {
  const { store } = mkEnv();
  const c = store.createTask(baseInput({ createJob: false }));
  const g1 = '1111111111111111';
  const g2 = '2222222222222222';
  const p1 = store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: g1 + '0000000000000000', snapshot: { part: 1, parts: 1 } });
  const j1 = store.createJob({ taskId: c.taskId, versionId: 'v1', artifactId: p1.id, kind: 'snapshot-scan' });
  store.transitionJob(j1.id, 'running');
  // 新组把 p1 supersede
  const p2 = store.addArtifact(c.taskId, 'v1', { method: 'snapshot', optionsHash: g2 + '0000000000000000', snapshot: { part: 1, parts: 1 } });
  assert.equal(store.getArtifact(p1.id).status, 'superseded');
  // 旧 job 跑完：产物仍 superseded，attempt 记录补全
  store.transitionJob(j1.id, 'done', { artifact: { relPath: 't/old.rp', rpName: 'old.rp', sha256: '99'.repeat(32), bytes: 7 } });
  const oldA = store.getArtifact(p1.id);
  assert.equal(oldA.status, 'superseded');
  assert.equal(oldA.attempts.length, 1);
  assert.equal(oldA.attempts[0].status, 'done');
  assert.equal(store.getArtifact(p2.id).status, 'queued');
});

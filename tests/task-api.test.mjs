// 裁页入画 · 任务 API 集成测试（真实 HTTP + 隔离 DATA_DIR/OUT/端口）
// 覆盖：建任务→详情→列表→幂等重放/冲突→Job 状态流转读到 done→新版本→产物复用/幂等→
//       源文件与预览图→structure 契约码→legacy 只读→软删/恢复→错误码→旧 /api/history 不受影响。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTaskStore } from '../lib/task-store.mjs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const TOKEN = 'task-api-test-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

test('共识 v3.1 任务 API：建/查/列/幂等/流转/版本/产物/源/预览/legacy/删恢复/错误码', { timeout: 90000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-task-api-'));
  const dataDir = path.join(iso, 'data');
  const outDir = path.join(iso, 'out');
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: dataDir, PROTO_OUT: outDir, PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage',
      PROTO_DISABLE_TASK_WORKER: '1', // 状态机测试用模拟 worker；真实转换由 task-worker.test.mjs 覆盖
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (b) => { err += String(b); });
  const base = `http://127.0.0.1:${port}`;
  const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };
  const api = async (method, p, body, headers = H) => {
    const r = await fetch(base + p, {
      method, headers,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON（HTML/图片） */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  try {
    // ---- 启动（隔离实例）----
    let up = false;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) break;
      try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch { /* retry */ }
      await sleep(150);
    }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));

    // ---- 鉴权 ----
    assert.equal((await api('GET', '/api/tasks', undefined, {})).status, 401, '无 token 必须 401');

    // ---- 建任务（客户端 taskId + clientRequestId 幂等）----
    const createBody = {
      id: 't_api_1', title: '接口测试任务', kind: 'web', method: 'full',
      source: { previewKey: 'pk_api_1', htmlName: 'index.html' }, clientRequestId: 'cr-create-1',
    };
    const c1 = await api('POST', '/api/tasks', createBody);
    assert.equal(c1.status, 200, c1.text);
    assert.equal(c1.json.ok, true);
    assert.equal(c1.json.taskId, 't_api_1');
    assert.equal(c1.json.versionId, 'v1');
    assert.equal(c1.json.artifactIds.length, 1);
    assert.equal(c1.json.jobIds.length, 1);
    const aid1 = c1.json.artifactIds[0];
    const job1 = c1.json.jobIds[0];
    assert.ok(fs.existsSync(path.join(dataDir, 'tasks', 't_api_1', 'task.json')), '任务应落在隔离 DATA_DIR');
    assert.ok(!fs.existsSync(path.join(DIR, 'tasks', 't_api_1')), '不得写进项目目录');
    // 幂等重放：body 完全一致
    const c2 = await api('POST', '/api/tasks', createBody);
    assert.equal(c2.status, 200);
    assert.deepEqual(c2.json, c1.json, '同 clientRequestId 重放必须返回相同 body');
    // 幂等冲突
    const c3 = await api('POST', '/api/tasks', { ...createBody, title: '换了内容' });
    assert.equal(c3.status, 409);
    assert.equal(c3.json.ok, false);
    assert.equal(c3.json.code, 'E_IDEMPOTENCY_CONFLICT');

    // ---- 详情形状（V1 固定顶层）----
    const d1 = await api('GET', '/api/tasks/t_api_1');
    assert.equal(d1.status, 200, d1.text);
    assert.equal(d1.json.ok, true);
    // interactionSummary 为新增字段（交互语义透出，见 tests/hover-hidden-group.test.mjs）：无产物摘要时为 null，不破坏旧字段
    assert.deepEqual(Object.keys(d1.json).sort(), ['activeJobIds', 'activeJobs', 'artifacts', 'drafts', 'interactionSummary', 'ok', 'task', 'versions'].sort());
    assert.equal(d1.json.interactionSummary, null);
    assert.equal(d1.json.task.id, 't_api_1');
    assert.equal(d1.json.task.kind, 'web');
    assert.equal(d1.json.versions.length, 1);
    assert.equal(d1.json.versions[0].n, 1);
    assert.equal(d1.json.artifacts.length, 1);
    assert.equal(d1.json.artifacts[0].method, 'full');
    assert.equal(d1.json.artifacts[0].status, 'queued');
    assert.deepEqual(d1.json.activeJobIds, [job1]);

    // ---- 列表（含过滤）----
    const l1 = await api('GET', '/api/tasks?kind=web');
    assert.equal(l1.status, 200);
    assert.ok(l1.json.tasks.some((t) => t.id === 't_api_1'), '列表应包含新任务');
    assert.equal(l1.json.total, l1.json.tasks.length);
    const l2 = await api('GET', '/api/tasks?kind=checkup');
    assert.ok(!l2.json.tasks.some((t) => t.id === 't_api_1'));

    // ---- Job 状态流转（同 DATA_DIR 的 store 实例推进，模拟 worker）----
    const worker = createTaskStore({ dataDir, outDir });
    worker.transitionJob(job1, 'running');
    worker.transitionJob(job1, 'done', {
      artifact: { relPath: 't_api_1/v1.rp', internalDir: 't_api_1/v1', rpName: 't_api_1/v1.rp', sha256: 'a'.repeat(64), bytes: 123, pageCount: 1 },
    });
    const j1 = await api('GET', '/api/jobs/' + job1);
    assert.equal(j1.status, 200);
    assert.equal(j1.json.ok, true);
    assert.equal(j1.json.job.id, job1);
    assert.equal(j1.json.job.status, 'done');
    const d2 = await api('GET', '/api/tasks/t_api_1');
    assert.equal(d2.json.artifacts[0].status, 'done');
    assert.equal(d2.json.artifacts[0].relPath, 't_api_1/v1.rp');
    assert.deepEqual(d2.json.activeJobIds, []);
    assert.deepEqual(d2.json.activeJobs, []);

    // ---- 新版本（reconvert + method 自动建产物/Job，幂等）----
    const vBody = { op: 'reconvert', rpVersion: 9, method: 'standard', clientRequestId: 'cr-v2' };
    const v1r = await api('POST', '/api/tasks/t_api_1/versions', vBody);
    assert.equal(v1r.status, 200, v1r.text);
    assert.equal(v1r.json.ok, true);
    assert.equal(v1r.json.versionId, 'v2');
    assert.equal(v1r.json.version.n, 2);
    assert.equal(v1r.json.artifactIds.length, 1);
    assert.equal(v1r.json.jobIds.length, 1);
    const v1r2 = await api('POST', '/api/tasks/t_api_1/versions', vBody);
    assert.deepEqual(v1r2.json, v1r.json, '建版本幂等重放 body 相同');
    const d3 = await api('GET', '/api/tasks/t_api_1');
    assert.equal(d3.json.versions.length, 2, '幂等重放不得新建版本');
    assert.equal(d3.json.task.currentVersionId, 'v2');
    assert.equal(d3.json.task.viewedVersionId, 'v2');
    const vl = await api('GET', '/api/tasks/t_api_1/versions');
    assert.equal(vl.status, 200);
    assert.equal(vl.json.versions.length, 2);
    const vg = await api('GET', '/api/tasks/t_api_1/versions/v1');
    assert.equal(vg.status, 200);
    assert.equal(vg.json.version.id, 'v1');

    // ---- 同 Version 追加产物：复用 / 新建 / 幂等 ----
    const reuse1 = await api('POST', '/api/tasks/t_api_1/versions/v1/artifacts', { method: 'full' });
    assert.equal(reuse1.status, 200, reuse1.text);
    assert.equal(reuse1.json.reused, true);
    assert.deepEqual(reuse1.json.existingArtifactIds, [aid1]);
    assert.deepEqual(reuse1.json.jobIds, []);
    // 改 rpVersion 的同 method → reused + ignoredRequest + hint
    const reuse2 = await api('POST', '/api/tasks/t_api_1/versions/v1/artifacts', { method: 'full', rpVersion: 9 });
    assert.equal(reuse2.status, 200);
    assert.equal(reuse2.json.reused, true);
    assert.deepEqual(reuse2.json.existingArtifactIds, [aid1]);
    assert.ok(reuse2.json.ignoredRequest && reuse2.json.ignoredRequest.rpVersionRequested === 9);
    assert.match(reuse2.json.hint, /重转生成新版本/);
    // 新 method → 新产物 + derive Job
    const addBody = { method: 'standard', clientRequestId: 'cr-art-1' };
    const a1 = await api('POST', '/api/tasks/t_api_1/versions/v1/artifacts', addBody);
    assert.equal(a1.status, 200, a1.text);
    assert.equal(a1.json.reused, false);
    assert.equal(a1.json.retried, false);
    assert.equal(a1.json.artifactIds.length, 1);
    assert.equal(a1.json.jobIds.length, 1);
    const a1again = await api('POST', '/api/tasks/t_api_1/versions/v1/artifacts', addBody);
    assert.deepEqual(a1again.json, a1.json, '产物追加幂等重放 body 相同');
    const aConflict = await api('POST', '/api/tasks/t_api_1/versions/v1/artifacts', { method: 'standard', clientRequestId: 'cr-art-1', rpVersion: 9 });
    assert.equal(aConflict.status, 409);
    assert.equal(aConflict.json.code, 'E_IDEMPOTENCY_CONFLICT');
    const d4 = await api('GET', '/api/tasks/t_api_1');
    assert.equal(d4.json.artifacts.length, 3, 'v1 full + v2 standard + v1 standard；幂等重放不得新建产物');
    assert.equal(d4.json.artifacts.find((a) => a.id === a1.json.artifactIds[0]).method, 'standard');
    const addJob = a1.json.jobIds[0];
    assert.ok(d4.json.activeJobIds.includes(addJob), '新产物应有进行中 Job');
    const delJob = await api('GET', '/api/jobs/' + addJob);
    assert.equal(delJob.json.job.kind, 'derive');

    // ---- 失败重试：同 artifactId、新 jobId ----
    const snapshotAid = a1.json.artifactIds[0];
    const snapshotJob = addJob;
    worker.transitionJob(snapshotJob, 'running');
    worker.transitionJob(snapshotJob, 'failed', { error: '模拟失败' });
    const failedJob = await api('GET', '/api/jobs/' + snapshotJob);
    assert.equal(failedJob.status, 200);
    assert.equal(failedJob.json.job.status, 'failed');
    const retry = await api('POST', '/api/jobs/' + snapshotJob + '/retry', { clientRequestId: 'cr-retry-1' });
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.json.ok, true);
    assert.equal(retry.json.job.artifactId, snapshotAid);
    assert.equal(retry.json.job.kind, 'derive', '重试继承原 kind');
    assert.equal(retry.json.job.retryOfJobId, snapshotJob);
    assert.equal(retry.json.job.attempt, failedJob.json.job.attempt + 1);
    const retryAgain = await api('POST', '/api/jobs/' + snapshotJob + '/retry', { clientRequestId: 'cr-retry-1' });
    assert.deepEqual(retryAgain.json, retry.json, 'retry 幂等重放 body 相同');
    const retriedJobs = await api('GET', '/api/tasks/t_api_1/jobs');
    assert.equal(retriedJobs.json.jobs.filter((j) => j.retryOfJobId === snapshotJob).length, 1, '幂等重放不得新建重试 Job');
    // 新重试 Job 可取消
    const cancelRetry = await api('POST', '/api/jobs/' + retry.json.job.id + '/cancel', {});
    assert.equal(cancelRetry.status, 200, cancelRetry.text);
    assert.ok(['canceled', 'queued', 'running', 'done'].includes(cancelRetry.json.job.status));
    // done 的 Job 不可 retry → 409 E_JOB_NOT_RETRYABLE
    const retryDone = await api('POST', '/api/jobs/' + job1 + '/retry', {});
    assert.equal(retryDone.status, 409);
    assert.equal(retryDone.json.code, 'E_JOB_NOT_RETRYABLE');

    // ---- PATCH 任务（标题、viewedVersionId）----
    const p1 = await api('PATCH', '/api/tasks/t_api_1', { title: '改名后的任务', viewedVersionId: 'v1' });
    assert.equal(p1.status, 200, p1.text);
    assert.equal(p1.json.ok, true);
    assert.equal(p1.json.task.name || p1.json.task.title, '改名后的任务');
    const d5 = await api('GET', '/api/tasks/t_api_1');
    assert.equal(d5.json.task.viewedVersionId, 'v1');
    assert.equal(d5.json.task.currentVersionId, 'v2');

    // ---- POST /api/tasks/convert：htmlBase64 → 源文件可读 ----
    const html = '<!doctype html><html><head><title>源页测试</title></head><body><h1 id="mark">HELLO_API</h1></body></html>';
    const cv = await api('POST', '/api/tasks/convert', {
      clientRequestId: 'cr-convert-1', name: '转换任务', method: 'full',
      htmlBase64: Buffer.from(html, 'utf8').toString('base64'),
    });
    assert.equal(cv.status, 200, cv.text);
    assert.equal(cv.json.ok, true);
    assert.ok(cv.json.taskId && cv.json.versionId === 'v1' && cv.json.jobIds.length === 1 && cv.json.artifacts.length === 1, cv.text);
    const tid = cv.json.taskId;
    const cvAid = cv.json.artifactIds[0];
    const cvAgain = await api('POST', '/api/tasks/convert', {
      clientRequestId: 'cr-convert-1', name: '转换任务', method: 'full',
      htmlBase64: Buffer.from(html, 'utf8').toString('base64'),
    });
    assert.deepEqual(cvAgain.json, cv.json, 'convert 幂等重放 body 相同');
    assert.ok(fs.existsSync(path.join(outDir, tid, 'v1', 'source.html')), '源文件应落在隔离 OUT');
    // 直接带 htmlBase64 的 POST /api/tasks
    const cvx = await api('POST', '/api/tasks', {
      id: 't_api_2', name: '直建任务', method: 'full',
      htmlBase64: Buffer.from('<title>直建</title><p>DIRECT</p>', 'utf8').toString('base64'),
    });
    assert.equal(cvx.status, 200, cvx.text);
    assert.equal(cvx.json.taskId, 't_api_2');
    const srcX = await api('GET', '/api/tasks/t_api_2/versions/v1/source');
    assert.equal(srcX.status, 200);
    assert.match(srcX.text, /DIRECT/);

    // ---- 源文件接口：内容 + 沙箱 CSP ----
    const src = await api('GET', `/api/tasks/${tid}/versions/v1/source`);
    assert.equal(src.status, 200, src.text);
    assert.match(src.headers.get('content-type') || '', /text\/html/);
    assert.match(src.text, /HELLO_API/);
    const csp = src.headers.get('content-security-policy') || '';
    assert.match(csp, /sandbox/);
    assert.ok(!/allow-same-origin/.test(csp), '源网页不得同源执行');
    // 旧任务无源文件 → 404 E_SOURCE_MISSING
    const missingSrc = await api('GET', '/api/tasks/t_api_1/versions/v1/source');
    assert.equal(missingSrc.status, 404);
    assert.equal(missingSrc.json.code, 'E_SOURCE_MISSING');
    const missingVer = await api('GET', `/api/tasks/${tid}/versions/v9/source`);
    assert.equal(missingVer.status, 404);
    assert.equal(missingVer.json.code, 'E_NOT_FOUND');

    // ---- 产物预览图：从 OUT 实际文件读取；缺图 404 不伪造 ----
    const dcv = await api('GET', `/api/tasks/${tid}`);
    const cvArt = dcv.json.artifacts[0];
    const noPrev = await api('GET', `/api/artifacts/${cvAid}/preview`);
    assert.equal(noPrev.status, 404);
    assert.equal(noPrev.json.code, 'E_NO_PAGE_PREVIEW');
    // 放一张真实 PNG 到 OUT/<previewKey>/page-1.png 与 OUT/<task>/<ver>/01-preview.png
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f030005fe02fea7d6a4c10000000049454e44ae426082', 'hex');
    const pk = dcv.json.versions[0].source.previewKey;
    fs.mkdirSync(path.join(outDir, pk), { recursive: true });
    fs.writeFileSync(path.join(outDir, pk, 'page-1.png'), png);
    const prev = await api('GET', `/api/artifacts/${cvAid}/preview?page=1`);
    assert.equal(prev.status, 200, prev.text.slice(0, 300));
    assert.match(prev.headers.get('content-type') || '', /image\/png/);
    assert.equal(prev.headers.get('cache-control'), 'private, no-cache');
    const etag = prev.headers.get('etag');
    assert.ok(etag, '预览图应带 ETag');
    const prev304 = await api('GET', `/api/artifacts/${cvAid}/preview?page=1`, undefined, { ...H, 'If-None-Match': etag });
    assert.equal(prev304.status, 304);
    // 任务作用域预览别名
    const prev2 = await fetch(base + `/api/tasks/${tid}/artifacts/${cvAid}/preview?page=1`, { headers: { 'X-Caiye-Token': TOKEN } });
    assert.equal(prev2.status, 200);
    assert.equal((await prev2.arrayBuffer()).byteLength, png.length);
    // pages
    const pages = await api('GET', `/api/artifacts/${cvAid}/pages`);
    assert.equal(pages.status, 200);
    assert.equal(pages.json.artifactId, cvAid);

    // ---- structure：无结构 → 404 E_NO_STRUCTURE（不伪造）----
    const st = await api('GET', `/api/artifacts/${cvAid}/structure?page=1`);
    assert.equal(st.status, 404);
    assert.equal(st.json.code, 'E_NO_STRUCTURE');

    // ---- 未实现域显式 501（不假装成功）----
    const ai = await api('POST', '/api/tasks/ai-drafts', { prompt: 'x' });
    assert.equal(ai.status, 501);
    assert.equal(ai.json.code, 'E_NOT_IMPLEMENTED');

    // ---- legacy 只读：能列、能读，不能改/删/加版本 ----
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'history.json'), JSON.stringify([
      { id: 'old-job-1', title: '旧任务只读', kind: 'html', status: 'done', time: '2026-01-01T00:00:00.000Z', rpName: 'old.rp', htmlName: 'old.html', pages: 1, preview: '/api/preview?name=old-job-1' },
    ]), 'utf8');
    const l3 = await api('GET', '/api/tasks?includeLegacy=1');
    assert.equal(l3.status, 200, l3.text);
    const legacyRow = l3.json.tasks.find((t) => typeof t.id === 'string' && t.id.startsWith('legacy-h-'));
    assert.ok(legacyRow, '列表应包含 legacy 条目');
    const ld = await api('GET', '/api/tasks/' + legacyRow.id);
    assert.equal(ld.status, 200, ld.text);
    assert.equal(ld.json.ok, true);
    assert.equal(ld.json.task.legacy.isLegacy, true);
    assert.equal(ld.json.artifacts[0].legacy.isLegacy, true);
    assert.equal(ld.json.artifacts[0].method, 'full');
    const lp = await api('PATCH', '/api/tasks/' + legacyRow.id, { title: '想改旧任务' });
    assert.equal(lp.status, 409);
    assert.equal(lp.json.ok, false);
    assert.equal(lp.json.code, 'E_LEGACY_READONLY');
    const ldel = await api('DELETE', '/api/tasks/' + legacyRow.id);
    assert.equal(ldel.status, 409);
    assert.equal(ldel.json.code, 'E_LEGACY_READONLY');
    const lver = await api('POST', '/api/tasks/' + legacyRow.id + '/versions', { op: 'reconvert', method: 'full' });
    assert.equal(lver.status, 409);
    assert.equal(lver.json.code, 'E_LEGACY_READONLY');
    const lart = await api('POST', '/api/tasks/' + legacyRow.id + '/versions/v1/artifacts', { method: 'standard' });
    assert.equal(lart.status, 409);
    assert.equal(lart.json.code, 'E_LEGACY_READONLY');
    const lstruct = await api('GET', `/api/artifacts/${ld.json.artifacts[0].id}/structure?page=1`);
    assert.equal(lstruct.status, 404);
    assert.equal(lstruct.json.code, 'E_NO_STRUCTURE');

    // ---- 软删 / 恢复 ----
    const del = await api('DELETE', '/api/tasks/t_api_1');
    assert.equal(del.status, 200, del.text);
    assert.equal(del.json.ok, true);
    const l4 = await api('GET', '/api/tasks');
    assert.ok(!l4.json.tasks.some((t) => t.id === 't_api_1'), '默认列表不含已删任务');
    const l5 = await api('GET', '/api/tasks?deleted=1');
    assert.ok(l5.json.tasks.some((t) => t.id === 't_api_1' && t.deletedAt), 'deleted=1 应含回收站任务');
    // 删除后改任务/加版本/加产物都应被拒
    const pd = await api('PATCH', '/api/tasks/t_api_1', { title: '删了还想改' });
    assert.ok(pd.status === 409 || pd.status === 404, '已删任务不可改，实际 ' + pd.status + ' ' + pd.text);
    assert.equal(pd.json.ok, false);
    const rest = await api('POST', '/api/tasks/t_api_1/restore', {});
    assert.equal(rest.status, 200, rest.text);
    assert.equal(rest.json.ok, true);
    assert.equal(rest.json.task.deletedAt, null);
    const back = await api('GET', '/api/tasks/t_api_1');
    assert.equal(back.status, 200);
    assert.equal(back.json.task.id, 't_api_1');
    // 任务下 Job 列表
    const tj = await api('GET', '/api/tasks/t_api_1/jobs');
    assert.equal(tj.status, 200, tj.text);
    assert.ok(Array.isArray(tj.json.jobs) && tj.json.jobs.length >= 3);

    // ---- 错误码 ----
    const nf = await api('GET', '/api/tasks/no-such-task');
    assert.equal(nf.status, 404);
    assert.deepEqual([nf.json.ok, nf.json.code], [false, 'E_NOT_FOUND']);
    const nj = await api('GET', '/api/jobs/no-such-job');
    assert.equal(nj.status, 404);
    assert.equal(nj.json.code, 'E_NOT_FOUND');
    const na = await api('GET', '/api/artifacts/no-such-artifact');
    assert.equal(na.status, 404);
    assert.equal(na.json.code, 'E_NOT_FOUND');
    const badJson = await api('POST', '/api/tasks', '{not-json');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.ok, false);
    assert.equal(badJson.json.code, 'E_BAD_JSON');
    const badBody = await api('POST', '/api/tasks', [1, 2, 3]);
    assert.equal(badBody.status, 400);
    assert.equal(badBody.json.code, 'E_INVALID_ARG');
    const badConv = await api('POST', '/api/tasks/convert', { method: 'full' });
    assert.equal(badConv.status, 400);
    assert.equal(badConv.json.code, 'E_INVALID_ARG');
    const badMethod = await api('GET', '/api/tasks/t_api_1/versions/v1/source', undefined, {});
    assert.equal(badMethod.status, 401);
    const nfSub = await api('GET', '/api/tasks/t_api_1/whatever');
    assert.equal(nfSub.status, 404);
    assert.equal(nfSub.json.code, 'E_NOT_FOUND');

    // ---- 旧接口不受影响 ----
    const oldHist = await api('GET', '/api/history');
    assert.equal(oldHist.status, 200, '旧 /api/history 应仍可用：' + oldHist.text.slice(0, 200));
    assert.ok(oldHist.json && oldHist.json.ok !== false);

    // ---- 数据隔离：新数据只在隔离目录 ----
    for (const sub of ['tasks', 'artifacts', 'jobs']) {
      assert.ok(fs.existsSync(path.join(dataDir, sub)), `${sub} 目录应在 DATA_DIR 下`);
    }
    assert.ok(fs.existsSync(path.join(dataDir, 'idempotency')), 'idempotency 目录应在 DATA_DIR 下');
  } finally {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((r) => { const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 2500); child.once('exit', () => { clearTimeout(t); r(); }); });
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

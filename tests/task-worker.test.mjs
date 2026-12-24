/**
 * task-worker.test.mjs — 新任务 API 后台 worker 单测（node:test，无第三方依赖）
 * 运行：node --test tests/task-worker.test.mjs
 * 用 os.tmpdir() 隔离目录，不触发真实转换/正式数据。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskStore } from '../lib/task-store.mjs';
import { createTaskWorker } from '../lib/task-worker.mjs';

function mkEnv(method = 'standard') {
  const root = mkdtempSync(join(tmpdir(), 'cyrh-worker-'));
  const dataDir = join(root, 'data');
  const outDir = join(root, 'out');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const store = createTaskStore({ dataDir, outDir });
  const htmlFile = join(root, 'index.html');
  writeFileSync(htmlFile, '<!doctype html><html><body><h1>测试页</h1></body></html>', 'utf8');
  const created = store.createTask({
    title: '测试页', kind: 'web', method, rpVersionRequested: 11,
    source: { htmlName: 'index.html', htmlPath: htmlFile, htmlBytes: 64 },
  });
  return { root, dataDir, outDir, store, created, htmlFile };
}

function fakeConvert(outDir, rpName = '测试页.rp') {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    const stamp = 'html-testw1';
    mkdirSync(join(outDir, stamp), { recursive: true });
    writeFileSync(join(outDir, `${stamp}.rp`), Buffer.from('fake-rp-bytes'));
    writeFileSync(join(outDir, stamp, 'page_1.png'), Buffer.from('png'));
    writeFileSync(join(outDir, stamp, 'compile-plan.json'), JSON.stringify({
      pages: [{ pageName: '第1页', canvas: { w: 1440, h: 900 } }, { pageName: '第2页', canvas: { w: 1440, h: 900 } }],
    }));
    writeFileSync(join(outDir, rpName), Buffer.from('fake-rp-bytes'));
    return { ok: true, rpPath: join(outDir, `${stamp}.rp`), rpName, rpVersionUsed: 11, warnings: ['w1'], elapsedMs: 12 };
  };
  fn.calls = calls;
  return fn;
}

test('standard：queued → running → done，写回 artifact rpName/internalDir/pages/bytes/sha256', async () => {
  const env = mkEnv();
  const convert = fakeConvert(env.outDir);
  const worker = createTaskWorker({ store: env.store, convert, outDir: env.outDir, pollMs: 1000 });
  const queued = env.store.listJobs({ status: 'queued' });
  assert.equal(queued.length, 1);
  const r = await worker.runJob(queued[0]);
  assert.equal(r.ok, true);
  assert.equal(convert.calls.length, 1);
  assert.match(convert.calls[0].name, /\.html$/);
  const job = env.store.getJob(queued[0].id);
  assert.equal(job.status, 'done');
  assert.equal(job.result.rpName, '测试页.rp');
  assert.equal(job.result.pageCount, 2);
  const art = env.store.getArtifact(env.created.artifact.id);
  assert.equal(art.relPath, '测试页.rp');
  assert.equal(art.rpName, '测试页.rp');
  assert.equal(art.internalDir, 'html-testw1');
  assert.equal(art.pageCount, 2);
  assert.equal(art.pages[0].name, '第1页');
  assert.equal(art.pages[0].shotUrl, 'html-testw1/page_1.png');
  assert.equal(art.pages[0].width, 1440);
  assert.equal(art.bytes, 13);
  assert.equal(art.sha256.length, 64);
  assert.equal(art.rpVersionUsed, 11);
});

test('full：不假装成功，job failed 且 E_NOT_READY，不调用 convert', async () => {
  for (const m of ['full']) {
    const env = mkEnv(m);
    const convert = fakeConvert(env.outDir);
    const worker = createTaskWorker({ store: env.store, convert, outDir: env.outDir });
    const job = env.store.listJobs({ status: 'queued' })[0];
    const r = await worker.runJob(job);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'E_NOT_READY');
    assert.equal(convert.calls.length, 0);
    const j2 = env.store.getJob(job.id);
    assert.equal(j2.status, 'failed');
    assert.equal(j2.error.code, 'E_NOT_READY');
  }
});

test('convert 返回 ok:false：job failed，带错误码与提示', async () => {
  const env = mkEnv();
  const convert = async () => ({ ok: false, code: 'E_NO_CONTENT', error: '没有可提取内容', hint: '换完整网页' });
  const worker = createTaskWorker({ store: env.store, convert, outDir: env.outDir });
  const job = env.store.listJobs({ status: 'queued' })[0];
  const r = await worker.runJob(job);
  assert.equal(r.ok, false);
  const j2 = env.store.getJob(job.id);
  assert.equal(j2.status, 'failed');
  assert.equal(j2.error.code, 'E_NO_CONTENT');
  assert.equal(j2.error.message, '没有可提取内容');
  assert.equal(j2.error.hint, '换完整网页');
});

test('convert 抛异常 / 未产出 rp：job failed，不留下 running', async () => {
  const env = mkEnv();
  let worker = createTaskWorker({ store: env.store, convert: async () => { throw new Error('boom'); }, outDir: env.outDir });
  let job = env.store.listJobs({ status: 'queued' })[0];
  let r = await worker.runJob(job);
  assert.equal(r.ok, false);
  assert.equal(env.store.getJob(job.id).status, 'failed');
  assert.equal(env.store.getJob(job.id).error.message, 'boom');

  const env2 = mkEnv();
  worker = createTaskWorker({ store: env2.store, convert: async () => ({ ok: true }), outDir: env2.outDir });
  job = env2.store.listJobs({ status: 'queued' })[0];
  r = await worker.runJob(job);
  assert.equal(r.error.code, 'E_NO_OUTPUT');
  assert.equal(env2.store.getJob(job.id).status, 'failed');
});

test('running 中被取消：转换返回后落 canceled，不写回 done、不覆盖产物元数据', async () => {
  const env = mkEnv();
  const base = fakeConvert(env.outDir);
  const convert = async (args) => {
    const res = await base(args);
    // 模拟用户在转换进行中点「取消」：cancelJob 对 running 只打 canceledRequested
    env.store.cancelJob(args.job.id);
    return res;
  };
  const worker = createTaskWorker({ store: env.store, convert, outDir: env.outDir });
  const queued = env.store.listJobs({ status: 'queued' });
  const r = await worker.runJob(queued[0]);
  assert.equal(r.ok, false);
  assert.equal(r.canceled, true);
  const job = env.store.getJob(queued[0].id);
  assert.equal(job.status, 'canceled');
  assert.equal(job.error.code, 'E_CANCELED');
  assert.equal(job.result ?? undefined, undefined);
  const art = env.store.getArtifact(env.created.artifact.id);
  assert.equal(art.status, 'canceled');
  assert.ok(!art.bytes);
});

test('tick 只领取 queued，done 后不重复执行；无任务时返回 null', async () => {
  const env = mkEnv();
  const convert = fakeConvert(env.outDir);
  const worker = createTaskWorker({ store: env.store, convert, outDir: env.outDir });
  const first = await worker.tick();
  assert.equal(first.ok, true);
  const second = await worker.tick();
  assert.equal(second, null);
  assert.equal(convert.calls.length, 1);
  assert.equal(env.store.listJobs({ status: 'queued' }).length, 0);
  assert.equal(env.store.listJobs({ status: 'done' }).length, 1);
});

test('源 HTML 丢失：failed E_SOURCE_MISSING；取消的任务不会再被领取', async () => {
  const env = mkEnv();
  env.store.cancelJob(env.created.job.id);
  const convert = fakeConvert(env.outDir);
  const worker = createTaskWorker({ store: env.store, convert, outDir: env.outDir });
  assert.equal(await worker.tick(), null);
  assert.equal(convert.calls.length, 0);

  const env2 = mkEnv();
  // 直接删除 html 源文件，再建一个任务
  writeFileSync(env2.htmlFile, 'x');
  const c2 = env2.store.updateTask(env2.created.taskId, {});
  void c2;
  // 用假 store 简化：显式删除 html
  const { unlinkSync } = await import('node:fs');
  unlinkSync(env2.htmlFile);
  const worker2 = createTaskWorker({ store: env2.store, convert: fakeConvert(env2.outDir), outDir: env2.outDir });
  const r = await worker2.tick();
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'E_SOURCE_MISSING');
  assert.equal(env2.store.getJob(env2.created.job.id).status, 'failed');
});

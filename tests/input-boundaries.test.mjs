// 异常输入 / 边界 / 安全：入口拒绝空内容、非网页文本与超 8MB 网页；畸形任务参数、非法 ID/路径穿越与未知产物/越界页码返回可读 4xx，服务不崩。
// 真实 HTTP + 隔离 PORT / PROTO_DATA / PROTO_OUT / PROTO_API_TOKEN；worker 关闭，避免后台转换干扰。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const TOKEN = 'input-boundaries-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>边界测试页</title></head><body><button id="b">按钮</button></body></html>`;
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const isReadableError = (r) => {
  assert.ok(r.json && typeof r.json === 'object' && !Array.isArray(r.json), '应返回 JSON 对象：' + r.text.slice(0, 200));
  assert.equal(r.json.ok, false, '错误响应 ok 应为 false');
  assert.equal(typeof r.json.error, 'string', 'error 应是字符串');
  assert.ok(r.json.error.trim().length > 0, 'error 应是非空可读文本');
  assert.doesNotMatch(r.json.error, /\n\s+at /, 'error 不应是堆栈');
};

let iso = '';
let child = null;
let base = '';
let err = '';
const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN, 'Accept-Language': 'zh-CN,zh;q=0.9' };
const seed = {};

const api = async (method, p, body, { rawBody = false } = {}) => {
  const init = { method, headers: H };
  if (body !== undefined) init.body = rawBody ? body : JSON.stringify(body);
  const r = await fetch(base + p, init);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
};

test.before(async () => {
  iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-input-boundaries-'));
  const port = await freePort();
  child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_DISABLE_TASK_WORKER: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (b) => { err += String(b); });
  base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) break;
    try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));
  // 正常 convert 建一个共享任务（createJob:false，不启动后台转换），供后续快照/产物/路径用例读取。
  const created = await api('POST', '/api/tasks/convert', { htmlBase64: b64(HTML), name: '边界测试页.html', method: 'full', createJob: false, clientRequestId: 'boundaries-seed' });
  assert.equal(created.status, 200, JSON.stringify(created.json).slice(0, 200));
  assert.equal(created.json.ok, true);
  seed.tid = created.json.taskId;
  seed.vid = created.json.versionId;
  seed.aid = (created.json.artifactIds || [])[0];
  assert.ok(seed.tid && seed.vid && seed.aid, '正常 convert 应返回 taskId/versionId/artifactIds');
});

test.after(async () => {
  try { if (child) child.kill('SIGTERM'); } catch {}
  await sleep(300);
  try { if (iso) fs.rmSync(iso, { recursive: true, force: true }); } catch {}
});

test('import-html：空内容、缺字段、纯文本与非 HTML 内容返回 400 可读 error', { timeout: 60000 }, async () => {
  const empty = [
    ['缺字段', {}],
    ['仅空白 html', { html: '   ' }],
  ];
  for (const [label, body] of empty) {
    const r = await api('POST', '/api/import-html', body);
    assert.equal(r.status, 400, label + '：' + r.text.slice(0, 200));
    isReadableError(r);
    assert.match(r.json.error, /空|empty|0 字节/i, label + ' 应提示没有网页内容：' + r.json.error);
  }
  const notHtml = [
    ['html 纯文本', { html: 'hello plain text, not html' }],
    ['htmlBase64 纯文本', { htmlBase64: b64('hello plain text') }],
    ['htmlBase64 乱码', { htmlBase64: '!!!not-base64!!!' }],
  ];
  for (const [label, body] of notHtml) {
    const r = await api('POST', '/api/import-html', body);
    assert.equal(r.status, 400, label + '：' + r.text.slice(0, 200));
    isReadableError(r);
    assert.match(r.json.error, /不是网页|not .*html/i, label + ' 应提示不是网页：' + r.json.error);
  }
});

test('超过 8MB 的网页在 import-html / convert 入口返回 413 可读 E_TOO_LARGE', { timeout: 120000 }, async () => {
  const big = '<!doctype html><html><body>' + 'a'.repeat(8 * 1024 * 1024) + '</body></html>';
  const imp = await api('POST', '/api/import-html', { html: big });
  assert.equal(imp.status, 413, imp.text.slice(0, 200));
  isReadableError(imp);
  assert.equal(imp.json.code, 'E_TOO_LARGE');
  assert.match(imp.json.error, /8\s*MB/i);
  assert.ok(typeof imp.json.hint === 'string' && imp.json.hint.length > 0, '应带可操作 hint');

  const conv = await api('POST', '/api/tasks/convert', { htmlBase64: b64(big), createJob: false });
  assert.equal(conv.status, 413, conv.text.slice(0, 200));
  isReadableError(conv);
  assert.equal(conv.json.code, 'E_PAYLOAD_TOO_LARGE');
  assert.match(conv.json.error, /8\s*MB/i);
});

test('任务/转换创建入口：缺 html、非法 taskId/previewKey、坏 JSON、非对象请求体返回 400', { timeout: 60000 }, async () => {
  const missing = await api('POST', '/api/tasks/convert', {});
  assert.equal(missing.status, 400);
  isReadableError(missing);
  assert.equal(missing.json.code, 'E_INVALID_ARG');
  assert.match(missing.json.error, /htmlBase64|html/i);

  const missingEmpty = await api('POST', '/api/tasks/convert', { htmlBase64: '' });
  assert.equal(missingEmpty.status, 400);
  isReadableError(missingEmpty);
  assert.equal(missingEmpty.json.code, 'E_INVALID_ARG');

  const badTaskId = await api('POST', '/api/tasks/convert', { htmlBase64: b64(HTML), taskId: '../evil', createJob: false });
  assert.equal(badTaskId.status, 400);
  isReadableError(badTaskId);
  assert.equal(badTaskId.json.code, 'E_INVALID_ARG');
  assert.match(badTaskId.json.error, /taskId/i);

  const badPreview = await api('POST', '/api/tasks/convert', { htmlBase64: b64(HTML), source: { previewKey: '../evil' }, createJob: false });
  assert.equal(badPreview.status, 400);
  isReadableError(badPreview);
  assert.equal(badPreview.json.code, 'E_INVALID_ARG');
  assert.match(badPreview.json.error, /previewKey/i);

  const postBadId = await api('POST', '/api/tasks', { id: '../evil' });
  assert.equal(postBadId.status, 400);
  isReadableError(postBadId);
  assert.equal(postBadId.json.code, 'E_INVALID_ARG');
  assert.match(postBadId.json.error, /taskId/i);

  const postLongId = await api('POST', '/api/tasks', { id: 'a'.repeat(65) });
  assert.equal(postLongId.status, 400);
  isReadableError(postLongId);
  assert.equal(postLongId.json.code, 'E_INVALID_ARG');

  const postBadPreview = await api('POST', '/api/tasks', { htmlBase64: b64(HTML), source: { previewKey: '../evil' } });
  assert.equal(postBadPreview.status, 400);
  isReadableError(postBadPreview);
  assert.equal(postBadPreview.json.code, 'E_INVALID_ARG');
  assert.match(postBadPreview.json.error, /previewKey/i);

  const arr = await api('POST', '/api/tasks', '[]', { rawBody: true });
  assert.equal(arr.status, 400);
  isReadableError(arr);
  assert.equal(arr.json.code, 'E_INVALID_ARG');
  assert.match(arr.json.error, /JSON\s*对象/i);

  // 三个已修复的边界：import-html 坏 JSON 返回 400 而不是 500；convert 与 import-html 一样拒绝非 HTML / 坏 base64
  const badImport = await api('POST', '/api/import-html', '{bad json', { rawBody: true });
  assert.equal(badImport.status, 400);
  isReadableError(badImport);
  assert.equal(badImport.json.code, 'E_BAD_JSON');
  const convPlain = await api('POST', '/api/tasks/convert', { htmlBase64: b64('hello plain text, not html'), createJob: false });
  assert.equal(convPlain.status, 400);
  isReadableError(convPlain);
  assert.equal(convPlain.json.code, 'E_INVALID_ARG');
  const convGarbage = await api('POST', '/api/tasks/convert', { htmlBase64: '!!!not-base64!!!', createJob: false });
  assert.equal(convGarbage.status, 400);
  isReadableError(convGarbage);
  assert.equal(convGarbage.json.code, 'E_INVALID_ARG');

  const badJson = await api('POST', '/api/tasks', '{bad json', { rawBody: true });
  assert.equal(badJson.status, 400);
  isReadableError(badJson);
  assert.equal(badJson.json.code, 'E_BAD_JSON');
  assert.match(badJson.json.error, /JSON/i);
});

test('任务列表/查询：畸形查询参数与非法 ID 返回稳定 JSON，服务不崩溃', { timeout: 60000 }, async () => {
  const malformed = [
    '/api/tasks?limit=abc&deleted=bogus&kind=,,,&status=no-such&method=bogus&filter=%FF%FE',
    '/api/tasks?limit=-1',
    '/api/tasks?limit=1e999',
    '/api/tasks?limit=0',
    '/api/tasks?limit=2.5',
  ];
  for (const p of malformed) {
    const r = await api('GET', p);
    assert.equal(r.status, 200, p + ' → ' + r.status + ' ' + r.text.slice(0, 120));
    assert.equal(r.json.ok, true, p + ' 应返回稳定 JSON');
    assert.ok(Array.isArray(r.json.tasks), p + ' 的 tasks 应是数组');
    assert.equal(typeof r.json.total, 'number', p + ' 的 total 应是数字');
  }

  const badPct = await api('GET', '/api/tasks/%E0%A4%A');
  assert.equal(badPct.status, 400);
  isReadableError(badPct);
  assert.equal(badPct.json.code, 'E_INVALID_ARG');

  const missing = await api('GET', '/api/tasks/t_missing_xyz');
  assert.equal(missing.status, 404);
  isReadableError(missing);
  assert.equal(missing.json.code, 'E_NOT_FOUND');

  const traversalId = await api('GET', '/api/tasks/..%2F..%2Fetc%2Fpasswd');
  assert.equal(traversalId.status, 400);
  isReadableError(traversalId);
  assert.equal(traversalId.json.code, 'E_INVALID_ARG');
  assert.match(traversalId.json.error, /taskId/i);

  const longId = await api('GET', '/api/tasks/' + 'a'.repeat(65));
  assert.equal(longId.status, 400);
  isReadableError(longId);
  assert.equal(longId.json.code, 'E_INVALID_ARG');

  const missingJob = await api('GET', '/api/jobs/no-such-job');
  assert.equal(missingJob.status, 404);
  isReadableError(missingJob);
  assert.equal(missingJob.json.code, 'E_NOT_FOUND');

  const health = await fetch(base + '/api/health');
  assert.equal(health.status, 200, '畸形请求后 server 仍应健康');
});

test('快照/产物 API：未知版本与产物、非法画面编号、非整数/越界 page 返回可读 4xx', { timeout: 60000 }, async () => {
  const { tid, vid, aid } = seed;

  const unknownVersion = await api('GET', `/api/tasks/${tid}/versions/v99/snapshot-groups`);
  assert.equal(unknownVersion.status, 404);
  isReadableError(unknownVersion);
  assert.equal(unknownVersion.json.code, 'E_NOT_FOUND');
  assert.match(unknownVersion.json.error, /版本不存在|v99/);

  const noIds = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews`);
  assert.equal(noIds.status, 400);
  isReadableError(noIds);
  assert.equal(noIds.json.code, 'E_INVALID_ARG');
  assert.match(noIds.json.error, /缺少要预览的画面/);

  const badIds = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=..%2F..%2Fetc%2Fpasswd`);
  assert.equal(badIds.status, 400);
  isReadableError(badIds);
  assert.equal(badIds.json.code, 'E_INVALID_ARG');
  assert.match(badIds.json.error, /画面编号不合法/);

  const tooManyIds = await api('GET', `/api/tasks/${tid}/versions/${vid}/snapshot-previews?ids=` + Array.from({ length: 13 }, (_, i) => 's' + i).join(','));
  assert.equal(tooManyIds.status, 400);
  isReadableError(tooManyIds);
  assert.equal(tooManyIds.json.code, 'E_INVALID_ARG');
  assert.match(tooManyIds.json.error, /最多预览 12 个/);

  const badMethod = await api('POST', `/api/tasks/${tid}/versions/${vid}/artifacts`, { method: 'bogus' });
  assert.equal(badMethod.status, 400);
  isReadableError(badMethod);
  assert.equal(badMethod.json.code, 'E_INVALID_ARG');
  assert.match(badMethod.json.error, /不支持的 method/);

  const noArtifact = await api('GET', `/api/tasks/${tid}/artifacts/no-such-art/preview`);
  assert.equal(noArtifact.status, 404);
  isReadableError(noArtifact);
  assert.equal(noArtifact.json.code, 'E_NOT_FOUND');
  assert.match(noArtifact.json.error, /产物不存在/);

  const artifactById = await api('GET', '/api/artifacts/no-such-art');
  assert.equal(artifactById.status, 404);
  isReadableError(artifactById);
  assert.equal(artifactById.json.code, 'E_NOT_FOUND');

  for (const page of ['0', '-1', 'abc', '1.5', '2e1x']) {
    const r = await api('GET', `/api/tasks/${tid}/artifacts/${aid}/preview?page=${encodeURIComponent(page)}`);
    assert.equal(r.status, 400, `page=${page} → ${r.status} ${r.text.slice(0, 120)}`);
    isReadableError(r);
    assert.equal(r.json.code, 'E_INVALID_ARG', `page=${page}`);
    assert.match(r.json.error, /page/);
  }

  // 这个 artifact 尚未生成预览（pageCount=0）：越界 page 只到 404，不返回图片也不崩。
  const farPage = await api('GET', `/api/tasks/${tid}/artifacts/${aid}/preview?page=999`);
  assert.equal(farPage.status, 404, farPage.text.slice(0, 160));
  isReadableError(farPage);

  // 正常路径没被破坏：源文件仍可按合法 task/version 读取。
  const src = await api('GET', `/api/tasks/${tid}/versions/${vid}/source`);
  assert.equal(src.status, 200);
  assert.match(src.text, /边界测试页/);
});

test('路径穿越：非法 ID 被拒绝，htmlPath 穿越被限制在数据目录内且不泄露系统文件内容', { timeout: 60000 }, async () => {
  const { tid, vid } = seed;
  const LEAK = /root:[^:\n]*:0:0:/;

  const cases = [
    ['tasks', '/api/tasks/..%2F..%2Fetc%2Fpasswd', 400, 'E_INVALID_ARG'],
    ['versions/source', `/api/tasks/${tid}/versions/..%2F..%2Fetc%2Fpasswd/source`, 404, 'E_NOT_FOUND'],
    ['artifacts', '/api/artifacts/..%2F..%2Fetc%2Fpasswd', 400, 'E_INVALID_ARG'],
    ['jobs', '/api/jobs/..%2F..%2Fetc%2Fpasswd', 400, 'E_INVALID_ARG'],
    ['task artifact preview', `/api/tasks/${tid}/artifacts/..%2F..%2Fetc%2Fpasswd/preview`, 404, 'E_NOT_FOUND'],
  ];
  for (const [label, p, status, code] of cases) {
    const r = await api('GET', p);
    assert.equal(r.status, status, label + ' → ' + r.status + ' ' + r.text.slice(0, 120));
    isReadableError(r);
    assert.equal(r.json.code, code, label);
    assert.doesNotMatch(r.text, LEAK, label + ' 不应返回系统文件内容');
  }

  // 穿越路径必须在创建版本时就被拒绝（不再写入版本记录）
  const addV = await api('POST', `/api/tasks/${tid}/versions`, {
    op: 'reconvert', fromVersionId: 'no-such-version', makeCurrent: false,
    source: { htmlPath: '../../../../etc/passwd' },
  });
  assert.equal(addV.status, 400, 'htmlPath 穿越应被拒绝：' + addV.status + ' ' + addV.text.slice(0, 160));
  isReadableError(addV);
  assert.equal(addV.json.code, 'E_INVALID_ARG');

  // 合法版本的源仍可读，确认拒绝只针对穿越路径。
  const ok = await api('GET', `/api/tasks/${tid}/versions/${vid}/source`);
  assert.equal(ok.status, 200);
  assert.match(ok.text, /边界测试页/);
});

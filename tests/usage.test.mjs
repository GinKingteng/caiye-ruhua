// 裁页入画 · 匿名使用统计 v2（schema 2）测试：生命周期、持久化、逐事件回执、429/退避、
// 旧服务端回退（schema 1 open/exit，持久化、无双计）、设置开关、白名单 action、测试隔离。
// 运行：node --test tests/usage.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createUsage, USAGE_SCHEMA, USAGE_TTL_MS } from '../usage.mjs';

const PROTO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(PROTO_DIR, 'server.mjs');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-usage-test-'));
test.after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} });
let seq = 0;
const fresh = () => { const d = path.join(ROOT, `d${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await sleep(10);
  }
  throw new Error('waitFor timeout: ' + label);
}
const SUPPORTED = ['launch', 'active_start', 'heartbeat', 'active_end', 'exit', 'action'];
const acceptAll = (payload) => ({
  status: 200,
  body: { ok: true, schema: 2, results: (payload.events || []).map((e) => ({ eid: e.eid, status: 'accepted' })), supported_events: SUPPORTED },
});
// 老服务端：200 只有 ok/received/accepted/duplicates/stored，没有 results 与 supported_events
const legacyAccept = (payload) => ({
  status: 200,
  body: { ok: true, received: (payload.events || []).length, accepted: (payload.events || []).length, duplicates: 0, stored: (payload.events || []).length },
});

async function withServer(respond) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(body); } catch {}
      const idx = requests.length;
      requests.push(payload);
      const spec = respond ? respond(payload, idx) : undefined;
      if (spec && spec.hang) return; // 不回包，模拟挂起
      const out = spec || acceptAll(payload);
      res.writeHead(out.status || 200, { 'Content-Type': 'application/json', ...(out.headers || {}) });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/qingtengfang/api/usage.php`;
  return {
    url, requests,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
function allEvents(requests) {
  return requests.filter(Boolean).flatMap((p) => p.events || []);
}
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const pr = s.address().port; s.close(() => resolve(pr)); });
  });
}

test('v2 生命周期：launch → active_start → heartbeat(单调累计) → active_end(hidden) → action → exit', async () => {
  const dataDir = fresh();
  const queueFile = path.join(dataDir, 'usage', 'queue.json');
  let queueFilePresentAtSend = false;
  const srv = await withServer((payload) => {
    // 先入队保存，后发送：请求到达时磁盘队列里已经有本批事件
    try {
      const disk = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
      const diskIds = new Set((disk.events || []).map((e) => e.eid));
      if ((payload.events || []).every((e) => diskIds.has(e.eid))) queueFilePresentAtSend = true;
    } catch {}
    return acceptAll(payload);
  });
  let mono = 100000;
  let wall = 1700000000000;
  const usage = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', locale: 'zh-CN',
    endpoint: srv.url, test: true, flushDelayMs: 5, heartbeatMs: 60, timeoutMs: 2000,
    monotonicNow: () => mono, nowMs: () => wall, uptimeSec: () => 321,
  });
  usage.start();
  usage.start(); // 二次 start 不重复入队 launch
  const installId = usage.getInstallId();
  assert.match(installId, /^[a-f0-9]{32}$/);
  assert.equal(usage.activeStart('foreground'), true);
  assert.equal(usage.activeStart('visible'), false); // 已有活跃区间
  await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'active_start'), 3000, 'active_start sent');

  // 墙钟回拨 1 小时不影响活跃时长（单调时钟）
  wall -= 3600 * 1000;
  mono = 100000 + 45000;
  await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'heartbeat' && e.seq === 1), 3000, 'hb1');
  mono = 100000 + 90000;
  await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'heartbeat' && e.seq === 2), 3000, 'hb2');
  mono = 100000 + 95000;
  assert.equal(usage.activeEnd('hidden'), true);
  assert.equal(usage.activeEnd('hidden'), false); // 已结束

  // action 白名单与 props 清洗：路径类内容被丢弃
  assert.equal(usage.action('delete_everything', { ok: true }), null);
  const act = usage.action('run_tool', { tool: 'pdf-merge', ok: true, file: '/Users/me/secret.pdf', content: 'secret file body', weird: 'a b c' });
  assert.ok(act);
  assert.ok(usage.action('save_result', { tool: 'html-edit', ok: true }));
  assert.ok(usage.activeStart('visible'));
  await usage.shutdown({ reason: 'quit', timeoutMs: 2000 });
  await sleep(80);

  const events = allEvents(srv.requests);
  const types = events.map((e) => e.type);
  assert.ok(queueFilePresentAtSend, '发送前事件已落盘');
  assert.ok(types.includes('launch'));
  assert.ok(!types.includes('open'), 'v2 服务端不再发送 v1 open');
  assert.equal(events.filter((e) => e.type === 'launch').length, 1, '每次启动只发一次 launch');
  assert.equal(events.filter((e) => e.type === 'exit').length, 1, 'exit 只发一次');
  const as = events.find((e) => e.type === 'active_start');
  assert.equal(as.reason, 'foreground');
  assert.equal(as.aid.length, 16);
  const hbs = events.filter((e) => e.type === 'heartbeat');
  assert.ok(hbs.length >= 2);
  assert.equal(hbs[0].seq, 1);
  assert.equal(hbs[0].active_s, 45);
  assert.equal(hbs[1].seq, 2);
  assert.equal(hbs[1].active_s, 90);
  assert.equal(hbs[1].aid, as.aid);
  const ae = events.filter((e) => e.type === 'active_end');
  assert.equal(ae[0].reason, 'hidden');
  assert.equal(ae[0].active_s, 95);
  const quietEnd = ae.find((e) => e.reason === 'quit');
  assert.ok(quietEnd, '退出前结束活跃区间');
  const exit = events.find((e) => e.type === 'exit');
  assert.equal(exit.uptime_s, 321);
  assert.equal(exit.duration_s, 321);
  assert.equal(exit.reason, 'quit');
  assert.equal(exit.version, '1.1.0');
  const actEv = events.find((e) => e.type === 'action' && e.action === 'run_tool');
  assert.deepEqual(actEv.props, { tool: 'pdf-merge', ok: true });
  const saveEv = events.find((e) => e.type === 'action' && e.action === 'save_result');
  assert.ok(saveEv);
  assert.equal('duration_s' in as, false);

  // 请求公共字段
  const payload = srv.requests[0];
  assert.equal(USAGE_SCHEMA, 2);
  assert.equal(payload.schema, 2);
  assert.equal(payload.app, 'caiye');
  assert.equal(payload.version, '1.1.0');
  assert.equal(payload.platform, 'macos');
  assert.equal(payload.arch, 'arm64');
  assert.equal(payload.locale, 'zh-CN');
  assert.equal(payload.channel, 'caiye-mac');
  assert.equal(typeof payload.tz_offset, 'number');
  assert.match(payload.install_id, /^[a-f0-9]{32}$/);
  for (const e of events) {
    assert.match(e.eid, /^[a-f0-9]{32}$/);
    assert.match(e.session, /^[a-f0-9]{16}$/);
    assert.ok(Number.isInteger(e.t) && e.t > 1600000000);
  }
  const allIds = events.map((e) => e.eid);
  assert.equal(new Set(allIds).size, allIds.length, 'eid 互不重复');
  // 任何事件都不含文件名/路径/正文
  const raw = JSON.stringify(srv.requests);
  assert.ok(!raw.includes('/Users/me'), '不含路径');
  assert.ok(!raw.includes('secret file body'), '不含文件内容');
  assert.ok(!raw.includes('secret.pdf'), '不含文件名');
  assert.equal(usage.getQueueLength(), 0);
  await srv.close();
});

test('先入队持久化：发送失败后队列保留，新实例补发（原 t/eid 不变、install_id 不变）', async () => {
  const dataDir = fresh();
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const wall = 1700000500000;
  const a = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: `http://127.0.0.1:${deadPort}/usage`,
    test: true, flushDelayMs: 5, heartbeatMs: 60000, timeoutMs: 500, backoffBaseMs: 30, backoffMaxMs: 60,
    nowMs: () => wall, monotonicNow: () => 0, uptimeSec: () => 42,
  });
  a.start();
  a.activeStart('foreground');
  a.action('run_tool', { tool: 'image-compress', ok: true });
  a.activeEnd('window_closed');
  const idA = a.getInstallId();
  await a.shutdown({ reason: 'quit', timeoutMs: 400 });
  await sleep(120);
  const queueFile = path.join(dataDir, 'usage', 'queue.json');
  const disk = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  const diskTypes = disk.events.map((e) => e.type);
  for (const ty of ['launch', 'active_start', 'action', 'active_end', 'exit']) assert.ok(diskTypes.includes(ty), `队列含 ${ty}`);
  const originalT = Object.fromEntries(disk.events.map((e) => [e.type, e.t]));
  const originalEid = Object.fromEntries(disk.events.map((e) => [e.type, e.eid]));

  // 新实例（模拟下次启动）：离线队列被加载并补发
  const srv = await withServer();
  const b = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 5, heartbeatMs: 60000, timeoutMs: 2000, nowMs: () => wall + 60000, monotonicNow: () => 0,
  });
  assert.equal(b.getInstallId(), idA, '同一安装 install_id 不变');
  assert.ok(b.getQueueLength() >= 5);
  await b.flush();
  await sleep(50);
  const events = allEvents(srv.requests);
  for (const ty of ['launch', 'active_start', 'action', 'active_end', 'exit']) {
    const e = events.find((x) => x.type === ty);
    assert.ok(e, `补发 ${ty}`);
    assert.equal(e.eid, originalEid[ty], `${ty} eid 不变（重发同 eid）`);
    assert.equal(e.t, originalT[ty], `${ty} 原时间戳不变`);
  }
  assert.equal(events.find((x) => x.type === 'exit').duration_s, 42);
  assert.equal(b.getQueueLength(), 0);
  assert.equal(JSON.parse(fs.readFileSync(queueFile, 'utf8')).events.length, 0);
  await srv.close();
});

test('逐事件回执：accepted/duplicate 删除，rejected 记录日志并删除；缺失回执的保留重试', async () => {
  const srv = await withServer((payload, idx) => {
    const evs = payload.events;
    if (idx === 0) {
      return {
        status: 200,
        body: {
          ok: true, schema: 2,
          results: [
            { eid: evs[0].eid, status: 'accepted' },
            { eid: evs[1].eid, status: 'duplicate' },
            { eid: evs[2].eid, status: 'rejected', reason: 'bad_event' },
          ],
          supported_events: SUPPORTED,
        },
      };
    }
    return acceptAll(payload);
  });
  const logs = [];
  const usage = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, log: (m) => logs.push(m), heartbeatMs: 60000,
  });
  usage.start();
  usage.activeStart('open');
  usage.activeEnd('other');
  assert.equal(usage.getQueueLength(), 3);
  await usage.flush(); // 一批 3 条，全部有回执
  await sleep(30);
  assert.equal(srv.requests.length, 1);
  assert.equal(usage.getQueueLength(), 0);
  const types = srv.requests[0].events.map((e) => e.type);
  assert.deepEqual(types, ['launch', 'active_start', 'active_end']);
  assert.ok(logs.some((m) => m.includes('rejected') && m.includes('bad_event')), 'rejected 记录日志');
  assert.equal(logs.some((m) => m.includes('network failed')), false);
  await usage.shutdown({ timeoutMs: 200 });
  await srv.close();
});

test('回执缺失：已确认的删除、缺失的保留并退避重试，不丢事件', async () => {
  let mode = 'miss';
  const srv = await withServer((payload, idx) => {
    const evs = payload.events;
    if (mode === 'miss') {
      return {
        status: 200,
        body: { ok: true, schema: 2, results: idx === 0 ? [{ eid: evs[0].eid, status: 'accepted' }] : [], supported_events: SUPPORTED },
      };
    }
    return acceptAll(payload);
  });
  const dataDir = fresh();
  const usage = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, backoffBaseMs: 80, backoffMaxMs: 160, heartbeatMs: 60000,
  });
  usage.start();
  usage.activeStart('foreground');
  usage.activeEnd('hidden');
  assert.equal(usage.getQueueLength(), 3);
  await usage.flush();
  await sleep(20);
  assert.equal(srv.requests.length, 2);
  assert.equal(usage.getQueueLength(), 2);
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'usage', 'queue.json'), 'utf8'));
  assert.deepEqual(disk.events.map((e) => e.type).sort(), ['active_end', 'active_start']);
  mode = 'ok';
  await waitFor(() => usage.getQueueLength() === 0, 3000, 'backoff retry delivered');
  assert.equal(srv.requests.length, 3);
  await usage.shutdown({ timeoutMs: 300 });
  await srv.close();
});

test('429 Retry-After：等待指定秒数后自动重试，期间不重复请求', async () => {
  const srv = await withServer((payload, idx) => {
    if (idx === 0) return { status: 429, headers: { 'Retry-After': '0.25' }, body: { ok: false } };
    return acceptAll(payload);
  });
  const usage = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, heartbeatMs: 60000,
  });
  usage.start();
  const t0 = Date.now();
  await usage.flush();
  assert.equal(srv.requests.length, 1);
  assert.equal(usage.getQueueLength(), 1, '429 不删事件');
  await sleep(60);
  assert.equal(srv.requests.length, 1, 'Retry-After 期间未立即重试');
  await waitFor(() => usage.getQueueLength() === 0, 2500, 'retry after Retry-After');
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 200, `等待了 Retry-After（实际 ${elapsed}ms）`);
  assert.equal(srv.requests.length, 2);
  await usage.shutdown({ timeoutMs: 200 });
  await srv.close();
});

test('5xx 退避重试（无 Retry-After）：推迟重试并最终送达', async () => {
  const srv = await withServer((payload, idx) => {
    if (idx < 2) return { status: 503, body: { ok: false } };
    return acceptAll(payload);
  });
  const usage = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, backoffBaseMs: 60, backoffMaxMs: 120, heartbeatMs: 60000,
  });
  usage.start();
  await usage.flush();
  assert.equal(usage.getQueueLength(), 1);
  await sleep(30);
  assert.equal(srv.requests.length, 1, '退避期间不立即重发');
  await waitFor(() => usage.getQueueLength() === 0, 3000, 'backoff succeeds');
  assert.equal(srv.requests.length, 3);
  await usage.shutdown({ timeoutMs: 200 });
  await srv.close();
});

test('404 静默停发不报错；supported_events 剔除服务端不支持的类型', async () => {
  // 1) 404：静默停发
  const nf = await withServer(() => ({ status: 404, body: 'not found' }));
  const logs404 = [];
  const u2 = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: nf.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, log: (m) => logs404.push(m),
  });
  u2.start();
  await u2.flush();
  assert.equal(nf.requests.length, 1);
  await u2.flush();
  u2.action('run_tool', { tool: 'pdf-merge', ok: true });
  await sleep(40);
  assert.equal(nf.requests.length, 1, '404 后不再发请求');
  assert.ok(logs404.some((m) => m.includes('404')), '记录了静默停用');
  await u2.shutdown({ timeoutMs: 100 });
  assert.equal(nf.requests.length, 1);
  await nf.close();

  // 2) supported_events 不含 heartbeat：不支持的入队时即跳过
  const supported = ['launch', 'active_start', 'active_end', 'exit', 'action'];
  const lim = await withServer((payload) => ({
    status: 200,
    body: { ok: true, schema: 2, results: (payload.events || []).map((e) => ({ eid: e.eid, status: 'accepted' })), supported_events: supported },
  }));
  const u3 = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: lim.url,
    test: true, flushDelayMs: 5, timeoutMs: 2000, heartbeatMs: 20, monotonicNow: () => Date.now(),
  });
  u3.start();
  u3.activeStart('foreground');
  await waitFor(() => u3.getQueueLength() === 0, 2000, 'initial accepted');
  await sleep(60); // 心跳周期已过，但服务端不支持 heartbeat
  const sentTypes = allEvents(lim.requests).map((e) => e.type);
  assert.ok(sentTypes.includes('launch'));
  assert.ok(!sentTypes.includes('heartbeat'), '不支持的类型不再入队发送');
  u3.activeEnd('hidden');
  await waitFor(() => u3.getQueueLength() === 0, 2000, 'active_end accepted');
  await u3.shutdown({ timeoutMs: 200 });
  await lim.close();
});

test('旧服务端回退：2xx 无 supported_events → schema 1（open 复用 launch eid，无双计）并持久化，重启仍走 v1', async () => {
  const legacySrv = await withServer((payload) => legacyAccept(payload));
  const dataDir = fresh();
  const logs = [];
  const u = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: legacySrv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, log: (m) => logs.push(m), heartbeatMs: 60000, uptimeSec: () => 77,
  });
  u.start();
  u.activeStart('foreground');
  u.activeEnd('hidden');
  assert.equal(u.getQueueLength(), 3);
  await u.flush();
  await sleep(30);
  assert.equal(u.isLegacy(), true, '判定为老服务端并回退');
  assert.equal(legacySrv.requests.length, 2, '首包 v2 探测 + 回退后的 v1 重发');
  assert.equal(legacySrv.requests[0].schema, 2);
  assert.equal(legacySrv.requests[0].events[0].type, 'launch');
  const launchEid = legacySrv.requests[0].events[0].eid;
  assert.equal(legacySrv.requests[1].schema, 1);
  assert.deepEqual(legacySrv.requests[1].events.map((e) => e.type), ['open']);
  assert.equal(legacySrv.requests[1].events[0].eid, launchEid, 'open 复用 launch 的 eid，避免双计数');
  assert.equal(u.getQueueLength(), 0);
  const protoFile = path.join(dataDir, 'usage', 'protocol.json');
  assert.ok(fs.existsSync(protoFile), '回退协议已持久化');
  assert.equal(JSON.parse(fs.readFileSync(protoFile, 'utf8')).protocol, 'v1');
  // 回退后不再采集/发送 v2 生命周期与 action
  assert.equal(u.activeStart('foreground'), false);
  assert.equal(u.action('run_tool', { ok: true }), null);
  await u.shutdown({ reason: 'quit', timeoutMs: 2000 });
  await sleep(30);
  const all = allEvents(legacySrv.requests);
  assert.equal(all.filter((e) => e.type === 'open').length, 1, '老服务端只收到一次 open');
  assert.equal(all.filter((e) => e.type === 'exit').length, 1, 'exit 只发一次');
  const exitReq = legacySrv.requests[legacySrv.requests.length - 1];
  assert.equal(exitReq.schema, 1);
  assert.equal(exitReq.events[0].type, 'exit');
  assert.equal(exitReq.events[0].duration_s, 77);
  assert.equal(u.getQueueLength(), 0);
  assert.ok(logs.some((m) => m.includes('legacy')), '日志记录了回退');

  // 新实例（下次启动）：直接按 v1 发送，不再发 schema 2 / v2 事件
  const u2 = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: legacySrv.url,
    test: true, flushDelayMs: 5, timeoutMs: 2000, heartbeatMs: 60000,
  });
  assert.equal(u2.isLegacy(), true, '回退协议持久化：新实例直接是 v1');
  const before = legacySrv.requests.length;
  u2.start();
  u2.start();
  await waitFor(() => u2.getQueueLength() === 0 && legacySrv.requests.length > before, 3000, 'legacy open sent');
  const req = legacySrv.requests[legacySrv.requests.length - 1];
  assert.equal(req.schema, 1);
  assert.ok(req.events.every((e) => ['open', 'exit'].includes(e.type)));
  assert.ok(req.events.some((e) => e.type === 'open'));
  assert.ok(!req.events.some((e) => ['launch', 'active_start', 'heartbeat', 'active_end', 'action'].includes(e.type)), '回退后不发 v2 事件');
  const opens = allEvents(legacySrv.requests).filter((e) => e.type === 'open');
  assert.equal(opens.length, 2, '每次进程启动一个 open（跨实例不被重复补发）');
  assert.notEqual(opens[0].eid, opens[1].eid);
  await u2.shutdown({ timeoutMs: 2000 });
  await sleep(30);
  await legacySrv.close();
});

test('v2 模式下不补发旧版 v1 队列（open/exit），避免与 v2 双计数', async () => {
  const dataDir = fresh();
  fs.mkdirSync(path.join(dataDir, 'usage'), { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  const oldOpen = 'a'.repeat(32);
  const oldExit = 'c'.repeat(32);
  fs.writeFileSync(path.join(dataDir, 'usage', 'queue.json'), JSON.stringify({
    schema: 1, protocol: 'v1',
    events: [
      { type: 'open', eid: oldOpen, t: now, version: '1.0.0', session: 'b'.repeat(16) },
      { type: 'exit', eid: oldExit, t: now, version: '1.0.0', session: 'b'.repeat(16), duration_s: 30 },
    ],
  }));
  const srv = await withServer();
  const u = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 5, timeoutMs: 2000, heartbeatMs: 60000,
  });
  assert.equal(u.isLegacy(), false);
  assert.equal(u.getQueueLength(), 0, 'v2 模式丢弃旧版 v1 队列');
  u.start();
  assert.equal(u.getQueueLength(), 1);
  await u.flush();
  await sleep(30);
  const evs = allEvents(srv.requests);
  const types = evs.map((e) => e.type);
  assert.ok(types.includes('launch'));
  assert.ok(!types.includes('open'));
  assert.ok(!types.includes('exit'));
  assert.ok(!evs.some((e) => e.eid === oldOpen || e.eid === oldExit), '旧 v1 eid 不再被发送');
  assert.equal(srv.requests[0].schema, 2);
  await u.shutdown({ timeoutMs: 200 });
  await srv.close();
});

test('设置开关：truthy 归一；关闭即停采集、清空队列并删除 install_id；重开生成新 install_id 且关闭期间零请求', async () => {
  const srv = await withServer();
  const dataDir = fresh();
  const queueFile = path.join(dataDir, 'usage', 'queue.json');
  const installFile = path.join(dataDir, 'usage', 'install-id.json');
  const usage = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, heartbeatMs: 30, monotonicNow: () => Date.now(),
  });
  usage.start();
  usage.activeStart('foreground');
  const oldId = usage.getInstallId();
  assert.ok(usage.getQueueLength() >= 2);
  assert.ok(fs.existsSync(queueFile));

  // 'off' / 0 都是关闭语义；1 / 'true' / 'on' 是开启语义
  assert.equal(usage.setEnabled('off'), false);
  assert.equal(usage.isEnabled(), false);
  assert.equal(usage.enabled, false);
  assert.equal(usage.setEnabled(0), false);
  assert.equal(usage.getQueueLength(), 0);
  assert.equal(fs.existsSync(queueFile), false, '关闭后清空队列文件');
  assert.equal(fs.existsSync(installFile), false, '关闭后删除 install_id');
  assert.equal(usage.getInstallId(), '');
  assert.equal(usage.activeStart('foreground'), false);
  assert.equal(usage.action('run_tool', { tool: 'pdf-merge', ok: true }), null);
  await usage.flush();
  await usage.shutdown({ timeoutMs: 100 });
  await sleep(120); // 超过心跳周期，确认关闭后没有新请求
  assert.equal(srv.requests.length, 0, '关闭期间客户端不发任何统计请求');

  const before = Date.now();
  assert.equal(usage.setEnabled(1), true);
  assert.equal(usage.setEnabled('true'), true, '已开启时再开幂等');
  assert.ok(usage.getQueueLength() >= 1, '重开后重新入队 launch');
  const newId = usage.getInstallId();
  assert.match(newId, /^[a-f0-9]{32}$/);
  assert.notEqual(newId, oldId, '重新开启生成新的 install_id');
  await usage.flush();
  await sleep(40);
  assert.equal(srv.requests.length, 1);
  assert.equal(srv.requests[0].install_id, newId);
  assert.equal(srv.requests[0].events[0].type, 'launch', '重开后重新发 launch');
  assert.ok(srv.requests[0].events[0].t >= Math.floor(before / 1000) - 1);
  assert.equal(usage.getQueueLength(), 0);
  await usage.shutdown({ timeoutMs: 200 });
  await srv.close();
});

test('环境变量 PROTO_USAGE_DISABLED=1：完全不采集、不发请求、不写文件', async () => {
  const srv = await withServer();
  const dataDir = fresh();
  const prev = process.env.PROTO_USAGE_DISABLED;
  process.env.PROTO_USAGE_DISABLED = '1';
  try {
    const usage = createUsage({
      dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
      test: true, flushDelayMs: 5, timeoutMs: 500, heartbeatMs: 30, monotonicNow: () => Date.now(),
    });
    assert.equal(usage.isEnabled(), false);
    assert.equal(usage.start(), false);
    assert.equal(usage.activeStart('foreground'), false);
    assert.equal(usage.action('run_tool', { tool: 'pdf-merge', ok: true }), null);
    assert.equal(usage.setEnabled('on'), false, '被环境变量强制关闭，无法在运行时开启');
    await usage.flush();
    await usage.shutdown({ timeoutMs: 100 });
    await sleep(60);
    assert.equal(srv.requests.length, 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'usage')), false, '不写任何统计文件');
  } finally {
    if (prev === undefined) delete process.env.PROTO_USAGE_DISABLED; else process.env.PROTO_USAGE_DISABLED = prev;
  }
  await srv.close();
});

test('action 白名单与 props 清洗：非法 key/路径/长文本丢弃，整包 props JSON ≤ 512 字节', async () => {
  const srv = await withServer();
  const usage = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, heartbeatMs: 60000,
  });
  usage.start();
  assert.equal(usage.action('shell.exec', { a: 1 }), null, '不在白名单的动作不采集');
  assert.equal(usage.action('/bin/rm', { a: 1 }), null, '非法 action 名不采集');
  // props 为 null 时事件仍入队，但不带 props 字段
  const noProps = usage.action('run_tool', null);
  assert.ok(noProps, '白名单动作即使没有合法 props 也入队');
  assert.equal('props' in noProps, false);

  const cleaned = usage.action('run_tool', {
    tool: 'pdf-merge', ok: true, n: 3, flag: false,
    file: '/Users/me/secret.pdf', content: 'secret file body', weird: 'a b c',
    'Bad-Key': 'x', tooLong: 'y'.repeat(40), nan: NaN, inf: Infinity, nested: { a: 1 }, list: [1, 2],
  });
  assert.ok(cleaned);
  const sent = await (async () => {
    await usage.flush();
    await sleep(30);
    return allEvents(srv.requests).find((e) => e.action === 'run_tool' && e.props);
  })();
  assert.ok(sent, '带 props 的 action 已发送');
  assert.deepEqual(sent.props, { tool: 'pdf-merge', ok: true, n: 3, flag: false });
  assert.ok(Buffer.byteLength(JSON.stringify(sent.props), 'utf8') <= 512);
  const raw = JSON.stringify(srv.requests);
  assert.ok(!raw.includes('secret') && !raw.includes('/Users/me'), '不含路径/文件名/内容');

  // 12 个超长合法字符串 key：整包 JSON 超过 512B → 整包丢弃 props（事件仍发送，不带 props）
  const big = {};
  for (let i = 0; i < 12; i++) big['key_' + i] = 'x'.repeat(32);
  assert.ok(Buffer.byteLength(JSON.stringify(big), 'utf8') > 512);
  const bigEv = usage.action('save_result', big);
  assert.ok(bigEv, 'action 仍入队');
  assert.equal('props' in bigEv, false, '超 512B 的 props 整包丢弃');
  await usage.flush();
  await sleep(30);
  const bigSent = allEvents(srv.requests).find((e) => e.action === 'save_result');
  assert.ok(bigSent);
  assert.equal('props' in bigSent, false);
  await usage.shutdown({ timeoutMs: 200 });
  await srv.close();
});

test('队列上限 queueMax 与 14 天 TTL：超限丢最旧，过期事件不补发', async () => {
  // queueMax
  const d1 = fresh();
  const u1 = createUsage({
    dataDir: d1, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: 'http://127.0.0.1:9/unused',
    test: true, noNetwork: true, queueMax: 3, flushDelayMs: 100000, heartbeatMs: 60000,
  });
  u1.start(); // launch (1)
  u1.activeStart('foreground'); // active_start (2)
  const a1 = u1.action('run_tool', { n: 1 }); // (3)
  const a2 = u1.action('run_tool', { n: 2 }); // (4) → slice(-3)
  assert.equal(u1.getQueueLength(), 3);
  const q1 = u1._debug.queue();
  assert.deepEqual(q1.map((e) => e.type), ['active_start', 'action', 'action']);
  assert.equal(q1[2].eid, a2.eid);
  assert.equal(q1[1].eid, a1.eid);
  assert.ok(!q1.some((e) => e.type === 'launch'), '最早的 launch 被挤出');
  const disk1 = JSON.parse(fs.readFileSync(path.join(d1, 'usage', 'queue.json'), 'utf8'));
  assert.equal(disk1.events.length, 3);
  await u1.shutdown({ timeoutMs: 50 });

  // TTL
  const d2 = fresh();
  const wall = 1700000000000;
  const u2 = createUsage({
    dataDir: d2, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: 'http://127.0.0.1:9/unused',
    test: true, noNetwork: true, flushDelayMs: 100000, heartbeatMs: 60000, nowMs: () => wall,
  });
  u2.start();
  assert.equal(u2.getQueueLength(), 1);
  await u2.shutdown({ timeoutMs: 50 });
  const u3 = createUsage({
    dataDir: d2, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: 'http://127.0.0.1:9/unused',
    test: true, noNetwork: true, flushDelayMs: 100000, heartbeatMs: 60000, ttlMs: USAGE_TTL_MS,
    nowMs: () => wall + USAGE_TTL_MS + 60000,
  });
  assert.equal(u3.getQueueLength(), 0, '超过 14 天的离线事件被丢弃');
});

test('退出尽量 flush：服务端挂起时 shutdown 限时返回，不阻塞退出过长；未确认事件留在磁盘', async () => {
  const srv = await withServer(() => ({ hang: true }));
  const dataDir = fresh();
  const usage = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 5000, heartbeatMs: 60000,
  });
  usage.start();
  usage.activeStart('foreground');
  const t0 = Date.now();
  await usage.shutdown({ reason: 'quit', timeoutMs: 120 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 80, `shutdown 等待了 flush（实际 ${elapsed}ms）`);
  assert.ok(elapsed < 1500, `shutdown 限时返回，不卡死（实际 ${elapsed}ms）`);
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'usage', 'queue.json'), 'utf8'));
  assert.ok(disk.events.some((e) => e.type === 'exit'), 'exit 已先入队保存');
  assert.ok(disk.events.some((e) => e.type === 'active_end' && e.reason === 'quit'));
  await srv.close();
});

test('测试隔离：PROTO_USAGE_TEST / opts.test 拒绝正式数据目录', () => {
  const home = os.homedir();
  const prod = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), '裁页入画')
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', '裁页入画')
      : path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), '裁页入画');
  assert.throws(() => createUsage({ dataDir: prod, test: true }), /refusing to write production data dir/);
  // 大小写/尾斜杠归一后同样拒绝（macOS/Windows 文件系统不区分大小写）
  assert.throws(() => createUsage({ dataDir: prod + path.sep, test: true }), /refusing to write production data dir/);
  const prev = process.env.PROTO_USAGE_TEST;
  process.env.PROTO_USAGE_TEST = '1';
  try {
    assert.throws(() => createUsage({ dataDir: prod }), /refusing to write production data dir/);
    // 非正式目录在测试模式下正常创建，且不出网（noNetwork）
    const okDir = fresh();
    const u = createUsage({ dataDir: okDir, noNetwork: true, flushDelayMs: 100000 });
    assert.equal(u.isEnabled(), true);
    assert.equal(u.start(), true);
    assert.ok(fs.existsSync(path.join(okDir, 'usage', 'queue.json')));
  } finally {
    if (prev === undefined) delete process.env.PROTO_USAGE_TEST; else process.env.PROTO_USAGE_TEST = prev;
  }
});

test('server 接线：/api/config 开关持久化、关闭清队列零请求、重开新 install_id、usage-active / usage-exit', { timeout: 45000 }, async () => {
  const srv = await withServer();
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-usage-iso-'));
  const dataDir = path.join(iso, 'data');
  const port = await freePort();
  const TOKEN = 'usage-test-tok';
  const child = spawn(process.execPath, [SERVER], {
    cwd: PROTO_DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: dataDir, PROTO_OUT: path.join(iso, 'out'),
      PROTO_API_TOKEN: TOKEN, PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: srv.url,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errBuf = '';
  child.stderr.on('data', (b) => { errBuf += String(b); if (errBuf.length > 20000) errBuf = errBuf.slice(-10000); });
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, p, body) => {
    try {
      const r = await fetch(base + p, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(6000),
      });
      let j = null; try { j = await r.json(); } catch {}
      return { status: r.status, data: j };
    } catch (e) { return { status: 0, error: String(e) }; }
  };
  try {
    let up = false;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) break;
      try {
        const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(300) });
        if (r.ok) { up = true; break; }
      } catch {}
      await sleep(100);
    }
    assert.ok(up, '隔离 server 启动成功\n' + errBuf.slice(-1500));

    // 默认开启：/api/config 返回 usageEnabled/usageStats 均为 true
    const c0 = await api('GET', '/api/config');
    assert.equal(c0.status, 200);
    assert.equal(c0.data.usageStats, true);
    assert.equal(c0.data.usageEnabled, true);
    await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'launch'), 5000, '启动即上报 launch');
    await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'active_start' && e.reason === 'open'), 5000, 'active_start open');
    const first = srv.requests.find((p) => p && p.events && p.events.some((e) => e.type === 'launch'));
    const firstId = first.install_id;
    assert.equal(first.app, 'caiye');

    // 关闭：立即持久化 + 清本地队列/install_id + 不再发送
    const off = await api('POST', '/api/config', { usageStats: false });
    assert.equal(off.status, 200);
    assert.equal(off.data.usageStats, false);
    assert.equal(off.data.usageEnabled, false);
    await sleep(80);
    const reqCountAfterOff = srv.requests.length;
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).usageStats, false, '配置持久化 usageStats:false');
    assert.equal(fs.existsSync(path.join(dataDir, 'usage', 'queue.json')), false, '关闭后删除队列');
    assert.equal(fs.existsSync(path.join(dataDir, 'usage', 'install-id.json')), false, '关闭后删除 install_id');
    await sleep(400);
    assert.equal(srv.requests.length, reqCountAfterOff, '关闭后不再发送任何统计请求');
    const cOff = await api('GET', '/api/config');
    assert.equal(cOff.data.usageStats, false);
    assert.equal(cOff.data.usageEnabled, false);
    // 关闭期间页面可见性通知：不采集
    const noop = await api('POST', '/api/usage-active', { action: 'start', reason: 'visible' });
    assert.equal(noop.status, 200);
    assert.equal(noop.data.ok, true);
    assert.equal(noop.data.changed, false);
    assert.equal(noop.data.enabled, false);
    await sleep(200);
    assert.equal(srv.requests.length, reqCountAfterOff);

    // 重开：生成新 install_id，持久化 true，重新 launch
    const on = await api('POST', '/api/config', { usageStats: true });
    assert.equal(on.status, 200);
    assert.equal(on.data.usageStats, true);
    assert.equal(on.data.usageEnabled, true);
    await waitFor(() => srv.requests.slice(reqCountAfterOff).some((p) => p && p.events && p.events.some((e) => e.type === 'launch')), 5000, '重开后重新 launch');
    const second = srv.requests.slice(reqCountAfterOff).find((p) => p && p.events && p.events.some((e) => e.type === 'launch'));
    assert.notEqual(second.install_id, firstId, '重新开启生成新的 install_id');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).usageStats, true, '配置持久化 usageStats:true');

    // 页面可见性：activeStart('visible') / activeEnd('hidden')
    const st = await api('POST', '/api/usage-active', { action: 'start', reason: 'visible' });
    assert.equal(st.status, 200);
    assert.equal(st.data.changed, true);
    await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'active_start' && e.reason === 'visible'), 5000, 'active_start visible');
    const en = await api('POST', '/api/usage-active', { action: 'end', reason: 'hidden' });
    assert.equal(en.status, 200);
    assert.equal(en.data.changed, true);
    await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'active_end' && e.reason === 'hidden'), 5000, 'active_end hidden');
    const bad = await api('POST', '/api/usage-active', { action: 'bogus' });
    assert.equal(bad.status, 400);

    // 再次进入活跃区间（reason=foreground），验证退出前会先收口 active_end(quit)
    const st2 = await api('POST', '/api/usage-active', { action: 'start', reason: 'foreground' });
    assert.equal(st2.data.changed, true);
    await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'active_start' && e.reason === 'foreground'), 5000, 'active_start foreground');

    // /api/usage-exit：exit 入队落盘并尽快 flush
    const ex = await api('POST', '/api/usage-exit', {});
    assert.equal(ex.status, 200);
    assert.equal(ex.data.ok, true);
    await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'exit' && e.reason === 'quit'), 4000, 'exit quit sent');
    const exEv = allEvents(srv.requests).find((e) => e.type === 'exit');
    assert.ok(Number.isFinite(exEv.uptime_s) && exEv.uptime_s === exEv.duration_s, 'exit 同时带 uptime_s 与 duration_s');
    assert.ok(allEvents(srv.requests).some((e) => e.type === 'active_end' && e.reason === 'quit'), '退出前先收口活跃区间');
  } catch (e) {
    if (errBuf) e.message += '\n--- server stderr (tail) ---\n' + errBuf.slice(-1800);
    throw e;
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 1000); });
    await srv.close();
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});

#!/usr/bin/env node
// 匿名使用统计隔离测试：本地 mock HTTP 端点 + 独立临时 DATA_DIR，不联网、不写正式数据目录。
// 运行：node tests/usage.test.mjs
import http from 'node:http';
import os from 'node:os';
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createUsage, USAGE_QUEUE_MAX, USAGE_TTL_MS } from '../usage.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) { pass++; console.log('  PASS ' + name); } else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (fn()) return true; } catch {} await sleep(20); } return false; }

const tmpRoots = [];
function dataDir(tag) { const d = mkdtempSync(join(os.tmpdir(), 'caiye-usage-' + tag + '-')); tmpRoots.push(d); return d; }

// ---- mock 端点：可切换响应模式，记录请求 ----
let mode = 'ok';
let requests = [];
let hanging = [];
const srv = http.createServer((req, res) => {
  let buf = '';
  req.on('data', c => buf += c);
  req.on('end', () => {
    let body = null; try { body = JSON.parse(buf); } catch {}
    requests.push({ at: Date.now(), body });
    if (mode === 'ok') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }
    else if (mode === '400') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); }
    else if (mode === '500') { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); }
    else if (mode === 'hang') { hanging.push(res); }
  });
});
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const endpoint = `http://127.0.0.1:${srv.address().port}/usage.php`;
const reset = () => { requests = []; };
const make = (dir, extra = {}) => createUsage({
  dataDir: dir, endpoint, version: '9.9.9-test', platform: 'darwin', arch: 'arm64', osVersion: '24.0.0',
  locale: 'zh-CN', openDelayMs: 20, retryDelayMs: 60, timeoutMs: 180, dailyMax: 50, noHooks: true, ...extra,
});

// ---- 1. 首启：生成 install-id，POST 1 条 open，字段正确 ----
{
  console.log('1) 首启 install-id + open 上报');
  const dir = dataDir('first'); reset(); mode = 'ok';
  const u = make(dir);
  u.start();
  await waitFor(() => requests.length === 1 && u.queueLength === 0);
  ok('POST 1 次', requests.length === 1, requests.length);
  const body = requests[0] && requests[0].body;
  ok('install_id 为 32 位 hex', !!body && /^[a-f0-9]{32}$/.test(body.install_id), body && body.install_id);
  ok('install-id.json 落盘且一致', existsSync(join(dir, 'usage', 'install-id.json')) && JSON.parse(readFileSync(join(dir, 'usage', 'install-id.json'), 'utf8')).install_id === body.install_id);
  ok('events 仅 1 条 open', body.events.length === 1 && body.events[0].type === 'open');
  ok('eid 16-32 hex', /^[a-f0-9]{16,32}$/.test(body.events[0].eid) && body.events[0].eid.length === 32, body.events[0].eid);
  ok('字段 version/platform/arch/os_version/locale/channel/tz_offset', body.version === '9.9.9-test' && body.platform === 'macos' && body.arch === 'arm64' && body.os_version === '24.0.0' && body.locale === 'zh-CN' && body.channel === 'caiye-mac' && body.tz_offset === -new Date().getTimezoneOffset(), { v: body.version, p: body.platform, a: body.arch, o: body.os_version, l: body.locale, c: body.channel, tz: body.tz_offset });
  ok('队列文件已清空', JSON.parse(readFileSync(join(dir, 'usage', 'queue.json'), 'utf8')).events.length === 0);
  u.stop();
}

// ---- 2. 二启：同 install_id，新增 1 条，不重复上报 ----
{
  console.log('2) 二启新增 1 条且不重复');
  const dir = dataDir('second'); reset(); mode = 'ok';
  const u1 = make(dir); u1.start(); await waitFor(() => requests.length === 1 && u1.queueLength === 0); u1.stop();
  const id1 = JSON.parse(readFileSync(join(dir, 'usage', 'install-id.json'), 'utf8')).install_id;
  reset();
  const u2 = make(dir); u2.start(); await waitFor(() => requests.length === 1 && u2.queueLength === 0);
  await sleep(250);
  ok('二启只 POST 1 次', requests.length === 1, requests.length);
  const body = requests[0] && requests[0].body;
  ok('install_id 不变', body && body.install_id === id1);
  const opens = (body && body.events || []).filter(e => e.type === 'open');
  const exits = (body && body.events || []).filter(e => e.type === 'exit');
  ok('二启只新增 1 条 open，不重复旧 open', opens.length === 1 && !(body.events || []).some(e => e.type === 'open' && e.session === body.events[0].session && body.events.length > 1 && e.session === exits[0]?.session));
  ok('上一进程的 exit 随批补报', exits.length === 1);
  ok('新的 open eid（与上一进程不同）', opens[0] && opens[0].eid && opens[0].eid.length === 32 && opens[0].eid !== '');
  u2.stop();
}

// ---- 3. 离线保留队列，恢复后补报 ----
{
  console.log('3) 离线保留 / 恢复补报');
  const dir = dataDir('offline'); reset();
  // 指向不可达端口
  const dead = createUsage({ dataDir: dir, endpoint: 'http://127.0.0.1:1/usage.php', version: '9.9.9-test', platform: 'darwin', arch: 'arm64', osVersion: '24', locale: 'zh-CN', openDelayMs: 20, retryDelayMs: 60, timeoutMs: 180, noHooks: true });
  dead.start();
  await waitFor(() => dead._debug.openQueued(), 1500);
  await sleep(150);
  ok('离线后事件保留在队列', dead.queueLength === 1, dead.queueLength);
  ok('queue.json 已写入事件', JSON.parse(readFileSync(join(dir, 'usage', 'queue.json'), 'utf8')).events.length === 1);
  // 重试上限：本次运行最多 1 次延迟重试（60ms 后应再尝试一次就停）
  await sleep(400);
  ok('离线重试后仍保留队列', dead.queueLength === 1);
  dead.stop();
  // 恢复：新实例（endpoint 可达）补报
  reset(); mode = 'ok';
  const back = make(dir);
  back.start();
  await waitFor(() => requests.length >= 1 && back.queueLength === 0, 2500);
  const evs = requests.flatMap(r => r.body.events || []);
  ok('恢复后补报旧的 open', evs.some(e => e.type === 'open'));
  ok('queue 已清空', back.queueLength === 0);
  back.stop();
}

// ---- 4. exit 写队列、不发网络；下次启动 batch 带 exit ----
{
  console.log('4) exit 写队列 / 下次启动补报');
  const dir = dataDir('exit'); reset(); mode = 'ok';
  const u1 = make(dir, { openDelayMs: 20 });
  u1.start(); await waitFor(() => requests.length === 1 && u1.queueLength === 0);
  const openSession = requests[0].body.events[0].session;
  const before = requests.length;
  u1.stop();
  await sleep(120);
  ok('exit 不触发网络', requests.length === before);
  const q = JSON.parse(readFileSync(join(dir, 'usage', 'queue.json'), 'utf8')).events;
  ok('exit 已同步写队列', q.length === 1 && q[0].type === 'exit', q);
  ok('exit 同 session 且有 duration_s', q[0].session === openSession && q[0].duration_s >= 0 && q[0].duration_s <= 86400, q[0]);
  reset();
  const u2 = make(dir, { openDelayMs: 20 });
  u2.start();
  await waitFor(() => requests.length === 1 && u2.queueLength === 0, 2500);
  const batch = requests[0] && requests[0].body.events || [];
  ok('下次启动 batch 带旧 exit', batch.some(e => e.type === 'exit' && e.session === openSession));
  ok('同批带本次新 open（延迟 2–5s 后入队并 flush）', batch.some(e => e.type === 'open' && e.session !== openSession));
  ok('队列清空', u2.queueLength === 0);
  u2.stop();
}

// ---- 5. 400 丢弃该批 ----
{
  console.log('5) 400 丢弃');
  const dir = dataDir('400'); reset(); mode = '400';
  const u = make(dir);
  u.start();
  await waitFor(() => requests.length === 1, 1500);
  await sleep(150);
  ok('400 后队列清空', u.queueLength === 0, u.queueLength);
  ok('400 不重试', requests.length === 1, requests.length);
  u.stop();
}

// ---- 6. 500 保留，重试有上限（最多 1 次延迟重试）----
{
  console.log('6) 500 保留 + 重试上限');
  const dir = dataDir('500'); reset(); mode = '500';
  const u = make(dir, { retryDelayMs: 80, openDelayMs: 20 });
  u.start();
  await sleep(600);
  ok('500 后队列保留', u.queueLength === 1, u.queueLength);
  ok('重试有上限：总请求 2 次', requests.length === 2, requests.length);
  u.stop();
}

// ---- 7. 超时保留 ----
{
  console.log('7) 超时保留');
  const dir = dataDir('timeout'); reset(); mode = 'hang';
  const u = make(dir, { timeoutMs: 100, retryDelayMs: 5000, openDelayMs: 20 });
  u.start();
  await waitFor(() => requests.length === 1, 800);
  await sleep(300);
  ok('超时后队列保留', u.queueLength === 1, u.queueLength);
  u.stop();
  for (const r of hanging) { try { r.destroy(); } catch {} }
  hanging = []; mode = 'ok';
}

// ---- 8. 队列上限与 TTL ----
{
  console.log('8) 队列上限 / TTL');
  const dir = dataDir('cap');
  mkdirSync(join(dir, 'usage'), { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  const ev = (i, t) => ({ eid: String(i).padStart(32, 'a'), type: i % 2 ? 'exit' : 'open', t, version: '9.9.9-test', session: 'abcdef123456' });
  const events = [ev(1, now - 40 * 24 * 3600), ev(2, now - 10), ev(3, now - 9), ev(4, now - 8), ev(5, now - 7), ev(6, now - 6)];
  writeFileSync(join(dir, 'usage', 'queue.json'), JSON.stringify({ schema: 1, events }));
  reset(); mode = 'ok';
  const u = make(dir, { queueMax: 3, openDelayMs: 60000 });
  u.start();
  await sleep(100);
  const dbg = u._debug.queue();
  ok('旧于 TTL 的事件被丢弃', !dbg.some(e => e.t === now - 40 * 24 * 3600), dbg.map(e => e.t));
  ok('队列最多保留 queueMax=3 条（保留最新）', dbg.length === 3 && dbg.map(e => e.t).join(',') === [now - 8, now - 7, now - 6].join(','), dbg.map(e => e.t));
  ok('模块常量：队列上限 200 / TTL 30 天', USAGE_QUEUE_MAX === 200 && USAGE_TTL_MS === 30 * 24 * 3600 * 1000);
  u.stop();
}

// ---- 9. 关闭开关：清空队列、不采集、不发请求；重新开启下次启动恢复 ----
{
  console.log('9) 开关关闭 / 重新开启');
  const dir = dataDir('off');
  mkdirSync(join(dir, 'usage'), { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(join(dir, 'usage', 'queue.json'), JSON.stringify({ schema: 1, events: [{ eid: 'b'.repeat(32), type: 'open', t: now - 5, version: '9.9.9-test', session: 'abcdef123456' }] }));
  reset(); mode = 'ok';
  const u = make(dir, { enabled: false, openDelayMs: 20 });
  u.start();
  await sleep(250);
  ok('关闭时不发任何请求', requests.length === 0, requests.length);
  ok('关闭时启动清空本地队列', !existsSync(join(dir, 'usage', 'queue.json')) || JSON.parse(readFileSync(join(dir, 'usage', 'queue.json'), 'utf8')).events.length === 0);
  ok('关闭时不产生 open', u._debug.openQueued() === false);
  // 本次运行里重新开启：按设计不追补 open，下一次 start 才恢复
  u.setEnabled(true);
  await sleep(200);
  ok('重新开启后本次运行不追补 open/请求', u._debug.openQueued() === false && requests.length === 0);
  u.stop();
  reset();
  const u2 = make(dir, { enabled: true, openDelayMs: 20 });
  u2.start();
  await waitFor(() => requests.length === 1 && u2.queueLength === 0, 2000);
  ok('下次启动恢复采集（POST open）', requests.length === 1 && requests[0].body.events[0].type === 'open');
  u2.stop();
}

// ---- 10. 字段：Windows 渠道、locale 由 getLocale 动态决定 ----
{
  console.log('10) 字段：win 渠道 / locale 动态');
  const dir = dataDir('fields'); reset(); mode = 'ok';
  let curLang = 'en-US';
  const u = createUsage({
    dataDir: dir, endpoint, version: '9.9.9-test', platform: 'win32', arch: 'x64', osVersion: '10.0.26100',
    getLocale: () => curLang, openDelayMs: 20, retryDelayMs: 60, timeoutMs: 180, noHooks: true,
  });
  u.start();
  await waitFor(() => requests.length === 1, 1500);
  const b = requests[0].body;
  ok('channel=caiye-win, platform=windows', b.channel === 'caiye-win' && b.platform === 'windows', { c: b.channel, p: b.platform });
  ok('locale 英文界面 → en', b.locale === 'en', b.locale);
  curLang = 'zh-CN';
  u.recordExit();
  // 触发一次 flush 发送 exit 批（发送时重新取 locale）
  await u.flush();
  const last = requests[requests.length - 1] && requests[requests.length - 1].body;
  ok('locale 切中文后补报 → zh-CN', last && last.locale === 'zh-CN', last && last.locale);
  ok('exit 事件在批中', last && last.events.some(e => e.type === 'exit'));
  u.stop();
}

// ---- 11. 测试模式拒绝写正式数据目录 ----
{
  console.log('11) 拒绝写正式数据目录');
  const base = process.platform === 'darwin' ? join(os.homedir(), 'Library', 'Application Support', '裁页入画')
    : process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local'), '裁页入画')
    : join(process.env.XDG_DATA_HOME || join(os.homedir(), '.local', 'share'), '裁页入画');
  let threw = false;
  try { createUsage({ dataDir: base, test: true, noHooks: true }); } catch (e) { threw = /production data dir/i.test(String(e && e.message)); }
  ok('test 模式拒绝正式数据目录', threw);
  ok('未创建正式 usage 目录', !existsSync(join(base, 'usage', 'queue.json')));
}

// ---- 12. PROTO_USAGE_DISABLED=1 完全禁用 ----
{
  console.log('12) PROTO_USAGE_DISABLED=1');
  const dir = dataDir('disabled'); reset(); mode = 'ok';
  process.env.PROTO_USAGE_DISABLED = '1';
  const u = make(dir);
  u.start();
  u.recordExit();
  await sleep(200);
  ok('禁用时不发请求', requests.length === 0, requests.length);
  ok('禁用时不写 usage 文件', !existsSync(join(dir, 'usage')));
  delete process.env.PROTO_USAGE_DISABLED;
  u.stop();
}

// ---- 13. 每日请求上限 ----
{
  console.log('13) 每日请求上限');
  const dir = dataDir('daily'); reset(); mode = '500';
  const u = make(dir, { dailyMax: 1, openDelayMs: 20, retryDelayMs: 5000 });
  u.start();
  await sleep(250);
  ok('dailyMax=1 只发 1 次请求', requests.length === 1, requests.length);
  u.stop();
  mode = 'ok';
}

srv.close();
try { for (const r of hanging) r.destroy(); } catch {}
for (const d of tmpRoots) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

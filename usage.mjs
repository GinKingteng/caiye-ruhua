// usage.mjs — 裁页入画 · 匿名使用统计 v2（schema 2，对齐青藤坊 usage.php）。
// 仅上报白名单字段：生命周期（launch/active_start/heartbeat/active_end/exit）与白名单 action；
// 绝不上传文件名、文件路径或文件内容。设置关闭后立即停止采集、清空队列并重置 install_id。
// 兼容：遇老服务端（2xx 但没有 supported_events）回退 schema 1（open/exit）并持久化，
// 回退后不再发送 v2 生命周期事件，open 复用 launch 的 eid、exit 复用原 eid，避免双计数。
// 环境变量前缀 PROTO_USAGE_*（ENDPOINT / DISABLED / TEST / DEBUG）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';


// 跨应用共享的匿名设备 ID（随机 32 位 hex；只用于把同一台电脑上的多个应用归并为一台设备/用户）。
// 不读取任何硬件信息；文件位于用户目录，首次上报时生成，应用开关关闭时不会创建或发送。
function _sharedDeviceId() {
  try {
    const base = process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'QingTengFang')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'QingTengFang')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'QingTengFang');
    const file = path.join(base, 'device-id');
    try {
      const cur = fs.readFileSync(file, 'utf8').trim();
      if (/^[a-f0-9]{32}$/.test(cur)) return cur;
    } catch {}
    fs.mkdirSync(base, { recursive: true });
    const id = randomBytes(16).toString('hex');
    const tmp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, id, { mode: 0o600 });
    try { fs.renameSync(tmp, file); } catch { try { fs.unlinkSync(tmp); } catch {} }
    const cur = fs.readFileSync(file, 'utf8').trim();
    return /^[a-f0-9]{32}$/.test(cur) ? cur : id;
  } catch { return ''; }
}

export const USAGE_ENDPOINT = 'https://www.jianqingteng.com/qingtengfang/api/usage.php';
export const USAGE_SCHEMA = 2;
export const USAGE_QUEUE_MAX = 200;
export const USAGE_TTL_MS = 14 * 24 * 3600 * 1000; // 离线补发窗口 14 天
export const USAGE_HEARTBEAT_MS = 45000; // 规范 30–60s

const BATCH_MAX = 100;
const PAYLOAD_MAX_BYTES = 65536;
const MAX_ACTIVE_S = 86400;
const MAX_UPTIME_S = 30 * 86400;
const DEFAULT_ACTIONS = ['run_tool', 'save_result'];

const EVENT_TYPES = new Set(['launch', 'active_start', 'heartbeat', 'active_end', 'exit', 'action']);
const START_REASONS = new Set(['open', 'foreground', 'visible']);
const END_REASONS = new Set(['idle', 'hidden', 'minimized', 'window_closed', 'suspend', 'lock', 'quit', 'logout', 'page_hidden', 'other']);
const ACTION_RE = /^[a-z0-9_.-]{1,32}$/;
const SESSION_RE = /^[a-f0-9]{12,32}$/;
const AID_RE = /^[a-f0-9]{12,32}$/;
const EID_RE = /^[a-f0-9]{16,64}$/;
const V1_EID_RE = /^[a-f0-9]{8,64}$/;
const INSTALL_RE = /^[a-f0-9]{16,64}$/;
const PROP_KEY_RE = /^[a-z][a-z0-9_]{0,23}$/;
const PROP_STR_RE = /^[a-zA-Z0-9_.:-]{1,32}$/;

const randHex = (n) => randomBytes(n).toString('hex');

function normPlatform(p) {
  const s = String(p || '').toLowerCase();
  if (s === 'darwin' || s === 'macos' || s === 'mac') return 'macos';
  if (s === 'win32' || s === 'windows' || s === 'win') return 'windows';
  return s || 'linux';
}
function normArch(a) {
  const s = String(a || '').toLowerCase();
  if (s === 'arm64' || s === 'aarch64') return 'arm64';
  if (s === 'x64' || s === 'x86_64' || s === 'amd64') return 'x64';
  return 'unknown';
}
function normLocale(locale) {
  return String(locale || '').toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
}
function defaultProductionDataDir() {
  const plat = process.platform;
  if (plat === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local');
    return path.join(base, '裁页入画');
  }
  const base = plat === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : (process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'));
  return path.join(base, '裁页入画');
}
function samePath(a, b) {
  let x = path.resolve(String(a || ''));
  let y = path.resolve(String(b || ''));
  if (process.platform === 'win32' || process.platform === 'darwin') { x = x.toLowerCase(); y = y.toLowerCase(); }
  return x === y;
}
const clampActive = (v) => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(MAX_ACTIVE_S, n));
};
const clampUptime = (v) => {
  const n = Math.round(Number(v) || 0);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(MAX_UPTIME_S, n));
};

/** props：仅扁平字典、只保留 string(短枚举，无路径分隔符/空格)/number(有限)/bool，总 JSON ≤ 512 字节。 */
function sanitizeProps(props) {
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
  const out = {};
  for (const k of Object.keys(props)) {
    if (Object.keys(out).length >= 12) break;
    if (!PROP_KEY_RE.test(k)) continue;
    const v = props[k];
    if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string' && PROP_STR_RE.test(v)) out[k] = v;
  }
  if (!Object.keys(out).length) return null;
  const json = JSON.stringify(out);
  if (Buffer.byteLength(json, 'utf8') > 512) return null;
  return out;
}

function parseRetryAfter(header, nowMs) {
  if (header === null || header === undefined) return null;
  const s = String(header).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.min(Math.max(0, Number(s) * 1000), 24 * 3600 * 1000);
  const ts = Date.parse(s);
  if (Number.isFinite(ts)) return Math.min(Math.max(0, ts - nowMs), 24 * 3600 * 1000);
  return null;
}

export function createUsage(opts = {}) {
  const dataDir = opts.dataDir;
  if (!dataDir || typeof dataDir !== 'string') throw new Error('usage: dataDir is required');
  const test = opts.test === true || process.env.PROTO_USAGE_TEST === '1';
  if (test && !opts.allowProduction) {
    let prod = '';
    try { prod = defaultProductionDataDir(); } catch {}
    if (prod && samePath(dataDir, prod)) throw new Error('usage: refusing to write production data dir in test mode');
  }
  const forcedDisabled = opts.disabled === true || process.env.PROTO_USAGE_DISABLED === '1';
  const optsEnabled = opts.enabled === undefined ? true : (opts.enabled === true || opts.enabled === 1
    || (typeof opts.enabled === 'string' && ['1', 'true', 'on'].includes(opts.enabled.trim().toLowerCase())));
  let enabled = !forcedDisabled && optsEnabled;
  const noNetwork = test && opts.noNetwork === true;
  const endpoint = String(process.env.PROTO_USAGE_ENDPOINT || opts.endpoint || USAGE_ENDPOINT);
  const version = String(opts.version || '');
  const platform = normPlatform(opts.platform || process.platform);
  const arch = normArch(opts.arch || process.arch);
  const channel = String(opts.channel || (platform === 'windows' ? 'caiye-win' : platform === 'macos' ? 'caiye-mac' : 'caiye-linux'));
  const osVersion = String(opts.osVersion || os.release() || '');
  const tzOffset = Number.isFinite(opts.tzOffset) ? opts.tzOffset : -new Date().getTimezoneOffset();
  const queueMax = Number.isFinite(opts.queueMax) ? opts.queueMax : USAGE_QUEUE_MAX;
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : USAGE_TTL_MS;
  const usageDir = path.join(dataDir, 'usage');
  const installFile = path.join(usageDir, 'install-id.json');
  const queueFile = path.join(usageDir, 'queue.json');
  const protocolFile = path.join(usageDir, 'protocol.json');
  const legacyDailyFile = path.join(usageDir, 'daily.json');
  const getLocale = () => (opts.getLocale ? opts.getLocale() : (opts.locale || 'zh-CN'));
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 6000;
  const flushDelayMs = Number.isFinite(opts.flushDelayMs)
    ? opts.flushDelayMs
    : (Number.isFinite(opts.openDelayMs) ? opts.openDelayMs : 1200);
  const heartbeatMs = Number.isFinite(opts.heartbeatMs) && opts.heartbeatMs > 0 ? opts.heartbeatMs : USAGE_HEARTBEAT_MS;
  const backoffBaseMs = Number.isFinite(opts.backoffBaseMs) ? opts.backoffBaseMs : 30000;
  const backoffMaxMs = Number.isFinite(opts.backoffMaxMs) ? opts.backoffMaxMs : 30 * 60 * 1000;
  const shutdownTimeoutMs = Number.isFinite(opts.shutdownTimeoutMs) ? opts.shutdownTimeoutMs : 800;
  const wallNow = typeof opts.nowMs === 'function' ? opts.nowMs : () => Date.now();
  const monoNow = typeof opts.monotonicNow === 'function'
    ? opts.monotonicNow
    : () => Number(process.hrtime.bigint()) / 1e6;
  const uptimeSec = typeof opts.uptimeSec === 'function'
    ? opts.uptimeSec
    : () => Math.floor(process.uptime());
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const debug = (...a) => { if (opts.debug || process.env.PROTO_USAGE_DEBUG === '1') { try { console.error('[usage]', ...a); } catch {} } };
  const actionAllow = new Set(
    (Array.isArray(opts.actions) && opts.actions.length ? opts.actions : DEFAULT_ACTIONS)
      .filter((a) => typeof a === 'string' && ACTION_RE.test(a)),
  );

  let queue = [];
  let installId = '';
  let session = randHex(8); // 16 hex，符合 12–32 hex
  let started = false;
  let startRequested = false;
  let launchEnqueued = false;
  let closing = false;
  let exited = false;
  let active = null; // { aid, startMono, seq }
  let hbTimer = null;
  let flushTimer = null;
  let flushingPromise = null;
  let currentAbort = null;
  let retryNotBefore = 0;
  let failures = 0;
  let unsupported = false;
  let supported = null; // 服务端 supported_events 白名单（null = 未知/旧服务端）
  let legacy = false; // 已回退 schema 1（open/exit），并持久化到 protocol.json

  // ---------- 持久化 ----------
  function atomicWrite(file, obj) {
    fs.mkdirSync(usageDir, { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function unlinkQuiet(file) { try { fs.unlinkSync(file); } catch {} }
  function ensureInstallId() {
    if (installId) return installId;
    try {
      const j = JSON.parse(fs.readFileSync(installFile, 'utf8'));
      const id = typeof j === 'string' ? j : j && j.install_id;
      if (typeof id === 'string' && INSTALL_RE.test(id)) { installId = id; return id; }
    } catch {}
    installId = randHex(16); // 32 hex
    try { atomicWrite(installFile, { install_id: installId, created_at: new Date(wallNow()).toISOString() }); } catch {}
    return installId;
  }
  function saveQueue() {
    if (!enabled) return;
    try {
      atomicWrite(queueFile, {
        schema: legacy ? 1 : USAGE_SCHEMA,
        protocol: legacy ? 'v1' : 'v2',
        events: queue,
        retry_not_before: retryNotBefore > 0 ? retryNotBefore : 0,
        failures,
      });
    } catch (err) {
      log('usage queue save failed: ' + (err && err.message ? err.message : err));
    }
  }
  function loadProtocol() {
    try {
      const j = JSON.parse(fs.readFileSync(protocolFile, 'utf8'));
      legacy = !!(j && (j.protocol === 'v1' || j.schema === 1 || j.schema === '1'));
    } catch { legacy = false; }
  }
  function saveProtocol() {
    try { atomicWrite(protocolFile, { protocol: 'v1', schema: 1, detected_at: new Date(wallNow()).toISOString() }); } catch {}
  }
  function purgeLocalData() {
    queue = [];
    installId = '';
    try { unlinkQuiet(queueFile); } catch {}
    try { unlinkQuiet(installFile); } catch {}
    try { unlinkQuiet(protocolFile); } catch {}
    try { unlinkQuiet(legacyDailyFile); } catch {}
  }
  function validV2Stored(e) {
    if (!e || typeof e !== 'object' || !EVENT_TYPES.has(e.type)) return false;
    if (typeof e.eid !== 'string' || !EID_RE.test(e.eid)) return false;
    if (!Number.isFinite(e.t)) return false;
    if (typeof e.session !== 'string' || !SESSION_RE.test(e.session)) return false;
    if (e.type === 'active_start') return typeof e.aid === 'string' && AID_RE.test(e.aid) && START_REASONS.has(e.reason);
    if (e.type === 'heartbeat') return typeof e.aid === 'string' && AID_RE.test(e.aid) && Number.isFinite(e.seq) && Number.isFinite(e.active_s);
    if (e.type === 'active_end') return typeof e.aid === 'string' && AID_RE.test(e.aid) && Number.isFinite(e.active_s) && END_REASONS.has(e.reason);
    if (e.type === 'exit') return Number.isFinite(e.uptime_s);
    if (e.type === 'action') return typeof e.action === 'string' && ACTION_RE.test(e.action);
    return true; // launch
  }
  function validV1Stored(e) {
    // 回退模式下队列内部仍存 launch/exit（发送时 launch→open）；也接受旧版 v1 的 open/exit。
    if (!e || typeof e !== 'object') return false;
    if (e.type !== 'launch' && e.type !== 'open' && e.type !== 'exit') return false;
    if (typeof e.eid !== 'string' || !V1_EID_RE.test(e.eid)) return false;
    if (!Number.isFinite(e.t)) return false;
    if (typeof e.session !== 'string' || !SESSION_RE.test(e.session)) return false;
    if (e.type === 'exit' && e.duration_s !== undefined && !Number.isFinite(e.duration_s)) return false;
    return true;
  }
  function loadQueue() {
    queue = [];
    if (!enabled) return;
    try {
      const j = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
      const list = Array.isArray(j) ? j : (j && Array.isArray(j.events) ? j.events : []);
      const cutoff = (wallNow() - ttlMs) / 1000;
      const seen = new Set();
      const out = [];
      for (const e of list) {
        // v2 模式下 v1 的 open/exit 旧事件不带 v2 字段，不再补发，避免与 v2 双计数。
        if (!(legacy ? validV1Stored(e) : validV2Stored(e))) continue;
        if (Number(e.t) < cutoff) continue;
        if (seen.has(e.eid)) continue;
        seen.add(e.eid);
        out.push(e);
      }
      queue = out.slice(-queueMax);
      if (j && !Array.isArray(j)) {
        if (Number.isFinite(j.retry_not_before) && j.retry_not_before > wallNow()) retryNotBefore = j.retry_not_before;
        if (Number.isFinite(j.failures) && j.failures > 0) failures = Math.min(Math.floor(j.failures), 20);
      }
      repairOrphanActive();
    } catch { queue = []; }
  }
  // 上次进程被强制结束（崩溃/断电）时队列里会留下没有 active_end 的活跃区间：
  // 下次启动补一条 active_end(reason:'other')，累计时长取该区间最后一条心跳（没有心跳则 0）。
  function repairOrphanActive() {
    if (legacy) return;
    const starts = new Map();
    const ended = new Set();
    const lastByAid = new Map();
    for (const e of queue) {
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'active_start' && typeof e.aid === 'string' && !starts.has(e.aid)) starts.set(e.aid, e);
      else if (e.type === 'active_end' && typeof e.aid === 'string') ended.add(e.aid);
      else if (e.type === 'heartbeat' && typeof e.aid === 'string') lastByAid.set(e.aid, e);
    }
    let added = 0;
    for (const [aid, st] of starts) {
      if (ended.has(aid)) continue;
      const hb = lastByAid.get(aid);
      queue.push({
        eid: randHex(16), type: 'active_end', t: Math.floor(wallNow() / 1000),
        version: st.version || version, session: st.session || session,
        aid, seq: Math.max(1, Math.floor(Number(hb && hb.seq) || 0) + 1),
        active_s: clampActive(hb && hb.active_s), reason: 'other',
      });
      added += 1;
    }
    if (added) saveQueue();
  }

  // ---------- 事件构造 ----------
  function eventPayload(e) {
    const out = {
      eid: e.eid, type: e.type, t: Math.floor(Number(e.t)), version: e.version || version, session: e.session,
    };
    if (e.type === 'active_start') {
      out.aid = e.aid;
      out.reason = START_REASONS.has(e.reason) ? e.reason : 'foreground';
    } else if (e.type === 'heartbeat') {
      out.aid = e.aid;
      out.seq = Math.max(1, Math.floor(Number(e.seq) || 1));
      out.active_s = clampActive(e.active_s);
    } else if (e.type === 'active_end') {
      out.aid = e.aid;
      const seq = Math.floor(Number(e.seq));
      if (Number.isFinite(seq) && seq > 0) out.seq = seq;
      out.active_s = clampActive(e.active_s);
      out.reason = END_REASONS.has(e.reason) ? e.reason : 'other';
    } else if (e.type === 'exit') {
      const up = clampUptime(e.uptime_s !== undefined ? e.uptime_s : e.duration_s);
      out.uptime_s = up;
      out.duration_s = up; // 兼容旧口径，与 uptime_s 相同
      if (typeof e.reason === 'string' && END_REASONS.has(e.reason)) out.reason = e.reason;
    } else if (e.type === 'action') {
      out.action = e.action;
      const props = sanitizeProps(e.props);
      if (props) out.props = props;
    }
    return out;
  }
  function v1EventPayload(e) {
    const type = e.type === 'launch' || e.type === 'open' ? 'open' : 'exit';
    const out = { eid: e.eid, type, t: Math.floor(Number(e.t)), version: e.version || version, session: e.session };
    if (type === 'exit') {
      const up = clampUptime(e.duration_s !== undefined ? e.duration_s : e.uptime_s);
      out.duration_s = Math.min(86400, up);
    }
    return out;
  }
  function buildPayload(batch) {
    const base = {
      app: 'caiye',
      install_id: ensureInstallId(),
      version,
      platform,
      arch,
      os_version: osVersion,
      locale: normLocale(getLocale()),
      channel,
      tz_offset: tzOffset,
      ...(_sharedDeviceId() ? { device_id: _sharedDeviceId() } : {}),
    };
    if (legacy) {
      return { schema: 1, ...base, events: batch.map(v1EventPayload) };
    }
    return { schema: USAGE_SCHEMA, ...base, events: batch.map(eventPayload) };
  }
  function pickBatch() {
    let batch = queue.slice(0, BATCH_MAX);
    while (batch.length && Buffer.byteLength(JSON.stringify(buildPayload(batch)), 'utf8') > PAYLOAD_MAX_BYTES) batch.pop();
    return batch;
  }
  function enqueue(type, extra = {}) {
    if (!enabled || exited) return null;
    if (closing && type !== 'exit') return null;
    if (!EVENT_TYPES.has(type)) return null;
    if (supported && !supported.has(type)) return null;
    if (legacy && type !== 'launch' && type !== 'exit') return null;
    const e = {
      eid: randHex(16),
      type,
      t: Math.floor(wallNow() / 1000),
      version,
      session,
      ...extra,
    };
    queue.push(e);
    if (queue.length > queueMax) queue = queue.slice(-queueMax);
    saveQueue(); // 先入队持久化，再发送
    scheduleFlush(flushDelayMs);
    return e;
  }

  // ---------- 发送调度 ----------
  function clearFlushTimer() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  }
  function scheduleFlush(delayMs = 0) {
    if (!enabled || unsupported || exited) return;
    clearFlushTimer();
    const wait = Math.max(Number(delayMs) || 0, retryNotBefore - wallNow(), 0);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush().catch(() => {});
    }, wait);
    if (flushTimer.unref) flushTimer.unref();
  }
  function bumpFailure() {
    failures = Math.min(failures + 1, 20);
    const delay = Math.min(backoffMaxMs, backoffBaseMs * Math.pow(2, Math.min(failures - 1, 10)));
    retryNotBefore = wallNow() + delay;
    saveQueue();
    scheduleFlush(delay);
  }
  function applyResults(batchIds, results) {
    const statusBy = new Map();
    for (const r of results) {
      if (r && typeof r.eid === 'string' && typeof r.status === 'string') statusBy.set(r.eid, r);
    }
    let removed = 0;
    queue = queue.filter((e) => {
      if (!batchIds.has(e.eid)) return true;
      const r = statusBy.get(e.eid);
      if (!r) return true; // 没有回执：保留，下次重试
      if (r.status === 'accepted' || r.status === 'duplicate') { removed += 1; return false; }
      if (r.status === 'rejected') {
        log(`usage event rejected (${e.type}): ${r.reason || 'unknown'}`);
        removed += 1;
        return false;
      }
      return true;
    });
    return removed;
  }
  function dropUnsupportedTypes(supportedList) {
    const set = new Set(supportedList.filter((t) => typeof t === 'string'));
    supported = set;
    const before = queue.length;
    queue = queue.filter((e) => (legacy ? validV1Stored(e) : set.has(e.type)));
    if (queue.length !== before) log(`usage: server does not support ${before - queue.length} queued event(s), dropped silently`);
  }

  function enterLegacyMode() {
    if (legacy) return;
    legacy = true;
    supported = null;
    log('usage: legacy server detected (2xx without supported_events), falling back to schema 1 (open/exit)');
    // 将队列里尚未确认的事件转换为 v1 口径：launch→open（复用 eid，防双计数）、exit→exit（复用 eid），
    // 其余 v2 生命周期事件旧服务端不理解，直接丢弃。
    const out = [];
    for (const e of queue) {
      if (e.type === 'launch' || e.type === 'open') {
        out.push({ eid: e.eid, type: 'launch', t: e.t, version: e.version || version, session: e.session });
      } else if (e.type === 'exit') {
        const up = clampUptime(e.uptime_s !== undefined ? e.uptime_s : e.duration_s);
        out.push({ eid: e.eid, type: 'exit', t: e.t, version: e.version || version, session: e.session, duration_s: up });
      }
    }
    queue = out.slice(-queueMax);
    failures = 0;
    retryNotBefore = 0;
    saveProtocol();
    saveQueue();
  }

  async function sendBatch(batch) {
    const body = JSON.stringify(buildPayload(batch));
    const batchIds = new Set(batch.map((e) => e.eid));
    const ctrl = new AbortController();
    currentAbort = ctrl;
    const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, timeoutMs);
    if (timer.unref) timer.unref();
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (currentAbort === ctrl) currentAbort = null;
      if (!enabled) return false;
      log('usage flush network failed: ' + (err && err.message ? err.message : String(err)));
      bumpFailure();
      return false;
    }
    clearTimeout(timer);
    if (currentAbort === ctrl) currentAbort = null;
    if (!enabled) return false;

    const now = wallNow();
    if (res.status === 429) {
      const ra = parseRetryAfter(res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null, now) ?? 60000;
      failures = Math.min(failures + 1, 20);
      retryNotBefore = now + ra;
      saveQueue();
      scheduleFlush(ra);
      log(`usage rate limited (429), retry after ${Math.round(ra / 1000)}s`);
      return false;
    }
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      // 老服务端没有 usage 接口：静默停用本次进程的统计发送，不打扰用户。
      unsupported = true;
      log(`usage endpoint unavailable (${res.status}), disabled silently`);
      return false;
    }
    let json = null;
    try { json = await res.json(); } catch {}
    if (!enabled) return false;

    if (res.ok) {
      if (!json || typeof json !== 'object') {
        bumpFailure();
        return false;
      }
      if (legacy) {
        if (Array.isArray(json.results)) {
          const removed = applyResults(batchIds, json.results);
          if (Array.isArray(json.supported_events)) dropUnsupportedTypes(json.supported_events);
          if (removed <= 0) { bumpFailure(); return false; }
          failures = 0;
          retryNotBefore = 0;
          saveQueue();
          return true;
        }
        if (json.ok === false) { bumpFailure(); return false; }
        // 真正的老服务端：2xx + ok 即整批收到（没有逐事件回执）
        queue = queue.filter((e) => !batchIds.has(e.eid));
        failures = 0;
        retryNotBefore = 0;
        saveQueue();
        return batch.length > 0;
      }
      // v2 模式：2xx 但没有 supported_events = 老服务端
      if (!Array.isArray(json.supported_events)) {
        enterLegacyMode();
        return true; // 继续用 v1 口径发送转换后的队列
      }
      let removed = 0;
      if (Array.isArray(json.results)) {
        removed = applyResults(batchIds, json.results);
        dropUnsupportedTypes(json.supported_events);
        if (removed <= 0) {
          // 有回执但一条都没删（例如全部缺失）→ 退避后重试，避免空转
          bumpFailure();
          return false;
        }
      } else if (json.ok !== false) {
        // v2 服务端但没给 results：整批视为已收，删除本批
        queue = queue.filter((e) => !batchIds.has(e.eid));
        removed = batch.length;
        dropUnsupportedTypes(json.supported_events);
      } else {
        bumpFailure();
        return false;
      }
      failures = 0;
      retryNotBefore = 0;
      saveQueue();
      return removed > 0;
    }

    // 非 2xx：若有逐事件回执则按回执处理
    if (json && Array.isArray(json.results)) {
      const removed = applyResults(batchIds, json.results);
      if (removed > 0) {
        failures = 0;
        retryNotBefore = 0;
        saveQueue();
        return true;
      }
    }
    bumpFailure();
    return false;
  }

  async function runFlush() {
    try {
      let guard = 0;
      while (enabled && !unsupported && queue.length && wallNow() >= retryNotBefore && guard < 25) {
        guard += 1;
        const batch = pickBatch();
        if (!batch.length) break;
        const progressed = await sendBatch(batch);
        if (!progressed) break;
      }
    } finally {
      flushingPromise = null;
      if (enabled && !unsupported && !exited && queue.length) scheduleFlush(wallNow() >= retryNotBefore ? 0 : retryNotBefore - wallNow());
    }
  }

  /** 发送队列；单飞（并发调用会等待同一轮完成后再检查是否有新事件），可 await。 */
  async function flush() {
    if (!enabled || noNetwork) return;
    while (flushingPromise) {
      try { await flushingPromise; } catch {}
    }
    if (!enabled || unsupported) return;
    if (!queue.length || wallNow() < retryNotBefore) return;
    flushingPromise = runFlush();
    await flushingPromise;
  }

  // ---------- 生命周期 ----------
  function beginLaunch() {
    if (launchEnqueued || !enabled || exited) return;
    launchEnqueued = true;
    enqueue('launch');
  }

  function start() {
    if (exited) return false;
    startRequested = true;
    if (!enabled) { purgeLocalData(); return false; }
    if (started) return true;
    started = true;
    ensureInstallId();
    beginLaunch(); // 入队即持久化；成功发送/入队后不重复
    return true;
  }

  function elapsedActiveS() {
    if (!active) return 0;
    return clampActive(Math.floor((monoNow() - active.startMono) / 1000));
  }
  function stopHeartbeat() {
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
  }
  function startHeartbeat() {
    stopHeartbeat();
    hbTimer = setInterval(() => {
      if (!enabled || !active || exited || closing) return;
      active.seq += 1;
      enqueue('heartbeat', { aid: active.aid, seq: active.seq, active_s: elapsedActiveS() });
    }, heartbeatMs);
    if (hbTimer.unref) hbTimer.unref();
  }

  /** 开始一段活跃区间。reason: open | foreground | visible */
  function activeStart(reason = 'foreground') {
    if (!enabled || !started || exited || closing || active || legacy) return false;
    const r = START_REASONS.has(reason) ? reason : 'foreground';
    const aid = randHex(8); // 16 hex，符合 12–32 hex
    active = { aid, startMono: monoNow(), seq: 0 };
    enqueue('active_start', { aid, reason: r });
    startHeartbeat();
    return true;
  }

  /** 结束当前活跃区间（不产生 exit）。reason: hidden | minimized | window_closed | suspend | lock | quit | ... */
  function activeEnd(reason = 'other') {
    if (!active || !enabled || exited) return false;
    const r = END_REASONS.has(reason) ? reason : 'other';
    const a = active;
    const activeS = elapsedActiveS();
    const seq = a.seq + 1;
    stopHeartbeat();
    active = null;
    enqueue('active_end', { aid: a.aid, seq, active_s: activeS, reason: r });
    return true;
  }

  /** 白名单 action；props 仅保留短枚举/数字/布尔。 */
  function action(name, props) {
    if (!enabled || !started || exited || closing || legacy) return null;
    if (typeof name !== 'string' || !actionAllow.has(name) || !ACTION_RE.test(name)) return null;
    const clean = sanitizeProps(props);
    const extra = { action: name };
    if (clean) extra.props = clean;
    return enqueue('action', extra);
  }

  /** 同步收尾：结束活跃区间、入队 exit 并落盘（只能在进程退出钩子里做同步工作）。 */
  function persistExitSync(reason = 'quit') {
    if (!enabled || exited) return;
    const r = END_REASONS.has(reason) ? reason : 'quit';
    if (active) activeEnd('quit');
    closing = true;
    clearFlushTimer();
    stopHeartbeat();
    if (!started) { exited = true; return; }
    const up = clampUptime(uptimeSec());
    enqueue('exit', { uptime_s: up, duration_s: up, reason: r });
    exited = true;
    clearFlushTimer();
    stopHeartbeat();
  }

  /** 退出前尽力 flush：入队 active_end(quit) + exit，整体等待不超过 timeoutMs，不阻塞退出过久。 */
  async function shutdown(options = {}) {
    if (!enabled) return;
    const opts2 = typeof options === 'string' ? { reason: options } : (options || {});
    const reason = END_REASONS.has(opts2.reason) ? opts2.reason : 'quit';
    if (active) activeEnd('quit');
    if (closing) {
      await raceFlush(opts2.timeoutMs);
      return;
    }
    closing = true;
    clearFlushTimer();
    stopHeartbeat();
    if (!started || exited) return;
    const up = clampUptime(uptimeSec());
    enqueue('exit', { uptime_s: up, duration_s: up, reason });
    exited = true;
    clearFlushTimer();
    await raceFlush(opts2.timeoutMs);
    clearFlushTimer();
    stopHeartbeat();
  }
  function raceFlush(timeoutMsOpt) {
    if (!enabled || noNetwork) return Promise.resolve();
    const ms = Number.isFinite(timeoutMsOpt) ? Math.max(0, timeoutMsOpt) : 1500;
    const p = flush().catch(() => {});
    return Promise.race([
      p,
      new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
      }),
    ]);
  }
  function stop(options) {
    return shutdown(options || {});
  }

  // ---------- 开关 ----------
  function setEnabled(next) {
    // 宽松 truthy 归一：true/1/'1'/'true'/'on' 视为开启，其余 falsy 视为关闭；环境变量强制关闭优先。
    const truthy = next === true || next === 1
      || (typeof next === 'string' && ['1', 'true', 'on'].includes(next.trim().toLowerCase()));
    const want = truthy && !forcedDisabled;
    if (want === enabled) return enabled;
    if (!want) {
      enabled = false;
      stopHeartbeat();
      clearFlushTimer();
      active = null;
      closing = false;
      exited = false;
      started = false;
      launchEnqueued = false;
      retryNotBefore = 0;
      failures = 0;
      unsupported = false;
      supported = null;
      legacy = false;
      try { if (currentAbort) currentAbort.abort(); } catch {}
      currentAbort = null;
      purgeLocalData();
      log('usage disabled: collection stopped, queue cleared, install_id reset');
    } else {
      enabled = true;
      unsupported = false;
      supported = null;
      retryNotBefore = 0;
      failures = 0;
      closing = false;
      exited = false;
      legacy = false;
      queue = [];
      installId = '';
      unlinkQuiet(queueFile);
      unlinkQuiet(installFile);
      unlinkQuiet(protocolFile);
      unlinkQuiet(legacyDailyFile);
      session = randHex(8);
      if (startRequested && !started) {
        started = true;
        launchEnqueued = false;
        ensureInstallId();
        beginLaunch();
        scheduleFlush(0);
      }
      log('usage enabled: a new install_id will be generated');
    }
    return enabled;
  }

  loadProtocol();
  loadQueue();

  return {
    start,
    stop,
    shutdown,
    flush,
    setEnabled,
    isEnabled: () => enabled,
    get enabled() { return enabled; },
    activeStart,
    activeEnd,
    action,
    installHooks,
    isLegacy: () => legacy,
    getQueueLength: () => queue.length,
    getInstallId: () => (enabled ? ensureInstallId() : ''),
    get endpoint() { return endpoint; },
    _debug: {
      queue: () => queue.slice(),
      failures: () => failures,
      retryNotBefore: () => retryNotBefore,
      session: () => session,
      legacy: () => legacy,
      active: () => (active ? { ...active } : null),
    },
  };

  function installHooks() {
    if (opts.noHooks) return;
    const safeSync = () => { try { persistExitSync('quit'); } catch {} };
    try { process.on('beforeExit', safeSync); } catch {}
    try { process.on('exit', safeSync); } catch {}
    for (const sig of ['SIGINT', 'SIGTERM']) {
      try {
        const h = () => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            try { process.removeListener(sig, h); } catch {}
            try { process.exit(0); } catch {}
          };
          try {
            Promise.resolve(shutdown({ reason: 'quit', timeoutMs: shutdownTimeoutMs })).finally(finish);
          } catch { finish(); }
          const t = setTimeout(finish, shutdownTimeoutMs + 400);
          if (t.unref) t.unref();
        };
        process.on(sig, h);
        if (opts.hookRef) opts.hookRef.push(h);
      } catch {}
    }
  }
}

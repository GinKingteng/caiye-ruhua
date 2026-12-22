// usage.mjs — 匿名使用统计（open / exit）：本地队列 + 后台批量上报。
// 设计约束（见内部需求/技术方案，勿在仓库里引用内部文档）：
//   · 只采集白名单字段：install_id / version / platform / arch / os_version / locale /
//     channel / tz_offset + 事件 eid/type/t/session/duration_s；绝不采集文件、路径、内容、账号。
//   · 启动就绪后延迟 2–5 秒入队 open 并异步 flush；退出时把 exit 同步写入本地队列、不发网络，
//     下次启动随批补报。
//   · 失败静默：保留队列，下次启动补报；本次运行最多一次延迟重试（30–60 秒）；每日请求上限。
//   · 4xx（429 除外）丢弃该批；429 本次停止、保留队列；超时 5–8 秒。
//   · 测试用 PROTO_USAGE_ENDPOINT 覆盖端点、PROTO_USAGE_DISABLED=1 禁用；测试必须用独立 dataDir，
//     本模块拒绝在测试模式下写入正式数据目录。
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

export const USAGE_ENDPOINT = 'https://www.jianqingteng.com/qingtengfang/api/usage.php';
export const USAGE_QUEUE_MAX = 200;
export const USAGE_TTL_MS = 30 * 24 * 3600 * 1000;
export const USAGE_DAILY_MAX = 20;

function randHex(bytes) { return randomBytes(bytes).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function dayKey() { return new Date().toISOString().slice(0, 10); }
function isHexId(v, min, max) { return typeof v === 'string' && v.length >= min && v.length <= max && /^[a-z0-9]+$/.test(v); }
function normalizePlatform(p) {
  const s = String(p || '').toLowerCase();
  if (s === 'darwin' || s === 'macos' || s === 'mac') return 'macos';
  if (s === 'win32' || s === 'windows' || s === 'win') return 'windows';
  return 'linux';
}
function normalizeArch(a) {
  const s = String(a || '').toLowerCase();
  if (s === 'arm64' || s === 'aarch64') return 'arm64';
  if (s === 'x64' || s === 'x86_64' || s === 'amd64') return 'x64';
  return 'unknown';
}
function reportLocale(locale) {
  const s = String(locale || '').toLowerCase();
  return s.startsWith('en') ? 'en' : 'zh-CN';
}
function defaultProductionDataDir() {
  const plat = process.platform;
  if (plat === 'win32') {
    const base = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local');
    return join(base, '裁页入画');
  }
  const base = plat === 'darwin'
    ? join(os.homedir(), 'Library', 'Application Support')
    : (process.env.XDG_DATA_HOME || join(os.homedir(), '.local', 'share'));
  return join(base, '裁页入画');
}

export function createUsage(opts = {}) {
  const dataDir = opts.dataDir;
  if (!dataDir || typeof dataDir !== 'string') throw new Error('usage: dataDir is required');
  const isTest = opts.test === true || process.env.PROTO_USAGE_TEST === '1';
  if (isTest && !opts.allowProduction) {
    let prod = '';
    try { prod = defaultProductionDataDir(); } catch {}
    if (prod && String(dataDir) === String(prod)) throw new Error('usage: refusing to write production data dir in test mode');
  }
  const usageDir = join(dataDir, 'usage');
  const installFile = join(usageDir, 'install-id.json');
  const queueFile = join(usageDir, 'queue.json');
  const dailyFile = join(usageDir, 'daily.json');
  const endpoint = String(process.env.PROTO_USAGE_ENDPOINT || opts.endpoint || USAGE_ENDPOINT);
  const envDisabled = process.env.PROTO_USAGE_DISABLED === '1' || opts.disabled === true;
  const queueMax = Number.isFinite(opts.queueMax) ? opts.queueMax : USAGE_QUEUE_MAX;
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : USAGE_TTL_MS;
  const dailyMax = Number.isFinite(opts.dailyMax) ? opts.dailyMax : USAGE_DAILY_MAX;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 6000;
  const openDelayMs = Number.isFinite(opts.openDelayMs) ? opts.openDelayMs : (2000 + Math.floor(Math.random() * 3001));
  const retryDelayMs = Number.isFinite(opts.retryDelayMs) ? opts.retryDelayMs : (30000 + Math.floor(Math.random() * 30001));
  const version = String(opts.version || '');
  const platform = normalizePlatform(opts.platform || process.platform);
  const channel = String(opts.channel || (platform === 'windows' ? 'caiye-win' : platform === 'macos' ? 'caiye-mac' : 'caiye-linux'));
  const arch = normalizeArch(opts.arch || process.arch);
  const osVersion = String(opts.osVersion || os.release() || '');
  const getLocale = typeof opts.getLocale === 'function' ? opts.getLocale : () => opts.locale || 'zh-CN';

  let enabled = !envDisabled && opts.enabled !== false;
  let installId = '';
  let queue = [];
  let daily = { date: dayKey(), count: 0 };
  const session = randHex(6); // 12 位 hex
  let startedAt = 0;
  let startCalled = false;
  let startTimer = null;
  let retryTimer = null;
  let retryUsed = false;
  let flushing = false;
  let openQueued = false;
  let exitRecorded = false;
  let stopped = false;

  const debug = (...a) => { if (opts.debug || process.env.PROTO_USAGE_DEBUG === '1') { try { console.error('[usage]', ...a); } catch {} } };

  function atomicWrite(file, obj) {
    mkdirSync(usageDir, { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  }

  function ensureInstallId() {
    if (installId) return installId;
    try {
      if (existsSync(installFile)) {
        const raw = readFileSync(installFile, 'utf8');
        let j = null;
        try { j = JSON.parse(raw); } catch {}
        const id = j && typeof j === 'object' ? j.install_id : (typeof j === 'string' ? j : '');
        if (isHexId(id, 16, 64)) { installId = id; return installId; }
      }
    } catch {}
    installId = randHex(16); // 32 位小写 hex
    try { atomicWrite(installFile, { install_id: installId, created_at: new Date().toISOString() }); } catch (e) { debug('install-id write failed', e && e.message); }
    return installId;
  }

  function loadDaily() {
    try {
      if (!existsSync(dailyFile)) return;
      const j = JSON.parse(readFileSync(dailyFile, 'utf8'));
      if (j && j.date === dayKey() && Number.isFinite(Number(j.count))) daily = { date: j.date, count: Math.max(0, Math.floor(Number(j.count))) };
      else daily = { date: dayKey(), count: 0 };
    } catch { daily = { date: dayKey(), count: 0 }; }
  }
  function saveDaily() {
    try { atomicWrite(dailyFile, daily); } catch (e) { debug('daily write failed', e && e.message); }
  }
  function bumpDaily() {
    if (daily.date !== dayKey()) daily = { date: dayKey(), count: 0 };
    daily.count += 1;
    saveDaily();
  }
  function canRequest() {
    if (daily.date !== dayKey()) daily = { date: dayKey(), count: 0 };
    return daily.count < dailyMax;
  }

  function sanitizeEvent(e) {
    if (!e || typeof e !== 'object') return null;
    const type = e.type === 'exit' ? 'exit' : e.type === 'open' ? 'open' : '';
    if (!type) return null;
    if (!isHexId(e.eid, 8, 32)) return null;
    const t = Number(e.t);
    if (!Number.isFinite(t) || t <= 0) return null;
    const out = { eid: e.eid, type, t: Math.floor(t), version: String(e.version || version || ''), session: String(e.session || '') };
    if (type === 'exit') out.duration_s = Math.max(0, Math.min(86400, Math.round(Number(e.duration_s) || 0)));
    return out;
  }

  function pruneQueue() {
    const cutoff = (Date.now() - ttlMs) / 1000;
    let next = queue.filter(e => e && Number.isFinite(e.t) && e.t >= cutoff);
    next.sort((a, b) => a.t - b.t || (a.type === 'open' ? -1 : 1));
    if (next.length > queueMax) next = next.slice(next.length - queueMax);
    const changed = next.length !== queue.length;
    queue = next;
    return changed;
  }

  function loadQueue() {
    queue = [];
    try {
      if (!existsSync(queueFile)) return;
      const j = JSON.parse(readFileSync(queueFile, 'utf8'));
      const list = Array.isArray(j) ? j : (j && Array.isArray(j.events) ? j.events : []);
      queue = list.map(sanitizeEvent).filter(Boolean);
      pruneQueue();
    } catch { queue = []; }
  }
  function saveQueue() {
    try { atomicWrite(queueFile, { schema: 1, events: queue }); } catch (e) { debug('queue write failed', e && e.message); }
  }
  function clearQueueFile() {
    queue = [];
    try { if (existsSync(queueFile)) rmSync(queueFile, { force: true }); } catch {}
  }
  function enqueue(event) {
    const e = sanitizeEvent(event);
    if (!e) return;
    queue.push(e);
    pruneQueue();
    saveQueue();
  }
  function removeBatch(batch) {
    const ids = new Set(batch.map(e => e.eid));
    queue = queue.filter(e => !ids.has(e.eid));
    saveQueue();
  }

  function buildPayload(batch) {
    return {
      schema: 1,
      app: 'caiye',
      install_id: ensureInstallId(),
      version,
      platform,
      arch,
      os_version: osVersion,
      locale: reportLocale(getLocale()),
      channel,
      tz_offset: -new Date().getTimezoneOffset(),
      events: batch.map(e => {
        const o = { eid: e.eid, type: e.type, t: e.t, version: e.version || version, session: e.session };
        if (e.type === 'exit') o.duration_s = Math.max(0, Math.min(86400, Math.round(Number(e.duration_s) || 0)));
        return o;
      }),
    };
  }

  async function sendBatch(batch) {
    bumpDaily();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(buildPayload(batch)),
        signal: ctrl.signal,
      });
      let txt = '';
      try { txt = await res.text(); } catch {}
      if (res.status === 429) return 'rate';
      if (res.status >= 400 && res.status < 500) return 'drop';
      if (!res.ok) return 'retry';
      if (txt) { try { const j = JSON.parse(txt); if (j && j.ok === false) return 'retry'; } catch {} }
      return 'ok';
    } catch { return 'retry'; } finally { clearTimeout(timer); }
  }

  function scheduleRetry() {
    if (retryUsed || retryTimer || envDisabled || !enabled) return;
    retryUsed = true;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (enabled && !stopped) flush();
    }, retryDelayMs);
    try { retryTimer.unref && retryTimer.unref(); } catch {}
  }

  async function flush() {
    if (!enabled || envDisabled || flushing || stopped) return;
    pruneQueue();
    if (!queue.length) return;
    if (!canRequest()) return;
    flushing = true;
    try {
      while (enabled && queue.length && canRequest()) {
        const batch = queue.slice(0, Math.min(100, queue.length));
        const r = await sendBatch(batch);
        debug('batch', batch.length, '->', r);
        if (r === 'ok') { removeBatch(batch); continue; }
        if (r === 'drop') { removeBatch(batch); continue; }
        if (r === 'rate') { break; }
        if (!retryTimer) scheduleRetry();
        break;
      }
    } finally {
      flushing = false;
    }
  }

  function scheduleStart() {
    if (startTimer || stopped || !enabled) return;
    startTimer = setTimeout(() => {
      startTimer = null;
      try {
        if (!enabled || stopped) return;
        if (!openQueued) {
          startedAt = Date.now();
          openQueued = true;
          enqueue({ eid: randHex(16), type: 'open', t: nowSec(), version, session });
        }
        ensureInstallId();
        flush();
      } catch (e) { debug('start failed', e && e.message); }
    }, Math.max(0, openDelayMs));
    try { startTimer.unref && startTimer.unref(); } catch {}
  }

  function recordExit() {
    if (!enabled || envDisabled || exitRecorded) return;
    if (!openQueued) return;
    exitRecorded = true;
    try {
      const now = Date.now();
      const dur = Math.max(0, Math.min(86400, Math.round((now - (startedAt || now)) / 1000)));
      enqueue({ eid: randHex(16), type: 'exit', t: Math.floor(now / 1000), duration_s: dur, version, session });
    } catch (e) { debug('exit write failed', e && e.message); }
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  }

  function disable() {
    enabled = false;
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    clearQueueFile();
    openQueued = false;
    exitRecorded = false;
    startedAt = 0;
  }
  function enable() {
    if (envDisabled) return;
    const wasDisabled = !enabled;
    enabled = true;
    // 关闭期间清过队列；重新开启后由「下一次启动」恢复采集（不追补 open）。
    if (!wasDisabled) return;
  }

  function start() {
    startCalled = true;
    // 环境变量禁用（测试模式）：完全不动磁盘、不发请求
    if (envDisabled) return;
    loadQueue();
    loadDaily();
    if (!enabled) { clearQueueFile(); return; }
    ensureInstallId();
    scheduleStart();
  }

  function installHooks() {
    if (opts.noHooks) return;
    const safeExit = () => { try { recordExit(); } catch {} };
    try { process.on('beforeExit', safeExit); } catch {}
    try { process.on('exit', safeExit); } catch {}
    for (const sig of ['SIGINT', 'SIGTERM']) {
      try {
        const h = () => {
          safeExit();
          try { process.removeListener(sig, h); } catch {}
          try { process.kill(process.pid, sig); } catch { try { process.exit(0); } catch {} }
        };
        process.on(sig, h);
        if (opts.hookRef && opts.hookRef) opts.hookRef.push(h);
      } catch {}
    }
  }

  return {
    get enabled() { return enabled && !envDisabled; },
    get installId() { try { return ensureInstallId(); } catch { return ''; } },
    get queueLength() { return queue.length; },
    get endpoint() { return endpoint; },
    start,
    flush,
    disable,
    enable,
    setEnabled(on) { if (on) enable(); else disable(); },
    recordExit,
    installHooks,
    stop() { stopped = true; recordExit(); },
    _debug: { queue: () => queue.slice(), daily: () => ({ ...daily }), session, openQueued: () => openQueued },
  };
}

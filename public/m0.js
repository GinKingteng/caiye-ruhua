/* 裁页入画 · M0 前端壳
 * 一级导航：HTML 转原型 / AI 生成原型 / 设计检查；结果工作区（对照 / 网页 / 结果图）。
 * 复用纯模块：lib/router.mjs、lib/keepalive.mjs、lib/view-store.mjs、lib/reset-policy.mjs。
 * 旧 app.js 的 boot() 在 window.__M0_SHELL__ 为真时直接返回，只保留其 bind()/initUsageLifecycle() 与设置/检查/场景子模块。
 */
/* 纯模块来自 public/lib/*.mjs（唯一源码）。
 * 本地 server.mjs 的 /static 目前把 .mjs 按 application/octet-stream 返回，浏览器会以 MIME 不对拒绝直接 import；
 * 因此取同一份源码用 text/javascript 的 Blob URL 动态导入（不复制、不改写模块）。 */
async function loadLib(name) {
  const url = '/static/lib/' + name + '.mjs';
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error('无法加载纯模块 ' + url + '（HTTP ' + r.status + '）');
  const code = await r.text();
  // 始终走 text/javascript Blob：与 server.mjs 当前对 .mjs 的 MIME 处理无关，也不产生控制台报错
  const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  return await import(blobUrl);
}
const { createRouter, PRIMARY_IDS, CHECK_PANELS, VIEW_KINDS } = await loadLib('router');
const { createStagePool } = await loadLib('keepalive');
const {
  VIEW_STORE_KEY, MAX_ARTIFACTS_PER_TASK, pagesOf, pageCountOf, validateMemory,
  resolveLanding, homeMemory, setArtifactMemory,
} = await loadLib('view-store');
const {
  DEFAULT_RESET_STATE, RESET_RELOAD_TIMEOUT_MS, requestReset, confirmReset, cancelReset,
  resetFailed, retryReset, dismissResetError, resetSucceeded, exitFullscreen,
  setViewContext, markInteracted,
} = await loadLib('reset-policy');

const TOKEN = (typeof window.__CAIYE_TOKEN === 'string' && window.__CAIYE_TOKEN) || '';
const isEnUi = () => ((window.__i18n && window.__i18n.lang) || document.documentElement.getAttribute('lang') || 'zh-CN') === 'en-US';
const L = (zh, en) => isEnUi() ? en : zh;
const T = (x) => (window.t && typeof window.t === 'function') ? window.t(x) : x;
const MAX_HTML_BYTES = 8 * 1024 * 1024;
// 文件夹整包上传的默认上限（与后端 lib/folder-site.mjs 的 FOLDER_LIMITS_DEFAULTS 一致；后端可以用环境变量覆盖）
const FOLDER_LIMITS = { maxFiles: 500, maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 40 * 1024 * 1024, maxDepth: 12 };
const FOLDER_ALLOWED_EXTS = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.json',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.webm', '.ogg', '.wav',
]);
const FOLDER_SKIP_NAMES = new Set(['__macosx', 'node_modules', 'thumbs.db', 'desktop.ini']);
const LS_ROUTE = 'cyrh.m0.route.v1';
const LS_VIEWS = 'cyrh.m0.views.v1';
const LS_PENDING = 'cyrh.m0.pending.v1';
const LS_ZOOM = 'cyrh.m0.zoom.v1';

const E = (id) => document.getElementById(id);
function pickHtmlFile() {
  // 原生壳会读取 window.__pickKind 决定文件面板类型；从设计检查页切回来后必须清零，
  // 否则残留的 proto-dir 会把网页选择器变成“只能选文件夹”。
  try { window.__pickKind = ''; } catch (e) {}
  const fi = E('m0FileIn'); if (fi) fi.click();
}
function pickFolder() {
  // 原生壳读取 window.__pickKind 决定文件面板类型；html-dir 只选文件夹（见 mac/ProtoStudio.swift）。
  try { window.__pickKind = 'html-dir'; } catch (e) {}
  const fi = E('m0FolderIn'); if (fi) fi.click();
}
function folderExtOf(p) { const m = /\.([A-Za-z0-9]+)$/.exec(String(p || '')); return m ? '.' + m[1].toLowerCase() : ''; }
function isFolderHtmlPath(p) { const e = folderExtOf(p); return e === '.html' || e === '.htm'; }
function isFolderHiddenPath(p) {
  for (const seg of String(p || '').split('/')) {
    if (!seg) continue;
    if (seg.startsWith('.')) return true;
    if (FOLDER_SKIP_NAMES.has(seg.toLowerCase())) return true;
  }
  return false;
}
/** 前端侧规范化：只接受相对的 posix 路径；不合法返回 null（与后端 normalizeFolderPath 同口径）。 */
function normFolderRel(raw) {
  if (typeof raw !== 'string') return null;
  if (!raw || raw.length > 400) return null;
  if (raw.includes('\0') || raw.includes('\\')) return null;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  const parts = raw.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg.length > 120) return null;
    if (/[\x00-\x1f\x7f<>:"|?*#]/.test(seg)) return null;
    if (seg.endsWith(' ') || seg.endsWith('.')) return null;
  }
  return parts.join('/');
}
function sortFolderHtmlPaths(paths) {
  const rank = (p) => {
    const root = !p.includes('/');
    const base = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
    const index = base === 'index.html' ? 0 : (base === 'index.htm' ? 1 : 2);
    return (root ? index : 3) * 1000;
  };
  return Array.from(new Set(paths)).sort((a, b) => (rank(a) - rank(b)) || (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
}
/** 自动入口：根 index.html / index.htm → 根目录第一个 html → 任意位置第一个 html（与后端 pickEntryHtml 一致）。 */
function pickFolderEntry(htmls) {
  const list = sortFolderHtmlPaths(htmls || []);
  if (!list.length) return '';
  const roots = list.filter((p) => !p.includes('/'));
  return roots[0] || list[0];
}
function folderSkipText(skipped) {
  const map = { hidden: '隐藏/系统文件', unsupported: '不支持的文件类型', empty: '空文件', tooDeep: '目录层级过深的文件', badPath: '路径不安全的文件' };
  const enmap = { hidden: 'Hidden/system files', unsupported: 'Unsupported file types', empty: 'Empty files', tooDeep: 'Files nested too deeply', badPath: 'Unsafe file paths' };
  const keys = Object.keys(map).filter((k) => skipped && skipped[k]);
  if (isEnUi()) return keys.map((k) => `${enmap[k]}: ${skipped[k]}`).join(', ');
  return keys.map((k) => `${map[k]} ${skipped[k]} 个`).join('、');
}
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newId = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
function fmtBytes(n) { n = Number(n) || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(2) + ' MB'; }
function fmtTime(d) { const dt = d instanceof Date ? d : new Date(d); if (isNaN(dt)) return ''; const n = new Date(); const p = (x) => String(x).padStart(2, '0'); return (dt.getFullYear() === n.getFullYear() ? '' : dt.getFullYear() + '-') + (dt.getMonth() + 1) + '-' + dt.getDate() + ' ' + p(dt.getHours()) + ':' + p(dt.getMinutes()); }
function lsGet(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }

/* ---------------- 状态 ---------------- */
const router = createRouter();
const S = {
  router,
  tasks: [], tasksLoaded: false, tasksError: null, filter: 'all', q: '',
  cur: null, curLoading: false, curToken: 0, curError: null, curSig: '',
  views: lsGet(LS_VIEWS, {}) || {},
  memStore: lsGet(VIEW_STORE_KEY, {}) || {},
  pending: lsGet(LS_PENDING, null),
  pool: createStagePool({ maxTasks: 3, maxSourceBytes: 40 * 1024 * 1024 }),
  slots: new Map(),
  shots: new Map(), shotTick: 0,
  file: null,
  opt: { method: 'local', rpVersion: 11, snapshot: false, modelId: '' },
  running: null, lastRun: null, aiClock: 0,
  full: false, rst: { ...DEFAULT_RESET_STATE, link: 'off' },
  resetAt: null, resetTimer: 0,
  zoomByTask: lsGet(LS_ZOOM, {}) || {},
  rzoomByTask: lsGet('cyrh.rzoom.v1', {}) || {},
  interactedTasks: new Set(),
  leaveCheck: false,
  enh: null, enhNote: null, bannerNote: null,
  sceneOp: null,
  poll: { timer: 0, taskId: null, since: 0 },
};
let CFG_LAST = {};
if (S.pending && S.pending.link) { /* noop */ }

function getCfg() { try { return (typeof CFG !== 'undefined' && CFG) || CFG_LAST; } catch (e) { return CFG_LAST; } }
async function refreshConfig() { try { const c = await api('/api/config'); CFG_LAST = c || {}; try { CFG = CFG_LAST; } catch (e) {} return CFG_LAST; } catch (e) { return getCfg(); } }
function configuredModels() { const ms = getCfg().models; return (Array.isArray(ms) ? ms : []).filter((m) => m && m.hasKey && m.id); }
function activeModel() { const c = getCfg(); const ms = configuredModels(); return ms.find((m) => m.id === c.activeModelId) || ms[0] || null; }

/* ---------------- 网络 ---------------- */
function mkErr(payload, status) {
  const e = new Error((payload && (payload.error || payload.message)) || ('HTTP ' + (status || '?')));
  if (payload && typeof payload === 'object') { e.code = payload.code; e.hint = payload.hint; e.payload = payload; }
  e.status = status;
  return e;
}
async function api(path, opt = {}) {
  const { method = 'GET', body, signal } = opt;
  const headers = {};
  if (TOKEN) headers['X-Caiye-Token'] = TOKEN;
  const init = { method, headers, credentials: 'same-origin', cache: 'no-store' };
  if (signal) init.signal = signal;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(path, init);
  const ct = res.headers.get('content-type') || '';
  let data = null;
  try { data = ct.includes('json') ? await res.json() : await res.text(); } catch (e) {}
  if (!res.ok || (data && typeof data === 'object' && data.ok === false)) throw mkErr(typeof data === 'object' && data ? data : { error: String(data || '') }, res.status);
  return data;
}
function friendly(e) {
  if (!e) return '未知错误';
  let m = e.message || String(e);
  if (e.hint && !m.includes(e.hint)) m += '（' + e.hint + '）';
  if (e.code && !m.includes(e.code)) m += ' [' + e.code + ']';
  return m;
}
let toastTimer = 0;
function toast(msg, ms = 2600) {
  let t = E('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; document.body.appendChild(t); }
  if (!t.getAttribute('role')) { t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite'); t.setAttribute('aria-atomic', 'true'); }
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), ms);
}

/* ---------------- 任务视图辅助 ---------------- */
function curTask() { return S.cur && S.cur.task ? S.cur.task : null; }
function curView() { const t = curTask(); if (!t) return null; if (!S.views[t.id]) S.views[t.id] = { view: 'cmp', page: 1 }; return S.views[t.id]; }
function versionsOfCur() { return (S.cur && S.cur.versions) || []; }
function curVersion() {
  const d = S.cur; if (!d) return null;
  const vs = d.versions || []; if (!vs.length) return null;
  const task = d.task || {}; const v = S.views[task.id] || {};
  const want = v.versionId || task.viewedVersionId || task.currentVersionId;
  let ver = vs.find((x) => x.id === want);
  if (!ver) ver = vs.find((x) => x.id === task.currentVersionId) || vs.slice().sort((a, b) => (a.n || 0) - (b.n || 0)).pop();
  return ver || null;
}
function artById(aid) { return ((S.cur && S.cur.artifacts) || []).find((a) => a.id === aid) || null; }
function rawArts() { return (S.cur && S.cur.artifacts) || []; }
function isRuntimeArt(a) { return a && (a.method === 'runtime' || a.group === 'runtime'); }
function isLegacyArt(a) { return !!(a && a.legacy && (a.legacy.isLegacy || a.legacy.source || a.legacy.legacyId)); }
function nativeArts() {
  if (!S.cur) return [];
  const ver = curVersion(); const vid = ver && ver.id;
  const all = rawArts().filter((a) => !isRuntimeArt(a) && a.status !== 'retired' && a.status !== 'superseded');
  const inVer = vid ? all.filter((a) => !a.versionId || a.versionId === vid) : all;
  return inVer.length ? inVer : all;
}
function runtimeArts() {
  if (!S.cur) return [];
  const ver = curVersion(); const vid = ver && ver.id;
  return rawArts().filter((a) => isRuntimeArt(a) && a.status !== 'retired' && (!vid || !a.versionId || a.versionId === vid));
}
function curArtifact() { const v = curView(); const arts = nativeArts(); return arts.find((a) => a.id === (v && v.artifactId)) || null; }
function bArtifactOf() { const v = curView(); const arts = nativeArts(); return arts.find((a) => a.id === (v && v.bArtifactId)) || null; }
function canAB() { return nativeArts().filter((a) => a.status === 'done').length >= 2 || nativeArts().length >= 2; }
function kindOfTask(t) {
  if (!t) return 'web';
  const k = t.kind || 'web'; const ok = t.legacy && t.legacy.originalKind;
  if (k === 'checkup' || k === 'spec') return k;
  if (ok === 'checkup' || ok === 'spec') return ok;
  if (k === 'ai' || k === 'prompt' || ok === 'ai' || ok === 'prompt') return 'ai';
  return 'web';
}
/* ---------------- 场景快照工作区辅助 ---------------- */
function isSceneSnapTask(t) { return !!(t && (t.subkind === 'scene' || t.method === 'snapshot' || t.kind === 'scene')); }
function sceneOpActiveFor(t) { return !!(t && S.sceneOp && S.sceneOp.on && S.sceneOp.taskId === t.id); }
function sceneHasSession(id) { try { return !!(id && window.SceneUI && window.SceneUI.hasSession && window.SceneUI.hasSession(id)); } catch (e) { return false; } }
function ensureSceneViewInOp() {
  const host = E('m0SceneOp'), sv = E('sceneView');
  if (host && sv) { host.hidden = false; if (sv.parentElement !== host) host.appendChild(sv); sv.hidden = false; }
}
async function enterSceneTask(tid, vid) {
  if (!tid) return;
  S.sceneOp = { taskId: tid, on: true };
  const wrap = E('m0SceneWrap'); if (wrap) wrap.hidden = true;
  await openTask(tid, { fromScene: true });
}
async function sceneHandoff(tid, artifactIds) {
  if (!tid) return;
  if (S.sceneOp && S.sceneOp.taskId === tid) S.sceneOp = null;
  if (S.sceneKeep && S.sceneKeep.taskId === tid) S.sceneKeep = null;
  const arts = Array.isArray(artifactIds) ? artifactIds : [];
  await openTask(tid, { fromScene: true, preferArtifactId: arts[0] || '' });
  try { if (S.tasksLoaded) await refreshTasks(); } catch (e) {}
}
async function reopenScene() {
  const t = curTask(); if (!t || !isSceneSnapTask(t)) return;
  if (isLegacyTask(t)) { toast('旧版任务只读，不能重新选择画面；请新建任务再读取原 HTML。', 3200); return; }
  S.sceneOp = { taskId: t.id, on: true };
  S.full = false; document.body.classList.remove('m0-full');
  hideResetPop(); closeResetPop(false); closeEnhPanel();
  if (!sceneHasSession(t.id)) {
    if (!window.SceneUI || typeof window.SceneUI.resumeTask !== 'function') {
      toast('可选画面暂时恢复不了：请重新拖入原 HTML 再读取一次。', 3600);
      S.sceneOp = null; renderResult(); return;
    }
    const ver = curVersion();
    try {
      await window.SceneUI.resumeTask(t.id, (ver && ver.id) || 'v1');
    } catch (e) { toast('恢复可选画面失败：' + friendly(e), 4200); }
    renderResult(); renderTaskList();
    return;
  }
  renderResult(); renderTaskList();
}
function primaryOfTask(t) { const k = kindOfTask(t); return k === 'ai' ? 'ai' : (k === 'checkup' || k === 'spec' ? 'check' : 'web'); }
function kindLabel(k) { return k === 'ai' ? 'AI 生成' : k === 'checkup' ? '原型体检' : k === 'spec' ? '设计规范' : 'HTML 转原型'; }
function kindIcon(t) { const k = kindOfTask(t); if (k === 'ai') return '✦'; if (k === 'checkup') return '✓'; if (k === 'spec') return '◈'; const ok = t.legacy && t.legacy.originalKind; if (ok === 'scene' || t.subkind === 'scene') return '▤'; return '▣'; }
function isLegacyTask(t) { return !!(t && (t.legacy || t.legacyId)); }
function taskArtCount(t) {
  if (Number.isFinite(t.artifactCount)) return t.artifactCount;
  if (Array.isArray(t.artifacts)) return t.artifacts.filter((a) => !isRuntimeArt(a) && a.status !== 'retired' && a.status !== 'superseded').length;
  return null;
}
function taskSubText(t) {
  const st = t.status || ''; const map = { running: '进行中', queued: '排队中', failed: '失败', canceled: '已取消', interrupted: '已中断', draft: '草稿', pending: '等待中' };
  const parts = [];
  if (st && st !== 'done' && map[st]) parts.push(map[st]);
  const n = taskArtCount(t); if (n) parts.push(L(n + ' 个产物', n + (n === 1 ? ' output' : ' outputs')));
  if (t.legacy) parts.push('旧版只读');
  const d = t.updatedAt || t.createdAt || t.time; if (d) { const s = fmtTime(d); if (s) parts.push(s); }
  return parts.join(' · ') || '已完成';
}
/* 任务副标题拆成「元信息 / 时间」两段：时间独立成段不折行，窄侧栏也不会被切成 12- / 29 */
function taskSubPartsHtml(t) {
  const full = taskSubText(t);
  const i = full.lastIndexOf(' · ');
  if (i <= 0) return `<span class="tm">${esc(full)}</span>`;
  return `<span class="tm">${esc(full.slice(0, i))}</span><span class="tt-time">${esc(full.slice(i + 3))}</span>`;
}

/* ---------------- 产物显示辅助 ---------------- */
function snapLayoutOf(a) { const s = (a && a.snapshot) || {}; return ((s.layout || (a && a.options && a.options.layout)) === 'flat') ? 'flat' : 'collection'; }
function artLabel(a) {
  if (!a) return '产物';
  if (a.legacy || isRuntimeArt(a)) return a.rpName ? String(a.rpName).replace(/\.rp$/i, '') : (a.artifactName || a.label || '产物');
  const m = String(a.method || 'standard');
  if (m === 'snapshot') {
    const s = a.snapshot || {};
    if (s.initialOnly || (a.options && a.options.initialOnly)) return '初始画面';
    if (snapLayoutOf(a) === 'flat') return '平铺一页';
    const parts = Number(s.parts || 1), part = Number(s.part || 1);
    return parts > 1 ? `多页跳转 ${Math.min(part, parts)}/${parts}` : '多页跳转';
  }
  if (m === 'auto' || m === 'standard') return '按页面还原';
  if (m === 'ai') return 'AI 增强';
  if (m === 'full') return '完整交互';
  return 'Axure 原型';
}
function artType(a) {
  if (isRuntimeArt(a)) return { cls: 'runtime', text: '运行时' };
  if (a.legacy) { const ok = a.legacy.originalKind; if (ok === 'prompt' || ok === 'ai') return { cls: 'ai', text: '旧版 AI' }; if (a.legacy.source === 'scene' || ok === 'scene') return { cls: 'snapshot', text: '按操作还原' }; return { cls: 'standard', text: '旧版还原' }; }
  if (a.method === 'snapshot') return { cls: 'snapshot', text: '按操作还原' };
  if (a.method === 'auto') return { cls: 'standard', text: '按页面还原' };
  if (a.method === 'ai') return { cls: 'ai', text: 'AI 增强' };
  if (a.aiEnhanced) return { cls: 'ai', text: 'AI 增强' };
  if (a.method === 'standard') return { cls: 'standard', text: '按页面还原' };
  if (a.method === 'full') return { cls: 'full', text: '完整交互' };
  return { cls: 'standard', text: '产物' };
}
function artStatusText(a) {
  const st = a.status || 'done';
  if (st === 'done') return '已完成';
  if (st === 'queued') return '排队中';
  if (st === 'running') {
    if (a.method === 'ai') {
      const map = { ai_base: '生成基线', ai_plan: 'AI 分析规划', ai_rewrite: 'AI 改写页面', ai_validate: '校验 AI 输出', ai_convert: '本地转换与审计', ai_verify: '确定性校验', ai_decide: '裁决与回退', ai_done: '整理产物' };
      return 'AI 增强中' + (map[a.stage] ? ' · ' + map[a.stage] : (a.stage ? ' · ' + a.stage : ''));
    }
    return a.stage ? ('生成中 · ' + a.stage) : '生成中';
  }
  if (st === 'failed') return '失败';
  if (st === 'canceled') return '已取消';
  if (st === 'interrupted') return '已中断';
  if (st === 'superseded') return '已被替换';
  if (st === 'retired') return '已下架';
  return st;
}
function downgradeOf(a) {
  if (!a) return '';
  if (a.downgraded) return a.downgraded.message || '已按 Axure 9 生成（11 不支持表单控件）';
  if (a.downgradeMessage) return a.downgradeMessage;
  if (Number(a.rpVersionRequested) === 11 && Number(a.rpVersionUsed) === 9) return '已按 Axure 9 生成（11 不支持表单控件）';
  return '';
}
function pageTitleOf(a, page) {
  const p = pagesOf(a).find((x) => x.index === page);
  if (p) return p.title || p.name || '';
  return '';
}
function errTextOf(a) {
  if (!a) return '';
  const e = a.error;
  if (!e) return '';
  if (typeof e === 'string') return e;
  return e.message || e.error || e.code || JSON.stringify(e);
}
function emptyRightHtml() {
  const t0 = curTask();
  if (t0 && isSceneSnapTask(t0) && !isLegacyTask(t0)) {
    return '<div class="m0-shot-ph"><b>还没有生成原型</b><span>这条任务已经扫描完页面，但还没有生成 Axure 产物；不是转换卡住了。</span><button type="button" class="m0-btn sm pri" data-resume-scene>继续选择画面并生成</button></div>';
  }
  if (S.running) return '<div class="m0-shot-ph"><span class="m0-spin"></span><b>正在生成原型</b><span>转换在本机进行，完成后结果图会自动显示在这里。</span></div>';
  return '<div class="m0-shot-ph"><b>还没有原生产物</b><span>这个版本还在转换或生成时，完成后结果图会自动显示在这里。</span></div>';
}
function pendingArtHtml(a) {
  if (isRuntimeArt(a)) return '<div class="m0-shot-ph"><b>运行时产物</b><span>运行时产物没有结果图，会在浏览器里直接打开页面。</span></div>';
  const st = a.status || '';
  if (a.method === 'ai' && (st === 'queued' || st === 'running')) {
    const steps = [['ai_base', '本地基线', '先按页面还原生成基线'], ['ai_plan', '分析规划', 'AI 看问题并给出改写计划'], ['ai_rewrite', 'AI 改写', '生成 Axure-ready HTML'], ['ai_convert', '本地转换与审计', '同一本地转换器重新生成'], ['ai_verify', '确定性校验', '审计、数字与结构对比'], ['ai_decide', '裁决回退', '通过则采用，否则回退基线']];
    const stg0 = a.stage || '';
    const stg = stg0 === 'ai_validate' ? 'ai_rewrite' : stg0;
    let cur = steps.findIndex((x) => x[0] === stg);
    if (st === 'queued' || cur < 0) cur = st === 'running' ? -1 : -2;
    const waiting = st === 'queued';
    const label = (a.progress && a.progress.label) || (waiting ? '正在排队，马上开始…' : '');
    const rows = steps.map((x, i) => {
      const state = waiting ? '' : (cur < 0 ? '' : (i < cur ? 'done' : (i === cur ? 'on' : '')));
      const ico = state === 'done' ? '✓' : (state === 'on' ? '<span class="m0-spin sm"></span>' : '<span class="m0-ai-dot"></span>');
      return `<div class="m0-ai-step ${state}"><span class="ico">${ico}</span><span class="nm">${x[1]}</span><span class="ds">${state === 'on' && stg0 === 'ai_validate' && i === cur ? 'AI 返回内容不合法，继续修复…' : x[2]}</span></div>`;
    }).join('');
    const countTxt = (cur >= 0 && !waiting) ? `第 ${Math.max(1, cur)} / ${steps.length} 步` : '';
    return `<div class="m0-ai-prog">
      <div class="m0-ai-prog-hd"><span class="m0-spin"></span><b>${waiting ? 'AI 增强排队中' : 'AI 增强进行中'}</b><span class="m0-ai-prog-live">${esc(label)}</span>${countTxt ? `<span class="m0-sp">${esc(countTxt)}</span>` : ''}</div>
      <div class="m0-ai-chain"><div class="m0-ai-chain-hd"><b>工作流</b><span>先本地基线 → AI 只做受控的第二意见 → 同一本地转换器 → 确定性门禁</span></div><div class="m0-ai-steps">${rows}</div></div>
      <div class="m0-ai-prog-ft">AI 候选必须通过审计、数字守恒、结构不退步才会被采用；不通过或超轮次会自动回退基线，不会把半成品当作结果。</div>
    </div>`;
  }
  if (st === 'queued') return '<div class="m0-shot-ph"><span class="m0-spin"></span><b>产物排队中</b><span>等待后端引擎处理；完成后这里会自动显示结果图。</span></div>';
  if (st === 'running') return '<div class="m0-shot-ph"><span class="m0-spin"></span><b>产物生成中</b><span>' + esc((a.stage ? a.stage + ' · ' : '') + (a.progress && a.progress.label ? a.progress.label : '完成前这里不会有截图。')) + '</span></div>';
  if (st === 'failed') return `<div class="m0-shot-ph err"><b>产物生成失败</b><span>${esc(errTextOf(a) || '后端没有给出失败原因。')}</span><button type="button" class="m0-btn sm pri" data-retry-art="${esc(a.id)}">重转一次</button></div>`;
  if (st === 'canceled') return '<div class="m0-shot-ph"><b>已取消</b><span>这个产物已被取消。如需重做，请新建任务重新生成。</span></div>';
  if (st === 'interrupted') return '<div class="m0-shot-ph err"><b>已中断</b><span>生成过程中断（可能是应用退出）。如需重做，请新建任务重新生成。</span></div>';
  return '<div class="m0-shot-ph"><b>产物不可用</b><span>状态：' + esc(st) + '</span></div>';
}

/* ---------------- 记忆 / 视图持久化 ---------------- */
function saveViews() { lsSet(LS_VIEWS, S.views); }
function saveZoom() { lsSet(LS_ZOOM, S.zoomByTask); }
function zoomNumOf(taskId) { const z = S.zoomByTask[taskId]; return (z === 'fit' || z == null || !Number.isFinite(Number(z))) ? 1 : clamp(Number(z), 0.3, 2); }
function writeMem(art, entry) {
  if (!art) return;
  const r = setArtifactMemory(S.memStore, art.id, { ...entry, taskId: art.taskId || (curTask() && curTask().id) }, { now: Date.now() });
  S.memStore = r.store; lsSet(VIEW_STORE_KEY, S.memStore);
  if (r.evicted && r.evicted.length) toast(`每个任务最多记住 ${MAX_ARTIFACTS_PER_TASK} 个产物的查看位置，已淘汰最早的 ${r.evicted.length} 个`, 3200);
}
function interact() { S.rst = markInteracted(S.rst); const t = curTask(); if (t) S.interactedTasks.add(t.id); }
function saveRoute() { lsSet(LS_ROUTE, { primary: S.router.state.primary, taskId: S.router.state.taskId || null, checkPanel: S.router.state.checkPanel || null }); }
function savePending(p) { S.pending = p; if (p) lsSet(LS_PENDING, p); else { try { localStorage.removeItem(LS_PENDING); } catch (e) {} } }
function clearPending() { S.pending = null; try { localStorage.removeItem(LS_PENDING); } catch (e) {} }

/** 离开任务前：把当前页/滚动写入记忆 */
function captureViewState() {
  const t = curTask(); if (!t) return;
  const v = S.views[t.id]; if (!v) return;
  const ver = curVersion(); if (ver) v.versionId = ver.id;
  const art = curArtifact();
  if (art) {
    const entry = S.slots.get(t.id);
    const top = entry && entry.loaded ? (entry.slot.scrollTop || 0) : null;
    const r = setArtifactMemory(S.memStore, art.id, { page: v.page || 1, ...(top != null ? { scrollTop: Math.round(top) } : {}), taskId: t.id }, { now: Date.now() });
    S.memStore = r.store; lsSet(VIEW_STORE_KEY, S.memStore);
  }
  saveViews();
}

/* ---------------- 壳 DOM ---------------- */
let stageEl = null;
function stage() {
  if (!stageEl) { stageEl = document.createElement('div'); stageEl.id = 'm0Stage'; if (!stageEl.parentNode) document.body.appendChild(stageEl); }
  return stageEl;
}
function buildFileDom() {
  const host = E('wsFile');
  host.innerHTML = `
  <div class="m0-page">
    <div class="m0-page-hd">
      <h1>HTML 转原型</h1>
    </div>
    <div class="m0-methods" id="m0Methods" role="tablist" aria-label="选择还原方式">
      <button type="button" class="m0-method on" data-method="local" role="tab" aria-selected="true">按页面还原</button>
      <button type="button" class="m0-method" data-method="snapshot" role="tab" aria-selected="false">按操作还原</button>
      <button type="button" class="m0-method" data-method="ai" role="tab" aria-selected="false">AI 增强</button>
      <button type="button" class="m0-mode-help" id="m0ModeHelpBtn" aria-haspopup="dialog" aria-expanded="false" aria-label="查看三种还原方式的区别">方式怎么选？</button>
    </div>
    <div class="m0-pickcard">
      <div class="m0-dz" id="m0Dz" tabindex="0" role="button" aria-label="拖入 HTML 文件、文件夹或点击选择文件">
        <span class="m0-dz-icon" aria-hidden="true"><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 8h18"/><path d="M12 15.5V11m0 0l-2.2 2.2M12 11l2.2 2.2"/></svg></span>
        <b class="m0-dz-t1">把网页或文件夹拖进来</b>
        <span class="m0-dz-btn">选择文件…</span>
        <small>.html / .htm 文件，单个文件不超过 8 MB</small>
        <input type="file" id="m0FileIn" accept=".html,.htm,text/html" hidden>
      </div>
      <div id="m0FolderRow">
        <button type="button" class="m0-btn sm ghost" id="m0FolderBtn">选择文件夹…</button>
        <span class="m0-folder-hint">最多 500 个文件 · 单个 ≤ 8 MB · 共 ≤ 40 MB · 最多 12 层目录</span>
        <input type="file" id="m0FolderIn" webkitdirectory directory multiple hidden>
      </div>
    </div>
    <div id="m0FileChip" class="m0-filechip" hidden></div>
    <div id="m0FolderEntry" hidden></div>
    <div class="m0-actionbar">
      <div id="m0Opts" class="m0-opts"></div>
      <div class="m0-goRow" id="m0GoRow">
        <button type="button" class="m0-btn pri" id="m0Go">开始转换</button>
        <button type="button" class="m0-btn ghost" id="m0GoCancel" hidden>取消</button>
        <span class="m0-goHint" id="m0GoHint"></span>
      </div>
    </div>
    <div id="m0Run" class="m0-run" hidden aria-live="polite"></div>
    <div id="m0SceneWrap" class="m0-scene" hidden>
      <div class="m0-sec-t"><span>按操作还原</span><span class="m0-sp"></span><button type="button" class="m0-btn sm ghost" id="m0SceneHide">收起</button></div>
      <div id="m0SceneSlot"></div>
    </div>
    <div class="m0-help-mask" id="m0ModeHelpMask" hidden>
      <div class="m0-help-card" role="dialog" aria-modal="true" aria-labelledby="m0ModeHelpTitle">
        <button type="button" class="m0-help-x" id="m0ModeHelpX" aria-label="关闭">✕</button>
        <h3 id="m0ModeHelpTitle">三种还原方式怎么选？</h3>
        <div class="m0-help-sec"><b>按页面还原</b><p>整张网页按页面还原成可编辑的 Axure 页；页签、菜单、导航切换出的画面各自成页，长页自动拆页。适合整页和页面级切换都要保留的网页。</p></div>
        <div class="m0-help-sec"><b>按操作还原</b><p>自动扫描点按后出现的弹窗、展开收起、筛选等画面并按类别整理，由你挑要保留的画面。可选多页跳转、平铺一页，或两者都生成。</p></div>
        <div class="m0-help-sec"><b>AI 增强</b><p>先在本机生成基线，再由 AI 对适合的页面做受控改写；候选须通过审计且比基线更好才采用，否则自动回退基线。需要先在「设置 → 模型」配置模型；动态交互复杂的页面保留基线。</p></div>
        <p class="m0-help-foot">三种方式都在本机处理，网页不会上传；只有 AI 增强会把页面内容发给已配置的模型。</p>
      </div>
    </div>
  </div>`;
  bindFileDom();
}
function buildAiDom() {
  const host = E('wsAi');
  host.innerHTML = `<div class="m0-ai-host">
    <div class="m0-page-hd"><h1>AI 生成原型</h1><p>说清要什么页面，AI 先起草网页，再转成可编辑的 Axure 原型。</p></div>
    <div id="m0AiRun" class="m0-run" hidden aria-live="polite"></div>
    <div id="m0AiHost"></div>
    <div class="m0-note">使用「设置」里配置的模型；密钥只保存在本机，不会上传。</div>
  </div>`;
}
function buildCheckDom() {
  const host = E('wsCheck');
  host.innerHTML = `<div class="m0-check-top">
      <div class="m0-page-hd"><h1>设计检查</h1><p>检查原型的还原度与可改性问题，或从规范文档提炼可复用规范。</p></div>
      <div class="m0-check-bar">
        <div class="m0-seg2" id="m0CheckSeg" role="tablist" aria-label="设计检查">
          <button type="button" data-panel="checkup" role="tab" class="on" aria-selected="true">原型体检</button>
          <button type="button" data-panel="spec" role="tab" aria-selected="false">提炼设计规范</button>
        </div>
      </div>
    </div>
    <div id="m0CheckSlot" class="m0-check-slot"></div>`;
  E('m0CheckSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-panel]'); if (b) switchCheckPanel(b.dataset.panel); });
}
function buildResultDom() {
  const host = E('wsResult');
  host.innerHTML = `<div id="m0Res" class="m0-res" data-view="cmp">
    <div class="m0-res-head">
      <div class="m0-res-title"><h1 id="m0ResName" data-no-i18n>—</h1><span class="m0-badge brand" id="m0ResKind">HTML 转原型</span><span class="m0-badge warn" id="m0ResLegacy" hidden>旧版任务 · 只读兼容</span><span class="m0-badge" id="m0ResVer" hidden></span></div>
      <div class="m0-vt" id="m0Vt" role="tablist" aria-label="结果视图">
        <button type="button" data-v="cmp" role="tab" class="on" aria-selected="true">对照</button>
        <button type="button" data-v="web" role="tab" aria-selected="false">网页</button>
        <button type="button" data-v="shot" role="tab" aria-selected="false">结果图</button>
      </div>
      <div class="m0-res-head-r"><button type="button" id="m0SceneEdit" class="m0-btn sm ghost" hidden title="回到选择界面，重新勾选要保留的画面">重选画面</button><button type="button" id="m0AB" class="m0-btn sm ghost" hidden></button><button type="button" id="m0SwapAB" class="m0-btn sm ghost" hidden>⇄ 交换</button><button type="button" id="m0FullBtn" class="m0-btn sm ghost" title="全屏查看对照 / 网页（Esc 退出）">⛶ 全屏</button></div>
    </div>
    <div class="m0-artbar" id="m0ArtBar" role="tablist" aria-label="产物切换"></div>
    <div class="m0-banner" id="m0Banner" role="status" aria-live="polite" hidden></div>
    <div class="m0-stagewrap">
      <div class="m0-pane m0-pane-src" id="m0PaneSrc">
        <div class="m0-pane-hd">
          <span class="m0-dot" aria-hidden="true"></span><b>原网页</b><code id="m0SrcName"></code>
          <span class="m0-sp"></span>
          <div class="m0-zoom" role="group" aria-label="网页缩放">
            <button type="button" id="m0ZoomOut" title="缩小网页" aria-label="缩小网页">−</button>
            <button type="button" id="m0ZoomVal" title="恢复适应面板宽度">100%</button>
            <button type="button" id="m0ZoomIn" title="放大网页" aria-label="放大网页">+</button>
          </div>
          <button type="button" class="m0-reset-btn" id="m0ResetBtn1" title="把原网页重置到初始页面">↺ 重置</button>
        </div>
        <div class="m0-slotph" id="m0SlotPh"><div class="m0-ph-msg" id="m0PhMsg"></div></div>
      </div>
      <div class="m0-pane m0-pane-right" id="m0PaneRight">
        <div class="m0-rhd" id="m0RhdSingle">
          <span class="m0-dot b" aria-hidden="true"></span><b id="m0RhdTitle">Axure 原型</b><span class="nm" id="m0RhdName"></span><span class="m0-sp"></span><div class="m0-zoom m0-rzoom" role="group" aria-label="结果图缩放"><button type="button" id="m0RZoomOut" title="缩小结果图" aria-label="缩小结果图">−</button><button type="button" id="m0RZoomVal" title="恢复适应面板宽度">100%</button><button type="button" id="m0RZoomIn" title="放大结果图" aria-label="放大结果图">+</button></div><span class="m0-axsw" id="m0AxSw" role="group" aria-label="切换 Axure 版本重新生成" hidden></span><span class="m0-rhd-hint" id="m0RhdHint"></span>
        </div>
        <details class="m0-warnbox" id="m0WarnBox" hidden><summary id="m0WarnSum"></summary><ul class="m0-warnlist" id="m0WarnList"></ul></details>
        <div class="m0-pagebar" id="m0PageBar"></div>
        <div class="m0-single" id="m0Single"><div class="m0-shot" id="m0ShotSingle"></div></div>
        <div class="m0-ab" id="m0Ab" hidden>
          <div class="m0-ab-col"><div class="m0-rhd"><span class="m0-abtag a">A</span><b id="m0HdA"></b><span class="m0-sp"></span><span class="m0-rhd-hint" id="m0HdAHint"></span></div><div class="m0-shot" id="m0ShotA"></div></div>
          <div class="m0-ab-col"><div class="m0-rhd"><span class="m0-abtag b">B</span><b id="m0HdB"></b><span class="m0-sp"></span><span class="m0-rhd-hint" id="m0HdBHint"></span></div><div class="m0-shot" id="m0ShotB"></div></div>
        </div>
        <div class="m0-sc-op" id="m0SceneOp" hidden></div>
      </div>
    </div>
    <div class="m0-actions" id="m0Actions">
      <button type="button" class="m0-btn pri" id="m0OpenAxure">用 Axure 打开</button>
      <button type="button" class="m0-btn" id="m0Reveal">在文件夹中显示</button>
      <button type="button" class="m0-btn" id="m0OpenBrowser">在浏览器打开原网页</button>
      <span class="m0-sp"></span>
      <button type="button" class="m0-btn" id="m0HomeBtn" title="让右侧 Axure 原型回到第 1 页（不动左侧网页）">⌂ 回到首页</button>
      <span class="m0-rst-hint" id="m0RstHint"></span>
    </div>
    <div class="m0-enh" id="m0Enh" hidden></div>
    <div class="m0-fs-reset"><button type="button" class="m0-reset-btn" id="m0ResetBtn2" title="把原网页重置到初始页面">↺ 重置</button></div>
    <div class="m0-reset-pop" id="m0ResetPop" hidden role="alertdialog" aria-live="assertive"></div>
  </div>`;
  bindResultDom();
}

/* ---------------- 任务列表 ---------------- */
function renderTaskFilters() {
  const f = E('taskFilters'); if (!f) return;
  const act = document.activeElement;
  const keepF = (act && act.closest && act.closest('#taskFilters')) ? (act.dataset.f || '') : '';
  const items = [['all', '全部'], ['web', '网页转原型'], ['ai', 'AI 生成'], ['check', '设计检查']];
  f.innerHTML = items.map(([v, l]) => `<button type="button" data-f="${v}" class="${S.filter === v ? 'on' : ''}" aria-pressed="${S.filter === v}">${l}</button>`).join('');
  if (keepF) { const b = f.querySelector('button[data-f="' + keepF + '"]'); if (b) { try { b.focus({ preventScroll: true }); } catch (e) {} } }
}
function renderTaskList() {
  const list = E('taskList'); if (!list) return;
  // 记住重绘前的焦点（任务行 / 删除按钮）：轮询刷新后要把焦点还给同一处
  const _act = document.activeElement;
  const _ft = (_act && _act.closest && _act.closest('#taskList .m0-task')) ? _act.closest('#taskList .m0-task') : null;
  const _fid = _ft ? (_ft.dataset.id || '') : '';
  const _fdel = !!(_act && _act.classList && _act.classList.contains('m0-del'));
  renderTaskFilters();
  const cntEl = E('taskCnt'); if (cntEl) cntEl.textContent = String(S.tasks.length);
  if (!S.tasksLoaded) { list.innerHTML = '<div class="m0-empty">正在加载任务…</div>'; return; }
  const q = (S.q || '').trim().toLowerCase();
  let items = S.tasks.slice();
  if (S.filter !== 'all') items = items.filter((t) => primaryOfTask(t) === S.filter);
  if (q) items = items.filter((t) => ((t.name || '') + ' ' + (t.kind || '') + ' ' + ((t.legacy && t.legacy.originalKind) || '')).toLowerCase().includes(q));
  items.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  const curId = S.router.state.taskId;
  if (!items.length) {
    list.innerHTML = `<div class="m0-empty">${S.tasksError ? '任务列表加载失败：' + esc(S.tasksError) : (S.tasks.length ? '没有匹配的任务' : '还没有任务：从右侧新建一个吧')}</div>`;
    return;
  }
  const rowHtml = (t) => {
    const on = t.id === curId; const ic = kindIcon(t);
    return `<div class="m0-task${on ? ' on' : ''}" role="button" tabindex="0" data-id="${esc(t.id)}">
      <span class="ic" aria-hidden="true">${ic}</span>
      <span class="tt"><span class="nm" data-no-i18n title="${esc(t.name || '')}">${esc(t.name || '未命名任务')}</span>
        <span class="sub"><span class="m0-badge k-${esc(primaryOfTask(t))}">${esc(kindLabel(primaryOfTask(t)))}</span>${t.legacy ? '<span class="m0-tag-legacy">旧版</span>' : ''}<i class="${esc(t.status || '')}"></i>${taskSubPartsHtml(t)}</span></span>
      <button type="button" class="m0-del" data-del="${esc(t.id)}" title="删除任务" aria-label="删除任务">✕</button>
    </div>`;
  };

  // 窗口化渲染：只渲染可见区 + 上下缓冲，任务再多也不卡；每行统一 56px + 2px 间距 = 58px 步长
  const ROW_H = 58, OVER = 6;
  const total = items.length;
  const st0 = list.scrollTop || 0;
  const vh = list.clientHeight || 600;
  const start = Math.max(0, Math.floor(st0 / ROW_H) - OVER);
  const end = Math.min(total, Math.ceil((st0 + vh) / ROW_H) + OVER);
  const slice = items.slice(start, end);
  list.innerHTML = `<div class="m0-vpad" style="height:${start * ROW_H}px"></div>` + slice.map(rowHtml).join('') + `<div class="m0-vpad" style="height:${(total - end) * ROW_H}px"></div>`;
  try { list.scrollTop = st0; } catch (e) {}
  if (_fid) {
    const row = Array.from(list.querySelectorAll('.m0-task')).find((r) => r.dataset.id === _fid);
    if (row) { try { if (_fdel) { const d = row.querySelector('.m0-del'); (d || row).focus({ preventScroll: true }); } else row.focus({ preventScroll: true }); } catch (e) {} }
  }
}
async function refreshTasks() {
  try {
    const r = await api('/api/tasks');
    S.tasks = (Array.isArray(r && r.tasks) ? r.tasks : []).filter((t) => !(t.legacy && t.legacy.source === 'scene'));
    S.tasksError = null;
  } catch (e) { S.tasksError = friendly(e); }
  S.tasksLoaded = true;
  renderTaskList();
}
async function deleteTask(id) {
  const t = S.tasks.find((x) => x.id === id);
  const isLegacy = !!(t && t.legacy && t.legacy.isLegacy);
  const ask = isLegacy
    ? L(`删除旧版任务「${(t && t.name) || id}」？\n只删除这条历史记录，磁盘上的原文件与产物不受影响。`, `Delete legacy task “${(t && t.name) || id}”?\nOnly this history record is removed; the original files and outputs on disk are unaffected.`)
    : L(`删除任务「${(t && t.name) || id}」？\n只删除任务记录与产物，本机原网页文件不受影响。`, `Delete task “${(t && t.name) || id}”?\nOnly the task record and outputs are removed; the local source webpage files are unaffected.`);
  if (!window.confirm(ask)) return;
  try {
    if (isLegacy) {
      // 旧版历史记录不走新任务库的 DELETE（会返回 E_LEGACY_READONLY），用旧版历史删除接口
      const legacyId = (t.legacy && (t.legacy.legacyId || t.legacy.id)) || id.replace(/^legacy-h-/, '');
      await api('/api/history/delete', { method: 'POST', body: { id: legacyId } });
    } else {
      await api('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
    }
    if (S.sceneOp && S.sceneOp.taskId === id) S.sceneOp = null;
    if (sceneHasSession(id)) { try { window.SceneUI.reset(); } catch (e) {} const sv = E('sceneView'); if (sv) sv.hidden = true; }
    toast('已删除任务');
    if (S.router.state.taskId === id) {
      captureViewState();
      const p = S.router.state.primary;
      S.router.setPrimary(p === 'check' ? 'web' : p);
      S.cur = null; stopPolling(); S.full = false;
      destroySlot(id);
      if (p === 'check') { S.router.state.checkPanel = 'checkup'; }
      renderChrome(); if (p === 'web') renderFilePage(); else if (p === 'ai') enterAiFresh(); else enterCheck(S.router.state.checkPanel || 'checkup');
    }
    await refreshTasks(); syncStage();
  } catch (e) { toast('删除失败：' + friendly(e), 3600); }
}
async function openTaskFromList(id) {
  const t = S.tasks.find((x) => x.id === id);
  const k = kindOfTask(t);
  if (k === 'checkup' || k === 'spec') return openCheckTask(t || { id, name: '', kind: k }, k);
  await openTask(id);
}
async function openCheckTask(t, kind) {
  if (document.body.classList.contains('set-open')) return; // 设置页独立：不接受主界面的程序化导航

  if (S.running) { toast('转换还在进行中：完成或取消后再打开别的任务'); return; }
  captureViewState();
  S.cur = null; S.curError = null; stopPolling(); S.full = false; document.body.classList.remove('m0-full');
  hideResetPop(); closeEnhPanel(); S.enhNote = null; S.bannerNote = null;
  S.router.openTask(t.id, kind);
  renderChrome(); renderTaskList();
  const ok = (window.CheckupUI && typeof window.CheckupUI.enter === 'function') ? window.CheckupUI.enter(kind) : false;
  renderCheckBar();
  if (!ok) { toast('检查组件还没准备好（可能正在运行），请稍后再试', 3200); return; }
  try { if (window.CheckupUI.openItem) await window.CheckupUI.openItem(t.id, kind); } catch (e) { toast('打开检查记录失败：' + friendly(e), 3600); }
  syncStage();
}

/* ---------------- 壳渲染 ---------------- */
function renderChrome() {
  const r = S.router.state; const p = r.primary; const tid = r.taskId;
  $$('#m0Nav button').forEach((b) => { const on = b.dataset.primary === p; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
  const showWeb = p === 'web' && !tid; const showAi = p === 'ai' && !tid; const showCheck = p === 'check'; const showRes = !!tid && p !== 'check';
  E('wsFile').hidden = !showWeb; E('wsAi').hidden = !showAi; E('wsCheck').hidden = !showCheck; E('wsResult').hidden = !showRes;
  document.body.classList.toggle('m0-task', !!tid);
  saveRoute();
}
function openPrimary(p) {
  if (document.body.classList.contains('set-open')) return; // 设置页独立：不接受主界面的程序化导航

  if (!PRIMARY_IDS.includes(p)) return;
  if (S.running && p !== 'web') { toast('转换还在进行中：完成或取消后再切到别的入口', 3000); return; }
  if (window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy()) { toast('正在读取或生成多页原型：完成后再切换入口', 3000); return; }
  const _sceneOn = !!(S.sceneOp && S.sceneOp.on);
  if (p !== 'web') {
    // 离开「HTML 转原型」去别的入口：保留按操作还原的会话与已勾选画面，回来时原样恢复
    if (_sceneOn) S.sceneKeep = Object.assign({}, S.sceneOp);
    S.sceneOp = null;
    if (!S.sceneKeep) { try { if (window.SceneUI && window.SceneUI.leave) window.SceneUI.leave(); } catch (e) {} }
  } else if (S.sceneKeep && S.sceneKeep.on) {
    S.sceneOp = S.sceneKeep; S.sceneKeep = null;
  } else {
    S.sceneOp = null;
    try { if (window.SceneUI && window.SceneUI.leave) window.SceneUI.leave(); } catch (e) {}
  }
  const sw0 = E('m0SceneWrap'); if (sw0) sw0.hidden = true;
  captureViewState();
  S.router.setPrimary(p);
  if (p === 'check' && !CHECK_PANELS.includes(S.router.state.checkPanel)) S.router.state.checkPanel = 'checkup';
  S.full = false; document.body.classList.remove('m0-full');
  hideResetPop(); closeResetPop(false); closeEnhPanel(); S.enhNote = null; S.bannerNote = null;
  if (p !== 'check') {
    try { if (window.CheckupUI && window.CheckupUI.leave) { S.leaveCheck = true; window.CheckupUI.leave(); S.leaveCheck = false; } } catch (e) { S.leaveCheck = false; }
  }
  if (S.cur && S.cur.task && S.cur.task.id !== S.router.state.taskId) { S.cur = null; S.curSig = ''; }
  if (p !== 'web' && p !== 'ai') { S.cur = null; S.curSig = ''; }
  S.curError = null; stopPolling();
  if (p === 'web') S.lastRun = null;
  renderChrome();
  if (p === 'web' && S.sceneOp && S.sceneOp.on) {
    // 回到网页入口且之前停在按操作还原选择页：重新打开该任务，场景会话未重置 → 已选画面还在
    renderTaskList(); syncStage();
    openTask(S.sceneOp.taskId, { fromScene: true });
    return;
  }
  if (p === 'web') renderFilePage();
  else if (p === 'ai') enterAiFresh();
  else enterCheck(S.router.state.checkPanel || 'checkup');
  renderTaskList(); syncStage();
}
function openNewTask() {
  if (document.body.classList.contains('set-open')) return; // 设置页独立：不接受主界面的程序化导航

  if (S.running) { toast('还有转换在进行中：完成或取消后再新建', 3000); return; }
  const sceneBusy = !!(window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy());
  if (sceneBusy) { toast('正在读取或生成多页原型，完成后再新建任务', 3000); return; }
  clearNewTaskDraft();
  const p = S.router.state.primary;
  openPrimary(p === 'check' ? 'check' : p);
}
function clearNewTaskDraft() {
  S.file = null; S.lastRun = null; S.bannerNote = null; S.enhNote = null; S.pending = null;
  S.sceneOp = null;
  S.sceneKeep = null;
  try { localStorage.removeItem(LS_PENDING); } catch (e) {}
  const fi = E('m0FileIn'); if (fi) fi.value = '';
  const fdi = E('m0FolderIn'); if (fdi) fdi.value = '';
  const fc = E('m0FileChip'); if (fc) { fc.hidden = true; fc.innerHTML = ''; }
  const rp = E('m0Run'); if (rp) { rp.hidden = true; rp.innerHTML = ''; }
  const sw = E('m0SceneWrap'); if (sw) sw.hidden = true;
  const sv = E('sceneView'); if (sv) sv.hidden = true;
  const op = E('m0SceneOp'); if (op) op.hidden = true;
  try { if (window.SceneUI && window.SceneUI.reset) window.SceneUI.reset(); } catch (e) {}
}
function ourWorkspace(kind) {
  if (S.leaveCheck) return;
  if (kind === 'ai' || kind === 'aiassist') { openPrimary('ai'); return; }
  if (kind === 'checkup' || kind === 'spec') { S.router.state.checkPanel = kind; openPrimary('check'); return; }
  if (kind === 'scene') {
    openPrimary('web');
    setTimeout(() => { if (S.file && S.file.file) startScene(S.file.file); }, 40);
    return;
  }
  if (kind === 'file') { if (S.router.state.primary === 'web' && !S.router.state.taskId) return; openPrimary('web'); }
}

/* ---------------- 设计检查 ---------------- */
function renderCheckBar() {
  const mode = (window.CheckupUI && window.CheckupUI.getMode && window.CheckupUI.getMode()) || S.router.state.checkPanel || 'checkup';
  const inDetail = !!S.router.state.taskId;
  $$('#m0CheckSeg button').forEach((b) => {
    const on = !inDetail && b.dataset.panel === mode; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}
function enterCheck(panel) {
  panel = CHECK_PANELS.includes(panel) ? panel : 'checkup';
  const ok = (window.CheckupUI && typeof window.CheckupUI.enter === 'function') ? window.CheckupUI.enter(panel) : false;
  if (!ok) {
    const slot = E('m0CheckSlot');
    if (slot) slot.innerHTML = '<div class="m0-err"><b>设计检查组件没能打开</b><span>' + (window.CheckupUI ? '它可能正在运行；请稍后再试。' : '检查组件（checkup.js）没有加载成功，请刷新页面重试。') + '</span></div>';
  }
  renderCheckBar();
}
function switchCheckPanel(panel) {
  if (!CHECK_PANELS.includes(panel)) return;
  if (S.router.state.taskId) { /* 从检查任务详情切回列表 */ }
  const ok = (window.CheckupUI && typeof window.CheckupUI.enter === 'function') ? window.CheckupUI.enter(panel) : false;
  if (!ok) { toast('检查还在进行中，完成或取消后才能切换', 3000); renderCheckBar(); return; }
  S.router.openCheck(panel);
  renderChrome(); renderCheckBar(); renderTaskList();
}

/* ---------------- HTML 转原型 ---------------- */
function taskNameOf(fileName) { return String(fileName || '未命名页面').replace(/\.html?$/i, '') || '未命名页面'; }
function bindFileDom() {
  const methods = E('m0Methods');
  methods.addEventListener('click', (e) => { const c = e.target.closest('.m0-method'); if (c) setMethod(c.dataset.method); });
  let lastHelpFocus = null;
  const openHelp = (on) => {
    const m = E('m0ModeHelpMask'); if (!m) return;
    if (on) lastHelpFocus = document.activeElement;
    m.hidden = !on;
    const b = E('m0ModeHelpBtn'); if (b) b.setAttribute('aria-expanded', on ? 'true' : 'false');
    if (on) { const x = E('m0ModeHelpX'); if (x && x.focus) x.focus(); }
    else {
      try {
        if (lastHelpFocus && lastHelpFocus.focus && document.contains(lastHelpFocus)) lastHelpFocus.focus();
        else if (b && b.focus) b.focus();
      } catch (e) {}
    }
  };
  E('m0ModeHelpBtn').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openHelp(E('m0ModeHelpMask').hidden); });
  E('m0ModeHelpMask').addEventListener('click', (e) => { if (e.target === E('m0ModeHelpMask')) openHelp(false); });
  E('m0ModeHelpX').addEventListener('click', () => openHelp(false));
  document.addEventListener('keydown', (e) => {
    const m = E('m0ModeHelpMask'); if (!m || m.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); openHelp(false); return; }
    if (e.key === 'Tab') {
      // 帮助层是模态弹层：Tab 只在弹层内循环，不把焦点带到背后的页面
      const card = m.querySelector('.m0-help-card'); if (!card) return;
      const fs = [...card.querySelectorAll('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement);
      if (!fs.length) return;
      const first = fs[0], last = fs[fs.length - 1];
      if (!card.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  const dz = E('m0Dz');
  dz.addEventListener('click', () => pickHtmlFile());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickHtmlFile(); } });
  // 取消文件夹选择不会触发 change：窗口重新获得焦点时把 m0 文件夹入口残留的标记清掉。
  // 原生壳已按 WKOpenPanelParameters.allowsDirectories 判面板类型，这里只是双保险；其它入口的 kind 不动。
  window.addEventListener('focus', () => { try { if (window.__pickKind === 'html-dir') window.__pickKind = ''; } catch (e) {} });
  E('m0FileIn').addEventListener('change', () => { const f = E('m0FileIn').files && E('m0FileIn').files[0]; E('m0FileIn').value = ''; if (f) pickFile(f); });
  const fb = E('m0FolderBtn'); if (fb) fb.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); pickFolder(); });
  const fin = E('m0FolderIn');
  if (fin) fin.addEventListener('change', () => {
    const list = Array.from(fin.files || []);
    fin.value = '';
    try { window.__pickKind = ''; } catch (e) {}
    onFolderInputFiles(list);
  });
  E('m0Go').addEventListener('click', onGoClick);
  E('m0GoCancel').addEventListener('click', cancelConvert);
  E('m0Opts').addEventListener('click', (e) => { const b = e.target.closest('[data-open-set]'); if (b) { e.preventDefault(); openSettings(b.dataset.openSet || 'model'); } });
  E('m0Opts').addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'm0Rp') { setRpVersion(t.value); }
    else if (t.id === 'm0Model') { S.opt.modelId = t.value || ''; S.router.saveDraft('web', { modelId: S.opt.modelId }); }
  });
  const sh = E('m0SceneHide');
  if (sh) sh.addEventListener('click', () => {
    if (window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy()) { toast('正在读取或生成多页原型，完成后再收起'); return; }
    try { if (window.SceneUI && window.SceneUI.leave) window.SceneUI.leave(); } catch (e) {}
    E('m0SceneWrap').hidden = true;
  });
}
function setRpVersion(v) {
  const n = Number(v) === 9 ? 9 : 11;
  if (S.opt.rpVersion === n) return;
  S.opt.rpVersion = n;
  S.router.saveDraft('web', { rpVersion: n });
  const sel = E('m0Rp'); if (sel) sel.value = String(n);
  try { if (window.SceneUI && window.SceneUI.syncRp) window.SceneUI.syncRp(); } catch (e) {}
}
function renderFilePage() {
  if (!E('m0Methods')) return;
  const w = E('m0SceneWrap'), sv = E('sceneView');
  const busy = !!(window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy());
  if (busy && w) w.hidden = false;
  if (S.opt.method === 'snapshot' && w && !w.hidden && sv) sv.hidden = false;
  renderMethods(); renderFileChip(); renderOpts(); renderGo(); renderRunPanel();
}
function renderMethods() {
  const wrap = E('m0Methods'); if (!wrap) return;
  const cur = S.opt.method === 'auto' ? 'local' : S.opt.method;
  $$('.m0-method', wrap).forEach((c) => { const on = c.dataset.method === cur; c.classList.toggle('on', on); c.setAttribute('aria-selected', on ? 'true' : 'false'); });
}
function setMethod(m, silent) {
  if (m === 'auto') m = 'local';
  if (!['local', 'snapshot', 'ai'].includes(m)) return;
  S.opt.method = m; S.opt.snapshot = (m === 'snapshot');
  S.router.saveDraft('web', { method: m, snapshot: S.opt.snapshot });
  const w = E('m0SceneWrap'), sv = E('sceneView');
  const busy = !!(window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy());
  if (m !== 'snapshot') {
    if (!busy) { try { if (window.SceneUI && window.SceneUI.leave) window.SceneUI.leave(); } catch (e) {} if (w) w.hidden = true; }
  } else if (w && !w.hidden && sv) { sv.hidden = false; }
  renderMethods(); renderOpts(); renderGo(); renderRunHint();
  if (m === 'ai') {
    refreshConfig().then(() => { if (S.opt.method === 'ai') { renderOpts(); renderGo(); } }).catch(() => {});
  }
}
function renderOpts() {
  const host = E('m0Opts'); if (!host) return;
  const rpSel = `<label class="m0-field" for="m0Rp"><span>Axure 版本</span><select id="m0Rp" class="m0-sel"><option value="11"${S.opt.rpVersion === 11 ? ' selected' : ''}>Axure 11（推荐）</option><option value="9"${S.opt.rpVersion === 9 ? ' selected' : ''}>Axure 9</option></select></label>`;
  let modelSel = '';
  if (S.opt.method === 'ai') {
    const ms = configuredModels();
    if (ms.length) {
      let mid = S.opt.modelId;
      if (!ms.some((m) => m.id === mid)) mid = ((ms.find((m) => m.id === getCfg().activeModelId) || ms[0]).id);
      S.opt.modelId = mid;
      modelSel = `<label class="m0-field" for="m0Model"><span>模型</span><select id="m0Model" class="m0-sel">${ms.map((m) => `<option value="${esc(m.id)}"${m.id === mid ? ' selected' : ''}>${esc(m.name || m.model || m.id)}</option>`).join('')}</select></label>`;
    } else {
      modelSel = `<label class="m0-field" for="m0Model"><span>模型</span><select id="m0Model" class="m0-sel" disabled><option value="">尚未配置模型</option></select></label><button type="button" class="m0-btn sm ghost" data-open-set="model">去设置配置</button>`;
    }
  }
  host.innerHTML = `<div class="m0-opts-row">${modelSel}${rpSel}</div>`;
}
function renderFileChip() {
  const c = E('m0FileChip'); if (!c) return;
  const fe = E('m0FolderEntry');
  if (!S.file) {
    c.hidden = true; c.innerHTML = '';
    if (fe) { fe.hidden = true; fe.style.display = ''; fe.innerHTML = ''; }
    return;
  }
  c.hidden = false;
  if (S.file.folder) {
    c.innerHTML = `<span aria-hidden="true">▤</span><span class="nm" title="${esc(S.file.name)}">${esc(S.file.name)}</span><span class="sz">${esc(L(S.file.fileCount + ' 个文件 · ' + fmtBytes(S.file.size), S.file.fileCount + (S.file.fileCount === 1 ? ' file' : ' files') + ' · ' + fmtBytes(S.file.size)))}</span><span class="m0-sp"></span><button type="button" class="x" id="m0FileX" title="移除文件夹" aria-label="移除文件夹">✕</button>`;
    E('m0FileX').onclick = () => { if (S.running) { toast('转换进行中，不能移除文件夹'); return; } S.file = null; renderFilePage(); };
    renderFolderEntry();
    return;
  }
  if (fe) { fe.hidden = true; fe.style.display = ''; fe.innerHTML = ''; }
  c.innerHTML = `<span aria-hidden="true">▤</span><span class="nm">${esc(S.file.name)}</span><span class="sz">${fmtBytes(S.file.size)}</span><span class="m0-sp"></span><button type="button" class="x" id="m0FileX" title="移除文件" aria-label="移除文件">✕</button>`;
  E('m0FileX').onclick = () => { if (S.running) { toast('转换进行中，不能移除文件'); return; } S.file = null; renderFilePage(); };
}
function renderFolderEntry() {
  const host = E('m0FolderEntry'); if (!host) return;
  if (!S.file || !S.file.folder || !Array.isArray(S.file.htmls) || S.file.htmls.length <= 1) {
    host.hidden = true; host.style.display = ''; host.innerHTML = ''; return;
  }
  host.hidden = false; host.style.display = 'flex';
  host.innerHTML = `<label for="m0EntrySel">入口页面</label><select id="m0EntrySel" class="m0-sel" aria-label="选择入口页面">${S.file.htmls.map((p) => `<option value="${esc(p)}"${p === S.file.entry ? ' selected' : ''}>${esc(p)}</option>`).join('')}</select><span class="m0-folder-hint">用来预览和转换的页面（其它页面和资源也会一并上传）</span>`;
  const sel = E('m0EntrySel');
  if (sel) sel.onchange = () => { if (S.file && S.file.folder) S.file.entry = sel.value; };
}
function renderGo() {
  const go = E('m0Go'); if (!go) return;
  const row = E('m0GoRow'); if (row) row.hidden = false;
  const m = S.opt.method; const running = !!S.running;
  const sceneBusy = !!(window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy());
  const snap = m === 'snapshot';
  const auto = m === 'auto';
  const isAi = m === 'ai';
  // 文件夹选好先让用户确认入口页，再点「开始…」（不显示成「重新…」）。
  const hasFile = !!S.file && !S.file.folder;
  let label = snap ? (hasFile ? '重新读取网页' : '开始按操作还原') : (isAi ? (hasFile ? '重新 AI 增强' : '开始 AI 增强') : (hasFile ? '重新按页面还原' : '开始按页面还原'));
  if (running) label = isAi ? 'AI 增强中…' : '还原中…';
  else if (snap && sceneBusy) label = '正在处理网页…';
  go.textContent = label;
  go.disabled = running || (snap && sceneBusy);
  const cancel = E('m0GoCancel'); if (cancel) cancel.hidden = !running;
  renderRunHint();
}
function renderRunHint() {
  const hint = E('m0GoHint'); if (!hint) return;
  const m = S.opt.method; let t = '';
  const sceneBusy = !!(window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy());
  if (S.running) t = S.running.method === 'ai' ? 'AI 增强中：先生成本地基线，再分析、改写、转换并校验；右侧工作区会同步显示进度。' : '正在还原页面，完成后会自动打开结果。';
  else if (m === 'snapshot' && sceneBusy) t = '正在读取网页，找出点页签、弹窗、展开等操作后的画面…';
  else if (S.file && S.file.folder) {
    const nm = S.file.name; const meta = L(`${S.file.fileCount} 个文件，${fmtBytes(S.file.size)}`, `${S.file.fileCount} ${S.file.fileCount === 1 ? 'file' : 'files'}, ${fmtBytes(S.file.size)}`);
    if (m === 'ai' && !configuredModels().length) t = L(`已选好文件夹「${nm}」，但还没有配置模型：先到「设置 → 模型」添加并启用一个模型，再开始 AI 增强。`, `Folder “${nm}” is selected, but no model is configured yet: add and enable one in “Settings → Model”, then start AI enhancement.`);
    else if (m === 'ai') t = L(`已选好文件夹「${nm}」（${meta}）：确认入口页后点「开始 AI 增强」，会先在本机生成基线。`, `Folder “${nm}” (${meta}) is selected: confirm the entry page and click “Start AI enhancement”; a local baseline is generated first.`);
    else if (m === 'snapshot') t = L(`已选好文件夹「${nm}」（${meta}）：确认入口页后点「开始按操作还原」，会先上传再扫描可保留的画面。`, `Folder “${nm}” (${meta}) is selected: confirm the entry page and click “Start Interaction restore”; it uploads first, then scans the views you can keep.`);
    else t = L(`已选好文件夹「${nm}」（${meta}）：确认入口页后点「开始按页面还原」。文件只上传到本机任务目录，不会改动原文件夹。`, `Folder “${nm}” (${meta}) is selected: confirm the entry page and click “Start Page restore”. Files are uploaded only to the local task folder; the original folder is not modified.`);
  }
  else if (m === 'ai' && !configuredModels().length) t = '还没有配置模型：先到「设置 → 模型」添加并启用一个模型，再选 HTML 文件开始 AI 增强。';
  else if (m === 'ai') t = S.file ? '右边显示 AI 增强进度与结果；可随时切换 Axure 版本重转。' : '';
  else if (!S.file) t = '';
  else if (m === 'snapshot') t = '在右侧勾选要保留的画面，再点「生成 Axure 原型」。';
  else if (m === 'auto') t = '';
  else t = '';
  hint.textContent = t;
}
function renderRunPanel() {
  const el = E('m0Run'); if (!el) return;
  const run = S.running || S.lastRun;
  if (!run) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  const step = (label, state) => `<span class="m0-step ${state}">${state === 'done' ? '✓' : state === 'on' ? '<span class="m0-spin sm"></span>' : '○'} ${esc(label)}</span>`;
  let h = '';
  if (run.error) {
    const isDir = !!(S.file && S.file.folder);
    h = `<div class="m0-err" style="padding:18px 10px"><b style="font-size:13.5px">转换没有完成</b><span style="max-width:560px">${esc(friendly(run.error))}</span><div class="m0-row"><button type="button" class="m0-btn sm pri" id="m0RunRetry">重试</button><button type="button" class="m0-btn sm ghost" id="m0RunPick">${isDir ? '换一个文件夹' : '换一个文件'}</button></div></div>`;
  } else if (run.phase === 'done') {
    h = `<div class="m0-note ok">✓ 转换完成，已生成 ${run.doneCount || 1} 个产物。</div>`;
  } else if (run.phase === 'uploading' && run.upload) {
    const u = run.upload;
    h = `<div class="m0-run-hd"><span class="m0-spin"></span><b>${esc(L('正在上传文件夹「' + (run.name || '') + '」', 'Uploading folder “' + (run.name || '') + '”'))}</b><span class="m0-run-t" id="m0RunClock">${u.done || 0} / ${u.total || 0}</span><span class="m0-sp"></span><button type="button" class="m0-btn sm ghost" id="m0RunCancel">取消等待</button></div>
      <div class="m0-bar ind"><i></i></div>
      <div class="m0-note">${esc(L((u.label || '正在准备上传…') + ' · 只上传到本机任务目录，不会改动原文件夹；可随时取消。', (T(u.label) || 'Preparing upload…') + ' · Uploads go only to the local task folder; the original folder is not modified; you can cancel at any time.'))}</div>`;
  } else {
    const arts = run.detail ? (run.detail.artifacts || []).filter((a) => !run.artifactIds || !run.artifactIds.length || run.artifactIds.includes(a.id)) : [];
    const a = arts[0]; const stg = a ? (a.status || '') : '';
    const wait = Math.round((Date.now() - run.t0) / 1000);
    h = `<div class="m0-run-hd"><span class="m0-spin"></span><b>${run.method === 'full' ? '正在生成完整交互版' : (run.method === 'ai' ? 'AI 增强中（基线 → 分析 → 改写 → 校验）' : (run.method === 'auto' ? '正在自动识别多页并还原' : '正在本机转换'))}</b><span class="m0-run-t" id="m0RunClock">已等待 ${wait} 秒</span><span class="m0-sp"></span><button type="button" class="m0-btn sm ghost" id="m0RunCancel">取消等待</button></div>
      <div class="m0-bar ind"><i></i></div>
      <div class="m0-steps">${step('提交网页', (run.phase === 'reading' || run.phase === 'encoding' || run.phase === 'submitting') ? 'on' : 'done')}${step(run.method === 'ai' ? 'AI 基线与改写' : '本机解析与转换', stg === 'done' ? 'done' : (run.phase === 'waiting' ? 'on' : ''))}${step('写出 Axure 文件', stg === 'done' ? 'done' : '')}</div>
      <div class="m0-note">${a ? `后端状态：${esc(artStatusText(a))}${run.queuedWait ? '（已等待 ' + run.queuedWait + ' 秒，执行器还没开始）' : ''}${a.stage ? '（' + esc(a.stage) + '）' : ''}` : (run.legacyStage ? '本机解析中：' + esc(run.legacyStage) : (run.method === 'full' ? '正在创建任务并等待执行器…' : '正在上传并解析网页…'))} · 完成后会自动打开结果工作区。</div>`;
  }
  el.innerHTML = h;
  const rb = E('m0RunRetry'); if (rb) rb.onclick = () => {
    const f = S.file; S.lastRun = null;
    if (f && f.folder && run.method === 'snapshot') { startFolderScene(f); return; }
    if (f) startConvert(run.method);
    else { renderRunPanel(); pickHtmlFile(); }
  };
  const pb = E('m0RunPick'); if (pb) pb.onclick = () => { if (S.file && S.file.folder) pickFolder(); else pickHtmlFile(); };
  const cb = E('m0RunCancel'); if (cb) cb.onclick = cancelConvert;
}
function canDropHere() { return S.router.state.primary === 'web' && !S.router.state.taskId; }
function bindDrop() {
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e) || !canDropHere()) return; depth++; const dz = E('m0Dz'); if (dz) dz.classList.add('over'); });
  window.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; if (canDropHere()) e.preventDefault(); });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) { const dz = E('m0Dz'); if (dz) dz.classList.remove('over'); } });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return; depth = 0; const dz = E('m0Dz'); if (dz) dz.classList.remove('over');
    if (!canDropHere()) return; e.preventDefault();
    // 文件夹拖入：必须在 drop 事件里同步拿 webkitGetAsEntry()，之后再异步递归读取条目。
    let entries = [];
    try {
      const items = e.dataTransfer && e.dataTransfer.items ? Array.from(e.dataTransfer.items) : [];
      for (const it of items) {
        if (!it || it.kind !== 'file') continue;
        const en = typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null;
        if (en) entries.push(en);
      }
    } catch (err) { entries = []; }
    if (entries.some((en) => en && en.isDirectory)) {
      toast('正在读取文件夹…', 2200);
      entriesFromDropped(entries).then((r) => {
        if (!r.entries.length) { toast('文件夹是空的或没有可读取的文件', 3200); return; }
        acceptFolder(r.entries, r.folderName, { hidden: r.preHidden || 0 });
      }).catch((err) => { toast(L('读取文件夹失败：' + friendly(err), 'Failed to read the folder: ' + friendly(err)), 4200); });
      return;
    }
    const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) pickFile(f);
  });
}
/* ---------------- 文件夹整包上传：收集 / 校验 / 选择入口 ---------------- */
function onFolderInputFiles(list) {
  const arr = Array.from(list || []);
  if (!arr.length) return; // 用户取消
  const entries = [];
  let folderName = '';
  for (const f of arr) {
    const relRaw = String((f && f.webkitRelativePath) || (f && f.name) || '').replace(/\\/g, '/');
    const segs = relRaw.split('/').filter(Boolean);
    if (segs.length >= 2) {
      if (!folderName) folderName = segs[0];
      entries.push({ path: segs.slice(1).join('/'), file: f });
    } else if (segs.length === 1) {
      entries.push({ path: segs[0], file: f });
    }
  }
  if (!entries.length) { toast('这个文件夹是空的（没有可读取的文件）', 3200); return; }
  acceptFolder(entries, folderName || L('文件夹', 'Folder'));
}
function readDirChildren(dirEntry) {
  return new Promise((resolve, reject) => {
    let reader;
    try { reader = dirEntry.createReader(); } catch (e) { reject(e); return; }
    const all = [];
    const next = () => {
      try {
        reader.readEntries((batch) => {
          if (!batch || !batch.length) { resolve(all); return; }
          for (const b of batch) all.push(b);
          next();
        }, (err) => reject(err || new Error('读取目录失败')));
      } catch (e) { reject(e); }
    };
    next();
  });
}
async function walkDropEntry(entry, rel, out) {
  if (!entry) return;
  const name = String(entry.name || '');
  if (!name) return;
  if (name.startsWith('.') || FOLDER_SKIP_NAMES.has(name.toLowerCase())) { out.hidden = (out.hidden || 0) + 1; return; }
  if (entry.isDirectory) {
    const children = await readDirChildren(entry);
    for (const ch of children) await walkDropEntry(ch, rel ? rel + '/' + ch.name : ch.name, out);
    return;
  }
  if (entry.isFile) {
    try {
      const file = await new Promise((resolve, reject) => entry.file((f) => resolve(f), (e) => reject(e || new Error('读取文件失败'))));
      out.push({ path: rel || name, file });
    } catch (e) { out.errors = (out.errors || 0) + 1; }
  }
}
async function entriesFromDropped(topEntries) {
  const tops = (topEntries || []).filter(Boolean);
  const out = [];
  const dirs = tops.filter((e) => e.isDirectory);
  const onlyOneDir = dirs.length === 1 && tops.length === 1;
  if (onlyOneDir) {
    // 拖入一个文件夹 = 以它为根（与「选择文件夹」一致）；多顶层项则各自保留名字作为子目录。
    const children = await readDirChildren(tops[0]);
    for (const ch of children) await walkDropEntry(ch, ch.name, out);
    return { entries: out, folderName: tops[0].name || L('文件夹', 'Folder'), preHidden: out.hidden || 0 };
  }
  for (const en of tops) await walkDropEntry(en, en.name, out);
  return { entries: out, folderName: (dirs.length === 1 && dirs[0].name) || L('拖入的文件夹', 'Dropped folder'), preHidden: out.hidden || 0 };
}
/**
 * 选好文件夹：本地先按与后端一致的口径校验（隐藏/不支持/空/过深 → 跳过并提示；重名/超限/无 HTML → 明确报错）。
 * 目录不自动开始：先让用户确认入口页（多个 HTML 时给下拉），再点「开始…」；真正上传发生在开始转换时。
 */
function acceptFolder(entries, folderName, preSkip) {
  if (S.running) { toast('当前转换还没结束，完成后再换文件夹'); return; }
  const list = Array.from(entries || []).filter((x) => x && x.file);
  if (!list.length) { toast('这个文件夹是空的（没有可读取的文件）', 3200); return; }
  const accepted = [];
  const skipped = {};
  if (preSkip && preSkip.hidden) skipped.hidden = (skipped.hidden || 0) + preSkip.hidden;
  const seen = new Set();
  let total = 0;
  const skip = (reason) => { skipped[reason] = (skipped[reason] || 0) + 1; };
  for (const it of list) {
    const path = normFolderRel(String(it.path || ''));
    if (!path) { skip('badPath'); continue; }
    if (isFolderHiddenPath(path)) { skip('hidden'); continue; }
    if (path.split('/').length > FOLDER_LIMITS.maxDepth) { skip('tooDeep'); continue; }
    if (!FOLDER_ALLOWED_EXTS.has(folderExtOf(path))) { skip('unsupported'); continue; }
    const size = Number(it.file.size) || 0;
    if (size === 0) { skip('empty'); continue; }
    const key = path.toLowerCase();
    if (seen.has(key)) { toast(L('文件夹里有重名文件（不区分大小写）：' + path + '，请整理后重选', 'Duplicate file names in the folder (case-insensitive): ' + path + '. Clean it up and choose again.'), 4200); return; }
    seen.add(key);
    if (size > FOLDER_LIMITS.maxFileBytes) { toast(L('单个文件超过 8 MB 上限：' + path + '，请把它移出文件夹后重选', 'A file exceeds the 8 MB limit: ' + path + '. Move it out of the folder and choose again.'), 4200); return; }
    total += size;
    if (total > FOLDER_LIMITS.maxTotalBytes) { toast('文件夹总大小超过 40 MB 上限，请移除大文件后重选', 4200); return; }
    if (accepted.length >= FOLDER_LIMITS.maxFiles) { toast('文件夹文件数超过 500 个上限，请移除无关文件后重选', 4200); return; }
    accepted.push({ path, size, file: it.file });
  }
  const htmls = sortFolderHtmlPaths(accepted.filter((x) => isFolderHtmlPath(x.path)).map((x) => x.path));
  if (!htmls.length) {
    if (skipped.tooDeep) toast('网页文件超过了 12 层目录上限，请把入口页面移到较浅的目录后再试', 4200);
    else toast('这个文件夹里没有找到 .html / .htm 网页文件，请选择包含网页文件的文件夹', 3800);
    return;
  }
  const entry = pickFolderEntry(htmls);
  if (!entry) { toast('这个文件夹里没有可用的入口页面', 3600); return; }
  S.file = {
    folder: true, name: String(folderName || '文件夹').slice(0, 120), size: total,
    fileCount: accepted.length, files: accepted, htmls, entry, cid: newId('m0c'),
  };
  S.lastRun = null;
  renderFilePage();
  const sk = folderSkipText(skipped);
  if (sk) toast(L('已选好文件夹：已跳过 ' + sk + '（不会上传）', 'Folder selected; skipped ' + sk + ' (not uploaded)'), 4200);
}

function pickFile(file) {
  if (S.running) { toast('当前转换还没结束，完成后再换文件'); return; }
  const name = file.name || 'page.html';
  if (!/\.html?$/i.test(name) && file.type !== 'text/html') { toast('只支持 .html / .htm 文件', 3000); return; }
  if (file.size > MAX_HTML_BYTES) { toast('文件超过 8 MB 上限，请换一个不超过 8 MB 的 HTML 文件', 3600); return; }
  if (file.size === 0) { toast('这个文件是空的', 3000); return; }
  if (S.opt.method === 'ai' && !configuredModels().length) { toast('还没有配置模型：请先在「设置 → 模型」添加并启用一个模型', 3600); openSettings('model'); return; }
  S.file = { file, name, size: file.size, cid: newId('m0c') };
  S.lastRun = null;
  renderFilePage();
  if (S.opt.method === 'snapshot') startScene(file);
  else if (S.opt.method === 'ai') startConvert('ai');
  else startConvert('local');
}
function onGoClick() {
  if (S.running) { toast('还有转换在进行中，稍候'); return; }
  if (S.opt.method === 'ai' && !configuredModels().length) { toast('还没有配置模型：请先在「设置 → 模型」添加并启用一个模型', 3600); openSettings('model'); return; }
  if (!S.file) { pickHtmlFile(); return; }
  if (S.file.folder) {
    // 文件夹：点「开始」才真正读取并上传（留出确认入口页的时机）。
    if (S.opt.method === 'snapshot') { startFolderScene(S.file); return; }
    if (S.opt.method === 'ai') { startConvert('ai'); return; }
    startConvert('local');
    return;
  }
  if (S.opt.method === 'snapshot') startScene(S.file.file);
  else if (S.opt.method === 'ai') startConvert('ai');
  else startConvert('local');
}
function startScene(file) {
  if (S.running) { toast('还在还原页面，完成后再读取网页'); return; }
  if (!window.SceneUI || typeof window.SceneUI.scanFile !== 'function') { toast('按操作还原组件没有加载，请刷新页面或重启应用', 3400); return; }
  const wrap = E('m0SceneWrap'); if (!wrap) return;
  const slot = E('m0SceneSlot'), sv0 = E('sceneView');
  if (slot && sv0) { if (sv0.parentElement !== slot) slot.appendChild(sv0); sv0.hidden = false; }
  wrap.hidden = false;
  try { window.SceneUI.scanFile(file); } catch (e) { toast('读取网页失败：' + friendly(e), 3600); }
  renderGo();
}
function fileToBase64(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => { const s = String(fr.result || ''); const i = s.indexOf(','); res(i >= 0 ? s.slice(i + 1) : ''); };
    fr.onerror = () => rej(new Error('读取文件失败'));
    fr.readAsDataURL(file);
  });
}
function pendingKindFor(method) { return method === 'full' ? 'convert-full' : (method === 'auto' ? 'convert-auto' : (method === 'ai' ? 'convert-ai' : 'convert-standard')); }
async function startConvert(method) {
  if (S.running) return;
  const f = S.file; if (!f) return;
  const cid = f.cid || (f.cid = newId('m0c'));
  const rpV = S.opt.rpVersion === 9 ? 9 : 11;
  const ms = configuredModels();
  const jobId = 'm0h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const run = { method, cid, jobId, t0: Date.now(), taskId: null, jobIds: [], artifactIds: [], detail: null, error: null, phase: 'reading', modelId: S.opt.modelId || (ms[0] && ms[0].id) || '', name: f.folder ? f.name : taskNameOf(f.name), rpVersion: rpV, legacyStage: '', folderId: null, upload: null };
  // pendingJob 状态机：提交前先落 localStorage；刷新后按 jobId 继续查进度，不重复提交
  savePending({ cid, kind: pendingKindFor(method), method, jobId: '', taskId: null, name: f.name, startedAt: run.t0 });
  runNewApi(run, f);
}

/* 旧版本地转换：旧版前端页面刷新时 localStorage 里可能还留着 kind=local-legacy 的 pending（jobId）。
 * 这里只用于续查那一次旧流水线转换：POST /api/import-html（JSON：htmlBase64/name/jobId/rpVersion）已同步返回 rpName 等结果，
 * 过程中用 GET /api/progress?id= 显示阶段；完成后在统一任务视图 GET /api/tasks 里按 legacy.legacyId === jobId 找到对应任务再 openTask。
 * 新的本地转换已走新任务 API（POST /api/tasks/convert method=standard），由后台 worker 执行并回写新任务产物。 */
async function runLegacyLocal(run, f) {
  S.running = run; S.lastRun = null;
  renderGo(); renderRunPanel();
  let stop = false;
  const tick = async () => {
    while (!stop && S.running === run) {
      try {
        const p = await api('/api/progress?id=' + encodeURIComponent(run.jobId));
        if (S.running !== run) return;
        const lbl = [p.label ? String(p.label) : '', p.step && p.total ? (p.step + '/' + p.total) : ''].filter(Boolean).join(' · ');
        if (lbl) run.legacyStage = lbl;
        run.phase = 'waiting';
        renderRunPanel();
      } catch (e) { /* 进度接口只是显示用，拿不到不影响转换 */ }
      await sleep(900);
    }
  };
  setTimeout(() => { if (S.running === run) tick(); }, 600);
  try {
    run.phase = 'encoding'; renderRunPanel();
    const htmlBase64 = await fileToBase64(f.file);
    if (S.running !== run) { stop = true; return; }
    run.phase = 'submitting'; renderRunPanel();
    const r = await api('/api/import-html', { method: 'POST', body: { htmlBase64, name: f.name, jobId: run.jobId, rpVersion: run.rpVersion } });
    stop = true;
    if (S.running !== run) { renderRunPanel(); return; }
    if (!r || r.ok === false) {
      run.error = (r && r.canceled) ? mkErr({ error: '已取消转换', code: 'E_CANCELED' }, 499) : mkErr({ error: (r && r.error) || '网页转换没成功', code: r && r.code }, 500);
      run.phase = 'failed'; S.running = null; clearPending(); renderGo(); renderRunPanel(); refreshTasks(); return;
    }
    run.phase = 'done'; run.doneCount = 1; run.legacyResult = r; run.legacyStage = '';
    S.running = null; clearPending(); renderGo(); renderRunPanel();
    const taskId = await findLegacyTaskByJob(run.jobId);
    renderTaskList();
    if (taskId) {
      try { await openTask(taskId, { fromConvert: true, thenEnhance: run.method === 'ai' }); } catch (e) {}
    } else {
      run.phase = 'failed';
      run.error = mkErr({ error: '网页已转换完成，但统一任务列表里暂时没找到这次结果（可能刚写入还没同步）。请稍候点左侧任务，或刷新任务列表。', code: 'E_TASK_SYNC' }, 404);
      renderRunPanel();
      await refreshTasks();
    }
  } catch (e) {
    stop = true;
    if (S.running === run) {
      run.error = e; run.phase = 'failed'; S.running = null; clearPending(); renderGo(); renderRunPanel(); refreshTasks();
    }
  } finally { stop = true; }
}
async function findLegacyTaskByJob(jobId) {
  if (!jobId) return null;
  for (let i = 0; i < 16; i++) {
    try {
      const lr = await api('/api/tasks');
      if (lr && Array.isArray(lr.tasks)) S.tasks = lr.tasks;
    } catch (e) {}
    const hit = S.tasks.find((t) => (t.legacy && t.legacy.legacyId === jobId) || t.legacyId === jobId);
    if (hit) return hit.id;
    await sleep(300);
  }
  return null;
}

/**
 * 文件夹上传：先用元数据登记会话（后端校验路径/类型/大小/数量/入口），再逐个上传文件内容（3 路并发）。
 * 内容逐个走 JSON+base64，不碰 server 的 16MB JSON 保护；总大小/文件数/单文件大小上限在登记与每个文件两侧都校验。
 */
async function uploadFolderForRun(run, f) {
  run.phase = 'uploading';
  run.upload = { done: 0, total: (f.files || []).length, label: '正在登记文件夹…' };
  renderRunPanel();
  const localFiles = Array.isArray(f.files) ? f.files : [];
  const byPath = new Map(localFiles.map((x) => [x.path, x]));
  const ses = await api('/api/folders', { method: 'POST', body: { name: f.name, entry: f.entry, files: localFiles.map((x) => ({ path: x.path, size: x.size })) } });
  run.folderId = ses.folderId;
  const accepted = Array.isArray(ses.files) ? ses.files : [];
  run.upload.total = accepted.length;
  run.upload.label = L('已登记 ' + accepted.length + ' 个文件，开始上传…', accepted.length + (accepted.length === 1 ? ' file registered; starting upload…' : ' files registered; starting upload…'));
  renderRunPanel();
  let next = 0; let done = 0; let failed = null;
  const worker = async () => {
    while (!failed) {
      if (run.canceled || S.running !== run) { failed = mkErr({ error: '已取消上传', code: 'E_CANCELED' }, 499); return; }
      const idx = next++;
      if (idx >= accepted.length) return;
      const item = accepted[idx]; const src = byPath.get(item.path);
      if (!src) { failed = mkErr({ error: L('上传清单与本地文件不一致：' + item.path + '，请重新选择文件夹', 'The upload manifest does not match the local files: ' + item.path + '. Choose the folder again.'), code: 'E_FOLDER_MISMATCH' }, 400); return; }
      try {
        const base64 = await fileToBase64(src.file);
        if (failed) return;
        await api('/api/folders/' + encodeURIComponent(ses.folderId) + '/files', { method: 'POST', body: { path: item.path, base64 } });
        done += 1;
        if (run.upload) { run.upload.done = done; run.upload.label = L('已上传 ' + done + ' / ' + accepted.length + ' 个文件', 'Uploaded ' + done + ' / ' + accepted.length + ' files'); }
        renderRunPanel();
      } catch (e) { failed = e; return; }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (failed) throw failed;
  if (run.canceled || S.running !== run) throw mkErr({ error: L('已取消上传', 'Upload cancelled'), code: 'E_CANCELED' }, 499);
  run.upload.label = '文件已全部上传，正在创建任务…';
  renderRunPanel();
  return ses;
}
async function submitFolderConvert(run, f) {
  const ses = await uploadFolderForRun(run, f);
  if (run.canceled || S.running !== run) throw mkErr({ error: '已取消上传', code: 'E_CANCELED' }, 499);
  run.phase = 'submitting'; renderRunPanel();
  const bodyMethod = run.method === 'full' ? 'full' : (run.method === 'ai' ? 'ai' : (run.method === 'auto' ? 'auto' : 'standard'));
  // 目录每次重试都是新会话 → 用新的幂等键，避免同一个 clientRequestId 撞上「请求内容不同」的冲突。
  const rbody = { clientRequestId: newId('m0c'), folderId: ses.folderId, method: bodyMethod, rpVersionRequested: run.rpVersion, name: run.name };
  if (bodyMethod === 'ai') rbody.options = { modelId: run.modelId || '' };
  try {
    const r = await api('/api/tasks/convert', { method: 'POST', body: rbody });
    run.folderId = null; // 会话已被服务端消费
    return r;
  } catch (e) {
    try { await api('/api/folders/' + encodeURIComponent(ses.folderId), { method: 'DELETE' }); } catch (x) { /* ignore */ }
    throw e;
  }
}
/** 文件夹 + 按操作还原：先上传建任务（deferArtifact），再交给场景组件恢复该任务的扫描/选择流程（不改 scene.js）。 */
async function startFolderScene(f) {
  if (S.running) { toast('当前转换还没结束，完成后再换文件夹'); return; }
  if (S.opt.method === 'ai' && !configuredModels().length) { toast('还没有配置模型：请先在「设置 → 模型」添加并启用一个模型', 3600); openSettings('model'); return; }
  if (!window.SceneUI || typeof window.SceneUI.resumeTask !== 'function') { toast('按操作还原组件没有加载，请刷新页面或重启应用', 3400); return; }
  const wrap = E('m0SceneWrap'); if (!wrap) return;
  const slot = E('m0SceneSlot'), sv0 = E('sceneView');
  if (slot && sv0) { if (sv0.parentElement !== slot) slot.appendChild(sv0); sv0.hidden = false; }
  wrap.hidden = false;
  const rpV = S.opt.rpVersion === 9 ? 9 : 11;
  const run = { method: 'snapshot', cid: newId('m0c'), t0: Date.now(), taskId: null, jobIds: [], artifactIds: [], detail: null, error: null, phase: 'uploading', name: f.name, rpVersion: rpV, legacyStage: '', folderId: null, upload: null };
  S.running = run; S.lastRun = null; renderGo(); renderRunPanel();
  let fid = null;
  try {
    const ses = await uploadFolderForRun(run, f);
    fid = ses.folderId;
    if (run.canceled || S.running !== run) throw mkErr({ error: '已取消上传', code: 'E_CANCELED' }, 499);
    run.phase = 'submitting'; renderRunPanel();
    const r = await api('/api/tasks', { method: 'POST', body: { clientRequestId: newId('m0c'), folderId: ses.folderId, name: f.name, title: f.name, kind: 'web', subkind: 'scene', method: 'snapshot', rpVersionRequested: rpV, deferArtifact: true } });
    fid = null;
    const tid = r.taskId || (r.task && r.task.id); const vid = r.versionId || (r.version && r.version.id) || 'v1';
    if (!tid) throw new Error('本地服务没有返回任务编号');
    S.running = null; run.folderId = null; clearPending(); renderGo(); renderRunPanel();
    try { await refreshTasks(); } catch (e) {}
    await window.SceneUI.resumeTask(tid, vid);
  } catch (e) {
    const fid2 = fid || run.folderId;
    if (fid2) { try { await api('/api/folders/' + encodeURIComponent(fid2), { method: 'DELETE' }); } catch (x) { /* ignore */ } }
    if (S.running === run) {
      S.running = null; clearPending();
      if (e && e.code === 'E_CANCELED') { run.error = null; run.phase = 'idle'; renderFilePage(); return; }
      run.error = e; run.phase = 'failed'; renderGo(); renderRunPanel();
      toast(L('读取文件夹失败：' + friendly(e), 'Failed to read the folder: ' + friendly(e)), 4200);
    }
  }
}

/* 完整交互版：走新 API POST /api/tasks/convert（method=full）。后端执行器尚未接线时作业会停在 queued，这里超时后如实报错，不伪造成功。 */
async function runNewApi(run, f) {
  S.running = run; S.lastRun = null;
  renderGo(); renderRunPanel();
  try {
    let r;
    if (f.folder) {
      r = await submitFolderConvert(run, f);
    } else {
      run.phase = 'encoding'; renderRunPanel();
      const htmlBase64 = await fileToBase64(f.file);
      if (S.running !== run) return;
      run.phase = 'submitting'; renderRunPanel();
      const bodyMethod = run.method === 'full' ? 'full' : (run.method === 'ai' ? 'ai' : (run.method === 'auto' ? 'auto' : 'standard'));
      const rbody = { clientRequestId: run.cid, htmlBase64, method: bodyMethod, rpVersionRequested: run.rpVersion, name: run.name };
      if (bodyMethod === 'ai') rbody.options = { modelId: run.modelId || '' };
      r = await api('/api/tasks/convert', { method: 'POST', body: rbody });
    }
    if (S.running !== run) return;
    run.taskId = r.taskId; run.jobIds = r.jobIds || []; run.artifactIds = r.artifactIds || []; run.phase = 'waiting';
    savePending({ cid: run.cid, kind: pendingKindFor(run.method), method: run.method, taskId: r.taskId, name: f.name, startedAt: run.t0 });
    renderRunPanel();
    if (run.method === 'local' || run.method === 'auto' || run.method === 'ai') {
      // 任务创建后马上进结果工作区的左右对照（左原网页 iframe，右排队/生成中占位），
      // 转换在后台继续；完成后工作区自己的轮询会把右栏自动换成 Axure 结果。不干等运行面板。
      try { await refreshTasks(); } catch (e) {}
      try { await openTask(r.taskId, { fromConvert: true }); } catch (e) {}
      renderRunPanel();
    }
    await pollRun(run);
  } catch (e) {
    if (run.folderId) { try { await api('/api/folders/' + encodeURIComponent(run.folderId), { method: 'DELETE' }); } catch (x) { /* ignore */ } run.folderId = null; }
    if (S.running === run) {
      run.error = e; run.phase = 'failed'; S.running = null; clearPending(); renderGo(); renderRunPanel();
    }
  }
}
async function pollRun(run) {
  const t0 = Date.now();
  let queuedSince = 0;
  while (S.running === run) {
    let d = null;
    try { d = await api('/api/tasks/' + encodeURIComponent(run.taskId)); }
    catch (e) { if (e.status === 404) { run.error = mkErr({ error: '任务创建后没有找到（' + run.taskId + '）', code: 'E_TASK_GONE' }, 404); break; } await sleep(900); continue; }
    if (S.running !== run) return;
    run.detail = d;
    const arts = (d.artifacts || []).filter((a) => !run.artifactIds.length || run.artifactIds.includes(a.id));
    const pool = arts.length ? arts : (d.artifacts || []);
    const failed = pool.find((a) => ['failed', 'canceled', 'interrupted'].includes(a.status));
    const done = pool.length > 0 && pool.every((a) => ['done', 'failed', 'canceled', 'interrupted', 'superseded'].includes(a.status));
    renderRunPanel();
    if (done) {
      run.doneCount = pool.filter((a) => a.status === 'done').length;
      S.running = null; renderGo();
      if (failed && !run.doneCount) {
        run.error = mkErr({ error: errTextOf(failed) || ('转换失败（' + artStatusText(failed) + '）'), code: failed.error && failed.error.code }, 500);
        run.phase = 'failed'; clearPending(); renderRunPanel(); refreshTasks();
        return;
      }
      run.phase = 'done';
      clearPending();
      renderRunPanel();
      const okIds = pool.filter((a) => a.status === 'done').map((a) => a.id);
      try {
        await openTask(run.taskId, { fromConvert: true, baselineArtIds: okIds });
      } catch (e) {}
      refreshTasks();
      return;
    }
    // 一直 queued / 无任何阶段进展：多半是执行器没接线（或后端繁忙）。如实告知，不伪造成功。
    // 只有产物仍停在 queued（后端 worker 没领到活）才视为执行器未就绪；
    // 状态已是 running 说明 worker 正在处理，大页面转换耗时可能超过 15 秒，不能误判为未接入。
    const noProgress = pool.length > 0 && pool.every((a) => a.status === 'queued');
    if (noProgress) {
      if (!queuedSince) queuedSince = Date.now();
      const waitMs = Date.now() - queuedSince;
      run.queuedWait = Math.round(waitMs / 1000);
      if (waitMs > 15000) {
        run.error = mkErr({ error: '后端还没有开始执行这个作业：任务与源网页已保存，但完整交互执行器可能尚未接入（作业一直停在排队中）。请回到「HTML 转原型」用「按页面还原」先出一版；等后端接入后再打开这个任务重试。', code: 'E_WORKER_NOT_READY' }, 503);
        break;
      }
    } else { queuedSince = 0; run.queuedWait = 0; }
    if (Date.now() - t0 > 8 * 60 * 1000) { run.error = mkErr({ error: '超过 8 分钟仍未完成，已停止等待（任务可能仍在后端处理，可到左侧任务列表查看）', code: 'E_TIMEOUT' }, 504); break; }
    await sleep(700);
  }
  if (S.running === run) {
    S.running = null; if (!run.error) run.error = mkErr({ error: '等待被中断' }, 500);
    run.phase = 'failed'; clearPending(); renderGo(); renderRunPanel(); refreshTasks();
  }
}
async function cancelConvert() {
  const run = S.running; if (!run) return;
  run.canceled = true; S.running = null; clearPending();
  // 文件夹上传进行中：把还没消费的上传会话删掉，上传循环看到 canceled 会自行退出，不留会话脏数据。
  if (run.folderId) {
    const fid = run.folderId; run.folderId = null;
    try { await api('/api/folders/' + encodeURIComponent(fid), { method: 'DELETE' }); } catch (e) {}
    S.lastRun = null; renderGo(); renderRunPanel();
    toast('已取消上传文件夹', 2800);
    return;
  }
  // 本地转换（method=standard）与完整交互版都走新任务 API：必须取消新 Job，不能回退到旧 /api/cancel。
  if (run.taskId && run.jobIds && run.jobIds.length) {
    for (const j of run.jobIds) { try { await api('/api/jobs/' + encodeURIComponent(j) + '/cancel', { method: 'POST', body: {} }); } catch (e) {} }
  } else if (run.jobId) {
    try { await api('/api/cancel', { method: 'POST', body: { id: run.jobId } }); } catch (e) {}
  }
  S.lastRun = null; renderGo(); renderRunPanel();
  toast('已取消等待；如果后端已开始处理，任务仍会留在左侧任务列表里', 3200);
  refreshTasks();
}

/* ---------------- AI 生成原型 ---------------- */
function renderAiModelSelect() {
  const sel = E('aiModel'); if (!sel) return;
  const ms = configuredModels(); const cur = activeModel();
  sel.title = ms.length > 1 ? `生成使用的模型（共 ${ms.length} 个已配置，可在「设置 → 模型」里管理）` : '生成使用的模型（在「设置 → 模型」里添加或切换）';
  sel.setAttribute('aria-label', '生成使用的模型');
  sel.innerHTML = ms.length ? ms.map((m) => `<option value="${esc(m.id)}">模型：${esc(m.name || m.model || m.provider || m.id)}</option>`).join('') : '<option value="">尚未配置模型</option>';
  sel.disabled = !ms.length;
  if (cur) sel.value = cur.id;
}
async function enterAiFresh() {
  await refreshConfig();
  renderAiModelSelect();
  const ap = E('aiPanel'); if (ap) ap.hidden = false;
  if (!S.running) renderAiRun('idle');
  renderAiHint();
}
function renderAiHint() {
  const go = E('btnAiGo'); if (go) { go.disabled = false; go.title = configuredModels().length ? '' : '还没有配置模型：点击会引导去设置'; }
  const note = E('aiNote'); if (note && !configuredModels().length) { note.hidden = false; note.innerHTML = '还没有可用模型：先在「设置 → 模型」里添加一个，或改用不需要模型的「按页面还原」。'; }
}
function renderAiRun(state, msg) {
  const el = E('m0AiRun'); if (!el) return;
  clearInterval(S.aiClock); S.aiClock = 0;
  if (!state || state === 'idle') { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  if (state === 'running') {
    el.innerHTML = `<div class="m0-run-hd"><span class="m0-spin"></span><b>正在生成</b><span class="m0-run-t" id="m0AiClock">已等待 0 秒</span><span class="m0-sp"></span><button type="button" class="m0-btn sm ghost" id="m0AiCancel">取消</button></div><div class="m0-bar ind"><i></i></div><div class="m0-note">已提交给本机后端，等待模型输出；完成后会自动打开结果工作区。</div>`;
    E('m0AiCancel').onclick = cancelAi;
    S.aiClock = setInterval(() => { const c = E('m0AiClock'); if (c && S.running) c.textContent = '已等待 ' + Math.round((Date.now() - S.running.t0) / 1000) + ' 秒'; }, 500);
  } else if (state === 'canceled') {
    el.innerHTML = '<div class="m0-note">已取消生成；如果后端已经生成了结果，它仍会出现在左侧任务列表里。</div>';
  } else if (state === 'failed') {
    el.innerHTML = `<div class="m0-err" style="padding:18px 10px"><b style="font-size:13.5px">生成没有完成</b><span style="max-width:560px">${esc(msg || '未知错误')}</span><div class="m0-row"><button type="button" class="m0-btn sm pri" id="m0AiRetry">再试一次</button></div></div>`;
    E('m0AiRetry').onclick = () => aiGenerate();
  }
}
async function aiGenerate() {
  if (S.running) { toast('还有生成在进行中，请稍候', 3000); return; }
  const ta = E('ta'); const prompt = ta ? String(ta.value || '').trim() : '';
  if (!prompt) { toast('先写一句要什么页面', 2600); if (ta) ta.focus(); return; }
  await refreshConfig(); renderAiModelSelect();
  const ms = configuredModels();
  if (!ms.length) { toast('还没有可用的模型：请先到设置里配置模型', 3200); openSettings('model'); return; }
  if (!ta) return;
  const sel = E('aiModel'); const modelId = (sel && sel.value) || (activeModel() && activeModel().id) || '';
  if (modelId && modelId !== getCfg().activeModelId) { try { await api('/api/config', { method: 'POST', body: { activeModelId: modelId } }); await refreshConfig(); } catch (e) { toast('切换模型失败：' + friendly(e), 3200); return; } }
  const modeBtn = document.querySelector('#mode button.on'); const mode = (modeBtn && modeBtn.dataset.mode) === 'rp' ? 'rp' : 'html';
  const rpBtn = document.querySelector('#genSeg button.on'); const rpVersion = (rpBtn && Number(rpBtn.dataset.rp) === 11) ? 11 : 9;
  const jobId = newId('m0a');
  const run = { kind: 'ai', method: 'ai', jobId, cid: jobId, t0: Date.now(), controller: new AbortController(), name: prompt.slice(0, 24) };
  S.running = run; S.lastRun = null;
  savePending({ cid: jobId, kind: 'ai', jobId, taskId: null, name: run.name, startedAt: run.t0 });
  renderAiRun('running');
  try {
    const body = { prompt, mode, rpVersion, jobId, aiMode: (mode === 'html' ? undefined : undefined), designOverrides: (typeof window._designPref === 'function' ? window._designPref() : undefined), stage: mode === 'html' ? 'html' : undefined };
    const r = await api('/api/generate', { method: 'POST', body, signal: run.controller.signal });
    if (S.running !== run) return;
    if (!r || r.ok === false || r.canceled) throw mkErr(r && typeof r === 'object' ? Object.assign({ ok: false }, r) : { error: String(r || '生成失败') }, 500);
    S.running = null; clearPending(); renderAiRun('idle');
    await refreshTasks();
    let tid = findLegacyTask(jobId);
    if (!tid) { await sleep(1200); await refreshTasks(); tid = findLegacyTask(jobId); }
    if (tid) await openTask(tid);
    else { renderAiRun('failed', '生成完成了，但任务列表里暂时没找到这条记录；稍等几秒刷新左侧列表即可（如果仍没有，请查看设置 → 日志）。'); }
  } catch (e) {
    if (S.running !== run) return;
    S.running = null; clearPending();
    const aborted = e && (e.name === 'AbortError' || e.canceled || /已取消/.test(e.message || ''));
    if (aborted || run.canceled) { renderAiRun('canceled'); toast('已取消生成'); }
    else { renderAiRun('failed', friendly(e)); }
  }
}
async function cancelAi() {
  const run = S.running; if (!run || run.kind !== 'ai') return;
  run.canceled = true;
  try { await api('/api/cancel', { method: 'POST', body: { id: run.jobId } }); } catch (e) {}
  try { run.controller.abort(); } catch (e) {}
}
function findLegacyTask(jobId) {
  const t = S.tasks.find((x) => x.id === jobId || (x.legacy && (x.legacy.legacyId === jobId || x.legacy.legacyId === 'legacy-' + jobId || String(x.legacy.legacyId || '').includes(jobId))));
  return t ? t.id : null;
}
async function openSettings(sec) {
  if (typeof window.openSet === 'function') { try { await window.openSet(); } catch (e) {} }
  else if (E('setPage')) E('setPage').hidden = false;
  if (sec) setTimeout(() => { const n = document.querySelector('#setNav [data-sec="' + sec + '"]'); if (n) n.click(); }, 80);
}

/* ---------------- 任务打开 / 轮询 ---------------- */
async function openTask(id, opts = {}) {
  if (document.body.classList.contains('set-open')) return; // 设置页独立：不接受主界面的程序化导航

  if (!id) return;
  // 本地转换拿到 taskId 后会立刻打开它自己的结果工作区：左边原网页马上可预览、右边显示排队/生成中占位，
  // 后续由工作区轮询自动换成完成的 Axure 对照。只放行这条正在转换的任务；别的任务仍需等它结束。
  if (S.running && !(opts.fromConvert && S.running.taskId === id)) { toast('转换还在进行中：完成或取消后再打开别的任务'); return; }
  if (!opts.fromScene) S.sceneKeep = null;
  const sceneBusy = !!(window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy());
  if (sceneBusy && !opts.fromScene) { toast('正在读取或生成多页原型：完成后再切换任务', 3000); return; }
  if (!opts.fromScene && S.sceneOp && S.sceneOp.taskId !== id) S.sceneOp = null;
  const my = ++S.curToken;
  captureViewState();
  const taskMeta = S.tasks.find((t) => t.id === id) || null;
  const kind = kindOfTask(taskMeta || { id });
  if (kind === 'checkup' || kind === 'spec') return openCheckTask(taskMeta || { id, name: '' }, kind);
  S.router.openTask(id, kind);
  S.full = false; document.body.classList.remove('m0-full');
  hideResetPop(); closeResetPop(false); closeEnhPanel();
  S.cur = null; S.curLoading = true; S.curError = null; S.curSig = ''; S.enh = null; S.enhNote = null; S.bannerNote = null; stopPolling();
  S.rst = { ...DEFAULT_RESET_STATE, link: S.rst.link, view: 'cmp' };
  if (S.interactedTasks.has(id)) S.rst.interacted = true;
  if (kind === 'web') S.lastRun = null;
  renderChrome(); renderTaskList(); renderResult();
  try {
    const d = await api('/api/tasks/' + encodeURIComponent(id));
    if (my !== S.curToken) return;
    S.cur = d; S.curLoading = false; S.curSig = taskSig(d);
    normalizeViewForCur(true, opts);
    const v = curView();
    S.rst = setViewContext(S.rst, { view: v.view, full: false, ab: !!v.ab, rightAvailable: !!curArtifact() && v.view !== 'shot', link: S.rst.link });
    renderChrome(); renderTaskList(); renderResult();
    // 按操作还原的“仅扫描”任务（还没有任何原生 Axure 产物）打开后自动回到画面选择；
    // 否则重启应用后只剩一个空结果页，看起来像转换卡住了。
    try {
      const tAuto = curTask(), vAuto = curVersion();
      const artsAuto = (S.cur.artifacts || []).filter((a) => !isRuntimeArt(a) && !['retired', 'superseded'].includes(a.status));
      const srcOk = !!(vAuto && vAuto.source && !vAuto.source.sourceMissing);
      if (tAuto && isSceneSnapTask(tAuto) && !isLegacyTask(tAuto) && !artsAuto.length && srcOk
        && !S.sceneOp && !sceneHasSession(tAuto.id) && !(window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy())) {
        reopenScene();
      }
    } catch (e) {}
  } catch (e) {
    if (my !== S.curToken) return;
    S.curLoading = false;
    if (e.status === 404) {
      S.cur = null; S.curError = null;
      toast('这个任务已经不存在了（可能被删除）', 3200);
      S.router.setPrimary(S.router.state.primary === 'check' ? 'web' : S.router.state.primary);
      if (S.router.state.primary === 'web') { renderChrome(); renderFilePage(); } else if (S.router.state.primary === 'ai') { renderChrome(); enterAiFresh(); } else { S.router.state.checkPanel = 'checkup'; renderChrome(); enterCheck('checkup'); }
      renderTaskList(); refreshTasks();
    } else {
      S.curError = e; renderChrome(); renderResult();
    }
  }
}
function taskSig(d) {
  const arts = d.artifacts || [];
  return JSON.stringify([
    arts.map((a) => [a.id, a.status, a.pageCount, a.aiEnhanced, downgradeOf(a), a.stage || '', a.rpName || '']),
    (d.versions || []).map((v) => [v.id, v.status, v.source && v.source.sourceMissing ? 1 : 0]),
    (d.activeJobIds || []).join(','),
    Object.keys(d.drafts || {}).join(','),
  ]);
}
function normalizeViewForCur(initial, opts = {}) {
  const t = curTask(); if (!t) return;
  const v = S.views[t.id] || (S.views[t.id] = { view: 'cmp', page: 1 });
  if (!VIEW_KINDS.includes(v.view)) v.view = 'cmp';
  v.page = Math.max(1, Number(v.page) || 1); v.bPage = Math.max(1, Number(v.bPage) || 1);
  const ver = curVersion(); if (ver) v.versionId = ver.id;
  const arts = nativeArts(); const ids = arts.map((a) => a.id);
  if (opts.preferArtifactId && ids.includes(opts.preferArtifactId) && v.artifactId !== opts.preferArtifactId) {
    v.artifactId = opts.preferArtifactId; v.page = 1; v.ab = false; v.bArtifactId = null;
  }
  if (!ids.includes(v.artifactId)) {
    let pick = null;
    if (opts.baselineArtIds && opts.baselineArtIds.length) pick = arts.find((a) => opts.baselineArtIds.includes(a.id) && a.status === 'done') || null;
    if (!pick) pick = arts.find((a) => a.status === 'done') || arts[0] || null;
    if (pick) {
      v.artifactId = pick.id;
      const landing = resolveLanding({ artifact: pick, version: ver, memory: S.memStore[pick.id] });
      v.page = landing.page || 1;
      if (landing.memory) writeMem(pick, { ...landing.memory });
      const initialName = ver && ver.source && ver.source.initialPageName;
      if (landing.shouldToast && initialName && pageCountOf(pick) > 1) setTimeout(() => toast(landing.toast, 3000), 80);
    } else { v.artifactId = null; v.page = 1; }
  }
  if (v.ab) {
    if (!ids.includes(v.bArtifactId) || v.bArtifactId === v.artifactId) {
      const other = arts.find((a) => a.id !== v.artifactId);
      if (other) { v.bArtifactId = other.id; const lb = resolveLanding({ artifact: other, version: ver, memory: S.memStore[other.id] }); v.bPage = lb.page || 1; if (lb.memory) writeMem(other, { ...lb.memory }); }
      else { v.ab = false; v.bArtifactId = null; }
    }
  }
  if (!v.ab) v.bArtifactId = (v.bArtifactId && ids.includes(v.bArtifactId) && v.bArtifactId !== v.artifactId) ? v.bArtifactId : null;
  v.page = Math.min(v.page, Math.max(1, pageCountOf(curArtifact()) || 1));
  v.bPage = Math.min(v.bPage, Math.max(1, pageCountOf(bArtifactOf()) || 1));
  saveViews();
}
function ensurePolling() {
  const t = curTask();
  const active = !!t && (nativeArts().some((a) => ['queued', 'running'].includes(a.status)) || ((S.cur.activeJobIds || []).length > 0));
  if (!active) { stopPolling(); return; }
  if (S.poll.timer && S.poll.taskId === t.id) return;
  stopPolling();
  S.poll.taskId = t.id; S.poll.since = Date.now();
  S.poll.timer = setInterval(pollCur, 2000);
}
function stopPolling() { clearInterval(S.poll.timer); S.poll.timer = 0; S.poll.taskId = null; S.poll.since = 0; }
async function pollCur() {
  const t = curTask(); if (!t || S.poll.taskId !== t.id) { stopPolling(); return; }
  try {
    const my = S.curToken; const d = await api('/api/tasks/' + encodeURIComponent(t.id));
    if (my !== S.curToken || !S.cur) return;
    const sig = taskSig(d);
    if (sig !== S.curSig) { S.cur = d; S.curSig = sig; normalizeViewForCur(false); renderResult(); }
    else updateBanner();
    ensurePolling();
    if (!S.poll || !S.poll.timer) return;
  } catch (e) { /* 轮询失败不打断页面 */ }
}

/* ---------------- 结果工作区 ---------------- */
function sourceUrl(t, ver) {
  const src = (ver && ver.source) || {};
  // 文件夹来源：iframe 走 /src/<previewKey>/<入口相对路径>，相对资源（./css/style.css 等）自然解析到同一棵资源树；
  // 该路由不需要 cookie（沙箱 iframe 是不透明源，子资源请求带不上 cookie），HTML 仍带 sandbox CSP（不含 allow-same-origin）。
  if (src.folder && src.entry && src.previewKey) {
    const entry = String(src.entry).split('/').map((s) => encodeURIComponent(s)).join('/');
    return '/src/' + encodeURIComponent(String(src.previewKey)) + '/' + entry;
  }
  return '/api/tasks/' + encodeURIComponent(t.id) + '/versions/' + encodeURIComponent(ver.id) + '/source';
}
function sourceAvailable() {
  if (!S.cur) return false;
  const ver = curVersion();
  return !!(ver && ver.source && !ver.source.sourceMissing);
}
function ensureSlot(t, ver) {
  if (!t || !ver || !ver.source || ver.source.sourceMissing) return null;
  const r = S.pool.touch(t.id, { sourceBytes: Number(ver.source.bytes) || 0 });
  const victims = r.victims || [];
  for (const vid of victims) { if (vid !== t.id) destroySlot(vid); }
  if (victims.length) toast(`最多保留 3 个任务的源网页预览（源 HTML 总量 ≤ 40 MB），已按最近最少使用淘汰 ${victims.length} 个较早的任务；切回时会重新加载`, 3800);
  const url = sourceUrl(t, ver);
  let entry = S.slots.get(t.id);
  if (entry) {
    if (entry.url !== url) { entry.url = url; entry.loaded = false; entry.reloading = 0; entry.iframe.src = url; }
    return entry;
  }
  const slot = document.createElement('div'); slot.className = 'm0-slot'; slot.dataset.task = t.id;
  const ifr = document.createElement('iframe'); ifr.className = 'm0-frame'; ifr.title = '原网页预览'; ifr.src = url;
  // 原网页按固定逻辑宽 1440 排版，再整体等比缩放；页面高度由注入脚本上报（sandbox 下跨域读不到）
  ifr.style.width = '1440px'; ifr.style.height = '900px'; ifr.style.transformOrigin = '0 0';
  ifr.style.position = 'absolute'; ifr.style.left = '0'; ifr.style.top = '0';
  // 包一层舞台：舞台尺寸 = 逻辑尺寸 × 缩放（滚动条的范围按缩放后算，不会多滚出空白）
  const wrap = document.createElement('div'); wrap.className = 'm0-frame-stage';
  wrap.style.position = 'relative'; wrap.style.overflow = 'hidden';
  wrap.appendChild(ifr); slot.appendChild(wrap); stage().appendChild(slot);
  entry = { slot, wrap, iframe: ifr, url, loaded: false, bytes: Number(ver.source.bytes) || 0, reloading: 0, docW: 0, docH: 0 };
  S.slots.set(t.id, entry);
  S.pool.markIframe(t.id, true);
  ifr.addEventListener('load', () => onFrameLoad(t.id, ifr));
  ifr.addEventListener('error', () => onFrameError(t.id, ifr));
  return entry;
}
function destroySlot(taskId) {
  const entry = S.slots.get(taskId); if (!entry) return;
  try { entry.slot.remove(); } catch (e) {}
  S.slots.delete(taskId); S.pool.drop(taskId);
}
function onFrameLoad(taskId, ifr) {
  const entry = S.slots.get(taskId); if (!entry || entry.iframe !== ifr) return;
  entry.loaded = true;
  const cur = curTask();
  if (cur && cur.id === taskId) {
    if (S.rst.status === 'loading' && entry.reloading && entry.reloading === S.rst.resetToken) {
      clearTimeout(S.resetTimer); const token = entry.reloading; entry.reloading = 0;
      try { entry.slot.scrollTop = 0; } catch (e) {}
      const r = resetSucceeded(S.rst, token);
      if (r.applied) { S.rst = r.state; hideResetPop(); applyResetEffects(r.effects); }
      updateResetUI();
    } else if (S.rst.status !== 'loading') {
      // 冷启动/恢复：还原上次的滚动位置
      const art = curArtifact(); const v = curView();
      const mem = art ? validateMemory(S.memStore[art.id], art) : null;
      if (mem && mem.scrollTop > 0) { try { entry.slot.scrollTop = mem.scrollTop; } catch (e) {} }
      updateResetUI();
    }
  }
  syncStage();
}
function onFrameError(taskId, ifr) {
  const entry = S.slots.get(taskId); if (!entry || entry.iframe !== ifr) return;
  if (curTask() && curTask().id === taskId && S.rst.status === 'loading' && entry.reloading) failReset(entry.reloading);
}
function frameLogicalW(en) { return Math.max(1440, en && en.docW ? en.docW : 0); }
function frameLogicalH(en) { return Math.max(900, en && en.docH ? en.docH : 0); }
function frameFitK(t, en) {
  let w = 0;
  try { if (en && en.slot) w = en.slot.getBoundingClientRect().width; } catch (e) {}
  if (!w) { const ph = E('m0SlotPh'); if (ph) w = ph.getBoundingClientRect().width; }
  if (!w) w = 560;
  return w / Math.max(1, frameLogicalW(en));
}
function zoomKOf(t, fitK) {
  const z = t ? S.zoomByTask[t.id] : 'fit';
  if (z === 'fit' || z == null || !Number.isFinite(Number(z))) return fitK;
  return clamp(Number(z), 0.15, 2);
}
function rightImageFitK(img) {
  let w = 0; try { w = (img && img.parentElement) ? img.parentElement.clientWidth : 0; } catch (e) {}
  if (!w) w = 560;
  return (img && img.naturalWidth > 0) ? Math.max(0.05, w / img.naturalWidth) : 1;
}
function rightZoomKOf(t, img) {
  const fit = rightImageFitK(img);
  const z = t ? (S.rzoomByTask || {})[t.id] : 'fit';
  if (z === 'fit' || z == null || !Number.isFinite(Number(z))) return fit;
  return clamp(Number(z), 0.1, 3);
}
function applyRightZoom() {
  const t = curTask(); const single = E('m0ShotSingle'); const img = single && single.querySelector('img');
  const el = E('m0RZoomVal'); const view = (curView() || {}).view || 'cmp';
  if (!img) { if (el) el.textContent = '100%'; return; }
  const k = rightZoomKOf(t, img);
  if (el) el.textContent = Math.round(k * 100) + '%';
  if (view === 'cmp' || view === 'shot') {
    if (img.naturalWidth > 0) { img.style.width = Math.round(img.naturalWidth * k) + 'px'; img.style.maxWidth = 'none'; img.style.height = 'auto'; }
  } else { img.style.width = ''; img.style.maxWidth = ''; img.style.height = ''; }
}
function applyZoom() {
  const t = curTask(); const el = E('m0ZoomVal');
  const entry = t && S.slots.get(t.id);
  if (entry) {
    const fitK = frameFitK(t, entry);
    const k = zoomKOf(t, fitK);
    if (el) el.textContent = Math.round(k * 100) + '%';
    const lw = frameLogicalW(entry), lh = frameLogicalH(entry);
    entry.iframe.style.width = lw + 'px';
    entry.iframe.style.height = lh + 'px';
    entry.iframe.style.transform = 'scale(' + k + ')';
    if (entry.wrap) { entry.wrap.style.width = Math.round(lw * k) + 'px'; entry.wrap.style.height = Math.round(lh * k) + 'px'; }
  }
  // 右栏结果图独立缩放：左栏的缩放不再牵动右栏（各控各的）
  applyRightZoom();
}
function rzoomStep(delta) {
  const t = curTask(); if (!t) return;
  const single = E('m0ShotSingle'); const img = single && single.querySelector('img');
  if (delta === 0) S.rzoomByTask[t.id] = 'fit';
  else S.rzoomByTask[t.id] = clamp(Math.round((rightZoomKOf(t, img) + delta) * 100) / 100, 0.1, 3);
  try { lsSet('cyrh.rzoom.v1', S.rzoomByTask || {}); } catch (e) {}
  applyZoom();
}
function syncStage() {
  stage();
  const t = curTask(); const ws = E('wsResult'); const v = curView();
  const active = !!(S.cur && t && ws && !ws.hidden && v && v.view !== 'shot');
  let rect = null;
  if (active) { const ph = E('m0SlotPh'); if (ph) rect = ph.getBoundingClientRect(); }
  const show = !!(active && rect && rect.width > 20 && rect.height > 20);
  for (const [tid, entry] of S.slots) {
    const on = !!(show && tid === t.id);
    entry.slot.classList.toggle('on', on);
    if (on) {
      entry.slot.style.left = Math.round(rect.left) + 'px'; entry.slot.style.top = Math.round(rect.top) + 'px';
      entry.slot.style.width = Math.round(rect.width) + 'px'; entry.slot.style.height = Math.round(rect.height) + 'px';
    } else { entry.slot.style.left = '-30000px'; entry.slot.style.top = '0px'; }
    try { entry.slot.inert = !on; } catch (e) {}
    entry.slot.setAttribute('aria-hidden', on ? 'false' : 'true');
  }
  applyZoom();
}
function zoomStep(delta) {
  const t = curTask(); if (!t || !S.cur) return;
  const entry = t && S.slots.get(t.id);
  const fitK = frameFitK(t, entry);
  if (delta === 0) S.zoomByTask[t.id] = 'fit';
  else S.zoomByTask[t.id] = clamp(Math.round((zoomKOf(t, fitK) + delta) * 100) / 100, 0.15, 2);
  saveZoom(); applyZoom(); interact();
}
function renderShotInto(el, art, page) {
  if (!el) return;
  const req = (el.__req = (el.__req || 0) + 1);
  if (isRuntimeArt(art)) { el.innerHTML = pendingArtHtml(art); return; }
  if (art.status && art.status !== 'done') { el.innerHTML = pendingArtHtml(art); return; }
  const key = art.id + ':' + page;
  const cached = S.shots.get(key);
  if (cached) { S.shots.delete(key); cached.used = ++S.shotTick; S.shots.set(key, cached); setShotImg(el, cached.url, art, page); return; }
  el.innerHTML = '<div class="m0-shot-ph"><span class="m0-spin"></span>正在加载结果图…</div>';
  loadShotBlob(art.id, page).then((url) => { if (el.__req !== req) return; setShotImg(el, url, art, page); }).catch((e) => {
    if (el.__req !== req) return;
    el.innerHTML = '<div class="m0-shot-ph err"><b>结果图暂不可用</b><span>' + esc(shotErrText(e, art, page)) + '</span><button type="button" class="m0-btn sm" data-retry-shot>重试</button></div>';
  });
}
function keepShotScrollFor(el) {
  // 切换页签前记下右栏结果图滚到的位置：放大后可能纵向/横向滚到某处看细节，新图载入后要停回原位，不能跳回左上
  try { S.shotKeep = el ? { id: el.id, left: Math.round(el.scrollLeft || 0), top: Math.round(el.scrollTop || 0) } : null; } catch (e) { S.shotKeep = null; }
}
function restoreShotScroll(el) {
  const k = S.shotKeep; if (!k || !el || el.id !== k.id) return;
  S.shotKeep = null;
  try { el.scrollLeft = k.left; el.scrollTop = k.top; } catch (e) {}
}
function setShotImg(el, url, art, page) {
  el.innerHTML = '';
  const img = new Image(); img.alt = L(artLabel(art) + ' · 第 ' + page + ' 页 · Axure 结果图', T(artLabel(art)) + ' · page ' + page + ' · Axure result image'); img.draggable = false;
  img.addEventListener('load', () => { try { applyZoom(); } catch (e) {} restoreShotScroll(el); });
  img.src = url;
  // 结果图可点击/回车放大查看（短图也能看清），Esc 或点击关闭
  img.title = '点击放大查看'; img.tabIndex = 0; img.setAttribute('role', 'button'); img.setAttribute('aria-label', '点击放大查看');
  el.appendChild(img);
}
function openShotZoom(srcImg) {
  let z = E('m0ShotZoom');
  if (!z) {
    z = document.createElement('div'); z.id = 'm0ShotZoom'; z.className = 'm0-shotzoom'; z.hidden = true;
    z.setAttribute('role', 'dialog'); z.setAttribute('aria-modal', 'true'); z.setAttribute('aria-label', '查看大图');
    z.innerHTML = '<button type="button" class="m0-shotzoom-x" aria-label="关闭大图">✕</button><img alt="">';
    document.body.appendChild(z);
    z.addEventListener('click', (e) => { if (e.target === z || e.target.closest('.m0-shotzoom-x') || e.target.tagName === 'IMG') closeShotZoom(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !z.hidden) { e.preventDefault(); e.stopPropagation(); closeShotZoom(); } }, true);
  }
  const zi = z.querySelector('img'); const url = srcImg.currentSrc || srcImg.src || '';
  if (!url) return;
  zi.src = url; zi.alt = srcImg.alt || '';
  z.__from = srcImg; z.hidden = false; document.body.classList.add('m0-shotzoom-open');
  try { z.querySelector('button').focus({ preventScroll: true }); } catch (e) {}
}
function closeShotZoom() {
  const z = E('m0ShotZoom'); if (!z || z.hidden) return;
  z.hidden = true; document.body.classList.remove('m0-shotzoom-open');
  try { if (z.__from && z.__from.isConnected) z.__from.focus({ preventScroll: true }); } catch (e) {}
}
function loadShotBlob(aid, page) {
  const key = aid + ':' + page;
  return fetch('/api/artifacts/' + encodeURIComponent(aid) + '/preview?page=' + page, { headers: TOKEN ? { 'X-Caiye-Token': TOKEN } : {}, credentials: 'same-origin', cache: 'no-store' }).then(async (res) => {
    if (!res.ok) {
      let d = null; try { d = await res.json(); } catch (e) {}
      throw mkErr(d && typeof d === 'object' ? d : { error: '结果图加载失败（HTTP ' + res.status + '）' }, res.status);
    }
    return res.blob();
  }).then((blob) => {
    const url = URL.createObjectURL(blob);
    S.shots.set(key, { url, used: ++S.shotTick });
    while (S.shots.size > 8) { const oldest = S.shots.keys().next().value; const o = S.shots.get(oldest); try { URL.revokeObjectURL(o.url); } catch (e) {} S.shots.delete(oldest); }
    return url;
  });
}
function shotErrText(e, art, page) {
  const code = e && e.code;
  if (code === 'E_NO_PAGE_PREVIEW' || code === 'E_NO_STRUCTURE') return `这个旧任务只保存了整份结果图，没有第 ${page} 页的单独截图（共 ${Math.max(1, pageCountOf(art))} 页）。`;
  if (code === 'E_PAGE_NOT_FOUND') return `页码超出范围（共 ${Math.max(1, pageCountOf(art))} 页）。`;
  if (code === 'E_ARTIFACT_NOT_FOUND') return '产物记录已不存在，可能已被删除或下架。';
  return friendly(e);
}
function renderShots() {
  const v = curView(); if (!v || !S.cur) return;
  const single = E('m0Single'), abBox = E('m0Ab');
  single.hidden = !!v.ab; abBox.hidden = !v.ab;
  const rhSingle = E('m0RhdSingle'); if (rhSingle) rhSingle.hidden = !!v.ab;
  const swTask = curTask(); const swA = curArtifact();
  const swBusy = !!(S.rever && swTask && S.rever.taskId === swTask.id);
  const hintEl = E('m0RhdHint');
  // 交互还原提示的展开状态在自动刷新时保留：内容未变不重建列表（details.open 不动）
  const _ixSum = (!v.ab && swA && swA.status === 'done') ? swA.interactionSummary : null;
  const _warnBox = E('m0WarnBox');
  if (_warnBox) {
    const _ws = (!v.ab && swA && swA.status === 'done' && Array.isArray(swA.warnings)) ? swA.warnings.filter(w => w && String(w).trim()) : [];
    if (_ws.length) {
      _warnBox.hidden = false;
      const _sum = E('m0WarnSum');
      const _d = _ixSum && typeof _ixSum === 'object' ? _ixSum : {};
      const _head = L('交互还原提示：检测 ' + (Number(_d.detected) || 0) + ' · 转换 ' + (Number(_d.converted) || 0) + ' · 未转换 ' + (Number(_d.dropped) || 0) + ' · ' + _ws.length + ' 条说明',
        'Conversion notes: detected ' + (Number(_d.detected) || 0) + ' · converted ' + (Number(_d.converted) || 0) + ' · not converted ' + (Number(_d.dropped) || 0) + ' · ' + _ws.length + ' notes');
      if (_sum) _sum.textContent = _head;
      const _key = _ws.join('\n');
      if (_warnBox.dataset.k !== _key) {
        _warnBox.dataset.k = _key;
        const _ul = E('m0WarnList');
        if (_ul) { _ul.innerHTML = ''; for (const w of _ws) { const li = document.createElement('li'); li.textContent = String(w); _ul.appendChild(li); } }
      }
      if (hintEl) hintEl.title = _ws.join('\n');
    } else {
      _warnBox.hidden = true; _warnBox.open = false; _warnBox.dataset.k = '';
    }
  }
  if (hintEl) {
    let h = (!v.ab && swA) ? (swBusy ? '正在用 Axure ' + S.rever.to + ' 重新生成…' : (swA.status && swA.status !== 'done' ? artStatusText(swA) : (swA.rpVersionUsed ? (swA.bytes ? fmtBytes(swA.bytes) : '') : ''))) : '';
    // 交互摘要（interactionSummary）：产物完成时结果页头部最少展示一行，交互丢失/被丢弃从此可见
    const ix = _ixSum;
    if (ix && typeof ix === 'object') {
      const warnN = Number(ix.warningsCount || (Array.isArray(ix.warnings) ? ix.warnings.length : 0)) || 0;
      const ixTxt = L(' · 交互 ' + (Number(ix.actions) || 0) + ' 个动作 / ' + (Number(ix.interactiveWidgets) || 0) + ' 个交互元件' + (warnN ? ' · ' + warnN + ' 条交互告警' : ''),
        ' · ' + (Number(ix.actions) || 0) + ' interaction actions / ' + (Number(ix.interactiveWidgets) || 0) + ' interactive widgets' + (warnN ? ' · ' + warnN + ' interaction warnings' : ''));
      // M1 交互版：结果页头部直接标出「交互版」，并把交互版的降级提示（未写成原生交互的状态）直接显示出来，不只藏在 tooltip 里。
      const ixOn = (swA && swA.options && swA.options.ix === true) || !!(ix.ix && ix.ix.enabled);
      const ixNotes = (warnN && Array.isArray(ix.warnings)) ? ix.warnings.filter((w) => /^交互版[:：]/.test(String(w))) : [];
      const noteTxt = ixNotes.length ? L(' · 提示：' + ixNotes.slice(0, 2).join('；') + (ixNotes.length > 2 ? '…' : ''), ' · Notes: ' + ixNotes.slice(0, 2).join('; ') + (ixNotes.length > 2 ? '…' : '')) : '';
      h = (h || '') + ixTxt + (ixOn ? L(' · 交互版', ' · Interactive') : '') + noteTxt;
      if (warnN && Array.isArray(ix.warnings) && ix.warnings.length) hintEl.title = ix.warnings.join('\n');
    }
    hintEl.textContent = h;
  }
  if (v.ab) {
    const a = curArtifact(), b = bArtifactOf();
    E('m0HdA').textContent = a ? L(artLabel(a) + ' · 第 ' + (v.page || 1) + ' 页', T(artLabel(a)) + ' · page ' + (v.page || 1)) : 'A 未选择';
    E('m0HdB').textContent = b ? L(artLabel(b) + ' · 第 ' + (v.bPage || 1) + ' 页', T(artLabel(b)) + ' · page ' + (v.bPage || 1)) : 'B 未选择';
    E('m0HdAHint').textContent = a ? (pageTitleOf(a, v.page || 1) || (artType(a).text)) : '';
    E('m0HdBHint').textContent = b ? (pageTitleOf(b, v.bPage || 1) || (artType(b).text)) : '';
    if (a) renderShotInto(E('m0ShotA'), a, v.page || 1); else E('m0ShotA').innerHTML = emptyRightHtml();
    if (b) renderShotInto(E('m0ShotB'), b, v.bPage || 1); else E('m0ShotB').innerHTML = emptyRightHtml();
    E('m0RhdName').textContent = '';
    renderAxureSwitch();
    return;
  }
  const art = curArtifact(); const el = E('m0ShotSingle');
  if (!art) { E('m0RhdName').textContent = ''; const h0 = E('m0RhdHint'); if (h0) h0.textContent = S.running ? '转换中…' : ''; el.innerHTML = emptyRightHtml(); renderAxureSwitch(); return; }
  E('m0RhdName').textContent = isLegacyArt(art) ? L(artLabel(art) + ' · 整份结果图（旧版）', T(artLabel(art)) + ' · full result image (legacy)') : L(artLabel(art) + ' · 第 ' + (v.page || 1) + ' 页 / 共 ' + Math.max(1, pageCountOf(art)) + ' 页', T(artLabel(art)) + ' · page ' + (v.page || 1) + ' of ' + Math.max(1, pageCountOf(art)));
  renderShotInto(el, art, v.page || 1);
  renderAxureSwitch();
}
function renderAxureSwitch() {
  const box = E('m0AxSw'); if (!box) return;
  const task = curTask(), v = curView(), a = curArtifact();
  const scOp = !!(task && sceneOpActiveFor(task));
  const legacy = !!(task && isLegacyTask(task)) || !!(a && isLegacyArt(a));
  const switching = !!(S.rever && task && S.rever.taskId === task.id);
  const can = !!(task && v && a && !v.ab && !scOp && !legacy && a.status === 'done');
  if (!can) { box.hidden = true; box.innerHTML = ''; return; }
  const curVer = curVersion();
  const curRp = Number(a.rpVersionUsed || a.rpVersionRequested || (curVer && curVer.rpVersionRequested) || task.rpVersionRequested || 11) === 9 ? 9 : 11;
  box.hidden = false;
  box.title = '切到已生成过的 Axure 版本会直接复用；没生成过才会重新生成。当前版本结果保留，可随时切回';
  box.innerHTML = `<span class="m0-axsw-lbl" title="生成用的 Axure 版本">Axure 版本</span><span class="m0-axsw-btns" role="group" aria-label="Axure 版本"><button type="button" data-ax="9" class="${curRp === 9 ? 'on' : ''}" aria-pressed="${curRp === 9}" title="${curRp === 9 ? '当前使用 Axure 9' : '切到 Axure 9：已生成过就直接复用，没生成过才重新生成'}"${switching ? ' disabled' : ''}>9</button><button type="button" data-ax="11" class="${curRp === 11 ? 'on' : ''}" aria-pressed="${curRp === 11}" title="${curRp === 11 ? '当前使用 Axure 11' : '切到 Axure 11：已生成过就直接复用，没生成过才重新生成'}"${switching ? ' disabled' : ''}>11</button></span>${switching ? '<span class="m0-axsw-busy">重新生成中…</span>' : ''}`;
}
function artGenRp(a) { return Number(a && (a.rpVersionUsed || a.rpVersionRequested)) === 9 ? 9 : 11; }
function snapLabelOverridesOf(a) {
  const s = (a && a.snapshot) || {}; const ov = s.stateLabelOverrides;
  if (!ov || typeof ov !== 'object') return null;
  const out = {};
  for (const k of Object.keys(ov).sort()) { if (typeof ov[k] === 'string' && ov[k].trim()) out[k] = ov[k].trim().slice(0, 40); }
  return Object.keys(out).length ? out : null;
}
function snapIdsKey(a) {
  const s = (a && a.snapshot) || {};
  const ids = (Array.isArray(s.selectedStateIds) ? s.selectedStateIds : []).map(String).slice().sort().join(',');
  const ov = snapLabelOverridesOf(a);
  if (!ov) return ids;
  let h = 2166136261 >>> 0;
  const raw = Object.keys(ov).sort().map((k) => k + '\u0001' + ov[k]).join('\u0002');
  for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return ids + '|L' + h.toString(36);
}
function artMethodKey(a) { const m = String((a && a.method) || 'standard'); return (m === 'snapshot' || m === 'auto' || m === 'ai' || m === 'full') ? m : 'standard'; }
async function regenWithAxureVersion(target) {
  target = Number(target) === 9 ? 9 : 11;
  const task = curTask(), ver = curVersion(), art = curArtifact(), v = curView();
  if (!task || !ver || !art || !v || S.rever) return;
  if (isLegacyTask(task) || isLegacyArt(art)) { toast('旧版任务只读，不能切换版本重新生成；请拖入网页新建任务', 3200); return; }
  if (art.status !== 'done') { toast('当前产物还在生成中，请等它完成后再切换 Axure 版本', 2800); return; }
  const curRp = Number(art.rpVersionUsed || art.rpVersionRequested || ver.rpVersionRequested || task.rpVersionRequested || 11) === 9 ? 9 : 11;
  if (curRp === target) return;
  if (nativeArts().some((a) => ['queued', 'running'].includes(a.status))) { toast('当前版本还有产物在生成，请等它完成后再切换 Axure 版本', 3200); return; }
  const rawMethod = artMethodKey(art);
  const method = (rawMethod === 'snapshot' || rawMethod === 'auto' || rawMethod === 'ai') ? rawMethod : 'standard';
  let options = null;
  if (method === 'snapshot') {
    const s = art.snapshot || {};
    const ids = Array.isArray(s.selectedStateIds) ? s.selectedStateIds.slice() : [];
    if (!ids.length) { toast('没有找到这份操作状态原型的画面选择，请点「重选画面」重新选后再生成', 3400); return; }
    const labelOv = snapLabelOverridesOf(art);
    options = { selectedStateIds: ids, layout: snapLayoutOf(art), ...(labelOv ? { stateLabels: labelOv } : {}) };
    // 已生成过的 Axure 版本直接复用：同一任务里这组画面选择的生成方式都齐了就直接切过去，不重新跑
    const idsKey = snapIdsKey(art);
    const live = rawArts().filter((a) => !isRuntimeArt(a) && !isLegacyArt(a) && a.method === 'snapshot' && a.status !== 'retired' && a.status !== 'superseded');
    const layouts = [];
    for (const a of live) { if (snapIdsKey(a) === idsKey) { const lay = snapLayoutOf(a); if (!layouts.includes(lay)) layouts.push(lay); } }
    if (!layouts.length) layouts.push(snapLayoutOf(art));
    const needParts = (layout) => Math.max(1, ...live.filter((a) => snapIdsKey(a) === idsKey && snapLayoutOf(a) === layout).map((a) => Number((a.snapshot || {}).parts || 1)));
    const doneInVersion = (vid, layout) => rawArts().filter((a) => !isRuntimeArt(a) && !isLegacyArt(a) && a.method === 'snapshot' && a.status === 'done' && a.versionId === vid && artGenRp(a) === target && snapIdsKey(a) === idsKey && snapLayoutOf(a) === layout);
    let reuseVid = '', reuseArts = [];
    for (const ver0 of versionsOfCur()) {
      let ok = true, all = [];
      for (const layout of layouts) {
        const got = doneInVersion(ver0.id, layout);
        const parts = new Set(got.map((a) => Number((a.snapshot || {}).part || 1)));
        if (parts.size < needParts(layout)) { ok = false; break; }
        all = all.concat(got);
      }
      if (ok && all.length) { reuseVid = ver0.id; reuseArts = all; break; }
    }
    if (reuseVid) {
      const curPart = Number((art.snapshot || {}).part || 1);
      const pick = reuseArts.find((a) => snapLayoutOf(a) === snapLayoutOf(art) && Number((a.snapshot || {}).part || 1) === curPart) || reuseArts.find((a) => snapLayoutOf(a) === snapLayoutOf(art)) || reuseArts[0];
      S.views[task.id] = Object.assign({}, S.views[task.id] || {}, { view: v.view || 'cmp', versionId: reuseVid, artifactId: pick.id, page: 1, bPage: 1, ab: false, bArtifactId: null });
      saveViews(); S.rever = null; renderChrome(); renderResult(); ensurePolling();
      toast('已切到生成的 Axure ' + target + ' 版本（直接复用已有产物，没有重新生成）', 2800);
      return;
    }
  }
  if (method !== 'snapshot') {
    // 按页面还原 / 自动多页（旧任务）：同方法、同 Axure 版本的完成产物已存在就直接复用
    const done = rawArts().find((a) => !isRuntimeArt(a) && !isLegacyArt(a) && a.status === 'done' && artMethodKey(a) === rawMethod && artGenRp(a) === target);
    const tv0 = done && versionsOfCur().find((x) => x.id === done.versionId);
    if (done && tv0) {
      S.views[task.id] = Object.assign({}, S.views[task.id] || {}, { view: v.view || 'cmp', versionId: tv0.id, artifactId: done.id, page: 1, bPage: 1, ab: false, bArtifactId: null });
      saveViews(); S.rever = null; renderChrome(); renderResult(); ensurePolling();
      toast('已切到生成的 Axure ' + target + ' 版本（直接复用已有产物，没有重新生成）', 2800);
      return;
    }
  }
  S.rever = { taskId: task.id, versionId: ver.id, to: target, from: curRp };
  renderShots();
  try {
    let tv = versionsOfCur().find((x) => Number(x.rpVersionRequested) === target && x.id !== ver.id);
    let newVid = tv && tv.id;
    if (!newVid) {
      const rv = await api('/api/tasks/' + encodeURIComponent(task.id) + '/versions', { method: 'POST', body: { op: 'reconvert', fromVersionId: ver.id, makeCurrent: true, rpVersionRequested: target, clientRequestId: 'm0rev-' + task.id + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) } });
      if (!rv || !rv.ok || !rv.versionId) throw new Error((rv && rv.error && (rv.error.message || rv.error)) || '新建版本失败');
      newVid = rv.versionId;
    }
    let reqList = [null];
    if (method === 'snapshot') {
      const idsKey0 = snapIdsKey(art);
      const lives = rawArts().filter((a) => !isRuntimeArt(a) && !isLegacyArt(a) && a.method === 'snapshot' && a.status !== 'retired' && a.status !== 'superseded' && snapIdsKey(a) === idsKey0);
      const lays = [];
      for (const a of lives) { const lay = snapLayoutOf(a); if (!lays.includes(lay)) lays.push(lay); }
      if (!lays.length) lays.push(snapLayoutOf(art));
      reqList = [];
      for (const lay of lays) {
        const got = rawArts().filter((a) => !isRuntimeArt(a) && !isLegacyArt(a) && a.method === 'snapshot' && a.status === 'done' && a.versionId === newVid && artGenRp(a) === target && snapIdsKey(a) === idsKey0 && snapLayoutOf(a) === lay);
        const need = Math.max(1, ...lives.filter((a) => snapLayoutOf(a) === lay).map((a) => Number((a.snapshot || {}).parts || 1)));
        if (new Set(got.map((a) => Number((a.snapshot || {}).part || 1))).size < need) reqList.push({ layout: lay });
      }
    }
    const artIds = [];
    for (const ask of reqList) {
      const body = method === 'snapshot'
        ? { method: 'snapshot', rpVersion: target, clientRequestId: 'm0revart-' + task.id + '-' + newVid + '-' + ask.layout + '-' + snapIdsKey(art), options: { selectedStateIds: options.selectedStateIds.slice(), layout: ask.layout, ...(options.stateLabels ? { stateLabels: options.stateLabels } : {}) } }
        : Object.assign({ method, rpVersion: target, clientRequestId: 'm0revart-' + task.id + '-' + newVid + '-' + method + (method === 'ai' ? '-' + ((art.options && art.options.modelId) || S.opt.modelId || 'default') : '') }, method === 'ai' ? { options: { modelId: (art.options && art.options.modelId) || S.opt.modelId || '' } } : {});
      const ar = await api('/api/tasks/' + encodeURIComponent(task.id) + '/versions/' + encodeURIComponent(newVid) + '/artifacts', { method: 'POST', body });
      if (!ar || !ar.ok) throw new Error((ar && ar.error && (ar.error.message || ar.error)) || '提交重新生成失败');
      if (Array.isArray(ar.artifactIds)) artIds.push(...ar.artifactIds);
      if (ar.artifactId) artIds.push(ar.artifactId);
    }
    const d = await api('/api/tasks/' + encodeURIComponent(task.id));
    if (!d || !d.ok) throw new Error('读取新版本失败');
    S.cur = d; S.curSig = taskSig(d);
    const targetArts = rawArts().filter((a) => a.versionId === newVid && artIds.includes(a.id));
    let preferred = null;
    if (method === 'snapshot') {
      const curPart = Number((art.snapshot || {}).part || 1);
      const mine = targetArts.filter((a) => snapLayoutOf(a) === snapLayoutOf(art) && snapIdsKey(a) === snapIdsKey(art));
      preferred = mine.find((a) => Number((a.snapshot || {}).part || 1) === curPart) || mine[0] || targetArts[0] || null;
    } else preferred = targetArts[0] || rawArts().find((a) => a.versionId === newVid && artIds.includes(a.id)) || null;
    S.views[task.id] = Object.assign({}, S.views[task.id] || {}, { view: v.view || 'cmp', versionId: newVid, artifactId: (preferred && preferred.id) || artIds[0] || null, page: 1, bPage: 1, ab: false, bArtifactId: null });
    saveViews(); S.rever = null; normalizeViewForCur(true, preferred ? { preferArtifactId: preferred.id } : {});
    renderChrome(); renderResult();
    toast('已开始用 Axure ' + target + ' 重新生成' + (method === 'snapshot' && reqList.length > 1 ? ' ' + reqList.length + ' 份产物' : '') + '，完成后会自动显示新结果', 3000);
    try { refreshTasks(); } catch (e) {}
  } catch (e) {
    S.rever = null; renderShots();
    toast('切换 Axure 版本失败：' + (e && e.message ? e.message : String(e)), 4200);
  }
}
function pageBtnHtml(p, cur, side) {
  const nm = p.title || p.name || '';
  // 页名本身已带序号（如 Axure 的「01 初始页面」「第 1 页」）时不再重复加页序，只保留一个序号
  const hasOwnNo = /^\s*(?:第\s*)?\d/.test(nm);
  const txt = nm ? (hasOwnNo ? nm : (p.index + ' ' + nm)) : L('第 ' + p.index + ' 页', 'Page ' + p.index);
  return `<button type="button" class="m0-pg${p.index === cur ? ' on' : ''}" data-side="${side}" data-page="${p.index}" aria-pressed="${p.index === cur}" title="${esc((p.name ? 'name: ' + p.name + ' · ' : '') + (p.title ? 'title: ' + p.title : L('第 ' + p.index + ' 页', 'Page ' + p.index)))}">${esc(txt)}</button>`;
}
function renderHeadAB() {
  const v = curView(); const btn = E('m0AB'), sw = E('m0SwapAB'); if (!btn || !sw) return;
  const ok = canAB(); const on = !!(v && v.ab);
  btn.hidden = !(ok || on);
  if (ok || on) {
    btn.textContent = on ? '✓ 正在 A|B 对比' : 'A|B 并排对比';
    btn.classList.toggle('pri', on);
    btn.title = on ? '退出 A|B 对比' : '并排对比两个原生产物；左右各自选产物与页码';
  }
  sw.hidden = !on;
}
function renderPageBar() {
  const bar = E('m0PageBar'); if (!bar) return;
  const v = curView(); const art = curArtifact();
  if (!v || !art) { bar.innerHTML = ''; bar.dataset.pgkey = ''; return; }
  // 重绘前记下页签条的滚动位置与键盘焦点：点击页签会重建这一行，不能让页签条回到“当前页居中”而跳动
  const prevSc = E('m0PgScroll');
  const prevSl = prevSc ? prevSc.scrollLeft : null;
  const prevFocus = prevSc && document.activeElement && prevSc.contains(document.activeElement) ? document.activeElement : null;
  const prevFocusKey = prevFocus && prevFocus.dataset && prevFocus.dataset.page ? (prevFocus.dataset.page + '|' + (prevFocus.dataset.side || 'a')) : '';
  const prevFocusId = prevFocus && prevFocus.id ? prevFocus.id : '';
  const abMode = !!v.ab;
  const legA = isLegacyArt(art);
  const n = legA ? 1 : Math.max(1, pageCountOf(art));
  if (n <= 1 && !abMode && !legA) { bar.innerHTML = ''; bar.dataset.pgkey = ''; return; }
  const listOf = (a) => { const pages = pagesOf(a); const cnt = Math.max(1, pageCountOf(a)); return pages.length ? pages : Array.from({ length: cnt }, (_, i) => ({ index: i + 1, name: '', title: '' })); };
  let h = '';
  if (n > 1 || abMode) {
    const aList = n > 1 ? listOf(art).map((p) => pageBtnHtml(p, v.page || 1, 'a')).join('') : '<span class="m0-pg-hint">单页</span>';
    if (abMode) {
      h += `<span class="m0-pgs"><span class="m0-pgs-cap"><i class="m0-abtag a">A</i><span class="m0-pgs-nm" title="${esc(artLabel(art))}">${esc(artLabel(art))}</span></span><span class="m0-pglist">${aList}</span></span>`;
    } else if (n > 1) {
      h += `<span class="m0-pgs"><span class="m0-pgs-cap" title="右侧 Axure 原型的页面，点一下直接切换">页面</span><span class="m0-pglist">${aList}</span></span>`;
    }
  }
  if (abMode) {
    const b = bArtifactOf();
    if (b) {
      const bn = isLegacyArt(b) ? 1 : Math.max(1, pageCountOf(b));
      const bList = bn > 1 ? listOf(b).map((p) => pageBtnHtml(p, v.bPage || 1, 'b')).join('') : '<span class="m0-pg-hint">单页</span>';
      h += `${(n > 1 || abMode) ? '<span class="m0-pgs-sep"></span>' : ''}<span class="m0-pgs"><span class="m0-pgs-cap"><i class="m0-abtag b">B</i><span class="m0-pgs-nm" title="${esc(artLabel(b))}">${esc(artLabel(b))}</span></span><span class="m0-pglist">${bList}</span></span>`;
    }
  }
  if (!h) { bar.innerHTML = ''; bar.dataset.pgkey = ''; return; }
  const pos = (!abMode && n > 1) ? `<span class="m0-pgpos">第 ${v.page || 1} / ${n} 页</span>` : '';
  bar.innerHTML = `<div class="m0-pgrow">`
    + `<span class="m0-pgtag">页面</span>`
    + `<button type="button" class="m0-pgsc" id="m0PgPrev" data-dir="prev" aria-label="向前翻页" title="向前翻页">‹</button>`
    + `<div class="m0-pgscroll" id="m0PgScroll">${h}</div>`
    + `<button type="button" class="m0-pgsc" id="m0PgNext" data-dir="next" aria-label="向后翻页" title="向后翻页">›</button>`
    + pos + `</div>`;
  // 页签条的滚动位置：重绘时沿用用户当前的位置，不因点击而重新居中；
  // 只有首次渲染/切换产物（页签组变了）才把当前页居中；选中页签完全滚出视野时才最小滚动把它带回边缘
  try {
    const sc = E('m0PgScroll');
    if (sc) {
      const key = [art.id, v.ab ? 'ab' : '', v.ab ? (v.bArtifactId || '') : '', n, v.ab && bArtifactOf() ? Math.max(1, pageCountOf(bArtifactOf())) : 0].join('|');
      const same = bar.dataset.pgkey === key && prevSl != null;
      const on = sc.querySelector('.m0-pg.on');
      if (same) sc.scrollLeft = prevSl;
      if (on && !same) {
        // 用视口矩形算选中页签在滚动内容里的真实位置（offsetLeft 的坐标系会随外层定位而变，不能直接拿来居中）
        const sr = sc.getBoundingClientRect(); const or_ = on.getBoundingClientRect();
        const leftIn = Math.round(or_.left - sr.left + sc.scrollLeft), wOn = Math.round(or_.width);
        const maxSl = Math.max(0, sc.scrollWidth - sc.clientWidth);
        sc.scrollLeft = Math.min(maxSl, Math.max(0, Math.round(leftIn - sc.clientWidth / 2 + wOn / 2)));
      }
      bar.dataset.pgkey = key;
      // 重绘会把旧按钮换掉：键盘焦点回到同 data-page 的新按钮，且不触发浏览器滚动
      if (prevFocusKey) {
        const cut = prevFocusKey.indexOf('|'); const pg = prevFocusKey.slice(0, cut), sd = prevFocusKey.slice(cut + 1);
        const nb = sc.querySelector('.m0-pg[data-page="' + pg + '"][data-side="' + sd + '"]');
        if (nb) { try { nb.focus({ preventScroll: true }); } catch (e) { try { nb.focus(); } catch (e2) {} } }
      } else if (prevFocusId) {
        const nb = E(prevFocusId);
        if (nb) { try { nb.focus({ preventScroll: true }); } catch (e) {} }
      }
      sc.addEventListener('scroll', () => { try { updatePageBarArrows(); } catch (e) {} }, { passive: true });
      sc.addEventListener('wheel', (e) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { sc.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
    }
    updatePageBarArrows();
    requestAnimationFrame(() => { try { updatePageBarArrows(); } catch (e) {} });
  } catch (e) {}
}
function updatePageBarArrows() {
  const sc = E('m0PgScroll'); const prev = E('m0PgPrev'); const next = E('m0PgNext');
  if (!sc || !prev || !next) return;
  const over = sc.scrollWidth > sc.clientWidth + 2;
  prev.hidden = !over; next.hidden = !over;
  prev.disabled = sc.scrollLeft <= 2;
  next.disabled = sc.scrollLeft >= sc.scrollWidth - sc.clientWidth - 2;
}
function renderArtBar() {
  const bar = E('m0ArtBar'); if (!bar) return;
  const v = curView(); if (!v) { bar.hidden = true; bar.innerHTML = ''; return; }
  const arts = nativeArts(), rts = runtimeArts();
  // 只有一个原生产物且没有运行时产物时不需要产物切换条：直接省掉整行空间
  // 只有一个原生产物时通常省掉产物切换条；但交互版（options.ix / snapshot.ix）必须在产物上显示
  //「交互版」标签（交互版合并在同一份产物里，不单独列产物），所以也显示这一条。
  const need = arts.length > 1 || rts.length > 0 || arts.some((a) => (a.options && a.options.ix === true) || (a.snapshot && a.snapshot.ix === true));
  bar.hidden = !need;
  if (!need) { bar.innerHTML = ''; return; }
  let h = '<span class="m0-arttag">产物</span>';
  if (arts.length) {
    // 只有多个不同来源的产物并排时才显示「按操作还原 / AI 增强」类型标签；同类产物只留名称与页数，减少噪音
    const showType = new Set(arts.map((a) => artType(a).text)).size > 1;
    h += `<div class="m0-artgroup" role="tablist" aria-label="产物切换">${arts.map((a) => artChipHtml(a, v.artifactId === a.id || (v.ab && v.bArtifactId === a.id), showType)).join('')}</div>`;
  } else h += '<div class="m0-artgroup"><span class="m0-art-empty">还没有产物</span></div>';
  if (rts.length) h += `<div class="m0-artgroup"><span class="m0-artgroup-cap">运行时</span>${rts.map((a) => runtimeChipHtml(a)).join('')}</div>`;
  bar.innerHTML = h;
}
function artChipHtml(a, active, showType = true) {
  const type = artType(a); const n = Math.max(1, pageCountOf(a)); const st = artStatusText(a); const dg = downgradeOf(a);
  const s = a.snapshot || {}; const partTxt = (s.parts > 1) ? ` · 第 ${s.part}/${s.parts} 卷` : '';
  const pgTxt = isLegacyArt(a) ? '整份结果图' : (n + ' 页');
  const view = curView(); const abMode = !!(view && view.ab);
  const isA = abMode && view.artifactId === a.id; const isB = abMode && view.bArtifactId === a.id;
  const rpNameEn = a.rpName ? String(a.rpName).replace(/^操作还原-/, 'Interaction restore-').replace(/^平铺一页-/, 'Single flat page-').replace(/^多页跳转-/, 'Multi-page navigation-').replace(/^按页面还原-/, 'Page restore-').replace(/^AI 增强-/, 'AI enhancement-').replace(/^完整交互-/, 'Full interactive-') : '';
  return `<button type="button" class="m0-art${active ? ' on' : ''}" role="tab" aria-selected="${active}" data-aid="${esc(a.id)}" title="${esc(L('点击查看这个已生成的产物（直接复用，不会重新生成）' + (a.rpName ? ' · ' + a.rpName : '') + ' · ' + st, 'Click to view this generated output (reused as is, no regeneration)' + (rpNameEn ? ' · ' + rpNameEn : '') + ' · ' + T(st)))}">
    ${showType ? `<span class="m0-tb ${type.cls}">${esc(type.text)}</span>` : ''}
    <span class="co"><span class="r1"><span class="lb">${esc(artLabel(a))}</span>${isA ? '<i class="m0-abtag a">A</i>' : ''}${isB ? '<i class="m0-abtag b">B</i>' : ''}</span>
    <span class="mt"><span class="pg">${pgTxt}${esc(partTxt)}</span><span class="m0-st ${esc(a.status || 'done')}"><i></i>${esc(st)}</span>${a.aiEnhanced ? '<span class="m0-ai-tag">✦ AI 增强</span>' : ''}${(a.options && a.options.ix === true) || (a.snapshot && a.snapshot.ix === true) ? '<span class="m0-ai-tag">交互版</span>' : ''}${dg ? '<span class="m0-dg">' + esc(dg) + '</span>' : ''}</span></span>
  </button>`;
}
function runtimeChipHtml(a) {
  const n = Math.max(1, pageCountOf(a)); const st = artStatusText(a);
  return `<button type="button" class="m0-art" data-runtime="1" data-aid="${esc(a.id)}" title="运行时产物：在浏览器里直接打开，不参与 A|B 与结果图">
    <span class="m0-tb runtime">运行时</span><span class="co"><span class="r1"><span class="lb">${esc(artLabel(a))}</span></span><span class="mt"><span class="pg">${n} 页</span> · <span class="m0-st ${esc(a.status || 'done')}"><i></i>${esc(statusShort(a))}</span> · 点击在浏览器打开</span></span>
  </button>`;
}
function statusShort(a) { const st = a.status || 'done'; return st === 'done' ? '可打开' : artStatusText(a); }
function renderSourceDecor() {
  const ver = curVersion(); const src = (ver && ver.source) || {};
  const nameEl = E('m0SrcName'); if (nameEl) { const nmTxt = src.htmlName || (src.htmlPath ? String(src.htmlPath).split(/[\\/]/).pop() : '原网页'); nameEl.textContent = nmTxt; nameEl.title = src.htmlPath || nmTxt; const hdB = nameEl.parentElement && nameEl.parentElement.querySelector('b'); if (hdB) hdB.title = nmTxt; }
  const msg = E('m0PhMsg'); if (!msg) return;
  const avail = !!(ver && ver.source && !src.sourceMissing);
  if (avail) { msg.style.display = 'none'; msg.innerHTML = ''; }
  else {
    msg.style.display = 'flex';
    let text = '还没有可预览的源网页。';
    if (ver && src.sourceMissing) text = '源网页文件已不在磁盘上（可能被移动或删除）；右侧产物与结果图仍可查看。';
    msg.innerHTML = '<b>' + esc(text) + '</b>';
  }
}
function updateBanner() {
  const b = E('m0Banner'); if (!b) return;
  if (!S.cur) { b.hidden = true; b.innerHTML = ''; return; }
  const notes = [];
  const arts = nativeArts(); const task = curTask(); const art = curArtifact();
  const active = arts.filter((a) => ['queued', 'running'].includes(a.status));
  if (active.length) {
    const allQueued = active.every((a) => a.status === 'queued');
    const long = S.poll.since && (Date.now() - S.poll.since > 45000);
    const anyFull = arts.some((a) => a.method === 'full');
    // 正常生成中的进度由右侧面板表头与占位区直接显示，不再占一整行横幅；只有长时间无进展才提示
    if (long && anyFull) {
      // 普通转换的“正在生成”已经由右侧表头与占位区显示，不再重复一条横幅；只有完整交互版这种耗时长的才额外提示
      notes.push({ kind: 'warn', html: '「完整交互版」还在' + (allQueued ? '排队' : '生成') + '，可能耗时较长；可以回到 <button type="button" class="m0-link" data-go="web-new">HTML 转原型</button> 用「按页面还原」先出整页版。' });
    }
  }
  const dg = downgradeOf(art);
  if (dg) notes.push({ kind: 'bad', html: '<b>已降级：</b>' + esc(dg) + '（结果图与 .rp 都按 Axure ' + esc((art && art.rpVersionUsed) || 9) + ' 生成）' });
  if (task && isSceneSnapTask(task)) {
    const failed = arts.filter((a) => ['failed', 'canceled', 'interrupted'].includes(a.status));
    if (failed.length) notes.push({ kind: 'bad', html: '有 ' + failed.length + ' 份多页原型没有生成成功。' + (sceneHasSession(task.id) ? ' 可点右上角「重选画面」少选几个再试。' : ' 可重新拖入原 HTML 再生成。') });
    const skipStates = (art && art.snapshot && Array.isArray(art.snapshot.failedStates)) ? art.snapshot.failedStates : [];
    if (skipStates.length) {
      const listTxt = skipStates.slice(0, 4).map((f) => '「' + (f.label || f.stateId) + '」' + (f.error ? '（' + f.error + '）' : '')).join('；');
      notes.push({ kind: 'warn', html: '<b>有 ' + skipStates.length + ' 个画面采集失败，已跳过：</b>' + esc(listTxt) + (skipStates.length > 4 ? ' 等' : '') + '。其余画面已正常生成；可回到「重选画面」取消这些画面后再生成。' });
    }
  }
  if (S.enhNote) notes.push({ kind: S.enhNote.kind || 'warn', html: esc(S.enhNote.text) });
  if (S.bannerNote) notes.push(S.bannerNote);
  const aiMeta = art && art.method === 'ai' && art.options && art.options.ai;
  if (aiMeta && art.status === 'done') {
    const st = String(aiMeta.status || '');
    const ok = st === 'accepted';
    notes.push({ kind: ok ? 'ok' : (st === 'fallback_error' || st === 'baseline_fallback' ? 'warn' : 'info'), html: '<b>' + (ok ? 'AI 增强完成：' : 'AI 未采用改写，当前显示本机基线结果：') + '</b>' + esc(aiMeta.reason || '') });
  }
  if (task && isLegacyTask(task)) notes.push({ kind: 'info', html: '旧版任务：以只读方式打开，旧数据保持原样；要得到新格式产物请新建任务重新转换。' });
  if (!notes.length) { b.hidden = true; b.innerHTML = ''; return; }
  const order = { bad: 3, warn: 2, info: 1, ok: 1 };
  const worst = notes.slice().sort((x, y) => (order[y.kind] || 0) - (order[x.kind] || 0))[0].kind;
  b.hidden = false; b.className = 'm0-banner ' + (worst === 'info' ? '' : worst);
  b.innerHTML = notes.map((n) => '<div class="m0-note ' + (n.kind === 'info' ? '' : n.kind) + '">' + n.html + '</div>').join('');
}
function updateActions() {
  const art = curArtifact(); const done = !!(art && art.status === 'done' && !isRuntimeArt(art)); const ver = curVersion();
  const set = (id, dis, title) => { const bE = E(id); if (!bE) return; bE.disabled = !!dis; if (title != null) bE.title = title; };
  set('m0OpenAxure', !done, done ? '用本机 Axure 打开当前产物' : '需要先生成完成的原生产物');
  set('m0Reveal', !done, done ? '在访达 / 资源管理器中显示当前产物文件' : '需要先生成完成的原生产物');
  const canBrowser = !!(ver && ver.source && ver.source.htmlName);
  set('m0OpenBrowser', !canBrowser, canBrowser ? '用默认浏览器打开这个任务的原网页文件' : '没有可打开的原网页文件');
  const legacyArt = !!(art && art.legacy);
  set('m0EnhBtn', true, 'AI 增强将在后续版本开放；当前产物可本地查看与用 Axure 打开');
  set('m0HomeBtn', !art, '让右侧 Axure 原型回到第 1 页（不动左侧网页）');
  const rn = E('m0HomeBtn'); if (rn) rn.textContent = (curView() && curView().ab) ? '⌂ 回到首页（A|B）' : '⌂ 回到首页';
}
function updateResetUI() {
  const ok = !!(S.cur && sourceAvailable());
  const loading = S.rst.status === 'loading';
  $$('.m0-reset-btn').forEach((b) => {
    b.disabled = !ok || loading;
    b.innerHTML = loading ? '<span class="m0-spin sm"></span> 重置中' : '↺ 重置';
    b.title = !ok ? '左侧没有可重置的原网页' : (loading ? '正在重置原网页…' : '把原网页重置到初始页面（重载网页并滚到顶部）；不影响产物');
    b.setAttribute('aria-label', '重置网页');
  });
  const hint = E('m0RstHint'); if (hint) hint.textContent = loading ? '正在重置网页…' : (S.rst.confirming ? '请确认是否重置' : '');
}
function renderResult() {
  const res = E('m0Res'); if (!res) return;
  if (!S.cur) {
    res.classList.remove('sc-op');
    const op0 = E('m0SceneOp'); if (op0) op0.hidden = true;
    const sv0 = E('sceneView'); if (sv0) sv0.hidden = true;
    const ed0 = E('m0SceneEdit'); if (ed0) ed0.hidden = true;
    const ax0 = E('m0AxSw'); if (ax0) { ax0.hidden = true; ax0.innerHTML = ''; }
    const rht0 = E('m0RhdTitle'); if (rht0) rht0.textContent = 'Axure 原型';
    E('m0FullBtn').hidden = false;
    if (S.curLoading) {
      E('m0ResName').textContent = '正在打开任务…'; E('m0ResKind').textContent = '加载中'; E('m0ResLegacy').hidden = true; E('m0ResVer').hidden = true; E('m0ArtBar').innerHTML = ''; E('m0PageBar').innerHTML = ''; E('m0Banner').hidden = true;
      const sin0 = E('m0Single'); if (sin0) sin0.hidden = false;
      const ab0 = E('m0Ab'); if (ab0) ab0.hidden = true;
      const rh0 = E('m0RhdSingle'); if (rh0) rh0.hidden = false;
      E('m0RhdName').textContent = ''; E('m0RhdHint').textContent = '';
      E('m0ShotSingle').innerHTML = '<div class="m0-shot-ph"><span class="m0-spin"></span>正在打开任务…</div>';
      updateResetUI(); updateActions(); return;
    }
    E('m0ResName').textContent = '无法打开任务'; E('m0ResKind').textContent = 'HTML 转原型'; E('m0ResLegacy').hidden = true; E('m0ResVer').hidden = true; E('m0ArtBar').innerHTML = ''; E('m0PageBar').innerHTML = '';
    const bn = E('m0Banner'); bn.hidden = false; bn.className = 'm0-banner bad'; bn.innerHTML = `<div class="m0-note bad">打开任务失败：${esc(friendly(S.curError))} <button type="button" class="m0-link" data-go="retry-open">重试</button></div>`;
    E('m0ShotSingle').innerHTML = '<div class="m0-shot-ph err"><b>没有打开任务</b><span>请重试，或回到左侧选择别的任务。</span></div>';
    return;
  }
  const task = curTask(); const ver = curVersion(); const v = curView();
  if (!v) return;
  E('m0ResName').textContent = task.name || '未命名任务';
  E('m0ResKind').textContent = kindLabel(kindOfTask(task));
  E('m0ResLegacy').hidden = !isLegacyTask(task);
  const vs = versionsOfCur();
  E('m0ResVer').hidden = vs.length < 2;
  if (vs.length > 1) E('m0ResVer').textContent = '版本 v' + ((ver && ver.n) || 1) + ' · 共 ' + vs.length + ' 版';
  const scOp = sceneOpActiveFor(task);
  res.classList.toggle('sc-op', scOp);
  res.dataset.view = scOp ? 'cmp' : v.view;
  $$('#m0Vt button').forEach((b) => { const on = b.dataset.v === v.view; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
  E('m0FullBtn').textContent = S.full ? '⤡ 退出全屏' : '⛶ 全屏';
  E('m0FullBtn').hidden = scOp;
  res.classList.toggle('is-full', !!S.full);
  // 全屏时 #m0Res 是 fixed + z-index 的层叠上下文；把源 iframe 舞台挂进去，保证在全屏里盖在面板之上、又被悬浮重置按钮与确认气泡盖住
  const stg = E('m0Stage'); if (stg) { const host = S.full ? res : document.body; if (stg.parentElement !== host) host.appendChild(stg); }
  ensureSlot(task, ver);
  if (scOp) {
    // 场景快照：复用同一套左右工作区——左边原网页 iframe 立即预览，右边是场景选择与生成操作；
    // 提交生成后由 sceneHandoff 切回正常结果视图，在右侧展示 Axure 原型。
    ensureSceneViewInOp();
    E('m0PageBar').innerHTML = '';
    E('m0ArtBar').hidden = true; E('m0ArtBar').innerHTML = '';
    E('m0Banner').hidden = true; E('m0Banner').innerHTML = '';
    E('m0RhdSingle').hidden = false;
    const sin = E('m0Single'); if (sin) sin.hidden = true;
    const ab = E('m0Ab'); if (ab) ab.hidden = true;
    const rht = E('m0RhdTitle'); if (rht) rht.textContent = '按操作还原';
    E('m0RhdName').textContent = '';
    E('m0RhdHint').textContent = '';
    const ed0 = E('m0SceneEdit'); if (ed0) ed0.hidden = true;
    const ax1 = E('m0AxSw'); if (ax1) { ax1.hidden = true; ax1.innerHTML = ''; }
    renderSourceDecor(); updateResetUI(); applyZoom(); syncStage(); stopPolling();
    return;
  }
  const opHidden = E('m0SceneOp'); if (opHidden) opHidden.hidden = true;
  const svHidden = E('sceneView'); if (svHidden) svHidden.hidden = true;
  const rhtNormal = E('m0RhdTitle'); if (rhtNormal) rhtNormal.textContent = 'Axure 原型';
  const ed = E('m0SceneEdit');
  if (ed) {
    const canResume = isSceneSnapTask(task) && !isLegacyTask(task);
    const hasArts = nativeArts().length > 0;
    ed.hidden = !canResume;
    if (canResume) {
      ed.textContent = hasArts ? '重选画面' : '继续选画面';
      ed.title = hasArts ? '回到选择界面，重新勾选要保留的画面' : '从已保存的扫描结果继续选择画面并生成';
    }
  }
  renderArtBar(); renderPageBar(); renderHeadAB(); renderShots(); renderSourceDecor();
  updateBanner(); updateActions(); updateResetUI(); applyZoom(); syncStage(); ensurePolling();
}

/* ---------------- 切换 / A|B ---------------- */
function setView(view) {
  if (!VIEW_KINDS.includes(view)) return;
  const v = curView(); if (!v || !S.cur) return;
  if (v.view === view) return;
  v.view = view; saveViews();
  S.rst = setViewContext(S.rst, { view, full: S.full, ab: !!v.ab, rightAvailable: !!curArtifact() && view !== 'shot', link: S.rst.link });
  if (S.rst.confirming && (view === 'shot' || S.full)) { S.rst = cancelReset(S.rst); hideResetPop(); }
  renderResult();
}
function setArtifact(aid) {
  const v = curView(); const arts = nativeArts(); const art = arts.find((a) => a.id === aid); if (!v || !art || !S.cur) return;
  if (v.artifactId === aid) return;
  const ver = curVersion();
  v.artifactId = aid;
  const landing = resolveLanding({ artifact: art, version: ver, memory: S.memStore[art.id] });
  v.page = landing.page || 1;
  if (landing.memory) writeMem(art, { ...landing.memory });
  if (landing.shouldToast && pageCountOf(art) > 1) toast(landing.toast, 3200);
  if (v.ab && v.bArtifactId === aid) {
    const other = arts.find((a) => a.id !== aid && a.status === 'done') || arts.find((a) => a.id !== aid);
    if (other) { v.bArtifactId = other.id; const lb = resolveLanding({ artifact: other, version: ver, memory: S.memStore[other.id] }); v.bPage = lb.page || 1; } else { v.ab = false; v.bArtifactId = null; }
  }
  S.enh = null; S.enhNote = null; closeEnhPanel();
  interact(); saveViews();
  renderArtBar(); renderPageBar(); renderHeadAB(); renderShots(); renderSourceDecor(); updateBanner(); updateActions(); updateResetUI(); applyZoom(); syncStage(); ensurePolling();
}
function setPage(side, page) {
  const v = curView(); if (!v) return;
  const art = side === 'b' ? bArtifactOf() : curArtifact(); if (!art) return;
  const n = Math.max(1, pageCountOf(art)); page = clamp(Math.round(Number(page) || 1), 1, n);
  if (side === 'b') { if (v.bPage === page) return; v.bPage = page; } else { if (v.page === page) return; v.page = page; }
  const prev = S.memStore[art.id] || {};
  const memNow = validateMemory(S.memStore[art.id], art);
  writeMem(art, { page, scrollTop: memNow ? memNow.scrollTop : 0, zoom: prev.zoom === undefined ? 'fit' : prev.zoom });
  { const vv = curView(); const target = side === 'b' ? E('m0ShotB') : (vv && vv.ab ? E('m0ShotA') : E('m0ShotSingle')); keepShotScrollFor(target); }
  interact(); saveViews();
  renderPageBar(); renderShots(); updateResetUI(); updateBanner();
}
function toggleAB() {
  const v = curView(); if (!v) return;
  if (v.ab) { v.ab = false; saveViews(); renderResult(); return; }
  if (!canAB()) { toast('A|B 对比需要同一版本里至少两个原生产物（例如按页面还原 + 按操作还原，或两份不同版本）', 3200); return; }
  const arts = nativeArts(); const cur = curArtifact();
  let other = arts.find((a) => a.id === v.bArtifactId && a.id !== (cur && cur.id)) || arts.find((a) => a.id !== (cur && cur.id));
  if (!other) { toast('没有可以和当前产物对比的第二个原生产物', 3000); return; }
  v.ab = true; v.bArtifactId = other.id;
  const lb = resolveLanding({ artifact: other, version: curVersion(), memory: S.memStore[other.id] });
  v.bPage = lb.page || 1; if (lb.memory) writeMem(other, { ...lb.memory });
  interact(); saveViews(); renderResult();
}
function swapAB() {
  const v = curView(); if (!v || !v.ab) return;
  const b = bArtifactOf(); if (!b) return;
  const oldA = v.artifactId, oldPage = v.page;
  v.artifactId = v.bArtifactId; v.page = v.bPage; v.bArtifactId = oldA; v.bPage = oldPage;
  saveViews(); renderResult();
}

/* ---------------- 重置 ---------------- */
function closeResetPop(cancel) {
  const pop = E('m0ResetPop'); if (!pop || pop.hidden) return;
  pop.hidden = true;
  if (cancel && S.rst) { S.rst = S.rst.status === 'error' ? dismissResetError(S.rst) : cancelReset(S.rst); }
  updateResetUI();
}
function hideResetPop() { const pop = E('m0ResetPop'); if (pop) pop.hidden = true; }
function showResetPop(text, isError) {
  const pop = E('m0ResetPop'); if (!pop) return;
  pop.hidden = false;
  pop.innerHTML = `<p>${esc(text)}</p><div class="acts">${isError ? '<button type="button" class="m0-btn sm ghost" id="m0ResetCancel">关闭</button><button type="button" class="m0-btn sm pri" id="m0ResetOk">再试一次</button>' : '<button type="button" class="m0-btn sm ghost" id="m0ResetCancel">取消</button><button type="button" class="m0-btn sm pri" id="m0ResetOk">重置</button>'}</div>`;
  const btn = S.resetAt && S.resetAt.getBoundingClientRect ? S.resetAt.getBoundingClientRect() : null;
  const w = pop.offsetWidth || 340, h = pop.offsetHeight || 130;
  let left = btn ? btn.right - w : (window.innerWidth - w) / 2;
  left = clamp(left, 8, Math.max(8, window.innerWidth - w - 8));
  let top = btn ? btn.bottom + 8 : 120;
  if (top + h > window.innerHeight - 8) top = btn ? Math.max(8, btn.top - h - 8) : Math.max(8, window.innerHeight - h - 8);
  pop.style.left = Math.round(left) + 'px'; pop.style.top = Math.round(top) + 'px';
  E('m0ResetCancel').onclick = () => { closeResetPop(true); };
  E('m0ResetOk').onclick = () => {
    if (S.rst.status === 'error') { const r = retryReset(S.rst); S.rst = r.state; hideResetPop(); doResetReload(r.token); }
    else { const r = confirmReset(S.rst); S.rst = r.state; hideResetPop(); doResetReload(r.token); }
  };
}
function clickReset(ev) {
  if (!S.cur) return;
  const t = curTask(); if (!t) return;
  if (!sourceAvailable()) { toast('左侧没有可重置的原网页', 2600); return; }
  const v = curView();
  S.resetAt = (ev && ev.currentTarget) || S.resetAt;
  S.rst = setViewContext(S.rst, { view: v.view, full: S.full, ab: !!v.ab, rightAvailable: !!curArtifact() && v.view !== 'shot', link: S.rst.link });
  const entry = S.slots.get(t.id);
  // 源网页在 CSP sandbox 的不透明源 iframe 里，父页面读不到文档、也无法可靠判断用户是否点过/输入过；
  // 按纯模块注释「文档不可访问按 true 处理」，只要源已加载就视为可能已交互（先轻确认，避免误清用户输入）。
  if (entry && entry.loaded) S.rst = markInteracted(S.rst);
  const r = requestReset(S.rst);
  S.rst = r.state;
  if (r.confirm) { showResetPop(r.text, false); updateResetUI(); return; }
  if (r.reload) doResetReload(r.token);
  updateResetUI();
}
function doResetReload(token) {
  const t = curTask(); const entry = t && S.slots.get(t.id);
  if (!entry) { failReset(token); return; }
  clearTimeout(S.resetTimer);
  entry.reloading = token; entry.loaded = false;
  S.zoomByTask[t.id] = 'fit'; saveZoom(); applyZoom();
  entry.iframe.src = entry.url + (entry.url.includes('?') ? '&' : '?') + '_reset=' + token;
  S.resetTimer = setTimeout(() => { if (S.rst.status === 'loading' && S.rst.resetToken === token) failReset(token); }, RESET_RELOAD_TIMEOUT_MS);
  updateResetUI();
}
function failReset(token) {
  clearTimeout(S.resetTimer);
  S.rst = resetFailed(S.rst, token);
  updateResetUI();
  showResetPop('网页没能在预览中重新加载。', true);
}
function applyResetEffects(effects) {
  if (!effects) return;
  if (effects.updateMemoryNow || effects.syncNow) {
    const scope = effects.syncNow ? (effects.syncNowArtifacts === 'ab' ? 'ab' : 'current') : (effects.updateMemoryNow === 'ab' ? 'ab' : 'current');
    homeArtifacts(scope, { silent: true });
  }
  if (effects.toast) toast(effects.toast, 2800);
}
function homeArtifacts(scope, opts = {}) {
  const v = curView(); if (!v) return;
  const targets = [];
  const a = curArtifact(); if (a) targets.push({ side: 'a', art: a });
  if (scope === 'ab' && v.ab) { const b = bArtifactOf(); if (b) targets.push({ side: 'b', art: b }); }
  if (!targets.length) { toast('还没有可回到首页的原生产物', 2600); return; }
  for (const tg of targets) {
    const mem = S.memStore[tg.art.id] || {};
    const init = (tg.art.initialPanelState && typeof tg.art.initialPanelState === 'object') ? tg.art.initialPanelState : null;
    writeMem(tg.art, { ...homeMemory(mem, init), page: 1 });
    if (tg.side === 'a') v.page = 1; else v.bPage = 1;
  }
  saveViews();
  if (!opts.silent) toast(scope === 'ab' ? '右侧 A 与 B 都已回到首页（左侧网页未动）' : '右侧原型已回到首页（左侧网页未动）', 2600);
  renderPageBar(); renderShots(); updateBanner();
}
function toggleFull(force) {
  if (!S.cur) return;
  const v = curView();
  if (S.full || force === false) { exitFull(); return; }
  S.full = true;
  S.rst = setViewContext(S.rst, { view: v.view, full: true, ab: !!v.ab, rightAvailable: !!curArtifact() && v.view !== 'shot', link: S.rst.link });
  renderResult(); updateResetUI();
  toast('已进入全屏：按 Esc 或右上角「退出全屏」返回', 2200);
}
function exitFull() {
  if (!S.full) return;
  const v = curView();
  S.rst = setViewContext(S.rst, { view: v ? v.view : 'cmp', full: true, ab: !!(v && v.ab), rightAvailable: !!curArtifact() && !!v && v.view !== 'shot', link: S.rst.link });
  const r = exitFullscreen(S.rst); S.rst = r.state;
  S.full = false; document.body.classList.remove('m0-full');
  renderResult(); updateResetUI();
}

/* 失败产物的「重转一次」：重试这个产物最后一次失败的 job（POST /api/jobs/:id/retry），
   不新建版本、不重选画面；与后端 /api/jobs/:id/retry 契约一致，成功后重新打开任务进入轮询。 */
async function retryFailedArtifact(aid) {
  const t = curTask(); if (!t || !aid) return;
  const art = rawArts().find((x) => x.id === aid) || artById(aid);
  if (!art) { toast('找不到这份产物', 2600); return; }
  const atts = Array.isArray(art.attempts) ? art.attempts : [];
  let jid = '';
  for (let i = atts.length - 1; i >= 0; i--) { const a = atts[i]; if (a && a.jobId) { jid = String(a.jobId); break; } }
  if (!jid) {
    try {
      const r = await api('/api/tasks/' + encodeURIComponent(t.id));
      const js = Array.isArray(r && r.activeJobs) ? r.activeJobs : [];
      const j = js.filter((x) => x && x.artifactId === aid).pop();
      if (j && j.id) jid = String(j.id);
    } catch (e) {}
  }
  if (!jid) { toast('这份产物没有可重试的失败作业；请点「重选画面」重新生成', 3400); return; }
  try {
    await api('/api/jobs/' + encodeURIComponent(jid) + '/retry', { method: 'POST', body: { clientRequestId: 'm0retry-' + aid + '-' + Date.now() } });
    toast('已开始重新生成这一份产物…', 2600);
    openTask(t.id);
  } catch (e) { toast('重转失败：' + friendly(e), 3800); }
}

/* ---------------- 打开发起动作 ---------------- */
async function actOpen(kind) {
  const t = curTask(); const art = curArtifact(); if (!t) return;
  try {
    if (kind === 'browser') {
      const ver = curVersion(); const src = (ver && ver.source) || {};
      if (!src.htmlName) { toast('这个任务没有可用于浏览器打开的原网页文件', 3000); return; }
      // 文件夹来源：把任务与版本一起交给后端，由它按当前服务地址现生成入口 HTML 再打开（资源在 /src/<previewKey>/ 下）。
      const rbody = { taskId: t.id, versionId: ver.id, file: src.htmlName };
      await api('/api/open-html', { method: 'POST', body: rbody });
      toast('已请求用浏览器打开原网页', 2400);
      return;
    }
    if (!art) { toast('还没有原生产物', 2600); return; }
    if (art.status !== 'done') { toast('产物还没生成完成', 2600); return; }
    if (kind === 'open-axure') { await api('/api/artifacts/' + encodeURIComponent(art.id) + '/open-axure', { method: 'POST', body: {} }); toast('已请求用 Axure 打开', 2400); }
    else if (kind === 'reveal') { await api('/api/artifacts/' + encodeURIComponent(art.id) + '/reveal', { method: 'POST', body: {} }); toast('已在文件夹中定位产物', 2400); }
  } catch (e) {
    const pre = kind === 'open-axure' ? '打开 Axure 失败：' : (kind === 'reveal' ? '定位文件失败：' : '打开原网页失败：');
    toast(pre + friendly(e), 4200);
  }
}
async function openRuntime(a) {
  const t = curTask(); if (!t || !a) return;
  try { await api('/api/tasks/' + encodeURIComponent(t.id) + '/artifacts/' + encodeURIComponent(a.id) + '/open-browser', { method: 'POST', body: {} }); toast('已请求在浏览器打开运行时产物', 2600); }
  catch (e) { toast('运行时产物需要在浏览器中打开：' + friendly(e), 4200); }
}

/* ---------------- AI 增强（结果工作区内） ---------------- */
function setEnhNote(kind, text) { S.enhNote = text ? { kind, text } : null; updateBanner(); }
function openEnhPanel(autoRun) {
  const art = curArtifact(); const t = curTask(); if (!art || !t) return;
  if (!S.cur || S.cur.task.id !== t.id) return;
  if (!S.enh || S.enh.aid !== art.id || S.enh.taskId !== t.id) S.enh = { aid: art.id, taskId: t.id, stage: 'idle', message: '', requestId: null, jobId: null, job: null, preview: null, suggestions: [], review: {}, reasons: {}, modelId: S.opt.modelId || (activeModel() && activeModel().id) || '', applying: false, appliedArtifactId: null };
  E('m0Enh').hidden = false;
  renderEnh();
  if (autoRun) startEnhance();
}
function closeEnhPanel() { const p = E('m0Enh'); if (p) { p.hidden = true; } }
function enhFail(e, err, what) {
  const st = err && err.status; const code = err && err.code;
  const unsupported = st === 404 || st === 501 || code === 'E_NOT_IMPLEMENTED';
  e.stage = unsupported ? 'unsupported' : 'error';
  e.message = unsupported
    ? L(`后端接口尚未接入 AI 增强（${what} → HTTP ${st || '?'}${code ? ' ' + code : ''}）。已经还原出的原型不受影响；等后端接入后再试。`, `The backend has not implemented AI enhancement yet (${T(what)} → HTTP ${st || '?'}${code ? ' ' + code : ''}). The restored prototype is unaffected; try again once the backend supports it.`)
    : L(`${what}失败：${friendly(err)}`, `${T(what)} failed: ${friendly(err)}`);
  setEnhNote(unsupported ? 'warn' : 'bad', e.message);
  renderEnh();
}
async function waitJob(jobId, onTick, timeoutMs = 180000) {
  const t0 = Date.now();
  for (;;) {
    const r = await api('/api/jobs/' + encodeURIComponent(jobId));
    const job = (r && (r.job || r)) || {};
    if (onTick) onTick(job);
    const st = job.status;
    if (st === 'done') return job;
    if (st === 'failed' || st === 'canceled' || st === 'interrupted') throw mkErr({ error: (job.error && (job.error.message || job.error)) || ('AI 任务' + (st === 'failed' ? '失败' : st === 'canceled' ? '已取消' : '中断')), code: job.error && job.error.code }, 500);
    if (Date.now() - t0 > timeoutMs) throw mkErr({ error: '等待 AI 任务超时（可稍后回到任务列表查看）', code: 'E_TIMEOUT' }, 504);
    await sleep(1500);
  }
}
async function startEnhance() {
  const e = S.enh; const art = e && artById(e.aid); const t = curTask(); if (!e || !art || !t) return;
  if (['working', 'previewing', 'suggesting', 'waiting', 'fetching', 'applying'].includes(e.stage)) return;
  await refreshConfig();
  const models = configuredModels();
  const sel = E('m0EnhModel'); const modelId = (sel && sel.value) || e.modelId || (models[0] && models[0].id) || '';
  if (sel && sel.value) e.modelId = sel.value;
  if (!models.length) { e.stage = 'nomodel'; e.message = '还没有配置可用的模型：请先到设置里添加并启用一个模型。'; renderEnh(); return; }
  e.modelId = modelId; e.stage = 'working'; e.message = ''; e.suggestions = []; e.review = {}; e.reasons = {}; e.requestId = null; e.jobId = null; e.job = null; e.preview = null; e.appliedArtifactId = null; e.applying = false;
  setEnhNote(null, '');
  renderEnh();
  const base = '/api/artifacts/' + encodeURIComponent(art.id);
  try {
    const el = await api(base + '/ai-enhance/eligibility');
    const elig = (el && (el.eligibility || el.result)) || el || {};
    if (elig.eligible === false) {
      e.stage = 'noteligible';
      e.message = L('这个产物不满足 AI 增强条件：' + (elig.reason || elig.message || '后端未给出原因'), 'This output is not eligible for AI enhancement: ' + (T(elig.reason || elig.message || '') || 'the backend gave no reason'));
      setEnhNote('warn', e.message); renderEnh(); return;
    }
    e.stage = 'previewing'; renderEnh();
    const pv = await api(base + '/ai-enhance/preview', { method: 'POST', body: { modelId } });
    e.preview = pv || {}; e.requestId = (pv && (pv.requestId || pv.id)) || null;
    e.stage = 'suggesting'; renderEnh();
    const sg = await api(base + '/ai-enhance/suggest', { method: 'POST', body: { requestId: e.requestId, modelId } });
    e.jobId = sg && (sg.jobId || (sg.job && sg.job.id) || (sg.job && sg.job.id));
    if (e.jobId) { e.stage = 'waiting'; renderEnh(); await waitJob(e.jobId, (job) => { e.job = job; renderEnh(); }); }
    e.stage = 'fetching'; renderEnh();
    const list = await api(base + '/ai-suggestions');
    const arr = (list && (list.suggestions || list.items || list.data)) || [];
    e.suggestions = Array.isArray(arr) ? arr.map((s, i) => ({ id: s.id || ('s' + i), title: s.title || s.summary || s.name || '', detail: s.detail || s.description || s.reason || s.rationale || '', semantic: s.semantic || s.change || s.newSemantic || null, raw: s })) : [];
    e.stage = 'review'; renderEnh();
  } catch (err) { enhFail(e, err, '获取 AI 建议'); }
}
async function reviewSuggestion(id, decision, reason) {
  const e = S.enh; if (!e || !e.requestId) return;
  const base = '/api/artifacts/' + encodeURIComponent(e.aid);
  try {
    const body = { requestId: e.requestId };
    if (decision === 'accept') body.accept = [id];
    else if (decision === 'reject') { body.reject = [id]; if (reason) body.reasons = { [id]: reason }; }
    else body.ignore = [id];
    await api(base + '/ai-suggestions/review', { method: 'POST', body });
    e.review[id] = decision; if (reason) e.reasons[id] = reason; else if (decision !== 'reject') delete e.reasons[id];
    renderEnh();
  } catch (err) { enhFail(e, err, '提交建议审阅'); }
}
async function applyEnhance() {
  const e = S.enh; if (!e || e.applying) return;
  const accepted = Object.keys(e.review).filter((k) => e.review[k] === 'accept');
  if (!accepted.length) { toast('先同意至少一条建议，再应用到新产物', 2800); return; }
  e.applying = true; e.stage = 'applying'; renderEnh();
  const base = '/api/artifacts/' + encodeURIComponent(e.aid);
  try {
    const r = await api(base + '/ai-enhance/apply', { method: 'POST', body: { requestId: e.requestId, accept: accepted } });
    const jobId = r && (r.jobId || (r.job && r.job.id));
    if (jobId) { await waitJob(jobId, null, 300000); }
    toast('AI 增强已应用，正在刷新产物列表…', 2600);
    const d = await api('/api/tasks/' + encodeURIComponent(e.taskId));
    if (!S.cur || S.cur.task.id !== e.taskId) return;
    S.cur = d; S.curSig = taskSig(d);
    const newIdv = r && (r.artifactId || r.newArtifactId || (Array.isArray(r.artifactIds) && r.artifactIds[0]));
    const newArt = newIdv ? artById(newIdv) : (d.artifacts || []).find((a) => a.aiEnhanced && a.derivedFromArtifactId === e.aid);
    e.stage = 'applied'; e.appliedArtifactId = newArt && newArt.id; e.applying = false;
    setEnhNote(null, '');
    if (newArt) { S.enh = null; E('m0Enh').hidden = true; setArtifact(newArt.id); }
    else { renderResult(); renderEnh(); }
    ensurePolling(); refreshTasks();
  } catch (err) { e.applying = false; enhFail(e, err, '应用 AI 建议'); }
}
function renderEnh() {
  const p = E('m0Enh'); if (!p) return;
  const e = S.enh; if (!e) { p.hidden = true; p.innerHTML = ''; return; }
  p.hidden = false;
  const art = artById(e.aid);
  if (!art) { p.innerHTML = '<h3>✦ AI 增强</h3><div class="m0-note">这个产物已不存在。</div>'; return; }
  const models = configuredModels(); const st = e.stage || 'idle';
  const accepted = Object.keys(e.review || {}).filter((k) => e.review[k] === 'accept');
  let h = `<h3><span>✦ AI 增强</span><span class="m0-badge">${esc(artLabel(art))}</span><span class="m0-sp"></span><button type="button" class="m0-btn sm ghost" id="m0EnhClose" aria-label="关闭 AI 增强面板">✕</button></h3>`;
  h += `<label class="m0-field" for="m0EnhModel"><span>用哪个模型</span><select id="m0EnhModel" class="m0-sel"${models.length ? '' : ' disabled'}><option value="">${models.length ? '请选择模型' : '（尚未配置模型）'}</option>${models.map((m) => `<option value="${esc(m.id)}"${m.id === (e.modelId || '') ? ' selected' : ''}>${esc(m.name || m.model || m.provider || m.id)}</option>`).join('')}</select></label>`;
  if (!models.length) h += '<div class="m0-note warn">还没有配置可用的模型：<button type="button" class="m0-link" id="m0EnhSet">去设置配置模型</button>。也可以继续用「按页面还原」的结果。</div>';
  h += '<div class="m0-note">流程：模型读产物结构与页面语义 → 给出修改建议 → 你逐条同意 / 拒绝（拒绝时可写理由）→ 应用到新产物；旧产物保留。数据只在本机后端和你配置的模型服务之间传输，密钥不会显示或记录。</div>';
  if (st === 'idle') h += `<div><button type="button" class="m0-btn pri" id="m0EnhRun"${models.length ? '' : ' disabled'}>生成建议</button></div>`;
  else if (st === 'nomodel') h += `<div class="m0-note warn">${esc(e.message)}</div>`;
  else if (['working', 'previewing', 'suggesting', 'waiting', 'fetching'].includes(st)) {
    const label = st === 'working' ? '正在检查这个产物能否做 AI 增强…' : st === 'previewing' ? '正在评估产物并估算范围…' : st === 'suggesting' ? '正在提交建议任务…' : st === 'fetching' ? '正在获取建议…' : '正在等待模型给出建议…';
    const clk = e.job ? `（AI 任务：${esc(artStatusText(e.job))}${e.job.stage ? ' · ' + esc(e.job.stage) : ''}）` : '';
    h += `<div class="m0-run-hd"><span class="m0-spin"></span><b>${esc(label)}</b><span class="m0-run-t">${clk}</span></div><div class="m0-bar ind"><i></i></div>`;
  } else if (st === 'review') {
    const list = e.suggestions || [];
    if (!list.length) h += '<div class="m0-note">模型这次没有给出修改建议；可以把当前产物留作最终结果，或重新生成建议。</div>';
    else {
      h += `<div class="m0-sec-t"><span>建议审阅</span><small>${list.length} 条 · 已同意 ${accepted.length}</small></div>`;
      for (const s of list) {
        const rv = (e.review || {})[s.id] || '';
        const title = s.title || '修改建议'; const detail = s.detail || '';
        const sem = s.semantic ? esc(typeof s.semantic === 'string' ? s.semantic : JSON.stringify(s.semantic)) : '';
        h += `<div class="sg" data-sid="${esc(s.id)}">
          <div class="row" style="display:flex;align-items:center;gap:6px"><span class="t">${esc(title)}</span><span class="st ${rv === 'accept' ? 'acc' : rv === 'reject' ? 'rej' : rv === 'ignore' ? 'ign' : ''}">${rv === 'accept' ? '已同意' : rv === 'reject' ? '已拒绝' : rv === 'ignore' ? '已忽略' : '待审阅'}</span></div>
          ${detail ? `<div class="r">${esc(detail)}</div>` : ''}${sem ? `<div class="r">语义：${sem}</div>` : ''}${(e.reasons || {})[s.id] ? `<div class="r">拒绝理由：${esc(e.reasons[s.id])}</div>` : ''}
          <div class="acts"><button type="button" class="m0-btn sm${rv === 'accept' ? ' pri' : ''}" data-rv="accept" data-sid="${esc(s.id)}">同意</button><button type="button" class="m0-btn sm${rv === 'reject' ? ' danger' : ''}" data-rv="reject" data-sid="${esc(s.id)}">拒绝</button><button type="button" class="m0-btn sm ghost" data-rv="ignore" data-sid="${esc(s.id)}">忽略</button>${rv === 'reject' ? `<button type="button" class="m0-btn sm ghost" data-rv="focus-reason" data-sid="${esc(s.id)}">编辑理由</button>` : ''}</div>
          ${rv === 'reject' ? `<div class="row" style="display:flex;gap:6px;margin-top:4px"><input type="text" class="m0-sel m0-reason" style="flex:1;min-width:0;height:28px" data-reason="${esc(s.id)}" placeholder="拒绝理由（可选，帮助模型理解）" value="${esc((e.reasons || {})[s.id] || '')}"><button type="button" class="m0-btn sm" data-rv="save-reason" data-sid="${esc(s.id)}">保存理由</button></div>` : ''}
        </div>`;
      }
      h += `<div class="m0-row"><button type="button" class="m0-btn pri" id="m0EnhApply"${accepted.length ? '' : ' disabled'}>应用已同意的建议，生成新产物</button><button type="button" class="m0-btn ghost sm" id="m0EnhRedo">重新生成建议</button></div>`;
    }
  } else if (st === 'applying') h += '<div class="m0-run-hd"><span class="m0-spin"></span><b>正在应用建议并生成新产物…</b></div><div class="m0-bar ind"><i></i></div>';
  else if (st === 'applied') h += `<div class="m0-note ok">${esc(L('已应用到新产物' + (e.appliedArtifactId ? '（旧产物保留，可在产物切换条里对比）' : '；产物列表已刷新') + '。', 'Applied to a new output' + (e.appliedArtifactId ? ' (the old output is kept for comparison in the output switcher)' : '; the output list has been refreshed') + '.'))}</div>`;
  else if (st === 'unsupported' || st === 'error' || st === 'noteligible') {
    h += `<div class="m0-note ${st === 'unsupported' ? 'warn' : st === 'error' ? 'bad' : ''}">${esc(e.message)}</div>`;
    if (st !== 'noteligible' && models.length) h += '<div><button type="button" class="m0-btn sm" id="m0EnhRun">再试一次</button></div>';
  }
  p.innerHTML = h;
  const byId = (id) => E(id);
  const cb = byId('m0EnhClose'); if (cb) cb.onclick = () => { p.hidden = true; };
  const sb = byId('m0EnhSet'); if (sb) sb.onclick = () => openSettings('model');
  const rb = byId('m0EnhRun'); if (rb) rb.onclick = () => { startEnhance(); };
  const rd = byId('m0EnhRedo'); if (rd) rd.onclick = () => { startEnhance(); };
  const ab = byId('m0EnhApply'); if (ab) ab.onclick = () => { applyEnhance(); };
  const sel = byId('m0EnhModel'); if (sel) sel.onchange = () => { e.modelId = sel.value; };
  $$('button[data-rv]', p).forEach((b) => {
    b.onclick = () => {
      const sid = b.dataset.sid, rv = b.dataset.rv;
      const inp = p.querySelector('input.m0-reason');
      if (rv === 'focus-reason') { if (inp) { inp.focus(); inp.select(); } return; }
      if (rv === 'save-reason') { const v = inp ? inp.value.trim() : ''; e.reasons[sid] = v; if (v) reviewSuggestion(sid, 'reject', v); else { renderEnh(); } return; }
      reviewSuggestion(sid, rv);
    };
  });
}

/* ---------------- 事件绑定 ---------------- */
function bindResultDom() {
  E('m0Vt').addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (b) setView(b.dataset.v); });
  E('m0SceneEdit').addEventListener('click', () => reopenScene());
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('[data-resume-scene]') : null;
    if (!b) return;
    e.preventDefault(); reopenScene();
  });
  E('m0AxSw').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-ax]'); if (!b || b.disabled) return;
    regenWithAxureVersion(b.dataset.ax).catch(() => {});
  });
  E('m0FullBtn').addEventListener('click', () => toggleFull());
  E('m0AB').addEventListener('click', () => toggleAB());
  E('m0SwapAB').addEventListener('click', () => swapAB());
  E('m0ArtBar').addEventListener('click', (e) => { const b = e.target.closest('.m0-art'); if (!b) return; if (b.dataset.runtime) openRuntime(artById(b.dataset.aid)); else setArtifact(b.dataset.aid); });
  E('m0PageBar').addEventListener('click', (e) => {
    const pg = e.target.closest('button.m0-pg'); if (pg) { setPage(pg.dataset.side === 'b' ? 'b' : 'a', Number(pg.dataset.page) || 1); return; }
  });
  E('m0Banner').addEventListener('click', (e) => {
    const b = e.target.closest('[data-go]'); if (!b) return;
    if (b.dataset.go === 'web-new') openPrimary('web');
    else if (b.dataset.go === 'retry-open') { const id = S.router.state.taskId; if (id) openTask(id); }
  });
  E('m0Res').addEventListener('click', (e) => {
    const r = e.target.closest('[data-retry-shot]'); if (r) { renderShots(); return; }
    const ro = e.target.closest('[data-retry-open]'); if (ro) { const id = S.router.state.taskId; if (id) openTask(id); }
    const ra = e.target.closest('[data-retry-art]'); if (ra) { retryFailedArtifact(ra.dataset.retryArt); }
  });
  E('m0ResetBtn1').addEventListener('click', clickReset);
  E('m0ResetBtn2').addEventListener('click', clickReset);
  E('m0HomeBtn').addEventListener('click', () => { const v = curView(); homeArtifacts(v && v.ab ? 'ab' : 'current'); });
  E('m0ZoomIn').addEventListener('click', () => zoomStep(0.1));
  E('m0ZoomOut').addEventListener('click', () => zoomStep(-0.1));
  E('m0ZoomVal').addEventListener('click', () => zoomStep(0));
  const _pgbar = E('m0PageBar'); if (_pgbar) _pgbar.addEventListener('click', (e) => { const b = e.target.closest('.m0-pgsc'); if (!b) return; const sc = E('m0PgScroll'); if (!sc) return; sc.scrollBy({ left: (b.dataset.dir === 'prev' ? -1 : 1) * Math.max(180, Math.round(sc.clientWidth * 0.7)), behavior: 'smooth' }); });
  // 任务列表滚动时按窗口重绘（rAF 合并）
  { const _tl = E('taskList'); if (_tl && !_tl.__virtBound) { _tl.__virtBound = 1; let _vraf = 0; _tl.addEventListener('scroll', () => { if (_vraf) return; _vraf = requestAnimationFrame(() => { _vraf = 0; try { renderTaskList(); } catch (e) {} }); }, { passive: true }); } }
  window.addEventListener('resize', () => { try { updatePageBarArrows(); } catch (e) {} });
  const _rzo = E('m0RZoomOut'); if (_rzo) _rzo.addEventListener('click', () => rzoomStep(-0.1));
  const _rzi = E('m0RZoomIn'); if (_rzi) _rzi.addEventListener('click', () => rzoomStep(0.1));
  const _rzv = E('m0RZoomVal'); if (_rzv) _rzv.addEventListener('click', () => rzoomStep(0));
  E('m0OpenAxure').addEventListener('click', () => actOpen('open-axure'));
  E('m0Reveal').addEventListener('click', () => actOpen('reveal'));
  E('m0OpenBrowser').addEventListener('click', () => actOpen('browser'));
  // 侧栏收起、分栏变化不会触发 window.resize：源网页容器一变大小，就重新贴合固定定位的 iframe 舞台
  if (typeof ResizeObserver === 'function') {
    const ph = E('m0SlotPh');
    if (ph) {
      let rrt = 0;
      try {
        S._stageRO = new ResizeObserver(() => { cancelAnimationFrame(rrt); rrt = requestAnimationFrame(() => syncStage()); });
        S._stageRO.observe(ph);
      } catch (e) {}
    }
  }
}
function bindShell() {
  E('m0Nav').addEventListener('click', (e) => { const b = e.target.closest('button[data-primary]'); if (b) openPrimary(b.dataset.primary); });
  E('m0NewTask').addEventListener('click', openNewTask);
  const tf = E('taskFilters'); if (tf) tf.addEventListener('click', (e) => { const b = e.target.closest('button[data-f]'); if (b) { S.filter = b.dataset.f; renderTaskList(); } });
  const tq = E('taskQ'); if (tq) tq.addEventListener('input', () => { S.q = tq.value || ''; renderTaskList(); });
  const tl = E('taskList');
  tl.addEventListener('click', (e) => { const del = e.target.closest('[data-del]'); if (del) { e.stopPropagation(); deleteTask(del.dataset.del); return; } const it = e.target.closest('.m0-task'); if (it) openTaskFromList(it.dataset.id); });
  tl.addEventListener('keydown', (e) => { if (e.key !== 'Enter' && e.key !== ' ') return; const it = e.target.closest('.m0-task'); if (it && e.target === it) { e.preventDefault(); openTaskFromList(it.dataset.id); } });
  const go = E('btnAiGo'); if (go) go.onclick = () => aiGenerate();
  const am = E('aiModel'); if (am) am.addEventListener('change', async () => { const v = am.value; if (!v) return; try { await api('/api/config', { method: 'POST', body: { activeModelId: v } }); await refreshConfig(); renderAiModelSelect(); } catch (e) { toast('切换模型失败：' + friendly(e), 3200); } });
  bindDrop();
  document.addEventListener('click', (e) => {
    const pop = E('m0ResetPop'); if (!pop || pop.hidden) return;
    if (e.target.closest('#m0ResetPop') || e.target.closest('.m0-reset-btn')) return;
    closeResetPop(true);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const setP = E('setPage'); if (setP && !setP.hidden) return; // 设置页的 Esc 交给旧代码
    if (document.querySelector('dialog[open]')) return; // 关于/日志对话框打开时交给它们
    if (e.defaultPrevented) return;
    const pop = E('m0ResetPop');
    if (pop && !pop.hidden) { e.preventDefault(); closeResetPop(true); return; }
    const enh = E('m0Enh');
    if (enh && !enh.hidden) { e.preventDefault(); enh.hidden = true; return; }
    if (S.full) { e.preventDefault(); exitFull(); return; }
  });
  let rt = 0;
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { syncStage(); const pop = E('m0ResetPop'); if (pop && !pop.hidden && S.rst.confirming) showResetPop(confirmTextFor(), false); }, 80); });
  window.addEventListener('beforeunload', () => { captureViewState(); });
}
function confirmTextFor() {
  return '重置网页到初始页面？你在网页里点到/输入的内容会丢失，右侧原型不受影响，转换继续进行。';
}

/* ---------------- 路由恢复 / 启动 ---------------- */
async function resumeLegacyPending(p) {
  // 刷新时本地转换仍在后台跑（或刚结束）：按 pending.jobId 续查进度，完成后找到统一的 legacy 任务再打开；不重复提交。
  const run = { method: p.method || 'local', cid: p.cid, jobId: p.jobId, t0: p.startedAt || Date.now(), taskId: null, jobIds: [], artifactIds: [], detail: null, error: null, phase: 'waiting', name: p.name || '', legacyStage: '' };
  S.running = run; S.router.setPrimary('web'); renderChrome(); renderFilePage(); renderRunPanel();
  let misses = 0;
  for (;;) {
    if (S.running !== run) return;
    let pr = null; try { pr = await api('/api/progress?id=' + encodeURIComponent(run.jobId)); } catch (e) {}
    if (pr) {
      misses = 0;
      const lbl = [pr.label ? String(pr.label) : '', pr.step && pr.total ? (pr.step + '/' + pr.total) : ''].filter(Boolean).join(' · ');
      if (lbl) { run.legacyStage = lbl; renderRunPanel(); }
      if (pr.done) {
        if (pr.status === 'failed' || pr.canceled) {
          S.running = null; clearPending(); run.phase = 'failed';
          run.error = mkErr({ error: pr.error || (pr.canceled ? '上次的按页面还原已取消' : '上次的按页面还原失败'), code: 'E_LEGACY_FAILED' }, 500);
          renderGo(); renderRunPanel(); refreshTasks(); return;
        }
        break;
      }
    } else {
      const hit = S.tasks.find((t) => (t.legacy && t.legacy.legacyId === run.jobId) || t.legacyId === run.jobId);
      if (hit) break;
      misses += 1;
      if (misses >= 3) {
        if (S.running === run) { S.running = null; clearPending(); toast('上次的按页面还原没有找到结果记录（可能服务重启或已取消），请重新选择文件', 4200); renderGo(); renderRunPanel(); }
        return;
      }
    }
    await sleep(900);
  }
  if (S.running !== run) return;
  S.running = null; clearPending(); renderGo();
  const taskId = await findLegacyTaskByJob(run.jobId);
  renderTaskList();
  if (taskId) { run.phase = 'done'; run.doneCount = 1; renderRunPanel(); try { await openTask(taskId, { fromConvert: true, thenEnhance: run.method === 'ai' }); } catch (e) {} await refreshTasks(); }
  else { run.phase = 'failed'; run.error = mkErr({ error: '上次的按页面还原结束了，但任务列表里没有找到结果；可点左侧任务列表查看，或重新选择文件。', code: 'E_TASK_SYNC' }, 404); renderRunPanel(); await refreshTasks(); }
}
async function restoreRoute() {
  // 0) 上次的本地转换还没结束/刚结束：按 jobId 续查进度（不重复提交）
  if (S.pending && S.pending.kind === 'local-legacy' && S.pending.jobId) {
    resumeLegacyPending(S.pending).catch(() => { clearPending(); });
    return;
  }
  // 1) 上次未完成的转换：已拿到 taskId 就直接回到结果工作区并继续等
  if (S.pending && S.pending.taskId) {
    const pid = S.pending.taskId;
    try {
      const d = await api('/api/tasks/' + encodeURIComponent(pid));
      toast('上次的转换已创建任务，正在打开结果…', 2800);
      const run = { method: S.pending.method || 'local', cid: S.pending.cid, t0: S.pending.startedAt || Date.now(), taskId: pid, jobIds: [], artifactIds: [], detail: d, error: null, phase: 'waiting', name: S.pending.name || '' };
      const arts = d.artifacts || [];
      const stillActive = arts.some((a) => ['queued', 'running'].includes(a.status));
      clearPending();
      await openTask(pid);
      if (stillActive) { /* 轮询已由 ensurePolling 接管 */ }
      return;
    } catch (e) { clearPending(); }
  } else if (S.pending) { clearPending(); }
  const saved = lsGet(LS_ROUTE, null);
  if (saved && PRIMARY_IDS.includes(saved.primary)) {
    S.router.state.primary = saved.primary;
    S.router.state.checkPanel = CHECK_PANELS.includes(saved.checkPanel) ? saved.checkPanel : null;
    if (saved.primary === 'check') { renderChrome(); enterCheck(S.router.state.checkPanel || 'checkup'); return; }
    if (saved.primary === 'ai') { renderChrome(); enterAiFresh(); return; }
    if (saved.taskId) {
      const exists = S.tasks.some((t) => t.id === saved.taskId);
      if (exists) { await openTaskFromList(saved.taskId); return; }
    }
    renderChrome(); renderFilePage(); return;
  }
  renderChrome(); renderFilePage();
}
function moveLegacyNodes() {
  try { const ck = E('m0CheckSlot'); const cv = E('checkupView'); if (ck && cv) ck.appendChild(cv); } catch (e) {}
  try { const sa = E('m0SceneSlot'); const sv = E('sceneView'); if (sa && sv) { sa.appendChild(sv); sv.hidden = true; } } catch (e) {}
  try { const ah = E('m0AiHost'); const ap = E('aiPanel'); if (ah && ap) { ah.appendChild(ap); ap.hidden = false; } } catch (e) {}
  try {
    const sec = E('m0ModelSec');
    if (sec) { const row = E('rowApi'); if (row) sec.appendChild(row); const apis = E('aiApis'); if (apis) sec.appendChild(apis); }
  } catch (e) {}
  try { const q = E('m0Pool'); if (q) q.remove(); } catch (e) {}
}
async function bootShell() {
  window.__M0_SHELL__ = true;
  document.body.classList.add('m0');
  buildFileDom(); buildAiDom(); buildCheckDom(); buildResultDom();
  // 产物切换只控制右边的 Axure 原型：把它放进右栏顶部控制区（右栏标题 → 产物 → 页面 → 内容）
  try { const _ab = E('m0ArtBar'), _rp = E('m0PaneRight'), _pg = E('m0PageBar'); if (_ab && _rp && _pg && _ab.parentElement !== _rp) _rp.insertBefore(_ab, _pg); } catch (e) {}
  moveLegacyNodes();
  // 旧全局钩子 → M0 路由
  window.__openWorkspace = (kind) => { if (S.leaveCheck) return; ourWorkspace(kind); };
  window.setWorkspace = window.__openWorkspace;
  window.refreshCheckupTasks = () => { refreshTasks(); };
  window.selectTask = (id) => openTaskFromList(id);
  window.openTask = (id) => openTaskFromList(id);
  window.renderTasks = () => renderTaskList();
  window.showCheckupLoadError = () => {};
  bindShell();
  try { if (typeof window.bind === 'function') window.bind(); } catch (e) { console.warn('[m0] legacy bind:', e && e.message); }
  try { if (typeof window.initUsageLifecycle === 'function') window.initUsageLifecycle(); } catch (e) {}
  const go = E('btnAiGo'); if (go) go.onclick = () => aiGenerate();
  window.__M0__ = { state: S, router, openTask, openTaskFromList, openPrimary, refreshTasks, setMethod, setRpVersion, renderResult, renderPageBar, setView, setArtifact, setPage, toggleAB, swapAB, openEnhPanel, emitDoc: (ev) => document.dispatchEvent(new Event(ev)), saveViews, refreshGo: renderGo, enterSceneTask, sceneHandoff, reopenScene, isSceneSnapTask, syncStage, toast };
  await refreshConfig();
  renderAiModelSelect();
  await refreshTasks();
  await restoreRoute();
  setInterval(() => {
    if (S.running) {
      const sec = Math.round((Date.now() - S.running.t0) / 1000);
      const c = E('m0RunClock'); if (c) c.textContent = '已等待 ' + sec + ' 秒';
      const a = E('m0AiClock'); if (a) a.textContent = '已等待 ' + sec + ' 秒';
    }
    if (S.poll.taskId && S.cur) updateBanner();
  }, 1000);
  setInterval(() => { if (S.tasksLoaded && !S.running && document.visibilityState !== 'hidden') refreshTasks(); }, 8000);
  window.__m0Ready = true;
}
// 结果图放大查看：事件委托（结果图会被反复重绘，委托可覆盖全部 .m0-shot img）
document.addEventListener('click', (e) => { const img = e.target && e.target.closest && e.target.closest('.m0-shot img'); if (img) openShotZoom(img); });
document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('.m0-shot img')) { e.preventDefault(); openShotZoom(e.target); }
});

// 原网页（sandbox 跨域）通过 postMessage 上报自身内容尺寸：用于把整页高度交给外层滚动
window.addEventListener('message', (ev) => {
  const d = ev.data; if (!d || d.__caiyeFrame !== 1) return;
  for (const [tid, en] of S.slots) {
    if (!en || !en.iframe || en.iframe.contentWindow !== ev.source) continue;
    const w = Math.min(6000, Math.max(320, Number(d.w) || 0)), h = Math.min(30000, Math.max(200, Number(d.h) || 0));
    if (!w || !h) break;
    const nw = Math.max(1440, w), nh = Math.max(900, h);
    if (en.docW !== nw || en.docH !== nh) {
      en.docW = nw; en.docH = nh;
      try { if (curTask() && curTask().id === tid) { applyZoom(); syncStage(); } } catch (e) {}
    }
    break;
  }
});
bootShell().catch((e) => { try { console.error('[m0] boot failed', e); toast('界面启动失败：' + (e && e.message || e), 6000); } catch (_) {} });

// 语言切换：L()/T() 直接生成的文案不经过词典还原，重绘这些区域（任务子文本、文件 chip、运行提示、结果页头/页码/结果图 alt 等）。
window.addEventListener('caiye:langchange', () => {
  try { renderTaskList(); } catch (e) {}
  try { const f = E('wsFile'); if (f && !f.hidden) renderFilePage(); } catch (e) {}
  try { if (S && S.cur) { renderHeadAB(); renderPageBar(); renderShots(); } } catch (e) {}
});

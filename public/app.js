'use strict';

/* ---------- 小工具 ---------- */
const $ = s => document.querySelector(s);
function httpStatusOf(text) {
  const m = String(text || '').match(/(?:服务商返回|HTTP|status)\s*[:：]?\s*(\d{3})/i);
  return m ? Number(m[1]) : 0;
}
// 模型/服务商接口报错 → 人话（不暴露原始 JSON / 英文堆栈）
function modelErrText(msg) {
  const raw = String(msg || '').split(/\n\s+at\s/)[0].split(/\r?\n/)[0].trim();
  if (!raw) return '';
  if (/Failed to fetch|Load failed|NetworkError|network error|fetch failed/i.test(raw)) return L('连不上服务地址（检查网络和接口地址是否正确）', 'Cannot reach the service address (check your network and API base URL)');
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|getaddrinfo|EAI_AGAIN/i.test(raw)) return L('连不上服务地址（检查网络和接口地址是否正确）', 'Cannot reach the service address (check your network and API base URL)');
  if (/timeout|Timed out|ETIMEDOUT|aborted|AbortError/i.test(raw)) return L('等得太久，服务没响应，稍后再试', 'Waited too long; the service did not respond. Try again later.');
  const code = httpStatusOf(raw);
  if (code === 401 || code === 403 || /invalid.*key|incorrect api key|unauthorized|invalid_api_key/i.test(raw)) return L('密钥不对或没有权限，去服务商控制台核对 API Key', 'The key is invalid or lacks permission; check the API key in your provider console');
  if (code === 404 || /model.*not.*found|does not exist|no such model|model_not_found/i.test(raw)) return L('接口地址或模型名不对，检查服务商、地址和模型名', 'Wrong API base URL or model name; check the provider, base URL and model name');
  if (code === 429) return L('请求太频繁或账户额度不足，稍后再试或检查服务商账户', 'Too many requests or insufficient quota; try again later or check your provider account');
  if (code === 402 || /insufficient|quota|balance/i.test(raw)) return L('账户额度不足，检查服务商余额或换一个服务商', 'Insufficient balance; check your provider balance or switch providers');
  if (code >= 500) return L('模型服务暂时出错，稍后再试', 'The model service had a temporary error; try again later');
  return '';
}
// 把接口原始报错翻成人话：不把英文/JSON 直接甩给用户，原始信息折叠在括号里
function friendly(msg) {
  // 带调用栈的错误只取第一行，不让堆栈出现在界面里
  const raw = String(msg || '').split(/\n\s+at\s/)[0].split(/\r?\n/)[0].trim();
  if (!raw) return L('出了点问题，重试一次试试', 'Something went wrong; try again');
  const isModelCtx = /服务商|模型|model|API\s*key|apikey|接口|base/i.test(raw);
  if (/^(?:TypeError:\s*)?(?:Failed to fetch|Load failed|NetworkError:?.*|network error|fetch failed)$/i.test(raw)) return L('连不上本地服务（可能刚断开或正在重启）', 'Cannot reach the local service (it may have just disconnected or be restarting)');
  const mtext = modelErrText(raw);
  if (mtext) return mtext;
  const pairs = [
    [/Failed to fetch|Load failed|NetworkError|network error|fetch failed/i, '连不上本地服务（可能刚断开或正在重启）', 'Cannot reach the local service (it may have just disconnected or be restarting)', false],
    [/EACCES|EPERM|EROFS|E_OUT_READONLY|E_PERM\b|permission denied|read-only file system|只读文件系统|没有写入权限/i, '这个位置没有写入权限，换个可写的目录，或在系统设置里允许访问文件', 'No write permission here; choose a writable folder or allow file access in System Settings', false],
    [/ENOSPC|no space left|磁盘空间/i, '磁盘空间不够了，清理一下再试', 'Not enough disk space; free some space and try again', false],
    [/timeout|Timed out|ETIMEDOUT/i, '等得太久，没等到结果', 'Waited too long; no result came back'],
    [/ENOTFOUND|getaddrinfo|ECONNREFUSED|ECONNRESET/i, '连不上服务', 'Cannot reach the service'],
    [/not found|ENOENT|不存在/i, '文件不在了', 'The file is gone'],
    [/rgba|E_NODE_TYPE|property|Invalid JSON/i, '转换时碰到不支持的写法', 'The page uses a construct the converter does not support'],
    [/Unsupported/i, '这个格式暂不支持', 'This format is not supported yet'],
    [/spawn|python/i, '转换引擎没启动起来', 'The conversion engine did not start'],
  ];
  for (const [re, zh, en, keepRaw] of pairs) if (re.test(raw)) return L(zh, en) + (keepRaw === false ? '' : L('（' + raw.slice(0, 80) + '）', ' (' + raw.slice(0, 80) + ')'));
  if (isModelCtx && /^[{[]/.test(raw.trim())) return L('模型服务返回了异常，请检查服务商、地址和模型名', 'The model service returned an error; check the provider, base URL and model name');
  if (/^[{[]/.test(raw.trim()) || /^[A-Za-z_]+Error/.test(raw.trim())) return L('转换没成功（' + raw.slice(0, 80) + '）', 'Conversion failed (' + raw.slice(0, 80) + ')');
  return raw.length > 100 ? raw.slice(0, 100) + '…' : raw;
}
const $s = sel => $(sel) || document.createElement('div');
function uiLang() { return (window.__i18n && window.__i18n.lang) || document.documentElement.getAttribute('lang') || 'zh-CN'; }
function isEnUi() { return uiLang() === 'en-US'; }
function T(s) { return (window.t && typeof window.t === 'function') ? window.t(s) : s; }
function L(zh, en) { return isEnUi() ? en : zh; }
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('on'), 2600);
}
function authHeaders() {
  return window.__CAIYE_TOKEN ? { 'X-Caiye-Token': window.__CAIYE_TOKEN } : {};
}
async function api(path, opt = {}) {
  const opts = { credentials: 'same-origin', ...opt };
  const h = new Headers(opt.headers || {});
  if (window.__CAIYE_TOKEN) h.set('X-Caiye-Token', window.__CAIYE_TOKEN);
  opts.headers = h;
  const r = await fetch(path, opts);
  const ct = r.headers.get('content-type') || '';
  const body = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) {
    const m = (body && body.error ? String(body.error) + (body.hint ? '。' + body.hint : '') : (typeof body === 'string' ? body : '')) || `HTTP ${r.status}`;
    const err = new Error(m);
    if (body && body.code) err.code = body.code;
    if (body && body.hint) err.hint = body.hint;
    throw err;
  }
  return body;
}
function post(path, data, opt) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data || {}),
    ...(opt || {})
  });
}

/* ---------- 匿名使用统计：页面可见性 → 活跃区间（不采集任何内容） ---------- */
function usageActive(action, reason, useBeacon) {
  try {
    const payload = { action, reason };
    if (useBeacon && navigator.sendBeacon) {
      // pagehide 时用 sendBeacon：同源 cookie（HttpOnly）自动带上，不阻塞卸载
      const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
      if (navigator.sendBeacon('/api/usage-active', blob)) return;
    }
    try {
      fetch('/api/usage-active', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(payload),
      }).catch(() => {});
    } catch (e) { /* 忽略：统计失败不影响使用 */ }
  } catch (e) { /* 忽略 */ }
}
function initUsageLifecycle() {
  try {
    if (document.visibilityState === 'visible') usageActive('start', 'visible');
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') usageActive('end', 'hidden');
      else usageActive('start', 'visible');
    });
    window.addEventListener('pagehide', () => usageActive('end', 'page_hidden', true));
    window.addEventListener('pageshow', (e) => {
      if (e && e.persisted && document.visibilityState === 'visible') usageActive('start', 'visible');
    });
    window.addEventListener('focus', () => usageActive('start', 'foreground'));
    window.addEventListener('blur', () => usageActive('end', 'other'));
  } catch (e) { /* 忽略 */ }
}

// 网络层抖动（Load failed / 连接被重置）自动重试；取消或业务错误不重试
async function postRetry(path, data, opt, tries = 2) {
  let lastErr = null;
  for (let i = 0; i <= tries; i++) {
    try { return await post(path, data, opt); }
    catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || e);
      const net = /Load failed|Failed to fetch|NetworkError|network|ECONN|reset|aborted/i.test(msg);
      if (!net || (opt && opt.signal && opt.signal.aborted) || e.canceled) throw e;
      if (i < tries) {
        try { toast('连接中断，正在重试（' + (i + 1) + '/' + tries + '）'); } catch (_) {}
        await new Promise(r => setTimeout(r, 1200 * (i + 1)));
      }
    }
  }
  throw lastErr;
}
// 把技术错误翻译成「一句人话 + 一条能做的事」
function explain(msg) {
  const m = String(msg || '');
  if (/上次没跑完/.test(m)) {
    return { title: '上次没跑完',
      text: '窗口被关了或者应用重启了，那次转换没有跑完。重新拖一次文件就行。',
      actions: ['tofile'] };
  }
  if (/Failed to fetch|Load failed|NetworkError|连不上本地服务|连不上服务/i.test(m)) {
    return { title: '连不上本地服务',
      text: '本地引擎刚断开，或者还在重启。稍等几秒再点「再试一次」；如果一直连不上，完全退出 裁页入画 再打开。',
      actions: ['retry', 'tofile'] };
  }
  if (/401|invalid.*key|api key.*(不对|无效|错误)|unauthorized/i.test(m)) {
    return { title: 'AI 的 Key 不对',
      text: '去设置里换一个 Key，或者先用「HTML 转原型」，那条路不花钱、也不用 Key。',
      actions: ['toset', 'tofile'] };
  }
  if (/EACCES|EPERM|EROFS|E_OUT_READONLY|E_PERM\b|permission denied|read-only file system|只读文件系统|没有写入权限|写入权限/i.test(m)) {
    return { title: '这个位置写不进去',
      text: '产物目录没有写入权限。到设置里换一个可写的目录，或在「系统设置 › 隐私与安全性 › 文件与文件夹」里允许裁页入画访问文件。',
      actions: ['toset', 'sysset', 'retry'] };
  }
  if (/只返回了思考过程|没有返回内容|returned.*no content/i.test(m)) {
    return { title: '模型这次没有输出页面',
      text: '它把额度花在了思考上，没腾出空间写页面（已自动加长额度重试过一次）。再点重试；还这样就去设置换一个模型，或把需求拆成单页。',
      actions: ['retry', 'edit', 'tofile'] };
  }
  if (/太长|截断|max_tokens|token/i.test(m)) {
    return { title: '这个页面太大了，一次写不完',
      text: '模型一次能写的内容有上限（已自动加长额度重试过一次）。把需求拆小：一次一页、少几个区块，成功率会高很多；也可以先用 HTML 转原型。',
      actions: ['retry-lite', 'tofile', 'edit'] };
  }
  if (/402|insufficient|balance|quota/i.test(m)) {
    return { title: 'AI 账户额度不够了',
      text: '先用「HTML 转原型」：把已经做好的网页拖进来，一样能出 Axure，不花钱。',
      actions: ['tofile', 'toset'] };
  }
  if (/timeout|ETIMEDOUT|timed out|abort/i.test(m)) {
    return { title: '等太久了，连接断了',
      text: '网络不稳或者服务在忙。可以再试一次；连着两次都断，就先用 HTML 那条路。',
      actions: ['retry', 'tofile'] };
  }
  if (/没有提取到可见元素|拆到东西|empty|几乎空/i.test(m)) {
    return { title: '这个页面里没拆到东西',
      text: '常见原因：内容是脚本运行时才生成的、整页套在 iframe 里、或者文件本身几乎是空的。换个页面或者换一个导出的 HTML。',
      actions: ['tofile'] };
  }
  if (/ENOENT|not found|找不到/i.test(m)) {
    return { title: '文件找不到了',
      text: '可能被移走或删了。重新拖一次那个 HTML 就行。',
      actions: ['tofile'] };
  }
  if (/Axure|rp 打不开|zip|损坏/i.test(m)) {
    return { title: '生成的原型文件有问题',
      text: '这一份在 Axure 里可能打不开。可以再转一次；如果连续两次都这样，把这条任务的名字告诉我。',
      actions: ['retry', 'tofile'] };
  }
  if (/5\d\d|ECONNREFUSED/i.test(m)) {
    return { title: '后台服务没响应',
      text: '可能是程序刚启动或者卡住了。退出重开一次这个 App。',
      actions: ['retry'] };
  }
  return { title: '这次没做成',
    text: m.length > 180 ? m.slice(0, 180) + '…' : (m || '原因不明，再试一次看看。'),
    actions: ['retry', 'tofile'] };
}
const ACT_LABEL = {
  'retry': '再试一次', 'retry-lite': '少写几个区块再试', 'tofile': '换成 HTML 转原型',
  'edit': '改一下需求', 'toset': '去设置', 'sysset': '打开系统设置'
};

function failAction(act, t) {
  if (act === 'retry' || act === 'retry-lite') {
    if (t.kind === 'prompt') { openAiPanel(); return; }
    // 持有源网页时直接重跑同一任务（SH-191：只读目录恢复权限后点「再试一次」应真的重转）
    if (t._html != null) {
      t.status = 'queued'; t.err = ''; t.stage = '排队中';
      saveTasks(); renderTasks();
      CUR = t.id;
      try { show('running'); renderRun(t); } catch (e) {}
      runQueue();
      return;
    }
    // 源网页不在内存里：尝试从服务端取回；取不到就请用户重新选文件
    if (t.htmlName) {
      fetch('/api/html?name=' + encodeURIComponent(t.htmlName), { headers: authHeaders() })
        .then(r => r.ok ? r.text() : null).then(html => {
          if (html != null && html !== '') {
            t._html = html; t.status = 'queued'; t.err = ''; t.stage = '排队中';
            saveTasks(); renderTasks(); CUR = t.id;
            try { show('running'); renderRun(t); } catch (e) {}
            runQueue();
          } else { toast('源网页已不在了，请重新选择这个文件再试一次'); openFilePicker(); }
        }).catch(() => { toast('请重新选择这个文件再试一次'); openFilePicker(); });
      return;
    }
    toast('请重新选择这个文件再试一次'); openFilePicker(); return;
  }
  if (act === 'tofile') { openFilePicker(); return; }
  if (act === 'edit') { openAiPanel(); return; }
  if (act === 'toset') { openSet(); return; }
  if (act === 'sysset') { openSystemSettings(); return; }
}

/* ---------- 状态 ---------- */
let CFG = {};
let TASKS = [];        // {id,kind,title,status,htmlName,rpName,preview,pages,nodes,seconds,err,time,file}
let CUR = null;        // 当前选中任务 id
let VIEW = 'cmp';  // preview | cmp | src
let MODE = 'html';
let NEWHT = 'file';
let WS = 'file';   // file | ai | checkup | spec
let CK_OPEN_TOKEN = 0;   // 打开体检记录的异步令牌：用户切走 / 再点一条时，旧请求的回填作废
let CK_TASKS = [];
let CK_CUR = null;
let TASK_FILTER = 'all';
let QUEUE = [];
let RUNNING = false;
let _unloading = false;
try {
  window.addEventListener('pagehide', () => { _unloading = true; });
  window.addEventListener('beforeunload', () => { _unloading = true; });
} catch (e) {}

const LS_KEY = 'cyrh.tasks.v1';
const PERSIST = ['id','kind','title','status','htmlName','rpName','rpSize','previewName','pages','nodes','seconds','err','time','stage','prompt','versions','rpVersionUsed','rpWarning','genWarnings','legacyFail','onServer'];
function saveTasks() {
  try {
    const slim = TASKS.slice(0, 120).map(t => {
      const o = {};
      PERSIST.forEach(k => { if (t[k] !== undefined) o[k] = t[k]; });
      return o;
    });
    localStorage.setItem(LS_KEY, JSON.stringify(slim));
  } catch (e) { /* 忽略 */ }
}
function loadTasks() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) TASKS = JSON.parse(raw) || [];
  } catch (e) { TASKS = []; }
  // 上次没跑完的，标成中断
  if (TASKS.length) { CUR = TASKS[0].id; }
  TASKS.forEach(t => {
    if (t.status === 'running' || t.status === 'queued') {
      t.status = 'failed';
      t.err = '上次没跑完（窗口被关了）。重新拖一次文件就行。';
    }
  });
  // 同一次生成可能同时留下客户端行与历史补行：同产物只保留最新一条
  const seenRp = new Map();
  TASKS = TASKS.filter(t => {
    const k = (t.status === 'done' && t.rpName) ? ((t.kind || '') + '|' + t.rpName) : null;
    if (!k) return true;
    const prev = seenRp.get(k);
    if (!prev) { seenRp.set(k, t); return true; }
    if ((t.time || 0) > (prev.time || 0)) { seenRp.set(k, t); return false; }
    return false;
  });
  if (!TASKS.some(t => t.id === CUR)) CUR = TASKS[0] ? TASKS[0].id : null;
  saveTasks();
}

/* ---------- 视图切换 ---------- */
/* ---------- 深浅色主题 ---------- */
function applyTheme(pref) {
  const root = document.documentElement;
  const dark = pref === 'dark' || (pref === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  if (dark) root.setAttribute('data-theme', 'dark');
  else root.removeAttribute('data-theme');
  root.setAttribute('data-theme-pref', pref);
  try { localStorage.setItem('cyrh.theme', pref); } catch (e) {}
  const b = $('#btnTheme');
  if (b) b.title = dark ? '现在是深色，点一下换浅色' : '现在是浅色，点一下换深色';
  // Windows 外壳把原生窗口按钮叠在应用顶栏上，标题栏配色要跟着页面主题走。
  try {
    const nh = window.webkit && window.webkit.messageHandlers;
    if (nh && nh.themeChanged && typeof nh.themeChanged.postMessage === 'function') {
      nh.themeChanged.postMessage(dark ? 'dark' : 'light');
    }
  } catch (e) {}
}
function toggleTheme() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  applyTheme(isDark ? 'light' : 'dark');
}

function show(name) {
  const aiP = $('#aiPanel'), doneP = $('#done'), runP = $s('#run'), emptyP = $s('#empty');
  const ntw = $('#newTabs-wrap');
  const ckP = $('#checkupView');
  const scP = $('#sceneView');
  // 顶部模式标签常驻；历史任务/运行中的任务类型已经固定，标签置灰不可切换
  if (ntw) {
    ntw.hidden = false;
    const nt = $('#newTabs');
    if (nt) {
      const locked = !!(CUR || CK_CUR);
      [...nt.querySelectorAll('button[data-nt]')].forEach(b => {
        const active = b.classList.contains('on');
        const dis = locked && !active;
        b.disabled = dis;
        b.classList.toggle('locked', dis);
        b.title = locked
          ? (active ? '当前任务类型' : '当前任务类型已固定，点「新建」可以新建其他类型')
          : '';
      });
    }
  }
  if (ckP) ckP.hidden = name !== 'checkup';
  if (scP) scP.hidden = name !== 'scene';
  if (name === 'scene') {
    if (aiP) aiP.hidden = true;
    if (doneP) doneP.hidden = true;
    if (runP) runP.hidden = true;
    if (emptyP) emptyP.hidden = true;
    const qP = $('#queued');
    if (qP) qP.style.display = 'none';
    return;
  }
  if (name === 'checkup') {
    if (aiP) aiP.hidden = true;
    if (doneP) doneP.hidden = true;
    if (runP) runP.hidden = true;
    if (emptyP) emptyP.hidden = true;
    const qP = $('#queued');
    if (qP) qP.style.display = 'none';
    return;
  }
  if (aiP) aiP.hidden = name !== 'ai';
  if (name === 'ai') {
    if (doneP) doneP.hidden = true;
    if (runP) runP.hidden = true;
    if (emptyP) emptyP.hidden = true;
    return;
  }
  ['empty', 'queued', 'running', 'done', 'failed'].forEach(id => {
    const el = $('#' + id);
    if (!el) return;
    // hidden 属性优先于 style.display（CSS 里有 [hidden]{display:none!important}），
    // 从 AI 面板切回来时若不清掉它，#empty 永远不显示 —— 这就是「tab 切回没反应」。
    el.hidden = false;
    if (id === 'queued') el.style.display = name === 'queued' ? 'flex' : 'none';
    else if (id === 'running') el.classList.toggle('on', name === 'running');
    else if (id === 'done') el.classList.toggle('on', name === 'done');
    else el.style.display = name === id ? 'flex' : 'none';
  });
}

function syncTabs(kind) {
  const nt = $('#newTabs');
  if (nt) [...nt.querySelectorAll('button[data-nt]')].forEach(x => x.classList.toggle('on', x.dataset.nt === kind));
}

function closeNewMenu() {
  const m = $('#newMenu');
  if (m) m.hidden = true;
  const b = $('#btnNewTask');
  if (b) b.setAttribute('aria-expanded', 'false');
}

function setWorkspace(kind) {
  // 设置页正显示时，任何切走主区域的入口（左侧新建、顶部模式 Tab 等）都先按「取消」语义离开：
  // 有未保存改动先确认，用户拒绝则留在设置页；离开后再继续原来的切换。
  if (SET_OPEN) {
    const _c = $s('#btnSetCancel');
    if (_c) _c.click();
    if (SET_OPEN) return false;
  }
  if (kind === 'aiassist') kind = 'scene'; // 旧版本缓存里的 AI 辅助页已并入场景快照
  kind = ['file', 'ai', 'checkup', 'spec', 'scene'].includes(kind) ? kind : 'file';
  CK_OPEN_TOKEN++;
  closeNewMenu();
  if (window.SceneUI) { try { window.SceneUI.leave(); } catch (e) {} }
  if (kind === 'scene') {
    if (window.CheckupUI) { try { window.CheckupUI.leave(); } catch (e) {} }
    WS = kind; CUR = null; CK_CUR = null;
    try { localStorage.setItem('cyrh.ws.v1', kind); } catch (e) {}
    try { localStorage.removeItem('cyrh.ckcur.v1'); } catch (e) {}
    show(kind); syncTabs(kind); renderTasks();
    if (window.SceneUI) window.SceneUI.enter(kind);
    return;
  }
  if (kind === 'file') {
    WS = 'file'; CUR = null; CK_CUR = null;
    try { localStorage.setItem('cyrh.ws.v1', 'file'); } catch (e) {}
    try { localStorage.removeItem('cyrh.ckcur.v1'); } catch (e) {}
    if (window.CheckupUI) window.CheckupUI.leave();
    show('empty'); syncTabs('file'); renderTasks();
    return;
  }
  if (kind === 'ai') {
    if (window.CheckupUI) window.CheckupUI.leave();
    openAiPanel();
    return;
  }
  if (!window.CheckupUI) {
    // checkup.js 没加载出来（404 / 脚本报错）：给出可操作的重试入口，不留白屏
    showCheckupLoadError(kind);
    return;
  }
  if (window.CheckupUI) {
    const ok = window.CheckupUI.enter(kind);
    if (ok === false) {
      const m = (window.CheckupUI.getMode && window.CheckupUI.getMode()) || WS;
      WS = m === 'spec' ? 'spec' : (m === 'checkup' ? 'checkup' : WS);
      try { localStorage.setItem('cyrh.ws.v1', WS); } catch (e) {}
      if (WS === 'checkup' || WS === 'spec') { show('checkup'); syncTabs(WS); }
      return;
    }
  }
  WS = kind; CUR = null; CK_CUR = null;
  try { localStorage.setItem('cyrh.ws.v1', kind); } catch (e) {}
  show('checkup'); syncTabs(kind); renderTasks();
}
window.__openWorkspace = setWorkspace;
window.setWorkspace = setWorkspace;

// 体检功能加载失败时的兜底屏（checkup.js 404 / 语法错误 / 被拦截）
function showCheckupLoadError(kind) {
  kind = kind === 'spec' ? 'spec' : 'checkup';
  WS = kind; CUR = null;
  show('checkup'); syncTabs(kind);
  const host = $('#checkupView');
  if (!host) { toast('体检功能没加载出来，请重启应用再试'); return; }
  let el = document.getElementById('ckLoadErr');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ckLoadErr';
    host.appendChild(el);
  }
  el.hidden = false;
  const en = isEnUi();
  el.innerHTML = '<div style="padding:48px 24px;text-align:center;line-height:1.9">'
    + '<div style="font-size:15px;font-weight:600;color:var(--ink);margin-bottom:8px">'
    + (en ? 'Checkup module did not load' : '体检功能没加载出来') + '</div>'
    + '<div style="font-size:12.5px;color:var(--muted);margin-bottom:16px">'
    + (en ? 'The local service may have just restarted, or this build is missing a file. Retry loading below.'
          : '可能是本地服务刚重启，或者安装包缺了文件。点下面重新加载；还不行就退出重开应用。')
    + '</div>'
    + '<button id="ckLoadRetry" class="btn2 pri" type="button" style="height:32px;padding:0 20px">'
    + (en ? 'Reload checkup' : '重新加载体检功能') + '</button></div>';
  const btn = el.querySelector('#ckLoadRetry');
  if (btn) btn.onclick = () => reloadCheckupScripts(kind, btn);
}
function reloadCheckupScripts(kind, btn) {
  if (btn) { btn.disabled = true; btn.textContent = isEnUi() ? 'Loading…' : '加载中…'; }
  const load = (src, id) => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.id = id; s.src = src + '?r=' + Date.now();
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('load failed'));
    document.head.appendChild(s);
  });
  Promise.resolve()
    .then(() => window.CKZip ? null : load('/static/checkup-zip.js', 'ckZipScript2'))
    .then(() => load('/static/checkup.js', 'ckScript2'))
    .then(() => {
      if (!window.CheckupUI) throw new Error('still missing');
      const el = document.getElementById('ckLoadErr'); if (el) el.hidden = true;
      const ok = window.CheckupUI.enter(kind);
      if (ok !== false) { WS = kind; try { localStorage.setItem('cyrh.ws.v1', kind); } catch (e) {} show('checkup'); syncTabs(kind); }
    })
    .catch(() => {
      if (btn) { btn.disabled = false; btn.textContent = isEnUi() ? 'Reload checkup' : '重新加载体检功能'; }
      toast(isEnUi() ? 'Still unable to load. Restart the app and try again.' : '还是没加载出来，请退出重开应用');
    });
}

/* ---------- 任务列表 ---------- */
// 任务状态的唯一出口：界面任何地方都不许自己拼状态词
function statusText(t) {
  if (!t) return '';
  if (t.status === 'queued') return '排队中';
  if (t.status === 'running') return t.stage || '转换中';
  if (t.status === 'canceled') return '已取消';
  if (t.status === 'failed') return '失败';
  if (t.status === 'done') return t.rpName ? (t.seconds ? t.seconds + 's' : '完成') : '待转原型';
  return t.status;
}
function statusCls(t) {
  if (!t) return '';
  if (t.status === 'done') return t.rpName ? 'ok' : 'wait';
  if (t.status === 'failed' || t.status === 'canceled') return 'err';
  return 'run';
}

// 把「正在跑几个」告诉原生外壳：关窗口前它要靠这个数拦一下
function syncRunningToShell() {
  try {
    const n = TASKS.filter(t => ['queued', 'running'].includes(t.status)).length
      + ((window.CheckupUI && window.CheckupUI.isRunning && window.CheckupUI.isRunning()) ? 1 : 0);
    const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.taskState;
    if (h) h.postMessage({ running: n });
  } catch (e) {}
}

function fmtTaskTime(v) {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function taskTimeMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return isNaN(t) ? (Number(v) || 0) : t;
}

function refreshCheckupTasks() {
  return api('/api/checkup/history?page=1&size=100').then(r => {
    CK_TASKS = ((r && r.items) || []).map(it => {
      const id = it.id || it.jobId || '';
      const mode = it.mode || (it.inputKind === 'spec' ? 'spec' : 'checkup');
      const stats = it.stats || it.summary || {};
      const sc = it.specCompare || it.spec || null;
      return {
        isCheckup: true, id: 'ck:' + id, cid: id, mode: mode === 'spec' ? 'spec' : 'checkup',
        title: it.title || it.name || it.fileName || it.projectName || it.dirName || '未命名项目',
        status: 'done', time: taskTimeMs(it.generatedAt || it.createdAt || it.finishedAt || it.time),
        issues: (mode === 'spec') ? null : (stats.total != null ? stats.total : it.total),
        specFail: sc && sc.fail != null ? sc.fail : it.specFail
      };
    });
    // 正在跑的体检/规范：放进任务列表，切到别的页面也能看到它还在跑
    try {
      const run = window.CheckupUI && window.CheckupUI.getRunning && window.CheckupUI.getRunning();
      if (run && run.id) {
        CK_TASKS = CK_TASKS.filter(t => t.cid !== run.id);
        CK_TASKS.unshift({
          isCheckup: true, id: 'ck:' + run.id, cid: run.id,
          mode: run.mode === 'spec' ? 'spec' : 'checkup',
          title: run.title || '', status: 'running', running: true,
          stage: run.stage || '', detail: run.detail || '',
          elapsedMs: run.elapsedMs || 0, done: run.done || 0, total: run.total || 0,
          time: Date.now()
        });
      }
    } catch (e) {}
    try { renderTasks(); } catch (e) {}
  }).catch(() => {});
}
window.refreshCheckupTasks = refreshCheckupTasks;

function renderTaskFilters() {
  const box = $('#taskFilters');
  if (!box) return;
  const opts = [
    ['all', '全部'], ['file', '网页'], ['ai', 'AI'], ['checkup', '体检'], ['spec', '规范']
  ];
  box.innerHTML = opts.map(([k, label]) =>
    `<button type="button" data-fk="${k}" class="${TASK_FILTER === k ? 'on' : ''}">${esc(T(label))}</button>`
  ).join('');
  $$('#taskFilters button').forEach(b => b.onclick = () => {
    TASK_FILTER = b.dataset.fk || 'all';
    renderTasks();
  });
}

function renderTasks() {
  syncRunningToShell();
  const box = $('#taskList');
  if (!box) return;
  renderTaskFilters();
  const all = [
    ...TASKS.map(t => Object.assign({}, t, { _ws: (t.kind === 'prompt' ? 'ai' : 'file') })),
    ...CK_TASKS.map(t => Object.assign({}, t, { _ws: t.mode || 'checkup' }))
  ].sort((a, b) => taskTimeMs(b.time) - taskTimeMs(a.time));
  const n = all.length;
  const cnt = $('#taskCnt');
  const kw = (($('#taskQ') || {}).value || '').trim().toLowerCase();
  const list = all.filter(t => {
    if (TASK_FILTER !== 'all' && t._ws !== TASK_FILTER) return false;
    if (!kw) return true;
    const lbl = t.isCheckup ? (t.mode === 'spec' ? '提炼设计规范' : '原型体检') : (t.kind === 'prompt' ? 'AI 起草' : '网页转原型');
    return ((t.title || '') + ' ' + lbl).toLowerCase().includes(kw);
  });
  // 计数跟着类型筛选走（CORE-089：选 AI/体检/规范显示筛选后数量）；
  // 搜索只过滤展示行，不改计数与任务数据（CORE-085：搜无匹配时计数不变）
  if (cnt) cnt.textContent = String(all.filter(t => TASK_FILTER === 'all' || t._ws === TASK_FILTER).length);
  if (!n) {
    box.innerHTML = '<div style="padding:16px 10px;font-size:11.5px;color:var(--faint);line-height:1.7">' + esc(T('还没有任务。')) + '<br>' + esc(T('从「新建」或顶部标签开始：转网页、AI 起草、原型体检、提炼设计规范。')) + '</div>';
    return;
  }
  if (!list.length) {
    box.innerHTML = '<div style="padding:16px 10px;font-size:11.5px;color:var(--faint)">' + esc(T('没有匹配的任务')) + '</div>';
    return;
  }
  box.innerHTML = list.map(t => {
    if (t.isCheckup) {
      const badge = t.mode === 'spec' ? '规范' : '体检';
      let meta = t.mode === 'spec' ? '提炼设计规范' : '原型体检';
      if (t.running) {
        meta = T(t.mode === 'spec' ? '规范提炼中' : '体检运行中');
        if (t.stage) meta += ' · ' + t.stage;
        if (t.detail) meta += ' · ' + t.detail;
        else if (t.total) meta += ' · ' + (t.done || 0) + '/' + t.total;
      } else {
        if (t.issues != null) meta += ' · 问题 ' + t.issues;
        if (t.specFail != null) meta += ' · 规范不符合 ' + t.specFail;
      }
      const ckOn = (t.running && WS === t.mode && !document.getElementById('checkupView')?.hidden) || (!t.running && CK_CUR && t.cid === CK_CUR);
      return `<div class="task${ckOn ? ' on' : ''}" data-ck="${esc(t.cid)}" data-mode="${esc(t.mode)}" data-running="${t.running ? '1' : ''}">
        <div class="t-t"><span class="t-k ${t.mode === 'spec' ? 'spec' : 'ck'}">${esc(T(badge))}</span><span data-no-i18n title="${esc(t.title || '')}">${esc(t.title || T('未命名'))}</span></div>
        <div class="t-m"><i class="t-dot ${t.running ? 'run' : 'ok'}"></i><span>${esc(meta)}</span><span class="t-time">${fmtTaskTime(t.time)}</span>${t.running ? '' : `<button class="t-x" data-delck="${esc(t.cid)}" data-delmode="${esc(t.mode)}" title="${esc(T('删除这条记录'))}">${esc(T('删除'))}</button>`}</div>
      </div>`;
    }
    const cls = statusCls(t);
    const meta = statusText(t);
    const live = t.status === 'running' || t.status === 'queued';
    return `<div class="task${!CK_CUR && t.id === CUR ? ' on' : ''}" data-id="${esc(t.id)}">
      <div class="t-t"><span class="t-k ${t.kind === 'prompt' ? 'ai' : 'html'}">${t.kind === 'prompt' ? 'AI' : 'HTML'}</span><span data-no-i18n title="${esc(t.title || '')}">${esc(t.title || T('未命名'))}</span></div>
      <div class="t-m"><i class="t-dot ${cls}"></i><span>${esc(T(meta))}</span><span class="t-time">${fmtTaskTime(t.time)}</span>${live
        ? `<button class="t-x" data-cancel="${esc(t.id)}" title="${esc(T('停掉这个任务'))}">${esc(T('取消'))}</button>`
        : `<button class="t-x t-del" data-del="${esc(t.id)}" title="${esc(T('删除这条记录'))}">${esc(T('删除'))}</button>`}</div>
    </div>`;
  }).join('');
  $$('#taskList .task[data-id]').forEach(el => el.onclick = () => selectTask(el.dataset.id));
  $$('#taskList .task[data-ck]').forEach(el => el.onclick = () => openCheckupTask(el.dataset.ck, el.dataset.mode));
  $$('#taskList .t-x').forEach(b => b.onclick = e => {
    e.stopPropagation();
    if (b.dataset.del) { deleteTask(b.dataset.del); return; }
    if (b.dataset.delck) { deleteCheckupTask(b.dataset.delck, b.dataset.delmode); return; }
    cancelTask(b.dataset.cancel);
  });
}

async function deleteTask(id) {
  const t = TASKS.find(x => x.id === id);
  if (!t) return;
  if (t.status === 'running' || t.status === 'queued') { toast('任务还在跑，先取消再删除'); return; }
  if (!confirm(isEnUi() ? 'Delete this record? Only the list entry is removed; exported files on disk are kept.' : '删除这条记录？只从列表移除，已经导出的文件不会被删。')) return;
  TASKS = TASKS.filter(x => x.id !== id);
  if (CUR === id) { CUR = TASKS[0] ? TASKS[0].id : null; }
  saveTasks();
  try { renderTasks(); } catch (e) {}
  try {
    await post('/api/history/delete', { id });
  } catch (e) { /* 服务端没有这条也能删本地 */ }
  if (CUR) { try { selectTask(CUR); } catch (e) {} } else { if (window.CheckupUI) window.CheckupUI.leave(); show('empty'); }
  toast(isEnUi() ? 'Record deleted' : '已删除这条记录');
}
async function deleteCheckupTask(cid, mode) {
  if (!cid) return;
  const en = isEnUi();
  if (!confirm(en ? 'Delete this checkup record? Only the list entry is removed; exported files on disk are kept.' : '删除这条体检记录？只从列表移除，已经导出的文件不会被删。')) return;
  CK_TASKS = CK_TASKS.filter(x => x.cid !== cid);
  if (CK_CUR === cid) CK_CUR = null;
  try { renderTasks(); } catch (e) {}
  try { await post('/api/checkup/history/delete', { id: cid }); }
  catch (e) { /* 服务端没有也能删本地 */ }
  try { if (window.refreshCheckupTasks) window.refreshCheckupTasks(); } catch (e) {}
  if (window.CheckupUI && window.CheckupUI.forget && CK_CUR === null) { try { window.CheckupUI.forget(cid); } catch (e) {} }
  toast(en ? 'Record deleted' : '已删除这条记录');
}

function openCheckupTask(id, mode) {
  if (!id || !window.CheckupUI) return;
  mode = mode === 'spec' ? 'spec' : 'checkup';
  // 还在跑的那条：切回进度页即可，不要拿一个还没落盘的结果去 openItem
  try {
    const rr = window.CheckupUI.getRunning && window.CheckupUI.getRunning();
    if (rr && rr.id === id) {
      CK_CUR = null; CUR = null; WS = rr.mode === 'spec' ? 'spec' : 'checkup';
      try { localStorage.setItem('cyrh.ws.v1', WS); localStorage.removeItem('cyrh.ckcur.v1'); } catch (e0) {}
      closeNewMenu();
      if (window.CheckupUI.enter) window.CheckupUI.enter(WS);
      show('checkup'); syncTabs(WS); renderTasks();
      return;
    }
  } catch (e) {}
  const token = ++CK_OPEN_TOKEN;
  Promise.resolve(window.CheckupUI.openItem(id, mode)).then(ok => {
    if (!ok || token !== CK_OPEN_TOKEN) return;
    CK_CUR = id; CUR = null; WS = mode;
    try { localStorage.setItem('cyrh.ws.v1', mode); } catch (e) {}
    try { localStorage.setItem('cyrh.ckcur.v1', JSON.stringify({ id, mode })); } catch (e) {}
    closeNewMenu();
    if (window.CheckupUI.enter) window.CheckupUI.enter(mode);
    show('checkup'); syncTabs(mode); renderTasks();
  }).catch(e => toast(friendly(e && e.message)));
}

function selectTask(id) {
  CK_OPEN_TOKEN++;
  CUR = id;
  CK_CUR = null;
  try { localStorage.removeItem('cyrh.ckcur.v1'); } catch (e) {}
  WS = 'file';
  renderTasks();
  const t = TASKS.find(x => x.id === id);
  if (!t) { show('empty'); return; }
  WS = t.kind === 'prompt' ? 'ai' : 'file';
  try { localStorage.setItem('cyrh.ws.v1', WS); } catch (e) {}
  syncTabs(WS);
  closeNewMenu();
  if (window.CheckupUI) window.CheckupUI.leave();
  // 记住当前打开的任务：刷新/切回窗口后回到同一个，而不是跳回最新一条
  try { localStorage.setItem('cyrh.cur.v1', id); } catch (e) {}
  // 结果页：当前任务的 Axure 格式（9/11），点另一个就直接按那个格式重转
  const _ds0 = $s('#doneSeg');
  if (_ds0) {
    _ds0.hidden = false;
    // 版本降级要当场看见：选了 11 但页面含表单控件时后端按 9 出稿，不能只在折叠说明里提一句
    let _dgd = document.getElementById('doneSegDegraded');
    if (t.rpWarning) {
      if (!_dgd) {
        _dgd = document.createElement('span');
        _dgd.id = 'doneSegDegraded';
        _dgd.style.cssText = 'color:#C00000;font-weight:600;font-size:12px;margin:0 8px 0 4px;white-space:nowrap';
        _ds0.parentNode.insertBefore(_dgd, _ds0);
      }
      _dgd.textContent = t.rpWarning || '已按 Axure 9 生成';
      _dgd.title = t.rpWarning;
      _dgd.hidden = false;
    } else if (_dgd) _dgd.hidden = true;
    const _curV = String(Number(t.rpVersionUsed) === 11 ? 11 : 9);
    [..._ds0.children].forEach(b => {
      b.classList.toggle('on', b.dataset.rp === _curV);
      b.onclick = () => {
        const v = Number(b.dataset.rp) === 11 ? 11 : 9;
        if (String(v) === _curV) return;
        if (!t.htmlName) { toast('这条记录没有源网页，不能重转'); return; }
        const nt0 = $s('#notes');
        if (nt0) { nt0.className = ''; nt0.hidden = false; nt0.textContent = L('正在按 Axure ' + v + ' 重新生成，大约 30 秒…', 'Regenerating with Axure ' + v + '; about 30 seconds…'); }
        [..._ds0.children].forEach(x => { x.disabled = true; });
        toast(L('正在按 Axure ' + v + ' 重新生成…', 'Regenerating with Axure ' + v + '…'));
        Promise.resolve(buildNow(t, v)).finally(() => { [..._ds0.children].forEach(x => { x.disabled = false; }); });
      };
    });
  }
  // 按钮入口按任务类型同步：AI 任务才有「改文案重新生成」，本地转换没有这个入口
  const _rg0 = $s('#btnRegen');
  if (_rg0) {
    _rg0.style.display = t.kind === 'prompt' ? '' : 'none';
    _rg0.textContent = '改文案重新生成';
  }
  const _lv0 = $s('#btnLive');
  if (_lv0) {
    const okLive = !!(t.livePage && t.livePage.indexPath);
    _lv0.hidden = !okLive;
    _lv0.textContent = isEnUi() ? 'Open live original' : '体验完整交互';
  }
  if (t.status === 'queued') { show('queued'); renderQueued(t); return; }
  if (t.status === 'running') { show('running'); renderRun(t); return; }
  if (t.status === 'canceled') {
    $('#errTitle').textContent = '已经停下来了';
    $('#errMsg').textContent = '这个任务被你取消了，没有生成产物。要的话重新拖一次文件就行。';
    $('#errActs').innerHTML = '<button class="btn2 pri" data-act="pick">重新选一个网页</button>';
    $('#errActs').querySelectorAll('button').forEach(b => { b.onclick = () => openFilePicker(); });
    show('failed');
    return;
  }
  if (t.status === 'done' && t.rpWarning) {
    try {
      const nt = $s('#notes');
      if (nt) { nt.className = 'warn'; nt.textContent = t.rpWarning || '已按 Axure 9 生成'; nt.title = t.rpWarning; nt.hidden = false; }
    } catch (e) {}
  }
  if (t.status === 'failed') {
    // AI 任务：网页已经生成、只是转原型失败时，不把用户踢回输入框——
    // 留在右侧结果区，告诉能做什么（重试 / 先看网页 / 改文案重来）
    if (t.kind === 'prompt' && t.htmlName) {
      const ex = explain(t.err);
      $('#errTitle').textContent = '网页已生成，转原型没成功';
      $('#errMsg').textContent = (ex.text || '转换时出了个错') + '。网页可以直接打开看，也可以重试转原型，不用重写需求。';
      $('#errActs').innerHTML = '<button class="btn2 pri" data-act="rebuild">重试转原型</button>'
        + '<button class="btn2" data-act="seehtml">先看网页</button>'
        + '<button class="btn2" data-act="regen">改文案重新生成</button>';
      const _fw = $s('#failPrevWrap'); const _fp = $s('#failPrev');
      if (_fw && _fp) {
        // 网页已经生成出来了：失败页也要能把网页摆出来看，而不是留白
        _fp.src = '/api/html?name=' + encodeURIComponent(t.htmlName) + '&r=' + Date.now();
        _fw.hidden = false;
      }
      $('#errActs').querySelectorAll('button').forEach(b => {
        b.onclick = () => {
          const a = b.dataset.act;
          if (a === 'rebuild') rebuildAiFromHtml(t);
          else if (a === 'seehtml') post('/api/open-html', { file: t.htmlName }).catch(() => toast('打不开网页'));
          else if (a === 'regen') {
            openAiPanel(); const ta = $('#ta');
            const _p = t.prompt || (t.source && t.source !== '网页文件' ? t.source : '') || '';
            // 先覆盖成该任务的原文案（输入框里有残留内容也覆盖，避免拿上一个任务的文案去生成）
            if (ta && _p) ta.value = _p;
            if (ta && !_p && t.title) {
              // 旧任务/历史任务没存完整文案：用标题兜底，别让输入框空着
              ta.value = t.title;
              toast('这条任务没存完整文案，已用标题填回，可补充后生成');
            } else {
              toast('已填回原来那句需求，改完点「生成」就行');
            }
            // 再从本地历史里取一次（更准确），取到就覆盖
            try {
              fetch('/api/history?id=' + encodeURIComponent(t.id), { headers: authHeaders() }).then(r => r.json()).then(d => {
                const it = (d.items || [])[0];
                if (it && it.prompt && ta) ta.value = it.prompt;
              }).catch(() => {});
            } catch (e) {}
          }
        };
      });
      show('failed');
      return;
    }
    if (t.kind === 'prompt') {
      // 网页都没生成出来：也留在右侧结果区，给「重试生成 / 改文案重新生成」，
      // 不要把人直接甩回输入框（用户 2026-12-09 明确要求失败提示放右侧）
      const ex = explain(t.err);
      $('#errTitle').textContent = '这次没生成成功';
      $('#errMsg').textContent = (ex.text || t.err || '原因不明') + '。可以重试，或者改一下文案重新生成。';
      $('#errActs').innerHTML = '<button class="btn2 pri" data-act="rebuild">重试生成</button>'
        + '<button class="btn2" data-act="regen">改文案重新生成</button>'
        + '<button class="btn2" data-act="model">换模型</button>';
      $('#errActs').querySelectorAll('button').forEach(b => {
        b.onclick = () => {
          if (b.dataset.act === 'rebuild') rebuildAiFromPrompt(t);
          else if (b.dataset.act === 'model') openSet();
          else {
            openAiPanel(); const ta = $('#ta');
            if (ta && t.prompt) ta.value = t.prompt;
            toast('已填回原来那句需求，改完点「生成」就行');
          }
        };
      });
      show('failed');
      return;
    }
    { const _fw = $s('#failPrevWrap'); const _fp = $s('#failPrev'); if (_fw) _fw.hidden = true; if (_fp) _fp.removeAttribute('src'); }
    const ex = explain(t.err);
    $('#errTitle').textContent = ex.title;
    $('#errMsg').textContent = ex.text;
    $('#errActs').innerHTML = ex.actions.map(a =>
      `<button class="btn2${a === 'retry' || a === 'retry-lite' ? ' pri' : ''}" data-act="${a}">${ACT_LABEL[a]}</button>`
    ).join('');
    $('#errActs').querySelectorAll('button').forEach(b => {
      b.onclick = () => failAction(b.dataset.act, t);
    });
    show('failed');
    return;
  }
  // 兜底：任何一步出错都不许留一块白屏，必须给出能操作的东西
  Promise.resolve()
    .then(() => renderDone(t))
    .catch(e => {
      console.error('[renderDone]', e);
      const _s = sel => $(sel) || document.createElement('div');
      _s('#errTitle').textContent = '这条记录打不开了';
      _s('#errMsg').textContent = (e && e.message ? e.message : '渲染时出了个错') + '。可以重转一次，或者换一个网页。';
      _s('#errActs').innerHTML = '<button class="btn2 pri" data-act="rebuild">重转一次</button><button class="btn2" data-act="new">换一个网页</button>';
      _s('#errActs').querySelectorAll('button').forEach(b => {
        b.onclick = () => b.dataset.act === 'rebuild' ? buildNow(t) : openFilePicker();
      });
      show('failed');
    });
}

// 并发数：合法范围 1–3，非法值（0 / abc / 空 / 超大）一律归一为默认 2/3，并回写 localStorage
function getConc() {
  let raw = null;
  try { raw = localStorage.getItem('cyrh.conc'); } catch (e) {}
  let n = Number(raw);
  if (raw === null || raw === '' || !Number.isFinite(n) || n < 1) n = 2;
  n = Math.max(1, Math.min(3, Math.floor(n)));
  if (raw !== null && String(n) !== raw) { try { localStorage.setItem('cyrh.conc', String(n)); } catch (e) {} }
  return n;
}
function renderQueued(t) {
  const CONC = getConc();
  const running = TASKS.filter(x => x.status === 'running').length;
  const queuedBefore = TASKS.filter(x => x.status === 'queued').findIndex(x => x.id === t.id);
  // 前面要等的任务数：正在跑但超出本任务可占槽位的 + 排在前面的排队任务
  const ahead = Math.max(0, running + Math.max(0, queuedBefore) - CONC + 1);
  const q = $('#qHint');
  if (q) q.textContent = ahead > 0 ? L('前面还有 ' + ahead + ' 个任务，马上开始', 'Tasks ahead: ' + ahead + '; starting shortly') : L('马上开始', 'Starting shortly');
}

/* ---------- 进度 ---------- */
let clockTimer = null, progTimer = null;
const STEP_TEXT = {
  prompt: ['理解需求', '画成网页', '拆成元件', '打包 .rp'],
  file: ['读页面结构', '拆成元件', '写成 Axure', '打包 .rp'],
};
// 转换开始前就把「要转的那个网页」放进左栏 iframe —— 让用户这二三十秒能看东西，
// 而不是对着空白等进度。用 blob URL 而不是 srcdoc：8 MB 的 HTML 塞进 srcdoc
// 会被当成属性值反复转义，卡顿明显。
let _runPrevUrl = null;
function showRunPreview(t) {
  const box = $('#runPrev');
  if (!box) return;
  if (!window.__runPrevResize) {
    window.__runPrevResize = true;
    window.addEventListener('resize', () => {
      const f = $('#runPrev');
      if (f && !$('#running')?.hidden) adaptRunPreview(f);
    });
  }
  if (_runPrevUrl) { try { URL.revokeObjectURL(_runPrevUrl); } catch {} _runPrevUrl = null; }
  const nameEl = $('#runPrevName');
  if (nameEl) {
    if (t.title) { nameEl.textContent = t.title; nameEl.setAttribute('data-no-i18n', ''); }
    else { nameEl.textContent = T('你拖进来的这个页面'); nameEl.removeAttribute('data-no-i18n'); }
  }

  // AI 任务在生成网页之前没有 HTML 可预览；有 htmlName 的可以走后端取。
  const html = t._html;
  if (html) {
    try {
      _runPrevUrl = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      box.removeAttribute('srcdoc');
      box.onload = () => adaptRunPreview(box);
      box.src = _runPrevUrl;
      return;
    } catch {}
  }
  if (t.htmlName) {
    box.removeAttribute('srcdoc');
    box.src = '/api/html?name=' + encodeURIComponent(t.htmlName) + '&r=' + Date.now();
    return;
  }
  box.removeAttribute('src');
  box.srcdoc = '<!doctype html><meta charset="utf-8"><body style="font:14px -apple-system;color:#8A939B;display:grid;place-items:center;height:100%;margin:0;background:#fff">' +
    (t.kind === 'prompt'
      ? '<style>html,body{height:100%;margin:0}</style><div style="display:grid;place-items:center;height:100%;margin:0;background:#fff"><div style="text-align:center;color:#57606a;font:13px -apple-system,BlinkMacSystemFont,\'PingFang SC\',sans-serif"><div style="width:34px;height:34px;margin:0 auto 12px;border:3px solid #e3e7ec;border-top-color:#4c8dff;border-radius:50%;animation:__spin 1s linear infinite"></div><div style="font-size:13.5px">AI 正在写这个网页…</div><div style="margin-top:6px;color:#8a939b;font-size:12px">写完后这里会出现网页预览，不用等转完</div></div></div><style>@keyframes __spin{to{transform:rotate(360deg)}}</style>'
      : '这条任务的源网页没有留存（历史任务或已清理），这里无法预览。点「重新选文件转换」重传一个，就能边转边看。') + '</body>';
  // 历史任务 / 续跑任务可能没带 htmlName：按任务 id 探测服务端是否还有源网页，
  // 有就直接渲染——「进到转换页就该看见 HTML」，不能等转完（用户 2026-12-09 明确要求）
  if (t.id) {
    // 先用任务记录的 htmlName（服务端就按这个名字存），再按 id 试两种常见命名
    const tryNames = [...new Set([t.htmlName, 'import-' + t.id + '.html', 'page-' + t.id + '.html'].filter(Boolean))];
    (async () => {
      // 兜底：本地记录没带 htmlName（旧版本任务）时，按任务 id 去服务端历史里找
      try {
        if (!t.htmlName && t.id) {
          const hr = await fetch('/api/history?page=1&size=300', { headers: authHeaders() });
          if (hr.ok) {
            const hd = await hr.json();
            const hit = (hd.items || []).find(x => x && x.id === t.id && x.htmlName);
            if (hit) { t.htmlName = hit.htmlName; tryNames.unshift(hit.htmlName); saveTasks(); }
          }
        }
      } catch (e) {}
      for (const nm of tryNames) {
        try {
          const r = await fetch('/api/html?name=' + encodeURIComponent(nm), { headers: authHeaders() });
          if (r.ok) {
            t.htmlName = nm;
            const txt = await r.text();
            if (txt) {
              if (_runPrevUrl) { try { URL.revokeObjectURL(_runPrevUrl); } catch (e) {} }
              _runPrevUrl = URL.createObjectURL(new Blob([txt], { type: 'text/html' }));
              box.onload = () => adaptRunPreview(box);
              box.src = _runPrevUrl;
              saveTasks();
              return;
            }
          }
        } catch (e) {}
      }
    })();
  }
}

// 把预览页缩到栏宽：页面本身是 1440 定宽的，直接塞进 600px 只看得见左半边。
// blob URL 与主文档同源，可以进 contentDocument 改样式；跨域就放弃，让它自然出滚动条。
function adaptRunPreview(box) {
  try {
    const doc = box.contentDocument;
    if (!doc || !doc.documentElement) return;
    const inner = doc.documentElement;
    const vw = box.clientWidth || 1;
    // 优先按 body 的实际宽度算；算不出来就按 1440 这个桌面常见宽度兜底
    const realW = Math.max(inner.scrollWidth || 0, doc.body ? doc.body.scrollWidth : 0, 0);
    const logical = realW > vw + 40 ? realW : (vw < 1200 ? 1440 : vw);
    const k = Math.min(1, vw / logical);
    if (k < 0.999) {
      inner.style.zoom = String(k);
      inner.style.transformOrigin = '0 0';
    } else {
      inner.style.zoom = '';
    }
  } catch {}
}

function renderRun(t) {
  showRunPreview(t);
  const steps = STEP_TEXT[t.kind === 'prompt' ? 'prompt' : 'file'];
  $$('#steps .step').forEach((el, i) => {
    const lab = el.querySelector('.st');
    if (lab) lab.textContent = steps[i];
  });
  ensureCancelButton();
  startClock(t);
}

// 「第几步」只有一个来源：后端 /api/progress 真的报了什么就点亮什么。
// 报不出来（AI 生成阶段、服务没响应）就整排变淡，标题写「可能在这几步之间」，
// 绝不再按秒数猜一个精确的位置。
function paintSteps(t, step, pipe) {
  const box = $('#steps');
  const known = typeof step === 'number' && step >= 0;
  const names = STEP_TEXT[t.kind === 'prompt' ? 'prompt' : 'file'];
  if (box) box.classList.toggle('unk', !known);
  $$('#steps .step').forEach((el, i) => {
    el.classList.remove('done', 'now');
    el.classList.toggle('unk', !known);
    if (!known) return;
    if (i < step) el.classList.add('done');
    else if (i === step) el.classList.add('now');
  });
  const title = $('#runTitle');
  if (!title) return;
  const base = t.kind === 'prompt' ? L('正在生成这个页面', 'Generating this page') : L('正在拆这个页面', 'Splitting this page');
  const baseEn = t.kind === 'prompt' ? 'Generating this page' : 'Splitting this page';
  if (known) {
    // AI 生成阶段后端要等模型把网页写完才报下一个点，中途停在「理解需求」看着像卡死。
    // 这里把真实情况写出来（已用秒数仍由 clock 单独刷新），不假装推进。
    const waiting = t.kind === 'prompt' && step <= 1;
    // AI 五步流水线的真实进度直接并进标题行：独立小块在窄右栏里会被挤掉，用户只看得见标题。
    let pipetxt = '';
    let pipetxtEn = '';
    if (pipe && pipe.total) {
      const _pd = (t && t._prog && t._prog.detail) ? String(t._prog.detail) : '';
      const d = _pd ? ' · ' + _pd : '';
      pipetxt = '\n流程 第 ' + pipe.step + '/' + pipe.total + ' 步：' + (PIPE_TEXT[pipe.step - 1] || '') + d;
      pipetxtEn = '\nPipeline step ' + pipe.step + '/' + pipe.total + ': ' + T(PIPE_TEXT[pipe.step - 1] || '') + (_pd ? ' · ' + T(_pd) : '');
    }
    title.textContent = L(base + ' · 第 ' + (step + 1) + '/' + names.length + ' 步：' + names[step]
      + (waiting ? '（模型正在写网页，通常 20–60 秒）' : '') + pipetxt,
      baseEn + ' · Step ' + (step + 1) + '/' + names.length + ': ' + T(names[step] || '')
      + (waiting ? ' (the model is writing the webpage; usually 20–60 s)' : '') + pipetxtEn);
    title.style.whiteSpace = 'pre-line';
  } else {
    title.textContent = L(base + '（可能在这几步之间）', baseEn + ' (may fall between these steps)');
  }
  paintPipe(t, pipe || null);
}

/* AI 生成有自己的五步流水线：外层步骤条不动，这里单独写「真实第几步 / 共几步 + 正在干什么」 */
const PIPE_TEXT = ['抽取需求', '规划页面与区块', '生成内容', '组装整页', '核验需求覆盖率', '校验与转换（失败自动修复）'];
function paintPipe(t, pipe) {
  const el = document.getElementById('runPipe');
  if (!el) return;
  if (!pipe || !pipe.total) { el.hidden = true; el.textContent = ''; return; }
  const _pd = (t && t._prog && t._prog.detail) ? String(t._prog.detail) : '';
  const detail = _pd ? ' · ' + _pd : '';
  el.hidden = false;
  el.textContent = L('生成流程 第 ' + pipe.step + '/' + pipe.total + ' 步：' + (PIPE_TEXT[pipe.step - 1] || '') + detail,
    'Generation step ' + pipe.step + '/' + pipe.total + ': ' + T(PIPE_TEXT[pipe.step - 1] || '') + (_pd ? ' · ' + T(_pd) : ''));
}

/* 需求覆盖率徽章：100% 绿、有缺口红；缺失逐条在提示区展开 */
function paintCoverage(t) {
  const b = $s('#covBadge');
  if (!b) return;
  const c = t && t.coverage;
  if (!c || !c.total) { b.hidden = true; b.className = ''; b.textContent = ''; return; }
  b.hidden = false;
  b.className = c.ok ? 'ok' : 'bad';
  const _en = isEnUi();
  b.textContent = _en
    ? (c.ok ? 'Requirement coverage 100% (' + c.covered + '/' + c.total + ')' : 'Requirement coverage ' + c.ratio + '% (' + c.covered + '/' + c.total + ') · ' + (c.missing ? c.missing.length : 0) + ' missing')
    : (c.ok ? '需求覆盖 100%（' + c.covered + '/' + c.total + '）' : '需求覆盖 ' + c.ratio + '%（' + c.covered + '/' + c.total + '）· 缺 ' + (c.missing ? c.missing.length : 0) + ' 条');
  b.title = _en ? (c.ok ? 'Every requirement item is covered' : (c.missing || []).map(x => x.id + ' ' + x.text).join('\n')) : (c.ok ? '需求清单逐条已覆盖' : (c.missing || []).map(x => x.id + ' ' + x.text).join('\n'));
}

/* 设计设定一行：主题 · 主色 · 侧栏 · 列数 · 密度 · 字号 · 圆角（令牌，可读可反馈，不丢在提示里） */
function designLine(d, enArg) {
  if (!d) return '';
  const en = enArg === true || (enArg === undefined && isEnUi());
  const th = en ? (d.theme === 'dark' ? 'Dark' : 'Light') : (d.theme === 'dark' ? '深色' : '浅色');
  const dnMap = en ? { compact: 'Compact', loose: 'Loose', normal: 'Standard' } : { compact: '紧凑', loose: '宽松', normal: '标准' };
  const dn = dnMap[d.density] || d.density || '';
  const nv = en ? (d.nav === 'top' ? 'Top navigation' : 'Left sidebar') : (d.nav === 'top' ? '顶部导航' : '左侧菜单');
  if (en) return th + ' · Primary color ' + (d.primary || '') + ' · ' + nv + (d.nav === 'top' ? '' : ' ' + d.sidebarWidth + 'px')
    + ' · Cards ' + d.cardCols + ' columns · Density ' + dn + ' · Font ' + d.fontSize + 'px · Corner radius ' + d.radius + 'px';
  return th + ' · 主色 ' + (d.primary || '') + ' · ' + nv + (d.nav === 'top' ? '' : ' ' + d.sidebarWidth + 'px')
    + ' · 卡片 ' + d.cardCols + ' 列 · 密度 ' + dn + ' · 字号 ' + d.fontSize + 'px · 圆角 ' + d.radius + 'px';
}

function startClock(t) {
  stopClock();
  const t0 = t._t0 || Date.now();
  paintSteps(t, null);
  const tick = () => {
    const s = Math.floor((Date.now() - t0) / 1000);
    const el = $('#runClock');
    if (el) el.textContent = L('已用 ' + s + ' 秒', 'Elapsed ' + s + ' s');
    // 模型响应偏慢时给明确出路，别让人对着「理解需求」干等不知道能不能停
    if (t.kind === 'prompt' && s >= 60) {
      let h = document.getElementById('runHint');
      if (!h && el && el.parentNode) {
        h = document.createElement('div');
        h.id = 'runHint';
        h.style.cssText = 'margin-top:8px;font-size:12px;line-height:1.6;color:#8a6d3b;background:#fff8e1;border:1px solid #ffe0a3;border-radius:8px;padding:7px 11px;';
        el.parentNode.insertBefore(h, el.nextSibling);
      }
      if (h) h.textContent = '模型响应偏慢。超过 3 分钟还没出网页时，可以点「取消这个任务」再重试，或先用「先看网页版」出网页。';
    }
  };
  tick();
  clockTimer = setInterval(tick, 500);
  pollProgress(t);
}

// 后端打点在哪就显示到哪；三次问不到就当它报不了，老实退回不确定态
function pollProgress(t) {
  if (progTimer) { clearInterval(progTimer); progTimer = null; }
  // 刚提交时任务还是 queued，等 runQueue 拉起；这期间也要轮询，否则永远停在「可能在这几步之间」
  if (!TASKS.includes(t) || t.id !== CUR) return;
  let miss = 0;
  const alive = () => TASKS.includes(t) && t.id === CUR && (t.status === 'running' || t.status === 'queued');
  const ask = async () => {
    if (!alive()) {
      clearInterval(progTimer); progTimer = null;
      // 任务已经结束：把流水线提示收掉，别让「第 1/5 步」留在已完成的任务上
      const pel = document.getElementById('runPipe');
      if (pel) { pel.hidden = true; pel.textContent = ''; }
      const h = document.getElementById('runHint');
      if (h) h.textContent = '';
      return;
    }
    try {
      const p = await api('/api/progress?id=' + encodeURIComponent(t.id));
      if (p && p.ok && typeof p.step === 'number') {
        miss = 0;
        t._prog = p;
        paintSteps(t, p.step, p.pipe);
        return;
      }
      miss++;
    } catch (e) { miss++; }
    if (miss >= 3) { t._prog = null; paintSteps(t, null); }
  };
  ask();
  progTimer = setInterval(ask, 800);
}

function stopClock() {
  if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
  if (progTimer) { clearInterval(progTimer); progTimer = null; }
}

function ensureCancelButton() {
  const run = $('#running');
  if (!run || $('#btnCancelRun')) return;
  const b = document.createElement('button');
  b.id = 'btnCancelRun';
  b.textContent = '取消这个任务';
  b.onclick = () => { const t = TASKS.find(x => x.id === CUR); if (t) cancelTask(t.id); };
  (run.querySelector('.run-r') || run).appendChild(b);
}

/* ---------- 结果 ---------- */
async function checkFiles(t) {
  // 产物文件被人删了/挪了，要给明确提示，而不是点开报错
  try {
    const r = await api('/api/check?name=' + encodeURIComponent(t.previewName || t.htmlName || ''));
    return r;
  } catch (e) { return { ok: false, reason: 'unknown' }; }
}

async function renderDone(t) {
  // 产物文件被人删了/挪了：明确说，别让人对着空白猜
  try {
    // 产物目录名可能是任务 id、htmlName 里的 hash、或 previewName；逐一探测，别把能打开的任务报成产物不在
    const _cands = [];
    const _b1 = String(t.id || '').replace(/^html-/, '');
    if (_b1) _cands.push('html-' + _b1);
    const _m = String(t.htmlName || '').match(/([a-z0-9]{6,})\.html?$/i);
    if (_m) _cands.push('html-' + _m[1]);
    if (t.previewName) _cands.push(t.previewName);
    let c = null;
    for (const _nm of _cands) {
      try {
        const _r = await api('/api/check?name=' + encodeURIComponent(_nm));
        if (_r && _r.ok) {
          c = _r;
          if (/^html-/.test(_nm) && t.previewName !== _nm) {
            t.previewName = _nm;
            try { saveTasks(); } catch (e) { /* 存不下不影响打开 */ }
          }
          break;
        }
      } catch (e) { /* 试下一个 */ }
    }
    if (!c) c = await api('/api/check?name=' + encodeURIComponent(t.htmlName || ''));
    // 兜底：老任务/推不出的目录名，按任务 id 找一次 html-<id>
    let eff = c;
    if (c && !c.spec && !c.preview && !c.rp && t.id) {
      try {
        const _idb2 = String(t.id || '').replace(/^html-/, '');
        const c2 = await api('/api/check?name=' + encodeURIComponent('html-' + _idb2));
        if (c2 && (c2.spec || c2.preview || c2.rp)) {
          eff = c2;
          t.previewName = 'html-' + _idb2;
          try { saveTasks(); } catch (e) { /* 存不下也不影响打开 */ }
        }
      } catch (e) { /* 兜底失败就按原结果走 */ }
    }
    if (eff && !eff.spec && !eff.preview && !eff.rp) {
      const _s = sel => $(sel) || document.createElement('div');
      _s('#pTitle').textContent = t.title || T('未命名');
      _s('#pMeta').textContent = '';
      const notes = _s('#notes');
      // 产物目录没了不代表网页没了：AI 生成/上传的网页都单独存过
      const _cands = [t.htmlName, 'page-' + t.id + '.html', 'import-' + t.id + '.html'].filter(Boolean);
      let _shownName = '';
      for (const nm of _cands) {
        if (_shownName) break;
        try {
          const r = await fetch('/api/html?name=' + encodeURIComponent(nm), { headers: authHeaders() });
          if (!r.ok) continue;
          _shownName = nm;
        } catch (e) {}
      }
      if (_shownName) {
        // 「只有网页」结果页（CORE-126/177）：右栏空白 +「转成原型」按钮，只有点了才转换
        t.htmlName = _shownName;
        t.htmlOnly = true;
        try { saveTasks(); } catch (e) {}
        VIEW = 'cmp';
        $$('.vt3 button').forEach(b => b.classList.toggle('on', b.dataset.v === 'cmp'));
        const bar = _s('#cmpBar');
        bar.hidden = false;
        for (const c of bar.children) if (!c.classList.contains('vt3')) c.hidden = false;
        _s('#shotWrap').hidden = true;
        const box = _s('#cmpBox');
        box.hidden = false;
        const panes = $$('#cmpBox .pane');
        panes.forEach(p => { if (p) p.hidden = false; });
        const l = _s('#cmpL');
        l.src = '/api/html?name=' + encodeURIComponent(_shownName) + '&r=' + Date.now();
        const _lc = _s('#cmpLCnt'); if (_lc) _lc.textContent = '';
        const _rc = _s('#cmpRCnt'); if (_rc) _rc.textContent = '还没转';
        const _cn = _s('#cmpNote'); if (_cn) _cn.textContent = '这一步还没转成原型';
        const canvas = _s('#cmpRCanvas');
        canvas.style.width = '';
        canvas.style.height = '';
        canvas.innerHTML = `<div style="padding:48px 24px;text-align:center;line-height:1.9">
            <div style="font-size:15px;font-weight:500;color:var(--ink);margin-bottom:8px">这一步还没转成原型</div>
            <div style="font-size:12.5px;color:var(--muted);margin-bottom:20px">左边是生成好的网页，看着没问题就点下面转成 Axure 原件。<br>大概 5–30 秒，不点不会自动转。</div>
            <button id="btnBuildNow" style="height:32px;padding:0 20px;border-radius:6px;background:var(--brand);color:#fff;font-size:13px;font-weight:500">转成原型</button>
          </div>`;
        const bb = $('#btnBuildNow');
        if (bb) bb.onclick = () => buildNow(t);
        // 结构不完整等生成提醒必须保留（CORE-192）
        const tips = [];
        if (t.genWarnings && t.genWarnings.length) for (const w of t.genWarnings.slice(0, 6)) tips.push('生成提醒：' + w);
        notes.className = 'warn';
        notes.innerHTML = '<b>这一步还没转成原型</b><br>· 左边是上次生成的网页，网页不用重新生成；点右侧「转成原型」补齐 Axure 原型。'
          + (tips.length ? '<br>' + tips.map(x => '· ' + esc(x)).join('<br>') : '');
        show('done');
        resetPlaceholderCmp();
        return;
      }
      _s('#cmpBar').hidden = true;
      _s('#shotWrap').hidden = true;
      _s('#cmpBox').hidden = true;
      notes.className = 'warn';
      {
        // 别覆盖底部按钮组：覆盖一次后，再打开正常任务按钮就没了。操作入口放进提示区
        const acts = document.createElement('div');
        acts.className = 'fa';
        const b1 = document.createElement('button');
        b1.className = 'btn2 pri'; b1.textContent = '重转一次';
        b1.onclick = () => buildNow(t);
        const b2 = document.createElement('button');
        b2.className = 'btn2'; b2.textContent = '换一个网页';
        b2.onclick = () => { const x = $('#btnSwap'); if (x) x.click(); else buildNow(t); };
        acts.appendChild(b1); acts.appendChild(b2);
        notes.innerHTML = '<b>网页和原型都没有留下</b><br>· 这条任务只有记录，文件已经被清理或挪走。'
          + '<br>· 点「重转一次」重新开始。';
        notes.appendChild(acts);
      }
      show('done');
      return;
    }
  } catch (e) { /* 检查失败不阻断正常流程 */ }
  // 异步检查期间用户可能已经点了别的任务：过期的渲染直接放弃，别盖掉当前选择
  if (t.id !== CUR) return;
  _renderDoneBody(t);
}

function renderVersions(t) {
  const sel = $('#verSel');
  if (!sel) return;
  const vs = t.versions || [];
  if (vs.length < 2) { sel.hidden = true; sel.innerHTML = ''; return; }
  sel.hidden = false;
  sel.innerHTML = vs.map((v, i) => {
    const cur = (v.rpName === t.rpName) ? ' selected' : '';
    let tm = '-';
    try { if (v.time) tm = new Date(v.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }); } catch (e) {}
    const label = '第 ' + (i + 1) + ' 版 · ' + tm + ' · ' + (v.nodes || '?') + ' 元件';
    return '<option value="' + i + '"' + cur + '>' + label + '</option>';
  }).join('');
  sel.onchange = async () => {
    const pickIdx = Number(sel.value);
    const back = t.rpName;
    const backIdx = vs.findIndex(x => x.rpName === back);
    const v = vs[pickIdx];
    if (!v) { sel.value = '0'; return; }
    // 先确认这一版的 .rp 还在（CORE-116：旧版产物被删后选它要提示并回退，不能留缺失元数据）
    if (v.rpName) {
      try {
        const chk = await api('/api/check?name=' + encodeURIComponent(v.rpName));
        if (!chk || chk.ok === false || chk.rp === false) {
          sel.value = String(backIdx >= 0 ? backIdx : 0);
          toast('这个版本打不开，已切回原来的版本');
          return;
        }
      } catch (e) { /* 检查接口失败不阻断切换，后面打开仍会走失败兜底 */ }
    }
    t.rpName = v.rpName || back;
    if (v.previewName) t.previewName = v.previewName;
    t.htmlName = v.htmlName || t.htmlName;
    if (v.nodes) t.nodes = v.nodes;
    if (v.pages) t.pages = v.pages;
    if (v.seconds) t.seconds = v.seconds;
    // 版本切换也要把「这一版是按哪个 Axure 版本生成的 / 有没有降级」一起还原
    if (v.rpVersionUsed) t.rpVersionUsed = Number(v.rpVersionUsed) === 11 ? 11 : 9;
    if (v.rpWarning !== undefined) { if (v.rpWarning) t.rpWarning = v.rpWarning; else delete t.rpWarning; }
    saveTasks(); renderTasks();
    // 走完整打开流程（含产物检查/网页预览/失败兜底），不要只重画结果页——
    // 只重画时旧版本产物缺失会把页面停在半渲染状态，切换器就“没了”
    // selectTask 只接受任务 id；传对象会找不到任务并落到空态（版本切换白屏的根因）
    try { await selectTask(t.id); toast('已切换到第 ' + (pickIdx + 1) + ' 版'); } catch (e) { t.rpName = back; saveTasks(); renderTasks(); await _renderDoneBody(t); toast('这个版本打不开，已切回原来的版本'); }
  };
}

function _renderDoneBody(t) {
  // 结果页与失败页/运行页必须互斥：任何一条渲染路径进来都先把别人收干净
  const _fail0 = $s('#failed'); if (_fail0) { _fail0.hidden = true; _fail0.style.display = 'none'; }
  const _run0 = $s('#run'); if (_run0) _run0.classList.remove('on');
  show('done');   // 结果页与失败页互斥：进入结果页前先收起失败面板
  try {
  // 以当前选中的任务为准渲染，避免异步回调把上一个任务的字段画到这个任务上
  t = TASKS.find(x => x.id === CUR) || t;
  // 不同来源的按钮不一样：AI 任务给「改文案重新生成」，本地网页转换不给这个入口
  const _isAi = t.kind === 'prompt';
  const _rg = $s('#btnRegen');
  if (_rg) { _rg.style.display = _isAi ? '' : 'none'; _rg.textContent = '改文案重新生成'; }
  try {
    for (const _b of document.querySelectorAll('#done button')) {
      if ((_b.textContent || '').trim() === '改文案重新生成') _b.style.display = _isAi ? '' : 'none';
    }
  } catch (e) { /* 按钮缺失不影响渲染 */ }
  renderVersions(t);
  stopClock();
  $('#pTitle').textContent = t.title || T('未命名');
  const bits = [];
  const en = isEnUi();
  if (t.pages) bits.push(en ? t.pages + (t.pages === 1 ? ' page' : ' pages') : t.pages + ' 页');
  if (t.nodes) bits.push(en ? t.nodes + (t.nodes === 1 ? ' widget' : ' widgets') : t.nodes + ' 元件');
  if (t.srcW && t.srcH) bits.push(t.srcW + '×' + t.srcH);
  if (t.images) bits.push(en ? t.images + (t.images === 1 ? ' image' : ' images') : t.images + ' 张图');
  if (t.links) bits.push(en ? t.links + (t.links === 1 ? ' link' : ' links') : t.links + ' 处跳转');
  if (t.seconds) bits.push(en ? t.seconds + ' s' : t.seconds + ' 秒');
  if (t.time) bits.push(new Date(t.time).toLocaleString(en ? 'en-US' : 'zh-CN', { hour12: false }));
  $('#pMeta').textContent = bits.join(' · ');
  paintCoverage(t);
  // 详情行：源文件叫什么、用的哪条路、产物落在哪
  const det = $s('#pDetail');
  if (det) {
    const L = (zh, enS) => en ? enS : zh;
    const rows = [];
    rows.push([L('来源', 'Source'), t.kind === 'prompt' ? L('AI 起草', 'AI Draft') : L('网页文件', 'Webpage file')]);
    if (t.htmlName) rows.push([L('源文件', 'Source file'), t.htmlName]);
    if (t.rpName) rows.push([L('产物', 'Output'), t.rpName + (t.rpSize ? '  ' + Math.round(t.rpSize / 1024) + ' KB' : '')]);
    if (t.previewName) rows.push([L('目录', 'Folder'), t.previewName]);
    if (t.strategy) {
      // 分段：规划（模型）/ 渲染（本地模板）/ 校验转换（import-html + 编译），一次看明白时间花在哪
      const g = t.genStats || {};
      const sec = v => Math.round(v / 100) / 10;
      const parts = [];
      if (g.msPlan) parts.push((en ? 'Planning ' : '规划 ') + sec(g.msPlan) + (en ? ' s' : ' 秒'));
      if (g.msVerify) parts.push((en ? 'Validate & convert ' : '校验转换 ') + sec(g.msVerify) + (en ? ' s' : ' 秒'));
      const tail = parts.length ? (en ? ' (' + parts.join(' · ') + ', total ' + sec(t.genMs || 0) + ' s)' : '（' + parts.join(' · ') + '，共 ' + sec(t.genMs || 0) + ' 秒）')
        : (t.genMs ? (en ? ' · ' + sec(t.genMs) + ' s this run' : ' · 本次 ' + sec(t.genMs) + ' 秒') : '');
      rows.push([L('生成方式', 'Generation method'), t.strategy + (t.repaired ? (en ? ' (' + t.repaired + ' auto-repair rounds)' : '（自动修复 ' + t.repaired + ' 轮）') : '') + tail]);
    }
    if (t.genStats && t.genStats.pages) {
      rows.push([L('页面规模', 'Page scale'), en
        ? t.genStats.pages + ' pages · ' + (t.genStats.blocks || 0) + ' blocks · ' + (t.genStats.lines || 0) + ' lines of HTML'
          + (t.genStats.maxTableRows ? ' · max table rows ' + t.genStats.maxTableRows : '')
        : t.genStats.pages + ' 页 · ' + (t.genStats.blocks || 0) + ' 区块 · ' + (t.genStats.lines || 0) + ' 行 HTML'
          + (t.genStats.maxTableRows ? ' · 表格最大 ' + t.genStats.maxTableRows + ' 行' : '')]);
    }
    if (t.genStats && t.genStats.usage) {
      const u = t.genStats.usage;
      rows.push([L('模型调用', 'Model calls'), en
        ? u.calls + ' calls · ' + (u.total || 0) + ' tokens (in ' + (u.prompt || 0) + ' / out ' + (u.completion || 0) + ')'
        : u.calls + ' 次 · ' + (u.total || 0) + ' tokens（入 ' + (u.prompt || 0) + ' / 出 ' + (u.completion || 0) + '）']);
    }
    if (t.genTried && t.genTried.length) rows.push([L('回退记录', 'Fallback log'), t.genTried.join(en ? '; ' : '；')]);
    if (t.req && t.req.items) rows.push([L('需求清单', 'Requirement list'), t.req.items.length + L(' 条 · 页数下限 ', ' items · min pages ') + ((t.req.pageCount && t.req.pageCount.min) || 1)]);
    if (t.coverage && t.coverage.total) {
      rows.push([L('需求覆盖', 'Requirement coverage'), t.coverage.ratio + '% (' + t.coverage.covered + '/' + t.coverage.total + ')'
        + (t.coverage.skipped ? L(' · ' + t.coverage.skipped + ' 条未核验', ' · ' + t.coverage.skipped + ' unverified') : '')]);
    }
    if (t.design) rows.push([L('设计设定', 'Design settings'), designLine(t.design, en)]);
    if (t.genVisual && t.genVisual.ok) {
      const _loc = t.genVisual.localization;
      let _vt = en ? 'Mean difference ' + t.genVisual.mean + '%' : '平均差异 ' + t.genVisual.mean + '%';
      if (_loc && _loc.ok) {
        const _wp = _loc.worstPage, _wb = _loc.worstBlock;
        if (_wp) _vt += (en ? ' · worst page: page ' + _wp.page + ' “' + _wp.title + '”' : ' · 差异最高页：第 ' + _wp.page + ' 页「' + _wp.title + '」') + (_wp.mean != null ? ' ' + _wp.mean + '%' : '');
        if (_wb) _vt += (en ? ' · worst block: page ' + _wb.page + (_wb.section ? ' “' + _wb.section.title + '”' : '') + ' (' + _wb.grid + ', ' + _wb.value + '%)' : ' · 差异最高区块：第 ' + _wb.page + ' 页' + (_wb.section ? '「' + _wb.section.title + '」' : '') + '（' + _wb.grid + '，' + _wb.value + '%）');
      } else if (_loc && _loc.error) _vt += L(' · 定位失败：', ' · locating failed: ') + _loc.error;
      rows.push([L('视觉定位', 'Visual locating'), _vt]);
    }
    if (t.reqRepairs && t.reqRepairs.length) {
      rows.push([L('需求回炉', 'Requirement rework'), t.reqRepairs.map(x => x.error ? L('失败：', 'Failed: ') + x.error
        : (en ? 'Round ' + x.round + ' → ' + (x.ok ? 'filled in' : 'still missing ' + x.missing) : '第 ' + x.round + ' 轮 → ' + (x.ok ? '已补齐' : ('仍缺 ' + x.missing + ' 条')))).join(en ? '; ' : '；')]);
    }
    if (t.versions && t.versions.length > 1) rows.push([L('历史版本', 'Version history'), t.versions.length + L(' 个', ' versions')]);
    det.innerHTML = rows.map(([k, v]) => `<span><i>${esc(k)}</i>${esc(String(v))}</span>`).join('');
    det.hidden = true;   // 元信息收进「详情」，默认不占高度
    const _bd = $s('#btnDetail');
    if (rows.length) {
      _bd.textContent = L('详情', 'Details');
      _bd.onclick = () => { det.hidden = !det.hidden; _bd.textContent = det.hidden ? L('详情', 'Details') : L('收起', 'Collapse'); };
    } else { _bd.hidden = true; }
  }
  const _fm = $s('#fMeta'); if (_fm) _fm.textContent = (t.rpName || '') + (t.rpSize ? ' · ' + Math.round(t.rpSize / 1024) + ' KB' : '');

  // 提示
  const notes = $s('#notes');
  const tips = [];
  if (t.kind === 'prompt') tips.push('这个页面是 AI 生成的，某些文案和数字是编的，落地前替换成真实数据。');
  if (t.nodes && t.nodes > 800) tips.push(L('元件数量偏多（' + t.nodes + ' 个），Axure 里打开会比较慢。', 'Many widgets (' + t.nodes + '); Axure may be slow to open this file.'));
  if (!t.previewData && !t.previewName && !t.preview) tips.push('这条没有预览图，但仍可以用 Axure 打开。');
  if (t.genWarnings && t.genWarnings.length) for (const w of t.genWarnings.slice(0, 4)) tips.push('生成提醒：' + w);
  tips.push('图表、图标、复杂阴影可能被近似处理，细节请在 Axure 里核对。');
  if (tips.length) {
    notes.className = 'collapsed';
    const _noteHint = () => en
      ? tips.length + (tips.length === 1 ? ' note' : ' notes') + ', click to view'
      : tips.length + ' 条说明，点开看';
    notes.innerHTML = '<b>' + (en ? 'Worth a look' : '值得看一下') + '</b> <span class="nt-hint">' + _noteHint() + '</span>'
      + '<div class="nt-body">' + tips.map(x => '· ' + esc(x)).join('<br>') + '</div>';
    const _nt = $s('#notes');
    _nt.onclick = () => { _nt.classList.toggle('collapsed'); _nt.querySelector('.nt-hint').textContent = _nt.classList.contains('collapsed') ? _noteHint() : (en ? 'Collapse' : '收起'); };
    // 未覆盖的需求逐条列出来（不是一句「覆盖率不足」），用户能直接对着补
    const _miss = (t.coverage && !t.coverage.ok && t.coverage.missing) || [];
    if (_miss.length) {
      const _body = _nt.querySelector('.nt-body');
      if (_body) {
        const div = document.createElement('div');
        div.className = 'covlist';
        div.innerHTML = '<b>没覆盖到的需求（' + _miss.length + ' 条）</b><br>'
          + _miss.map(m => '· ' + esc(m.id) + ' ' + esc(m.text) + (m.where ? '（当前：' + esc(String(m.where).slice(0, 60)) + '）' : '')).join('<br>');
        _body.appendChild(div);
      }
    }
  } else notes.className = 'clean';

  // 预览（上传任务没有 preview 字段时按 id 回退，否则结果图是空白）
  const _pvName = t.previewName || t.preview || (t.id ? 'html-' + String(t.id).replace(/^html-/, '') : '');
  const pvUrl = previewUrl(_pvName) || t.previewData || '';
  const shot = $('#shot');
  const _shotMiss = () => {
    const w = $('#shotWrap');
    if (!w) return;
    let m = w.querySelector('.shot-miss');
    if (!m) {
      m = document.createElement('div');
      m.className = 'shot-miss';
      m.style.cssText = 'width:100%;height:100%;min-height:180px;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:6px;color:var(--muted);font-size:12.5px;text-align:center;line-height:1.8';
      m.innerHTML = '<b style="color:var(--ink2);font-size:13px">预览图没找到</b><span>原型文件还在，可以点「再转一次」补上预览图，或直接用 Axure 打开。</span>';
      w.appendChild(m);
    }
    m.style.display = 'flex';
  };
  const _shotClearMiss = () => {
    const w = $('#shotWrap');
    const m = w && w.querySelector('.shot-miss');
    if (m) m.style.display = 'none';
  };
  shot.onerror = () => { shot.style.display = 'none'; _shotMiss(); };
  shot.onload = () => { _shotClearMiss(); shot.style.display = 'block'; };
  if (pvUrl) {
    shot.style.display = 'block';
    shot.src = pvUrl + (pvUrl.includes('?') ? '&' : '?') + 't=' + (t.time || '');
  } else {
    shot.removeAttribute('src');
    shot.style.display = 'none';
    _shotMiss();
    const m = $('#shotWrap') && $('#shotWrap').querySelector('.shot-miss');
    if (m) m.style.display = 'none';
  }

  if (!VIEW) VIEW = 'cmp';
  setView(VIEW);
  show('done');

  } catch (e) {
    console.error('[_renderDoneBody]', e);
    const _s2 = sel => $(sel) || document.createElement('div');
    _s2('#notes').className = 'warn';
    _s2('#notes').innerHTML = '<b>这块内容渲染失败</b><br>· ' + (e && e.message ? e.message : '未知错误')
      + '<br>· 产物文件本身可能没问题，点「重转一次」即可重新生成。';
    _s2('#cmpBar').hidden = true;
    _s2('#cmpBox').hidden = true;
  }
}

function setView(v) {
  VIEW = v;
  $$('.vt3 button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  // 切换器常驻：只隐藏「网页」模式下的说明文字，否则切到网页后回不去
  const bar = $('#cmpBar');
  if (bar) {
    bar.hidden = false;
    for (const c of bar.children) {
      if (c.classList.contains('vt3')) continue;
      // 降级红字由当前任务的 rpWarning 单独控制，切视图时不能被统一展开（CORE-071）
      if (c.id === 'doneSegDegraded') continue;
      c.hidden = v === 'src';
    }
  }
  $('#shotWrap').hidden = v !== 'preview';
  $('#cmpBox').hidden = v !== 'cmp';
  const hb = $('#htmlBox');
  if (hb) hb.hidden = v !== 'src';
  if (v === 'src') {
    const t = TASKS.find(x => x.id === CUR);
    const hf = $('#htmlFrame');
    if (hf && t && t.htmlName) hf.src = '/api/html?name=' + encodeURIComponent(t.htmlName) + '&t=' + (t.time || '');
  }
  if (v === 'cmp') loadCompare();
}

/* ---------- 对比：左真网页 / 右按结构重绘 ---------- */
let CMP = { k: 1, vw: 1440, vh: 900, frames: null, rvh: 900 };

async function loadCompare() {
  const t = TASKS.find(x => x.id === CUR);
  if (!t) return;
  // 左：真网页
  const f = $('#cmpL');
  const htmlName = t.htmlName;
  if (htmlName) {
    f.src = '/api/html?name=' + encodeURIComponent(htmlName) + '&t=' + (t.time || '');
    $('#cmpLCnt').textContent = '';
  } else {
    f.removeAttribute('src');
  }
  // 右：结构树
  const canvas = $('#cmpRCanvas');
  if (t.htmlOnly) {
    // 「只有网页」：右栏保持空白占位 +「转成原型」，不自动读结构也不自动转换
    canvas.style.width = '';
    canvas.style.height = '';
    canvas.innerHTML = `<div style="padding:48px 24px;text-align:center;line-height:1.9">
        <div style="font-size:15px;font-weight:500;color:var(--ink);margin-bottom:8px">这一步还没转成原型</div>
        <div style="font-size:12.5px;color:var(--muted);margin-bottom:20px">左边是生成好的网页，看着没问题就点下面转成 Axure 原件。<br>大概 5–30 秒，不点不会自动转。</div>
        <button id="btnBuildNow" style="height:32px;padding:0 20px;border-radius:6px;background:var(--brand);color:#fff;font-size:13px;font-weight:500">转成原型</button>
      </div>`;
    const bb0 = $('#btnBuildNow');
    if (bb0) bb0.onclick = () => buildNow(t);
    $('#cmpRCnt').textContent = '还没转';
    $('#cmpNote').textContent = '这一步还没转成原型';
    resetPlaceholderCmp();
    return;
  }
  canvas.style.display = ''; canvas.style.alignItems = ''; canvas.style.justifyContent = ''; canvas.style.minHeight = '';
  canvas.innerHTML = '<div style="padding:24px;color:var(--muted);font-size:12px">读结构…</div>';
  try {
    // html-xxxx 是产物目录名，/api/tree 直接认它；htmlName 靠后端反查不一定命中
    const key = t.previewName || t.dir || t.htmlName || t.rpName || '';
    const r = await api('/api/tree?name=' + encodeURIComponent(key));
    if (!r.frames || !r.frames.length) throw new Error('没有结构数据');
    CMP.frames = r.frames;
    CMP.groups = r.groups || null;
    paintTree(r.frames[0]);
    const _en = isEnUi();
    const _ne = r.frames[0].els.length, _ng = (r.groups && r.groups.count) || 0, _nt = (r.groups && r.groups.top && r.groups.top.length) || 0;
    $('#cmpRCnt').textContent = _en
      ? _ne + (_ne === 1 ? ' widget' : ' widgets') + (_ng ? ' · ' + _ng + (_ng === 1 ? ' group' : ' groups') : '')
      : _ne + ' 元件' + (_ng ? ' · ' + _ng + ' 组' : '');
    $('#cmpNote').textContent = _en
      ? 'Structure preview · actual fonts and shadows in Axure may differ slightly' + (_nt ? ' · ' + _nt + (_nt === 1 ? ' top-level group' : ' top-level groups') : '')
      : '结构预览 · Axure 实机字体与阴影可能略有差异' + (_nt ? ' · 顶层分组 ' + _nt + ' 个' : '');
  } catch (e) {
    const hasRp = !!t.rpName;
    canvas.innerHTML = `<div style="padding:48px 24px;text-align:center;line-height:1.9">
        <div style="font-size:15px;font-weight:500;color:var(--ink);margin-bottom:8px">${hasRp ? '结构快照没找到' : '这一步还没转成原型'}</div>
        <div style="font-size:12.5px;color:var(--muted);margin-bottom:20px">${hasRp
          ? '原型文件还在，重转一次就会把结构补上。'
          : '左边是生成好的网页，看着没问题就转成 Axure 原件。<br>大概 5–30 秒，不用再配什么。'}</div>
        <button id="btnBuildNow" style="height:32px;padding:0 20px;border-radius:6px;background:var(--brand);color:#fff;font-size:13px;font-weight:500">${hasRp ? '重转一次' : '转成原型'}</button>
      </div>`;
    const bb = $('#btnBuildNow');
    if (bb) bb.onclick = () => buildNow(t);
    $('#cmpRCnt').textContent = '';
    $('#cmpNote').textContent = hasRp ? '' : '还没转';
  }
  fitWidth(); // 按容器自适应缩放，两端都能看全；窗口变化时也会重算
}

// 转原型失败后重试：直接用已生成的网页，不再让模型重新生成
async function rebuildAiFromHtml(t) {
  if (!t || !t.htmlName) { toast('没有网页可以转，改文案重新生成吧'); return; }
  t.status = 'queued'; t.stage = null; t.err = null; saveTasks(); renderTasks();
  show('running'); renderRun(t);
  try {
    const r = await post('/api/generate', { prompt: t.prompt || t.title || '转原型', useHtml: t.htmlName, mode: 'axure', stage: 'axure', jobId: t.id });
    const src = r.source || {};
    Object.assign(t, {
      status: 'done', stage: '完成', rpName: r.rpName || null, rpSize: r.rpBytes || null,
      previewName: (r.rpPath ? String(r.rpPath).split(/[\\/]/).slice(-2, -1)[0] : null) || t.previewName,
      seconds: r.elapsedMs ? Math.round(r.elapsedMs / 100) / 10 : t.seconds,
      nodes: src.nodes || t.nodes, pages: src.pages || t.pages,
      htmlName: r.htmlName || t.htmlName,
    });
    saveTasks(); renderTasks(); selectTask(t.id);
  } catch (e) {
    t.status = 'failed'; t.err = (e && e.message) || String(e);
    saveTasks(); renderTasks(); selectTask(t.id);
  }
}

// 生成失败重试：拿原文案重新生成（网页+转原型一条龙）
async function rebuildAiFromPrompt(t) {
  if (!t || !t.prompt) { toast('没有原需求可重试，请改文案重新生成'); return; }
  t.status = 'queued'; t.stage = null; t.err = null; saveTasks(); renderTasks();
  show('running'); renderRun(t);
  try {
    const r = await post('/api/generate', { prompt: t.prompt, mode: 'axure', jobId: t.id, resume: true });
    const src = r.source || {};
    Object.assign(t, {
      status: 'done', stage: '完成', rpName: r.rpName || null, rpSize: r.rpBytes || null,
      previewName: (r.rpPath ? String(r.rpPath).split(/[\\/]/).slice(-2, -1)[0] : null) || t.previewName,
      seconds: r.elapsedMs ? Math.round(r.elapsedMs / 100) / 10 : t.seconds,
      nodes: src.nodes || t.nodes, pages: src.pages || t.pages,
      htmlName: r.htmlName || t.htmlName,
    });
    saveTasks(); renderTasks(); selectTask(t.id);
  } catch (e) {
    t.status = 'failed'; t.err = (e && e.message) || String(e);
    saveTasks(); renderTasks(); selectTask(t.id);
  }
}

async function buildNow(t, rpVersion) {
  if (!t || !t.htmlName) { toast('没有网页源文件'); return; }
  const box = $('#cmpRCanvas');
  if (box) box.innerHTML = '<div style="padding:40px;text-align:center;color:var(--muted);font-size:12px">正在转成 Axure 原件，大约半分钟…</div>';
  try {
    const r = await post('/api/build-rp', { file: t.htmlName, rpVersion: rpVersion || undefined });
    t.rpName = r.rpName || t.rpName;
    if (r.rpName) {
      t.versions = (t.versions || []).concat([{
        rpName: r.rpName, previewName: (r.previewPath || '').split('/').slice(-2)[0] || null,
        nodes: (r.source || {}).nodes, pages: (r.source || {}).pages,
        seconds: Math.round((r.elapsedMs || 0) / 100) / 10, time: Date.now(),
        rpVersionUsed: Number(r.rpVersionUsed || rpVersion) === 11 ? 11 : 9,
        rpWarning: r.rpWarning || null,
      }]).slice(-12);
    }
    // previewPath 形如 .../html-xxxx/01-preview.png，目录名就是 /api/preview 要的 name
    const pp = String(r.previewPath || '');
    if (pp) t.previewName = pp.split('/').slice(-2)[0] || t.previewName;
    t.nodes = (r.source && r.source.nodes) || t.nodes;
    t.pages = (r.source && r.source.pages) || t.pages;
    t.seconds = r.elapsedMs ? Math.round(r.elapsedMs / 100) / 10 : t.seconds;
    t.status = 'done';
    // 版本以用户选择为准兜底：后端返回优先，返回体缺失时用请求参数，避免「点了 11 仍显示 9」
    t.rpVersionUsed = Number(r.rpVersionUsed || rpVersion) === 11 ? 11 : 9;
    if (r.livePage) t.livePage = r.livePage;
    delete t.htmlOnly;
    t.onServer = true;
    if (r.rpWarning) { t.rpWarning = r.rpWarning; toast(r.rpWarning || '已按 Axure 9 生成'); }
    else delete t.rpWarning;
    VIEW = 'cmp';
    saveTasks(); renderTasks();
    // 走 selectTask 才能同步版本切换按钮/底部按钮等结果页状态（renderDone 只重画内容区）
    selectTask(t.id);
  } catch (e) {
    // 转原型失败要切到失败页，而不是只把红字内联在右栏/notes（CORE-053）
    const _m = friendly(e.message);
    t.status = 'failed';
    t.err = _m;
    t.stage = '失败';
    try { delete t.htmlOnly; } catch (e1) {}
    saveTasks(); renderTasks();
    try { selectTask(t.id); } catch (e2) {}
    try { toast('没转成：' + _m); } catch (e3) {}
  }
}

function paintTree(fr) {
  const canvas = $('#cmpRCanvas');
  CMP.vw = fr.w || 1440; CMP.rvh = fr.h || 900;
  canvas.style.width = CMP.vw + 'px';
  canvas.style.height = (fr.h || 900) + 'px';
  // 缩放统一由 applyZoom/fitWidth 在 stage 上做 transform，左右同一比例；这里不再单独 zoom 画布（否则右侧被缩放两次）
  canvas.style.zoom = '1';
  try { if (CMP._fit) window.removeEventListener('resize', CMP._fit); CMP._fit = null; } catch (e) {}
  canvas.style.background = fr.bg || '#fff';
  // 图层顺序：面积大的先画（背景在下），同面积保持原顺序。
  // spec 里背景块不一定排在最前，不排序会被压到最上层把内容盖住。
  const ordered = fr.els.map((el, i) => ({ el, i })).sort((a, b) => {
    const sa = (a.el.w || 0) * (a.el.h || 0), sb = (b.el.w || 0) * (b.el.h || 0);
    return sb - sa || a.i - b.i;
  }).map(x => x.el);
  canvas.innerHTML = ordered.map((el, i) => {
    const st = [
      'left:' + el.x + 'px', 'top:' + el.y + 'px',
      'width:' + el.w + 'px', 'height:' + el.h + 'px'
    ];
    // 渐变优先于纯色（spec 里渐变节点的 fill 一般是 null）
    const g = el.gradient;
    if (g && Array.isArray(g.colors) && g.colors.length >= 2) {
      const ang = (g.angle == null ? 180 : Number(g.angle));
      const stops = g.colors.map((c, i) => {
        const off = Array.isArray(g.offsets) && g.offsets.length === g.colors.length ? g.offsets[i] : i / (g.colors.length - 1);
        return c + ' ' + Math.round(off * 100) + '%';
      }).join(',');
      st.push('background:linear-gradient(' + ang + 'deg,' + stops + ')');
    } else if (el.fill) st.push('background:' + el.fill);
    if (el.stroke) st.push('border:1px solid ' + el.stroke);
    if (el.radius) st.push('border-radius:' + el.radius + 'px');
    if (el.kind === 'image') {
      // b64 内嵌优先；否则用 imageKey 走 /api/asset（大多数图片是这种）
      if (el.b64) {
        st.push('background-image:url(data:image/png;base64,' + el.b64 + ')');
        st.push('background-size:contain');
        st.push('background-position:center');
      } else if (el.imageKey) {
        st.push('background-image:url(/api/asset?k=' + el.imageKey + ')');
        st.push('background-size:contain');
        st.push('background-position:center');
        st.push('background-repeat:no-repeat');
      }
    }
    if (el.rotation) st.push('transform:rotate(' + el.rotation + 'deg)');
    if (el.kind === 'text' && el.text) {
      st.push('color:' + (el.color || '#101915'));
      st.push('font-size:' + (el.size || 13) + 'px');
      st.push('font-weight:' + (el.weight || 400));
      st.push('line-height:1.35');
      st.push('text-align:' + (el.align === 'center' ? 'center' : el.align === 'right' ? 'right' : 'left'));
    }
    const cls = 'el ' + (el.kind === 'text' ? 'txt' : '') + ' ' + (el.kind === 'image' ? 'img' : '');
    const txt = el.kind === 'text' && el.text
      ? escapeHtml(String(el.text)).replace(/\n/g, '<br>') : '';
    return `<div class="${cls}" data-el-id="${i}" data-kind="${el.kind}" data-name="${escapeHtml(el.name || '')}" data-group="${escapeHtml(el.group || '')}" style="${st.join(';')}">${txt}</div>`;
  }).join('');
  bindTreeHover();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

let tipEl = null;
function bindTreeHover() {
  if (!tipEl) { tipEl = document.createElement('div'); tipEl.id = 'cmpTip'; document.body.appendChild(tipEl); }
  const canvas = $('#cmpRCanvas');
  canvas.addEventListener('pointermove', e => {
    const el = e.target.closest('[data-el-id]');
    if (!el) { tipEl.style.display = 'none'; return; }
    const kind = el.dataset.kind;
    const nm = el.dataset.name || '';
    const label = kind === 'text' ? '¶ 文本' : kind === 'image' ? '▣ 图片' : '▭ 矩形';
    const grp = el.dataset.group || '';
    tipEl.textContent = label + (nm ? ' · ' + nm : '') + (grp ? ' · 组 ' + grp : '');
    tipEl.style.display = 'block';
    tipEl.style.left = (e.clientX + 12) + 'px';
    tipEl.style.top = (e.clientY - 26) + 'px';
  });
  canvas.addEventListener('pointerleave', () => { if (tipEl) tipEl.style.display = 'none'; });
}

function applyZoom() {
  const k = CMP.k;
  // 左侧舞台缩放；右侧占位（#btnBuildNow）的缩放只在下面非占位分支设置
  const lst0 = $('#cmpLSt');
  if (lst0) lst0.style.transform = 'scale(' + k + ')';
  // 左侧 iframe 固定逻辑宽，右侧画布固定逻辑宽
  const lf = $('#cmpL');
  if (lf) { lf.style.width = CMP.vw + 'px'; lf.style.height = CMP.vh + 'px'; }
  const st = $('#cmpLSt');
  if (st) { st.style.width = CMP.vw + 'px'; st.style.height = CMP.vh + 'px'; }
  const rt = $('#cmpRSt');
  const canvas = $('#cmpRCanvas');
  if (rt && canvas && !canvas.querySelector('#btnBuildNow')) {
    rt.style.width = CMP.vw + 'px';
    rt.style.height = CMP.rvh + 'px';
    rt.style.transform = 'scale(' + k + ')';
    rt.style.transformOrigin = '0 0';
  }
  const zv = $('#zVal'); if (zv) zv.textContent = Math.round(k * 100) + '%';
}

function resetPlaceholderCmp() {
  CMP.vw = 1440; CMP.vh = 900;
  if (CMP.frames) CMP.frames = [];
  fitWidth();
  resetPlaceholderRight();
}
function resetPlaceholderRight() {
  const rt = document.getElementById('cmpRSt');
  const canvas = document.getElementById('cmpRCanvas');
  if (rt) { rt.style.transform = 'none'; rt.style.width = '100%'; rt.style.height = 'auto'; rt.style.minHeight = 'auto'; }
  if (canvas) { canvas.style.width = '100%'; canvas.style.height = 'auto'; canvas.style.minHeight = '320px'; canvas.style.display = 'flex'; canvas.style.alignItems = 'center'; canvas.style.justifyContent = 'center'; }
}
function fitWidth(tries) {
  const l = $('#cmpLSc'), r = $('#cmpRSc');
  if (!l) return;
  // 两侧取较窄的一边，保证同一个 k 两边都完整显示
  const avail = Math.min(l.clientWidth, r ? r.clientWidth : l.clientWidth) - 24;
  // 面板刚显示时宽度可能是 0，等两帧再算，否则会算出一个极小的 k
  if (avail < 80 && (tries || 0) < 8) {
    requestAnimationFrame(() => fitWidth((tries || 0) + 1));
    return;
  }
  if (avail < 80) return;
  CMP.k = Math.max(0.2, Math.min(1.5, avail / CMP.vw));
  applyZoom();
  if (document.getElementById('btnBuildNow')) resetPlaceholderRight();
}

function initCompareEvents() {
  const zi = $('#zIn'), zo = $('#zOut'), zf = $('#zFit'); // 控件已移除，保留判空
  if (zi) zi.onclick = () => { CMP.k = Math.min(2, CMP.k + 0.1); applyZoom(); };
  if (zo) zo.onclick = () => { CMP.k = Math.max(0.2, CMP.k - 0.1); applyZoom(); };
  if (zf) zf.onclick = fitWidth;

  // 两边各滚各的：不联动。要看同一处就分别滚。

  // 左 iframe 高度自适应内容
  const lf = $('#cmpL');
  if (lf) lf.addEventListener('load', () => {
    try {
      const d = lf.contentDocument;
      const h = Math.max(600, d.body.scrollHeight, d.documentElement.scrollHeight);
      CMP.vh = h;
      applyZoom();
    } catch (e) { /* 跨域忽略 */ }
  });

  // 窗口大小变了（尤其是全屏 / 退出全屏）必须重新按宽度缩放，
  // 否则 k 还停在旧窗口算出来的值，全屏后预览还是那么小。
  let rz = 0;
  window.addEventListener('resize', () => {
    clearTimeout(rz);
    rz = setTimeout(() => { if (!$('#cmpBox')?.hidden) fitWidth(); }, 90);
  });
}

async function loadSrc() {
  const t = TASKS.find(x => x.id === CUR);
  const box = $('#srcBox');
  if (!t || !t.htmlName) { box.textContent = '这条没有留存网页源文件。'; return; }
  box.textContent = '读取中…';
  try {
    const r = await fetch('/api/html?name=' + encodeURIComponent(t.htmlName), { headers: authHeaders() });
    if (!r.ok) throw new Error('读不到');
    const txt = await r.text();
    box.textContent = prettyHtml(txt);
  } catch (e) {
    box.textContent = '读不到这份网页源文件了。它可能在产物目录里被移动过。';
  }
}

// 产物目录名永远是 html-<hash>。htmlName 形如 import-mxey1cdr.html，
// 可读名（客户档案-3）只是 rp 文件名，不是目录 —— 以前拿它当目录，右栏就找不到 spec，显示空白。
function productDirOf(htmlName, rpName) {
  const m = String(htmlName || '').match(/^(?:import-|page-|deepseek_html_[\d_]+)?([a-z0-9]+)\.html?$/i);
  if (m) return 'html-' + m[1].toLowerCase();
  const h = String(htmlName || '').match(/^(html-[a-z0-9]+)/i);
  if (h) return h[1];
  return String(rpName || '').replace(/\.rp$/i, '') || null;
}

function previewUrl(p) {
  if (!p) return '';
  if (/^\/api\//.test(p)) return p;
  if (/^data:/.test(p)) return p;
  return '/api/preview?name=' + encodeURIComponent(p);
}

function prettyHtml(src) {
  let out = String(src).replace(/\r\n?/g, '\n').replace(/></g, '>\n<');
  const lines = out.split('\n');
  let depth = 0;
  const res = [];
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    if (/^<\//.test(t)) depth = Math.max(0, depth - 1);
    res.push('  '.repeat(depth) + t);
    const selfClose = /\/>$/.test(t) || /^<(!|meta|link|br|hr|img|input)/i.test(t);
    if (/^<[a-zA-Z]/.test(t) && !selfClose && !/^<\//.test(t) && !t.includes('</')) {
      depth = Math.min(depth + 1, 10);
    }
  }
  return res.join('\n');
}

/* ---------- 任务执行 ---------- */
function guessNameFromHtml(html) {
  try {
    const src = String(html || '');
    let m = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    let v = m && m[1] ? m[1] : '';
    if (!v) { m = src.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i); v = m && m[1] ? m[1] : ''; }
    v = String(v).replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!v) return '';
    // 纯标点/符号（如 "!!!"）不算有意义的名字，交给调用方回退到文件名或「导入的页面」
    let meaningful = v;
    try { meaningful = v.replace(/[\s\p{P}\p{S}]+/gu, ''); } catch (e) { meaningful = v.replace(/[\s!-\/:-@\[-`{-~·—…、。，！？；：（）【】《》“”‘’]+/g, ''); }
    if (!meaningful) return '';
    // 保留完整标题（任务行 CSS 负责省略，悬停 title 显示全文）；只防超长
    return v.slice(0, 120);
  } catch (e) { return ''; }
}

function newTask(kind, title) {
  // 新任务不继承上一次的生成模式（拖 HTML 进来就不该还停在上一次的「一步出原型」）
  if (kind === 'html') {
    const mb = document.querySelector('#mode > button[data-mode="html"]');
    if (mb) mb.click();
  }
  const t = {
    id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    kind, title: title || (kind === 'prompt' ? 'AI 生成' : 'HTML 转原型'),
    status: 'queued', time: Date.now()
  };
  TASKS.unshift(t);
  saveTasks();
  renderTasks();
  return t;
}

async function runQueue() {
  // 并发：默认同时跑 2 个（可在控制台 localStorage.setItem('cyrh.conc','3') 调整，上限 3）
  const CONC = getConc();
  if (TASKS.filter(t => t.status === 'running').length >= CONC) return;
  // 队列按提交顺序跑：TASKS 是 unshift 的，所以从尾部找最早的 queued
  const next = [...TASKS].reverse().find(t => t.status === 'queued');
  if (!next) return;
  LOG.push('runQueue start ' + next.title);
  next.status = 'running';
  next._t0 = Date.now();
  next.stage = '开始';
  next._ac = new AbortController();
  const signal = next._ac.signal;
  // 超时保护：本地转换超过 6 分钟仍无结果就判定超时，避免界面永久卡在「拆成元件」
  next._guard = setTimeout(() => {
    if (next.status === 'running' && !next._timedOut) {
      next._timedOut = true;
      try { next._ac.abort(); } catch (e) {}
      // 前端中止等待不代表后端停了：同时通知服务端取消对应任务
      post('/api/cancel', { id: next.id }).catch(() => {});
    }
  }, 360000);
  try {
    saveTasks();
    renderTasks();
    if (next.id === CUR) { show('running'); renderRun(next); }
  } catch (e) { LOG.push('ui-err ' + ((e && e.message) || e)); }

  try {
    let r;
    if (next.kind === 'prompt') {
      r = await postRetry('/api/generate', {
        prompt: next._prompt,
        mode: next._mode || 'html',
        rpVersion: (() => { const seg = $s('#genSeg'); const on = seg ? [...seg.children].find(b => b.classList.contains('on')) : null; return on ? Number(on.dataset.rp) === 11 ? 11 : 9 : undefined; })(),
        jobId: next.id,
        // 单次上限拦截后用户确认改用规格模式时，只对这一次任务覆盖 aiMode
        aiMode: next._genMode || undefined,
        // 用户在设计设定行改过的令牌/布局（没改就是 undefined，后端按模型规划走）
        designOverrides: (window._designPref && window._designPref()) || undefined,
        stage: (next._mode || 'html') === 'html' ? 'html' : undefined
      }, { signal }, 2);
    } else {
      // 再转一次/重转：页面刷新后 _html 已不在内存，从服务端取回上次保存的网页
      if (!next._html && next.htmlName) {
        try {
          const _h = await fetch('/api/html?name=' + encodeURIComponent(next.htmlName), { headers: authHeaders() });
          if (_h.ok) next._html = await _h.text();
        } catch (e) { LOG.push('refetch html fail ' + ((e && e.message) || e)); }
      }
      // 源网页是异步取回的：拿到后立刻重渲染运行页，否则左侧永远停在「没有留存源网页」的占位
      if (next._html && next.id === CUR && next.status === 'running') {
        try { show('running'); renderRun(next); } catch (e) {}
      }
      r = await uploadFile(next, signal);
      if (!r) throw new Error('这个任务正在转换中，请稍后再试');
    }
    if (r && r.canceled) throw Object.assign(new Error('已取消'), { canceled: true });
    const src = r.source || {};
    const rp = r.rpName || null;
    // 这一版实际按哪个 Axure 版本出的稿；降级时后端会带 rpWarning
    const _rvNum = Number(r.rpVersionUsed || r.rpVersion);
    const _rvUsed = (_rvNum === 9 || _rvNum === 11) ? _rvNum : (Number(CFG && CFG.rpVersion) === 9 ? 9 : 11);
    Object.assign(next, {
      status: 'done',
      stage: '完成',
      seconds: r.seconds || Math.round((r.elapsedMs || (Date.now() - next._t0)) / 1000),
      htmlName: r.htmlName || null,
      rpName: rp,
      rpSize: r.rpBytes || null,
      // 产品目录名优先取服务端返回的 rpPath 父目录（AI 生成的 htmlName 是 deepseek_xxx，推不出来）
      previewName: (r.rpPath ? String(r.rpPath).split(/[\\/]/).slice(-2, -1)[0] : null) || productDirOf(r.htmlName, rp),
      onServer: true,
      pages: src.pages || r.pages || null,
      nodes: src.nodes || r.nodes || null,
      srcW: src.w || null,
      srcH: src.h || null,
      images: src.images || null,
      // 本次实际走了哪条路（规格渲染 / 分块 / 单次），耗时与规模都记下来，详情里能看
      mode: r.mode || null,
      strategy: r.mode === 'spec' ? '规格渲染' : r.mode === 'chunked' ? '分块生成' : r.mode === 'single' ? '单次生成' : null,
      genMs: r.stats && r.stats.ms ? r.stats.ms : null,
      genStats: r.stats || null,
      genWarnings: r.warnings || [],
      genTried: r.tried || [],
      repaired: r.repaired || 0,
      // 需求优先：清单、逐条覆盖率、回炉记录、设计设定都留给结果页显示
      req: r.req || null,
      coverage: r.coverage || null,
      reqRepairs: r.reqRepairs || [],
      design: r.design || null,
      genVisual: r.visual || null,
      rpVersionUsed: _rvUsed,
      rpWarning: r.rpWarning || r.warning || null,
      livePage: r.livePage || next.livePage || null,
    });
    if (!next.rpWarning) delete next.rpWarning;
    if (next._swapped) { next.time = Date.now(); delete next._swapped; }
    // 标题以服务端结果为准（服务端对纯标点标题会回退到文件名/「导入的页面」，本地不要覆盖）
    if (next.kind !== 'prompt' && r.title) next.title = String(r.title);
    try {
      const plan = await api('/api/tree?name=' + encodeURIComponent(next.previewName || r.htmlName || ''));
      // 只要一个数：这页有多少条跳转
      if (plan && plan.frames && plan.frames[0] && Array.isArray(plan.frames[0].els)) {
        next.links = plan.frames[0].els.filter(e => e.link).length || null;
      }
    } catch { /* 拿不到就不显示 */ }
    if (r.preview && /^data:/.test(r.preview)) next.previewData = r.preview;
    // 每次转换都留一版，换文件重转不会把上一版弄丢
    if (rp) {
      next.versions = (next.versions || []).concat([{
        rpName: rp,
        previewName: next.previewName,
        nodes: next.nodes,
        pages: next.pages,
        seconds: next.seconds,
        time: Date.now(),
        rpVersionUsed: next.rpVersionUsed,
        rpWarning: next.rpWarning || null,
      }]).slice(-12);
    }
  } catch (e) {
    LOG.push('FAIL ' + ((e && e.message) || e));
    const _emsg = String((e && e.message) || e || '');
    if (next._timedOut) {
      next.status = 'failed';
      next.err = '转换超时（超过 6 分钟），可从任务上「重转一次」';
    } else if (next._canceled || (e && (e.canceled || e.name === 'AbortError'))) {
      next.status = 'canceled';
      next.stage = '已取消';
      next.err = '已取消';
    } else if (_unloading || /Failed to fetch|Load failed|NetworkError|fetch failed/i.test(_emsg)) {
      // 刷新/关窗/重启时在途请求被中断，不能把英文 TypeError 留给用户
      next.status = 'failed';
      next.err = '上次没跑完（窗口被关了）。重新拖一次文件就行。';
    } else {
      next.status = 'failed';
      next.err = friendly(_emsg);
      console.warn('[task fail]', next.title, next.err);
    }
  } finally {
    if (next._guard) { clearTimeout(next._guard); delete next._guard; }
    delete next._timedOut;
    delete next._ac;
    delete next._canceled;
    // 失败任务保留内存里的源网页，失败页「再试一次」才能真正重转（SH-191）；持久化不存 _html
    if (next.status !== 'failed') delete next._html;
    // 保留需求文本，供「重新生成」用
    if (next._prompt) next.prompt = next._prompt;
    delete next._prompt;
    delete next._t0;
    next._prog = null;
    saveTasks();
    renderTasks();
    if (next.id === CUR) selectTask(CUR);
    if (TASKS.some(t => t.status === 'queued')) setTimeout(runQueue, 80);
    // 跑完跟服务器对一次账：历史以服务器为准，前端只留缓存
    setTimeout(() => { syncHistory().catch(() => {}); }, 400);
  }
}

const LOG = (window.__log = window.__log || []);
async function uploadFile(t, signal) {
  LOG.push('uploadFile html=' + (t._html ? t._html.length : 'null'));
  if (!t._html) throw new Error('文件内容没读到。重新拖一次这个文件就行。');
  LOG.push('posting...');
  // 防重入：按任务单独加锁（并发 2 个任务时不能互相挡住）；请求结束即释放，不靠固定超时
  if (_uploadInFlight.has(t.id)) { toast('这个任务正在转换中，稍等一下'); return; }
  _uploadInFlight.add(t.id);
  try {
    const r = await post('/api/import-html', {
      html: t._html,
      name: t.title || 'page.html',
      jobId: t.id,
      // 上传路径用「设置里的默认版本」实时值（CFG），不看 AI 面板的临时选择，
      // 否则设置改成 11 之后上传仍可能带着旧面板的 9
      rpVersion: (() => { try { return Number(CFG && CFG.rpVersion) === 9 ? 9 : 11; } catch (e) { return undefined; } })()
    }, signal ? { signal } : undefined);
    LOG.push('posted rp=' + (r && r.rpName));
    return r;
  } finally {
    _uploadInFlight.delete(t.id);
  }
}
const _uploadInFlight = new Set();

/* ---------- 取消 ---------- */
// 先让界面立刻停下来（不计入队列、状态变灰），再告诉后端杀掉它 spawn 出去的
// Chrome / Python。即使后端没接住，前端这边也已经不再等了。
async function cancelTask(id) {
  const t = TASKS.find(x => x.id === id);
  if (!t) return;
  if (t.status !== 'running' && t.status !== 'queued') return;
  const wasRunning = t.status === 'running';
  t._canceled = true;
  t.status = 'canceled';
  t.stage = '已取消';
  t.err = '已取消';
  saveTasks();
  try { renderTasks(); } catch (e) {}
  if (t._ac) { try { t._ac.abort(); } catch (e) {} }
  if (wasRunning) {
    try {
      const r = await post('/api/cancel', { id: t.id });
      LOG.push('cancel ' + t.id + ' killed=' + ((r && r.killed) || 0));
      if (r && r.killed) toast('已停下（收掉 ' + r.killed + ' 个进程）');
      else toast('已停下');
    } catch (e) {
      LOG.push('cancel-err ' + ((e && e.message) || e));
      toast('已停下');
    }
  } else {
    toast('已从队列里拿掉');
  }
  if (t.id === CUR) selectTask(CUR);
  else runQueue();
}

/* ---------- 历史：以服务器为准 ---------- */
// 前端 localStorage 只是缓存：服务器上有这条就认服务器的字段，
// 服务器上没有（换了机器 / 清了盘）就在本地标一下，不再拿两套数据互相打架。
let syncTimer = null;
// 服务器上有、本机缓存里没有的任务（换机器 / 清了 localStorage / 窗口被删过）
// 按服务器为准补进列表 —— 否则客户端的「历史任务」会凭空消失，点都点不到。
let mergeTimer = null;
function mergeServerHistory() {
  if (mergeTimer) return mergeTimer;
  mergeTimer = (async () => {
    try {
      // 拉全量服务端历史：服务端是任务列表的权威来源，删掉的任务前端也要跟着消失
      let items = []; let page = 1; let r = { total: 0, pages: 1 };
      do {
        r = await api('/api/history?page=' + page + '&size=100');
        items = items.concat((r && r.items) || []);
        page++;
      } while (r && page <= Math.max(1, Math.min(50, Number(r.pages) || 1)));
      const serverIds = new Set(items.map(it => String(it.id || '').toLowerCase()).filter(Boolean));
      let added = 0;
      for (const it of items) {
        const id = String(it.id || '').toLowerCase();
        if (!id) continue;
        const _loc = TASKS.find(t => String(t.id).toLowerCase() === id);
        if (_loc) {
          // 本地已有的同一任务：标题以服务端为准（本地旧缓存可能还是截断/纯标点的标题）
          if (_loc.kind !== 'prompt' && it.title && _loc.title !== it.title) _loc.title = String(it.title);
          if (Array.isArray(it.warnings) && it.warnings.length) _loc.genWarnings = it.warnings;
          continue;
        }
        // 同一次生成的客户端行与历史行 id 可能不同：按产物名/网页名去重
        const rpKey = String(it.rpName || '').trim();
        const pvKey = String(it.htmlName || '').trim();
        if (rpKey && TASKS.some(t => String(t.rpName || '').trim() === rpKey)) continue;
        if (pvKey && TASKS.some(t => String(t.htmlName || '').trim() === pvKey && t.status === 'done')) continue;
        const kind = it.kind === 'prompt' ? 'prompt' : 'html';
        const _rv = Number(it.rpVersionUsed || it.rpVersion);
        // 服务端历史里的失败/运行中记录也要如实还原，不能一律当成已完成（后端重启恢复会写 status:'failed'）
        const _st = String(it.status || 'done').toLowerCase();
        const _isCanceled = _st === 'canceled' || _st === 'cancelled';
        const _isFail = _st === 'failed' || _st === 'error' || _isCanceled;
        const _isRun = _st === 'running' || _st === 'queued' || _st === 'pending';
        const _err = _isCanceled ? '已取消'
          : (_isFail ? (it.err || it.error || '上次没跑完（窗口被关了）。重新拖一次文件就行。') : null);
        TASKS.push({
          id,
          kind,
          title: it.title || (kind === 'prompt' ? 'AI 生成' : 'HTML 转原型'),
          status: _isFail ? (_isCanceled ? 'canceled' : 'failed') : (_isRun ? 'running' : 'done'),
          stage: _isRun ? ((_st === 'queued' || _st === 'pending') ? '排队中' : '转换中') : undefined,
          err: _err,
          htmlName: it.htmlName || null,
          rpName: it.rpName || null,
          prompt: it.prompt || it.source || null,
          rpSize: it.rpBytes || null,
          previewName: 'html-' + id,
          pages: it.pages || null,
          nodes: it.nodes || null,
          seconds: it.seconds || null,
          time: it.time ? (Date.parse(it.time) || Date.now()) : Date.now(),
          onServer: true,
          rpVersionUsed: (_rv === 9 || _rv === 11) ? _rv : undefined,
          rpWarning: it.rpWarning || it.warning || undefined,
          genWarnings: Array.isArray(it.warnings) ? it.warnings : [],
        });
        added++;
      }
      // 清掉本地缓存里“已完成但服务端已删除”的任务（测试样本清理后残留的根源）
      const before = TASKS.length;
      TASKS = TASKS.filter(t => {
        if (t.status !== 'done') return true;
        // 手工/本机旧记录（不是从服务器同步来的）不因服务端没有而清掉
        if (!t.onServer) return true;
        const id = String(t.id || '').toLowerCase();
        return id ? serverIds.has(id) : false;
      });
      const removed = before - TASKS.length;
      if (added || removed) {
        TASKS.sort((a, b) => (b.time || 0) - (a.time || 0));
        if (TASKS.length > 120) TASKS.length = 120;
        if (!TASKS.some(t => t.id === CUR)) CUR = TASKS[0] ? TASKS[0].id : null;
        saveTasks();
        renderTasks();
      }
      return r;
    } finally { mergeTimer = null; }
  })();
  return mergeTimer;
}
function syncHistory() {
  if (syncTimer) return syncTimer;
  syncTimer = (async () => {
    try {
      const r = await api('/api/history?page=1&size=200');
      const items = (r && r.items) || [];
      const byKey = new Map();
      const byId = new Map();
      const _ts = it => { const v = it && (it.time ?? it.mtime ?? it.updatedAt ?? it.t); if (typeof v === 'number') return v; if (typeof v === 'string') { const n = Date.parse(v); return Number.isFinite(n) ? n : 0; } return 0; };
      for (const it of items) {
        const k = it.rpName || it.rpPath || ('h:' + (it.title || ''));
        if (!byKey.has(k) || _ts(it) >= _ts(byKey.get(k))) byKey.set(k, it);
        const sid = String(it.id || it.jobId || '').toLowerCase();
        if (sid && (!byId.has(sid) || _ts(it) >= _ts(byId.get(sid)))) byId.set(sid, it);
      }
      let touched = 0;
      for (const t of TASKS) {
        const hitId = byId.get(String(t.id || '').toLowerCase());
        const hitRp = t.rpName
          ? (byKey.get(String(t.rpName).replace(/\.rp$/i, '') + '.rp') || byKey.get(t.rpName))
          : null;
        // 本地还在跑/排队，但服务端已判定失败（含重启恢复的「上次没跑完」）：同步成失败态
        if (hitId && (t.status === 'running' || t.status === 'queued' || t.status === 'pending')) {
          const _hst = String(hitId.status || '').toLowerCase();
          if (_hst === 'failed' || _hst === 'error' || _hst === 'canceled' || _hst === 'cancelled') {
            const _hc = _hst === 'canceled' || _hst === 'cancelled';
            t.status = _hc ? 'canceled' : 'failed';
            t.err = _hc ? '已取消' : (hitId.err || hitId.error || '上次没跑完（窗口被关了）。重新拖一次文件就行。');
            t.stage = _hc ? '已取消' : '失败';
            t.onServer = true;
            touched++;
            continue;
          }
        }
        // 本地还在跑/排队：只接受服务端失败，不接受旧完成态覆盖（CORE-124）
        if (['running', 'queued', 'pending'].includes(t.status)) continue;
        // 非完成态任务（上次没跑完/取消/还在跑）如果服务端已经有成品，恢复成完成态
        if (t.status !== 'done') {
          const cand = hitId && (hitId.rpName || hitId.rpPath) ? hitId : hitRp;
          if (cand && (cand.rpName || cand.rpPath) && cand.status !== 'failed') {
            const hrp = cand.rpName || String(cand.rpPath).split(/[\\/]/).pop();
            t.status = 'done';
            t.err = null;
            t.stage = '完成';
            t.rpName = hrp;
            t.htmlName = cand.htmlName || t.htmlName;
            if (cand.pages) t.pages = cand.pages;
            if (cand.nodes) t.nodes = cand.nodes;
            if (cand.seconds) t.seconds = cand.seconds;
            if (cand.rpBytes) t.rpSize = cand.rpBytes;
            t.previewName = t.previewName || (cand.rpPath ? String(cand.rpPath).split(/[\\/]/).slice(-2, -1)[0] : null) || productDirOf(t.htmlName, hrp);
            const hrv = Number(cand.rpVersionUsed || cand.rpVersion);
            if (hrv === 9 || hrv === 11) t.rpVersionUsed = hrv;
            if (cand.rpWarning || cand.warning) t.rpWarning = cand.rpWarning || cand.warning;
            t.onServer = true;
            touched++;
            continue;
          }
        }
        if (t.status !== 'done' || !t.rpName) continue;
        const hit = hitId && (hitId.rpName || hitId.rpPath) ? hitId : hitRp;
        if (hit) {
          const before = JSON.stringify([t.rpSize, t.pages, t.nodes, t.seconds]);
          if (hit.rpBytes) t.rpSize = hit.rpBytes;
          if (hit.pages) t.pages = hit.pages;
          if (hit.nodes) t.nodes = hit.nodes;
          if (hit.seconds) t.seconds = hit.seconds;
          const hrv = Number(hit.rpVersionUsed || hit.rpVersion);
          if ((hrv === 9 || hrv === 11) && t.rpVersionUsed !== hrv) { t.rpVersionUsed = hrv; touched++; }
          if ((hit.rpWarning || hit.warning) && !t.rpWarning) { t.rpWarning = hit.rpWarning || hit.warning; touched++; }
          if (t.kind === 'prompt' && !t.prompt && (hit.prompt || hit.source)) { t.prompt = hit.prompt || hit.source; touched++; }
          if (JSON.stringify([t.rpSize, t.pages, t.nodes, t.seconds]) !== before) touched++;
          t.onServer = true;
        }
      }
      if (touched) {
        saveTasks(); try { renderTasks(); } catch (e) {}
        if (CUR && TASKS.some(t => t.id === CUR)) { try { selectTask(CUR); } catch (e) {} }
      }
      return r;
    } finally {
      syncTimer = null;
    }
  })();
  return syncTimer;
}

// 给原生外壳用：关窗之前问一句这里还有几个任务在跑
window.__runningCount = () => TASKS.filter(t => ['queued', 'running'].includes(t.status)).length
  + ((window.CheckupUI && window.CheckupUI.isRunning && window.CheckupUI.isRunning()) ? 1 : 0);

// 这轮新增的几块样式（动的是 index.html 里没人管的部分：取消按钮 / 不确定态）
function injectLocalStyles() {
  if (document.getElementById('localStyles')) return;
  const css = `
  #steps .step.unk{color:var(--faint)}
  #steps .step.unk .r{border-color:var(--line-in);animation:none;background:none}
  #steps.unk::after{content:'';width:100%;height:2px;margin-top:4px;border-radius:2px;
    background-image:linear-gradient(90deg,transparent,var(--brand),transparent);
    background-size:45% 100%;background-repeat:no-repeat;animation:unkflow 1.15s linear infinite}
  @keyframes unkflow{0%{background-position:-45% 0}100%{background-position:145% 0}}
  .t-x{flex:none;margin-left:auto;font-size:10.5px;line-height:1;padding:3px 7px;border-radius:5px;
    border:1px solid var(--line);background:transparent;color:var(--muted);cursor:pointer;font-family:inherit}
  .t-x:hover{color:var(--danger);border-color:var(--danger);background:var(--danger-w)}
  #btnCancelRun{margin-top:22px;font-size:12px;padding:7px 15px;border-radius:7px;
    border:1px solid var(--line);background:transparent;color:var(--muted);cursor:pointer;font-family:inherit}
  #btnCancelRun:hover{color:var(--danger);border-color:var(--danger);background:var(--danger-w)}
  `;
  const el = document.createElement('style');
  el.id = 'localStyles';
  el.textContent = css;
  document.head.appendChild(el);
}

/* ---------- 新任务：顶栏两个直连按钮，不弹窗 ---------- */
function openAiPanel() {
  CK_OPEN_TOKEN++;
  CUR = null;
  CK_CUR = null;
  WS = 'ai';
  try { localStorage.setItem('cyrh.ws.v1', 'ai'); } catch (e) {}
  closeNewMenu();
  if (window.CheckupUI) window.CheckupUI.leave();
  // 新建任务从空白开始；「改文案重新生成」由按钮自己把原文案填回来
  { const ta = $('#ta'); if (ta) ta.value = ''; }
  show('ai');
  syncTabs('ai');
  renderTasks();
  updateAiNote();
  { const seg = $s('#genSeg'); if (seg) api('/api/config').then(c => {
    const v = Number(c && c.rpVersion) === 11 ? '11' : '9';
    [...seg.children].forEach(b => b.classList.toggle('on', b.dataset.rp === v));
  }).catch(() => {}); }
  setTimeout(() => { const t = $('#ta'); if (t) t.focus(); }, 60);
}
function setPickHint(kind) { window.__pickKind = kind || ''; }
let _pickLock = 0;
function openFilePicker() {
  const now = Date.now();
  if (now - _pickLock < 800) return; // 防连点重复弹原生选择框
  _pickLock = now;
  setPickHint('html');
  $('#fileIn').click();
}
function updateAiNote() {
  const el = $('#aiNote');
  if (!el) return;
  if (CFG.hasKey) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = esc(T('还没配 AI。这一步要用它生成网页，')) + '<a href="#" id="toSetNow" style="color:inherit;text-decoration:underline">' + esc(T('去设置')) + '</a>' + esc(T('填一个 Key。传 HTML 那条路不需要 AI，现在就能用。'));
  const a = $s('#toSetNow');
  if (a) a.onclick = e => { e.preventDefault(); openSet(); };
}

/* ---------- 提交 ---------- */
function submitFile(file) {
  if (!/\.html?$/i.test(file.name)) { toast('只支持 .html / .htm'); return; }
  // 0 字节文件在进入转换前明确拦下，不建任务
  if (!file.size) { toast('文件为空，请重新选择'); return; }
  // 与界面文案、后端请求体上限（8 MB）保持一致
  if (file.size > 8 * 1024 * 1024) { toast('文件超过 8 MB，先精简一下'); return; }
  const t = newTask('file', file.name.replace(/\.html?$/i, ''));
  CUR = t.id;
  saveTasks();
  try { renderTasks(); } catch (e) { console.warn('[renderTasks]', e); }
  try { show('running'); renderRun(t); } catch (e) { console.warn('[renderRun]', e); }
  // 必须在 drop 事件同步栈里把文本读出来，异步之后 File 可能已失效
  file.text().then(html => {
    t._html = html;
    // 本地规则取名：<title> → 第一个 h1 → 文件名
    const nm = guessNameFromHtml(html) || t.title;
    if (nm && nm !== t.title) { t.title = nm; saveTasks(); try { renderTasks(); } catch (e) {} }
    // 读文件发生在运行页渲染之后：拿到内容后立刻重渲染，预览不能一直停在占位提示
    try { if (t.id === CUR) { show('running'); renderRun(t); } } catch (e) {}
    runQueue();
  }).catch(err => {
    t.status = 'failed';
    const _em = String((err && err.message) || err || '');
    t.err = (/Failed to fetch|Load failed|NetworkError/i.test(_em) || _unloading)
      ? '上次没跑完（窗口被关了）。重新拖一次文件就行。'
      : '读不了这个文件：' + friendly(_em);
    saveTasks(); renderTasks();
    if (t.id === CUR) selectTask(CUR);
  });
}
/* 单次 HTML 生成的上限预判（与后端 parsePromptScale 同口径的轻量版）：
 * 单次生成只有一次模型输出，多页/每页多区块/大表格/多图表/长需求都会漏页或被截断。
 * 命中上限时在提交前拦下来，建议并可直接改用规格渲染模式。 */
function parsePromptScaleLite(text) {
  const s = String(text || '');
  const zhNum = (t) => {
    if (/^\d+$/.test(t)) return Number(t);
    const map = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    if (t === '十') return 10;
    if (t.length === 2 && map[t[0]] && map[t[1]]) return map[t[0]] * 10 + map[t[1]];
    if (t.length === 3 && t[1] === '十' && map[t[0]] && map[t[2]]) return map[t[0]] * 10 + map[t[2]];
    return map[t] || NaN;
  };
  let pages = 0;
  const rePage = /(\d+|[一二两三四五六七八九十]+)\s*(?:个|张)?\s*页(?:面)?/g;
  let m;
  while ((m = rePage.exec(s))) {
    const before = s.slice(Math.max(0, m.index - 2), m.index);
    if (/每\s*$/.test(before) || /第\s*$/.test(before)) continue;
    const n = zhNum(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 50) pages = Math.max(pages, n);
  }
  if (/多页|多页面|多个页面|页面之间|页面切换|每个页面|各页面/.test(s)) pages = Math.max(pages, 2);
  let perPage = 0;
  const mSec = /每\s*页\s*(\d+|[一二两三四五六七八九十]+)\s*个?\s*(?:内容)?\s*区块/.exec(s);
  if (mSec) { const n = zhNum(mSec[1]); if (Number.isFinite(n) && n > 0) perPage = n; }
  let tableRows = 0;
  const mRows = /(?:表格|列表|数据)[^，。；\n]{0,12}?(\d+)\s*行/.exec(s) || /(\d+)\s*行的?(?:表格|列表)/.exec(s);
  if (mRows) { const n = Number(mRows[1]); if (Number.isFinite(n) && n > 0) tableRows = n; }
  let charts = 0;
  const mCh = /(\d+|[一二两三四五六七八九十]+)\s*个?\s*(?:图表|折线图|柱状图|饼图)/.exec(s);
  if (mCh) { const n = zhNum(mCh[1]); if (Number.isFinite(n)) charts = n; }
  return { pages: Math.max(1, pages), perPage, tableRows, charts, chars: s.length };
}
function singleLimitReasons(text) {
  if (!(CFG.aiMode === 'single' || CFG.aiChunked === false)) return [];
  const sc = parsePromptScaleLite(text);
  const reasons = [];
  if (sc.pages > 1) reasons.push(L('约 ' + sc.pages + ' 页', 'about ' + sc.pages + ' pages'));
  if (sc.perPage >= 4) reasons.push(L('每页 ' + sc.perPage + ' 个区块', sc.perPage + ' sections per page'));
  if (sc.tableRows >= 8) reasons.push(L('表格 ' + sc.tableRows + ' 行', 'a table with ' + sc.tableRows + ' rows'));
  if (sc.charts >= 2) reasons.push(L(sc.charts + ' 个图表', sc.charts + ' charts'));
  if (sc.chars > 500) reasons.push(L('需求正文 ' + sc.chars + ' 字，输出容易截断', sc.chars + ' characters of requirements; output may get truncated'));
  return reasons;
}
function submitPrompt() {
  const v = ($('#ta').value || '').trim();
  if (!v) { toast('先写一句要什么页面'); return; }
  if (!CFG.hasKey) { toast('还没配 AI，去设置里填 Key'); return; }
  // 单次生成提交前上限拦截：超过单页/小体积承载范围时不要静默提交，先提示并允许改用规格模式
  const _limit = singleLimitReasons(v);
  let _forceSpec = false;
  if (_limit.length) {
    const ok = confirm(L('当前是「单次生成」，只适合单页、内容少的需求。\n\n你的需求超过单次上限：' + _limit.join('、') +
      '，继续单次生成可能漏页、缺区块或被截断。\n\n点「确定」改用「规格渲染」提交；点「取消」不提交（可精简需求或到设置里改默认 AI 模式）。',
      '“Single pass” only fits small single-page requests.\n\nYour request exceeds the single-pass limits: ' + _limit.join(', ') +
      '. Continuing with single pass may drop pages or sections, or get truncated.\n\nClick OK to submit with “Spec render”; click Cancel to stay unsubmitted (simplify the request or change the default AI mode in Settings).'));
    if (!ok) {
      toast('已拦住：单次生成可能漏页，请改用规格模式或精简需求');
      return;
    }
    _forceSpec = true;
  }
  const title = v.slice(0, 22).replace(/[。，,.、]/g, ' ').trim() || 'AI 生成';
  const t = newTask('prompt', title);
  t._prompt = v;
  t._mode = MODE === 'rp' ? 'axure' : MODE;
  if (_forceSpec) t._genMode = 'spec';
  CUR = t.id;
  saveTasks();
  try { renderTasks(); } catch (e) { console.warn('[renderTasks]', e); }
  try { show('running'); renderRun(t); } catch (e) { console.warn('[renderRun]', e); }
  runQueue();
}

/* ---------- 连接状态 ---------- */
async function refreshLive() {
  try {
    const c = await api('/api/config');
    CFG = c;
    showEngineBanner(false);
    try { fillAiModels(); } catch (e) { /* 忽略 */ }
    const d = await api('/api/doctor').catch(() => null);
    const dot = $('#dot'), txt = $('#liveText');
    // 状态口径（与 /api/doctor 契约一致）：baseOk=false 才算引擎有问题；
    // 引擎正常但 AI 未配置/不可达（ok=false、aiOk=false）只是中性提示，不能亮红点
    const baseBad = !d ? true : (d.baseOk === false || (d.ok === false && d.aiOk !== false && !d.aiError));
    if (baseBad) { dot.className = 'bad'; txt.textContent = T('引擎有问题'); }
    else if (!c.hasKey || (d && d.aiOk === false)) { dot.className = 'warn'; txt.textContent = T('能用（AI 未配置）'); }
    else { dot.className = 'ok'; txt.textContent = T('就绪'); }
    try {
      const _list = (c.models && c.models.length ? c.models : MODELS) || [];
      const am = _list.find(m => m.id === (c.activeModelId || ACTIVE_MODEL)) || _list[0] || {};
      const provName = am.provider === 'deepseek' ? 'DeepSeek' : (am.name || am.provider || '');
      const fl = $('#footL'); if (fl) fl.setAttribute('data-no-i18n', '');
      const readyTxt = T(c.hasKey ? '就绪' : '可以用，AI 未配置');
      const _pn = (provName === '默认' || provName === '默认服务商') ? T(provName) : provName;
      fl.textContent = readyTxt + (am.model ? ' · ' + _pn + ' · ' + am.model : '');
    } catch { const fl = $('#footL'); if (fl) fl.textContent = T(c.hasKey ? '就绪' : '可以用，AI 未配置'); }
    $('#footR').textContent = (c.outDir || '').replace(/^\/Users\/[^/]+/, '~');
    updateAiNote();
  } catch (e) {
    $('#dot').className = 'bad';
    $('#liveText').textContent = T('服务没起来');
    showEngineBanner(true);
  }
}

// 轻量探活：页面开着时本地服务被停掉，也要马上把状态改成红色 + 横幅，
// 服务恢复后在下一次轮询自动回到就绪（无需手动刷新页面）
let _engPolling = false;
async function pollEngine() {
  if (_engPolling) return;
  _engPolling = true;
  try {
    const r = await fetch('/api/health', { headers: authHeaders(), cache: 'no-store' });
    if (!r.ok) throw new Error('down');
    const dot = $('#dot');
    if (dot && dot.className === 'bad') { try { await refreshLive(); } catch (e) {} }
  } catch (e) {
    const dot = $('#dot'); if (dot) dot.className = 'bad';
    const lt = $('#liveText'); if (lt) lt.textContent = T('服务没起来');
    showEngineBanner(true);
  } finally { _engPolling = false; }
}

// 本地引擎断开：把「假死」变成可解释的状态，并给一个重试入口
function showEngineBanner(on) {
  let el = $('#engineBanner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'engineBanner';
    el.className = 'engine-banner';
    el.innerHTML = '<span data-no-i18n>' + esc(T('本地引擎没有响应，页面会暂时用不了。')) + '</span>' +
      '<button type="button" id="engineRetry" data-no-i18n>' + esc(T('重试连接')) + '</button>' +
      '<span class="eb-hint" data-no-i18n>' + esc(T('如果一直连不上：完全退出 裁页入画 再打开。')) + '</span>';
    document.body.appendChild(el);
    document.getElementById('engineRetry').onclick = () => {
      el.classList.add('busy');
      refreshLive().then(() => el.classList.remove('busy')).catch(() => el.classList.remove('busy'));
    };
  }
  el.hidden = !on;
}

if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => { showEngineBanner(false); });
}

/* ---------- 设置 / 关于 / 日志 ---------- */

function markDirty() {
  const d = $('#setDirty');
  if (d) d.hidden = false;
}

// 常见服务商的默认配置。选一个就把地址和模型填好，用户只需要粘 Key。
const PROVIDERS = [
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
  { id: 'qwen', name: '阿里通义千问', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'zhipu', name: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus' },
  { id: 'kimi', name: '月之暗面 Kimi', base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-32k' },
  { id: 'doubao', name: '字节豆包', base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-pro-32k' },
  { id: 'minimax', name: 'MiniMax', base: 'https://api.minimax.chat/v1', model: 'abab6.5s-chat' },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o' },
  { id: 'custom', name: '自定义（自己填地址和模型）', base: '', model: '' },
];

// 多套模型：用户想配几套配几套，AI 生成那边挑一个。
// MODELS 里 key 来自后端时是打码串，保存时原样回传，后端会认出打码并沿用旧值。
let MODELS = [];
let ACTIVE_MODEL = '';

function providerById(id) {
  return PROVIDERS.find(p => p.id === id) || PROVIDERS[PROVIDERS.length - 1];
}

function renderModels(harvest = true) {
  const box = $('#modelList');
  if (!box) return;
  // 重建前先把没保存的编辑收回：切换/删除模型时会重渲染，不能把正在填的字段丢掉
  // openSet 刚从服务端取回配置后必须传 false，否则旧 DOM 会把刚取的值覆盖回去
  if (harvest) try {
    box.querySelectorAll('.mcard').forEach(card => {
      const m = MODELS[Number(card.dataset.mi)];
      if (!m) return;
      card.querySelectorAll('[data-f]').forEach(inp => { m[inp.dataset.f] = inp.value; });
    });
  } catch (e) {}
  if (!MODELS.length) {
    // 停服/读取失败时不能显示成「还没有模型」，要让人知道是服务不可达（SH-109）
    if (window._SET_LOAD_FAILED) {
      box.innerHTML = '<div class="mcard"><div class="mhd"><b>连不上本地服务，模型列表没读出来</b></div>'
        + '<div class="mbody" style="display:block">服务可能刚断开或正在重启。稍等几秒后关掉设置重新打开；如果一直连不上，完全退出 裁页入画 再打开。</div></div>';
      return;
    }
    box.innerHTML = '<div class="mcard"><div class="mhd"><b>还没有模型</b></div>'
      + '<div class="mbody" style="display:block">点下面「添加一个模型」，填上服务商和 Key 就能用。</div></div>';
    return;
  }
  box.innerHTML = MODELS.map((m, i) => {
    const pv = providerById(m.provider);
    const on = m.id === ACTIVE_MODEL;
    return `<div class="mcard${on ? ' on' : ''}" data-mi="${i}" data-mid="${m.id}">
      <div class="mhd">
        <b data-no-i18n>${esc(m.name || pv.name)}</b>
        <span class="mtag" data-no-i18n>${esc(m.model || '未填模型')}</span>
        ${on ? '<span class="mon">正在用</span>' : ''}
        <span class="msp">
          <button class="btn2" data-act="exp" type="button">编辑</button>
          ${MODELS.length > 1 ? '<button class="btn2" data-act="del" type="button">删除</button>' : ''}
        </span>
      </div>
      <div class="mbody">
        <div class="mrow"><label>名字</label><input data-f="name" value="${esc(m.name || '')}" placeholder="随便起，自己认得出就行"></div>
        <div class="mrow"><label>服务商</label><select data-f="provider">${PROVIDERS.map(pp => `<option value="${pp.id}"${pp.id === m.provider ? ' selected' : ''}>${pp.name}</option>`).join('')}</select></div>
        <div class="mrow"><label>接口地址</label><input data-f="base" value="${esc(m.base || '')}" placeholder="https://api.deepseek.com/v1"></div>
        <div class="mrow"><label>API Key</label><div style="display:flex;gap:6px;flex:1;min-width:0"><input data-f="key" type="password" value="${esc(m.key || '')}" placeholder="粘贴 Key" style="flex:1;min-width:0"><button class="btn2" data-act="showkey" type="button" style="flex:none">显示</button></div></div>
        <div class="mrow"><label>模型名</label><input data-f="model" value="${esc(m.model || '')}" placeholder="deepseek-chat"></div>
        <div class="mrow" style="padding-top:2px;gap:8px">
          <button class="btn2" data-act="test" type="button">测试这个模型</button>
        </div>
      </div>
    </div>`;
  }).join('');

  box.querySelectorAll('.mcard').forEach(card => {
    const idx = Number(card.dataset.mi);
    const m = MODELS[idx];
    const hd = card.querySelector('.mhd');
    if (hd) hd.onclick = () => {
      if (card.classList.contains('exp')) return;
      if (m.id === ACTIVE_MODEL) return;
      ACTIVE_MODEL = m.id; markDirty(); renderModels();
    };
    card.querySelectorAll('[data-act]').forEach(btn => {
      btn.onclick = async () => {
        const act = btn.dataset.act;
        if (act === 'test') { testModel(m.id); }
        else if (act === 'use') { ACTIVE_MODEL = m.id; markDirty(); renderModels(); }
        else if (act === 'exp') { card.classList.toggle('exp'); }
        else if (act === 'showkey') {
          const inp = card.querySelector('input[data-f="key"]');
          if (!inp) return;
          const show = inp.type === 'password';
          inp.type = show ? 'text' : 'password';
          btn.textContent = show ? '隐藏' : '显示';
          // 出于安全，本地接口不再回显明文 Key；输入新 Key 即可覆盖
          if (show && /^••••/.test(inp.value)) {
            try {
              const r = await post('/api/model-key', { id: m.id });
              toast((r && r.message) || '出于安全考虑不回显明文 Key；直接输入新 Key 即可覆盖');
            } catch (e) { /* 忽略 */ }
          }
        }
        else if (act === 'del') {
          // 按卡片上的 data-mid 精确删，别用重渲染后可能错位的下标
          const mid = card.dataset.mid || m.id;
          const target = MODELS.find(x => x.id === mid);
          if (!target) return;
          if (!confirm('删除模型「' + (target.name || target.model || mid) + '」？')) return;
          MODELS = MODELS.filter(x => x.id !== mid);
          if (ACTIVE_MODEL === mid) ACTIVE_MODEL = MODELS[0]?.id || '';
          markDirty(); renderModels();
        }
      };
    });
    card.querySelectorAll('[data-f]').forEach(inp => {
      inp.oninput = () => {
        const f = inp.dataset.f;
        m[f] = inp.value;
        if (f === 'provider') {
          const pv = providerById(inp.value);
          // 换服务商就把地址和模型名一起换成新服务商的默认值，不保留上一个服务商/自定义的旧值
          if (pv.id !== 'custom') {
            m.base = pv.base;
            m.model = pv.model;
            const card2 = inp.closest('.mcard');
            if (card2) {
              card2.querySelector('[data-f="base"]').value = m.base;
              card2.querySelector('[data-f="model"]').value = m.model;
              const tag = card2.querySelector('.mtag');
              if (tag) tag.textContent = m.model || '未填模型';
            }
          }
        }
        markDirty();
        // 名字/模型名改了要更新标题，但别把焦点抢走
        if (f === 'name' || f === 'model') {
          const hd = card.querySelector('.mhd b');
          if (hd && f === 'name') hd.textContent = inp.value || T('未命名');
          const tag = card.querySelector('.mtag');
          if (tag && f === 'model') tag.textContent = inp.value || '未填模型';
        }
      };
      inp.onchange = () => { if (inp.dataset.f === 'provider') renderModels(); };
    });
  });
}

function addModel() {
  const id = 'm-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  MODELS.push({ id, name: '新模型', provider: 'deepseek', base: 'https://api.deepseek.com/v1', model: 'deepseek-flash', key: '' });
  // 新加的模型不抢「正在用」：只有原本一个模型都没有时才设成当前
  if (!ACTIVE_MODEL && MODELS.length === 1) ACTIVE_MODEL = id;
  markDirty();
  renderModels();
  const cards = $$('#modelList .mcard');
  const last = cards[cards.length - 1];
  if (last) { last.classList.add('exp'); last.scrollIntoView({ block: 'nearest' }); }
}

// AI 面板上那排模型：只列填了 Key 的，选谁就用谁
function fillAiModels(pick) {
  const sel = $('#aiModel');
  if (!sel) return '';
  const list = (CFG && CFG.models) || [];
  const usable = list.filter(m => m.hasKey);
  if (!usable.length) {
    sel.innerHTML = '<option value="">还没配模型</option>';
    sel.disabled = true;
    sel.style.display = 'none';
    return '';
  }
  sel.style.display = '';
  sel.disabled = false;
  const cur = pick || (CFG && CFG.activeModelId) || usable[0].id;
  const m0 = !!window.__M0_SHELL__;
  sel.title = m0 ? (usable.length > 1 ? L('生成使用的模型（共 ' + usable.length + ' 个已配置，可在「设置 → 模型」里管理）', 'Model for generation (' + usable.length + ' configured; manage in Settings → Model)') : L('生成使用的模型（在「设置 → 模型」里添加或切换）', 'Model for generation (add or switch in Settings → Model)')) : L('用哪套模型生成', 'Model for generation');
  if (m0) sel.setAttribute('aria-label', L('生成使用的模型', 'Model for generation'));
  sel.innerHTML = usable.map(m => `<option data-no-i18n value="${esc(m.id)}"${m.id === cur ? ' selected' : ''}>${m0 ? L('模型：', 'Model: ') : ''}${esc(m.name || m.model || m.id)}</option>`).join('');
  return usable.some(m => m.id === cur) ? cur : usable[0].id;
}

async function testModel(id) {
  const out = $('#modelTestOut');
  const m = MODELS.find(x => x.id === id);
  if (!m) return;
  if (out) { out.className = 'mtest'; out.textContent = L('正在试「' + (m.name || m.model || id) + '」…', 'Testing “' + (m.name || m.model || id) + '”…'); }
  if (!m.key) {
    if (out) { out.className = 'mtest bad'; out.textContent = L('「' + (m.name || id) + '」还没填 API Key —— 展开这张卡，在「API Key」里贴上再测', '“' + (m.name || id) + '” has no API Key yet — expand this card, paste it into “API Key”, and test again'); }
    return;
  }
  try {
    await post('/api/config', { models: MODELS, activeModelId: ACTIVE_MODEL });
    const r = await post('/api/test-model', { id });
    // 后端以 {ok:false, error} 表示失败，不能因为 HTTP 200 就显示“通了”
    if (!r || r.ok === false) {
      const why = (r && (r.error || r.message)) || '没有返回结果';
      if (out) { out.className = 'mtest bad'; out.textContent = L('「' + (m.name || id) + '」没通：' + friendly(why), '“' + (m.name || id) + '” failed: ' + friendly(why)); }
      return;
    }
    if (out) { out.className = 'mtest ok'; out.textContent = L('「' + (m.name || id) + '」通了 · ' + (r.model || m.model) + ' · ' + (r.ms || 0) + ' ms', '“' + (m.name || id) + '” OK · ' + (r.model || m.model) + ' · ' + (r.ms || 0) + ' ms'); }
  } catch (e) {
    if (out) { out.className = 'mtest bad'; out.textContent = L('「' + (m.name || id) + '」没通：' + friendly(e.message), '“' + (m.name || id) + '” failed: ' + friendly(e.message)); }
  }
}

function fillProviders(curBase) {
  const sel = $('#cfgProv');
  if (!sel) return;
  sel.innerHTML = PROVIDERS.map(p => `<option value="${p.id}">${p.name}</option>`).join('');
  const hit = PROVIDERS.find(p => p.base && curBase && curBase.replace(/\/$/, '') === p.base.replace(/\/$/, ''));
  sel.value = hit ? hit.id : (curBase ? 'custom' : 'deepseek');
  sel.onchange = () => {
    const p = PROVIDERS.find(x => x.id === sel.value);
    if (!p || p.id === 'custom') {
      $('#cfgBase').removeAttribute('readonly');
      $('#cfgModel').removeAttribute('readonly');
      return;
    }
    $('#cfgBase').value = p.base;
    $('#cfgModel').value = p.model;
    $('#cfgBase').setAttribute('readonly', '');
    $('#cfgModel').setAttribute('readonly', '');
  };
  sel.onchange();
}

// 设置的分区切换：左栏高亮 + 右栏换屏
function setSec(name) {
  const nav = $('#setNav');
  if (nav) $$('#setNav button').forEach(b => b.classList.toggle('on', b.dataset.sec === name));
  $$('.set-sec').forEach(s => s.classList.toggle('on', s.dataset.sec === name));
  const body = $('#setBody');
  if (body) body.scrollTop = 0;
  // 顶栏动作只对当前分栏有意义：测试连接只在「模型」；保存在通用/模型/产物；「关于」没有可保存项
  const page = $('#setPage'); if (page) page.dataset.sec = name;
  const testBtn = $('#btnSetTest'); if (testBtn) testBtn.hidden = name !== 'model';
  const saveBtn = $('#btnSetSave'); if (saveBtn) saveBtn.hidden = name === 'about';
}
// 「关于」显示内容：版本、构建时间、平台、更新日志、反馈等（设置页与关于对话框共用）
function aboutHtml(a, localFailed = 0) {
  const en = isEnUi();
  const L = (zh, e) => en ? e : zh;
  const fmtTime = t => {
    if (!t) return '—';
    const d = new Date(t);
    return isNaN(d.getTime()) ? String(t) : d.toLocaleString(isEnUi() ? 'en-US' : 'zh-CN', { hour12: false });
  };
  const ext = (url, label) => url
    ? `<a href="#" data-ext="${esc(url)}" style="color:var(--ink);text-decoration:underline">${esc(label)}</a>`
    : '—';
  const total = (a.total || 0) + localFailed;
  const failed = (a.failed || 0) + localFailed;
  const done = a.done || 0;
  return `
    <div class="kv"><span>${L('版本', 'Version')}</span><span>${esc(a.version || '—')}</span></div>
    <div class="kv"><span>${L('构建时间', 'Built')}</span><span>${esc(a.buildTime ? fmtTime(a.buildTime) : '—')}</span></div>
    <div class="kv"><span>${L('平台', 'Platform')}</span><span>${esc((a.platformLabel || a.platform || '—') + (a.arch ? ' · ' + a.arch : ''))}</span></div>
    <div class="kv"><span>${L('数据目录', 'Data folder')}</span><span>${esc((a.dataDir || '').replace(/^\/Users\/[^/]+/, '~') || '—')}</span></div>
    <div class="kv"><span>${L('产物目录', 'Output folder')}</span><span>${esc((a.outDir || '').replace(/^\/Users\/[^/]+/, '~') || '—')}</span></div>
    <div class="kv"><span>${L('累计生成', 'Total runs')}</span><span>${en ? `${total} (Success ${done}, Failed ${failed})` : `${total} 条（成功 ${done}，失败 ${failed}）`}</span></div>
    <div class="kv"><span>${L('最早记录', 'First run')}</span><span>${a.since ? esc(fmtTime(a.since)) : '—'}</span></div>
    <div class="kv"><span>${L('更新日志', 'Changelog')}</span><span>${ext(a.changelog || a.site, L('查看更新日志', 'View changelog'))}</span></div>
    <div class="kv"><span>${L('历史版本', 'Releases')}</span><span>${ext(a.releases, 'GitHub Releases')}</span></div>
    <div class="kv"><span>${L('反馈', 'Feedback')}</span><span>${ext(a.feedback, L('问题反馈 / 提建议', 'Feedback / suggestions'))}</span></div>
    <div class="kv"><span>${L('官网', 'Website')}</span><span>${ext(a.site, L('青藤坊官网', 'Qingtengfang'))}</span></div>`;
}
function bindAboutExtLinks(root) {
  if (!root) return;
  root.querySelectorAll('[data-ext]').forEach(a => {
    a.onclick = e => {
      e.preventDefault();
      post('/api/open-url', { url: a.dataset.ext }).catch(() => toast('打不开链接'));
    };
  });
}
// 「关于」分区的数据：版本、产物目录、累计生成
async function loadSetAbout() {
  const box = $('#setAbout');
  if (!box) return;
  try {
    const a = await api('/api/about');
    box.innerHTML = aboutHtml(a);
    bindAboutExtLinks(box);
  } catch (e) {
    box.innerHTML = `<div class="kv"><span>${isEnUi() ? 'Failed to load' : '读取失败'}</span><span>${esc(friendly(e.message))}</span></div>`;
  }
}

let SET_SNAP = '';
let SET_BUSY = false;
let SET_SRV = null;   // 打开设置时服务端的模型/选项快照，取消时回滚用
let SET_OPEN = false; // 设置页是否正显示在主区域（不是弹窗）
let SET_RETURN_FOCUS = null; // 进入设置页前的焦点，返回后还原
function settingsSnapshot() {
  const rpBtn = $$('#rpSeg button').find(b => b.classList.contains('on'));
  return JSON.stringify({
    models: MODELS, active: ACTIVE_MODEL, out: ($('#cfgOut') || {}).value || '',
    rp: (rpBtn && rpBtn.dataset.rp) || '9',
    aiMode: ($('#cfgAiMode') || {}).value || 'auto',
    lang: ($('#cfgLang') || {}).value || 'auto',
    usage: !!($('#cfgUsage') && $('#cfgUsage').checked)
  });
}
function showSetErr(e) {
  const en = isEnUi();
  let el = document.getElementById('setErrBox');
  if (!el) {
    el = document.createElement('div');
    el.id = 'setErrBox';
    el.className = 'set-err';
    const body = $('#setBody');
    if (body) body.prepend(el); else return;
  }
  const raw = String((e && e.message) || e || '');
  const perm = /EACCES|EPERM|EROFS|E_OUT_READONLY|E_DISK_FULL|permission denied|read-only file system|只读文件系统|没有写入权限|写入权限/i.test(raw);
  el.innerHTML = '';
  const txt = document.createElement('span');
  txt.textContent = friendly(raw);
  el.appendChild(txt);
  if (perm) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn2'; b.id = 'btnOpenSysSet';
    b.textContent = T('打开系统设置');
    b.onclick = openSystemSettings;
    el.appendChild(b);
  }
  el.hidden = false;
  const body = $('#setBody');
  if (body) body.scrollTop = 0;
}
function clearSetErr() { const el = document.getElementById('setErrBox'); if (el) { el.hidden = true; el.innerHTML = ''; } }
function openSystemSettings() {
  const en = isEnUi();
  const fail = () => toast(en ? 'Could not open System Settings. Open it manually: System Settings › Privacy & Security.'
    : '没能自动打开系统设置，请手动打开：系统设置 › 隐私与安全性');
  // 优先调用后端新增的专用接口；没有时回退到系统设置 URL（后端 open-url 若拒绝则提示手动）
  const tryUrl = () => {
    Promise.resolve(post('/api/open-system-settings', {})).then(r => {
      if (r && r.ok === false) throw new Error(r.error || 'failed');
      toast(en ? 'Opened System Settings' : '已打开系统设置');
    }).catch(() => {
      Promise.resolve(post('/api/open-url', { url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders' }))
        .then(r => {
          if (!r || r.ok === false) throw new Error('failed');
          toast(en ? 'Opened System Settings' : '已打开系统设置');
        }).catch(fail);
    });
  };
  tryUrl();
}

// 设置页显示/隐藏：只切换主区域（#main）里的 content 与 #setPage，
// 主区域其它视图用 CSS 隐藏、DOM 与状态原样保留，返回后任务/排队/输出/AI 草稿都还在。
function setPageShow(on) {
  const page = $('#setPage'), main = $('#main');
  if (!page || !main) return;
  SET_OPEN = !!on;
  page.hidden = !SET_OPEN;
  main.classList.toggle('is-settings', SET_OPEN);
  document.body.classList.toggle('set-open', SET_OPEN);
  // M0 的源网页预览舞台（#m0Stage）挂在 body 上，不在 #main 里；切换设置页时同步收起/恢复，
  // 否则离开结果页进入设置后，旧的页面 iframe 会继续浮在设置页上面。
  try { if (window.__M0__ && typeof window.__M0__.syncStage === 'function') window.__M0__.syncStage(); } catch (e) { /* 忽略 */ }
  if (SET_OPEN) { const tip = document.getElementById('cmpTip'); if (tip) tip.style.display = 'none'; }
  const gear = $('#btnSet');
  if (gear) {
    gear.classList.toggle('on', SET_OPEN);
    gear.setAttribute('aria-pressed', SET_OPEN ? 'true' : 'false');
  }
}
function closeSetPage() {
  if (!SET_OPEN) return;
  setPageShow(false);
  const ret = SET_RETURN_FOCUS;
  SET_RETURN_FOCUS = null;
  try {
    if (ret && ret.isConnected && typeof ret.focus === 'function' && ret !== document.body) { ret.focus({ preventScroll: true }); return; }
  } catch (e) { /* 忽略 */ }
  try { const g = $('#btnSet'); if (g) g.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
}

async function openSet() {
  if (SET_OPEN) return; // 已在设置页：不重复加载、不重置正在编辑的草稿
  SET_RETURN_FOCUS = document.activeElement;
  setSec('model');
  clearSetErr();
  window._SET_LOAD_FAILED = false;
  setPageShow(true);
  try {
    const c = await api('/api/config');
    if (!SET_OPEN) return; // 加载期间已经返回：不改动界面
    window._SET_LOAD_FAILED = false;
    const _rp = Number(c.rpVersion) === 11 ? '11' : '9';
    $$('#rpSeg button').forEach(b => b.classList.toggle('on', b.dataset.rp === _rp));
    // 后端对全新数据目录会自动迁移出一条默认模型卡（m-default / deepseek-chat）；
    // 对使用者来说这等于「还没配过模型」，设置里应显示空态引导而不是一张假模型卡
    const _cms = Array.isArray(c.models) ? JSON.parse(JSON.stringify(c.models)) : [];
    MODELS = _cms.filter(m => !(m && m.id === 'm-default' && !m.hasKey && !m.key && (m.provider === 'custom' || !m.provider)));
    ACTIVE_MODEL = c.activeModelId || MODELS[0]?.id || '';
    if (!MODELS.some(m => m.id === ACTIVE_MODEL)) ACTIVE_MODEL = MODELS[0]?.id || '';
    // 刚取回服务端配置：不能从旧 DOM 采集值回写 MODELS
    renderModels(false);
    const oc = $('#cfgOut');
    if (oc) oc.value = c.outDir || '';
    const am = $('#cfgAiMode');
    if (am) am.value = ['auto', 'spec', 'chunked', 'single'].includes(c.aiMode) ? c.aiMode : 'auto';
    const lg = $('#cfgLang');
    if (lg) lg.value = ['auto', 'zh-CN', 'en-US'].includes(c.language) ? c.language : 'auto';
    const uc = $('#cfgUsage');
    const usageOn = c.usageEnabled !== undefined ? !!c.usageEnabled : c.usageStats !== false;
    if (uc) uc.checked = usageOn;
    SET_SRV = JSON.parse(JSON.stringify({
      models: MODELS, active: ACTIVE_MODEL, rp: _rp,
      out: oc ? oc.value : '', aiMode: am ? am.value : 'auto', lang: lg ? lg.value : 'auto', usage: usageOn
    }));
  } catch (e) {
    // 读配置失败（多半是停服）：不能静化成空列表，要给出人话原因（SH-109）
    window._SET_LOAD_FAILED = true;
    MODELS = []; ACTIVE_MODEL = '';
    try { renderModels(false); } catch (e2) {}
    showSetErr(new Error('连不上本地服务（可能刚断开或正在重启）'));
  }
  if (!SET_OPEN) return;
  const oh = $('#outHint');
  if (oh) { oh.style.color = 'var(--muted)'; oh.textContent = '换位置时，已有文件会一并迁移。'; }
  const _dirty = $('#setDirty'); if (_dirty) _dirty.hidden = true;
  SET_SNAP = settingsSnapshot();
  loadSetAbout();
  // 设置页打开后把焦点放到页标题（不是某个按钮），键盘/读屏从页头开始，也不会给「添加一个模型」画出焦点环
  setTimeout(() => { if (!SET_OPEN) return; const b = $('#setTitle'); if (b) { try { b.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } } }, 30);
}
async function applyOutDir(dir) {
  const hint = $('#outHint');
  if (hint) { hint.textContent = '正在搬文件，别关窗口…'; hint.style.color = 'var(--warn)'; }
  try {
    const r = await post('/api/outdir', { dir });
    if (hint) {
      hint.style.color = 'var(--muted)';
      hint.textContent = r.same ? L('位置没变', 'Location unchanged') :
        L('已搬 ' + r.moved + ' 项' + (r.skipped ? '，' + r.skipped + ' 项因为重名跳过' : '') + '。',
          'Moved ' + r.moved + (r.moved === 1 ? ' item' : ' items') + (r.skipped ? '; skipped ' + r.skipped + (r.skipped === 1 ? ' item' : ' items') + ' with a name conflict' : '') + '.');
    }
    toast('产物位置已更新');
    refreshLive();
  } catch (e) {
    if (hint) { hint.style.color = 'var(--danger)'; hint.textContent = friendly(e.message); }
    toast(friendly(e.message));
  }
}
async function saveSet() {
  if (SET_BUSY) return;
  const rpBtn = $$('#rpSeg button').find(b => b.classList.contains('on'));
  // 设置里存的是「设置面板」的选择；以前误读了 AI 面板的临时选择，导致设置永远不生效
  const _genRp = rpBtn && Number(rpBtn.dataset.rp) === 11 ? 11 : 9;
  const _aiMode = $('#cfgAiMode') && ['auto', 'spec', 'chunked', 'single'].includes($('#cfgAiMode').value) ? $('#cfgAiMode').value : 'auto';
  const _lang = $('#cfgLang') && ['auto', 'zh-CN', 'en-US'].includes($('#cfgLang').value) ? $('#cfgLang').value : 'auto';
  const _usage = !!($('#cfgUsage') && $('#cfgUsage').checked);
  const body = { models: MODELS, activeModelId: ACTIVE_MODEL, rpVersion: _genRp, aiMode: _aiMode, language: _lang, usageStats: _usage };
  SET_BUSY = true;
  const _saveBtn = $s('#btnSetSave');
  if (_saveBtn) { _saveBtn.disabled = true; _saveBtn.setAttribute('aria-busy', 'true'); }
  try {
    const _saved = await post('/api/config', body);
    const _usageOn = !!(_saved && (_saved.usageEnabled !== undefined ? _saved.usageEnabled : _saved.usageStats));
    CFG = { ...(CFG || {}), usageStats: _usageOn, usageEnabled: _usageOn };
    // 关闭后立即生效；重新开启时如果页面正可见，从这里开始新的活跃区间
    if (_usageOn && document.visibilityState === 'visible') usageActive('start', 'visible');
    // 语言立即生效（服务端按配置返回解析后的界面语言）
    const _newLang = (_saved && _saved.uiLang) || (_lang === 'en-US' ? 'en-US' : _lang === 'zh-CN' ? 'zh-CN' : uiLang());
    try { if (window.__i18n) window.__i18n.setLang(_newLang); } catch (e) {}
    const _d = $('#setDirty'); if (_d) _d.hidden = true;
    clearSetErr();
    SET_SNAP = settingsSnapshot(); // 已保存的值就是新的基准，之后取消不再提示
    closeSetPage();
    toast('设置已保存');
    // 保存后立刻刷新本地配置，上传路径才不会拿着旧的默认版本
    try { CFG = await api('/api/config'); } catch (e) { /* 忽略 */ }
    refreshLive();
    loadSetAbout();
  } catch (e) {
    setSec('model');
    showSetErr(e);
    toast(friendly(e.message));
    // 保存失败多半是服务停了：顺手刷新连接状态，让顶栏圆点/红横幅同步
    try { refreshLive(); } catch (_) {}
  } finally {
    SET_BUSY = false;
    if (_saveBtn) { _saveBtn.disabled = false; _saveBtn.removeAttribute('aria-busy'); }
  }
}
async function openAbout() {
  const box = $('#aboutBody');
  box.innerHTML = '<div class="kv"><span>版本</span><span>读取中…</span></div>';
  $s('#dlgAbout').showModal?.();
  try {
    const a = await api('/api/about');
    box.innerHTML = aboutHtml(a) + `\n<div class="kv"><span>AI</span><span>${CFG.hasKey ? (isEnUi() ? 'Configured' : '已配置') : (isEnUi() ? 'Not configured' : '未配置')}</span></div>`;
    bindAboutExtLinks(box);
  } catch (e) {
    box.innerHTML = '<div class="kv"><span>' + (isEnUi() ? 'Failed to load' : '读取失败') + '</span><span>' + esc(friendly(e.message)) + '</span></div>';
  }
}
async function openLogs() {
  $s('#dlgLogs').showModal?.();
  const box = $('#logList');
  box.innerHTML = esc(T('读取中…'));
  try {
    const r = await api('/api/logs?limit=80');
    const items = r.items || r || [];
    if (!items.length) { box.textContent = T('还没有记录。'); return; }
    box.innerHTML = items.map(x => {
      const t = x.time ? new Date(x.time) : null;
      const ago = t ? relTime(t) : '';
      const state = String(x.state || x.status || 'done');
      const ok = !(state === 'fail' || state === 'failed' || state === 'error' || x.error);
      const s = !ok ? String(x.error || '失败').slice(0, 80) : x.seconds ? x.seconds + 's' : '完成';
      return `<div class="logrow${ok ? '' : ' err'}"><span class="lt">${esc(T(ago))}</span><span class="ln" data-no-i18n>${esc(x.title || x.source || '—')}</span><span class="ls">${esc(T(s))}</span></div>`;
    }).join('');
  } catch (e) {
    box.textContent = T(friendly(e.message));
  }
}
function relTime(d) {
  const s = Math.floor((Date.now() - d.getTime()) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  return Math.floor(s / 86400) + ' 天前';
}

/* ---------- 拖拽 ---------- */
let dragDepth = 0;
function bindDrop() {
  const veil = $('#dropveil');
  window.addEventListener('dragenter', e => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault(); dragDepth++; veil.classList.add('on');
  });
  window.addEventListener('dragover', e => e.preventDefault());
  // 拖拽被 Esc / 窗口失焦 / 系统取消时不会有 dragleave，遮罩会常驻把界面挡死
  window.addEventListener('dragend', () => { dragDepth = 0; veil.classList.remove('on'); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && dragDepth > 0) { dragDepth = 0; veil.classList.remove('on'); } });
  window.addEventListener('blur', () => { dragDepth = 0; veil.classList.remove('on'); });
  window.addEventListener('dragleave', e => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) veil.classList.remove('on');
  });
  window.addEventListener('drop', e => {
    e.preventDefault(); dragDepth = 0; veil.classList.remove('on');
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;

    submitFile(f);
  });
}

/* ---------- 初始化 ---------- */
function bind() {
  $s('#taskQ').oninput = () => renderTasks();
  $s('#btnFold').onclick = () => {
    const s = $('#side');
    s.classList.toggle('fold');
    localStorage.setItem('cyrh.fold', s.classList.contains('fold') ? '1' : '');
    setTimeout(fitWidth, 60);
    // 对比页的源网页是独立定位的 iframe 舞台，侧栏变化后让主区立即重新贴合
    setTimeout(() => { try { if (window.__M0__ && typeof window.__M0__.syncStage === 'function') window.__M0__.syncStage(); } catch (e) {} }, 0);
  };
  if (localStorage.getItem('cyrh.fold')) $('#side')?.classList.add('fold');
  document.addEventListener('contextmenu', e => e.preventDefault());
  $('#cmpL')?.addEventListener('load', () => {
    try { $('#cmpL').contentDocument.addEventListener('contextmenu', e => e.preventDefault()); } catch (e) {}
  });
  $('#htmlFrame')?.addEventListener('load', () => {
    try { $('#htmlFrame').contentDocument.addEventListener('contextmenu', e => e.preventDefault()); } catch (e) {}
  });
  document.addEventListener('keydown', e => {
    if (SET_OPEN) return; // 设置页是独立页面：不响应折叠侧栏等主界面快捷键
    if (document.querySelector('dialog[open]')) return; // 关于/日志等原生对话框打开时不响应主界面快捷键
    const hm = document.getElementById('m0ModeHelpMask'); if (hm && !hm.hidden) return; // 帮助弹层打开时
    if (document.body.classList.contains('m0-full')) return; // 全屏时不改主界面
    if ((e.metaKey || e.ctrlKey) && e.key === '\\') { e.preventDefault(); $s('#btnFold').click(); }
  });
  $s('#btnNewTask').onclick = () => {
    // 新建只回到空白起始页；具体做什么用顶部四个模式标签切换，文件由用户自己选
    if (SET_OPEN) {
      const c = $s('#btnSetCancel');
      if (c) c.click();
      if (SET_OPEN) return;
    }
    setWorkspace('file');
  };
  $s('#btnNewAi').onclick = openAiPanel;
  $s('#btnNew2').onclick = openFilePicker;
  $s('#btnNew2Ai').onclick = openAiPanel;
  $s('#btnAiGo').onclick = () => submitPrompt();

  /* 设计设定：生成前先看「这份需求会被拆成几页、什么风格」，改完本地重渲染（不重跑模型） */
  let _designPreview = null;
  let _designPref = null;
  function fillDesignRow(d) {
    if (!d) return;
    const set = (sel, v) => { const el = $s(sel); if (el && v !== undefined && v !== null) el.value = v; };
    set('#dTheme', d.theme === 'dark' ? 'dark' : 'light');
    set('#dPrimary', /^#[0-9a-f]{6}$/i.test(d.primary || '') ? d.primary : '#1C6B52');
    set('#dSidebar', d.sidebarWidth || 220);
    set('#dNav', d.nav === 'top' ? 'top' : 'left');
    set('#dCols', String(d.cardCols || 3));
    set('#dDensity', d.density || 'normal');
    set('#dFont', d.fontSize || 14);
    set('#dRadius', d.radius || 12);
  }
  function readDesignRow() {
    const val = sel => { const el = $s(sel); return el ? el.value : ''; };
    return {
      designTokens: {
        theme: val('#dTheme') || 'light',
        primary: val('#dPrimary') || '#1C6B52',
        density: val('#dDensity') || 'normal',
        fontSize: Number(val('#dFont')) || 14,
        radius: Number(val('#dRadius')) || 12,
      },
      layout: {
        nav: val('#dNav') || 'left',
        sidebarWidth: Number(val('#dSidebar')) || 220,
        cardCols: Number(val('#dCols')) || 3,
      },
    };
  }
  if ($s('#btnDesign')) $s('#btnDesign').onclick = async () => {
    const prompt = (($('#ta') && $('#ta').value) || '').trim();
    if (!prompt) { toast('先写清楚页面需求，再点「设计设定」'); return; }
    const btn = $s('#btnDesign');
    const msg = $s('#dRowMsg');
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '整理中…';
    if (msg) { msg.className = 'dmsg'; msg.textContent = '模型正在整理需求要拆成哪些页面、用什么风格（约 10–30 秒）…'; }
    try {
      const r = await post('/api/preview-design', { prompt });
      _designPreview = r;
      _designPref = readDesignRow();
      fillDesignRow(r.design);
      const row = $s('#designRow');
      if (row) row.hidden = false;
      if (msg) {
        if (r.req && r.req.items && r.req.items.length) {
          msg.className = 'dmsg ok';
          msg.textContent = L('需求 ' + r.req.items.length + ' 条 · ' + r.pages + ' 页 · 页数下限 ' + ((r.req.pageCount && r.req.pageCount.min) || 1) + ' · 改完点「应用这份设定」',
            'Requirements: ' + r.req.items.length + (r.req.items.length === 1 ? ' item' : ' items') + ' · Pages: ' + r.pages + ' · Min pages: ' + ((r.req.pageCount && r.req.pageCount.min) || 1) + ' · Click “Apply these settings” when done');
        } else {
          msg.className = 'dmsg bad';
          msg.textContent = (r.warnings && r.warnings[0]) || '需求整理失败';
        }
      }
    } catch (e) {
      // 失败时把「设计设定」区域显示出来，否则错误文案写在隐藏元素里，用户点了没有任何反馈
      const rowErr = $s('#designRow'); if (rowErr) rowErr.hidden = false;
      if (msg) { msg.className = 'dmsg bad'; msg.textContent = (e && e.message) || '预览失败'; }
      try { toast((e && e.message) || '预览失败'); } catch (_) {}
    } finally { btn.disabled = false; btn.textContent = old; }
  };
  if ($s('#btnRerender')) $s('#btnRerender').onclick = async () => {
    if (!_designPreview || !_designPreview.jobId) { toast('先点「设计设定」整理需求与风格，再按新设定生成'); return; }
    const msg = $s('#dRowMsg');
    const btn = $s('#btnRerender');
    btn.disabled = true;
    if (msg) { msg.className = 'dmsg'; msg.textContent = '正在本机按新设定重排（不调用模型）…'; }
    try {
      const ov = readDesignRow();
      const r = await post('/api/rerender-spec', { jobId: _designPreview.jobId, overrides: ov });
      _designPref = ov;
      _designPreview.design = r.design || _designPreview.design;
      const c = r.coverage;
      if (msg) {
        msg.className = (c && !c.ok) ? 'dmsg bad' : 'dmsg ok';
        msg.textContent = L('已重渲染 ' + r.htmlName + ' · 需求覆盖 ' + (c ? (c.ratio + '%（' + c.covered + '/' + c.total + '）') : '未核验')
          + ' · 之后点「生成」会带着这份设定',
          'Re-rendered ' + r.htmlName + ' · Requirement coverage ' + (c ? (c.ratio + '% (' + c.covered + '/' + c.total + ')') : 'unverified')
          + ' · Clicking “Generate” next will use these settings');
      }
    } catch (e) {
      if (msg) { msg.className = 'dmsg bad'; msg.textContent = (e && e.message) || '重渲染失败'; }
    } finally { btn.disabled = false; }
  };
  // 生成时带上用户改过的设计设定（后端规划后合并令牌，页面区块与数据不动）
  window._designPref = () => _designPref;
  // 新任务页：两种来源在这切换，默认 HTML
  {
    const nt2 = $('#newTabs');
    if (nt2) {
      nt2.onclick = (e) => {
        const b = e.target.closest('button[data-nt]');
        if (!b || b.disabled) return;
        const kind = b.dataset.nt;
        setWorkspace(kind);
      };
      console.log('[bind] newTabs wired');
    } else {
      console.warn('[bind] #newTabs missing');
    }
  }
  $s('#btnPick').onclick = () => openFilePicker();
  $s('#fileIn').onchange = e => {
    const f = e.target.files?.[0];
    if (f) submitFile(f);
    e.target.value = '';
  };

  $s('#btnNewGo').onclick = () => {
    if (NEWHT === 'file') { openFilePicker(); return; }
    submitPrompt();
  };
  // 生成按钮常亮可点：空输入时点它给提示，不再把按钮置灰（置灰后浅色背景上几乎看不见）
  $s('#ta').oninput = () => { const g = $('#btnAiGo'); if (g) g.disabled = false; };

  // 只绑模式按钮；#genSeg 的版本按钮是独立开关，不能共用选中态
  // 版本选择只在「一步出原型」下才有意义：先出网页看时禁用，避免选了却不生效
  const syncGenSeg = () => {
    const seg = $s('#genSeg');
    if (!seg) return;
    seg.classList.toggle('is-off', MODE !== 'axure');
    seg.title = MODE === 'axure' ? '生成的 Axure 文件格式' : '只在「直接出原型」时生效';
    // 灰化状态下仍要有悬停提示：样式不再用 pointer-events:none，按钮的 title 同步挂上
    [...seg.querySelectorAll('button[data-rp]')].forEach(b => {
      b.title = MODE === 'axure' ? '生成的 Axure 文件格式' : '只在「直接出原型」时生效';
    });
  };
  $$('#mode > button[data-mode]').forEach(b => b.onclick = () => {
    MODE = b.dataset.mode === 'rp' ? 'axure' : 'html';
    $$('#mode > button[data-mode]').forEach(x => x.classList.toggle('on', x === b));
    syncGenSeg();
  });
  $$('#genSeg button[data-rp]').forEach(b => b.onclick = () => {
    if (MODE !== 'axure') return;
    $$('#genSeg button[data-rp]').forEach(x => x.classList.toggle('on', x === b));
  });
  syncGenSeg();

  $$('.vt3 button').forEach(b => b.onclick = () => setView(b.dataset.v));

  $s('#btnOpen').onclick = async () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t?.rpName) { toast('没有可打开的文件'); return; }
    try { await post('/api/open-rp', { file: t.rpName }); }
    catch (e) { toast(friendly(e.message)); }
  };
  $s('#btnBrowser').onclick = async () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t?.htmlName) { toast('这条没有网页源文件'); return; }
    try { await post('/api/open-html', { file: t.htmlName }); }
    catch (e) { toast(friendly(e.message)); }
  };
  $s('#btnLive').onclick = async () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t?.livePage?.indexPath) { toast('这条记录没有可交互原页'); return; }
    try { await post('/api/open-live', { index: t.livePage.indexPath }); }
    catch (e) { toast(friendly(e.message)); }
  };
  $s('#btnReveal').onclick = async () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t?.rpName) { toast('没有文件'); return; }
    try { await post('/api/reveal', { file: t.rpName }); }
    catch (e) { toast(friendly(e.message)); }
  };
  $s('#btnRetry').onclick = () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t) { toast('找不到这条任务，重新拖一次文件更快'); return; }
    if (t.kind === 'prompt') {
      openAiPanel();
      $s('#ta').value = t._p || t.prompt || t.title || '';
      toast('文案已填回，改完再点生成');
      return;
    }
    if (t._html) { t.status = 'queued'; t.error = ''; saveTasks(); renderTasks(); buildNow(t); return; }
    openFilePicker();
  };
  $s('#btnBack').onclick = openFilePicker;
  // 原地换一个网页重转（不新建任务）
  $s('#btnSwap').onclick = () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t) return;
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.html,.htm';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      if (!/\.html?$/i.test(f.name)) { toast('只支持 .html / .htm'); return; }
      // 先把文件读进来再渲染运行页：否则运行面板会先闪一下「源网页没有留存」
      show('running');
      $('#runTitle').textContent = '正在读取这个文件…';
      f.text().then(html => {
        t._html = html;
        const nm = guessNameFromHtml(html);
        t.title = nm || f.name.replace(/\.html?$/i, '') || (isEnUi() ? 'Imported page' : '导入的页面');
        t.status = 'queued'; t.stage = null; t.err = null; t.seconds = null;
        t.rpName = null; t.previewName = null; t.nodes = null; t.pages = null;
        // 换文件是「按新网页重新出稿」：旧版本列表与旧产物信息全部清掉（CORE-124）
        t.versions = [];
        delete t.htmlName; delete t.images; delete t.srcW; delete t.srcH;
        delete t.previewData; delete t.rpSize; delete t.genWarnings; delete t.rpWarning;
        delete t.links; delete t.design; delete t.genVisual; delete t.coverage;
        t._swapped = true;
        t.time = Date.now();
        saveTasks(); try { renderTasks(); } catch (e) {}
        try { if (t.id === CUR) { show('running'); renderRun(t); } } catch (e) {}
        runQueue();
      }).catch(() => { toast('这个文件没读出来，换一个试试'); });
    };
    inp.click();
  };
  // 用当前留存的网页再转一次（不换文件），每次都会多出一版
  $s('#btnAgain').onclick = async () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t || !t.htmlName) { toast('这条没有留存网页，用「重新选文件转换」'); return; }
    t.status = 'queued'; t.stage = null; t.err = null;
    saveTasks(); renderTasks(); show('running'); renderRun(t);
    runQueue();
  };

  // 按原需求重新生成（AI 任务）
  $s('#btnRegen').onclick = async () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t) return;
    if (t.kind !== 'prompt') { toast('这条是整页还原，用「换一个网页重转」'); return; }
    // 改文案再生成：把原文案放回输入框，改完再点生成
    openAiPanel();
    const ta = $('#ta');
    if (ta) {
      if (!ta.value && t.prompt) ta.value = t.prompt;
      ta.focus();
      try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) {}
    }
    toast('改完文案，点「生成」就是新的一版');
  };

  $s('#btnSet').onclick = openSet;
  // 页头「← 返回」与「取消」同一语义：有未保存改动先确认，回滚草稿后回到进入前的视图；
  // 设置页只替换主区域内容，任务、排队、输出与 AI 草稿的状态原样保留。
  const _btnSetBack = $s('#btnSetBack');
  if (_btnSetBack) _btnSetBack.onclick = () => $s('#btnSetCancel').click();
  // Esc = 取消/返回（仅在设置页打开且没有其它原生 dialog 在顶层时处理）
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !SET_OPEN || e.defaultPrevented) return;
    if (document.querySelector('dialog[open]')) return;
    e.preventDefault();
    const c = $s('#btnSetCancel');
    if (c) c.click();
  });
  const setNav = $('#setNav');
  if (setNav) setNav.onclick = e => {
    const b = e.target.closest('button[data-sec]');
    if (b) setSec(b.dataset.sec);
  };
  // 脏标记：任何输入变化都提示「有改动未保存」，保存/取消后清掉
  // 只认用户真实操作，程序赋值（isTrusted=false）不算改动
  const dirtyEls = ['#cfgOut', '#cfgLang', '#cfgAiMode'];
  dirtyEls.forEach(sel => {
    const el = $(sel);
    if (el) { el.addEventListener('input', () => markDirty()); el.addEventListener('change', () => markDirty()); }
  });
  $s('#btnAddModel').onclick = () => addModel();
  $$('#rpSeg button').forEach(b => { b.onclick = () => { $$('#rpSeg button').forEach(x => x.classList.remove('on')); b.classList.add('on'); markDirty(); }; });
  $s('#btnTestModel').onclick = async () => {
    const out = $('#modelTestOut');
    const cur = MODELS.find(m => m.id === ACTIVE_MODEL);
    if (!cur) {
      // 区分「服务不可达」与「确实没配模型」：停服时不能只说「先加一个模型」（SH-109）
      if (window._SET_LOAD_FAILED) {
        if (out) { out.className = 'mtest bad'; out.textContent = '连不上本地服务（可能刚断开或正在重启），恢复后再测试'; }
        return;
      }
      if (out) { out.className = 'mtest bad'; out.textContent = '先加一个模型'; }
      return;
    }
    if (out) { out.className = 'mtest'; out.textContent = '正在试…'; }
    try {
      // 先把当前列表存下去，测试用的就是用户在界面上看到的那套
      await post('/api/config', { models: MODELS, activeModelId: ACTIVE_MODEL });
      const r = await post('/api/test-model', { id: cur.id });
      if (!r || r.ok === false) {
        const why = (r && (r.error || r.message)) || '没有返回结果';
        if (out) { out.className = 'mtest bad'; out.textContent = L('没通：' + friendly(why), 'Failed: ' + friendly(why)); }
        return;
      }
      if (out) { out.className = 'mtest ok'; out.textContent = L('通了 · ' + (r.model || cur.model || '') + ' · ' + (r.ms || 0) + ' ms', 'OK · ' + (r.model || cur.model || '') + ' · ' + (r.ms || 0) + ' ms'); }
    } catch (e) {
      if (out) { out.className = 'mtest bad'; out.textContent = friendly(e.message); }
    }
  };
  // 输入框草稿：刷新/切走再回来不丢（用户 2026-12-09 实测发现刷新后文案被清空）
  try {
    const _ta0 = $('#ta');
    if (_ta0) {
      if (!_ta0.value) { const _d = localStorage.getItem('cyrh.draft.v1'); if (_d) _ta0.value = _d; }
      _ta0.addEventListener('input', () => { try { localStorage.setItem('cyrh.draft.v1', _ta0.value); } catch (e) {} });
    }
  } catch (e) {}
  $s('#aiModel').onchange = async (e) => {
    const id = e.target.value;
    if (!id) return;
    try {
      const c = await post('/api/config', { activeModelId: id });
      // 这个接口只回「当前模型」的一小段，不能整段覆盖 CFG（会把 models 冲掉，下拉变「还没配模型」）
      CFG = { ...(CFG || {}), ...(c || {}), activeModelId: id };
      fillAiModels(id);
      // 底栏的模型名要立刻跟着变，不能等刷新
      try { await refreshLive(); } catch (e) {}
    } catch (err) { /* 静默，下次生成还会问一次 */ }
  };
  $s('#btnTheme').onclick = toggleTheme;
  applyTheme(document.documentElement.getAttribute('data-theme-pref') || 'auto');
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if ((document.documentElement.getAttribute('data-theme-pref') || 'auto') === 'auto') applyTheme('auto');
  });
  $s('#btnPickOut').onclick = () => {
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pickDir) {
      window.webkit.messageHandlers.pickDir.postMessage('');
    } else {
      toast('这个入口要在 app 里用；网页版请直接填路径');
    }
  };
  window.__onPickDir = async (p) => {
    if (!p) return;
    const oc = $('#cfgOut');
    if (oc) oc.value = p;
    await applyOutDir(p);
  };
  $s('#btnSetCancel').onclick = () => {
    const dirty = settingsSnapshot() !== SET_SNAP;
    if (dirty) {
      // 取消前确认：确认了才丢弃未保存的改动
      const ok = confirm(isEnUi() ? 'Discard unsaved changes?' : '有还没保存的修改，确定取消吗？取消会丢掉这次修改。');
      if (!ok) return;
    }
    // 丢弃草稿：内存态和界面一起回到打开设置时的服务端值，免得下次重开还是丢弃值
    if (SET_SRV) {
      MODELS = JSON.parse(JSON.stringify(SET_SRV.models || []));
      ACTIVE_MODEL = SET_SRV.active || '';
      $$('#rpSeg button').forEach(b => b.classList.toggle('on', b.dataset.rp === SET_SRV.rp));
      const oc = $('#cfgOut'); if (oc) oc.value = SET_SRV.out || '';
      const am = $('#cfgAiMode'); if (am) am.value = SET_SRV.aiMode || 'auto';
      const lg = $('#cfgLang'); if (lg) lg.value = SET_SRV.lang || 'auto';
      const uc = $('#cfgUsage'); if (uc) uc.checked = !!SET_SRV.usage;
      renderModels(false);
      SET_SNAP = settingsSnapshot();
      const _d = $('#setDirty'); if (_d) _d.hidden = true;
    }
    closeSetPage();
  };
  $s('#btnSetSave').onclick = async () => {
    const want = ($('#cfgOut')?.value || '').trim();
    const cur = (CFG.outDir || '').trim();
    if (want && want !== cur) {
      toast('正在把产物搬到新位置…');
      const r = await applyOutDir(want);
      if (!r || r.ok === false) return;   // applyOutDir 里已经 toast 过原因
    }
    saveSet();
  };
  $s('#btnSetTest').onclick = async () => {
    // dialog 是 top-layer，toast 永远在它下面：结果必须写进弹窗里，否则用户看不见
    const out = $s('#modelTestOut');
    if (out) out.textContent = '测试中…';
    try {
      const r = await api('/api/doctor');
      let msg;
      // 后端契约：AI 不可达时 ok:false 且 aiOk:false；原因优先取 error / aiError / out
      if (!r || r.ok === false) msg = L('有问题：', 'Problems: ') + friendly((r && (r.error || r.aiError || r.out)) || '');
      else if (r.aiOk === false) msg = L('本地引擎正常，但 AI 还没配好：', 'Local engine is fine, but AI is not configured yet: ') + friendly(r.aiError || L('去「模型」里填 Key 再保存', 'enter a key in “Model” and save'));
      else msg = L('引擎和 AI 都正常', 'Engine and AI are OK');
      if (out) out.className = (!r || r.ok === false || r.aiOk === false) ? 'mtest bad' : 'mtest ok';
      if (out) out.textContent = msg;
      else toast(msg);
    } catch (e) {
      const msg = friendly(e.message);
      if (out) { out.className = 'mtest bad'; out.textContent = msg; }
      else toast(msg);
    }
  };

  $s('#btnAbout').onclick = openAbout;
  $s('#btnAboutClose').onclick = () => $s('#dlgAbout').close?.();
  const _site = $s('#btnOpenSite');
  const _chk = $s('#btnCheckUpdate');
  const _chkTip = $s('#updTip');
  let _updating = false;
  const _chkLink = () => isEnUi() ? 'Open official site' : '去官网查看';
  const _setChkTip = (text, linkUrl) => {
    if (!_chkTip) return;
    _chkTip.textContent = text;
    if (linkUrl) {
      _chkTip.append(' ');
      const a = document.createElement('a');
      a.href = linkUrl;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = _chkLink();
      a.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        post('/api/open-url', { url: linkUrl }).catch(() => {});
      });
      _chkTip.appendChild(a);
    }
  };
  if (_chk) _chk.addEventListener('click', async () => {
    // 防连点：一次检查未结束时忽略重复点击，按钮同步置灰
    if (_updating) return;
    _updating = true;
    const oldTxt = _chk.dataset.label || _chk.textContent;
    _chk.disabled = true;
    _chk.textContent = isEnUi() ? 'Checking…' : '检查中…';
    if (_chkTip) _chkTip.textContent = isEnUi() ? 'Checking for updates…' : '检查中…';
    try {
      const r = await api('/api/update-check');
      if (!r || !r.ok) {
        const _rawMsg = String((r && r.error) || '');
        let _msg;
        if (/Failed to fetch|Load failed|NetworkError|fetch failed|TypeError/i.test(_rawMsg)) {
          _msg = isEnUi() ? 'cannot reach the update server, check your network and try again' : '连不上更新服务器，检查网络后再试';
        } else if (isEnUi()) {
          _msg = friendly(_rawMsg) || 'the update server is temporarily unavailable, please try again later';
          if (/[\u4e00-\u9fff]/.test(_msg)) _msg = 'the update server is temporarily unavailable, please try again later';
        } else {
          _msg = friendly(_rawMsg) || '网络异常，稍后再试';
        }
        const _link = (r && (r.changelog || r.page)) || 'https://www.jianqingteng.com/qingtengfang/app/caiye?c=caiye';
        _setChkTip(isEnUi()
          ? 'Update check failed: ' + _msg + ' Try again later, or open the official site for the latest version.'
          : '检查更新失败：' + _msg + ' 可稍后再试，或去官网查看最新版本。', _link);
        return;
      }
      if (r && r.ok && r.latest) {
        if (r.newer) {
          // 英文界面不拼接站点中文发布说明（提示全英文；详情走英文更新日志链接）
          const note = (!isEnUi() && r.notes) ? String(r.notes).split('\n')[0].slice(0, 60) : '';
          const _link = r.changelog || r.page || 'https://www.jianqingteng.com/qingtengfang/app/caiye?c=caiye';
          _setChkTip(isEnUi()
            ? 'New version ' + r.latest + ' available (current ' + r.current + ')' + (note ? ': ' + note : '') + '. Opening the download page…'
            : '发现新版本 ' + r.latest + '（当前 ' + r.current + '）' + (note ? '：' + note : '') + '，正在打开下载页…', _link);
          const url = r.url || 'https://www.jianqingteng.com/qingtengfang/app/caiye?c=caiye';
          try {
            await post('/api/open-url', { url });
          } catch (e) {
            _setChkTip(isEnUi()
              ? 'New version ' + r.latest + ' is available, but the download page could not be opened. Please open the official site manually.'
              : '发现新版本 ' + r.latest + '，但打开下载页失败，请手动打开官网。', _link);
          }
        } else {
          _setChkTip(isEnUi() ? 'You are on the latest version ' + r.current : '已是最新版本 ' + r.current, r.changelog || r.page);
        }
        return;
      }
      _setChkTip(isEnUi()
        ? 'Version information is incomplete. Try again later, or visit the official site for the latest version.'
        : '版本信息不完整，可稍后再试，或去官网查看最新版本。',
        'https://www.jianqingteng.com/qingtengfang/app/caiye?c=caiye');
    } catch (e) {
      const _rawMsg = String((e && e.message) || e || '');
      const _msg = /Failed to fetch|Load failed|NetworkError|fetch failed|TypeError/i.test(_rawMsg)
        ? (isEnUi() ? 'cannot reach the update server' : '连不上更新服务器，检查网络后再试')
        : friendly(_rawMsg);
      _setChkTip(isEnUi()
        ? 'Update check failed: ' + _msg + ' Try again later, or open the official site for the latest version.'
        : '检查更新失败：' + _msg + ' 可稍后再试，或去官网查看最新版本。',
        'https://www.jianqingteng.com/qingtengfang/app/caiye?c=caiye');
    } finally {
      _updating = false;
      _chk.disabled = false;
      _chk.textContent = oldTxt;
    }
  });
  if (_site) _site.onclick = () => post('/api/open-url', { url: 'https://www.jianqingteng.com/qingtengfang/?c=caiye' }).catch(() => toast('打不开官网'));
  $s('#btnLogs').onclick = openLogs;
  $s('#btnLogsClose').onclick = () => $s('#dlgLogs').close?.();
}

(async function boot() {
  // M0 壳：由 /static/m0.js 接管启动与全部视图；旧 boot 只保留给非 M0 页面兜底
  if (window.__M0_SHELL__) { window.__legacyBoot = boot; return; }
  loadTasks();
  injectLocalStyles();
  bind();
  bindDrop();
  initUsageLifecycle();
  renderTasks();
  refreshCheckupTasks();
  // 上次停在体检/规范记录上：刷新后恢复到那个视图，不要落回普通任务/空态
  let _ckSaved = null;
  try { _ckSaved = JSON.parse(localStorage.getItem('cyrh.ckcur.v1') || 'null'); } catch (e) {}
  let _wsSaved = '';
  try { _wsSaved = localStorage.getItem('cyrh.ws.v1') || ''; } catch (e) {}
  if (_wsSaved === 'aiassist') _wsSaved = 'scene';
  // checkup.js 在本脚本之后加载：要恢复体检/规范视图（含准备页）必须先等 CheckupUI 就绪（SH-164）
  if ((_ckSaved && _ckSaved.id && !window.CheckupUI) || ((_wsSaved === 'checkup' || _wsSaved === 'spec') && !window.CheckupUI)) {
    await new Promise(res => {
      const t0 = Date.now();
      const tick = () => {
        if (window.CheckupUI) return res(true);
        if (Date.now() - t0 > 2500) return res(false);
        setTimeout(tick, 30);
      };
      tick();
    });
  }
  if (_wsSaved === 'scene' && !window.SceneUI) {
    await new Promise(res => {
      const t0 = Date.now();
      const tick = () => {
        if (window.SceneUI) return res(true);
        if (Date.now() - t0 > 2500) return res(false);
        setTimeout(tick, 30);
      };
      tick();
    });
  }
  const _restoreFallback = () => {
    if ((_wsSaved === 'checkup' || _wsSaved === 'spec') && window.CheckupUI) { try { setWorkspace(_wsSaved); return; } catch (e) {} }
    if (_wsSaved === 'ai') { try { openAiPanel(); return; } catch (e) {} }
    if (_wsSaved === 'scene' && window.SceneUI) { try { setWorkspace(_wsSaved); return; } catch (e) {} }
    if (TASKS.length) {
      let _cur = '';
      try { _cur = localStorage.getItem('cyrh.cur.v1') || ''; } catch (e) {}
      const _pick = (_cur && TASKS.some(t => t.id === _cur)) ? _cur : TASKS[0].id;
      try { selectTask(_pick); return; } catch (e) { console.warn(e); }
    }
    show('empty');
  };
  if (_ckSaved && _ckSaved.id && (_ckSaved.mode === 'checkup' || _ckSaved.mode === 'spec') && window.CheckupUI) {
    Promise.resolve(window.CheckupUI.openItem(_ckSaved.id, _ckSaved.mode)).then(ok => {
      if (ok) {
        CK_CUR = _ckSaved.id; CUR = null; WS = _ckSaved.mode;
        try { localStorage.setItem('cyrh.ws.v1', _ckSaved.mode); } catch (e) {}
        if (window.CheckupUI.enter) window.CheckupUI.enter(_ckSaved.mode);
        show('checkup'); syncTabs(_ckSaved.mode); renderTasks();
      } else {
        try { localStorage.removeItem('cyrh.ckcur.v1'); } catch (e) {}
        _restoreFallback();
      }
    }).catch(() => { try { localStorage.removeItem('cyrh.ckcur.v1'); } catch (e) {} _restoreFallback(); });
  } else {
    _restoreFallback();
  }
  await refreshLive();
  try { fillAiModels(); } catch (e) { /* 忽略 */ }
  try { initCompareEvents(); } catch (e) { /* 忽略 */ }
  // 上次退出/重启时没跑完的任务：把卡住的 running 退回 queued 并自动续跑，
  // 避免用户重开后任务永远停在「待转原型」。
  if (TASKS.some(t => t.status === 'queued' || t.status === 'running')) {
    TASKS.forEach(t => { if (t.status === 'running') t.status = 'queued'; });
    saveTasks(); try { renderTasks(); } catch (e) { /* 忽略 */ }
    setTimeout(() => runQueue(), 50);
  }
  // 窗口被切走再切回来时，WKWebView 可能把页面恢复成了半截状态：
  // 任务列表还在、右边一片白。只在确实白屏时重画当前任务，
  // 不能在每次获得焦点时都重选——那会把用户正在看的结果页覆盖成另一个任务。
  const repaint = () => {
    try {
      if (!TASKS.length) { show('empty'); return; }
      if (document.hidden) return;
      const blank = ['#done', '#failed', '#running', '#queued', '#empty'].every(sel => {
        const el = $(sel);
        return !el || el.hidden;
      }) && (!document.getElementById('checkupView') || document.getElementById('checkupView').hidden)
        && (!document.getElementById('aiPanel') || document.getElementById('aiPanel').hidden);
      if (!blank) return;
      const id = (CUR && TASKS.some(t => t.id === CUR)) ? CUR : TASKS[0].id;
      selectTask(id);
    } catch (e) { console.warn('[repaint]', e); }
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) repaint(); });
  // 打开界面就跟服务器对一次账，历史以服务器为准
  mergeServerHistory().then(() => {
    // 只在文件工作区且确实没选中任务时自动选最新；不要打断 AI 面板/体检准备页的恢复
    if (WS === 'file' && !CUR && TASKS.length) {
      // 体检/规范视图正在恢复或已显示时不能切回文件结果页（SH-164）
      if (_ckSaved && _ckSaved.id) return;
      const ckVisible = document.getElementById('checkupView') && !document.getElementById('checkupView').hidden;
      if (ckVisible) return;
      CUR = TASKS[0].id;
      try { renderTasks(); selectTask(CUR); } catch (e) { console.warn('[merge]', e); }
    }
  }).catch(() => {});
  syncHistory().catch(() => {});
  runQueue();
  // 后台完成的任务（例如服务端还在跑、或体检在跑）：定时对账，8 秒内把结果同步回界面
  setInterval(() => {
    if (document.hidden) return;
    try { pollEngine(); } catch (e) {}
    const pending = TASKS.some(t => t.status === 'running' || t.status === 'queued'
      || (t.status === 'failed' && /上次没跑完/.test(String(t.err || ''))));
    if (pending) { try { syncHistory().catch(() => {}); } catch (e) {} }
    try {
      const ckRun = window.CheckupUI && window.CheckupUI.getRunning && window.CheckupUI.getRunning();
      if (ckRun) {
        window.__ckRunShown = true;
        try { if (window.CheckupUI.pollOnce) window.CheckupUI.pollOnce(); } catch (e) {}
        try { refreshCheckupTasks(); } catch (e) {}
      } else if (window.__ckRunShown) {
        window.__ckRunShown = false;
        try { refreshCheckupTasks(); } catch (e) {}
      }
    } catch (e) {}
  }, 3000);
})();

'use strict';

/* ---------- 小工具 ---------- */
const $ = s => document.querySelector(s);
const $s = sel => $(sel) || document.createElement('div');
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('on'), 2600);
}
async function api(path, opt = {}) {
  const r = await fetch(path, opt);
  const ct = r.headers.get('content-type') || '';
  const body = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) {
    const m = (body && body.error) || (typeof body === 'string' ? body : '') || `HTTP ${r.status}`;
    throw new Error(m);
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
// 把技术错误翻译成「一句人话 + 一条能做的事」
function explain(msg) {
  const m = String(msg || '');
  if (/太长|截断|max_tokens|token/i.test(m)) {
    return { title: '这个页面太大了，一次写不完',
      text: '模型一次能写的内容有上限。把需求拆小一点，或者少写几个区块，成功率会高很多。',
      actions: ['retry-lite', 'tofile', 'edit'] };
  }
  if (/401|invalid.*key|api key/i.test(m)) {
    return { title: 'AI 的 Key 不对',
      text: '去设置里换一个 Key，或者先用「HTML 转原型」，那条路不花钱、也不用 Key。',
      actions: ['toset', 'tofile'] };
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
  'edit': '改一下需求', 'toset': '去设置'
};

function failAction(act, t) {
  if (act === 'retry' || act === 'retry-lite') {
    if (t.kind === 'prompt') { openAiPanel(); return; }
    toast('再拖一次这个文件就行'); selectTask(t.id); show('running'); return;
  }
  if (act === 'tofile') { openFilePicker(); return; }
  if (act === 'edit') { openAiPanel(); return; }
  if (act === 'toset') { openSettings(); return; }
}

/* ---------- 状态 ---------- */
let CFG = {};
let TASKS = [];        // {id,kind,title,status,htmlName,rpName,preview,pages,nodes,seconds,err,time,file}
let CUR = null;        // 当前选中任务 id
let VIEW = 'cmp';  // preview | cmp | src
let MODE = 'html';
let NEWHT = 'file';
let QUEUE = [];
let RUNNING = false;

const LS_KEY = 'cyrh.tasks.v1';
const PERSIST = ['id','kind','title','status','htmlName','rpName','rpSize','previewName','pages','nodes','seconds','err','time','stage','prompt','versions'];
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
}
function toggleTheme() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  applyTheme(isDark ? 'light' : 'dark');
}

function show(name) {
  const aiP = $('#aiPanel'), doneP = $('#done'), runP = $s('#run'), emptyP = $s('#empty');
  const ntw = $('#newTabs-wrap');
  if (ntw) ntw.hidden = !(name === 'empty' || name === 'ai');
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
    if (id === 'queued') el.style.display = name === 'queued' ? 'flex' : 'none';
    else if (id === 'running') el.classList.toggle('on', name === 'running');
    else if (id === 'done') el.classList.toggle('on', name === 'done');
    else el.style.display = name === id ? 'flex' : 'none';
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
    const n = TASKS.filter(t => ['queued', 'running'].includes(t.status)).length;
    const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.taskState;
    if (h) h.postMessage({ running: n });
  } catch (e) {}
}

function renderTasks() {
  syncRunningToShell();
  const box = $('#taskList');
  const n = TASKS.length;
  $('#taskCnt').textContent = n ? String(n) : '';
  if (!n) {
    box.innerHTML = '<div style="padding:16px 10px;font-size:11.5px;color:var(--faint);line-height:1.7">还没有任务。<br>拖一个 HTML 进来就能开始。</div>';
    return;
  }
  const kw = (($('#taskQ') || {}).value || '').trim().toLowerCase();
  const list = kw ? TASKS.filter(t => (t.title || '').toLowerCase().includes(kw)) : TASKS;
  if (!list.length) {
    box.innerHTML = '<div style="padding:16px 10px;font-size:11.5px;color:var(--faint)">没有匹配的任务</div>';
    return;
  }
  box.innerHTML = list.map(t => {
    const cls = statusCls(t);
    const meta = statusText(t);
    const live = t.status === 'running' || t.status === 'queued';
    return `<div class="task${t.id === CUR ? ' on' : ''}" data-id="${esc(t.id)}">
      <div class="t-t"><span class="t-k ${t.kind === 'prompt' ? 'ai' : 'html'}">${t.kind === 'prompt' ? 'AI' : 'HTML'}</span>${esc(t.title || '未命名')}</div>
      <div class="t-m"><i class="t-dot ${cls}"></i><span>${esc(meta)}</span>${live
        ? `<button class="t-x" data-cancel="${esc(t.id)}" title="停掉这个任务">取消</button>` : ''}</div>
    </div>`;
  }).join('');
  $$('#taskList .task').forEach(el => el.onclick = () => selectTask(el.dataset.id));
  $$('#taskList .t-x').forEach(b => b.onclick = e => {
    e.stopPropagation();
    cancelTask(b.dataset.cancel);
  });
}

function selectTask(id) {
  CUR = id;
  renderTasks();
  const t = TASKS.find(x => x.id === id);
  if (!t) { show('empty'); return; }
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
  if (t.status === 'failed') {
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

function renderQueued(t) {
  const idx = TASKS.filter(x => x.status === 'queued').findIndex(x => x.id === t.id);
  const ahead = Math.max(0, idx);
  const q = $('#qHint');
  if (q) q.textContent = ahead > 0 ? ('前面还有 ' + ahead + ' 个任务，马上开始') : '马上开始';
}

/* ---------- 进度 ---------- */
let clockTimer = null, progTimer = null;
const STEP_TEXT = {
  prompt: ['理解需求', '画成网页', '拆成元件', '打包 .rp'],
  file: ['读页面结构', '拆成元件', '写成 Axure', '打包 .rp'],
};
function renderRun(t) {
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
function paintSteps(t, step) {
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
  const base = t.kind === 'prompt' ? '正在生成这个页面' : '正在拆这个页面';
  title.textContent = known
    ? base + ' · 第 ' + (step + 1) + '/' + names.length + ' 步：' + names[step]
    : base + '（可能在这几步之间）';
}

function startClock(t) {
  stopClock();
  const t0 = t._t0 || Date.now();
  paintSteps(t, null);
  const tick = () => {
    const s = Math.floor((Date.now() - t0) / 1000);
    const el = $('#runClock');
    if (el) el.textContent = `已用 ${s} 秒`;
  };
  tick();
  clockTimer = setInterval(tick, 500);
  pollProgress(t);
}

// 后端打点在哪就显示到哪；三次问不到就当它报不了，老实退回不确定态
function pollProgress(t) {
  if (progTimer) { clearInterval(progTimer); progTimer = null; }
  if (t.status !== 'running' || t.kind !== 'file') return;
  let miss = 0;
  const alive = () => TASKS.includes(t) && t.status === 'running' && t.id === CUR;
  const ask = async () => {
    if (!alive()) { clearInterval(progTimer); progTimer = null; return; }
    try {
      const p = await api('/api/progress?id=' + encodeURIComponent(t.id));
      if (p && p.ok && typeof p.step === 'number') {
        miss = 0;
        t._prog = p;
        paintSteps(t, p.step);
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
  run.appendChild(b);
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
    const c = await api('/api/check?name=' + encodeURIComponent(t.previewName || t.htmlName || ''));
    if (c && !c.spec && !c.preview && !c.rp) {
      const _s = sel => $(sel) || document.createElement('div');
      _s('#pTitle').textContent = t.title || '未命名';
      _s('#pMeta').textContent = '';
      _s('#cmpBar').hidden = true;
      _s('#shotWrap').hidden = true;
      _s('#cmpBox').hidden = true;
      const notes = _s('#notes');
      notes.className = 'warn';
      notes.innerHTML = '<b>产物文件不在了</b><br>· 可能是被删了，或者挪到了别的地方。'
        + '<br>· 原始 HTML 还在的话，点下面「重转一次」就能重新生成。';
      const ft = document.querySelector('#done .ft');
      if (ft) ft.innerHTML = '<button class="btn2 pri" id="btnFix">重转一次</button><button class="btn2" id="btnFixNew">换一个网页</button>';
      const fb = $('#btnFix');
      if (fb) fb.onclick = () => buildNow(t);
      const fbn = $('#btnFixNew');
      if (fbn) fbn.onclick = () => { const x = $('#btnSwap'); if (x) x.click(); else buildNow(t); };
      show('done');
      return;
    }
  } catch (e) { /* 检查失败不阻断正常流程 */ }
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
    const tm = new Date(v.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    return `<option value="${i}"${cur}>第 ${i + 1} 版 · ${tm} · ${v.nodes || '?'} 元件</option>`;
  }).join('');
  sel.onchange = async () => {
    const v = vs[Number(sel.value)];
    if (!v) return;
    t.rpName = v.rpName; t.previewName = v.previewName || t.previewName;
    t.nodes = v.nodes; t.pages = v.pages; t.seconds = v.seconds;
    saveTasks(); renderTasks();
    await _renderDoneBody(t);
  };
}

function _renderDoneBody(t) {
  try {
  renderVersions(t);
  stopClock();
  $('#pTitle').textContent = t.title || '未命名';
  const bits = [];
  if (t.pages) bits.push(t.pages + ' 页');
  if (t.nodes) bits.push(t.nodes + ' 元件');
  if (t.seconds) bits.push(t.seconds + ' 秒');
  $('#pMeta').textContent = bits.join(' · ');
  $('#fMeta').textContent = (t.rpName || '') + (t.rpSize ? ' · ' + Math.round(t.rpSize / 1024) + ' KB' : '');

  // 提示
  const notes = $s('#notes');
  const tips = [];
  if (t.kind === 'prompt') tips.push('这个页面是 AI 生成的，某些文案和数字是编的，落地前替换成真实数据。');
  if (t.nodes && t.nodes > 800) tips.push(`元件数量偏多（${t.nodes} 个），Axure 里打开会比较慢。`);
  if (!t.previewData && !t.previewName && !t.preview) tips.push('这条没有预览图，但仍可以用 Axure 打开。');
  tips.push('图表、图标、复杂阴影可能被近似处理，细节请在 Axure 里核对。');
  if (tips.length) {
    notes.className = '';
    notes.innerHTML = '<b>值得看一下</b><br>' + tips.map(x => '· ' + esc(x)).join('<br>');
  } else notes.className = 'clean';

  // 预览
  const pvUrl = previewUrl(t.previewName || t.preview) || t.previewData || '';
  const shot = $('#shot');
  if (pvUrl) {
    shot.src = pvUrl + (pvUrl.includes('?') ? '&' : '?') + 't=' + (t.time || '');
    shot.style.display = 'block';
  } else {
    shot.removeAttribute('src');
    shot.style.display = 'none';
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
  $('#cmpBar').hidden = v === 'src';
  $('#shotWrap').hidden = v !== 'preview';
  $('#cmpBox').hidden = v !== 'cmp';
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
  canvas.innerHTML = '<div style="padding:24px;color:var(--muted);font-size:12px">读结构…</div>';
  try {
    // html-xxxx 是产物目录名，/api/tree 直接认它；htmlName 靠后端反查不一定命中
    const key = t.previewName || t.dir || t.htmlName || t.rpName || '';
    const r = await api('/api/tree?name=' + encodeURIComponent(key));
    if (!r.frames || !r.frames.length) throw new Error('没有结构数据');
    CMP.frames = r.frames;
    paintTree(r.frames[0]);
    $('#cmpRCnt').textContent = r.frames[0].els.length + ' 元件';
    $('#cmpNote').textContent = '结构预览 · Axure 实机字体与阴影可能略有差异';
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
  fitWidth();
}

async function buildNow(t) {
  if (!t || !t.htmlName) { toast('没有网页源文件'); return; }
  const box = $('#cmpRCanvas');
  if (box) box.innerHTML = '<div style="padding:40px;text-align:center;color:var(--muted);font-size:12px">正在转成 Axure 原件，大约半分钟…</div>';
  try {
    const r = await post('/api/build-rp', { file: t.htmlName });
    t.rpName = r.rpName || t.rpName;
    if (r.rpName) {
      t.versions = (t.versions || []).concat([{
        rpName: r.rpName, previewName: (r.previewPath || '').split('/').slice(-2)[0] || null,
        nodes: (r.source || {}).nodes, pages: (r.source || {}).pages,
        seconds: Math.round((r.elapsedMs || 0) / 100) / 10, time: Date.now(),
      }]).slice(-12);
    }
    // previewPath 形如 .../html-xxxx/01-preview.png，目录名就是 /api/preview 要的 name
    const pp = String(r.previewPath || '');
    if (pp) t.previewName = pp.split('/').slice(-2)[0] || t.previewName;
    t.nodes = (r.source && r.source.nodes) || t.nodes;
    t.pages = (r.source && r.source.pages) || t.pages;
    t.seconds = r.elapsedMs ? Math.round(r.elapsedMs / 100) / 10 : t.seconds;
    t.status = 'done';
    VIEW = 'cmp';
    saveTasks(); renderTasks();
    renderDone(t);
  } catch (e) {
    if (box) box.innerHTML = '<div style="padding:40px;text-align:center;color:var(--danger);font-size:12.5px">没转成：' + esc(friendly(e.message)) + '</div>';
  }
}

function paintTree(fr) {
  const canvas = $('#cmpRCanvas');
  CMP.vw = fr.w || 1440; CMP.rvh = fr.h || 900;
  canvas.style.width = CMP.vw + 'px';
  canvas.style.height = (fr.h || 900) + 'px';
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
        st.push('background-size:100% 100%');
      } else if (el.imageKey) {
        st.push('background-image:url(/api/asset?k=' + el.imageKey + ')');
        st.push('background-size:100% 100%');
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
    return `<div class="${cls}" data-el-id="${i}" data-kind="${el.kind}" data-name="${escapeHtml(el.name || '')}" style="${st.join(';')}">${txt}</div>`;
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
    tipEl.textContent = label + (nm ? ' · ' + nm : '');
    tipEl.style.display = 'block';
    tipEl.style.left = (e.clientX + 12) + 'px';
    tipEl.style.top = (e.clientY - 26) + 'px';
  });
  canvas.addEventListener('pointerleave', () => { if (tipEl) tipEl.style.display = 'none'; });
}

function applyZoom() {
  const k = CMP.k;
  ['cmpLSt', 'cmpRSt'].forEach(id => {
    const st = $('#' + id);
    if (st) st.style.transform = 'scale(' + k + ')';
  });
  // 左侧 iframe 固定逻辑宽，右侧画布固定逻辑宽
  const lf = $('#cmpL');
  if (lf) { lf.style.width = CMP.vw + 'px'; lf.style.height = CMP.vh + 'px'; }
  const st = $('#cmpLSt');
  if (st) { st.style.width = CMP.vw + 'px'; st.style.height = CMP.vh + 'px'; }
  const rt = $('#cmpRSt');
  const canvas = $('#cmpRCanvas');
  if (rt && canvas) {
    rt.style.width = CMP.vw + 'px';
    rt.style.height = CMP.rvh + 'px';
    rt.style.transform = 'scale(' + k + ')';
    rt.style.transformOrigin = '0 0';
  }
  const zv = $('#zVal'); if (zv) zv.textContent = Math.round(k * 100) + '%';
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
    const r = await fetch('/api/html?name=' + encodeURIComponent(t.htmlName));
    if (!r.ok) throw new Error('读不到');
    const txt = await r.text();
    box.textContent = prettyHtml(txt);
  } catch (e) {
    box.textContent = '读不到这份网页源文件了。它可能在产物目录里被移动过。';
  }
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
    return v.slice(0, 24);
  } catch (e) { return ''; }
}

function newTask(kind, title) {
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
  if (RUNNING) return;
  // 队列按提交顺序跑：TASKS 是 unshift 的，所以从尾部找最早的 queued
  const next = [...TASKS].reverse().find(t => t.status === 'queued');
  if (!next) return;
  RUNNING = true;
  LOG.push('runQueue start ' + next.title);
  next.status = 'running';
  next._t0 = Date.now();
  next.stage = '开始';
  next._ac = new AbortController();
  const signal = next._ac.signal;
  try {
    saveTasks();
    renderTasks();
    if (next.id === CUR) { show('running'); renderRun(next); }
  } catch (e) { LOG.push('ui-err ' + ((e && e.message) || e)); }

  try {
    let r;
    if (next.kind === 'prompt') {
      r = await post('/api/generate', {
        prompt: next._prompt,
        mode: next._mode || 'html',
        jobId: next.id,
        stage: (next._mode || 'html') === 'html' ? 'html' : undefined
      }, { signal });
    } else {
      r = await uploadFile(next, signal);
    }
    if (r && r.canceled) throw Object.assign(new Error('已取消'), { canceled: true });
    const src = r.source || {};
    const rp = r.rpName || null;
    Object.assign(next, {
      status: 'done',
      stage: '完成',
      seconds: r.seconds || Math.round((r.elapsedMs || (Date.now() - next._t0)) / 1000),
      htmlName: r.htmlName || null,
      rpName: rp,
      rpSize: r.rpBytes || null,
      previewName: rp ? String(rp).replace(/\.rp$/i, '') : (r.previewName || null),
      pages: src.pages || r.pages || null,
      nodes: src.nodes || r.nodes || null
    });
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
      }]).slice(-12);
    }
  } catch (e) {
    LOG.push('FAIL ' + ((e && e.message) || e));
    if (next._canceled || (e && (e.canceled || e.name === 'AbortError'))) {
      next.status = 'canceled';
      next.stage = '已取消';
      next.err = '已取消';
    } else {
      next.status = 'failed';
      next.err = (e && e.message) || String(e);
      console.warn('[task fail]', next.title, next.err);
    }
  } finally {
    RUNNING = false;
    delete next._ac;
    delete next._canceled;
    delete next._html;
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
  const r = await post('/api/import-html', {
    html: t._html,
    name: t.title || 'page.html',
    jobId: t.id
  }, signal ? { signal } : undefined);
  LOG.push('posted rp=' + (r && r.rpName));
  return r;
}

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
function syncHistory() {
  if (syncTimer) return syncTimer;
  syncTimer = (async () => {
    try {
      const r = await api('/api/history?page=1&size=200');
      const items = (r && r.items) || [];
      const byKey = new Map();
      for (const it of items) {
        const k = it.rpName || it.rpPath || ('h:' + (it.title || ''));
        if (!byKey.has(k)) byKey.set(k, it);
      }
      let touched = 0;
      for (const t of TASKS) {
        if (t.status !== 'done' || !t.rpName) continue;
        const hit = byKey.get(String(t.rpName).replace(/\.rp$/i, '') + '.rp') || byKey.get(t.rpName);
        if (hit) {
          const before = JSON.stringify([t.rpSize, t.pages, t.nodes, t.seconds]);
          if (hit.rpBytes) t.rpSize = hit.rpBytes;
          if (hit.pages) t.pages = hit.pages;
          if (hit.nodes) t.nodes = hit.nodes;
          if (hit.seconds) t.seconds = hit.seconds;
          if (JSON.stringify([t.rpSize, t.pages, t.nodes, t.seconds]) !== before) touched++;
          t.onServer = true;
        } else {
          t.onServer = false;
        }
      }
      if (touched) { saveTasks(); try { renderTasks(); } catch (e) {} }
      return r;
    } finally {
      syncTimer = null;
    }
  })();
  return syncTimer;
}

// 给原生外壳用：关窗之前问一句这里还有几个任务在跑
window.__runningCount = () => TASKS.filter(t => ['queued', 'running'].includes(t.status)).length;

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
  CUR = null;
  show('ai');
  const nt = $('#newTabs');
  if (nt) [...nt.children].forEach(x => x.classList.toggle('on', x.dataset.nt === 'ai'));
  renderTasks();
  updateAiNote();
  setTimeout(() => { const t = $('#ta'); if (t) t.focus(); }, 60);
}
function openFilePicker() {
  $('#fileIn').click();
}
function updateAiNote() {
  const el = $('#aiNote');
  if (!el) return;
  if (CFG.hasKey) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = '还没配 AI。这一步要用它生成网页，<a href="#" id="toSetNow" style="color:inherit;text-decoration:underline">去设置</a>填一个 Key。传 HTML 那条路不需要 AI，现在就能用。';
  const a = $s('#toSetNow');
  if (a) a.onclick = e => { e.preventDefault(); openSet(); };
}

/* ---------- 提交 ---------- */
function submitFile(file) {
  if (!/\.html?$/i.test(file.name)) { toast('只支持 .html / .htm'); return; }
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
    runQueue();
  }).catch(err => {
    t.status = 'failed';
    t.err = '读不了这个文件：' + (err && err.message ? err.message : err);
    saveTasks(); renderTasks();
    if (t.id === CUR) selectTask(CUR);
  });
}
function submitPrompt() {
  const v = ($('#ta').value || '').trim();
  if (!v) { toast('先写一句要什么页面'); return; }
  if (!CFG.hasKey) { toast('还没配 AI，去设置里填 Key'); return; }
  const title = v.slice(0, 22).replace(/[。，,.、]/g, ' ').trim() || 'AI 生成';
  const t = newTask('prompt', title);
  t._prompt = v;
  t._mode = MODE;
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
    const d = await api('/api/doctor').catch(() => null);
    const dot = $('#dot'), txt = $('#liveText');
    if (d && d.ok === false && d.error) { dot.className = 'bad'; txt.textContent = '引擎有问题'; }
    else if (!c.hasKey) { dot.className = 'warn'; txt.textContent = '能用（AI 未配置）'; }
    else { dot.className = 'ok'; txt.textContent = '就绪'; }
    $('#footL').textContent = c.hasKey ? '就绪' : '可以用，AI 未配置';
    $('#footR').textContent = (c.outDir || '').replace(/^\/Users\/[^/]+/, '~');
    updateAiNote();
  } catch (e) {
    $('#dot').className = 'bad';
    $('#liveText').textContent = '服务没起来';
  }
}

/* ---------- 设置 / 关于 / 日志 ---------- */

// 常见服务商的默认配置。选一个就把地址和模型填好，用户只需要粘 Key。
const PROVIDERS = [
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'qwen', name: '阿里通义千问', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'zhipu', name: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus' },
  { id: 'kimi', name: '月之暗面 Kimi', base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-32k' },
  { id: 'doubao', name: '字节豆包', base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-pro-32k' },
  { id: 'minimax', name: 'MiniMax', base: 'https://api.minimax.chat/v1', model: 'abab6.5s-chat' },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o' },
  { id: 'custom', name: '自定义（自己填地址和模型）', base: '', model: '' },
];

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
}
// 「关于」分区的数据：版本、产物目录、累计生成
async function loadSetAbout() {
  const box = $('#setAbout');
  if (!box) return;
  try {
    const a = await api('/api/about');
    box.innerHTML = `
      <div class="kv"><span>版本</span><span>${esc(a.version || '—')}</span></div>
      <div class="kv"><span>产物目录</span><span>${esc((a.outDir || '').replace(/^\/Users\/[^/]+/, '~') || '—')}</span></div>
      <div class="kv"><span>累计生成</span><span>${a.total || 0} 条（成功 ${a.done || 0}，失败 ${a.failed || 0}）</span></div>
      <div class="kv"><span>最早记录</span><span>${a.since ? new Date(a.since).toLocaleString('zh-CN', { hour12: false }) : '—'}</span></div>`;
  } catch (e) {
    box.innerHTML = `<div class="kv"><span>读取失败</span><span>${esc(friendly(e.message))}</span></div>`;
  }
}

async function openSet() {
  setSec('model');
  try {
    const c = await api('/api/config');
    $('#cfgBase').value = c.base || c.apiBase || '';
    fillProviders(c.base || c.apiBase || '');
    if (c.provider && $('#cfgProv')) {
      const sel = $('#cfgProv');
      sel.value = c.provider;
      // 只同步下拉的选中态，不触发 change —— change 会按预设把 base/model 重填一遍，
      // 用户自己配的代理地址会被官方地址盖掉。
      const hit = PROVIDERS.find(x => x.id === sel.value);
      if (hit && hit.id !== 'custom') {
        $('#cfgBase').setAttribute('readonly', '');
        $('#cfgModel').setAttribute('readonly', '');
      }
    }
    $('#cfgModel').value = c.model || '';
    $('#cfgKey').value = '';
    $('#cfgKey').placeholder = c.hasKey ? '已保存，留空表示不修改' : '粘贴你的 Key';
    const oc = $('#cfgOut');
    if (oc) oc.value = c.outDir || '';
  } catch (e) { /* 忽略 */ }
  const oh = $('#outHint');
  if (oh) { oh.style.color = 'var(--muted)'; oh.textContent = '换位置时，已经转好的文件会一起搬过去。'; }
  const _dirty = $('#setDirty'); if (_dirty) _dirty.hidden = true;
  $s('#dlgSet').showModal?.();
  loadSetAbout();
  setTimeout(() => { const p = $('#cfgProv'); if (p) { try { p.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } } }, 30);
}
async function applyOutDir(dir) {
  const hint = $('#outHint');
  if (hint) { hint.textContent = '正在搬文件，别关窗口…'; hint.style.color = 'var(--warn)'; }
  try {
    const r = await post('/api/outdir', { dir });
    if (hint) {
      hint.style.color = 'var(--muted)';
      hint.textContent = r.same ? '位置没变' :
        `已搬 ${r.moved} 项` + (r.skipped ? `，${r.skipped} 项因为重名跳过` : '') + '。';
    }
    toast('产物位置已更新');
    refreshLive();
  } catch (e) {
    if (hint) { hint.style.color = 'var(--danger)'; hint.textContent = friendly(e.message); }
    toast(friendly(e.message));
  }
}
async function saveSet() {
  const body = {
    base: $('#cfgBase').value.trim(),
    model: $('#cfgModel').value.trim(),
    provider: ($('#cfgProv') || {}).value || undefined,
  };
  const k = $('#cfgKey').value.trim();
  if (k) body.apiKey = k;
  try {
    await post('/api/config', body);
    const _d = $('#setDirty'); if (_d) _d.hidden = true;
    $s('#dlgSet').close?.();
    toast('设置已保存');
    refreshLive();
    loadSetAbout();
  } catch (e) {
    setSec('model');
    toast(friendly(e.message));
  }
}
async function openAbout() {
  const box = $('#aboutBody');
  box.innerHTML = '<div class="kv"><span>版本</span><span>读取中…</span></div>';
  $s('#dlgAbout').showModal?.();
  try {
    const a = await api('/api/about');
    box.innerHTML = `
      <div class="kv"><span>版本</span><span>${esc(a.version)}</span></div>
      <div class="kv"><span>产物目录</span><span>${esc((a.outDir || '').replace(/^\/Users\/[^/]+/, '~'))}</span></div>
      <div class="kv"><span>累计生成</span><span>${a.total} 条（成功 ${a.done}，失败 ${a.failed}）</span></div>
      <div class="kv"><span>最早记录</span><span>${a.since ? new Date(a.since).toLocaleString('zh-CN', { hour12: false }) : '—'}</span></div>
      <div class="kv"><span>AI</span><span>${CFG.hasKey ? '已配置' : '未配置'}</span></div>`;
  } catch (e) {
    box.innerHTML = '<div class="kv"><span>读取失败</span><span>' + esc(friendly(e.message)) + '</span></div>';
  }
}
async function openLogs() {
  $s('#dlgLogs').showModal?.();
  const box = $('#logList');
  box.innerHTML = '读取中…';
  try {
    const r = await api('/api/logs?limit=80');
    const items = r.items || r || [];
    if (!items.length) { box.textContent = '还没有记录。'; return; }
    box.innerHTML = items.map(x => {
      const t = x.time ? new Date(x.time) : null;
      const ago = t ? relTime(t) : '';
      const ok = x.status !== 'failed';
      const s = x.seconds ? x.seconds + 's' : ok ? '完成' : '失败';
      return `<div class="logrow${ok ? '' : ' err'}"><span class="lt">${esc(ago)}</span><span class="ln">${esc(x.title || x.source || '—')}</span><span class="ls">${esc(s)}</span></div>`;
    }).join('');
  } catch (e) {
    box.textContent = friendly(e.message);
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
  };
  if (localStorage.getItem('cyrh.fold')) $('#side')?.classList.add('fold');
  document.addEventListener('contextmenu', e => e.preventDefault());
  $('#cmpL')?.addEventListener('load', () => {
    try { $('#cmpL').contentDocument.addEventListener('contextmenu', e => e.preventDefault()); } catch (e) {}
  });
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === '\\') { e.preventDefault(); $s('#btnFold').click(); }
  });
  $s('#btnNewTask').onclick = () => {
    CUR = null;
    show('empty');
    renderTasks();
    const nt = $('#newTabs');
    if (nt) [...nt.children].forEach(x => x.classList.toggle('on', x.dataset.nt === 'file'));
  };
  $s('#btnNewAi').onclick = openAiPanel;
  $s('#btnNew2').onclick = openFilePicker;
  $s('#btnNew2Ai').onclick = openAiPanel;
  $s('#btnAiGo').onclick = () => submitPrompt();
  // 新任务页：两种来源在这切换，默认 HTML
  {
    const nt2 = $('#newTabs');
    if (nt2) {
      nt2.onclick = (e) => {
        const b = e.target.closest('button[data-nt]');
        if (!b) return;
        const kind = b.dataset.nt;
        [...nt2.children].forEach(x => x.classList.toggle('on', x === b));
        if (kind === 'ai') openAiPanel();
        else { CUR = null; show('empty'); renderTasks(); }
      };
      console.log('[bind] newTabs wired');
    } else {
      console.warn('[bind] #newTabs missing');
    }
  }
  $s('#btnPick').onclick = () => $('#fileIn').click();
  $s('#fileIn').onchange = e => {
    const f = e.target.files?.[0];
    if (f) submitFile(f);
    e.target.value = '';
  };

  $s('#btnNewGo').onclick = () => {
    if (NEWHT === 'file') { $('#fileIn').click(); return; }
    submitPrompt();
  };
  $s('#ta').oninput = () => { const g = $('#btnAiGo'); if (g) g.disabled = !$('#ta').value.trim(); };

  $$('#mode button').forEach(b => b.onclick = () => {
    MODE = b.dataset.mode;
    $$('#mode button').forEach(x => x.classList.toggle('on', x === b));
  });

  $$('.vt button').forEach(b => b.onclick = () => setView(b.dataset.v));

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
  $s('#btnReveal').onclick = async () => {
    const t = TASKS.find(x => x.id === CUR);
    if (!t?.rpName) { toast('没有文件'); return; }
    try { await post('/api/reveal', { file: t.rpName }); }
    catch (e) { toast(friendly(e.message)); }
  };
  $s('#btnRetry').onclick = () => { toast('这条不能直接重试，重新拖一次文件更快'); };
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
      t.status = 'queued'; t.stage = null; t.err = null; t.seconds = null;
      t.rpName = null; t.previewName = null; t.nodes = null; t.pages = null;
      saveTasks(); renderTasks(); show('running'); renderRun(t);
      f.text().then(html => {
        t._html = html;
        const nm = guessNameFromHtml(html);
        if (nm) t.title = nm;
        saveTasks(); try { renderTasks(); } catch (e) {}
        runQueue();
      });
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
    if (t.kind !== 'prompt') { toast('这条是本地转换，用「换一个网页重转」'); return; }
    if (!t.prompt) { toast('没有留下当初的需求'); return; }
    t.status = 'queued'; t.stage = null; t.err = null; t.seconds = null;
    t.rpName = null; t.previewName = null;
    saveTasks(); renderTasks(); show('running'); renderRun(t);
    runQueue();
  };

  $s('#btnSet').onclick = openSet;
  const setNav = $('#setNav');
  if (setNav) setNav.onclick = e => {
    const b = e.target.closest('button[data-sec]');
    if (b) setSec(b.dataset.sec);
  };
  // 脏标记：任何输入变化都提示「有改动未保存」，保存/取消后清掉
  // 只认用户真实操作，程序赋值（isTrusted=false）不算改动
  const markDirty = e => { if (e && e.isTrusted === false) return; const d = $('#setDirty'); if (d) d.hidden = false; };
  ['#cfgProv', '#cfgBase', '#cfgKey', '#cfgModel'].forEach(sel => {
    const el = $(sel);
    if (el) { el.addEventListener('input', markDirty); el.addEventListener('change', markDirty); }
  });
  $s('#btnTheme').onclick = toggleTheme;
  applyTheme(document.documentElement.getAttribute('data-theme-pref') || 'auto');
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if ((document.documentElement.getAttribute('data-theme-pref') || 'auto') === 'auto') applyTheme('auto');
  });
  $s('#btnKeyEye').onclick = () => {
    const k = $('#cfgKey'), b = $('#btnKeyEye');
    if (!k || !b) return;
    const show = k.type === 'password';
    k.type = show ? 'text' : 'password';
    b.textContent = show ? '隐藏' : '显示';
    b.classList.toggle('on', show);
  };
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
  $s('#btnSetCancel').onclick = () => $s('#dlgSet').close?.();
  $s('#btnSetSave').onclick = saveSet;
  $s('#btnSetTest').onclick = async () => {
    toast('测试中…');
    try {
      const r = await api('/api/doctor');
      toast(r.ok ? '引擎和 AI 都正常' : '有问题：' + friendly(r.error || ''));
    } catch (e) { toast(friendly(e.message)); }
  };

  $s('#btnAbout').onclick = openAbout;
  $s('#btnAboutClose').onclick = () => $s('#dlgAbout').close?.();
  $s('#btnLogs').onclick = openLogs;
  $s('#btnLogsClose').onclick = () => $s('#dlgLogs').close?.();
}

(async function boot() {
  loadTasks();
  injectLocalStyles();
  bind();
  bindDrop();
  renderTasks();
  if (TASKS.length) { try { selectTask(TASKS[0].id); } catch (e) { console.warn(e); } }
  else show('empty');
  await refreshLive();
  try { initCompareEvents(); } catch (e) { /* 忽略 */ }
  // 窗口被切走再切回来时，WKWebView 可能把页面恢复成了半截状态：
  // 任务列表还在、右边一片白。每次可见就重画一次当前任务。
  const repaint = () => {
    try {
      if (!TASKS.length) { show('empty'); return; }
      const id = (CUR && TASKS.some(t => t.id === CUR)) ? CUR : TASKS[0].id;
      if (!document.hidden) selectTask(id);
    } catch (e) { console.warn('[repaint]', e); }
  };
  window.addEventListener('focus', repaint);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) repaint(); });
  // 打开界面就跟服务器对一次账，历史以服务器为准
  syncHistory().catch(() => {});
  runQueue();
})();

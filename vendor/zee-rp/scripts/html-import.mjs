import { tmpdir } from 'node:os';

// 页面名/工程名不能带 emoji、控制字符、零宽字符：Axure 打开能显示，但保存时会抛异常
const EMOJI_ANY = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;
const safeName = (s, max) => String(s == null ? '' : s)
  .replace(EMOJI_ANY, '')
  .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029]/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max || 80) || '未命名页面';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertNotProtected, resolveWorkDir } from './engine.mjs';
import { spawnPythonSync } from './python.mjs';
import { findChromeExecutable, launchChrome } from '../studio/cdp.mjs';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

export function isHtmlInput(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.includes('\n')) return false;
  if (/^(?:https?|file):\/\//i.test(trimmed)) return true;
  return /\.html?(?:[?#].*)?$/i.test(trimmed);
}

function startLocalHtmlServer(rootDir) {
  const realRoot = realpathSync(rootDir);
  return createServer((req, res) => {
    try {
      const reqPath = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname);
      const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const full = realpathSync(resolve(realRoot, relPath));
      if (!full.startsWith(realRoot + sep) && full !== realRoot) {
        res.writeHead(404).end();
        return;
      }
      if (!statSync(full).isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', MIME_TYPES[extname(full).toLowerCase()] ?? 'application/octet-stream');
      createReadStream(full).on('error', () => res.destroy()).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  });
}

function rgbToHex(cssColor) {
  if (typeof cssColor !== 'string') return null;
  const trimmed = cssColor.trim();
  if (trimmed.startsWith('#')) {
    return trimmed.length === 4
      ? `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toUpperCase()
      : trimmed.slice(0, 7).toUpperCase();
  }
  const m = trimmed.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
  if (!m) return null;
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  if (alpha < 0.04) return null;
  const hex = [m[1], m[2], m[3]].map(v => Math.max(0, Math.min(255, Math.round(Number(v)))).toString(16).padStart(2, '0')).join('').toUpperCase();
  if (alpha < 0.99) {
    const aHex = Math.max(1, Math.min(255, Math.round(alpha * 255))).toString(16).padStart(2, '0').toUpperCase();
    return `#${hex}${aHex}`;
  }
  return `#${hex}`;
}

// R11：动态浮层探测 ——「先真的打开，再采集」。
// 很多页面把浮层内容（右键菜单、点击后才创建的弹窗、Chart.js 图表……）交给页面脚本懒渲染：
// 仅把 display:none 临时改成 block 不会出现数据。这里用真实事件把打开动作触发一遍，等脚本
// 渲染稳定后 diff 出「原本隐藏、现在可见」的容器，把动作记成 Axure 交互；测完点关闭控件 /
// 按 Esc 还原页面。只试点「文案像打开浮层」的可见触发 + 模拟一次右键，不命中就快速返回。
// 注意：本函数经 toString() 送进浏览器执行，必须自包含，不能引用模块内的任何变量。
async function probeFilterGroups() {
  const out = { ok: false, groups: [], cards: [], notes: [] };
  let idc = 0;
  const idOf = el => { try { if (!el.id) el.id = '__zf' + (++idc); } catch (e) { return ''; } return el.id; };
  const vis = el => { if (!el || !el.isConnected) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const txt = el => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const ALL_RE = /^(全部|不限|所有|all)/i; // 「全部优先级」这类带后缀的也算（b3 盲测）
  const parentGroups = new Map();
  for (const el of document.querySelectorAll('article,li,div,section')) {
    if (!vis(el)) continue;
    const cls = String(el.className || '').trim(); if (!cls) continue;
    const p = el.parentElement; if (!p) continue;
    if (!p.__fgid) p.__fgid = '__fg' + (parentGroups.size);
    const key = p.__fgid + '|' + el.tagName + '|' + cls;
    if (!parentGroups.has(key)) parentGroups.set(key, []);
    parentGroups.get(key).push(el);
  }
  const cardGroups = [];
  for (const [key, els] of parentGroups.entries()) {
    if (els.length < 4 || els.length > 60) continue;
    const r = els[0].getBoundingClientRect();
    if (r.height < 40) continue;
    const tt = els.reduce((a, e) => a + txt(e).length, 0) / els.length;
    if (tt < 10) continue;
    cardGroups.push({ key, parent: els[0].parentElement, items: els });
  }
  cardGroups.sort((a, b) => b.items.length - a.items.length);
  if (!cardGroups.length) { out.notes.push('no-card-group'); return out; }
  const cardEls = cardGroups[0].items;
  // 卡片可能被 JS 重建（innerHTML='' 再插）：记录标签/类名，snap 时重新查当前可见的同组卡片；
  // 结果按「文本」映射回初始卡片索引（初始卡片才是转换稿里的节点）。
  const cardCls0 = String(cardEls[0].className || '').trim().split(/\s+/)[0];
  const cardTag0 = String(cardEls[0].tagName || '').toLowerCase();
  const cardTexts0 = cardEls.map(txt);
  const snapCards = () => {
    let cur = [];
    try { if (cardCls0) cur = [...document.querySelectorAll(cardTag0 + '.' + cardCls0)].filter(vis); } catch (e) {}
    if (!cur.length) cur = cardEls.filter(vis);
    return cur;
  };
  const parentMap = new Map();
  for (const el of document.querySelectorAll('button,a,[role="button"],[onclick]')) {
    if (!vis(el)) continue;
    const t = txt(el); if (!t || t.length > 12) continue;
    const p = el.parentElement; if (!p || p === document.body) continue;
    if (!parentMap.has(p)) parentMap.set(p, []);
    parentMap.get(p).push(el);
  }
  const snap = () => snapCards().map(e => txt(e));
  for (const [p, els] of parentMap.entries()) {
    if (els.length < 2 || els.length > 12) continue;
    if (p === cardEls[0].parentElement) continue;
    if (!els.some(e => ALL_RE.test(txt(e)))) continue;
    const before = snap().join('\u0001');
    const initIdx = els.findIndex(e => /(^|\s)(active|selected|on|cur)(\s|$)/.test(String(e.className || '')));
    const rows = [];
    for (const chip of els) {
      try { chip.click(); } catch (err) {}
      await new Promise(r => setTimeout(r, 60));
      rows.push(snap());
    }
    try { els[initIdx >= 0 ? initIdx : 0].click(); } catch (err) {}
    await new Promise(r => setTimeout(r, 60));
    const after = snap().join('\u0001');
    if (after !== before) continue;
    const variants = new Set(rows.map(r => r.join('\u0001')));
    if (variants.size < 2) continue;
    out.groups.push({ chips: els.map((e, i) => {
      const shown = new Set(rows[i]);
      return { id: idOf(e), text: txt(e), active: i === (initIdx >= 0 ? initIdx : 0),
        visible: cardTexts0.map((t, j) => (shown.has(t) ? j : -1)).filter(j => j >= 0) };
    }) });
  }
  if (!out.groups.length) { out.notes.push('no-filter-group'); return out; }
  // 卡片被 JS 重建时初始 cardEls 已销毁：取「回到初始后当前 DOM」的同类卡片并打 id，
  // 这与紧随其后的 rich3 重采是同一批节点（applyFilterPlans 用 id 才能对上树节点）。
  out.cards = snapCards().map(idOf);
  out.ok = true;
  return out;
}

async function probeDynamicOverlays() {
  const out = { ok: false, ran: false, dirty: false, interactions: [], notes: [], containers: [], contextTargetId: null, prepared: false, preparedSteps: [], meta: {} };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const raf = () => new Promise(r => requestAnimationFrame(() => r()));
  const tick = async (ms) => { await raf(); await raf(); await sleep(ms); await raf(); };
  const raf2 = () => new Promise(r => requestAnimationFrame(() => r()));
  // 等价提速：等「条件成立」而不是死等固定毫秒（命中即返回；超时仍等满原等待）。
  const waitFor = async (cond, maxMs, stepMs = 24) => {
    if (window.__ZI_PROBE_LEGACY_WAIT__) { await tick(maxMs); try { return !!cond(); } catch (e) { return false; } }
    const t0 = Date.now();
    try { if (cond()) { await raf2(); return true; } } catch (e) {}
    while (Date.now() - t0 < maxMs) {
      await sleep(stepMs);
      try { if (cond()) { await raf2(); return true; } } catch (e) {}
    }
    try { return !!cond(); } catch (e) { return false; }
  };
  // 等「点击引起的 DOM 变动」静默：观察器必须在点击前挂上（同步 DOM 改动也要计入）。
  // 一次都没有变动 → 仍等满 maxMs（保底：延时定时器才出浮层的页面不受影响）；
  // 有变动 → 最后一次变动后 70ms 无新变动即继续（不再死等 380~520ms）。
  const observeStart = () => {
    const st = { last: -1, mutations: 0, mo: null };
    try {
      st.mo = new MutationObserver((recs) => { st.mutations += recs.length; st.last = Date.now(); });
      st.mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    } catch (e) {}
    return st;
  };
  const observeEnd = async (st, maxMs) => {
    if (window.__ZI_PROBE_LEGACY_WAIT__) { try { if (st.mo) st.mo.disconnect(); } catch (e) {} await tick(maxMs); return; }
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      await sleep(24);
      if (st.mutations > 0 && st.last >= 0 && Date.now() - st.last >= 70) break;
    }
    try { if (st.mo) st.mo.disconnect(); } catch (e) {}
    if (st.mutations > 0) await raf2();
  };
  const vis = el => {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    const tag = el.tagName;
    if (/^(SCRIPT|STYLE|LINK|META|TITLE|HEAD|TEMPLATE|NOSCRIPT|OPTION|BR|SOURCE|TRACK|PATH|G|LINE|CIRCLE|RECT|TEXT|POLYGON|POLYLINE|DEFS)$/.test(tag)) return false;
    let cs; try { cs = getComputedStyle(el); } catch (e) { return false; }
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };
  const clsOf = el => String((el && ((el.className && el.className.baseVal !== undefined) ? el.className.baseVal : el.className)) || '');
  const elems = () => Array.from(document.querySelectorAll('body *'));
  const visSet = () => { const s = new Set(); for (const el of elems()) { if (vis(el)) s.add(el); } return s; };
  // 多视图页的 .view/[data-view]/[data-page] 容器由 detectViews 按页采集（不参与本页交互目标）；
  // 探针把切页 tab 误当 toggle 时会让整棵视图子树（含表格→中继器）生成 toggle 动作，导致编译悬空。
  const isViewContainer = (el) => {
    try {
      if (!el || el.nodeType !== 1) return false;
      if (el.matches && el.matches('.view,.views,.page,.pages,.screen,.page-view,[data-view],[data-page]')) return true;
      return !!(el.closest && el.closest('[data-view],[data-page]'));
    } catch (e) { return false; }
  };
  let seq = 0;
  // 每轮探测一个随机 token：多视图导入里各页分别跑探针，固定从 1 开始的序号会在第 2 页起撞名，
  // 合并页面后同名节点会让导航/交互指向错误页面；随机前缀保证只在本页内自洽。
  const idToken = Math.random().toString(36).slice(2, 7);
  // 给浮层/触发元素留一份 DOM 语义线索（aria-label/title/标题文字/role/class），
  // 供 Node 侧把探针浮层折成动态面板时起可读的中文名字。
  const meta = out.meta;
  const ensureId = el => {
    if (!el) return null;
    if (!el.id) el.id = `zi_dyn_${idToken}_${++seq}`;
    if (!meta[el.id]) {
      let heading = '';
      let aria = '';
      try {
        const h = el.querySelector && el.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"],.modal-title,.modal-header,.dialog-title,.panel-title,.title');
        if (h) heading = String(h.innerText || h.textContent || '').split(/\n/)[0].replace(/\s+/g, ' ').trim().slice(0, 40);
      } catch (e) {}
      try { aria = String((el.getAttribute && el.getAttribute('aria-label')) || (el.getAttribute && el.getAttribute('title')) || '').replace(/\s+/g, ' ').trim().slice(0, 40); } catch (e) {}
      // 是否 fixed 定位（或祖先 fixed）：源页的视口弹窗/遮罩在 Axure 侧按 lightbox 显示（居中于当前视口、
      // 盖在页面所有内容之上），否则绝对定位在页面坐标原点，滚动后打开会落在视口外（u1/u10 复测发现）。
      let fixedPos = false;
      try {
        for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
          if (getComputedStyle(p).position === 'fixed') { fixedPos = true; break; }
        }
      } catch (e) {}
      meta[el.id] = { aria, heading, role: String((el.getAttribute && el.getAttribute('role')) || ''), cls: clsOf(el).slice(0, 120), fixed: fixedPos };
    }
    return el.id;
  };
  // 浮层文本快照：同一浮层被不同入口打开时，文本可能按数据重填（u4 每行订单 / u5 每张卡片）。
  // 首个打开该浮层的入口作为基线（即随后二次采集进原生稿的默认内容），其余入口的差异文本 → set-text。
  const __ovTextBase = new WeakMap();
  const __snapTexts = (root) => {
    const map = {};
    try {
      const q = [root];
      while (q.length) {
        const cur = q.pop();
        if (!cur || cur.nodeType !== 1) continue;
        const tg = cur.tagName;
        if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION|SVG|PATH)$/.test(tg)) continue;
        for (const ch of cur.children) q.push(ch);
        if (cur.children && cur.children.length) continue;   // 只记录叶子文本元素的完整文本
        let own = '';
        for (const n of cur.childNodes) { if (n.nodeType === 3) { const t = String(n.nodeValue || '').trim(); if (t) own += (own ? ' ' : '') + t; } }
        if (!own) continue;
        try { const id = ensureId(cur); map[id] = String(cur.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300); } catch (e) {}
      }
    } catch (e) {}
    return map;
  };
  // 页面级可见文本快照（叶子文本元素）与差异：用于 aria-pressed 状态切换组（u2 月付/年付改价格/说明）
  const __ancMap = {};
  const __snapVisibleTexts = () => {
    const map = {};
    try {
      const q = [document.body];
      while (q.length) {
        const cur = q.pop();
        if (!cur || cur.nodeType !== 1) continue;
        const tg = cur.tagName;
        if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION|SVG|PATH)$/.test(tg)) continue;
        for (const ch of cur.children) q.push(ch);
        if (cur.children && cur.children.length) continue;
        if (!vis(cur)) continue;
        let own = '';
        for (const n of cur.childNodes) if (n.nodeType === 3) { const tx = String(n.nodeValue || '').trim(); if (tx) own += (own ? ' ' : '') + tx; }
        if (!own) continue;
        const id2 = ensureId(cur);
        map[id2] = String(cur.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        // 行内 span（如 u2 的价格数字）会被合并进父段落的文字元件；父元素也补 id，Node 侧可先试父容器节点
        try { const par = cur.parentElement; if (par && par !== document.body && par !== document.documentElement) __ancMap[id2] = ensureId(par); } catch (e) {}
      }
    } catch (e) {}
    return map;
  };
  const __diffTexts = (a, b) => {
    const d = [];
    for (const k of Object.keys(b)) if (Object.prototype.hasOwnProperty.call(a, k) && a[k] !== b[k]) d.push({ domId: k, text: b[k], from: a[k], ...(__ancMap[k] ? { parentId: __ancMap[k] } : {}) });
    return d;
  };
  // 新出现的、最外层的可见容器（过滤 toast/tooltip 与过小的碎片）
  const appearedTop = (before) => {
    const appeared = [];
    for (const el of elems()) { if (!before.has(el) && vis(el)) appeared.push(el); }
    const aset = new Set(appeared);
    const top = appeared.filter(el => {
      let p = el.parentElement;
      while (p && p !== document.body && p !== document.documentElement) { if (aset.has(p)) return false; p = p.parentElement; }
      return true;
    });
    return top.filter(el => {
      const r = el.getBoundingClientRect();
      if (r.width * r.height < 6000) return false;
      const cls = clsOf(el);
      if (/toast|tooltip|popover|notification/i.test(cls)) return false;
      const hasControl = !!el.querySelector('button,input,select,textarea,a[href],canvas,table,[role="button"]');
      const txt = (el.innerText || el.textContent || '').trim();
      return hasControl || txt.length > 80;
    });
  };
  // 关闭语义词：除了「关闭/取消/×」，真实页面常用「我知道了 / 好的 / 明白」这类确认文案（u1 规则弹窗）。
  const CLOSE_WORDS = /^(关闭|关闭弹窗|关闭窗口|取消|返回|完成|确定|确认|我知道了|知道了|好的|明白|了解|×|✕|✖|╳|x|close|cancel|done|ok|got it|confirm)$/i;
  const CLOSE_HINT = /^(关闭|取消|返回|完成|确定|确认|我知道了|知道了|好的|明白|了解|close|cancel|done|ok|got it|confirm)/i;
  const findCloser = (el) => {
    const list = Array.from(el.querySelectorAll('button,[role="button"],a,[data-close],[data-dismiss],[aria-label],[class*="close"],[class*="cancel"]')).filter(c => c !== el && vis(c));
    let best = null, bestScore = 0;
    for (const c of list) {
      const text = String(c.textContent || '').trim().replace(/\s+/g, ' ');
      const aria = String(c.getAttribute('aria-label') || c.getAttribute('title') || '');
      const cls = clsOf(c);
      const attrs = Array.from(c.attributes || []).map(a => a.name).join(' ');
      let sc = 0;
      if (CLOSE_WORDS.test(text)) sc += 2;
      else if (text.length <= 14 && CLOSE_HINT.test(text)) sc += 1;
      if (/close|dismiss/i.test(cls)) sc += 2;
      if (/关闭|close|dismiss/i.test(aria)) sc += 1;
      // data-close-rule / data-dismiss-xxx 这类自定义关闭属性（u1 规则弹窗）也算
      if (c.hasAttribute('data-close') || c.hasAttribute('data-dismiss') || /data-(close|dismiss)/i.test(attrs)) sc += 2;
      if (sc > bestScore) { bestScore = sc; best = c; }
    }
    return best;
  };
  const dismissEscape = async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
    await tick(200);
  };
  // 关闭刚打开的容器：点内部关闭控件 → 不行按 Esc → 再不行标 dirty（由 Node 重新载入页面）
  const closeContainer = async (el, record) => {
    const closer = findCloser(el);
    if (closer) {
      const cid = ensureId(closer);
      try { closer.click(); } catch (e) {}
      await waitFor(() => !vis(el), 260);
      if (!vis(el) && record) record.push({ kind: 'probe-hide', event: 'click', triggerId: cid, targetIds: [el.id], hideTargetIds: [], initiallyHidden: false });
    }
    if (vis(el)) await dismissEscape();
    return !vis(el);
  };
  try {
    // 仅在存在「隐藏的、命名像浮层的、含控件的容器」时才跑，避免对普通页面产生副作用
    const hasHiddenOverlay = elems().some(el => {
      if (vis(el)) {
        // 可见的 aria-expanded / aria-controls 折叠开关也算探针候选（手风琴 / 折叠面板）
        try {
          if ((el.getAttribute && (el.getAttribute('aria-expanded') != null || el.getAttribute('aria-controls')))
            && el.matches && el.matches('button,[role="button"],[aria-expanded],[aria-controls]')) return true;
        } catch (e) {}
        return false;
      }
      const name = `${el.id || ''} ${clsOf(el)}`.toLowerCase();
      const roleHint = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase() === 'dialog'
        || String((el.getAttribute && el.getAttribute('aria-modal')) || '').toLowerCase() === 'true';
      if (!roleHint && !/modal|dialog|overlay|drawer|popup|lightbox/.test(name)) return false;
      return !!(el.querySelector && el.querySelector('button,input,select,textarea,canvas,table'));
    });
    // ── 3b. aria-pressed 状态切换组（如 u2 月付/年付）：点击只改页面内文本/状态，不拆页、不弹层 ──
    if (!out.dirty) {
      try {
        const groups = new Map();
        for (const b of Array.from(document.querySelectorAll('button,[role="button"],[aria-pressed]'))) {
          if (!vis(b) || !b.hasAttribute('aria-pressed')) continue;
          const par = b.parentElement; if (!par) continue;
          if (!groups.has(par)) groups.set(par, []);
          groups.get(par).push(b);
        }
        for (const [, btns] of groups) {
          if (out.dirty) break;
          if (btns.length < 2 || btns.length > 8) continue;
          const base = btns.find(b => b.getAttribute('aria-pressed') === 'true') || null;
          const clickW = async (b) => { const st = observeStart(); try { b.click(); } catch (e) {} await observeEnd(st, 380); };
          const b0 = __snapVisibleTexts();
          for (const b of btns) {
            if (!base || b === base) continue;
            await clickW(b);
            const after = __snapVisibleTexts();
            const diffs = __diffTexts(b0, after);
            if (diffs.length) out.interactions.push({ kind: 'probe-statetext', event: 'click', triggerId: ensureId(b), setTexts: diffs.slice(0, 40), initiallyHidden: false });
            await clickW(base);
          }
          if (base) {
            const other = btns.find(b => b !== base);
            await clickW(other);
            const b1 = __snapVisibleTexts();
            await clickW(base);
            const b2 = __snapVisibleTexts();
            const diffs = __diffTexts(b1, b2);
            if (diffs.length) out.interactions.push({ kind: 'probe-statetext', event: 'click', triggerId: ensureId(base), setTexts: diffs.slice(0, 40), initiallyHidden: false });
          }
        }
      } catch (e) { out.notes.push('pressed-toggle-error:' + String((e && e.message) || e)); }
    }

    if (!hasHiddenOverlay) { out.notes.push('no-hidden-overlay-candidate'); return out; }
    out.ran = true;
    // 探针会真的点按钮、派发右键：如果页面因此切了视图、换了内容（导航跳转、筛选、提交…），
    // 立刻记 dirty 并放弃二次采集与这次探测记录（调用方只在 prepared 时采用），避免把别的页面/状态
    // 当成当前页采回来（多视图站点尤其重要）。只比较可见文本 + URL，正常「打开弹窗 → 关闭」会回到同一签名。
    // 可见文本签名：必须跳过 opacity:0 / display:none / visibility:hidden 的子树。
    // 否则 JS 打开的 opacity:0 浮层（u4 订单详情）在打开时被按行填充文本、关闭后仍留在 DOM 里，
    // innerText 仍会返回这些文本 → 打开→填充→关闭被误判成「切页」（drifted），整次探针记录被丢弃。
    const tokOf = () => {
      try {
        const toks = [];
        const walk = (n) => {
          if (!n) return;
          if (n.nodeType === 3) {
            const t = String(n.nodeValue || '').trim();
            if (t) for (const w of t.split(/\s+/)) if (w) toks.push(w);
            return;
          }
          if (n.nodeType !== 1) return;
          if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.tagName)) return;
          let cs; try { cs = getComputedStyle(n); } catch (e) { return; }
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05)) return;
          for (const c of n.childNodes) walk(c);
        };
        walk(document.body);
        return toks;
      } catch (e) { return []; }
    };
    const onlyIn = (a, b) => {
      const m = new Map();
      for (const x of a) m.set(x, (m.get(x) || 0) + 1);
      let n = 0;
      for (const x of b) { const c = m.get(x) || 0; if (c > 0) m.set(x, c - 1); else n++; }
      return n;
    };
    const initialHref = String(location.href);
    // let：确认类关闭（u10「确认退出」）会改页面文案（昵称→未登录），基线与 URL 不变的文本变化
    // 按「副作用」刷新基线，而不是把整次探针当切页丢掉。
    let initialTok = tokOf();
    const drifted = (tag) => {
      const now = tokOf();
      const added = onlyIn(now, initialTok);
      const removed = onlyIn(initialTok, now);
      // URL 变了必算；纯文本变化 ≤ 4 个词（如「已加入对比：2 个节点」→「3 个节点」、一条状态提示）不算切页，
      // 页面结构级切换/筛选/导航会换掉大量词，仍会被拦下并放弃本次探测记录。
      if (String(location.href) === initialHref && added + removed <= 4) return false;
      out.dirty = true;
      const note = 'state-changed' + (tag ? ':' + tag : '') + `(±${added}/${removed}w, len ${initialTok.length}→${now.length})`;
      if (!out.notes.some(n => n === 'state-changed' || n.startsWith('state-changed:'))) out.notes.push(note);
      return true;
    };

    // 右键探测的公共方法与公共变量（prepare 阶段也要用）
    const findCtxTarget = () => {
      const sels = ['.topo-node', '[data-node]', '[class*="node"]', '[data-id]', 'svg g', 'main'];
      for (const s of sels) {
        let list = [];
        try { list = Array.from(document.querySelectorAll(s)); } catch (e) { list = []; }
        list = list.filter(el => vis(el) && !el.closest('.modal,.dialog,[role="dialog"],[class*="modal"],[class*="drawer"]'));
        if (list.length) {
          list.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return rb.width * rb.height - ra.width * ra.height; });
          return list[0];
        }
      }
      return null;
    };
    const dispatchCtx = async (target) => {
      const r = target.getBoundingClientRect();
      const cx = (target === document.body) ? Math.round(window.innerWidth / 2) : Math.max(1, Math.min(window.innerWidth - 2, r.left + r.width / 2));
      const cy = (target === document.body) ? Math.round(window.innerHeight / 2) : Math.max(1, Math.min(window.innerHeight - 2, r.top + r.height / 2));
      const _stc = observeStart();
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 2, buttons: 2 }));
      await observeEnd(_stc, 260);
      return { cx, cy };
    };

    // ── 1. 可见的「打开型」按钮 ──
    const OPEN_RE = /弹窗|弹框|对话框|modal|dialog|popup/i;
    const OPEN_WEAK = /打开|详情|查看|设置|编辑|新增|新建|添加|预览|放大|全屏|open|view|detail|settings|edit|add|new|preview/i;
    // 触发器语义不只写在按钮文字里：真实页面常见 data-open-rule 这类自定义属性（u1 四个入口）、
    // id=openLogout（u10 退出登录）、article[onclick="openDetail('t1')"]（u5 卡片整块可点）。
    // 命中这些信号也必须作为候选，否则探针一个按钮都不会点。
    const TRIGGER_KEY = /open|show|toggle|expand|reveal|modal|dialog|popup|detail|dismiss|rule/i;
    const ONCLICK_VERB = /open|show|toggle|detail|modal|dialog|popup|display|hidden|classList|style\s*\./i;
    const cands = [];
    const seen = new Set();
    const clickables = Array.from(document.querySelectorAll('button,[role="button"],[onclick],input[type="button"],input[type="submit"],a.btn,.btn,.button'));
    for (const el of clickables) {
      if (!el || seen.has(el) || !vis(el)) continue;
      seen.add(el);
      if (el.closest('[class*="toast"],[class*="tooltip"]')) continue;
      // 单元格整行 tr[onclick] 不给行本身记交互：原生表格/中继器会把行物化成「表格行 N」模板，
      // 行级 show 绑定时找不到该元件（Expected exactly one widget 表格行 2, found 0，u5 列表页直接 500）。
      // 行级详情由 rowTrig 采集、native-repeater-table 生成模板列形状 OnClick（jsRowClickDetail）。
      // 行内按钮（td button，如 u4 的「查看」）仍保留为候选。
      if (el.tagName === 'TR') continue;
      let label = String(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ');
      // 整块可点的卡片/表格行（u5 article[onclick]）文本远超 48 字：截断而不是丢弃
      if (label.length > 48) label = label.slice(0, 48);
      let score = 0;
      if (label) {
        if (OPEN_RE.test(label)) score += 3;
        if (OPEN_WEAK.test(label)) score += 1;
      }
      // AI 生成的弹窗按钮文案常常是业务动作（如「执行调整」「提交订单」），不会含 open/打开。
      // 只要按钮显式声明了弹窗语义，就必须作为探针候选，否则这类弹窗只能退回多控件平铺显隐。
      if (el.matches('[aria-haspopup="dialog"], [data-modal-open], [data-toggle="modal"], [data-bs-toggle="modal"], [data-modal-target]')) score += 4;
      // aria-expanded / aria-controls（u7 查看详情手风琴）
      if (el.hasAttribute('aria-expanded') || el.hasAttribute('aria-controls')) score += 2;
      // id / class / data-* 属性名里的触发语义（data-open-rule、openLogout…）
      const attrNames = Array.from(el.attributes || []).map(a => a.name).join(' ');
      const sig = `${el.id || ''} ${clsOf(el)} ${attrNames}`;
      if (TRIGGER_KEY.test(sig)) score += 2;
      // 内联 onclick 直接显示隐藏容器（文字没线索，如「内联 onclick」）：看它引用的元素开局时是否不可见
      const oc = String((el.getAttribute && el.getAttribute('onclick')) || '');
      if (oc) {
        // 函数名/语句里有显示隐藏动作（openDetail('t1') / style.display / classList.add）
        if (ONCLICK_VERB.test(oc)) score += 2;
        // 内联 onclick 只是调用页面函数（askDelete(1) → openModal('deleteModal') → classList.add）时，
        // 函数名里没有 open/show，旧打分 0 → 探针从不点「删除」，确认删除弹窗的触发就丢了（houtai）。
        // 读函数体（含被调用的一层页面函数）判断它是否做显示/隐藏/切状态 → 作为候选。
        try {
          const call = /^\s*([A-Za-z_$][\w$]*)\s*\(/.exec(oc);
          const fn = call && window[call[1]];
          if (typeof fn === 'function') {
            let src = Function.prototype.toString.call(fn).slice(0, 4000);
            const names = new Set((src.match(/\b[A-Za-z_$][\w$]*\s*\(/g) || []).map(s => s.replace(/\s*\($/, '')));
            for (const nm of [...names].slice(0, 8)) {
              const f2 = window[nm];
              if (typeof f2 === 'function' && f2 !== fn) { try { src += Function.prototype.toString.call(f2).slice(0, 2000); } catch (e) {} }
            }
            if (/open|show|toggle|display|classList|style\s*\.|addEventListener|modal|dialog|\.hidden|removeAttribute|setAttribute/i.test(src)) score += 2;
          }
        } catch (e) {}
        const refs = oc.match(/getElementById\(['"][^'"]+['"]\)|querySelector\(['"]#[^'"\s]+['"]\)/g) || [];
        for (const frag of refs) {
          const idm = frag.match(/\(['"]#?([^'"\s]+)['"]\)/);
          const ref = idm ? document.getElementById(idm[1]) : null;
          if (ref && ref !== el && !vis(ref)) { score += 1; break; }
        }
      }
      if (score <= 0) continue;
      cands.push({ el, score, label: label || sig.trim().slice(0, 24) });
    }
    cands.sort((a, b) => b.score - a.score);

    // 一次点击后「打开」的浮层：返回可见的浮层根（含控件或长文本）与独立遮罩（mask/backdrop/overlay 大底面、无控件）。
    // 只看「点击后从不可见变可见」的元素（before=visSet），所以 [hidden] / display:none / opacity:0 / .hidden 都能命中。
    const isRootMaskLike = (e) => /(mask|backdrop|scrim|overlay|遮罩)/i.test(`${e.id || ''} ${clsOf(e)}`)
      && (() => { const r = e.getBoundingClientRect(); return r.width * r.height > window.innerWidth * window.innerHeight * 0.2; })();
    const overlayOn = (before) => {
      const appeared = [];
      for (const e of elems()) { if (!before.has(e) && vis(e)) appeared.push(e); }
      const aset = new Set(appeared);
      const tops = appeared.filter(e => {
        let p = e.parentElement;
        while (p && p !== document.body && p !== document.documentElement) { if (aset.has(p)) return false; p = p.parentElement; }
        return true;
      });
      const roots = [], masks = [];
      for (const e of tops) {
        const r = e.getBoundingClientRect();
        if (r.width * r.height < 6000) continue;
        const cls = clsOf(e);
        if (/toast|tooltip|popover|notification/i.test(cls)) continue;
        const hasControl = !!e.querySelector('button,input,select,textarea,a[href],canvas,table,[role="button"]');
        const txt = (e.innerText || e.textContent || '').trim();
        // 独立遮罩（u4 #mask 这类只有背景色、没有控件与文本的全屏兄弟）
        if (isRootMaskLike(e) && !hasControl && txt.length < 40) { masks.push(e); continue; }
        if (!hasControl && txt.length <= 80) continue;
        roots.push(e);
      }
      return { roots, masks };
    };
    // 关闭入口：按「文字 / aria-label / data-close* / close 类」评分（u1 的 ×、我知道了、data-close-rule；u10 确认退出/取消）
    const findClosers = (el, seenCl) => {
      const out2 = [];
      let list = [];
      try { list = Array.from(el.querySelectorAll('button,[role="button"],a,[aria-label],[class*="close"],[class*="cancel"]')); } catch (e) { list = []; }
      for (const c of list) {
        if (c === el || !vis(c) || seenCl.has(c)) continue;
        seenCl.add(c);
        // 遮罩（点空白处关闭）不是「关闭按钮」：它由 findMasks 单独实测，避免把无 JS 监听的
        // 遮罩当成关闭控件点击后还开着 → 被误判成「切页」把整次探针丢掉（modal-overlay 夹具）。
        if (isRootMaskLike(c)) continue;
        const text = String(c.textContent || '').trim().replace(/\s+/g, ' ');
        const aria = String(c.getAttribute('aria-label') || c.getAttribute('title') || '');
        const cls = clsOf(c);
        const attrs = Array.from(c.attributes || []).map(a => a.name).join(' ');
        let sc = 0;
        if (text && text.length <= 14 && CLOSE_WORDS.test(text)) sc += 2;
        else if (text && text.length <= 14 && CLOSE_HINT.test(text)) sc += 1;
        if (aria && /关闭|取消|close|cancel|dismiss/i.test(aria)) sc += 2;
        if (/data-(close|dismiss)/i.test(attrs)) sc += 2;
        if (/(^|[\s_-])(close|dismiss|cancel|icon-close|modal-close|btn-close)([\s_-]|$)/i.test(cls)) sc += 1;
        if (sc > 0) out2.push({ el: c, sc });
      }
      out2.sort((a, b) => b.sc - a.sc);
      return out2.slice(0, 5).map(x => x.el);
    };
    // 遮罩候选：独立遮罩（loose masks）+ 浮层根自身像遮罩（.mask/.overlay 根，u5/u10）+ 根内部的遮罩子元素（u1 .modal-mask）
    const findMasks = (roots, looseMasks) => {
      const out2 = [];
      const add = m => { if (m && !out2.includes(m) && vis(m) && out2.length < 8) out2.push(m); };
      for (const m of looseMasks) add(m);
      for (const r of roots) {
        if (isRootMaskLike(r)) add(r);
        let all = [];
        try { all = Array.from(r.querySelectorAll('*')); } catch (e) { all = []; }
        for (const m of all) {
          if (m === r || !vis(m)) continue;
          const nm = `${m.id || ''} ${clsOf(m)}`;
          let attrs = '';
          try { attrs = Array.from(m.attributes || []).map(a => a.name).join(' '); } catch (e) {}
          if (!/(mask|backdrop|scrim|overlay|遮罩)/i.test(nm) && !/data-(close|dismiss)/i.test(attrs)) continue;
          const rr = m.getBoundingClientRect();
          if (rr.width * rr.height > window.innerWidth * window.innerHeight * 0.2 && !m.querySelector('button,input,select,textarea,[role="button"]')) add(m);
        }
      }
      return out2;
    };
    const closeCache = new Map();

    // ── 2. 每个候选：点击 → 等渲染 → diff 新容器 → 记录 → 关闭还原 ──
    for (const cand of cands.slice(0, 24)) {
      if (out.dirty) break;
      const el = cand.el;
      if (!vis(el)) continue;
      const tid = ensureId(el);
      const __txt0 = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const before = visSet();
      const beforeTok0 = tokOf();
      const _st520 = observeStart();
      const _tClick = Date.now();
      try { el.click(); } catch (e) { try { if (_st520.mo) _st520.mo.disconnect(); } catch (e2) {} continue; }
      // 弹窗内容可能在 rAF 里初始化图表/数据：DOM 静默后再多等一帧（observeEnd 已含 70ms 静默窗）
      await observeEnd(_st520, 520);
      // CSS 过渡（如 u4 订单详情 .detail 的 scale(.97)→scale(1)）不触发 DOM 变动，但会改变量测尺寸；
      // 等 document.getAnimations() 的动画跑完（仍受原 520ms 等待预算约束），再留一小段布局稳定窗。
      try {
        const left = 520 - (Date.now() - _tClick);
        if (left > 0) await waitFor(() => { try { const as = document.getAnimations ? document.getAnimations() : []; return !as || as.every(a => a.playState !== 'running'); } catch (e) { return true; } }, left);
      } catch (e) {}
      await tick(90);
      const __txt1 = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const ov = overlayOn(before);
      const opened = ov.roots;
      let ovTexts = null;
      if (opened.length) {
        try {
          const merged = {};
          for (const r of opened) { const m = __snapTexts(r); for (const k of Object.keys(m)) merged[k] = m[k]; }
          const baseKey = opened[0];
          const base = __ovTextBase.get(baseKey);
          if (!base) __ovTextBase.set(baseKey, merged);
          else {
            const d = [];
            for (const k of Object.keys(merged)) if (Object.prototype.hasOwnProperty.call(base, k) && base[k] !== merged[k]) d.push({ domId: k, text: merged[k], from: base[k] });
            if (d.length) ovTexts = d;
          }
        } catch (e) {}
      }
      if (!opened.length) {
        // 没有出现「浮层样」容器：可能是手风琴/折叠（accordion-toggle 门禁：.acc-head 展开小文本块、#fold-toggle 收起可见块）。
        // 再点一次同按钮：可见文本恢复原样 → 把被显隐的元素记成 probe-toggle（2c 会按同一 trigger/target 去重）；
        // 否则才按 drifted 判切页（原行为）。不这样做的话，候选阶段点一下折叠按钮就会把页面判成切页、丢掉整次探针。
        // 第一次点击后的可见性变化（probe-reveal：无浮层、再点不恢复、但隐藏元素出现/可见元素消失）
        const visAfterClick = visSet();
        const __revealed = []; const __gone = [];
        for (const e of visAfterClick) if (!before.has(e)) __revealed.push(e);
        for (const e of before) if (!visAfterClick.has(e)) __gone.push(e);
        const afterVis = visSet();
        const _st420 = observeStart();
        try { el.click(); } catch (e) {}
        await observeEnd(_st420, 420);
        if (tokOf().join('\u0001') === beforeTok0.join('\u0001')) {
          const changed = [];
          for (const e of before) if (!afterVis.has(e)) changed.push(e);
          for (const e of afterVis) if (!before.has(e)) changed.push(e);
          const cset = new Set(changed);
          const tops = changed.filter(e => {
            if (!e || e.nodeType !== 1) return false;
            let p = e.parentElement;
            while (p && p !== document.body && p !== document.documentElement) { if (cset.has(p)) return false; p = p.parentElement; }
            const txt = String(e.textContent || '').trim();
            return txt.length >= 8 || !!e.querySelector('button,input,select,textarea,table,canvas');
          }).slice(0, 4);
          if (tops.length && !tops.some(isViewContainer)) {
            const tIds = tops.map(ensureId);
            const key = tid + '|' + tIds.join(',');
            if (!out.interactions.some(ix => ix.kind === 'probe-toggle' && (ix.triggerId + '|' + (ix.targetIds || []).join(',')) === key)) {
              out.interactions.push({ kind: 'probe-toggle', event: 'click', triggerId: tid, targetIds: tIds, hideTargetIds: [], initiallyHidden: true, label: cand.label, ...(__txt1 && __txt1 !== __txt0 ? { toggleText: { off: __txt0, on: __txt1 } } : {}) });
            }
            out.notes.push('toggle-small:' + tid);
            continue;
          }
        }
        // probe-reveal：点击让隐藏元素出现 / 可见元素消失，再点不恢复（不是 toggle），也不是浮层
        //（如「保存」→ 显示表单错误提示；houtai 复评：保存/确认删除无动作，这类点击此前被当 click-no-overlay/drifted 丢掉）。
        if (__revealed.length || __gone.length) {
          const topsOf = (list) => {
            const set = new Set(list);
            return list.filter(e => {
              if (!e || e.nodeType !== 1) return false;
              let p = e.parentElement;
              while (p && p !== document.body && p !== document.documentElement) { if (set.has(p)) return false; p = p.parentElement; }
              const txt = String(e.textContent || '').trim();
              return txt.length >= 2 || !!(e.querySelector && e.querySelector('button,input,select,textarea,table,canvas,img'));
            }).slice(0, 8);
          };
          const rt = topsOf(__revealed); const gt = topsOf(__gone);
          if ((rt.length || gt.length) && ![...rt, ...gt].some(isViewContainer)) {
            out.interactions.push({ kind: 'probe-reveal', event: 'click', triggerId: tid, targetIds: rt.map(ensureId), hideTargetIds: gt.map(ensureId), initiallyHidden: true, label: cand.label });
            out.notes.push('reveal:' + tid + (rt.length ? '+show' + rt.length : '') + (gt.length ? '+hide' + gt.length : ''));
            continue;
          }
        }
        out.notes.push('click-no-overlay:' + tid);
        if (drifted(tid + ' ' + (cand.label || ''))) break;
        continue;
      }
      const hiddenRoots = () => opened.every(r => !vis(r));
      // 再点一次同一触发器：若浮层全部收回去 → 这是 toggle 型（u7 查看详情/收起详情），
      // 不是「找内部关闭控件」型；否则原代码会去浮层内部找 closer（找不到「立即申请」以外的按钮）→ dirty 丢掉整次探针。
      const _st440 = observeStart();
      try { el.click(); } catch (e) {}
      await observeEnd(_st440, 440);
      if (hiddenRoots() && !opened.some(isViewContainer)) {
        const tIds = opened.map(ensureId);
        const key = tid + '|' + tIds.join(',');
        const dup = out.interactions.some(ix => ix.kind === 'probe-toggle' && (ix.triggerId + '|' + (ix.targetIds || []).join(',')) === key);
        if (!dup) {
          out.interactions.push({ kind: 'probe-toggle', event: 'click', triggerId: tid, targetIds: tIds, hideTargetIds: [], initiallyHidden: true, label: cand.label, ...(__txt1 && __txt1 !== __txt0 ? { toggleText: { off: __txt0, on: __txt1 } } : {}) });
        }
        out.notes.push('toggle:' + tid);
        continue;
      }
      const ids = opened.map(ensureId);
      const looseMaskIds = ov.masks.map(ensureId);
      const targetIds = [...new Set([...ids, ...looseMaskIds])];
      out.interactions.push({ kind: 'probe-show', event: 'click', triggerId: tid, targetIds, hideTargetIds: [], initiallyHidden: true, label: cand.label, ...(ovTexts ? { setTexts: ovTexts } : {}) });
      out.containers.push(...targetIds);
      // 2b. 浮层内部若还有「再开一层」的按钮（如「打开二级弹窗」），也点开记录一层，关掉后再关外层
      const nestedSeen = new Set();
      for (const c of opened) {
        const openers = Array.from(c.querySelectorAll('button,[role="button"],a,[onclick]')).filter(b => {
          if (!vis(b)) return false;
          if (b.matches('.close,[data-close],[data-dismiss],[data-modal-close],[data-bs-dismiss]')) return false;
          const lb = String(b.innerText || b.value || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim().replace(/\s+/g, ' ');
          if (!lb || lb.length > 32 || /^[×✕xX]$/.test(lb) || /^(关闭|取消|返回|close|cancel)/i.test(lb)) return false;
          if (b.matches('[aria-haspopup="dialog"], [data-modal-open], [data-toggle="modal"], [data-bs-toggle="modal"], [data-modal-target]')) return true;
          return /弹窗|弹框|对话框|二级|子弹窗|子窗口|popup|dialog/i.test(lb);
        }).slice(0, 4);
        for (const b of openers) {
          if (nestedSeen.has(b) || !vis(b)) continue;
          nestedSeen.add(b);
          const bid = ensureId(b);
          const b0 = visSet();
          const bTok = tokOf(), bHref = String(location.href);
          try { b.click(); } catch (e) { continue; }
          await waitFor(() => appearedTop(b0).length > 0, 520);
          const more = appearedTop(b0);
          if (!more.length) { out.notes.push('nested-click-no-overlay:' + bid); continue; }
          const ids2 = more.map(ensureId);
          out.interactions.push({ kind: 'probe-show', event: 'click', triggerId: bid, targetIds: ids2, hideTargetIds: [], initiallyHidden: true, label: String(b.innerText || '').trim().slice(0, 40) });
          out.containers.push(...ids2);
          let closed2 = true;
          for (const c2 of more) { if (!(await closeContainer(c2, out.interactions))) closed2 = false; }
          if (!closed2) { await dismissEscape(); closed2 = more.every(c2 => !vis(c2)); }
          if (!closed2) { out.dirty = true; out.notes.push('nested-close-failed:' + ids2.join(',')); break; }
          await tick(80);
          // 外层浮层此刻还开着，不能拿初始页面签名比；只比较「点开内层前 → 关掉内层后」的局部签名
          const nowTok = tokOf();
          if (String(location.href) !== bHref || onlyIn(nowTok, bTok) + onlyIn(bTok, nowTok) > 4) {
            out.dirty = true; out.notes.push('state-changed:nested ' + bid); break;
          }
        }
        if (out.dirty) break;
      }
      if (out.dirty) break;
      // 2b'. 关闭「这一层」：关闭按钮（全部命中）与遮罩（实测）逐个绑定 → hide，不只在内部找第一个 closer。
      // 每个入口都「重新打开 → 关闭」一次验证：只有真的能把浮层关掉的控件才记成 probe-hide。
      const hidden = () => opened.every(r => !vis(r));
      const reopen = async () => {
        if (hidden()) { try { el.click(); } catch (e) {} await waitFor(() => opened.every(r => vis(r)), 340); }
        return opened.every(r => vis(r));
      };
      const clickCloses = async (c) => { try { c.click(); } catch (e) {} await waitFor(hidden, 260); return hidden(); };
      const aref = () => targetIds.slice().sort().join(',');
      const recordHide = (trg) => {
        const trgId = ensureId(trg);
        const existed = out.interactions.find(ix => ix.kind === 'probe-hide' && ix.triggerId === trgId && (ix.targetIds || []).slice().sort().join(',') === aref());
        if (existed) return existed;
        const rec = { kind: 'probe-hide', event: 'click', triggerId: trgId, targetIds: targetIds.slice(), hideTargetIds: [], initiallyHidden: false };
        out.interactions.push(rec);
        return rec;
      };
      const cacheKey = aref();
      const cached = closeCache.get(cacheKey);
      const seenCl = new Set();
      let closerList = [];
      let maskList = [];
      if (cached) {
        closerList = cached.closers.map(id => document.getElementById(id)).filter(Boolean);
        maskList = cached.masks.map(id => document.getElementById(id)).filter(Boolean);
      } else {
        for (const r of opened) closerList.push(...findClosers(r, seenCl));
        closerList = closerList.slice(0, 6);
        maskList = findMasks(opened, ov.masks);
      }
      // 确认类关闭（确认/确定/完成/好的/我知道了…）放最后实测：u10「确认退出」会把页面文案改成未登录。
      // 先测安全关闭与遮罩，二次采集才能拿到正常状态下的浮层内容；只有确实产生文本副作用才标 sideEffect，
      // 调用方据此跳过二次采集、沿用初始产物（弹窗隐藏内容第二轮已入产物）。
      const confirmRe = /^(确认|确定|完成|好的|明白了?|了解|我知道了|知道了|ok|done|got it|confirm)/i;
      const isConfirmLabel = (c) => confirmRe.test(String(c.textContent || '').trim() || String(c.getAttribute('aria-label') || ''));
      const safeClosers = closerList.filter(c => !isConfirmLabel(c));
      const confirmClosers = closerList.filter(c => isConfirmLabel(c));
      // 关闭类按钮（取消/遮罩/确认）都可能带页面副作用（u10：取消→toast「已取消」，确认退出→昵称/uid/标签/toast）。
      // 点前拍可见文本快照与内联 style；点后把变化记到这条 probe-hide（setTexts/hideDomIds/showTexts），
      // 再把页面还原回初始态（二次采集采到初始页面，toast 以隐藏带文案的元件入稿）。
      const snapCloseBefore = () => {
        const beforeT = __snapVisibleTexts();
        // toast/snackbar 不算页面文本变化：从 before 快照里排除提示容器，点击后可见的提示才会落进 appearedT
        try {
          for (const k of Object.keys(beforeT)) {
            const el2 = document.getElementById(k);
            if (el2 && /toast|snackbar|notification/i.test(String(el2.id || '') + ' ' + String(el2.className || '') + ' ' + String((el2.parentElement && el2.parentElement.className) || ''))) delete beforeT[k];
          }
        } catch (e) {}
        const styleSnap = new Map();
        try { for (const el2 of document.querySelectorAll('[id]')) styleSnap.set(el2.id, el2.getAttribute('style')); } catch (e) {}
        return { beforeT, styleSnap };
      };
      const applyCloseEffects = async (c, rec, beforeT, styleSnap) => {
        // 关闭后 toast 等提示可能是 0.2s opacity 过渡：等一小段再拍「点后」快照，否则过渡起点 <0.05 被当成不可见
        await tick(160);
        const nowTok = tokOf();
        if (!(String(location.href) === initialHref && nowTok.join('\u0001') !== initialTok.join('\u0001'))) return false;
        const afterT = __snapVisibleTexts();
        const diffs = __diffTexts(beforeT, afterT);
        const inOpened = (id) => { const el2 = document.getElementById(id); return !!(el2 && opened.some(r => r.contains(el2))); };
        if (diffs.length) rec.setTexts = diffs.slice(0, 20);
        const gone = Object.keys(beforeT).filter(k => !(k in afterT) && !inOpened(k));
        if (gone.length) {
          const els2 = gone.map(k => [k, document.getElementById(k)]).filter(x => x[1]);
          const topGone = els2.filter(([k, el2]) => !els2.some(([k2, el3]) => k2 !== k && el3.contains(el2)));
          rec.hideDomIds = topGone.map(([k]) => k).slice(0, 12);
        }
        const appearedT = Object.keys(afterT).filter(k => !(k in beforeT));
        if (appearedT.length) {
          rec.showTexts = [];
          for (const k of appearedT.slice(0, 6)) {
            const el2 = document.getElementById(k); if (!el2) continue;
            rec.showTexts.push({ domId: k, text: String(afterT[k] || '') });
            try {
              el2.classList.remove('show', 'visible', 'active', 'open');
              el2.setAttribute('data-zi-toast-restore', '1');
              el2.setAttribute('data-zi-toast-text', String(afterT[k] || ''));
              el2.textContent = '';
            } catch (e) {}
          }
        }
        // 还原点击造成的页面侧副作用，保持初始页签名
        for (const d2 of diffs) {
          const el2 = document.getElementById(d2.domId);
          if (el2) { try { el2.textContent = d2.from; } catch (e) {} }
        }
        for (const k of (rec.hideDomIds || [])) {
          const el2 = document.getElementById(k);
          if (!el2) continue;
          try {
            const orig = styleSnap.get(k);
            if (orig == null) el2.removeAttribute('style'); else el2.setAttribute('style', orig);
          } catch (e) {}
        }
        out.notes.push('side-effect-closer:' + (c.id || clsOf(c).slice(0, 16)));
        return true;
      };
      for (const c of safeClosers) {
        if (out.dirty) break;
        if (!(await reopen())) break;
        const snap = snapCloseBefore();
        const ok = await clickCloses(c);
        if (ok) { const rec = recordHide(c); await applyCloseEffects(c, rec, snap.beforeT, snap.styleSnap); }
        else {
          out.notes.push('closer-no-hide:' + (c.id || clsOf(c).slice(0, 16)));
          // 点击没有关掉浮层（可能是误点的普通按钮）。只有把浮层收起后，文本签名才该和初始页面比；
          // 否则「浮层还开着」本身就是文本差异，会被误判成切页。
          if (!hidden()) await dismissEscape();
          if (hidden() && drifted('closer ' + tid)) break;
        }
      }
      for (const m of maskList) {
        if (out.dirty) break;
        if (!(await reopen())) break;
        const snap = snapCloseBefore();
        const ok = await clickCloses(m);
        if (ok) { const rec = recordHide(m); await applyCloseEffects(m, rec, snap.beforeT, snap.styleSnap); }
        else {
          out.notes.push('mask-no-hide:' + (m.id || clsOf(m).slice(0, 16)));
          if (!hidden()) await dismissEscape();
          if (hidden() && drifted('mask ' + tid)) break;
        }
      }
      for (const c of confirmClosers) {
        if (out.dirty) break;
        if (!(await reopen())) break;
        const snap = snapCloseBefore();
        const ok = await clickCloses(c);
        if (ok) { const rec = recordHide(c); await applyCloseEffects(c, rec, snap.beforeT, snap.styleSnap); }
        else {
          out.notes.push('closer-no-hide:' + (c.id || clsOf(c).slice(0, 16)));
          if (!hidden()) await dismissEscape();
          if (hidden() && drifted('closer ' + tid)) break;
        }
      }
      // 兜底：以上都没关掉时，按 Esc / 旧 closeContainer 再试；仍失败才标 dirty
      if (!out.dirty && !hidden()) {
        await dismissEscape();
        if (!hidden()) {
          let closed = true;
          for (const r of opened) { if (!(await closeContainer(r, out.interactions))) closed = false; }
          if (!closed) { out.dirty = true; out.notes.push('close-failed:' + targetIds.join(',')); break; }
        }
      }
      if (out.dirty) break;
      closeCache.set(cacheKey, { closers: closerList.map(x => ensureId(x)), masks: maskList.map(x => ensureId(x)) });
      await tick(60);
      if (drifted(tid + ' ' + (cand.label || ''))) break;
    }

    // ── 2c. aria-expanded 手风琴 / 折叠面板：记录 toggle 交互并恢复原状态 ──
    if (!out.dirty) {
      const toggles = Array.from(document.querySelectorAll('button,[role="button"],[aria-expanded],[aria-controls]'))
        .filter(el => vis(el) && !el.closest('[class*="modal"],[class*="dialog"],[class*="drawer"]'))
        // aria-haspopup="dialog"/data-modal-open 的按钮即便带了 aria-controls，语义也是「打开弹窗」，不是手风琴折叠；
        // 误当 toggle 会再点一次尝试还原，而弹窗按钮不会二次点击关闭，最终把探针状态弄脏、丢掉整次浮层采集。
        .filter(el => !(el.matches && el.matches('[aria-haspopup="dialog"], [data-modal-open], [data-toggle="modal"], [data-bs-toggle="modal"], [data-modal-target]')));
      const seenT = new Set();
      for (const tel of toggles.slice(0, 12)) {
        if (out.dirty) break;
        let target = null;
        try {
          const ac = tel.getAttribute('aria-controls');
          if (ac) target = document.getElementById(ac);
          if (!target) {
            const dt = tel.getAttribute('data-target') || tel.getAttribute('data-bs-target') || '';
            if (dt) target = document.querySelector(dt.charAt(0) === '#' ? dt : '#' + dt);
          }
          if (!target) {
            const href = tel.getAttribute('href') || '';
            if (href.charAt(0) === '#' && href.length > 1) target = document.getElementById(href.slice(1));
          }
          if (!target) {
            const nx = tel.nextElementSibling;
            if (nx && nx.getBoundingClientRect && /acc-body|fold-body|collapse|panel-body|submenu|details|detail-row/i.test(clsOf(nx))) target = nx;
          }
          if (!target) continue;
        } catch (e) { continue; }
        // 表格内部的行展开目标会被原生表格物化吞掉，不能作为独立 toggle 目标（先跳过，避免编译失败）
        if (target.closest && target.closest('table')) continue;
        if (target === tel || seenT.has(target)) continue;
        if (isViewContainer(target)) continue;   // aria-controls 指向多视图面板（tab）不归探针管
        seenT.add(target);
        const tid = ensureId(tel); const targetId = ensureId(target);
        const beforeVis = vis(target);
        try { tel.click(); } catch (e) { continue; }
        await waitFor(() => vis(target) !== beforeVis, 260);
        const afterVis = vis(target);
        if (afterVis === beforeVis) { out.notes.push('toggle-no-change:' + tid); continue; }
        // 候选阶段已经把它当 toggle 记过（u7 查看详情）：不重复记录（重复的 toggle 会把显示/隐藏抵掉），只恢复状态
        if (out.interactions.some(ix => ix.kind === 'probe-toggle' && ix.triggerId === tid && (ix.targetIds || []).includes(targetId))) {
          try { tel.click(); } catch (e) {}
          await waitFor(() => vis(target) === beforeVis, 200);
          continue;
        }
        out.interactions.push({ kind: 'probe-toggle', event: 'click', triggerId: tid, targetIds: [targetId], hideTargetIds: [], initiallyHidden: !beforeVis });
        // 再点一次恢复初始状态，避免把页面留在展开/收起态影响后续探测和二次采集
        try { tel.click(); } catch (e) {}
        await waitFor(() => vis(target) === beforeVis, 200);
        if (vis(target) !== beforeVis) { out.notes.push('toggle-restore-failed:' + tid); }
      }
    }

    // ── 3. 右键菜单：模拟一次 contextmenu ──
      if (!out.dirty) {
      let target = findCtxTarget();
      if (!target) target = document.body;
      ensureId(target);
      let before = visSet();
      await dispatchCtx(target);
      let opened = appearedTop(before);
      if (!opened.length && target !== document.body) {
        // 节点上没有菜单 → 再试 body 中央（document 级监听）
        const b2 = visSet();
        await dispatchCtx(document.body);
        const o2 = appearedTop(b2);
        if (o2.length) { target = document.body; ensureId(target); opened = o2; }
      }
      if (opened.length) {
        out.contextTargetId = target.id;
        const menu = opened[0];
        const menuId = ensureId(menu);
        out.interactions.push({ kind: 'probe-show', event: 'contextmenu', triggerId: 'root', targetIds: [menuId], hideTargetIds: [], initiallyHidden: true });
        out.containers.push(menuId);
        // 菜单项：逐个点击，看是否打开下一层（弹窗），并记录菜单项 → 隐藏菜单
        for (let mi = 0; mi < 8 && !out.dirty; mi++) {
          if (!vis(menu)) {
            const b3 = visSet();
            await dispatchCtx(target);
            if (!appearedTop(b3).length) break;
          }
          if (!vis(menu)) break;
          const btns = Array.from(menu.querySelectorAll('button,[role="button"],a,[onclick]')).filter(b => vis(b));
          if (mi >= btns.length) break;
          const btn = btns[mi];
          const bid = ensureId(btn);
          const b4 = visSet();
          const _stm = observeStart();
          try { btn.click(); } catch (e) { continue; }
          await observeEnd(_stm, 520);
          const more = appearedTop(b4);
          const menuStill = vis(menu);
          if (more.length) {
            const ids2 = more.map(ensureId);
            out.interactions.push({ kind: 'probe-show', event: 'click', triggerId: bid, targetIds: ids2, hideTargetIds: menuStill ? [] : [menuId], initiallyHidden: true });
            out.containers.push(...ids2);
            for (const c of more) {
              if (!(await closeContainer(c, out.interactions))) { out.dirty = true; out.notes.push('close-failed:' + c.id); break; }
            }
          } else if (menuStill) {
            out.interactions.push({ kind: 'probe-hide', event: 'click', triggerId: bid, targetIds: [menuId], hideTargetIds: [], initiallyHidden: false });
          } else {
            // 菜单关了但没有新容器：同样是菜单项点击后的收起（Axure 里菜单不会自己消失，要显式隐藏）
            out.interactions.push({ kind: 'probe-hide', event: 'click', triggerId: bid, targetIds: [menuId], hideTargetIds: [], initiallyHidden: false });
          }
        }
        // 收起菜单：点一下 body（document 级 click 监听会隐藏）
        if (vis(menu)) {
          try { document.body.click(); } catch (e) {}
          await waitFor(() => !vis(menu), 220);
        }
        if (vis(menu)) await dismissEscape();
        if (vis(menu)) { out.dirty = true; out.notes.push('menu-dismiss-failed'); }
      } else {
        out.notes.push('no-context-menu');
      }
    }

    if (!out.dirty) drifted('after-menu');

    // ── 4. 留出一个「弹窗 + 右键菜单」同时可见的真实渲染状态给第二次采集 ──
    if (!out.dirty) {
      // 把所有主浮层依次重新打开（同层可共存的都留在画面上），二次采集时才能把所有浮层的真实 DOM 一起收进产物；
      // 嵌套浮层的触发按钮在所属外层打开后才可见，按交互记录顺序（外层先于内层）依次点击。
      const primaries = out.interactions.filter(i => i.kind === 'probe-show' && i.event === 'click' && (!i.hideTargetIds || !i.hideTargetIds.length));
      const preparedKeys = new Set();
      for (const primary of primaries) {
        const pKey = (primary.targetIds || []).join(',');
        if (preparedKeys.has(pKey)) continue;   // 同一面板的多个入口只需打开一次
        preparedKeys.add(pKey);
        const tel = document.getElementById(primary.triggerId);
        if (!tel || !vis(tel)) { out.notes.push('prepare-skip:' + primary.triggerId); continue; }
        const _tPrep = Date.now();
        try { tel.click(); } catch (e) {}
        const t0 = primary.targetIds[0] ? document.getElementById(primary.targetIds[0]) : null;
        await waitFor(() => t0 && vis(t0), 600);
        // 浮层可见 ≠ 稳了：CSS 过渡（u4 订单详情 scale(.97)→1，180ms）还在改量测尺寸；
        // 等动画跑完再采集（仍受原 600ms 等待预算约束），否则二次采集量到的是过渡中的尺寸。
        try {
          const left = 600 - (Date.now() - _tPrep);
          if (left > 0) await waitFor(() => { try { const as = document.getAnimations ? document.getAnimations() : []; return !as || as.every(a => a.playState !== 'running'); } catch (e) { return true; } }, left);
        } catch (e) {}
        await tick(70);
        if (t0 && vis(t0)) { out.preparedSteps.push({ type: 'click', id: primary.triggerId }); out.prepared = true; }
        else out.notes.push('prepare-missed:' + primary.triggerId);
      }
      // 不再把 probe-toggle（行内展开/收起，如 u7 查看详情）预先点开给第二次采集：
      // 展开态会把后续卡片整体下推、按钮文案变成「收起详情」，采集出的初始稿留下大片空白。
      // toggle 内容仍以原页收起态进入第一次采集的隐藏块分支（临时显示→量测→复原）。
      if (out.contextTargetId) {
        const ctel = document.getElementById(out.contextTargetId);
        if (ctel) {
          const before = visSet();
          await dispatchCtx(ctel);
          const mo = appearedTop(before).filter(el => (out.containers || []).includes(el.id));
          if (mo.length) { out.preparedSteps.push({ type: 'contextmenu', id: out.contextTargetId }); }
        }
      }
    }
    out.ok = out.interactions.length > 0;
  } catch (e) {
    out.notes.push('probe-error:' + String((e && e.message) || e));
  }
  return out;
}

// 表格数据探针（能力 2 · 中继器数据引擎第一步）：JS 驱动的排序/筛选/分页在当前采集里认不出来
// （控件没有 data-sort / data-filter-column / data-page 标记，tbody 初始只有第 1 页行）。
// 这里在真实页面上按控件语义操作一遍，只读数据、不改语义：
//   · 翻页：点分页按钮把各页数据行采全（去重、按出现顺序），最后恢复初始页；
//   · 排序：点表头，行序变了就说明是排序头 → 记下列、首次点击后的方向、数值/文本；
//     再点初始已排序表头直到行序恢复；
//   · 筛选：select 每个选项都切一遍，哪一列包含该选项文字就是筛选列；最后恢复原选项。
// 返回 { tables:[{ index, colCount, rows, headerTexts, pageSize, pagers, sorts, filters }] }。
// 页面状态全部还原；还原不了时调用方按 notes 判断（本函数不抛）。
async function probeTableData() {
  const out = { tables: [], notes: [] };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const raf = () => new Promise(r => requestAnimationFrame(() => r()));
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  const txtOf = el => norm(el && (el.innerText || el.textContent));
  const vis = el => {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    try {
      const cs = getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    } catch (e) { return false; }
  };
  const settle = async (ms) => { await raf(); await sleep(ms); await raf(); };
  const tables = [...document.querySelectorAll('table')].filter(vis);
  for (let ti = 0; ti < Math.min(tables.length, 3); ti++) {
    const table = tables[ti];
    const rec = { index: ti, notes: [] };
    try {
      const scopeOf = () => {
        const own = table.closest('[data-repeater]');
        if (own) return own;
        let p = table.parentElement;
        for (let i = 0; i < 3 && p && p !== document.body; i++, p = p.parentElement) {
          if (p.querySelectorAll('table').length === 1) return p;
        }
        return table.parentElement || document.body;
      };
      const scope = scopeOf();
      const readRows = () => [...table.querySelectorAll('tr')]
        .filter(tr => tr.closest('table') === table && !tr.closest('thead') && !tr.closest('tfoot') && vis(tr))
        .map(tr => [...tr.children].map(td => txtOf(td)));
      const sigOf = rows => rows.map(r => r.join('\u0001')).join('\u0002');
      const initialRows = readRows();
      rec.colCount = Math.max(0, ...initialRows.map(r => r.length));
      rec.headerTexts = [...table.querySelectorAll('thead tr:last-child th, tr:first-child th')].map(txtOf);
      rec.initialRows = initialRows;

      // ── 1. 分页：找分页控件（pager 容器里的按钮，或表格外层里的 上一页/下一页/数字 按钮）──
      const pagerRoots = new Set();
      try {
        for (const el of scope.querySelectorAll('[data-pagination],.pagination,.pager,nav,[class*="pag" i]')) {
          if (!el.closest('table')) pagerRoots.add(el);
        }
      } catch (e) {}
      if (!pagerRoots.size) pagerRoots.add(scope);
      const findPagerCtrls = () => {
        const seen = new Set(); const list = [];
        const test = el => {
          if (!el || seen.has(el) || el.closest('table') || !vis(el)) return;
          seen.add(el);
          if (!el.matches('button,a,[role="button"],[data-p],[data-page]')) return;
          const t = txtOf(el);
          const raw = String(el.getAttribute('data-p') ?? el.getAttribute('data-page') ?? '');
          if (!t && !raw) return;
          let kind = '';
          const pageNumRaw = /^\d+$/.test(raw.trim()) ? raw.trim() : '';
          if (/上一页|‹|«|prev/i.test(t) || /^(prev|previous)$/i.test(raw)) kind = 'previous';
          else if (/下一页|›|»|next/i.test(t) || /^next$/i.test(raw)) kind = 'next';
          else if (/^\d+$/.test(t) || pageNumRaw) kind = 'value';
          if (!kind || t.length > 8) return;
          let rect = null;
          try { const rr = el.getBoundingClientRect(); rect = { x: Math.round(rr.left + (window.scrollX || 0)), y: Math.round(rr.top + (window.scrollY || 0)), w: Math.round(rr.width), h: Math.round(rr.height) }; } catch (e) {}
          list.push({ el, text: t, raw, kind, page: kind === 'value' ? (/^\d+$/.test(t) ? t : pageNumRaw) : '', rect });
        };
        for (const r of pagerRoots) for (const el of r.querySelectorAll('button,a,[role="button"],[data-p],[data-page]')) test(el);
        return list;
      };
      const initialCtrls = findPagerCtrls();
      const pageNums = [...new Set(initialCtrls.filter(c => c.kind === 'value' && c.page).map(c => Number(c.page)))].filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
      rec.pagers = initialCtrls.map(c => ({ text: c.text, kind: c.kind, page: c.page, rect: c.rect || null }));
      if (pageNums.length > 1) {
        const active = initialCtrls.find(c => c.kind === 'value' && (c.el.classList.contains('on') || c.el.classList.contains('active') || c.el.classList.contains('current') || c.el.getAttribute('aria-current') === 'page'));
        const firstPage = active ? Number(active.page) : pageNums[0];
        const found = new Map();
        for (const n of pageNums) {
          const cur = findPagerCtrls().find(c => c.kind === 'value' && Number(c.page) === n);
          if (!cur) continue;
          try { cur.el.click(); } catch (e) { continue; }
          await settle(100);
          const rr = readRows();
          for (const r of rr) if (r.length) found.set(r.join('\u0001'), r);
        }
        // 恢复初始页
        const back = findPagerCtrls().find(c => c.kind === 'value' && Number(c.page) === firstPage);
        if (back) { try { back.el.click(); } catch (e) {} await settle(100); }
        rec.rows = [...found.values()];
        rec.paged = rec.rows.length > new Set(initialRows.map(r => r.join('\u0001'))).size;
        rec.pageSize = initialRows.length || null;
        if (!rec.paged) rec.notes.push('pager-clicked-but-no-new-rows');
      } else {
        rec.rows = [...new Set(initialRows.map(r => r.join('\u0001')))].map(k => initialRows.find(r => r.join('\u0001') === k));
      }

      // ── 2. 排序表头：点一下，行序变化 → 排序头；记下首次点击后的方向 ──
      rec.sorts = [];
      try {
        const initialSig = sigOf(readRows());
        const ths = [...table.querySelectorAll('thead th')];
        const sortedIdx = ths.findIndex(th => th.classList.contains('sorted') || /[↑↓]/.test(txtOf(th)));
        for (let ci = 0; ci < ths.length; ci++) {
          const th = ths[ci];
          if (!vis(th)) continue;
          const t = txtOf(th);
          const clickable = th.hasAttribute('data-k') || th.hasAttribute('data-sort') || th.hasAttribute('data-sort-column')
            || th.getAttribute('tabindex') === '0' || /[⇅↑↓]/.test(t) || getComputedStyle(th).cursor === 'pointer';
          if (!clickable) continue;
          const before = readRows();
          const thRect = (() => { try { const rr = th.getBoundingClientRect(); return { x: Math.round(rr.left + (window.scrollX || 0)), y: Math.round(rr.top + (window.scrollY || 0)), w: Math.round(rr.width), h: Math.round(rr.height) }; } catch (e) { return null; } })();
          const siOfTh = (x) => { const si = x.querySelector('.si'); return si ? txtOf(si) : ''; };
          const beforeSorted = th.classList.contains('sorted'), beforeSi = siOfTh(th);
          try { th.click(); } catch (e) { continue; }
          await settle(110);
          const after = readRows();
          // 必须与「点击前」比：点回初始已排序的列（如 u8 的 pv）时行序回到初始页顺序，但点击确实改变了排序。
          // 另外：某列的排序结果恰好与上一列同序时（u8 的 UV 与 PV 顺序相同）行序不变，
          // 但表头已出现 sorted 类 / 箭头从 ⇅ 变 ↑↓ —— 同样说明它是可排序表头。
          const marked = (!beforeSorted && th.classList.contains('sorted')) || (beforeSi !== siOfTh(th));
          if (!after.length || (sigOf(after) === sigOf(before) && !marked)) continue;
          const colIdx = th.cellIndex;
          const numOf = s => { const m = String(s || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : NaN; };
          const va = after[0]?.[colIdx] ?? '', vb = after[1]?.[colIdx] ?? '';
          const na = numOf(va), nb = numOf(vb);
          const numeric = Number.isFinite(na) && Number.isFinite(nb);
          let ascOut = numeric ? na <= nb : String(va).localeCompare(String(vb), 'zh') <= 0;
          if (ci === sortedIdx) {
            // 初始已按这一列排序（如 u8 的浏览量 PV 初始 desc）：源页首次点它是反向切换（desc→asc），
            // 前面的循环点击已改变了排序状态，所以首次点击方向要按「初始行序的方向取反」来记。
            const i0 = initialRows[0]?.[colIdx] ?? '', i1 = initialRows[1]?.[colIdx] ?? '';
            const n0 = numOf(i0), n1 = numOf(i1);
            const num0 = Number.isFinite(n0) && Number.isFinite(n1);
            const initAsc = num0 ? n0 <= n1 : String(i0).localeCompare(String(i1), 'zh') <= 0;
            ascOut = !initAsc;
          }
          rec.sorts.push({ colIndex: colIdx, headerText: t, numeric, ascending: ascOut, wasSorted: ci === sortedIdx, rect: thRect });
        }
        // 恢复初始排序：点初始未排序状态对应的表头，直到行序恢复（最多 5 次）
        if (sortedIdx >= 0) {
          for (let k = 0; k < 5; k++) {
            if (sigOf(readRows()) === initialSig) break;
            try { ths[sortedIdx].click(); } catch (e) { break; }
            await settle(110);
          }
        }
        if (sigOf(readRows()) !== initialSig) rec.notes.push('sort-restore-mismatch');
      } catch (e) { rec.notes.push('sort-error:' + ((e && e.message) || e)); }

      // ── 3. 筛选：表格所在区块里的 select ──
      rec.filters = [];
      try {
        const selects = [...scope.querySelectorAll('select')].filter(s => !s.closest('table'));
        for (const sel of selects) {
          const opts = [...sel.options].map(o => ({ text: txtOf(o) || String(o.textContent || '').trim(), value: String(o.value || '') }));
          if (opts.length < 2) continue;
          const origIdx = sel.selectedIndex;
          let filterCol = -1;
          const rowsPerOption = [];
          for (let oi = 0; oi < opts.length; oi++) {
            sel.selectedIndex = oi;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            await settle(90);
            const rr = readRows();
            rowsPerOption.push(rr.length);
            if (oi !== origIdx && filterCol < 0 && rr.length) {
              const cand = [];
              for (let c = 0; c < rec.colCount; c++) {
                if (rr.every(r => String(r[c] || '').includes(opts[oi].text))) cand.push(c);
              }
              if (cand.length === 1) filterCol = cand[0];
            }
          }
          sel.selectedIndex = origIdx;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          await settle(80);
          const selRect = (() => { try { const rr = sel.getBoundingClientRect(); return { x: Math.round(rr.left + (window.scrollX || 0)), y: Math.round(rr.top + (window.scrollY || 0)), w: Math.round(rr.width), h: Math.round(rr.height) }; } catch (e) { return null; } })();
          if (filterCol >= 0) rec.filters.push({ colIndex: filterCol, options: opts, clearIndex: origIdx, rect: selRect });
        }
      } catch (e) { rec.notes.push('filter-error:' + ((e && e.message) || e)); }

      // ── 4. 行内详情（u4 每行「查看」→ 订单详情）：逐行点开，读详情浮层里变化的可见文本字段 ──
      rec.details = null;
      try {
        let tbSeq = 0;
        const tbId = (el) => { if (el.id) return el.id; el.id = 'zi_tbd_' + (++tbSeq) + '_' + Math.random().toString(36).slice(2, 7); return el.id; };
        const readRowEls = () => [...table.querySelectorAll('tr')].filter(tr => tr.closest('table') === table && !tr.closest('thead') && !tr.closest('tfoot') && vis(tr));
        const TEXT_RE = /^(查看|详情|查看详情|编辑|处理)$/;
        // 稳定结构路径：每行重建 innerHTML 的详情字段（u4「商品明细」里的 商品名/规格/单价×数量/小计）
        // 每次都是新 DOM 节点、没有稳定 id；按「最近的稳定 id 祖先 > 标签.类:第n个」的结构路径分组，
        // 同一字段在每行都能对上。
        const stableKeyOf = (el) => {
          const segs = [];
          let cur = el;
          for (let d = 0; cur && cur !== document.body && cur !== document.documentElement && d < 14; d++) {
            const realId = cur.id && !/^zi_tbd_/.test(cur.id) ? cur.id : '';
            if (realId) { segs.unshift('#' + realId); break; }
            const tag = String(cur.tagName || '').toLowerCase();
            const cls = [...(cur.classList || [])].slice(0, 2).join('.');
            let nth = 1;
            let sib = cur.previousElementSibling;
            while (sib) { if (String(sib.tagName || '').toLowerCase() === tag) nth++; sib = sib.previousElementSibling; }
            segs.unshift(tag + (cls ? '.' + cls : '') + ':' + nth);
            cur = cur.parentElement;
          }
          return segs.join('>');
        };
        // 深度可见性：祖先链上任一 opacity:0 / visibility:hidden / display:none 都算不可见
        // （浮层用 opacity:0 藏起来时，内部叶子的自身 opacity 仍是 1，只查自身会误判为可见）。
        const visDeep = (el) => {
          for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
            try {
              const cs = getComputedStyle(n);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05) return false;
            } catch (e) { return false; }
          }
          return vis(el);
        };
        // 页面上除表格单元格外的可见叶子文本：id → 文本
        const visTexts = () => {
          const m = new Map();
          for (const el of document.body.querySelectorAll('*')) {
            if (el.closest('table') === table) continue;
            if (el.children.length > 0) continue;
            if (!visDeep(el)) continue;
            const tx = norm(el.textContent);
            if (!tx) continue;
            m.set(tbId(el), tx);
          }
          return m;
        };
        // 行内「查看/详情」按钮优先；没有时，若整行 tr 自身带 onclick（u5 列表行 openDetail），
        // 把 tr 当触发器（点整行打开详情浮层）。
        const rowTrig = (tr) => [...tr.querySelectorAll('button,a,[role="button"],[onclick]')].find(b => vis(b) && TEXT_RE.test(txtOf(b)))
          || ((tr.hasAttribute('onclick') || /onclick/i.test(tr.getAttribute('onclick') || '')) && /open|show|detail|modal|dialog/i.test(tr.getAttribute('onclick') || '') ? tr : null);
        const anyTrigger = [...table.querySelectorAll('tbody tr, tr')].map(rowTrig).find(Boolean);
        if (anyTrigger) {
          const detailBySig = new Map();
          const fieldIds = [];
          let fails = 0;
          // 点击前初始隐藏的容器 id（b2「详情」面板 #detail）：详情字段属于哪个隐藏容器，供绑定阶段补节点/补 show
          const hiddenIds0 = new Set();
          try { for (const e0 of document.querySelectorAll('[id]')) { const c0 = getComputedStyle(e0); if (c0.display === 'none' || c0.visibility === 'hidden') hiddenIds0.add(e0.id); } } catch (e) {}
          const pageList = pageNums.length ? pageNums : [null];
          for (const pn of pageList) {
            if (pn !== null) {
              const cur = findPagerCtrls().find(c => c.kind === 'value' && Number(c.page) === pn);
              if (cur) { try { cur.el.click(); } catch (e) {} await settle(100); }
            }
            const trs = readRowEls();
            for (const tr of trs) {
              const rt = [...tr.children].map(td => txtOf(td));
              const sig = rt.join('\u0001');
              if (detailBySig.has(sig)) continue;
              const trig = rowTrig(tr);
              if (!trig) continue;
              const before = visTexts();
              const beforeIdVis = new Set();
              try { for (const e0 of document.querySelectorAll('[id]')) if (visDeep(e0)) beforeIdVis.add(e0.id); } catch (e) {}
              try { trig.click(); } catch (e) { continue; }
              await settle(150);
              const after = visTexts();
              const fields = [];
              for (const [k, v] of after) {
                if (before.get(k) === v) continue;
                // 父级整段文本：被合并进父文字节点的字段（u4「订单号 QT261230091」「实付金额 ¥129.90」）
                // 只有叶子 id 找不到节点，需要父级整段文本 + 父级默认文本匹配。
                let pid = '', ptx = '', skey = '';
                try {
                  const el0 = document.getElementById(k);
                  if (el0) skey = stableKeyOf(el0);
                  const p0 = el0 ? el0.parentElement : null;
                  if (p0 && p0 !== document.body && !p0.closest('table')) { pid = tbId(p0); ptx = norm(p0.textContent); if (ptx.length > 120) ptx = ''; }
                } catch (e) {}
                let hid = '', frect = null;
                try {
                  const e1 = document.getElementById(k);
                  if (e1) {
                    const r1 = e1.getBoundingClientRect();
                    if (r1.width > 0 && r1.height > 0) frect = { x: Math.round(r1.left + (window.scrollX || 0)), y: Math.round(r1.top + (window.scrollY || 0)), w: Math.round(r1.width), h: Math.round(r1.height) };
                    for (let p = e1, d = 0; p && d < 14; p = p.parentElement, d++) { if (p.id && hiddenIds0.has(p.id)) { hid = p.id; break; } }
                  }
                } catch (e) {}
                fields.push([k, v, pid, ptx, skey, hid, frect]);
              }
              // 非叶子文本容器（u4 状态 pill #dStatus：<span id=dStatus><i></i>待发货</span>）：自身有 id、
              // 子元素都没有文本（只有装饰图标/圆点），整段文本随行变化；按 id 采它的 textContent。
              try {
                const have = new Set(fields.map(x => x[0]));
                for (const el2 of document.querySelectorAll('[id]')) {
                  const id2 = el2.id;
                  if (!id2 || /^zi_tbd_/.test(id2) || have.has(id2) || el2.closest('table') === table) continue;
                  if (beforeIdVis.has(id2)) continue; // 点击前就可见的带 id 元素（页头按钮等）不是详情字段
                  if (!visDeep(el2)) continue;
                  const tx2 = norm(el2.textContent);
                  if (!tx2 || tx2.length > 80) continue;
                  if ([...el2.children].some(c => String(c.textContent || '').trim())) continue;
                  fields.push([id2, tx2, '', '', '#' + id2]);
                }
              } catch (e) {}
              // 关闭浮层：优先点新出现的关闭/取消按钮（u4 的 ✕ 关闭），没有再用 Esc。
              // 浮层多为 opacity/transform 过渡（.18s）：关后等 240ms 再判定是否已不可见。
              const appearedEls = [...after.keys()].map(k => document.getElementById(k)).filter(Boolean);
              const closeBtn = appearedEls.find(el => el.matches && el.matches('button,[role="button"],a') && visDeep(el) && /^(关闭|取消|close|×|✕|✖|done|ok)$/i.test((txtOf(el) || el.getAttribute('aria-label') || '').trim()));
              if (closeBtn) { try { closeBtn.click(); } catch (e) {} await settle(240); }
              else {
                try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true })); } catch (e) {}
                await settle(240);
              }
              let closed = fields.every(([k]) => { const el = document.getElementById(k); return !el || !visDeep(el); });
              if (!closed) {
                // 仍可见：可能是遮罩没关，再按一次 Esc / 找浮层内的关闭按钮
                try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true })); } catch (e) {}
                const anyBtn = [...document.querySelectorAll('button,[role="button"],a')].find(el => visDeep(el) && !el.closest('table') && /^(关闭|取消|close|×|✕|✖|done|ok)$/i.test((txtOf(el) || el.getAttribute('aria-label') || '').trim()));
                if (anyBtn) { try { anyBtn.click(); } catch (e) {} }
                await settle(240);
                closed = fields.every(([k]) => { const el = document.getElementById(k); return !el || !visDeep(el); });
              }
              if (!closed) {
                fails++;
                try {
                  const still = fields.filter(([k]) => { const el = document.getElementById(k); return el && visDeep(el); }).map(([k]) => k + ':' + String((document.getElementById(k) && document.getElementById(k).textContent) || '').slice(0, 12));
                  rec.notes.push('detail-close-fail:' + (closeBtn ? 'btn' : 'esc') + ':' + still.slice(0, 3).join('|'));
                } catch (e) {}
                if (fails > 3) break; continue;
              }
              for (const [k, , , , skey] of fields) { const gk = skey || k; if (!fieldIds.includes(gk)) fieldIds.push(gk); }
              detailBySig.set(sig, fields);
            }
            if (fails > 3) break;
          }
          // 回到初始页
          if (pageNums.length > 1) {
            const init = initialCtrls.find(c => c.kind === 'value' && (c.el.classList.contains('on') || c.el.classList.contains('active') || c.el.classList.contains('current'))) || initialCtrls.find(c => c.kind === 'value');
            const fb = init ? findPagerCtrls().find(c => c.kind === 'value' && c.text === init.text) : null;
            if (fb) { try { fb.el.click(); } catch (e) {} await settle(100); }
          }
          if (detailBySig.size && fieldIds.length) {
            // 只保留至少一半行有值的字段（字段按行对齐 rec.rows 顺序；无触发按钮的行留空）
            const outRows = rec.rows || [];
            const fields = [];
            for (const k of fieldIds) {
              const pick = new Map();
              for (const r of outRows) {
                const f = detailBySig.get(r.join('\u0001'));
                const hit = f && f.find(x => (x[4] || x[0]) === k);
                if (hit) pick.set(r.join('\u0001'), hit);
              }
              const vals = outRows.map(r => { const hit = pick.get(r.join('\u0001')); return hit ? hit[1] : ''; });
              const pvals = outRows.map(r => { const hit = pick.get(r.join('\u0001')); return hit && hit[3] ? hit[3] : ''; });
              const leafId = (() => { for (const hit of pick.values()) return hit[0]; return ''; })();
              const firstHit = (() => { for (const hit of pick.values()) return hit; return null; })();
              const nonEmpty = vals.filter(x => x !== '').length;
              if (nonEmpty >= Math.max(1, Math.floor(outRows.length * 0.5))) fields.push({ domId: leafId, stableKey: k, values: vals, parentValues: pvals, panelDomId: firstHit ? String(firstHit[5] || '') : '', rect: firstHit ? firstHit[6] || null : null });
            }
            if (fields.length) rec.details = { fields, rows: outRows.length, captured: detailBySig.size, fails };
          }
          if (fails) rec.notes.push('detail-close-failed:' + fails);
        }
      } catch (e) { rec.notes.push('detail-error:' + ((e && e.message) || e)); }
      rec.ok = true;
    } catch (e) { rec.ok = false; rec.error = String((e && e.message) || e); }
    out.tables.push(rec);
  }
  return out;
}

async function extractInBrowserDom() {
    // ── 文字样式采集辅助（P0-2）────────────────────────────────────
    // 字号保留小数（11.5/12.5/13.5 这类半像素字号不能被 Math.round 吃掉）。
    function roundFontSize(v) {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 14;
    }
    // text-transform 在 Axure 文本里没有对应属性：直接在采集端把文字变成浏览器最终显示的形态。
    function applyTextTransform(s, tt) {
      const t = String(tt || '').toLowerCase();
      const raw = String(s == null ? '' : s);
      if (t === 'uppercase') return raw.toUpperCase();
      if (t === 'lowercase') return raw.toLowerCase();
      if (t === 'capitalize') return raw.replace(/(^|[\s\u00a0(（\[【])(\S)/g, (m, a, b) => a + b.toUpperCase());
      return raw;
    }
    // 从 computed style 采集文字排版属性。返回的对象直接展开进 label/paragraph/button 节点；
    // 字段名与 RP/1 允许的文字属性一致（verticalAlign/whiteSpace/textOverflow/wordBreak/textTransform/
    // textShadow/letterSpacing/italic/underline/strikethrough/maxLines）。
    function textStyleAttrs(cs) {
      const attrs = {};
      const deco = String(cs.textDecorationLine || cs.textDecoration || '').toLowerCase();
      if (/italic|oblique/.test(String(cs.fontStyle || '').toLowerCase())) attrs.italic = true;
      if (deco.includes('underline')) attrs.underline = true;
      if (deco.includes('line-through')) attrs.strikethrough = true;
      const lsRaw = cs.letterSpacing;
      if (lsRaw && lsRaw !== 'normal') {
        const lsv = parseFloat(lsRaw);
        if (Number.isFinite(lsv) && lsv !== 0) attrs.letterSpacing = Math.round(lsv * 100) / 100;
      }
      const va = String(cs.verticalAlign || '').toLowerCase();
      if (va && va !== 'baseline' && va !== 'initial' && va !== 'normal') attrs.verticalAlign = va;
      const ws = String(cs.whiteSpace || '').toLowerCase();
      if (ws && ws !== 'normal' && ws !== 'initial') attrs.whiteSpace = ws;
      const toRaw = String(cs.textOverflow || '').toLowerCase();
      if (toRaw && toRaw !== 'clip' && toRaw !== 'initial') {
        const to = toRaw.split(/\s+/).filter(Boolean).pop();
        if (to && to !== 'clip') attrs.textOverflow = to;
      }
      let lcRaw = '';
      try {
        lcRaw = String(cs.getPropertyValue ? cs.getPropertyValue('-webkit-line-clamp') : '').trim();
      } catch (e) {}
      if (!lcRaw && cs.webkitLineClamp != null) lcRaw = String(cs.webkitLineClamp).trim();
      if (lcRaw && lcRaw !== 'none') {
        const lc = parseInt(lcRaw, 10);
        if (Number.isFinite(lc) && lc > 0) attrs.maxLines = lc;
      }
      const wb = String(cs.wordBreak || '').toLowerCase();
      if (wb && wb !== 'normal' && wb !== 'initial') attrs.wordBreak = wb;
      const tt = String(cs.textTransform || '').toLowerCase();
      if (tt && tt !== 'none' && tt !== 'initial') attrs.textTransform = tt;
      const ts = cs.textShadow;
      if (ts && ts !== 'none') attrs.textShadow = String(ts);
      return attrs;
    }
    // 行内 run 只保留 run 级能表达的样式（Span 嵌套，与 layout 的 _make_run 对齐）。
    function spanStyleAttrs(cs) {
      const a = textStyleAttrs(cs);
      const out = {};
      for (const k of ['italic', 'underline', 'strikethrough', 'letterSpacing']) if (a[k] !== undefined) out[k] = a[k];
      if (cs.fontFamily) out.fontFamily = cs.fontFamily;
      return out;
    }

    // ── 导航标记传播 ──────────────────────────────────────────────
    // 多页导入时服务端只给「当前页对应的那一个导航项」打 data-zi-nav（顶部 tab），
    // 侧边栏菜单项不在同一个组里，于是导出后点不动。这里把「文字相同」的其它导航项
    // （a / button / li / role=tab|menuitem）补上同一标记：只加属性，不动布局。
    const NAV_PROPAGATED = (() => {
      try {
        const norm = t => String(t || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
        const marked = [];
        document.querySelectorAll('[data-zi-nav]').forEach(el => {
          const t = norm(el.innerText || el.textContent);
          const nav = el.getAttribute('data-zi-nav');
          if (t && nav) marked.push({ t, nav });
        });
        if (!marked.length) return 0;
        let n = 0;
        document.querySelectorAll('a,button,li,[role="tab"],[role="menuitem"],[role="link"]').forEach(el => {
          if (el.hasAttribute('data-zi-nav') || el.closest('[data-zi-nav]')) return;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return;
          const r = el.getBoundingClientRect();
          if (r.width < 24 || r.height < 12) return;
          const t = norm(el.innerText || el.textContent);
          if (!t || t.length > 24) return;
          const hit = marked.find(m => m.t === t) ||
            marked.find(m => m.t.length >= 2 && t.length >= 2 && Math.abs(m.t.length - t.length) <= 4 &&
              (m.t.indexOf(t) >= 0 || t.indexOf(m.t) >= 0));
          if (!hit) return;
          el.setAttribute('data-zi-nav', hit.nav);
          n++;
        });

        // 同构导航组的补全：一组同父兄弟（a/button/li）里恰好只有一项带标记时，
        // 说明这组就是页面导航、顺序与视图顺序一致，按索引差把标记推给其余项。
        // 这样每一页上的侧边栏都能点去任意页，而不是只有当前页那一条能点。
        const groups = new Map();
        document.querySelectorAll('a,button,li,[role="tab"],[role="menuitem"]').forEach(el => {
          if (!el.parentElement) return;
          if (el.parentElement.closest('[data-zi-nav]')) return;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return;
          const r = el.getBoundingClientRect();
          if (r.width < 24 || r.height < 12) return;
          const arr = groups.get(el.parentElement) || [];
          arr.push(el);
          groups.set(el.parentElement, arr);
        });
        groups.forEach(arr => {
          if (arr.length < 3 || arr.length > 12) return;
          const anchors = arr.map((el, i) => (el.hasAttribute('data-zi-nav') ? i : -1)).filter(i => i >= 0);
          if (anchors.length !== 1) return; // 一个都没有 / 已经全有 → 不猜
          const m = /^v(\d+)$/.exec(arr[anchors[0]].getAttribute('data-zi-nav') || '');
          if (!m) return;
          const base = Number(m[1]);
          arr.forEach((el, i) => {
            if (el.hasAttribute('data-zi-nav')) return;
            const t = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!t || t.length > 24) return;
            const idx = base + (i - anchors[0]);
            if (idx < 0) return;
            el.setAttribute('data-zi-nav', 'v' + idx);
            n++;
          });
        });
        // 同类兄弟补全（div/span 导航项）：侧边栏常是 <div class="nav-item">（不是 a/button/li），
        // 上面的组只认 a/button/li/role → 「用户管理」这类项在容器里找不到锚点。这里只对
        // 已标记 data-zi-nav 的元素的「同父 + 同 class」兄弟按索引差补 v 编号（不扫全页面，
        // 避免 powergrid 的表格/菜单标题等被误当导航）。
        document.querySelectorAll('[data-zi-nav]').forEach(anchor => {
          const par = anchor.parentElement; if (!par) return;
          const m = /^v(\d+)$/.exec(anchor.getAttribute('data-zi-nav') || ''); if (!m) return;
          const base = Number(m[1]);
          const cls = [...(anchor.classList || [])][0] || '';
          const arr = [...par.children].filter(x => cls ? (x.classList && x.classList.contains(cls)) : (x.tagName === anchor.tagName));
          if (arr.length < 3 || arr.length > 12) return;
          const ai = arr.indexOf(anchor); if (ai < 0) return;
          const anchors = arr.filter(x => x.hasAttribute('data-zi-nav'));
          if (anchors.length > 1) return;
          arr.forEach((el, i) => {
            if (el.hasAttribute('data-zi-nav')) return;
            try { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return; } catch (e) {}
            const t = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!t || t.length > 24) return;
            const idx = base + (i - ai); if (idx < 0) return;
            el.setAttribute('data-zi-nav', 'v' + idx); n++;
          });
        });
        return n;
      } catch (e) { return -1; }
    })();

    const SKIP = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'OPTION', 'SOURCE', 'TRACK']);
    const INLINE_TEXT_ONLY = new Set(['SPAN', 'STRONG', 'EM', 'B', 'I', 'U', 'SMALL', 'CODE', 'MARK', 'ABBR', 'TIME', 'SUP', 'SUB', 'BR']);
    // 采集始终以首屏（scrollX/scrollY=0）为准：即使预热回顶被页面自定义滚动行为
    // （如 html{scroll-behavior:smooth}）拖住，也在量坐标前强制瞬间回顶，保证
    // sticky/fixed 量到的是首屏初始位置，而不是页面中段/底部滚动后的位置。
    try {
      if ((window.scrollX || 0) !== 0 || (window.scrollY || 0) !== 0) {
        const rootEl = document.documentElement;
        const prevHtml = rootEl ? rootEl.style.scrollBehavior : '';
        const prevBody = document.body ? document.body.style.scrollBehavior : '';
        try { if (rootEl) rootEl.style.scrollBehavior = 'auto'; } catch (e) {}
        try { if (document.body) document.body.style.scrollBehavior = 'auto'; } catch (e) {}
        try { window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); } catch (e) { try { window.scrollTo(0, 0); } catch (e2) {} }
        try { if (rootEl) rootEl.style.scrollBehavior = prevHtml; } catch (e) {}
        try { if (document.body) document.body.style.scrollBehavior = prevBody; } catch (e) {}
      }
    } catch (e) {}
    const sx = window.scrollX || 0;
    const sy = window.scrollY || 0;
    // 半像素网格：父与子用同一把尺子量化后再相减，relX 只在归一化时取整一次。
    // 之前父子各自 Math.round 再相减，round 边界两侧会来回抖 1px（导航/侧栏错位的主因之一）。
    const snapHalf = v => Math.round(v * 2) / 2;

    const toHex = c => {
      if (!c) return null;
      const m = c.match(/^rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
      if (!m) return c.startsWith('#') ? c : null;
      const a = m[4] === undefined ? 1 : Number(m[4]);
      if (a < 0.04) return null;
      const h = [m[1], m[2], m[3]].map(n => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0')).join('').toUpperCase();
      if (a < 0.99) return '#' + h + Math.max(1, Math.min(255, Math.round(a * 255))).toString(16).padStart(2, '0').toUpperCase();
      return '#' + h;
    };

    // 6 位色（丢掉 alpha），渐变色标用：Axure 的渐变停靠点只吃实色
    const toHex6 = c => {
      const h = toHex(c);
      return h && h.length >= 7 ? h.slice(0, 7) : null;
    };

    // ── CSS 渐变文字（background-clip:text / -webkit-text-fill-color:transparent）──
    // 浏览器的做法：文字字形被裁成背景渐变的形状，getComputedStyle().color 是 transparent。
    // Axure 没有「文字渐变」这个原生样式；若照搬 backgroundImage，渐变会填到整个形状的底色上，
    // 字形要么被色块盖住、要么在导出里只剩一个纯色矩形（u2「隐藏费用」/u6「有清晰的解法。」）。
    // 统一策略（第三轮视觉包 D）：渐变背景不再作为该元素的形状填充，文字颜色取渐变的第一个色标，
    // 保留原生可编辑文字；行内渐变文字（h1 里的 <em>）并入同一段的多 run 文本，不再拆成重叠两件。
    const isGradientText = cs => {
      const img = String((cs && cs.backgroundImage) || '');
      if (!/gradient/i.test(img)) return false;
      const clip = `${(cs && cs.backgroundClip) || ''} ${(cs && cs.webkitBackgroundClip) || ''}`;
      if (/(^|\s)text(\s|$)/i.test(clip)) return true;
      // -webkit-text-fill-color:transparent 且带渐变背景（个别浏览器 computed backgroundClip 不回传 text）
      const fill = String((cs && cs.webkitTextFillColor) || '').replace(/\s+/g, '').toLowerCase();
      return fill === 'transparent' || fill === 'rgba(0,0,0,0)';
    };
    const gradientTextColor = cs => {
      const img = String((cs && cs.backgroundImage) || '');
      const m = img.match(/(?:rgba?\([^)]*\)|#[0-9a-fA-F]{3,8})/);
      const c = m ? toHex6(m[0]) : null;
      if (c) return c;
      const own = toHex6((cs && cs.color) || '');
      return own || '#111827';
    };
    // 文字颜色统一入口：渐变文字取渐变首色（不透明），普通文字取 color
    const textColorOf = cs => (isGradientText(cs) ? gradientTextColor(cs) : toHex((cs && cs.color) || ''));

    // 按顶层逗号切分：rgba()/linear-gradient() 内部的逗号不切
    const splitTop = s => String(s).split(/,\s*(?![^()]*\))/);

    // CSS box-shadow → 结构化数组（Axure 原生阴影效果）
    // "rgba(20,30,60,.14) 0px 8px 24px 0px, rgba(20,30,60,.08) 0px 2px 4px 0px"
    // → [{type:'outer',color:'#141E3C',opacity:.14,x:0,y:8,blur:24,spread:0}, ...]
    const parseBoxShadow = css => {
      if (!css || css === 'none') return null;
      const out = [];
      for (const raw of splitTop(css)) {
        const part = raw.trim();
        if (!part) continue;
        const isInner = /\binset\b/i.test(part);
        const cm = part.match(/rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}/);
        const color = cm ? cm[0] : '#000000';
        const lens = (part.replace(color, ' ').replace(/\binset\b/gi, ' ')
          .match(/-?\d*\.?\d+(?:px)?/g) || []).map(parseFloat);   // '0px' → 0，Number() 会得 NaN
        const [x = 0, y = 0, blur = 0, spread = 0] = lens;
        let hex = '#000000', op = 1;
        const rgb = color.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
        if (rgb) {
          hex = '#' + [rgb[1], rgb[2], rgb[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('').toUpperCase();
          op = rgb[4] === undefined ? 1 : Number(rgb[4]);
        } else if (color.startsWith('#')) {
          let h = color.slice(1);
          if (h.length === 3) h = h.split('').map(ch => ch + ch).join('');
          if (h.length === 8) { op = Number('0x' + h.slice(6)) / 255; h = h.slice(0, 6); }
          hex = '#' + h.toUpperCase();
        }
        if (op < 0.03) continue;                                   // 全透明阴影等于没有
        if (!blur && !x && !y && !spread) continue;                // 零偏移零模糊没有视觉意义
        out.push({ type: isInner ? 'inner' : 'outer', color: hex, opacity: Number(op.toFixed(3)), x, y, blur, spread });
      }
      return out.length ? out : null;
    };

    // linear-gradient(...) → "135deg,#2F6FD8 0%,#7C4DFF 100%"
    // 颜色停靠点位置（如 hero 的 55%）必须保留：只留颜色的话中间色会落到 50%，与源页偏差明显。
    // 线性渐变的停靠点解析（颜色 + 可选位置 %）。px 停靠点返回 null（交给纯色兜底）。
    const parseStops = tokens => {
      const stops = [];
      for (const t of tokens) {
        const tk = t.trim();
        if (!tk) continue;
        // transparent 是合法的 CSS 色标（径向渐变的透明外圈、遮罩式背景都靠它）；
        // 之前只认 rgb()/#hex，遇到 `transparent 62%` 就整段渐变解析失败 → 纯色兜底（u9 hero）。
        const stop = tk.match(/^(rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}|transparent)(?:\s+(-?\d*\.?\d+)(%|px))?/i);
        if (!stop) continue;
        if (stop[3] === 'px') return null; // 非百分比位置：不硬算
        // 保留 alpha（rgba → #RRGGBBAA，transparent → #00000000）：Axure 的渐变停靠点吃
        // 8 位色（native-scene.mjs 的 rgbOf / layout.hex_to_rgb_float 都按 8 位解 a），
        // 丢弃 alpha 会把「淡色叠加在底色上」变成不透明实色。
        // Chrome 的 computedStyle 会把 `transparent` 序列化成 `rgba(0, 0, 0, 0)`；
        // toHex 把 alpha<0.04 当"无颜色"返回 null，渐变停靠点这里要把它当透明色标保留。
        const am = stop[1].match(/^rgba?\(\s*[\d.]+\s*[,\s]+[\d.]+\s*[,\s]+[\d.]+(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
        const isTransparent = /^transparent$/i.test(stop[1]) || (am && am[1] !== undefined && Number(am[1]) < 0.004);
        const color = isTransparent ? '#00000000' : toHex(stop[1]);
        if (!color) continue;
        stops.push({ color, pos: stop[2] !== undefined ? Math.max(0, Math.min(100, parseFloat(stop[2]))) : null });
      }
      if (stops.length < 2) return null;
      if (stops.some(s => s.pos !== null)) {
        // 按 CSS 规则补全：首 0、尾 100、中间缺失按相邻已知位置线性插值，回退位置钳住
        const pos = stops.map(s => s.pos);
        if (pos[0] === null) pos[0] = 0;
        if (pos[pos.length - 1] === null) pos[pos.length - 1] = 100;
        let i = 0;
        while (i < pos.length) {
          if (pos[i] === null) {
            let j = i;
            while (j < pos.length && pos[j] === null) j++;
            const start = pos[i - 1], end = pos[j], steps = j - i + 1;
            for (let k = i; k < j; k++) pos[k] = start + (end - start) * (k - i + 1) / steps;
            i = j;
          } else i++;
        }
        for (let k = 1; k < pos.length; k++) if (pos[k] < pos[k - 1]) pos[k] = pos[k - 1];
        return stops.map((s, k) => `${s.color} ${Math.round(pos[k] * 100) / 100}%`).join(',');
      }
      return stops.map(s => s.color).join(',');
    };

    // 渐变归一化：
    //   · linear-gradient → "135deg,#A 0%,#B 55%,#C 100%"（Axure 原生 linear-gradient）
    //   · radial-gradient → "radial:cx%,cy%,rx%,ry%,#A 0%,#B 100%"（Axure 原生 radial-gradient：
    //     RP 11 自带 Training/Prototype Starter.rp 的 Style PropList 实证有 fill-type:radial-gradient +
    //     fill-center-point/fill-axis1/fill-axis2；axvg.mjs 也说明 angular 会被导入成线性）
    //   · repeating-* / conic-gradient → null（原生表达不了，退回纯色首色兜底 + 明确 warning）
    const normGradient = (bgImg, boxW, boxH) => {
      if (!bgImg || !/gradient/i.test(bgImg)) return null;
      if (/repeating-(?:linear|radial|conic)-gradient/i.test(bgImg)) return null;
      const m = bgImg.match(/(?:^|[^a-z-])linear-gradient\(([^()]*(?:\([^()]*\)[^()]*)*)\)/i);
      if (m) {
        let angle = 180;
        const tokens = [];
        for (const tk of splitTop(m[1])) {
          const t = tk.trim();
          if (!t) continue;
          if (/^-?\d*\.?\d+deg$/i.test(t)) { angle = parseFloat(t); continue; }
          if (/^(to\s|left|right|top|bottom)/i.test(t)) {
            const dirs = t.toLowerCase().split(/\s+/).slice(1);
            const h = dirs.includes('right') ? 1 : (dirs.includes('left') ? -1 : 0);
            const v = dirs.includes('bottom') ? 1 : (dirs.includes('top') ? -1 : 0);
            const a = { '1,0': 90, '-1,0': 270, '0,1': 180, '0,-1': 0, '1,1': 135, '-1,1': 225, '1,-1': 45, '-1,-1': 315 }[`${h},${v}`];
            if (a !== undefined) angle = a;
            continue;
          }
          tokens.push(t);
        }
        const stops = parseStops(tokens);
        return stops ? `${angle}deg,${stops}` : null;
      }
      const rm = bgImg.match(/(?:^|[^a-z-])radial-gradient\(([^()]*(?:\([^()]*\)[^()]*)*)\)/i);
      if (!rm) return null;
      const W = Math.max(1, Number(boxW) || 1), H = Math.max(1, Number(boxH) || 1);
      const tokens = splitTop(rm[1]).map(t => t.trim()).filter(Boolean);
      let shape = 'ellipse', sizeKind = 'farthest-corner', sizeVals = [], center = { x: 0.5, y: 0.5 };
      const posWord = { left: 0, center: 50, right: 100, top: 0, bottom: 100 };
      let firstStop = 0;
      for (let i = 0; i < tokens.length; i++) {
        if (/^(rgba?\(|#[0-9a-f])/i.test(tokens[i])) { firstStop = i; break; }
        firstStop = i + 1;
        const raw = tokens[i];
        const at = raw.split(/\s+at\s+/i);
        const geom = at.length > 1 ? at[0] : (/^at\s+/i.test(raw) ? '' : raw);
        const pos = at.length > 1 ? at[1] : (/^at\s+/i.test(raw) ? raw.replace(/^at\s+/i, '') : '');
        for (const w of geom.split(/\s+/).filter(Boolean)) {
          if (w === 'circle' || w === 'ellipse') { shape = w; continue; }
          if (/^(closest|farthest)-(side|corner)$/i.test(w)) { sizeKind = w.toLowerCase(); continue; }
          const mm = w.match(/^(-?\d*\.?\d+)(px|%)$/i);
          if (mm) sizeVals.push({ v: parseFloat(mm[1]), u: mm[2].toLowerCase() });
        }
        if (pos) {
          const parts = pos.split(/\s+/).filter(Boolean);
          const xRaw = parts[0] || '50%', yRaw = parts[1] || parts[0] || '50%';
          const parseP = (s, vertical) => {
            if (/^-?\d*\.?\d+%$/.test(s)) return Math.max(-2, Math.min(3, parseFloat(s) / 100));
            if (/^-?\d*\.?\d+px$/i.test(s)) return parseFloat(s) / (vertical ? H : W);
            const wd = String(s).toLowerCase();
            if (wd in posWord) return posWord[wd] / 100;
            return vertical ? (s ? 0.5 : 0.5) : 0.5;
          };
          center = { x: parseP(xRaw, false), y: parseP(yRaw, true) };
        }
      }
      const stops = parseStops(tokens.slice(firstStop));
      if (!stops) return null;
      const cx = center.x * W, cy = center.y * H;
      const dl = cx, dr = W - cx, dt = cy, db = H - cy;
      const hyp = (dx, dy) => Math.sqrt(dx * dx + dy * dy);
      const corners = [[dl, dt], [dr, dt], [dl, db], [dr, db]];
      let rx, ry;
      if (shape === 'circle' || (sizeVals.length < 2 && shape !== 'ellipse')) {
        let r;
        if (sizeVals.length === 1) r = sizeVals[0].u === 'px' ? sizeVals[0].v : sizeVals[0].v / 100 * Math.max(W, H);
        else if (sizeKind === 'closest-side') r = Math.min(dl, dr, dt, db);
        else if (sizeKind === 'farthest-side') r = Math.max(dl, dr, dt, db);
        else if (sizeKind === 'closest-corner') r = Math.min(...corners.map(([a, b]) => hyp(a, b)));
        else r = Math.max(...corners.map(([a, b]) => hyp(a, b)));
        rx = ry = r;
      } else if (sizeVals.length === 2) {
        rx = sizeVals[0].u === 'px' ? sizeVals[0].v : sizeVals[0].v / 100 * W;
        ry = sizeVals[1].u === 'px' ? sizeVals[1].v : sizeVals[1].v / 100 * H;
      } else if (sizeKind === 'closest-side') {
        rx = Math.min(dl, dr); ry = Math.min(dt, db);
      } else if (sizeKind === 'farthest-side') {
        rx = Math.max(dl, dr); ry = Math.max(dt, db);
      } else {
        // 椭圆 closest/farthest-corner：与盒子同宽高比，过最近的/最远的角点
        const k = corners.map(([a, b]) => hyp(a / W, b / H));
        const kk = sizeKind === 'closest-corner' ? Math.min(...k) : Math.max(...k);
        rx = kk * W; ry = kk * H;
      }
      if (!(rx > 0)) rx = 1;
      if (!(ry > 0)) ry = 1;
      const f2 = v => String(Math.round(v * 100) / 100);
      return `radial:${f2(center.x * 100)},${f2(center.y * 100)},${f2(rx / W * 100)},${f2(ry / H * 100)},${stops}`;
    };

    // 元素级 background-image:url(...)（不是页面整页背景）：按 background-size/position/repeat
    // 在离屏 canvas 上复刻成一张位图 → 作为该元素的底层图片节点（现有链路没有别的地方会采它）。
    const bgImageToDataUrl = async (el, cs, w, h) => {
      try {
        const bg = String(cs.backgroundImage || '');
        // data URL 里可能带单引号（SVG 属性）→ 双引号包裹时不能在这里截断
        const um = bg.match(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)]+))\s*\)/);
        if (!um) return null;
        const bgUrlSrc = (um[1] || um[2] || um[3] || '').trim();
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.src = bgUrlSrc;
        if (!img.complete || !img.naturalWidth) {
          await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('bg image failed')); });
        }
        const iw = img.naturalWidth || 1, ih = img.naturalHeight || 1;
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        const sizeRaw = String(cs.backgroundSize || 'auto').split(',')[0].trim();
        let dw = iw, dh = ih;
        if (sizeRaw.startsWith('cover') || sizeRaw.startsWith('contain')) {
          const s = sizeRaw.startsWith('cover') ? Math.max(w / iw, h / ih) : Math.min(w / iw, h / ih);
          dw = iw * s; dh = ih * s;
        } else if (sizeRaw !== 'auto') {
          const ps = sizeRaw.split(/\s+/);
          const val = (s, base) => /%$/.test(s) ? parseFloat(s) / 100 * base : (parseFloat(s) || 0);
          dw = ps[0] ? val(ps[0], w) : iw;
          dh = ps[1] ? val(ps[1], h) : (ps[0] && !/%$/.test(ps[0]) ? dh : (ps[0] && /%$/.test(ps[0]) ? dh : dh));
          if (ps.length === 1 && /%$/.test(ps[0])) dh = ih * (parseFloat(ps[0]) / 100 * w / iw);
        }
        const posRaw = String(cs.backgroundPosition || '0% 0%').split(',')[0].trim().split(/\s+/);
        const posVal = (s, base, d) => {
          if (/^-?\d*\.?\d+%$/.test(s)) return parseFloat(s) / 100 * (base - d);
          if (/^-?\d*\.?\d+px$/i.test(s)) return parseFloat(s);
          const kw = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };
          return (String(s).toLowerCase() in kw) ? kw[String(s).toLowerCase()] * (base - d) : 0;
        };
        const ox = posVal(posRaw[0] || '0%', w, dw), oy = posVal(posRaw[1] || '50%', h, dh);
        const rep = String(cs.backgroundRepeat || 'repeat').split(',')[0].trim();
        const rx = /repeat/.test(rep) && !/no-repeat/.test(rep);
        const ry = rep === 'repeat' || rep === 'repeat-y';
        const x0 = rx ? ox - Math.ceil((ox + 1) / dw) * dw : ox;
        const y0 = ry ? oy - Math.ceil((oy + 1) / dh) * dh : oy;
        const x1 = rx ? w : ox + dw;
        const y1 = ry ? h : oy + dh;
        for (let y = y0; y < y1; y += dh) for (let x = x0; x < x1; x += dw) ctx.drawImage(img, x, y, dw, dh);
        return c.toDataURL('image/png');
      } catch { return null; }
    };

    // 按 object-fit 语义把图片画进元件框：cover 等比裁切、contain 等比留白、
    // fill 才允许拉伸。之前一律 drawImage(el,0,0,w,h)，等比图在非等比框里必然变形。
    const imgToDataUrl = async (el, fit) => {
      try {
        const r = el.getBoundingClientRect();
        const w = Math.max(1, Math.round(r.width || el.naturalWidth || 100));
        const h = Math.max(1, Math.round(r.height || el.naturalHeight || 100));
        const iw0 = el.naturalWidth || (el.width || 0);
        const ih0 = el.naturalHeight || (el.height || 0);
        // 图片原始分辨率：源图比元件框更清晰时按（最多）2x 采样，别把 2x/高分辨率图压成框大小再放大变糊。
        const ss = (iw0 > 0 && ih0 > 0) ? Math.max(1, Math.min(2, Math.min(iw0 / w, ih0 / h))) : 1;
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * ss));
        c.height = Math.max(1, Math.round(h * ss));
        const ctx = c.getContext('2d');
        if (ss !== 1) ctx.scale(ss, ss);
        const mode = fit || 'fill';
        const iw = el.naturalWidth || (el.width || 0);
        const ih = el.naturalHeight || (el.height || 0);
        if (iw > 0 && ih > 0 && (mode === 'cover' || mode === 'contain' || mode === 'scale-down' || mode === 'none')) {
          let dw = w, dh = h, dx = 0, dy = 0;
          if (mode === 'cover') {
            const s = Math.max(w / iw, h / ih);
            dw = iw * s; dh = ih * s;
          } else if (mode === 'contain' || mode === 'scale-down') {
            const s = mode === 'scale-down'
              ? Math.min(1, w / iw, h / ih)
              : Math.min(w / iw, h / ih);
            dw = iw * s; dh = ih * s;
          } else { // none：原始像素尺寸，居中裁掉溢出部分
            dw = iw; dh = ih;
          }
          dx = (w - dw) / 2;
          dy = (h - dh) / 2;
          ctx.drawImage(el, dx, dy, dw, dh);
        } else {
          ctx.drawImage(el, 0, 0, w, h);
        }
        return c.toDataURL('image/png');
      } catch {
        return null;
      }
    };

    const svgToDataUrl = async svgEl => {
      try {
        const r = svgEl.getBoundingClientRect();
        const w = Math.max(2, Math.round(r.width));
        const h = Math.max(2, Math.round(r.height));
        const dpr = 3;
        const clone = svgEl.cloneNode(true);
        if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        // 克隆出来的 SVG 是脱离文档的：页面 CSS（.feature-icon svg { stroke: currentColor; fill: none }）
        // 和继承色都会丢，直接序列化会把描边图标画成默认黑色实心块。逐元素把「算完之后」的
        // presentation 样式写进 style，再序列化，保证离屏栅格化与源页 DOM 一致。
        const SVG_BAKE_PROPS = ['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width',
          'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray',
          'stroke-dashoffset', 'opacity', 'visibility', 'display', 'color', 'font-family', 'font-size',
          'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'letter-spacing',
          'stop-color', 'stop-opacity', 'paint-order', 'vector-effect'];
        try {
          const srcList = [svgEl, ...svgEl.querySelectorAll('*')];
          const dstList = [clone, ...clone.querySelectorAll('*')];
          for (let i = 0; i < srcList.length; i++) {
            const src = srcList[i], dst = dstList[i];
            if (!dst) continue;
            let cs;
            try { cs = getComputedStyle(src); } catch { continue; }
            const decls = [];
            for (const p of SVG_BAKE_PROPS) {
              const v = cs.getPropertyValue(p);
              if (v !== undefined && v !== '') decls.push(p + ':' + v);
            }
            if (decls.length) dst.setAttribute('style', decls.join(';'));
          }
        } catch {}
        if (!clone.getAttribute('viewBox')) clone.setAttribute('viewBox', `0 0 ${w} ${h}`);
        clone.setAttribute('width', String(w * dpr));
        clone.setAttribute('height', String(h * dpr));
        const xml = new XMLSerializer().serializeToString(clone);
        const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
        const img = new Image();
        await new Promise((resolveImg, rejectImg) => {
          img.onload = resolveImg;
          img.onerror = rejectImg;
          img.src = svgUrl;
        });
        const c = document.createElement('canvas');
        c.width = w * dpr;
        c.height = h * dpr;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, w * dpr, h * dpr);
        return c.toDataURL('image/png');
      } catch {
        return null;
      }
    };

    // SVG 的 stroke-dasharray → 数字数组；"6 4" / "6,4" / 单值（= [v,v]）都认
    const parseDashPattern = raw => {
      const nums = String(raw || '').trim().split(/[\s,]+/).map(Number).filter(v => Number.isFinite(v) && v > 0);
      if (!nums.length) return null;
      if (nums.length === 1) return [nums[0], nums[0]];
      return nums;
    };

    // 图表 SVG 按「画法」分组：每个 VectorShape 只能有一种填充，
    // 所以按 fill 色（实心图形）/ stroke 色+线宽+虚实（描边图形）各归一组。
    // 饼图的三个扇区 = 三组；网格线 + 折线 = 各自一组；不再因为「多色」整张图退回位图。
    const groupByPaint = list => {
      const by = new Map();
      for (const o of list) {
        // dashOffset 参与 key：两个同色同虚线的圆弧若 offset 不同，是两段不同的弧，
        // 合并成一组会让它们叠在同一段上（能源结构环形图的 4 个扇区就是这样）。
        const matKey = o.mat ? `:m${o.mat.join(',')}` : '';
        const key = o.fill ? `f:${o.fill}${matKey}` : `s:${o.stroke}:${o.sw}${o.dash ? ':d' : ''}:o${o.dashOffset || 0}${matKey}`;
        if (!by.has(key)) by.set(key, []);
        by.get(key).push(o);
      }
      return [...by.values()].map(items => {
        const fill = items[0].fill || null;
        return fill
          ? { paths: items, fill, stroke: null, sw: 0 }
          : { paths: items, fill: null, stroke: items[0].stroke || null, sw: items[0].sw || 1, dashOffset: items[0].dashOffset || 0 };
      });
    };

    // SVG → 矢量路径（真可编辑）。
    //   图表模式（默认）：尺寸 ≥120×80 的图表 SVG 直通，图标仍走 svgToDataUrl 贴图。
    //   图标模式（opts.icon，需 window.__ICON_VECTOR__，默认关）：单色/双色、路径 ≤60、
    //   不是铺满整页的背景 SVG 的小图标也转 VectorShape；多色/复杂图标保持贴图。
    const svgToPaths = (svgEl, opts = {}) => {
      const iconMode = Boolean(opts.icon);
      // 实验开关：SVG 矢量直通的 DSL/axvg 链路已通，但 Python 编译层会把节点重新 group 化、
      // 丢掉 paths，产物暂时变成空框（比贴图更糟）。默认关闭，等编译层支持后再打开。
      if (!window.__SVG_VECTOR__) return null;
      if (iconMode && !window.__ICON_VECTOR__) return null;
      try {
        const r = svgEl.getBoundingClientRect();
        const w = Math.max(2, Math.round(r.width));
        const h = Math.max(2, Math.round(r.height));
        const vb = svgEl.viewBox && svgEl.viewBox.baseVal;
        const vbW = vb && vb.width > 0 ? vb.width : w;
        const vbH = vb && vb.height > 0 ? vb.height : h;
        // preserveAspectRatio：默认 xMidYMid meet —— viewBox 等比缩放后居中，
        // 直接把 viewBox 坐标拉满元素会把圆环拉成椭圆（实测 baseline-full 的能源结构）。
        // 约定：mat = [ax,bx,cy,dy]，x' = ax*x+bx，y' = cy*y+dy（作用于 viewBox 坐标）。
        const parParts = String(svgEl.getAttribute('preserveAspectRatio') || '').trim().split(/\s+/);
        const stretch = parParts[0] === 'none';
        let mat = null;
        if (!stretch && (Math.abs(w / vbW - h / vbH) > 1e-6)) {
          const s = Math.min(w / vbW, h / vbH);
          const offX = (w - vbW * s) / 2, offY = (h - vbH * s) / 2;
          const ax = vbW * s / w, bx = vbW * offX / w;
          const cy2 = vbH * s / h, dy = vbH * offY / h;
          if (Math.abs(ax - 1) > 1e-6 || Math.abs(bx) > 1e-6 || Math.abs(cy2 - 1) > 1e-6 || Math.abs(dy) > 1e-6) {
            mat = [ax, bx, cy2, dy];
          }
        }
        if (iconMode) {
          // 图标：超大尺寸的不是图标（背景插画/图表交给贴图或图表模式）；
          // 铺满半个页面以上的也不是图标，避免把整页背景 SVG 拆成一堆路径。
          if (w > 200 || h > 200) return null;
          const pr = document.documentElement ? document.documentElement.getBoundingClientRect() : null;
          if (pr && pr.width > 0 && pr.height > 0 && w * h >= pr.width * pr.height * 0.5) return null;
        } else if (w < 120 || h < 80) return null;       // 太小是图标
        const shapes = svgEl.querySelectorAll('path, polyline, polygon, line, circle, ellipse, rect');
        if (!shapes.length) return null;
        // #RRGGBB / #RRGGBBAA 的 alpha 乘以额外 opacity（fill-opacity / stroke-opacity / 元素 opacity）
        const withAlpha = (hex, mul) => {
          if (!hex) return null;
          const h = String(hex).replace('#', '');
          if (h.length !== 6 && h.length !== 8) return hex;
          const base = h.slice(0, 6);
          const cur = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
          const a = Math.max(0, Math.min(1, cur * (Number.isFinite(mul) ? mul : 1)));
          if (a >= 0.995) return '#' + base.toUpperCase();
          return '#' + base.toUpperCase() + Math.max(1, Math.min(255, Math.round(a * 255))).toString(16).padStart(2, '0').toUpperCase();
        };
        const out = [];
        for (const k of shapes) {
          const cs = window.getComputedStyle(k);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
          const tn = k.tagName.toLowerCase();
          // SVG 渐变/图案填充（url(#id)）或 filter 等 Axure 矢量单色槽位表达不了的画法：
          // 整张 SVG 退回位图（走 svgToDataUrl，保留渐变与透明度），绝不能当纯色胡乱拆块
          // ——之前 u6 Hero 的半透明面板/阴影就是在这里被 toHex6 丢掉 alpha，变成不透明白块/黑卡。
          const attrFill = k.getAttribute('fill') || '';
          const attrStroke = k.getAttribute('stroke') || '';
          if (/^\s*url\(/i.test(cs.fill || '') || /^\s*url\(/i.test(cs.stroke || '')
            || /^\s*url\(/i.test(attrFill) || /^\s*url\(/i.test(attrStroke)) return null;
          let d = k.getAttribute('d');
          if (!d) {
            if (tn === 'polyline' || tn === 'polygon') {
              const raw = (k.getAttribute('points') || '').trim();
              if (raw) {
                const nums = raw.split(/[\s,]+/).map(Number).filter(Number.isFinite);
                if (nums.length >= 4) {
                  let dd = '';
                  for (let q = 0; q + 1 < nums.length; q += 2) dd += (q === 0 ? 'M' : 'L') + nums[q] + ',' + nums[q + 1] + ' ';
                  d = dd + (tn === 'polygon' ? 'Z' : '');
                }
              }
            } else if (tn === 'line') {
              d = `M${k.getAttribute('x1')},${k.getAttribute('y1')}L${k.getAttribute('x2')},${k.getAttribute('y2')}`;
            } else if (tn === 'circle') {
              const cx = Number(k.getAttribute('cx')), cy = Number(k.getAttribute('cy')), rr = Number(k.getAttribute('r'));
              // 起点必须与 SVG 一致（3 点钟、顺时针）：dashoffset 是沿路径计量的，
              // 起点错半圈，环形图的扇区就会整体转 180°（实测）。
              if (rr > 0) d = `M${cx + rr},${cy}A${rr},${rr} 0 1,1 ${cx - rr},${cy}A${rr},${rr} 0 1,1 ${cx + rr},${cy}Z`;
            } else if (tn === 'ellipse') {
              const cx = Number(k.getAttribute('cx')), cy = Number(k.getAttribute('cy'));
              const rx = Number(k.getAttribute('rx')), ry = Number(k.getAttribute('ry'));
              if (rx > 0 && ry > 0) d = `M${cx + rx},${cy}A${rx},${ry} 0 1,1 ${cx - rx},${cy}A${rx},${ry} 0 1,1 ${cx + rx},${cy}Z`;
            } else if (tn === 'rect') {
              const rx0 = Number(k.getAttribute('x')) || 0, ry0 = Number(k.getAttribute('y')) || 0;
              const rw = Number(k.getAttribute('width')), rh = Number(k.getAttribute('height'));
              const rxA = parseFloat(k.getAttribute('rx') || cs.rx) || 0;
              const ryA = parseFloat(k.getAttribute('ry') || cs.ry) || 0;
              const rx = Math.min(rxA || ryA, rw / 2), ry = Math.min(ryA || rxA, rh / 2);
              if (rw > 0 && rh > 0) {
                d = (rx > 0 && ry > 0)
                  ? `M${rx0 + rx},${ry0}H${rx0 + rw - rx}A${rx},${ry} 0 0 1 ${rx0 + rw},${ry0 + ry}V${ry0 + rh - ry}A${rx},${ry} 0 0 1 ${rx0 + rw - rx},${ry0 + rh}H${rx0 + rx}A${rx},${ry} 0 0 1 ${rx0},${ry0 + rh - ry}V${ry0 + ry}A${rx},${ry} 0 0 1 ${rx0 + rx},${ry0}Z`
                  : `M${rx0},${ry0}H${rx0 + rw}V${ry0 + rh}H${rx0}Z`;
              }
            }
          }
          // 图标的路径常常很短（feather 的 "M12 2L2 7" 只有 9 个字符），门槛按模式放宽
          if (!d || d.length < (iconMode ? 4 : 12)) continue;
          // fill 是否真的生效：SVG 的 computedStyle.fill 对没写 fill 的元素也会返回默认黑，
          // 但 <line>/开放折线没有面积，那个黑不会画出东西。硬当填充会得到一条黑线（实测：
          // 网格线整组变黑）。所以只有「闭合图形」或「显式写了 fill」才认这个填充。
          const explicitFill = k.getAttribute('fill') || (k.style && k.style.fill) || '';
          const closedShape = tn === 'circle' || tn === 'ellipse' || tn === 'rect' || tn === 'polygon'
            || (tn === 'path' && /[zZ]\s*$/.test(String(d || '')));
          // 沿祖先累乘 opacity（SVG 嵌套 g opacity 的视觉等价近似）
          let elemOp = 1;
          try {
            for (let anc = k; anc && anc.nodeType === 1; anc = anc.parentElement) {
              elemOp *= Math.max(0, Math.min(1, parseFloat(getComputedStyle(anc).opacity) || 1));
              if (anc === svgEl) break;
            }
          } catch { elemOp = 1; }
          let fill = cs.fill && cs.fill !== 'none' ? toHex(cs.fill) : null;
          if (!explicitFill && !closedShape) fill = null;
          if (fill) fill = withAlpha(fill, elemOp * (parseFloat(cs.fillOpacity) || 1));
          let stroke = cs.stroke && cs.stroke !== 'none' ? toHex(cs.stroke) : null;
          if (stroke) stroke = withAlpha(stroke, elemOp * (parseFloat(cs.strokeOpacity) || 1));
          const sw = stroke ? Math.max(0.5, parseFloat(cs.strokeWidth) || 1) : 0;
          if (!fill && !stroke) continue;
          // R2v：描边细节必须带下去 —— dasharray 决定是不是虚线，transform 决定 d 坐标还准不准
          const dash = stroke ? parseDashPattern(k.getAttribute('stroke-dasharray') || cs.strokeDasharray) : null;
          // stroke-dashoffset：环形图靠它把 4 个扇区错开，不实现就会全叠在 path 起点
          const dashOffset = stroke ? (parseFloat(k.getAttribute('stroke-dashoffset') || cs.strokeDashoffset) || 0) : 0;
          const tf = k.getAttribute('transform');
          out.push({ d, fill, stroke, sw, ...(dash ? { dash } : {}), ...(dashOffset ? { dashOffset } : {}), ...(mat ? { mat } : {}), ...(tf ? { tf } : {}) });
          if (iconMode) {
            if (out.length > 40) return null;            // 图标最多 40 条路径，再多就不是图标
          } else if (out.length >= 60) break;            // 再多就不是图表了
        }
        if (!out.length) return null;
        if (iconMode) {
          // 图标：按「填充色 / 描边色」分成 ≤2 组，每组一个 VectorShape（Axure 单形状只能单填充）。
          // 超过 2 色就不是单色/少色图标了，退回贴图更保真。
          const byColor = new Map();
          for (const o of out) {
            const key = o.fill ? `f:${o.fill}` : `s:${o.stroke}`;
            if (!byColor.has(key)) byColor.set(key, []);
            byColor.get(key).push(o);
          }
          if (byColor.size > 2) return null;
          const groups = [...byColor.values()].map(list => {
            const fill = list[0].fill || null;
            return fill
              ? { paths: list, fill, stroke: null, sw: 0 }
              : { paths: list, fill: null, stroke: list[0].stroke || null, sw: list[0].sw || 1 };
          });
          return { w, h, vbW, vbH, paths: out, groups, icon: true };
        }
        // R2v（2026-12-12）：不再因为「多色」退回贴图。多色图形按画法分组，
        // 每组一个 VectorShape —— 饼图 = 3 个扇区 + 1 个圆心，网格线/折线各自一组。
        // 唯一还会退回贴图的情况：
        //   · 元素带 transform：d 里的坐标不是 viewBox 坐标，硬转会错位；
        //   · 分组超过 10 组：那是照片式插画，拆成几十个形状比一张位图更糟。
        if (out.some(o => o.tf)) return null;
        const groups = groupByPaint(out);
        if (!groups.length || groups.length > 10) return null;
        return { w, h, vbW, vbH, paths: out, groups };
      } catch { return null; }
    };

    // 样式兜底记录（不静默降级）：Axure 原生表达不了的 CSS 效果 → layout 栅格兜底或纯色兜底，
    // 并在转换结果的 warnings 里逐条说明。每类最多记 12 条，避免大页面刷屏。
    const styleFallbacks = [];
    const styleFallbackCount = {};
    const noteStyleFallback = (kind, el, detail) => {
      if (styleFallbacks.length >= 60) return;
      styleFallbackCount[kind] = (styleFallbackCount[kind] || 0) + 1;
      if (styleFallbackCount[kind] > 12) return;
      let text = '';
      try { text = String((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim().slice(0, 24); } catch (e) {}
      styleFallbacks.push({ kind, ...(text ? { text } : {}), ...(el && el.id ? { domId: el.id } : {}), ...(detail ? { detail } : {}) });
    };
    let count = 0;
    const MAX_NODES = 6000;
    const labelTextForControl = el => {
      if (el.labels && el.labels.length > 0) return (el.labels[0].textContent || '').trim();
      const parentLabel = el.closest('label');
      if (parentLabel) return (parentLabel.textContent || '').trim();
      const sib = el.nextElementSibling;
      if (sib && (sib.tagName === 'LABEL' || sib.tagName === 'SPAN')) return (sib.textContent || '').trim();
      return '';
    };

    // 装饰性元素（图标/图片）不承载文字，不该阻止「这段是纯文字」的判定
    const DECO_TAGS = new Set(['SVG', 'IMG', 'PICTURE', 'CANVAS', 'USE', 'PATH']);
    const hasOwnText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());

    const onlyInlineChildren = el => {
      if (el.children.length === 0) return true;
      const kids = Array.from(el.children);
      // 2026-12-25 基座修复：段落里多个「浅底色/圆角/内边距」的纯行内 span（如 <p>取
      // <span class=pick>…</span>，展示 <span class=field>…</span></p>）是文字强调，
      // 不是独立徽标。旧逻辑把它们各自拆成独立文字框，与父段落的行重叠（真实样本
      // 故障卡片两列 33 处、六列 39 处文字重叠）。这里当这样的纯行内装饰片段 >=2 个，
      // 或长段落里 >=1 个时，并入父级富文本 runs（保留字色/字重，放弃小块底色），
      // 避免重叠。真正的徽标（如 .brand-mark：display:grid/inline-flex、无内边距/带边框）
      // 和绝对定位角标仍走独立节点路径，不在此列。
      let softInlineDeco = 0;
      for (const ch of kids) {
        if (!(INLINE_TEXT_ONLY.has((ch.tagName || '').toUpperCase()) && ch.children.length === 0 && !ch.hasAttribute('data-zi-ixshow'))) continue;
        const cs = getComputedStyle(ch);
        if (cs.display !== 'inline' || cs.position === 'absolute' || cs.position === 'fixed') continue;
        const bg = cs.backgroundColor || '';
        const hasBg = !!bg && bg !== 'transparent' && !/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(bg);
        // 渐变文字（background-clip:text）的背景图是给字形的，不是装饰方块：不能因此
        // 把行内 <em>/<span> 拆成独立形状（u2/u6 标题会被拆成「整段文字」+「渐变字块」两件重叠）。
        const hasImg = !!cs.backgroundImage && cs.backgroundImage !== 'none' && !isGradientText(cs);
        const hasBorder = ['Top', 'Right', 'Bottom', 'Left'].some(k => parseFloat(cs['border' + k + 'Width']) > 0 && cs['border' + k + 'Style'] !== 'none');
        const hasRadius = parseFloat(cs.borderTopLeftRadius) > 0 || parseFloat(cs.borderBottomRightRadius) > 0;
        const hasPad = parseFloat(cs.paddingLeft) > 0 || parseFloat(cs.paddingRight) > 0;
        if (!hasImg && !hasBorder && (hasBg || hasRadius) && (hasPad || hasRadius)) softInlineDeco += 1;
      }
      const softMerge = softInlineDeco >= 2 || (softInlineDeco >= 1 && (el.textContent || '').trim().length >= 28);
      return kids.every(ch => {
        if (!(INLINE_TEXT_ONLY.has((ch.tagName || '').toUpperCase()) && ch.children.length === 0 && !ch.hasAttribute('data-zi-ixshow'))) return false;
        // 行内元素自带底色/边框/背景图（如 .brand-mark 的橙色徽标）不能并进纯文本 spans，
        // 否则底色和圆角会丢，文字只剩一个颜色（深色字落在深色底上会像消失）。
        const cs = getComputedStyle(ch);
        const bg = cs.backgroundColor || '';
        const hasBg = !!bg && bg !== 'transparent' && !/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(bg);
        const hasImg = !!cs.backgroundImage && cs.backgroundImage !== 'none' && !isGradientText(cs);
        const hasBorder = ['Top', 'Right', 'Bottom', 'Left'].some(k => parseFloat(cs['border' + k + 'Width']) > 0 && cs['border' + k + 'Style'] !== 'none');
        if (softMerge && cs.display === 'inline' && cs.position !== 'absolute' && cs.position !== 'fixed' && !hasImg && !hasBorder) return true;
        // 绝对定位的装饰文本（无底色/边框）仍按行内片段处理，避免父级裸 emoji 掉出栅格化路径。
        // 但带底色的绝对定位角标（如 .tb-badge 红底白字 5）必须保留为独立节点：并进段落 spans
        // 会丢掉圆角底色，白字合成到白底上就变成「不可见文字」（mobile-canvas 区块 51/53）。
        if (cs.position === 'absolute' || cs.position === 'fixed') {
          const decorated = hasBg || hasImg || hasBorder;
          if (!decorated) return true;
          const bareEmoji = [...el.childNodes].some(n => n.nodeType === 3 && EMOJI_TEST.test(n.nodeValue || ''));
          return bareEmoji;
        }
        return !(hasBg || hasImg || hasBorder);
      });
    };

    // Checkbox/Radio 的「说明文字 label」：label 与 input 分开写（label for=xxx），文字里还可能夹着
    // <a> 链接（u3 的《课程报名须知》《退费规则》）。旧逻辑因为 <a> 不在 INLINE_TEXT_ONLY 里而把
    // label 当容器：label 自己的裸文本合成一件文字形状，两个 <a> 又各自发射一件，坐标全叠在 label
    // 起点 → 重叠乱码。这里把这类 label 整体当一个多 run 文本节点（同 onlyInlineChildren 的文字分支），
    // 链接只以带下划线的 run 存在，不再有独立重叠形状。
    const isInlineRichLabel = el => {
      if (el.tagName !== 'LABEL') return false;
      if (el.querySelector('input,select,textarea')) return false;
      let ctrl = null;
      try { ctrl = el.htmlFor ? document.getElementById(el.htmlFor) : null; } catch (e) {}
      if (!ctrl || !/^(checkbox|radio)$/i.test(String(ctrl.type || ''))) return false;
      const kids = Array.from(el.children);
      if (!kids.length) return false;
      const inlineTag = t => INLINE_TEXT_ONLY.has(t) || t === 'A';
      const okDeep = node => {
        const t = (node.tagName || '').toUpperCase();
        if (DECO_TAGS.has(t)) return true;
        if (!inlineTag(t)) return false;
        const ccs = getComputedStyle(node);
        if (ccs.position === 'absolute' || ccs.position === 'fixed') return false;
        const bg = ccs.backgroundColor || '';
        const hasBg = !!bg && bg !== 'transparent' && !/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(bg);
        const hasImg = !!ccs.backgroundImage && ccs.backgroundImage !== 'none' && !isGradientText(ccs);
        const hasBorder = ['Top', 'Right', 'Bottom', 'Left'].some(k => parseFloat(ccs['border' + k + 'Width']) > 0 && ccs['border' + k + 'Style'] !== 'none');
        if (hasBg || hasImg || hasBorder) return false;
        return Array.from(node.children).every(okDeep);
      };
      return kids.every(okDeep);
    };

    // 容器里同时有图标和裸文字（如 <a><svg/>工作台</a>）时，把裸文字提成一个 label 子节点
    const ownTextLabel = (el, rect, cs, absX, absY) => {
      const nodes = [...el.childNodes].filter(n => n.nodeType === 3 && n.textContent.trim());
      if (!nodes.length) return null;
      // 裸文字夹在行内兄弟（徽标/时间）之后且多行折行时，浏览器第二行会回到容器左缘；
      // 若按所有行 union 矩形定位，label 从容器左缘开始、首行会盖住前面的徽标/时间（charts/03 告警行）。
      // 文本元件是矩形排版：以「首行左缘」为 x，宽度限制到容器右缘，让换行在行内兄弟之后发生。
      let minT = Infinity, maxB = -Infinity, firstLeft = Infinity;
      const rects = [];
      for (const n of nodes) {
        const r = document.createRange();
        r.selectNodeContents(n);
        for (const b of r.getClientRects()) {
          if (b.width < 1 || b.height < 1) continue;
          rects.push(b);
          minT = Math.min(minT, b.top);
          maxB = Math.max(maxB, b.bottom);
          firstLeft = Math.min(firstLeft, b.left);
        }
      }
      if (!isFinite(minT) || !rects.length) return null;
      // 首行 = 与最小 top 重叠的那一行（容差 2px）
      const firstLine = rects.filter(b => b.top <= minT + 2);
      firstLeft = Math.min(...firstLine.map(b => b.left));
      const rawText = nodes.map(n => n.textContent.trim()).join(' ').replace(/\s+/g, ' ');
      const fontSize = roundFontSize(parseFloat(cs.fontSize) || 13);
      const fontWeight = Number(cs.fontWeight) || 400;
      // 容器里的裸文字也可能带 emoji（如通知铃铛：<div class=b ell>🔔<span class=dot>9</span><div class=tooltip>…</div></div>）。
      // 这类容器因为有非行内子元素不会走 labelText 的混合 emoji 分支；这里单独把 emoji 栅格化成小图片，
      // 剩下的纯文字仍保留为可编辑 label，避免 Axure/PIL 字体栈里 emoji 变成零墨水缺字。
      let emojiPieces = [];
      if (STRIP_EMOJI && EMOJI_TEST.test(rawText)) {
        try {
          for (const n of nodes) {
            const val = n.nodeValue || '';
            if (!EMOJI_TEST.test(val)) continue;
            let segs = [];
            try {
              if (typeof Intl !== 'undefined' && Intl.Segmenter) {
                const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
                segs = [...seg.segment(val)].map(x => ({ s: x.segment, i: x.index }));
              }
            } catch {}
            if (!segs.length) {
              let i = 0;
              for (const g of val) { segs.push({ s: g, i }); i += g.length; }
            }
            for (const sg of segs) {
              if (!EMOJI_TEST.test(sg.s)) continue;
              const r2 = document.createRange();
              r2.setStart(n, sg.i); r2.setEnd(n, sg.i + sg.s.length);
              const pr = r2.getBoundingClientRect();
              if (pr.width < 1 || pr.height < 1) continue;
              const gl = glyphToImage(sg.s, pr, cs, fontSize, fontWeight);
              const dataUrl = gl && gl.dataUrl;
              if (dataUrl) emojiPieces.push({ dataUrl, absX: snapHalf(pr.left + sx), absY: snapHalf(pr.top + sy), w: Math.max(1, Math.round(pr.width)), h: Math.max(1, Math.round(pr.height)) });
            }
          }
        } catch {}
      }
      const text = applyTextTransform(rawText.replace(EMOJI_GLOBAL, '').replace(/\s+/g, ' ').trim().slice(0, 200), cs.textTransform);
      let textLeft = firstLeft;
      if (emojiPieces.length && text) {
        // 混合裸文字：label 从第一个非 emoji 字形开始，避免和 emoji 图片重叠
        try {
          outer: for (const n of nodes) {
            const val = n.nodeValue || '';
            let i = 0;
            for (const g of val) {
              const gi = i; i += g.length;
              if (/\s/.test(g) || EMOJI_TEST.test(g)) continue;
              const r3 = document.createRange();
              r3.setStart(n, gi); r3.setEnd(n, gi + g.length);
              const b = r3.getBoundingClientRect();
              if (b.width > 0) { textLeft = b.left; break outer; }
            }
          }
        } catch {}
      }
      if (!text && !emojiPieces.length) return null;
      const availRight = rect.width > 0 ? Math.min(rect.right, Math.max(...rects.map(b => b.right))) : rect.right;
      // 单行裸文字同样按字号留余量：DOM 量宽偏窄，服务端回退字体会更宽（图例「新能源/储能」等）。
      // 多行文字沿用容器右缘宽度，避免加宽破坏既有折行。
      const singleLine = (maxB - minT) <= fontSize * 1.6;
      const ownWidthPad = singleLine ? Math.ceil(fontSize * 0.6) : 0;
      return {
        kind: 'label',
        text,
        ...(emojiPieces.length ? { emojiPieces } : {}),
        x: Math.round(textLeft + sx - absX),
        y: Math.round(minT + sy - absY),
        w: Math.max(8, Math.round(availRight - textLeft) + ownWidthPad),
        h: Math.max(8, Math.round(maxB - minT)),
        color: toHex(cs.color) || '#000000',
        fontSize,
        fontWeight,
        fontFamily: cs.fontFamily,
        ...textStyleAttrs(cs),
      };
    };

    // ------------------------------------------------------------------
    // 文字提取：按「视觉行」聚合子节点，并把 emoji / 图标符号从文本里剥离
    //
    // 背景：flex 容器（典型 .menu-item =
    //   <a><span class="mi">📈</span><span class="ml">负荷分析</span></a>）
    // 的 innerText 会在 flex item 之间插入 \n，于是「图标 + 文字」被判成两行文字，
    // 产物里就成了「图标漂上面、文字沉下面」的两个错位文本块。
    // 处理策略：同一视觉行 → 空格连接；真的换行 → 保留 \n。
    // 整块只有一个图标（⚡ 🔔 ☰ …）的元素 → 画成图片贴回原位，保留视觉锚点，
    // 不再留成一个漂着的符号文本块。关掉：window.__ZI_STRIP_EMOJI__ = false
    // ------------------------------------------------------------------
    const STRIP_EMOJI = typeof window !== 'undefined' && window.__ZI_STRIP_EMOJI__ === false ? false : true;
    const EMOJI_TEST = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/u;
    const EMOJI_GLOBAL = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;
    const stripEmoji = s => String(s == null ? '' : s).replace(EMOJI_GLOBAL, '').replace(/\s+/g, ' ').trim();

    // 纯图标：去空白后 ≤2 个字符，且不含汉字/字母/数字（"MW"、"7"、"12%" 都不算）
    const isIconOnly = s => {
      const t = String(s == null ? '' : s).replace(/\s+/g, '');
      return t.length > 0 && t.length <= 2 && !/[\u4e00-\u9fa5A-Za-z0-9]/.test(t);
    };
    const isEmojiOnly = s => {
      const t = String(s == null ? '' : s).trim();
      return !!t && EMOJI_TEST.test(t) && stripEmoji(t) === '';
    };
    // 元素内的文字片段，各自带视觉框（文本节点用 range，元素节点用自身 rect）
    const textPieces = el => {
      const out = [];
      const addRange = node => {
        if (!node.textContent || !node.textContent.trim()) return;
        const rg = document.createRange();
        rg.selectNodeContents(node);
        const box = rg.getBoundingClientRect();
        if (!(box.height > 0 && box.width > 0)) return;
        out.push({ text: node.textContent.replace(/\s+/g, ' '), left: box.left, right: box.right, cy: box.top + box.height / 2 });
      };
      for (const node of el.childNodes) {
        if (node.nodeType === 3) { addRange(node); continue; }
        if (node.nodeType !== 1) continue;
        if (DECO_TAGS.has((node.tagName || '').toUpperCase())) continue;
        const nb = node.getBoundingClientRect();
        if (!(nb.height > 0 && nb.width > 0)) continue;
        const t = (node.children.length === 0
          ? (node.textContent || '')
          : (node.innerText || node.textContent || '')).replace(/\s+/g, ' ');
        if (!t.trim()) continue;
        out.push({ text: t, left: nb.left, right: nb.right, cy: nb.top + nb.height / 2 });
      }
      return out.filter(p => p.text.trim());
    };

    // 按「视觉行」重组容器文字：
    // 同一行（y 中心差 <= 0.55 倍字号，且各自 x 相邻）用空格连接，真的换行才保留 \n。
    // 这样 flex 容器不会再因为 innerText 插入的假换行把图标和文字拆成两行。
    // 返回 { text, rows, iconOnly }：rows = 视觉行数；iconOnly = 整块只有一个图标（该转图片）
    // 有序列表序号：<ol><li> 的 CSS 列表序号不在 textContent / innerText 里，导入后会整个丢掉。
    // 每个 OL 的 LI 首次生成文字时补上「N. 」前缀（支持 start / value 属性），同一 LI 只补一次。
    const liNumbered = new WeakSet();
    const listPrefixOf = el => {
      let li = el && el.tagName === 'LI' ? el : (el && el.closest ? el.closest('li') : null);
      if (!li) return '';
      const parent = li.parentElement;
      if (!parent || parent.tagName !== 'OL') return '';
      if (liNumbered.has(li)) return '';
      liNumbered.add(li);
      let n = 1;
      const start = parseInt(parent.getAttribute('start'), 10);
      if (Number.isFinite(start)) n = start;
      const ownValue = parseInt(li.getAttribute('value'), 10);
      if (Number.isFinite(ownValue)) n = ownValue;
      else {
        for (const sib of parent.children) {
          if (sib === li) break;
          if (sib.tagName === 'LI') n += 1;
        }
      }
      return `${n}. `;
    };
    const labelText = (el, fontSize, cs) => {
      const fallback = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
      const pieces = textPieces(el);
      if (!pieces.length) return { text: fallback, rows: fallback ? 1 : 0, iconOnly: false };
      const tol = Math.max(6, (fontSize || 13) * 0.55);
      const rows = [];
      for (const p of pieces.slice().sort((a, b) => a.cy - b.cy || a.left - b.left)) {
        const row = rows.find(r => Math.abs(r.cy - p.cy) <= tol);
        if (row) { row.n += 1; row.cy = (row.cy * (row.n - 1) + p.cy) / row.n; row.parts.push(p); }
        else rows.push({ cy: p.cy, n: 1, parts: [p] });
      }
      const lineStepOfRows = rows.length > 1 ? (rows[rows.length - 1].cy - rows[0].cy) / (rows.length - 1) : undefined;
      // white-space: pre / pre-wrap / pre-line / break-spaces：保留原文换行与连续空格，
      // 不走下面的「视觉行 + 空白折叠」——那是为标准流文设计的。
      if (/^pre/.test(cs.whiteSpace || '') && el.innerText) {
        const rawPre = el.innerText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '');
        if (rawPre) {
          const preLines = rawPre.split('\n');
          return { text: rawPre.slice(0, 400), rows: Math.max(preLines.length, rows.length || 1), lineStep: lineStepOfRows,
            iconOnly: rows.length === 1 && (isIconOnly(rawPre.trim()) || isEmojiOnly(rawPre.trim())) };
        }
      }
      const lines = [];
      for (const row of rows) {
        const parts = row.parts.slice().sort((a, b) => a.left - b.left);
        let line = '';
        let prevRight = null;
        for (const p of parts) {
          const raw = String(p.text);
          const t = raw.trim();
          if (!t) continue;
          // 视觉上真有间隙、或原文本身带前导空白 → 补一个空格
          if (!line) line = t;
          else if ((prevRight !== null && p.left > prevRight + 2) || /^\s/.test(raw)) line += ' ' + t;
          else line += t;
          prevRight = p.right;
        }
        line = line.replace(/\s+/g, ' ').trim();
        if (line) lines.push(line);
      }
      const text = lines.join('\n').slice(0, 400);
      if (!text) return { text: fallback, rows: 1, iconOnly: false };
      // 视觉行距 = 首末视觉行中心差 / 间隔数，正是浏览器实际排出来的行高
      const lineStep = lineStepOfRows;
      return { text, rows: lines.length, lineStep, iconOnly: lines.length === 1 && (isIconOnly(lines[0]) || isEmojiOnly(lines[0])) };
    };

    // 纯图标元素 → 画成图片（canvas 里画 emoji/单色符号，Axure 侧就是一张透明底小图）
    // 质量要点：按源页 fontSize 渲染、固定 4x 超采样（之前用元素盒宽当字号上限：
    // ▦ 盒宽 12px 时被压到 10.8px、⚙ 盒宽 8px 时被压到 7.2px，官方导出里糊成
    // 实心方块/小点；dpr 取设备值在 headless/导出端通常为 1，没有抗锯齿余量）。
    const glyphToImage = (glyph, rect, cs, fontSize, fontWeight) => {
      try {
        glyph = String(glyph == null ? '' : glyph).trim();
        if (!glyph || glyph.length > 8) return null;
        const dpr = 4;
        const cw0 = Math.max(1, Math.round(rect.width));
        const ch0 = Math.max(1, Math.round(rect.height));
        // 先量字形：字体回退到 Apple Symbols / Segoe UI Symbol 后 advance 可能比源页盒宽
        // 大 1~4px。画布/图片节点放宽到字形实际宽度（并在元素中心对齐），既不缩字号也不裁边；
        // 之前按盒宽硬缩会把 ☺ ⚙ ↗ 画小一号。
        const fs = Math.max(8, fontSize || 14);
        const SYMBOL_FONTS = '"Apple Symbols", "Segoe UI Symbol", "Noto Sans Symbols 2", "Noto Sans Symbols", "DejaVu Sans"';
        const glyphStack = `${SYMBOL_FONTS}, ${fontFamilyOf(cs)}`;
        let gw = 0;
        try {
          const m = document.createElement('canvas').getContext('2d');
          if (m) { m.font = `${fontWeight || 400} ${fs}px ${glyphStack}`; gw = m.measureText(glyph).width; }
        } catch {}
        const cw = Math.max(cw0, Math.ceil(gw + 1));
        const ch = Math.max(ch0, Math.ceil(fs * 1.3));
        const c = document.createElement('canvas');
        c.width = cw * dpr;
        c.height = ch * dpr;
        const ctx = c.getContext('2d');
        if (!ctx) return null;
        ctx.scale(dpr, dpr);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        // 单色 Unicode 符号（▦ ☰ ☺ ↗ ⚙ ⌕ …）在源页里由 Chrome 自动回退到系统符号字体
        // （mac 是 Apple Symbols），canvas 的字体回退与 DOM 不完全一致（☺/⚙ 会落到更小的
        // 字形）；这里显式前置跨平台符号字体链，没有该字形的 emoji 继续回退到原字体栈。
        ctx.font = `${fontWeight || 400} ${fs}px ${glyphStack}`;
        ctx.fillStyle = toHex(cs.color) || '#333333';
        ctx.fillText(glyph, cw / 2, ch / 2);
        // 空图保护：字体画不出 emoji 时别交白图给 Axure
        let ink = 0;
        const px = ctx.getImageData(0, 0, c.width, c.height).data;
        for (let i = 3; i < px.length; i += 4) { if (px[i] > 8 && ++ink > 20) break; }
        if (ink <= 20) return null;
        return { dataUrl: c.toDataURL('image/png'), w: cw, h: ch };
      } catch { return null; }
    };
    const iconToImage = (el, rect, cs, fontSize, fontWeight) => glyphToImage((el.textContent || '').trim(), rect, cs, fontSize, fontWeight);
    const fontFamilyOf = cs => (cs.fontFamily || 'system-ui, sans-serif');

    const parseRadius = cs => {
      const vals = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius]
        .map(v => parseFloat(v) || 0);
      const maxR = Math.max(...vals);
      return maxR > 0 ? Math.round(maxR) : undefined;
    };
    // 四角独立圆角：Axure 只有一个圆角槽位（DOA 71），四角不一致时 layout 会整块栅格成位图兜底。
    const parseCornerRadii = cs => {
      const vals = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius]
        .map(v => Math.round(parseFloat(v) || 0));
      return (vals.some(v => v > 0) && new Set(vals).size > 1) ? vals : undefined;
    };

    const extractBorders = cs => {
      const styleOf = s => {
        const v = String(cs['border' + s + 'Style'] || 'solid').toLowerCase();
        return (v === 'dashed' || v === 'dotted') ? v : 'solid';
      };
      const sides = [
        ['top', parseFloat(cs.borderTopWidth) || 0, toHex(cs.borderTopColor), styleOf('Top')],
        ['right', parseFloat(cs.borderRightWidth) || 0, toHex(cs.borderRightColor), styleOf('Right')],
        ['bottom', parseFloat(cs.borderBottomWidth) || 0, toHex(cs.borderBottomColor), styleOf('Bottom')],
        ['left', parseFloat(cs.borderLeftWidth) || 0, toHex(cs.borderLeftColor), styleOf('Left')],
      ].filter(([, w, col]) => w > 0 && col);
      if (!sides.length) return {};
      const sameStyle = sides.every(s => s[3] === sides[0][3]);
      const uniform = sides.every(s => Math.abs(s[1] - sides[0][1]) < 0.6 && s[2] === sides[0][2]) && sameStyle;
      if (uniform && sides[0][3] === 'solid') {
        if (sides.length === 4) return { stroke: sides[0][2], strokeWidth: Math.max(1, Math.round(sides[0][1])) };
        return { stroke: sides[0][2], strokeWidth: Math.max(1, Math.round(sides[0][1])), borderSides: sides.map(s => s[0]).join(' ') };
      }
      // 虚线/点线、逐边不同颜色或线宽：Axure 原生只有一个描边槽位 + 边掩码（DOA 80），
      // 表达不了 → 记 borderDetail，layout 用位图兜底（stroke/borderSides 仍给首边值作退化近似）。
      return {
        stroke: sides[0][2],
        strokeWidth: Math.max(1, Math.round(sides[0][1])),
        borderSides: sides.map(s => s[0]).join(' '),
        borderDetail: sides.map(([side, w, col, style]) => ({ side, w: Math.round(w * 100) / 100, c: col, style })),
      };
    };

    // 表格几何：列/行边界取自 DOM 实测的 getBoundingClientRect（含合并单元格的实际占位），
    // 同一表格内所有单元格共用同一套边界 —— 同列等宽、相邻格首尾相接；
    // colspan/rowspan 的宽高就是所跨边界的差，不从列宽/行高自算。
    // 边界统一取整到像素：下面 normalizeImportedTree 会把相对坐标再 round 一次，
    // 若这里留半像素，父子各自取整会重新叠出 1px 缝（R1 遗留的列宽参差）。
    const tableGeomCache = new WeakMap();
    const tableGeom = tableEl => {
      const cached = tableGeomCache.get(tableEl);
      if (cached) return cached;
      const rows = [...(tableEl.rows || [])];
      if (!rows.length) return null;
      // 某些浏览器布局下（如带 hidden 明细行的表格）tbody 后的 tr 矩形会塌成 2px，
      // 但 td 仍有正常高度；逐行取 tr 矩形与单元格并集里更高的那个，避免整行元件压成 2px。
      const rowRects = rows.map(r => {
        const rr = r.getBoundingClientRect();
        if (rr.height >= 4) return rr;
        const cbs = [...r.cells].map(c => c.getBoundingClientRect()).filter(b => b.height > 0 && b.width > 0);
        if (!cbs.length) return rr;
        const top = Math.min(...cbs.map(b => b.top)), bottom = Math.max(...cbs.map(b => b.bottom));
        const left = Math.min(...cbs.map(b => b.left)), right = Math.max(...cbs.map(b => b.right));
        if (bottom - top <= rr.height) return rr;
        return { top, bottom, left, right, width: right - left, height: bottom - top };
      });
      const trRect = tableEl.getBoundingClientRect();
      const byCell = new Map();
      const occ = rows.map(() => []);
      rows.forEach((tr, ri) => {
        for (const cell of tr.cells) {
          let c = 0;
          while (occ[ri][c]) c++;
          const cs = Math.max(1, Number(cell.colSpan) || 1);
          const rs = Math.max(1, Math.min(Number(cell.rowSpan) || 1, rows.length - ri));
          for (let rr = ri; rr < ri + rs; rr++) {
            occ[rr] = occ[rr] || [];
            for (let cc = c; cc < c + cs; cc++) occ[rr][cc] = 1;
          }
          byCell.set(cell, { r: ri, c, cs, rs });
        }
      });
      let cols = 0;
      for (const g of byCell.values()) cols = Math.max(cols, g.c + g.cs);
      const colLeft = new Array(cols).fill(Infinity);
      const colRight = new Array(cols).fill(-Infinity);
      for (const [cell, g] of byCell) {
        const b = cell.getBoundingClientRect();
        if (b.width <= 0) continue;
        colLeft[g.c] = Math.min(colLeft[g.c], b.left);
        colRight[g.c + g.cs - 1] = Math.max(colRight[g.c + g.cs - 1], b.right);
      }
      const colEdge = [];
      for (let c = 0; c <= cols; c++) {
        // 第 c 条列界 = 第 c 列的实测左沿（与第 c-1 列右沿通常重合；取下一列左沿，
        // 保证相邻格不重叠），缺失时退回上一列右沿。
        const L = c < cols && Number.isFinite(colLeft[c]) ? colLeft[c] : null;
        const R = c > 0 && Number.isFinite(colRight[c - 1]) ? colRight[c - 1] : null;
        const v = L !== null ? L : R;
        colEdge.push(v === null ? null : Math.round(v + sx));
      }
      for (let c = 1; c <= cols; c++) if (colEdge[c] === null) colEdge[c] = colEdge[c - 1];
      for (let c = cols - 1; c >= 0; c--) if (colEdge[c] === null) colEdge[c] = colEdge[c + 1];
      // 行边界必须按顺序累计高度，不能用每行 top：display:none 的明细行 top=0，会把后续可见行的
      // 上边界压成上一行 top，导致整行高度塌成 0/2px（样本 05 的 78 条 no_text_clip 根因）。
      const visibleRows = rowRects.filter(r => r.height > 0);
      const firstTop = visibleRows.length ? visibleRows[0].top : trRect.top;
      const rowEdge = [Math.round(firstTop + sy)];
      for (const rr of rowRects) {
        rowEdge.push(rowEdge[rowEdge.length - 1] + Math.max(0, Math.round(rr.height)));
      }
      if (visibleRows.length) {
        // 末尾以最后一个可见行 bottom 对齐，消除逐行 round 的 1px 累积差
        const lastBottom = Math.round(Math.max(...visibleRows.map(r => r.bottom)) + sy);
        if (lastBottom >= rowEdge[rowEdge.length - 2]) rowEdge[rowEdge.length - 1] = lastBottom;
      }
      const geom = {
        byCell, colEdge, rowEdge, cols, rowCount: rows.length,
        table: {
          left: Math.round(trRect.left + sx), top: Math.round(trRect.top + sy),
          width: Math.round(trRect.width), height: Math.round(trRect.height),
        },
        // 表头行：<thead> 内的行，或整行都是 <th> 的行
        headerRows: rows.map(tr => {
          const parent = tr.parentElement && tr.parentElement.tagName;
          const cells = [...tr.cells];
          return parent === 'THEAD' || (cells.length > 0 && cells.every(cell => cell.tagName === 'TH'));
        }),
      };
      tableGeomCache.set(tableEl, geom);
      return geom;
    };
    let tableSeq = 0;
    let tableRowSeq = 0;

    // 原生 Table 模型（开关 tableNative + Axure 11 时才采集）：文本/行列几何/表头样式/合并范围。
    // 直接读取 DOM 实测值，和 tableGeom 共用同一套边界，避免和 walk 生成的组坐标漂移。
    const nativeTableModels = [];
    const nativeTableSkipped = [];
    let nativeTableCtlSeq = 0;
    // run2-hidden：正在采集初始隐藏块时（临时显示量测期间）不把其中的表格收进原生表格/中继器模型。
    // 物化会替换原表组、删/改单元格名，而隐藏子树会为子孙生成 OnLoad「初始隐藏」动作 → 悬空引用。
    let hiddenCollectDepth = 0;
    const ensureTableCtlId = el => {
      if (!el) return null;
      if (!el.id) el.id = `zi_tbl_ctl_${++nativeTableCtlSeq}`;
      return el.id;
    };
    const tableCtlSelector = 'button, a[href], input, select, textarea, [role="button"], [onclick]';
    const tableCtlKindOf = el => {
      const t = String(el.tagName || '').toUpperCase();
      if (t === 'A') return 'link';
      if (t === 'BUTTON') return 'button';
      if (t === 'SELECT') return 'select';
      if (t === 'TEXTAREA') return 'textarea';
      if (t === 'INPUT') {
        const ty = String(el.type || 'text').toLowerCase();
        if (ty === 'checkbox' || ty === 'radio') return ty;
        return 'input';
      }
      return 'button';
    };
    const tableCtlTextOf = el => {
      const t = String(el.tagName || '').toUpperCase();
      if (t === 'INPUT') return String(el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (t === 'SELECT') return String((el.options && el.options[el.selectedIndex] && el.options[el.selectedIndex].textContent) || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (t === 'TEXTAREA') return String(el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      return String(el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    };
    // 数据格文字：控件（按钮/链接/输入/下拉）不混进 DataSet，控件各自成为行模板内独立元件。
    const tableCellDataText = cell => {
      try {
        const copy = cell.cloneNode(true);
        copy.querySelectorAll(tableCtlSelector).forEach(node => node.remove());
        return String(copy.textContent || '').replace(/\s+/g, ' ').trim();
      } catch (e) {
        return String(cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim();
      }
    };
    const collectNativeTable = (tableEl, geom, name) => {
      if (hiddenCollectDepth > 0) return;
      // 含按钮/链接/表单控件的表格不再整表跳过：控件收集进模型，稍后转成中继器行模板内的独立元件。
      const rowHeights = [], columnWidths = [];
      for (let r = 0; r < geom.rowCount; r++) rowHeights.push(geom.rowEdge[r + 1] - geom.rowEdge[r]);
      for (let c = 0; c < geom.cols; c++) columnWidths.push(geom.colEdge[c + 1] - geom.colEdge[c]);
      const domRows = [...(tableEl.rows || [])];
      const rowHidden = domRows.map(tr => {
        try {
          const cs = getComputedStyle(tr);
          const rr = tr.getBoundingClientRect();
          return cs.display === 'none' || cs.visibility === 'hidden' || rr.height < 2;
        } catch (e) { return false; }
      });
      // 隐藏行高度是 0（display:none 量不到）：临时显示量一次再恢复，供行展开模板使用。
      const detailHeights = [];
      for (let r = 0; r < domRows.length; r++) {
        if (!rowHidden[r]) continue;
        let h = 0;
        try {
          const tr = domRows[r];
          const prevDisplay = tr.style.display;
          const prevPriority = tr.style.getPropertyPriority('display');
          tr.style.setProperty('display', 'table-row', 'important');
          h = Math.round(tr.getBoundingClientRect().height || 0);
          if (prevDisplay) tr.style.setProperty('display', prevDisplay, prevPriority || '');
          else tr.style.removeProperty('display');
        } catch (e) { h = 0; }
        detailHeights.push({ row: r, height: Math.max(24, h || 30) });
      }
      if (!rowHeights.length || !columnWidths.length || rowHeights.some((h, i) => !rowHidden[i] && (!h || h < 1)) || columnWidths.some(w => !w || w < 1)) return;
      const cells = Array.from({ length: geom.rowCount }, () => Array(geom.cols).fill(''));
      const visualMerges = [];
      let hasMerges = false;
      let mergedCells = 0;
      for (const [cell, g] of geom.byCell) {
        const cs = getComputedStyle(cell);
        const raw = geom.headerRows[g.r]
          ? String(cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim()
          : tableCellDataText(cell);
        const style = {};
        const weight = parseInt(cs.fontWeight, 10);
        if (geom.headerRows[g.r] || (Number.isFinite(weight) && weight >= 600)) style.weight = 700;
        const px = parseFloat(cs.fontSize);
        if (Number.isFinite(px) && px > 0) style.size = Math.round(px * 0.75 * 100) / 100;
        const color = toHex(cs.color);
        if (color && color !== '#000000') style.color = color;
        if (raw) cells[g.r][g.c] = { runs: [{ text: raw, ...(Object.keys(style).length ? { style } : {}) }] };
        if (g.cs > 1 || g.rs > 1) {
          hasMerges = true;
          mergedCells++;
          // 合并单元格的文字由覆盖层承载，锚点格必须留空，否则 set-native-table 拒绝多 run 覆盖
          if (raw) visualMerges.push({ row: g.r, column: g.c, rowSpan: g.rs, columnSpan: g.cs, text: raw });
          cells[g.r][g.c] = '';
          for (let rr = g.r; rr < g.r + g.rs; rr++) for (let cc = g.c; cc < g.c + g.cs; cc++) {
            if (rr !== g.r || cc !== g.c) cells[rr][cc] = '';
          }
        }
      }
      // 行内控件：按 DOM 实测几何（相对表格左上 / 所在行顶）与语义采集；排除表头（表头控件另行处理）。
      const controls = [];
      const tableWarnings = [];
      for (const [cell, g] of geom.byCell) {
        if (geom.headerRows[g.r]) continue;
        if (rowHidden[g.r]) {
          // 隐藏明细行里的控件不进入行模板，逐条记 warning（不静默丢）。
          for (const el of cell.querySelectorAll(tableCtlSelector)) {
            tableWarnings.push({ kind: 'detail-row-control', message: `表格「${name}」隐藏明细行（第 ${g.r + 1} 行）里的控件「${tableCtlTextOf(el)}」不会进入行模板，需要手动补`, row: g.r, col: g.c, control: tableCtlTextOf(el) });
          }
          continue;
        }
        const cellRect = cell.getBoundingClientRect();
        const cellLeft = geom.colEdge[g.c];
        const rowTop = geom.rowEdge[g.r];
        for (const el of cell.querySelectorAll(tableCtlSelector)) {
          try {
            if (el.closest('table') !== tableEl) continue;
            const parentCtl = el.parentElement && el.parentElement.closest(tableCtlSelector);
            if (parentCtl && parentCtl !== el && cell.contains(parentCtl)) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 1 || r.height < 1) continue;
            const tag = String(el.tagName || '').toLowerCase();
            const kind = tableCtlKindOf(el);
            const href = tag === 'a' ? String(el.getAttribute('href') || '').trim() : '';
            let hrefAbs = '';
            if (href && !href.startsWith('#') && !/^javascript:/i.test(href)) {
              try { hrefAbs = new URL(href, location.href).href; } catch (e) { hrefAbs = ''; }
            }
            const navAttr = String(el.getAttribute('data-href') || el.getAttribute('data-url') || '').trim();
            // 行内按钮上的字面 location.href= 赋值：转为可还原的 open-link（每个控件单独记录）
            let onclickNav = '';
            const oc = String(el.getAttribute('onclick') || '').trim();
            const navMatch = oc.match(/^(?:window\.)?location\.href\s*=\s*(['"])([^'"]+)\1\s*;?$/);
            if (navMatch && !/^javascript:/i.test(navMatch[2])) onclickNav = navMatch[2];
            let navAbs = '';
            const navRaw = navAttr || onclickNav;
            if (navRaw) {
              try { navAbs = /^https?:|^mailto:|^tel:/i.test(navRaw) ? new URL(navRaw, location.href).href : ''; } catch (e) { navAbs = ''; }
            }
            const expand = el.hasAttribute('data-expand')
              || /^(展开|收起)(行|明细)?$/.test(tableCtlTextOf(el))
              || (el.hasAttribute('aria-expanded') && /展开|明细|收起/.test(tableCtlTextOf(el)));
            controls.push({
              domId: ensureTableCtlId(el), row: g.r, col: g.c, tag, kind,
              text: tableCtlTextOf(el),
              x: Math.round((r.left + sx) - geom.colEdge[0]),
              y: Math.round((r.top + sy) - rowTop),
              w: Math.max(2, Math.round(r.width)), h: Math.max(2, Math.round(r.height)),
              ...(hrefAbs ? { href: hrefAbs } : {}),
              ...(navAbs ? { navigate: navAbs } : {}),
              ...(el.disabled ? { disabled: true } : {}),
              ...(kind === 'input' || kind === 'textarea' ? {
                inputType: String(el.type || 'text').toLowerCase(),
                placeholder: String(el.getAttribute('placeholder') || ''),
                value: String(el.value || ''),
                ...(el.readOnly ? { readOnly: true } : {}),
              } : {}),
              ...(kind === 'checkbox' || kind === 'radio' ? { checked: Boolean(el.checked), ...(el.name ? { group: el.name } : {}) } : {}),
              ...(kind === 'select' ? {
                options: Array.from(el.options || []).map(o => String(o.textContent || '').trim()).filter(Boolean),
                selectedIndex: el.selectedIndex >= 0 ? el.selectedIndex : 0,
              } : {}),
              ...(expand ? { expand: true } : {}),
              ...(oc ? { onclick: oc.slice(0, 200) } : {}),
              ...(el.hasAttribute('onchange') ? { onchange: String(el.getAttribute('onchange')).slice(0, 200) } : {}),
            });
          } catch (e) { /* 单个控件采集失败不阻断表格 */ }
        }
      }
      // 表格同一区块（data-repeater 容器 / 最近三层只含此表的祖先）里的排序/筛选/分页控件。
      const localScope = (() => {
        const own = tableEl.closest('[data-repeater]');
        if (own) return own;
        let p = tableEl.parentElement;
        for (let i = 0; i < 3 && p && p !== document.body; i++, p = p.parentElement) {
          if (p.querySelectorAll('table').length === 1) return p;
        }
        return tableEl.parentElement || document.body;
      })();
      const sortControls = [];
      for (const th of tableEl.querySelectorAll('th')) {
        const gi = geom.byCell.get(th);
        if (!gi || !geom.headerRows[gi.r]) continue;
        const trigger = th.hasAttribute('data-sort') ? th : th.querySelector('[data-sort]');
        if (!trigger) continue;
        const attr = trigger.getAttribute('data-sort') || th.getAttribute('data-sort') || '';
        const explicitCol = trigger.getAttribute('data-sort-column') || th.getAttribute('data-sort-column') || '';
        const headerText = String(th.innerText || th.textContent || '').replace(/\s+/g, ' ').trim();
        sortControls.push({
          domId: ensureTableCtlId(trigger), col: gi.c,
          columnHeader: headerText,
          sortColumn: explicitCol || headerText,
          direction: /desc/i.test(attr) ? 'desc' : 'asc',
          text: tableCtlTextOf(trigger) || headerText,
        });
      }
      const filterControls = [];
      for (const el of localScope.querySelectorAll('[data-filter-column]')) {
        if (el.closest('table') === tableEl || el.closest('table')) continue;
        const text = tableCtlTextOf(el);
        filterControls.push({
          domId: ensureTableCtlId(el),
          columnHeader: String(el.getAttribute('data-filter-column') || ''),
          value: el.hasAttribute('data-filter-value') ? String(el.getAttribute('data-filter-value') || '') : '',
          removeAll: !String(el.getAttribute('data-filter-value') || '').trim() || /^全部$/.test(text),
          label: text,
        });
      }
      const paginationControls = [];
      const pgScopes = new Set([
        ...localScope.querySelectorAll('[data-pagination], .pagination, nav[aria-label*="分页"], nav[aria-label*="pagination" i]'),
        ...(tableEl.hasAttribute('data-pagination') ? [tableEl] : []),
      ]);
      for (const box of pgScopes) {
        for (const el of box.querySelectorAll('[data-page], button, a')) {
          if (el.closest('table')) continue;
          const rawPage = el.getAttribute('data-page');
          const label = tableCtlTextOf(el);
          let pageType = 'value', page = '';
          if (rawPage !== null) {
            if (/^(prev|previous)$/i.test(rawPage)) pageType = 'previous';
            else if (/^next$/i.test(rawPage)) pageType = 'next';
            else if (/^\d+$/.test(rawPage.trim())) page = rawPage.trim();
            else if (/prev|上一页/i.test(rawPage)) pageType = 'previous';
            else if (/next|下一页/i.test(rawPage)) pageType = 'next';
          }
          if (!rawPage) {
            if (/上一页|‹|«|prev/i.test(label)) pageType = 'previous';
            else if (/下一页|›|»|next/i.test(label)) pageType = 'next';
            else if (/^\d+$/.test(label.trim())) page = label.trim();
          }
          if (pageType === 'value' && !page) continue;
          paginationControls.push({ domId: ensureTableCtlId(el), pageType, page: page || '1', label });
        }
      }
      const declaredPageSize = Number(tableEl.getAttribute('data-page-size') || localScope.getAttribute?.('data-page-size') || 0);
      const visibleDataRows = domRows.filter((tr, r) => !geom.headerRows[r] && !rowHidden[r]).length;
      const pageSize = Number.isFinite(declaredPageSize) && declaredPageSize >= 1
        ? Math.floor(declaredPageSize)
        : (paginationControls.length && visibleDataRows > 0 ? visibleDataRows : null);
      const interactive = controls.length > 0 || sortControls.length > 0 || filterControls.length > 0 || paginationControls.length > 0;
      // 合并单元格 + 交互控件：中继器行模板无法表达合并外观，旧行为是整表按形状组还原（控件都在）。
      // 不能落进 nativeTableModels——那样会继续走原生 Table 兜底，控件会被吞掉。
      if (hasMerges && interactive) {
        const firstCtl = controls[0];
        nativeTableSkipped.push({ name, reason: 'interactive-merged', tag: (firstCtl && firstCtl.tag) || 'table', text: (firstCtl && firstCtl.text) || '' });
        return;
      }
      // run2-hidden 后续修复：初始隐藏容器里的表格不做原生表格/中继器物化。
      // 物化会替换原表组（行内单元格元件被删/改名），而隐藏块会给每个子孙生成 OnLoad「初始隐藏」动作，
      // 这些动作仍按原元件名引用 → 编译期 "Expected exactly one widget ... found 0"（u5 看板列表视图）。
      // 保留为普通表格组：内容仍在、初始隐藏仍由 hidden 标记生效；可见表格的原生中继器行为不变。
      try {
        let inHidden = false;
        for (let p = tableEl; p && p !== document.documentElement; p = p.parentElement) {
          const pcs = getComputedStyle(p);
          if (p.hidden || pcs.display === 'none' || pcs.visibility === 'hidden' || p.getAttribute('aria-hidden') === 'true') { inHidden = true; break; }
        }
        if (inHidden) {
          return;
        }
      } catch (e) {}
      nativeTableModels.push({
        kind: 'table', name,
        x: geom.table.left, y: geom.table.top,
        rowHeights, columnWidths, cells, visualMerges,
        // 是否含合并单元格（colspan>1 或 rowspan>1，含表头/数据/表尾；无文本的合并也算）。
        // Repeater 行模板只有单一矩形几何，无法表达任意合并，按此标记整表回退原生 Table 或原组。
        hasMerges,
        mergedCells,
        // 表头行标记：Repeater 用它区分表头（提升为页级 Layer）与数据行（DataSet 行）
        headerRows: geom.headerRows,
        // M2：行内控件与行交互信息（全部来自 DOM 实测；由 Node 侧按节点名补名与 URL 模板）
        interactive,
        rowHidden,
        detailHeights,
        controls,
        sortControls,
        filterControls,
        paginationControls,
        pageSize,
        ...(tableWarnings.length ? { warnings: tableWarnings } : {}),
      });
    };

    // ── 交互采集（R4）──────────────────────────────────────────────
    // 只认 DOM 里静态可判定的四类交互：details/summary、aria 标签页、role=dialog 弹窗、
    // :hover 下拉菜单。它们在网页里靠浏览器行为工作，Axure 里必须变成显式交互，
    // 否则产物只是四张静态截图。
    // 采集必须发生在 walk 之前：被采出来的交互目标通常初始 display:none，
    // 而 walk 的可见性过滤会把它们整块丢掉。所以采完后先把目标临时显示（记下
    // 原 inline style，walk 结束恢复），同组标签面板还要叠放到同一位置。
    const ixInteractions = [];
    const ixSkipped = [];
    const ixSaved = new Map();
    const ixSeq = { n: 0 };
    const ixId = (el) => {
      if (!el) return null;
      if (!el.id) el.id = `zi_ix_${++ixSeq.n}`;
      return el.id;
    };
    const ixVisible = (el) => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') !== 0;
    };
    const ixSave = (el) => {
      if (el && !ixSaved.has(el)) ixSaved.set(el, el.getAttribute('style') || '');
    };
    const ixShow = (el) => {
      if (!el) return;
      ixSave(el);
      // 标记：被临时显示的交互目标（如 hover tooltip/下拉菜单）不能作为「纯文本子元素」
      // 被 onlyInlineChildren 合并进触发元素的富文本 run，否则它会被当成静态文字。
      el.setAttribute('data-zi-ixshow', '1');
      el.style.display = 'block';
      if (getComputedStyle(el).visibility === 'hidden') el.style.visibility = 'visible';
      if (parseFloat(getComputedStyle(el).opacity || '1') === 0) el.style.opacity = '1';
    };
    const tabGroups = new Map();
    const ixRestore = () => {
      for (const [el, css] of ixSaved) {
        if (css) el.setAttribute('style', css);
        else el.removeAttribute('style');
        el.removeAttribute('data-zi-ixshow');
      }
      ixSaved.clear();
    };
    // 同组面板叠放到同一位置：Axure 里这些面板本来就是「显示一个、隐藏其余」的同一区域。
    // 让隐藏面板各自留在文档流里排下去，会让每个面板的坐标整体错开一个面板高。
    const ixStackPanel = (panel, anchorEl) => {
      if (!panel) return;
      // 先量锚点：若先显示隐藏面板，排在锚点前的面板会把锚点挤下一整块面板高，
      // 随后按被挤后的 top 定位就会让该状态错位（overlays/02 三页里隐藏状态整体下移 313/238px 的根因）。
      const ar = anchorEl ? anchorEl.getBoundingClientRect() : null;
      if (!ar || ar.width < 2) return;
      ixShow(panel);
      const parent = panel.offsetParent || panel.parentElement || document.body;
      if (getComputedStyle(parent).position === 'static') {
        ixSave(parent);
        parent.style.position = 'relative';
      }
      const pr = parent.getBoundingClientRect();
      panel.style.position = 'absolute';
      panel.style.boxSizing = 'border-box';
      panel.style.left = snapHalf(ar.left - pr.left) + 'px';
      panel.style.top = snapHalf(ar.top - pr.top) + 'px';
      panel.style.width = Math.round(ar.width) + 'px';
    };

    try {
      // (a) details / summary：点击标题切换内容区
      for (const det of [...document.querySelectorAll('details')]) {
        const summary = det.querySelector(':scope > summary') || det.querySelector('summary');
        if (!summary) { ixSkipped.push({ kind: 'details', reason: 'details 没有 summary，无法确定点击区' }); continue; }
        const kids = [...det.children].filter(c => c !== summary);
        if (kids.length !== 1) {
          ixSkipped.push({ kind: 'details', reason: `内容区不是单一容器（${kids.length} 个直接子元素），显隐对不上单个元件`, target: det.id || (det.tagName || '').toLowerCase() });
          continue;
        }
        ixInteractions.push({
          kind: 'details', event: 'click', mode: 'toggle',
          triggerId: ixId(summary), targetIds: [ixId(kids[0])],
          // closed 的 details 内容由 Chromium 的 ::details-content 隐藏，computed display 仍是 block，
          // 不能拿 ixVisible 猜；直接按 open 属性判定初始隐藏（R4 交叉测试：hidden=0 的根因）。
          initiallyHidden: !det.open,
        });
      }

      // (b) aria-controls + aria-expanded：标签页互斥切换
      const tabTriggers = [...document.querySelectorAll('[aria-controls][aria-expanded]')]
        .filter(el => (el.getAttribute('aria-controls') || '').split(/\s+/).some(id => id && document.getElementById(id)));
      for (const btn of tabTriggers) {
        const panels = (btn.getAttribute('aria-controls') || '').split(/\s+/)
          .map(id => id && document.getElementById(id)).filter(Boolean);
        if (!panels.length) continue;
        const groupAnchor = panels[0].parentElement || panels[0];
        if (!tabGroups.has(groupAnchor)) tabGroups.set(groupAnchor, []);
        tabGroups.get(groupAnchor).push({ btn, panels });
      }
      for (const [, entries] of tabGroups) {
        if (entries.length < 2) {
          ixSkipped.push({ kind: 'tabs', reason: 'aria 标签组只有 1 个可切换按钮，形成不了互斥切换' });
          continue;
        }
        const allPanels = [];
        for (const e of entries) for (const p of e.panels) if (!allPanels.includes(p)) allPanels.push(p);
        const groupButtons = entries.map(e => ixId(e.btn));
        // 可读命名：面板名取页签组（role=tablist 或同容器的 aria-label/title），状态名取页签按钮文字
        let groupLabel = '';
        try {
          const gbox = (entries[0].btn.closest && entries[0].btn.closest('[role="tablist"]')) || entries[0].btn.parentElement;
          groupLabel = gbox ? String(gbox.getAttribute('aria-label') || gbox.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 24) : '';
        } catch (e) {}
        for (const e of entries) {
          const own = e.panels.map(ixId);
          const others = allPanels.filter(p => !e.panels.includes(p)).map(ixId);
          const expanded = e.btn.getAttribute('aria-expanded') === 'true';
          ixInteractions.push({
            kind: 'tabs', event: 'click', mode: 'exclusive',
            triggerId: ixId(e.btn), targetIds: own, otherTargetIds: others,
            groupButtonIds: groupButtons.filter(id => id !== e.btn.id),
            selected: expanded,
            initiallyHidden: !expanded,
            triggerLabel: String(e.btn.textContent || e.btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 20),
            groupLabel,
          });
        }
      }

      // (b2) 通用 JavaScript 交互探测：无 aria-controls/aria-expanded 的 tab/分段按钮。
      // 很多真实页面用 addEventListener 改 class / hidden / display 来切换内容；
      // 这里在受控点击中观察「同组触发控件 + 内容块显隐矩阵」，归一成与 aria tabs
      // 相同的 tabs 交互，交给同一套基座（动态面板 / 显隐 / 选中态 / 多页跳转）。
      // 只处理小型同父组，探测后恢复原状态；识别失败或页面不稳定时不动原样。
      try {
        const jNorm = (x) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim();
        const jClass = (el) => String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '');
        const J_ACTIVE_RE = /(^|[\s_-])(active|selected|current|on|open|is-active|is-selected|is-current|is-on|checked)([\s_-]|$)/i;
        const jHasAriaTabs = (el) => el.hasAttribute('aria-controls') && el.hasAttribute('aria-expanded');
        const jRaw = [...document.querySelectorAll('button, a[href], [role="tab"], [role="button"], [data-tab], [data-target], [aria-pressed], [onclick], [class*="tab"], [class*="nav-item"], [class*="menu-item"], [class*="seg"]')]
          .filter(el => ixVisible(el) && !jHasAriaTabs(el) && !el.hasAttribute('data-zi-nav') && !el.closest('[data-zi-nav]'));
        const jParents = new Map();
        for (const el of jRaw) {
          const p = el.parentElement;
          if (!p) continue;
          if (!jParents.has(p)) jParents.set(p, []);
          jParents.get(p).push(el);
        }
        let jGroupsDone = 0;
        for (const [par, rawItems] of jParents) {
          if (jGroupsDone >= 4) break;
          if (par.getAttribute('role') === 'tablist' || par.closest('nav, [role="navigation"]')) continue;
          const items = [];
          for (const el of rawItems) {
            if (!el.isConnected || !ixVisible(el)) continue;
            if (el.tagName === 'A') {
              const href = String(el.getAttribute('href') || '');
              if (href && !/^#/.test(href) && !/^javascript:/i.test(href)) continue;
            }
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
            if (el.tagName === 'INPUT' && (el.type === 'file' || el.type === 'hidden')) continue;
            const txt = jNorm(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '');
            if (!txt || txt.length > 14) continue;
            if (/^(关闭|取消|×|✕|收起|展开|上一页|下一页|返回|确定|保存|提交|搜索|重置)$/.test(txt)) continue;
            items.push({ el, txt });
          }
          if (items.length < 2 || items.length > 8) continue;
          if (new Set(items.map(x => x.txt)).size !== items.length) continue;
          const container = par.parentElement;
          if (!container || container === document.body || container === document.documentElement) continue;
          const blocks = [...container.children].filter(ch => ch !== par && !/^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(ch.tagName));
          if (blocks.length < 2 || blocks.length > 8) continue;
          const activeIdx = items.findIndex(x => x.el.getAttribute('aria-selected') === 'true' || x.el.getAttribute('aria-expanded') === 'true' || x.el.getAttribute('aria-pressed') === 'true' || J_ACTIVE_RE.test(jClass(x.el)));
          if (activeIdx < 0) continue;
          const visSig = blocks.map(b => ixVisible(b));
          if (!visSig.some(Boolean)) continue;
          const probeClick = (el) => {
            try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
            const stop = (e) => { try { e.preventDefault(); } catch (_) {} };
            el.addEventListener('click', stop, true);
            try { if (typeof el.click === 'function') el.click(); else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); } catch (e) {}
            try { el.removeEventListener('click', stop, true); } catch (_) {}
          };
          const sx = window.scrollX, sy = window.scrollY;
          const matrix = [];
          try {
            for (let i = 0; i < items.length; i++) {
              probeClick(items[i].el);
              await new Promise(r => setTimeout(r, 30));
              matrix.push(blocks.map(b => ixVisible(b)));
            }
          } catch (e) { matrix.length = 0; }
          try { probeClick(items[activeIdx].el); } catch (e) {}
          await new Promise(r => setTimeout(r, 30));
          try { window.scrollTo(sx, sy); } catch (e) {}
          if (matrix.length !== items.length) continue;
          const restored = blocks.map(b => ixVisible(b));
          if (restored.join('') !== visSig.join('')) continue;
          const changedIdx = [];
          for (let b = 0; b < blocks.length; b++) {
            const col = matrix.map(row => row[b]);
            if (col.some(Boolean) && col.some(v => !v)) changedIdx.push(b);
          }
          if (!changedIdx.length) continue;
          const own = []; let valid = true; const used = new Set();
          for (let i = 0; i < items.length; i++) {
            const mine = changedIdx.filter(b => matrix[i][b]);
            if (!mine.length || mine.some(b => used.has(b))) { valid = false; break; }
            mine.forEach(b => used.add(b)); own.push(mine);
          }
          if (!valid || used.size !== changedIdx.length) continue;
          const anchor = blocks[0].parentElement || container;
          if (!tabGroups.has(anchor)) tabGroups.set(anchor, []);
          for (let i = 0; i < items.length; i++) {
            tabGroups.get(anchor).push({ btn: items[i].el, panels: own[i].map(b => blocks[b]), _jsTab: true, _active: i === activeIdx });
          }
          const groupButtons = items.map(x => ixId(x.el));
          let jsGroupLabel = '';
          try {
            const gbox = (items[0].el.closest && items[0].el.closest('[role="tablist"]')) || container;
            jsGroupLabel = gbox ? jNorm(gbox.getAttribute('aria-label') || gbox.getAttribute('title') || '') : '';
          } catch (e) {}
          for (let i = 0; i < items.length; i++) {
            const ownIds = own[i].map(b => ixId(blocks[b]));
            const others = changedIdx.filter(b => own[i].indexOf(b) < 0).map(b => ixId(blocks[b]));
            ixInteractions.push({
              kind: 'tabs', event: 'click', mode: 'exclusive',
              triggerId: ixId(items[i].el), targetIds: ownIds, otherTargetIds: others,
              groupButtonIds: groupButtons.filter(id => id !== ixId(items[i].el)),
              selected: i === activeIdx,
              initiallyHidden: i !== activeIdx,
              _jsTab: true,
              triggerLabel: items[i].txt,
              groupLabel: String(jsGroupLabel || '').slice(0, 24),
            });
          }
          jGroupsDone++;
        }
      } catch (e) {
        ixSkipped.push({ kind: 'exception', reason: String((e && e.message) || e) });
      }

      // (c) role=dialog / aria-modal：弹窗初始隐藏，触发按钮点击显示
      const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog')]
        .filter(el => !el.closest('[role="dialog"], [aria-modal="true"]') || el.getAttribute('role') === 'dialog' || el.hasAttribute('aria-modal'));
      const dialogSet = [...new Set(dialogs)];
      const modalTriggers = [...document.querySelectorAll('[aria-haspopup="dialog"], [data-modal-open]')];
      for (const trigger of modalTriggers) {
        const rawIds = String(trigger.getAttribute('aria-controls') || trigger.getAttribute('data-modal-open') || '').trim();
        let dialogEl = null;
        if (rawIds) {
          for (const id of rawIds.split(/\s+/)) {
            const cand = document.getElementById(id);
            if (cand && (cand === trigger || dialogSet.includes(cand) || cand.closest('[role="dialog"],[aria-modal="true"]') === cand)) { dialogEl = cand; break; }
          }
          if (!dialogEl) {
            // aria-controls 指向的不是弹窗本体，但页面只有一个弹窗时仍可可靠绑定
            if (dialogSet.length === 1) dialogEl = dialogSet[0];
          }
        } else if (dialogSet.length === 1) {
          dialogEl = dialogSet[0];
        }
        if (!dialogEl) {
          ixSkipped.push({ kind: 'modal', reason: '触发按钮找不到它要打开的弹窗（aria-controls 缺失或指向不存在的元素）', target: trigger.id || (trigger.tagName || '').toLowerCase() });
          continue;
        }
        // 遮罩层一起显示/隐藏，否则弹窗浮在页面上却没有背板
        const extras = [dialogEl];
        for (const sib of [...(dialogEl.parentElement ? dialogEl.parentElement.children : [])]) {
          if (sib === dialogEl) continue;
          const cls = `${sib.id || ''} ${sib.className || ''}`.toLowerCase();
          if (/mask|backdrop|overlay|遮罩/.test(cls) && !ixVisible(sib)) extras.push(sib);
        }
        const targetIds = extras.map(ixId);
        ixInteractions.push({
          kind: 'modal', event: 'click', mode: 'show',
          triggerId: ixId(trigger), targetIds,
          initiallyHidden: !ixVisible(dialogEl),
        });
        // 弹窗内的关闭入口（data-close / 文本「关闭|取消|×」）→ 隐藏弹窗
        const closers = [...dialogEl.querySelectorAll('button, a, [role="button"]')]
          .filter(el => el.hasAttribute('data-close') || /^(关闭|取消|返回|×|✕|关闭弹窗)$/.test(String(el.textContent || '').trim()));
        for (const closer of closers.slice(0, 2)) {
          ixInteractions.push({
            kind: 'modal-close', event: 'click', mode: 'hide',
            triggerId: ixId(closer), targetIds,
            initiallyHidden: false,
          });
        }
      }

      // (c2) modals 开关（nativeWidgets.modals，仅 rpVersion 11）：在 aria 弹窗之外补两类能力，
      // 全部只在开关打开时生效；关着时不改任何既有产物 ——
      //  1) 识别「点了才显示的隐藏弹窗容器」：明确弹窗语义的触发按钮（aria-haspopup=dialog /
      //     data-toggle=modal / data-modal-open …）、指向 .modal/.dialog/.overlay 隐藏容器的
      //     aria-controls / data-target，以及内联 onclick 里显示隐藏容器（含遮罩兄弟/role=dialog）
      //     的按钮；2) 为弹窗补「关闭按钮（data-dismiss / close 类）」与「遮罩点击关闭」。
      // 只承认能静态判定「谁打开、谁关闭」的弹窗；猜不出就跳过，不把隐藏内容硬塞进产物。
      if (typeof window !== 'undefined' && window.__ZI_MODALS__) {
        try {
          const zmName = el => `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
          const zmDialogLike = el => {
            if (!el || el.nodeType !== 1) return false;
            if (el.matches('[role="dialog"], [aria-modal="true"], dialog')) return true;
            return /(^|[\s_-])(modal|dialog|drawer|lightbox|overlay)([\s_-]|$)/i.test(` ${zmName(el)} `);
          };
          const zmMaskLike = el => /mask|backdrop|scrim|遮罩/i.test(zmName(el))
            || (/(^|[\s_-])overlay([\s_-]|$)/i.test(zmName(el)) && !el.querySelector('[role="dialog"], [aria-modal="true"], dialog, .modal, .dialog'));
          const zmMasks = dialogEl => [...(dialogEl.parentElement ? dialogEl.parentElement.children : [])]
            .filter(sib => sib !== dialogEl && !ixVisible(sib) && zmMaskLike(sib));
          const zmCode = el => String(el.getAttribute('onclick') || '');
          const zmScriptShows = (trigger, el) => {
            const code = zmCode(trigger);
            if (!code || !el.id || !code.includes(el.id)) return false;
            return /style\s*\.\s*display\s*=\s*['"](?!none)|style\s*\.\s*visibility\s*=\s*['"](?!hidden)|\.hidden\s*=\s*false|classList\s*\.\s*(add|remove|toggle)\([^)]*['"](show|open|active|visible|is-open)|\.show\s*\(\s*\)|showModal\s*\(/.test(code);
          };
          const zmStrongTrigger = el => el.matches('[aria-haspopup="dialog"], [data-modal-open], [data-toggle="modal"], [data-bs-toggle="modal"], [data-modal-target]');
          const zmTargetIdsOf = trigger => {
            const ids = [];
            const add = v => { for (const tok of String(v || '').split(/[\s,]+/)) { const id = tok.replace(/^#/, '').trim(); if (id && !ids.includes(id)) ids.push(id); } };
            for (const attr of ['aria-controls', 'data-target', 'data-bs-target', 'data-modal-open', 'data-modal-target']) add(trigger.getAttribute(attr));
            const re = /(?:getElementById\(\s*['"]([\w:-]+)['"]\s*\)|(?:querySelector|querySelectorAll)\(\s*['"]#([\w:-]+)['"]\s*\))/g;
            let m; const code = zmCode(trigger);
            while ((m = re.exec(code))) { const id = m[1] || m[2]; if (id && !ids.includes(id)) ids.push(id); }
            return ids;
          };
          const zmLiveIds = new Set(ixInteractions.map(i => i.triggerId).filter(Boolean));
          const zmModalTargets = new Set(ixInteractions.filter(i => i.kind === 'modal').flatMap(i => i.targetIds || []));
          const zmSeenClose = new Set(ixInteractions.filter(i => i.kind === 'modal-close').map(i => `${i.triggerId}|${(i.targetIds || []).join(',')}`));
          const zmCloseText = /^(关闭|取消|返回|×|✕|✖|关闭弹窗|close|cancel)$/i;
          const zmAddClose = (el, targets) => {
            if (!el) return;
            const tid = ixId(el);
            const key = `${tid}|${targets.join(',')}`;
            if (zmSeenClose.has(key)) return;
            zmSeenClose.add(key);
            ixInteractions.push({ kind: 'modal-close', event: 'click', mode: 'hide', triggerId: tid, targetIds: targets, initiallyHidden: false, source: 'modal', dedupe: true });
          };
          const zmClosers = dialogEl => [...dialogEl.querySelectorAll('button, a, [role="button"], [data-close], [data-dismiss], [data-modal-close], [data-bs-dismiss]')]
            .filter(el => el.hasAttribute('data-close') || el.hasAttribute('data-modal-close')
              || /^(modal|bs-modal)$/.test(el.getAttribute('data-dismiss') || '') || /^(modal|bs-modal)$/.test(el.getAttribute('data-bs-dismiss') || '')
              || zmCloseText.test(String(el.textContent || '').trim())
              || /(^|[\s_-])(close|btn-close|modal-close|icon-close)([\s_-]|$)/i.test(`${typeof el.className === 'string' ? el.className : ''}`));
          const zmAttachClose = item => {
            const els = (item.targetIds || []).map(id => document.getElementById(id)).filter(Boolean);
            if (!els.length) return;
            for (const closer of zmClosers(els[0])) zmAddClose(closer, item.targetIds);
            for (const m of els.slice(1)) zmAddClose(m, item.targetIds);
          };
          // 已有 aria 弹窗（上面的 (c) 分支）也补上「data-dismiss / 关闭类按钮」与「遮罩点击关闭」
          for (const item of ixInteractions.filter(i => i.kind === 'modal')) zmAttachClose(item);
          // 新识别：明确弹窗触发按钮，或其指向的隐藏容器本身像弹窗
          const zmDeclAttrs = ['aria-controls', 'data-target', 'data-bs-target'];
          const cands = [...document.querySelectorAll('[aria-haspopup="dialog"], [data-modal-open], [data-toggle="modal"], [data-bs-toggle="modal"], [data-modal-target], [aria-controls], [data-target], [data-bs-target], [onclick]')];
          for (const trigger of cands) {
            if (trigger.closest('[role="dialog"], [aria-modal="true"]')) continue;
            if (trigger.id && zmLiveIds.has(trigger.id)) continue;
            if (trigger.id && zmModalTargets.has(trigger.id)) continue;
            const strong = zmStrongTrigger(trigger);
            const hasDecl = zmDeclAttrs.some(a => trigger.hasAttribute(a));
            const ids = zmTargetIdsOf(trigger);
            if (!strong && !ids.length) continue;
            const own = ids.map(id => document.getElementById(id)).filter(el => el && el !== trigger && !el.contains(trigger) && !trigger.contains(el));
            let dialogEl = null;
            for (const el of own) {
              const hidden = !ixVisible(el);
              if (!hidden && !strong) continue;
              // 纯 onclick 引用（没有 aria-controls/data-target 声明）必须能读出「它在显示这个容器」
              if (!strong && !hasDecl && !zmScriptShows(trigger, el)) continue;
              const dialogShape = zmDialogLike(el)
                || !!el.querySelector('[role="dialog"], [aria-modal="true"], .modal, .dialog')
                || zmMasks(el).length > 0;
              if (!dialogShape) continue;
              dialogEl = el; break;
            }
            if (!dialogEl && strong) {
              const hs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog, .modal, .dialog, [class*="modal-"], [id*="modal"], [class*="dialog-"], [id*="dialog"]')]
                .filter(el => !ixVisible(el) && el !== trigger && !el.contains(trigger) && !trigger.contains(el)
                  && !(el.id && zmLiveIds.has(el.id)) && !(el.id && zmModalTargets.has(el.id)));
              if (hs.length === 1) dialogEl = hs[0];
              else {
                ixSkipped.push({ kind: 'modal', reason: hs.length > 1 ? '触发按钮能打开多个隐藏弹窗，无法判定唯一目标' : '触发按钮找不到对应的隐藏弹窗容器', target: trigger.id || (trigger.tagName || '').toLowerCase() });
                continue;
              }
            }
            if (!dialogEl) continue;
            const zmOrigTarget = trigger.id || (trigger.tagName || '').toLowerCase();
            const extras = [dialogEl, ...zmMasks(dialogEl)];
            const targets = extras.map(ixId);
            const triggerId = ixId(trigger);
            if (zmLiveIds.has(triggerId)) continue;
            zmLiveIds.add(triggerId);
            for (const t of targets) zmModalTargets.add(t);
            ixInteractions.push({
              kind: 'modal', event: 'click', mode: 'show',
              triggerId, targetIds: targets,
              initiallyHidden: extras.some(el => !ixVisible(el)),
              source: 'modal', dedupe: true,
            });
            zmAttachClose(ixInteractions[ixInteractions.length - 1]);
            // 上面的 (c) 分支可能已为这个触发器记过 skip：现在成功了，把那条 skip 去掉
            for (let k = ixSkipped.length - 1; k >= 0; k--) {
              if (ixSkipped[k].kind === 'modal' && ixSkipped[k].target === zmOrigTarget) ixSkipped.splice(k, 1);
            }
          }
        } catch (e) {
          ixSkipped.push({ kind: 'exception', reason: `modal 增强识别失败: ${String((e && e.message) || e)}` });
        }
      }

      // (c3) 表单校验语义（M4b，仅 11 + nativeWidgets.forms）：采集 form / 控件约束（required /
      // pattern / type / min / max / minlength / maxlength）+ 错误提示 / 成功提示 / 提交按钮，
      // 供 Node 侧生成 Axure 原生校验交互（提交按钮 OnClick 多 Case：when 条件 → show 错误提示 +
      // focus；else → hide 错误 + show 成功提示）。错误/成功提示初始 display:none，这里先 ixShow
      // 让 walk 采到，之后由 applyImportedInteractions 按 kind='form' 打回 hidden 并写 on.click cases。
      if (typeof window !== 'undefined' && window.__ZI_FORMS__) try {
        const zfEsc = v => (window.CSS && CSS.escape) ? CSS.escape(v) : String(v).replace(/[^A-Za-z0-9_-]/g, '\\$&');
        const zfText = el => String((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim();
        const zfLabel = (form, el) => {
          let l = null;
          try { l = (el.labels && el.labels[0]) || (el.id ? form.querySelector('label[for="' + zfEsc(el.id) + '"]') : null) || el.closest('label'); } catch (e) { l = el.closest('label'); }
          return l ? zfText(l).replace(/\s*[*＊]\s*$/, '').slice(0, 40) : '';
        };
        const zfErrSelectors = '.field-err,.error-msg,.error,.err,.form-err,.form-error,[role="alert"],[data-form-error]';
        const zfErrorEl = (form, el) => {
          for (const id of String(el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean)) {
            const e = document.getElementById(id);
            if (e && e !== el && !e.contains(el)) return e;
          }
          if (el.id) {
            let e = null;
            try { e = form.querySelector('[data-error-for="' + zfEsc(el.id) + '"]') || document.querySelector('[data-error-for="' + zfEsc(el.id) + '"]'); } catch (err) {}
            if (e && e !== el) return e;
            // id 约定：err-<id> / <id>-err / <id>-error / <id>Error / error-<id>
            const cands = ['err-' + el.id, el.id + '-err', el.id + '-error', el.id + 'Error', 'error-' + el.id];
            for (const cid of cands) {
              const c = document.getElementById(cid);
              if (c && c !== el && !c.contains(el) && form.contains(c)) return c;
            }
          }
          // 邻近规则：字段容器（.field / [data-field] / .form-group ...）里的错误提示块
          let scope = null;
          try {
            scope = el.closest('.field,.form-group,.form-item,.form-field,.form-row,.agree-field,.control-group,[data-field]');
          } catch (err) { scope = null; }
          if (scope && scope !== form && form.contains(scope)) {
            const c = [...scope.querySelectorAll(zfErrSelectors)]
              .find(e => e !== el && !e.contains(el) && !el.contains(e) && !/^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(e.tagName));
            if (c) return c;
          }
          return null;
        };
        // JS 表单提交模式的保守静态规则提取：只识别内联脚本里最常见的写法（不执行脚本、不猜业务）：
        //   var x = document.getElementById('id') / form.elements.id / $('#id')   （元素变量）
        //   var v = <控件>.value[.trim()][.replace(...)]、var c = <控件>.checked
        //   if (!v) / !v.trim() / v === '' / !控件.checked / 控件.value.trim() === ''
        //   /^...$/.test(v) 且 pattern 能被原生条件表达（email 形状交给 type=email）
        //   v.length < N / > N；以及 { id: 'x', test: function (v) { ... } } 检查表。
        // 仅在 novalidate / onsubmit / submit 监听存在时才启用，避免误伤普通展示表单。
        const zfScriptText = (() => {
          try {
            let out = '';
            for (const s of document.scripts) {
              if (s.src || !s.textContent) continue;
              out += s.textContent + '\n';
              if (out.length > 600000) break;
            }
            return out;
          } catch (e) { return ''; }
        })();
        const zfJsRules = (form, controls) => {
          const rules = new Map();
          const src = zfScriptText;
          if (!src) return rules;
          if (!(form.hasAttribute('novalidate') || form.hasAttribute('onsubmit')
            || /addEventListener\(\s*['"]submit['"]|\.onsubmit\s*=/.test(src))) return rules;
          const ids = new Set(controls.map(el => el.id).filter(Boolean));
          const setRule = (id, patch) => {
            if (!id || !ids.has(id)) return;
            const r = rules.get(id) || {};
            for (const k of Object.keys(patch)) if (patch[k] !== undefined && r[k] === undefined) r[k] = patch[k];
            rules.set(id, r);
          };
          const elemVars = new Map();
          for (const m of src.matchAll(/var\s+([A-Za-z_$][\w$]*)\s*=\s*(?:document\.getElementById\(\s*['"]([\w:-]+)['"]\s*\)|\$\(\s*['"]#([\w:-]+)['"]\s*\)|document\.querySelector\(\s*['"]#([\w:-]+)['"]\s*\))\s*;/g)) {
            const id = m[2] || m[3] || m[4];
            if (id && ids.has(id)) elemVars.set(m[1], id);
          }
          for (const m of src.matchAll(/var\s+([A-Za-z_$][\w$]*)\s*=\s*(?:[A-Za-z_$][\w$]*\.)?elements\s*\.\s*([A-Za-z_$][\w$]*)\s*;/g)) {
            if (ids.has(m[2])) elemVars.set(m[1], m[2]);
          }
          const valVarOf = new Map();
          for (const m of src.matchAll(/var\s+([A-Za-z_$][\w$]*)\s*=\s*(document\.getElementById\(\s*['"][\w:-]+['"]\s*\)|(?:[A-Za-z_$][\w$]*\.)?elements\s*\.\s*[A-Za-z_$][\w$]*|\$\(\s*['"]#[\w:-]+['"]\s*\)|[A-Za-z_$][\w$]*)\.value\s*(?:\.trim\(\))?\s*(?:\.replace\([^;]*?\))?\s*;/g)) {
            const ex = m[2].trim();
            let id = null, mm;
            if ((mm = /getElementById\(\s*['"]([\w:-]+)['"]/.exec(ex))) id = mm[1];
            else if ((mm = /\$\(\s*['"]#([\w:-]+)['"]/.exec(ex))) id = mm[1];
            else if ((mm = /elements\s*\.\s*([A-Za-z_$][\w$]*)$/.exec(ex))) id = mm[1];
            else if (elemVars.has(ex)) id = elemVars.get(ex);
            if (id && ids.has(id)) valVarOf.set(m[1], id);
          }
          const checkVarOf = new Map();
          for (const m of src.matchAll(/var\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\.checked\s*;/g)) {
            if (elemVars.has(m[2])) checkVarOf.set(m[1], elemVars.get(m[2]));
          }
          const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          for (const [v, id] of elemVars) {
            const ev = escRe(v);
            if (new RegExp('!\\s*' + ev + '\\s*\\.checked').test(src)) setRule(id, { required: true });
            if (new RegExp('!\\s*' + ev + '\\s*\\.value\\b|' + ev + '\\.value\\.trim\\(\\)\\s*===\\s*[\'"]{2}').test(src)) setRule(id, { required: true });
            const lm = new RegExp(ev + '\\.value(?:\\.trim\\(\\))?\\.length\\s*(<=|>=|<|>)\\s*(\\d+)').exec(src);
            if (lm) {
              const n = Number(lm[2]);
              if (lm[1] === '<' || lm[1] === '>=') setRule(id, { minLength: lm[1] === '<' ? n : n });
              if (lm[1] === '>' || lm[1] === '<=') setRule(id, { maxLength: lm[1] === '>' ? n : n });
            }
          }
          for (const [v, id] of valVarOf) {
            const ev = escRe(v);
            if (new RegExp('!\\s*' + ev + '(?![\\w$.])|!\\s*' + ev + '\\s*\\.trim\\(\\)|' + ev + '\\s*\\.trim\\(\\)\\s*===\\s*[\'"]{2}|' + ev + '\\s*===\\s*[\'"]{2}|' + ev + '\\.length\\s*===\\s*0').test(src)) setRule(id, { required: true });
            for (const lm of src.matchAll(new RegExp(ev + '(?:\\.trim\\(\\))?\\.length\\s*(<=|>=|<|>)\\s*(\\d+)', 'g'))) {
              const n = Number(lm[2]);
              if (lm[1] === '<' || lm[1] === '>=') setRule(id, { minLength: lm[1] === '<' ? n : n });
              if (lm[1] === '>' || lm[1] === '<=') setRule(id, { maxLength: lm[1] === '>' ? n : n });
            }
          }
          for (const [v, id] of checkVarOf) {
            if (new RegExp('!\\s*' + escRe(v) + '\\b').test(src)) setRule(id, { required: true });
          }
          // 直接写 form.elements.ID.value / document.getElementById('ID').value / ID.checked 的情形
          for (const id of ids) {
            const ev = escRe(id);
            if (new RegExp('!\\s*(?:[A-Za-z_$][\\w$]*\\.)?elements\\s*\\.\\s*' + ev + '\\.checked|!\\s*document\\.getElementById\\(\\s*[\'"]' + ev + '[\'"]\\s*\\)\\.checked').test(src)) setRule(id, { required: true });
            if (new RegExp('!\\s*(?:[A-Za-z_$][\\w$]*\\.)?elements\\s*\\.\\s*' + ev + '\\.value\\b|(?:[A-Za-z_$][\\w$]*\\.)?elements\\s*\\.\\s*' + ev + '\\.value\\.trim\\(\\)\\s*===\\s*[\'"]{2}').test(src)) setRule(id, { required: true });
          }
          // 正则校验：/^...$/.test(v) 或 /^...$/.test(form.elements.x.value)
          const regexTest = /\/((?:\\.|[^\/\\\n])+)\/([gimsuy]*)\s*\.\s*test\(\s*([^)]+)\)/g;
          for (const m of src.matchAll(regexTest)) {
            const pat = m[1];
            if (!pat.startsWith('^') || !pat.endsWith('$')) continue;
            const arg = String(m[3] || '').trim();
            let id = null, mm;
            if (valVarOf.has(arg)) id = valVarOf.get(arg);
            else if (elemVars.has(arg)) id = elemVars.get(arg);
            else if ((mm = /elements\s*\.\s*([A-Za-z_$][\w$]*)\s*\.value/.exec(arg))) id = mm[1];
            else if ((mm = /getElementById\(\s*['"]([\w:-]+)['"]\s*\)\s*\.value/.exec(arg))) id = mm[1];
            if (!id || !ids.has(id)) continue;
            setRule(id, { pattern: pat });
          }
          // 检查表：{ id: 'x', test: function (v) { ... } }
          const checkFn = /id\s*:\s*['"]([\w:-]+)['"]\s*,\s*test\s*:\s*function\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{([^}]*)\}/g;
          for (const m of src.matchAll(checkFn)) {
            const id = m[1], v = escRe(m[2]), body = m[3];
            if (!ids.has(id)) continue;
            if (new RegExp('!\\s*' + v + '\\s*\\b|' + v + '\\s*!==\\s*[\'"]{2}|' + v + '\\.trim\\(\\)\\s*!==\\s*[\'"]{2}|' + v + '\\.trim\\(\\)\\s*\\|\\|').test(body) || /\.length\s*(>=|>|!==)/.test(body)) setRule(id, { required: true });
            const lm = new RegExp(v + '(?:\\.trim\\(\\))?\\.length\\s*(>=|>|<=|<)\\s*(\\d+)').exec(body);
            if (lm) {
              const n = Number(lm[2]);
              if (lm[1] === '>=' || lm[1] === '>') setRule(id, { minLength: lm[1] === '>=' ? n : n + 1 });
              if (lm[1] === '<=' || lm[1] === '<') setRule(id, { maxLength: lm[1] === '<=' ? n : n - 1 });
            }
            const rm = /\/((?:\\.|[^\/\\\n])+)\/[gimsuy]*\s*\.\s*test\(\s*[^)]*\)/.exec(body);
            // checks 表里的 test 是「通过才合法」：空值也过不了该 test（正则/长度），所以同时是必填，
            // 否则 formCasesFor 会给它加「非空才校验」的前置条件，留空反而通过（u6 空邮箱短路）。
            if (rm && rm[1].startsWith('^') && rm[1].endsWith('$')) setRule(id, { pattern: rm[1], required: true });
          }
          return rules;
        };
        for (const form of [...document.querySelectorAll('form')]) {
          const controls = [...form.querySelectorAll('input,textarea,select')].filter(el => {
            const t = el.tagName === 'INPUT' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
            return !['hidden', 'submit', 'button', 'reset', 'image', 'file'].includes(t);
          });
          const submits = [...form.querySelectorAll('button[type="submit"],button:not([type]),input[type="submit"]')]
            .filter(el => !el.disabled && (el.tagName !== 'BUTTON' || String(el.getAttribute('type') || 'submit').toLowerCase() === 'submit'));
          if (!controls.length || !submits.length) continue;
          const zfRules = zfJsRules(form, controls);
          const fields = [];
          for (const el of controls) {
            if (el.disabled) continue;
            const tag = String(el.tagName || '').toLowerCase();
            const ttype = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : tag;
            const kind = tag === 'select' ? 'combobox' : (ttype === 'checkbox' ? 'checkbox' : ttype === 'radio' ? 'radio' : 'input');
            // 包裹式 <label><input type=checkbox>文字</label> 在提取侧被合并成一个原生勾选控件，
            // 元件的 domId 是 label 的（html-import 的 LABEL 分支），引用要用 label 的 domId 才能对上节点。
            const wrapLbl = (kind === 'checkbox' || kind === 'radio') && el.closest('label') && !el.getAttribute('for') ? el.closest('label') : null;
            const cid = ixId(wrapLbl || el);
            // 不再提前 ixShow 错误提示：让它以原页初始状态参与布局，由 walk 的隐藏块分支临时显示量测后复原，
            // 否则会把父卡片撑高（u3/u6 复测：卡片 +307 / +427px 空白）。
            const errEl = zfErrorEl(form, el);
            const f = { domId: cid, kind, type: ttype, label: zfLabel(form, el), required: !!el.required };
            // 下拉框初始占位选项（value=""）的文案：Axure 的 GetSelectedOption 返回「选项文字」而不是 value，
            // 空值判断要用占位文案比较（u6「需求方向」/ u1「人数」默认选项 value=""、文字「请选择」，旧条件 == "" 永不命中）。
            if (tag === 'select') {
              const so = el.options && el.options[el.selectedIndex];
              f.defaultOption = so ? String(so.textContent || '').trim().slice(0, 60) : '';
              f.defaultOptionValue = so ? String(so.value == null ? '' : so.value) : '';
            }
            const jr = el.id ? zfRules.get(el.id) : null;
            if (jr) {
              if (jr.required) { f.required = true; f.requiredInferred = true; }
              if (jr.minLength && !f.minLength) f.minLength = jr.minLength;
              if (jr.maxLength && !f.maxLength) f.maxLength = jr.maxLength;
              if (jr.pattern && !f.pattern && ttype !== 'email' && ttype !== 'url') { f.pattern = jr.pattern; f.patternInferred = true; }
            }
            const pat = el.getAttribute('pattern');
            if (pat) f.pattern = String(pat).slice(0, 200);
            const min = el.getAttribute('min'), max = el.getAttribute('max');
            if (min !== null && min !== '') f.min = String(min).slice(0, 20);
            if (max !== null && max !== '') f.max = String(max).slice(0, 20);
            if (tag === 'textarea') f.multiline = true;
            const minl = Number(el.getAttribute('minlength')) || 0, maxl = Number(el.getAttribute('maxlength')) || 0;
            if (minl > 0) f.minLength = minl;
            if (maxl > 0) f.maxLength = maxl;
            if (errEl) { f.errorDomId = ixId(errEl); f.errorText = zfText(errEl).slice(0, 100); }
            fields.push(f);
          }
          if (!fields.length) continue;
          // 表单级错误块（如 u5 #fErr.form-err）：只在其所属字段唯一（唯一必填且未挂字段级错误）时才挂上
          const formErrEl = form.querySelector('.form-err,.form-error,[data-form-error],.error-summary');
          if (formErrEl) {
            const orphans = fields.filter(f => f.required && !f.errorDomId);
            if (orphans.length === 1) {
              orphans[0].errorDomId = ixId(formErrEl);
              orphans[0].errorText = zfText(formErrEl).slice(0, 100);
              orphans[0].formLevelError = true;
            }
          }
          let okEl = null;
          try {
            if (form.id) okEl = document.querySelector('[data-success-for="' + zfEsc(form.id) + '"]');
            if (!okEl) okEl = form.querySelector('[data-form-success],.form-success,.success-message,[role="status"]');
            if (!okEl) {
              // 表单后面的邻近兄弟（u3 .success / u6 .form-success）
              let sib = form.nextElementSibling;
              for (let i = 0; sib && i < 3; i++, sib = sib.nextElementSibling) {
                if (sib.matches('[data-form-success],.form-success,.success,.success-message,[id*="success" i],[role="status"]')) { okEl = sib; break; }
              }
            }
          } catch (e) {}
          // 静态文案为空（JS 运行时才写入，u3 模式）：真实点一次提交读出错误文案并保留在隐藏占位里，
          // 随后还原类/输入值/样式（占位仍是初始隐藏），这样它能作为初始隐藏元件入稿，校验 show 才有文字可显示。
          if (fields.some(f => f.errorDomId && !String(f.errorText || '').trim())) {
            try {
              const targets2 = fields.filter(f => f.errorDomId && !String(f.errorText || '').trim())
                .map(f => ({ f, el: document.getElementById(f.errorDomId) })).filter(x => x.el);
              if (targets2.length) {
                const allEls = [form, ...form.querySelectorAll('*')];
                const clsSnap = new Map(allEls.map(e2 => [e2, e2.getAttribute('class')]));
                const valSnap = new Map([...controls].map(e2 => [e2, (e2.type === 'checkbox' || e2.type === 'radio') ? e2.checked : e2.value]));
                const stSnap = targets2.map(({ el }) => ({ el, style: el.getAttribute('style'), hidden: el.hasAttribute('hidden'), cls: el.getAttribute('class'), text: el.textContent }));
                let fired = false;
                try { if (submits && submits[0] && typeof submits[0].click === 'function') { submits[0].click(); fired = true; } } catch (e) {}
                if (!fired) { try { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); } catch (e) {} }
                await new Promise(r => setTimeout(r, 150));
                for (const { f } of targets2) {
                  const e2 = document.getElementById(f.errorDomId);
                  if (e2) f.errorText = String(e2.innerText || e2.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100);
                }
                for (const e2 of allEls) { try { const c = clsSnap.get(e2); if (c == null) e2.removeAttribute('class'); else e2.setAttribute('class', c); } catch (e) {} }
                for (const [e2, v] of valSnap) { try { if (e2.type === 'checkbox' || e2.type === 'radio') e2.checked = v; else e2.value = v; } catch (e) {} }
                for (const it of stSnap) {
                  try {
                    const ent = targets2.find(x => x.el === it.el);
                    if (it.style == null) it.el.removeAttribute('style'); else it.el.setAttribute('style', it.style);
                    if (it.hidden) it.el.setAttribute('hidden', ''); else it.el.removeAttribute('hidden');
                    if (it.cls == null) it.el.removeAttribute('class'); else it.el.setAttribute('class', it.cls);
                    it.el.textContent = (ent && String(ent.f.errorText || '').trim()) ? ent.f.errorText : (it.text || '');
                  } catch (e) {}
                }
              }
            } catch (e) {}
          }
          const targetIds = [];
          // 错误提示文案仍为空（例如运行时才创建或没有可发现的占位）的字段不进目标列表，避免整个表单交互被丢弃。
          for (const f of fields) if (f.errorDomId && String(f.errorText || '').trim()) targetIds.push(f.errorDomId);
          let successDomId = null;
          if (okEl) { successDomId = ixId(okEl); targetIds.push(successDomId); }
          for (const b of submits) {
            ixInteractions.push({
              kind: 'form', event: 'click', triggerId: ixId(b), targetIds: targetIds.slice(), successDomId,
              submitDomId: ixId(b), formDomId: form.id ? ixId(form) : null,
              successInsideForm: !!(okEl && form.contains(okEl)),
              fields: fields.map(f => ({ ...f })), initiallyHidden: targetIds.length > 0,
            });
          }
        }
      // (c3) 没有 <form> 元素的表单式容器（b1 盲测：.field×N + button[type=button]「提交报名」+ addEventListener 校验）：
      // 认不出 form 时按行为兜底——提交类按钮 → 容器内控件 → 空提交读错误文案（必填）→ 填常见合法值提交看成功块。
      try {
        if (!document.querySelector('form')) {
          const SUBMIT_RE = /^(提交|保存|确定|发送|报名|登录|注册|下一步|完成|申请|预约|购买|下单|确认)/;
          const btns = [...document.querySelectorAll('button,input[type="button"],[role="button"]')].filter(b => ixVisible(b) && SUBMIT_RE.test(String(b.textContent || b.value || '').replace(/\s+/g, ' ').trim()));
          for (const btn of btns) {
            let box = btn.parentElement, controls = [];
            for (let d = 0; box && box !== document.body && d < 6; d++, box = box.parentElement) {
              controls = [...box.querySelectorAll('input,textarea,select')].filter(el => {
                const t = el.tagName === 'INPUT' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
                return !['hidden', 'submit', 'button', 'reset', 'image', 'file'].includes(t) && !el.disabled;
              });
              if (controls.length >= 1) break;
            }
            if (!controls.length || !box || box === document.body) continue;
            const fields = [];
            for (const el of controls) {
              const tag = String(el.tagName || '').toLowerCase();
              const ttype = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : tag;
              const kind = tag === 'select' ? 'combobox' : (ttype === 'checkbox' ? 'checkbox' : ttype === 'radio' ? 'radio' : 'input');
              const f = { domId: ixId(el), kind, type: ttype, label: zfLabel(box, el), required: !!el.required };
              if (tag === 'select') { const so = el.options && el.options[el.selectedIndex]; f.defaultOption = so ? String(so.textContent || '').trim().slice(0, 60) : ''; f.defaultOptionValue = so ? String(so.value == null ? '' : so.value) : ''; }
              const errEl = zfErrorEl(box, el);
              if (errEl) { f.errorDomId = ixId(errEl); f.errorText = zfText(errEl).slice(0, 100); }
              fields.push(f);
            }
            const errSnap = fields.map(f => ({ f, el: f.errorDomId ? document.getElementById(f.errorDomId) : null }));
            const valSnap = controls.map(el => ({ el, v: (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.value }));
            const styleSnap = [...box.querySelectorAll('*')].map(e => ({ e, c: e.getAttribute('class'), s: e.getAttribute('style') }));
            // 行为 1：空提交 → 错误文案出现（推断 required + 文案）
            try { btn.click(); } catch (e) {}
            await new Promise(r => setTimeout(r, 150));
            for (const { f, el } of errSnap) {
              if (!el) continue;
              const tx = zfText(el);
              if (!String(f.errorText || '').trim() && tx) { f.errorText = tx.slice(0, 100); if (!f.required) { f.required = true; f.requiredInferred = true; } }
            }
            // 把错误文案写回占位（初始为空的 .err div 否则在提取时被当空元素跳过，目标找不到 → form 交互整条丢弃）；
            // 与已有 form 探测同一做法：占位保留文案、class/style 由采集阶段的 initiallyHidden 打回隐藏
            for (const { f, el } of errSnap) { try { if (el && String(f.errorText || '').trim()) el.textContent = f.errorText; } catch (e) {} }
            // 行为 2：填常见合法值再提交 → 成功块（由隐藏变可见的元素）
            for (const el of controls) {
              const tag = String(el.tagName || '').toLowerCase();
              const hint = String((el.id || '') + ' ' + (el.getAttribute('name') || '') + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.type || '')).toLowerCase();
              try {
                if (tag === 'select') { const oi = [...el.options].findIndex(o => String(o.value || '') !== ''); if (oi >= 0) el.selectedIndex = oi; }
                else if (el.type === 'checkbox' || el.type === 'radio') el.checked = true;
                else if (el.type === 'date') { const d = new Date(); el.value = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
                else if (el.type === 'tel' || /手机|电话|phone|tel/.test(hint)) el.value = '13800138000';
                else if (el.type === 'email' || /邮箱|mail/.test(hint)) el.value = 'test@example.com';
                else el.value = '测试';
              } catch (e) {}
            }
            const visBefore = [...box.querySelectorAll('*')].map(e => ({ e, v: ixVisible(e) }));
            try { btn.click(); } catch (e) {}
            await new Promise(r => setTimeout(r, 150));
            let okEl = null;
            for (const { e, v } of visBefore) {
              if (v || !ixVisible(e)) continue;
              if (!String(e.textContent || '').trim()) continue;
              if (okEl === null || (e.textContent || '').length < (okEl.textContent || '').length) okEl = e;
            }
            // 还原：输入值 / class / style
            for (const { el, v } of valSnap) { try { if (el.type === 'checkbox' || el.type === 'radio') el.checked = v; else el.value = v; } catch (e) {} }
            for (const { e, c, s } of styleSnap) { try { if (c == null) e.removeAttribute('class'); else e.setAttribute('class', c); if (s == null) e.removeAttribute('style'); else e.setAttribute('style', s); } catch (e) {} }
            for (const { f, el } of errSnap) { try { if (el) el.textContent = String(f.errorText || ''); } catch (e) {} }
            const targetIds = [];
            for (const f of fields) if (f.errorDomId && String(f.errorText || '').trim()) targetIds.push(f.errorDomId);
            let successDomId = null;
            if (okEl) { successDomId = ixId(okEl); targetIds.push(successDomId); }
            // 同容器里的「清空/重置/重填」按钮（b1 #clear）：清空字段值 + 隐藏错误/成功
            const clearBtns = [...box.querySelectorAll('button,input[type="button"],[role="button"]')].filter(b2 => b2 !== btn && ixVisible(b2) && /^(清空|重置|重填|重新)/.test(String(b2.textContent || b2.value || '').replace(/\s+/g, ' ').trim()));
            const resetBtnIds = clearBtns.map(b2 => ixId(b2));
            if (targetIds.length) {
              ixInteractions.push({ kind: 'form', event: 'click', triggerId: ixId(btn), targetIds: targetIds.slice(), successDomId,
                submitDomId: ixId(btn), formDomId: box.id ? ixId(box) : null, successInsideForm: !!(okEl && box.contains(okEl)),
                fields: fields.map(f => ({ ...f })), resetBtnIds, initiallyHidden: true });
            }
            break;
          }
        }
      } catch (e) {
        ixSkipped.push({ kind: 'form', reason: `伪表单识别失败: ${String((e && e.message) || e)}` });
      }

      } catch (e) {
        ixSkipped.push({ kind: 'form', reason: `表单校验识别失败: ${String((e && e.message) || e)}` });
      }


      // (c3b) 弹窗关闭复位与弹窗内遮罩（M4b，仅 11 + nativeWidgets.forms）：给 modal / modal-close
      // 交互补上控件初始态与遮罩关闭动作。复位动作在 Node 侧按控件类型生成（set-text / set-check /
      // set-option）；文本框/勾选/下拉才有原生复位动作，多行文本（TextArea）ix-actions 的 set-text 不支持 → 如实 warning。
      if (typeof window !== 'undefined' && window.__ZI_FORMS__) try {
        const zfIsMask = el => {
          if (!el || el.nodeType !== 1) return false;
          if (el.hasAttribute && (el.hasAttribute('data-modal-mask') || el.hasAttribute('data-modal-close'))) return true;
          const nm = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
          return /(^|[\s_-])(mask|backdrop|scrim|遮罩)([\s_-]|$)/i.test(` ${nm} `);
        };
        const zfSeenMask = new Set();
        const zfModalIxs = ixInteractions.filter(i => i.kind === 'modal');
        for (const item of zfModalIxs) {
          const dialogEl = document.getElementById(item.targetIds[0]);
          if (!dialogEl) continue;
          if (!item.resets) {
            const resets = [];
            for (const el of dialogEl.querySelectorAll('input,textarea,select')) {
              const tag = String(el.tagName || '').toLowerCase();
              const t = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : tag;
              if (['hidden', 'submit', 'button', 'reset', 'image', 'file'].includes(t) || el.disabled) continue;
              const kind = tag === 'select' ? 'combobox' : (t === 'checkbox' ? 'checkbox' : t === 'radio' ? 'radio' : 'input');
              const wrapLbl = (kind === 'checkbox' || kind === 'radio') && el.closest('label') && !el.getAttribute('for') ? el.closest('label') : null;
              const rid = ixId(wrapLbl || el);
              const r = { domId: rid, kind, type: t, value: '', checked: false };
              if (kind === 'checkbox' || kind === 'radio') r.checked = !!el.checked;
              else if (kind === 'combobox') {
                const o = el.options && el.options[el.selectedIndex];
                r.value = o ? String(o.textContent || '').trim() : '';
              } else r.value = String(el.value || '');
              if (tag === 'textarea') r.multiline = true;
              resets.push(r);
            }
            item.resets = resets;
          }
          for (const el of dialogEl.querySelectorAll('*')) {
            if (!zfIsMask(el)) continue;
            const mid = ixId(el);
            const key = mid + '|' + item.targetIds.join(',');
            if (zfSeenMask.has(key)) continue;
            zfSeenMask.add(key);
            // 现有 modal 增强（zm）可能已把同一遮罩加为关闭入口：复用，避免同一按钮重复动作
            if (ixInteractions.some(i => i.kind === 'modal-close' && i.triggerId === mid
              && (i.targetIds || []).join(',') === item.targetIds.join(','))) continue;
            ixInteractions.push({ kind: 'modal-close', event: 'click', mode: 'hide', triggerId: mid, targetIds: item.targetIds.slice(), initiallyHidden: false, source: 'mask', resets: item.resets });
          }
        }
        for (const item of ixInteractions.filter(i => i.kind === 'modal-close' && !i.resets)) {
          const owner = zfModalIxs.find(m => m.targetIds[0] === item.targetIds[0]);
          if (owner && owner.resets) item.resets = owner.resets;
        }
      } catch (e) {
        ixSkipped.push({ kind: 'modal', reason: `弹窗复位/遮罩识别失败: ${String((e && e.message) || e)}` });
      }

      // (d) :hover 触发的下拉菜单：读样式表里含 :hover 且声明 display 非 none 的规则
      const hoverRules = [];
      const collectRules = (list, depth) => {
        if (!list || depth > 2) return;
        for (const rule of [...list]) {
          if (rule.selectorText && rule.style && /:hover/.test(rule.selectorText)) {
            const disp = (rule.style.display || '').trim();
            if (disp && disp !== 'none') hoverRules.push(rule.selectorText);
          }
          if (rule.cssRules) collectRules(rule.cssRules, depth + 1);
        }
      };
      for (const sheet of [...document.styleSheets]) {
        try { collectRules(sheet.cssRules, 0); } catch (e) { /* 跨域样式表读不到，跳过 */ }
      }
      const hoverSeen = new Set();
      for (const selectorText of hoverRules) {
        for (const sel of selectorText.split(',')) {
          const cut = sel.split(':hover');
          if (cut.length !== 2) continue;
          const triggerSel = cut[0].trim();
          const rightRaw = cut[1].trim();
          if (!triggerSel || triggerSel.startsWith(':') || !rightRaw) continue;
          const relMatch = rightRaw.match(/^([>+~])\s*(.*)$/) || rightRaw.match(/^(.+)$/);
          const rel = relMatch && /[>+~]/.test(relMatch[1] || '') ? relMatch[1] : ' ';
          const targetSel = (relMatch && /[>+~]/.test(relMatch[1] || '') ? relMatch[2] : relMatch[1] || '').trim();
          let triggers = [];
          try { triggers = [...document.querySelectorAll(triggerSel)]; } catch (e) { continue; }
          for (const trigger of triggers.slice(0, 24)) {
            if (trigger.closest('details') && trigger.tagName === 'SUMMARY') continue;
            const cands = [];
            if (targetSel) {
              try {
                if (rel === ' ' || rel === '>') cands.push(...trigger.querySelectorAll(targetSel));
                else cands.push(...[...(trigger.parentElement ? trigger.parentElement.children : [])].filter(sib => sib !== trigger && sib.matches && sib.matches(targetSel)));
              } catch (e) { continue; }
            } else {
              cands.push(...trigger.querySelectorAll('ul,ol,div,nav,section'));
            }
            const target = cands.find(el => el !== trigger && !ixVisible(el) && el.getBoundingClientRect !== undefined);
            if (!target) continue;
            // 悬停展开菜单恢复为显式 mouseover/mouseout 交互（目标元件在产物中有稳定 id）。
            const key = trigger.id || (trigger.tagName + ':' + (trigger.textContent || '').trim().slice(0, 12));
            if (hoverSeen.has(key)) continue;
            hoverSeen.add(key);
            ixInteractions.push({
              kind: 'hover', event: 'mouseover', mode: 'hover',
              triggerId: ixId(trigger), targetIds: [ixId(target)],
              initiallyHidden: true,
            });
          }
        }
      }
    } catch (e) {
      ixSkipped.push({ kind: 'exception', reason: String((e && e.message) || e) });
    }

    // 把初始隐藏的交互目标临时显示出来（细节见上）
    try {
      for (const [, entries] of tabGroups) {
        const activeEntry = entries.find(e => e._active === true)
          || entries.find(e => e._active === undefined && e.btn.getAttribute('aria-expanded') === 'true');
        const anchorPanel = (activeEntry && activeEntry.panels.find(p => ixVisible(p))) || entries[0].panels.find(p => ixVisible(p));
        for (const e of entries) {
          if (e === activeEntry) continue;
          if (e._active === undefined && e.btn.getAttribute('aria-expanded') === 'true') continue;
          for (const p of e.panels) ixStackPanel(p, anchorPanel);
        }
      }
    } catch (e) {}
    // 交互目标、表单错误/成功块不再提前 ixShow 让它们参与整页布局（那会把卡片/页面按展开态撑高，
    // 折叠态出现大块空白，按钮文案也变成展开态——u3/u5/u6/u7 复测发现）。改为交给 walk 的隐藏块分支：
    // 原状态量布局 → 临时显示量目标子树 → 立刻复原。这里记录必须纳入的交互目标（绕过菜单名/视图/表格过滤，
    // 与旧行为「先显示再采集」能采到的目标一致）。
    const ixMustInclude = new Set();
    try {
      for (const ix of ixInteractions) {
        for (const id of [...(ix.targetIds || []), ...(ix.hideTargetIds || []), ...(ix.successDomId ? [ix.successDomId] : [])]) {
          const el = id ? document.getElementById(id) : null;
          if (!el) continue;
          // 多视图页的「其他视图」由 detectViews 各自单独采集，不能当本页隐藏块重复纳入
          // （tabs 交互的目标就是这些 .view 面板；旧「先显示」循环也跳过 tabs，这里保持一致）。
          try {
            if (el.matches('.view,.views,.page,.pages,.screen,.page-view,[data-view],[data-page]')) continue;
            if (el.closest('.view,.views,.page,.pages,.screen,.page-view,[data-view],[data-page]')) continue;
          } catch (e) {}
          ixMustInclude.add(el);
        }
      }
    } catch (e) {}

    // 语义组名（R6 + M4a 语义布局最小版）：不新增组件类型，把语义写进 box 组的 name，
    // Axure 图层面板里可读；M4a 起关键区域命名更具体：
    //   卡片-<标题>（有可见边界、含标题 + 内容的容器）
    //   列表-<N>项（ul/ol 的 li≥3，或同 tag+class 的 ≥3 个同构重复项）
    //   导航-<组名>（nav，或全为链接/按钮的菜单项组）
    // 其余语义容器维持原来的「页头 1 / 主内容 1 / 表单 1」式命名（不抢既有测试/命名习惯）。
    // 重名由 semanticGroupName 去重：新式可读名加「 (2)」，旧式编号保持「 2」。
    const SEMANTIC_SEQ = Object.create(null);
    const SEMANTIC_EL_SET = new Set();   // 已识别为语义组的元素（未覆盖区域扫描用）
    const CARD_EL_SET = new Set();       // 已识别为卡片的元素（卡片内部的子块不重复成卡片）
    const cssText = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    const isOpaqueColor = c => !!c && c !== 'transparent' && !/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/.test(String(c));
    const visibleBox = x => { try { const r = x.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch (e) { return false; } };
    const hasVisibleBoundary = cs => {
      try {
        const bw = ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']
          .some(p => parseFloat(cs[p] || '0') > 0);
        const bc = isOpaqueColor(cs.borderTopColor) || isOpaqueColor(cs.borderRightColor)
          || isOpaqueColor(cs.borderBottomColor) || isOpaqueColor(cs.borderLeftColor);
        return (bw && bc) || isOpaqueColor(cs.backgroundColor) || (cs.boxShadow && cs.boxShadow !== 'none');
      } catch (e) { return false; }
    };
    // 语义化假控件识别记录（样式画出来的输入框/下拉/按钮/开关）：写进采集 summary 供审计，
    // 不进 RP/1 属性（白名单会拒绝未知字段），节点类型本身（input/combobox/checkbox/button）就是语义。
    const semanticWidgets = [];
    const semanticOf = el => {
      const tag = (el.tagName || '').toUpperCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (tag === 'NAV' || role === 'navigation') {
        let label = cssText(el.getAttribute('aria-label') || '').slice(0, 14);
        if (!label) {
          const first = el.querySelector('a,button,[role="menuitem"],[role="tab"]');
          label = cssText(first ? (first.innerText || first.textContent || '') : '').slice(0, 8);
        }
        return `导航-${label || '主导航'}`;
      }
      if (tag === 'ASIDE' || role === 'complementary') return '侧边栏';
      if (tag === 'MAIN' || role === 'main') return '主内容';
      if (tag === 'FOOTER' || role === 'contentinfo') return '页脚';
      if (tag === 'HEADER' || role === 'banner') {
        // 文章/区块内的 header（标题区）不是页头，不抢语义名
        if (!el.parentElement || el.parentElement === document.body) return '页头';
        if (el.closest('article,section,aside,main,form,nav')) return null;
        return '页头';
      }
      if (tag === 'FORM' || role === 'form' || role === 'search') return '表单';
      // nav 内部的 ul / 菜单项组已经被外层「导航-」组覆盖，不再重复成组
      if (el.closest && el.closest('nav,[role="navigation"]')) return null;
      // 列表：ul/ol 的 li ≥ 3
      if (tag === 'UL' || tag === 'OL' || role === 'list') {
        const liCount = [...el.children].filter(k => k.nodeType === 1 && k.tagName === 'LI').length;
        if (liCount >= 3) return `列表-${liCount}项`;
      }
      // 同构重复项组（div 等容器里 ≥3 个同 tag + 同 class、尺寸相近的子项）
      const kids = [...(el.children || [])].filter(k => k.nodeType === 1);
      if (kids.length >= 3) {
        const sig = k => `${k.tagName}|${typeof k.className === 'string' ? k.className.trim().split(/\s+/).filter(Boolean).sort().join('.') : ''}`;
        const firstSig = sig(kids[0]);
        if (kids.every(k => sig(k) === firstSig)) {
          const r0 = kids[0].getBoundingClientRect();
          const rEl = el.getBoundingClientRect();
          const sizesOk = r0.width > 0 && r0.height > 0 && kids.every(k => {
            const r = k.getBoundingClientRect();
            return Math.abs(r.width - r0.width) <= Math.max(6, r0.width * 0.35)
              && Math.abs(r.height - r0.height) <= Math.max(6, r0.height * 0.5);
          });
          if (sizesOk && rEl.width >= 120) {
            const menuItems = kids.every(k => /^(A|BUTTON)$/.test(k.tagName) || /^(menuitem|tab)$/.test((k.getAttribute('role') || '').toLowerCase()));
            const meta = `${el.className || ''} ${el.id || ''} ${el.getAttribute('role') || ''}`;
            if (menuItems && (el.closest('header,[role="banner"]') || /menu|nav|tab|breadcrumb|pager/i.test(meta))) {
              let label = cssText(el.getAttribute('aria-label') || '').slice(0, 14);
              if (!label) label = cssText((kids[0].innerText || kids[0].textContent || '')).slice(0, 8);
              return `导航-${label || '菜单组'}`;
            }
            // 通用无 class 的 div 先要求 class 非空（降低把布局栅格误判为列表的概率）
            if (/\|.+/.test(firstSig)) return `列表-${kids.length}项`;
          }
        }
      }
      // 卡片：有可见边界 + 标题元素 + 至少一个内容元素（描述/链接/按钮/图片…）
      if (/^(DIV|SECTION|ARTICLE|LI)$/.test(tag)) {
        let nested = false;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (CARD_EL_SET.has(p)) { nested = true; break; }
        if (!nested) {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          const shown = r.width >= 140 && r.height >= 48 && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
          if (shown && hasVisibleBoundary(cs)) {
            const titleEl = el.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"],[class*="card-title"],[class*="cardTitle"],[class*="title"]');
            const title = titleEl ? cssText(titleEl.innerText || titleEl.textContent || '').slice(0, 14) : '';
            if (title) {
              const hasContent = [...el.querySelectorAll('p,span,a,button,img,svg,li,dd,dt,[class*="desc"],[class*="body"]')]
                .some(x => x !== titleEl && !titleEl.contains(x) && visibleBox(x));
              if (hasContent) {
                CARD_EL_SET.add(el);
                return `卡片-${title}`;
              }
            }
          }
        }
      }
      return null;
    };
    const semanticGroupName = el => {
      // 页脚常见形态是只有一段纯文本，walk 在 onlyInlineChildren 分支就把它合成文本叶，
      // 走不到语义容器路径（rp-read 里表现为一个裸文本，不产出「页脚」组）；含元素子节点的
      // 页脚（图标 + 链接等）会正常命中下面的语义判定。
      if (!el || !el.children || el.children.length < 1) return null;
      const sem = semanticOf(el);
      if (!sem) return null;
      SEMANTIC_EL_SET.add(el);
      SEMANTIC_SEQ[sem] = (SEMANTIC_SEQ[sem] || 0) + 1;
      const n = SEMANTIC_SEQ[sem];
      if (sem.includes('-')) return n > 1 ? `${sem} (${n})` : sem;
      return `${sem} ${n}`;
    };

    // ── 初始隐藏内容入稿（run2-hidden）────────────────────────────────
    // walk 以前遇到 display:none/visibility:hidden/opacity:0 直接跳过，隐藏块里的文字/控件整块丢失。
    // 这里在 walk 外层加一层：对有内容的隐藏块「临时显示 → 量完子树 → 立刻复原」，
    // 量完把整棵子树标成 hidden，由 Node 侧写成初始隐藏的 Axure 元件（等价 hidden=true）。
    // 只改 inline style / hidden / aria-hidden，原值完整保存并在 finally 还原，不改 class、不触发页面脚本。
    // 已被交互采集临时显示（data-zi-ixshow）或本身就是交互目标（targetIds）的隐藏块不重复采集。
    const MAX_HIDDEN_BLOCKS = 48;
    const hiddenIncludedEls = new Set();
    const hiddenIncludedInfo = [];
    const ixTargetDomIds = new Set();
    try {
      for (const ix of ixInteractions) {
        for (const id of (ix && ix.targetIds) || []) ixTargetDomIds.add(String(id));
      }
    } catch (e) {}
    // 隐藏元素的「展示态 display」推断：先看样式表里对当前 tag/id/class 的非 none display 声明
    // （典型 .mask{display:flex} + .hidden{display:none!important}），找不到再按 block 兜底。
    const hiddenRevealDisplay = (el) => {
      try {
        const tag = el.tagName.toLowerCase();
        const id = el.id || '';
        const classes = new Set([...el.classList]);
        let partial = null;
        for (const sheet of document.styleSheets) {
          let rules;
          try { rules = sheet.cssRules; } catch (e) { continue; }
          for (const rule of rules || []) {
            if (!rule || !rule.selectorText || !rule.style) continue;
            const d = rule.style.display;
            if (!d || d === 'none') continue;
            for (const rawSel of String(rule.selectorText).split(',')) {
              let sel = rawSel.trim();
              if (!sel || /:(hover|focus|active|visited|checked|disabled|first-child|last-child|nth-|not\(|before|after|placeholder)/i.test(sel)) continue;
              sel = sel.split(/[\s>+~]+/).pop().replace(/::?[\w-]+(\([^)]*\))?/g, '');
              if (!sel) continue;
              const reqIds = [...sel.matchAll(/#([\w-]+)/g)].map(m => m[1]);
              const reqCls = [...sel.matchAll(/\.([\w-]+)/g)].map(m => m[1]);
              const reqTag = (/^([a-zA-Z][\w-]*)/.exec(sel) || [])[1];
              if (reqTag && reqTag.toLowerCase() !== tag) continue;
              if (!reqIds.length && !reqCls.length && !reqTag) continue;
              const idOk = reqIds.every(x => x === id);
              const clsOk = reqCls.length && reqCls.every(c => classes.has(c));
              if (idOk && clsOk && (reqIds.length || reqCls.length || reqTag)) return d;
              if (!partial && ((id && reqIds.includes(id)) || reqCls.some(c => classes.has(c)))) partial = d;
            }
          }
        }
        return partial || 'block';
      } catch (e) { return 'block'; }
    };
    const hiddenReveal = (el) => {
      const saved = {
        style: el.getAttribute('style'),
        hiddenAttr: el.hasAttribute('hidden'),
        ariaHidden: el.getAttribute('aria-hidden'),
        tmpAttr: el.getAttribute('data-zi-hidden-tmp'),
      };
      try {
        if (saved.hiddenAttr) el.removeAttribute('hidden');
        if (saved.ariaHidden === 'true') el.removeAttribute('aria-hidden');
        // 先移除造成隐藏的 inline 声明，让 class 上的展示态 display 生效（例如 style="display:none" + .modal{display:flex}）
        try {
          const st = el.style;
          if (st.display === 'none') st.removeProperty('display');
          if (st.visibility === 'hidden' || st.visibility === 'collapse') st.removeProperty('visibility');
          if (st.opacity === '0') st.removeProperty('opacity');
          // 过渡/动画：.detail{opacity:0;transition:opacity .18s} 这类弹窗，刚把 opacity 改 1 时
          // getComputedStyle 仍读到过渡起点的 0（u4 订单详情走不进 walkNode）。量测期间先禁掉过渡。
          st.setProperty('transition', 'none', 'important');
          st.setProperty('animation', 'none', 'important');
        } catch (e) {}
        let cs = getComputedStyle(el);
        if (cs.display === 'none') el.style.setProperty('display', hiddenRevealDisplay(el) || 'block', 'important');
        cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.visibility === 'collapse') el.style.setProperty('visibility', 'visible', 'important');
        if (parseFloat(cs.opacity || '1') === 0) el.style.setProperty('opacity', '1', 'important');
        el.setAttribute('data-zi-hidden-tmp', '1');
      } catch (e) {}
      return () => {
        try {
          if (saved.style == null) el.removeAttribute('style'); else el.setAttribute('style', saved.style);
          if (saved.hiddenAttr) el.setAttribute('hidden', ''); else el.removeAttribute('hidden');
          if (saved.ariaHidden == null) el.removeAttribute('aria-hidden'); else el.setAttribute('aria-hidden', saved.ariaHidden);
          if (saved.tmpAttr == null) el.removeAttribute('data-zi-hidden-tmp'); else el.setAttribute('data-zi-hidden-tmp', saved.tmpAttr);
        } catch (e) {}
      };
    };
    // 整棵隐藏子树都标 hidden（防单子容器塌陷丢 hidden 标记）。
    // 会被物化层删/改名的节点已在上游排除：隐藏容器里的表格不做中继器物化（见 collectNativeTable），
    // 表格内部的隐藏行交给表格模型（walk 不再逐格收录）。
    const markHiddenDeep = (node) => {
      if (!node) return;
      if (Array.isArray(node)) { for (const n of node) markHiddenDeep(n); return; }
      if (typeof node !== 'object') return;
      if (node.kind || node.type) node.hidden = true;
      if (Array.isArray(node.children)) for (const c of node.children) markHiddenDeep(c);
    };
    const walkNode = async (el, depth) => {
      if (!el || depth > 40 || count >= MAX_NODES) return null;
      const tag = (el.tagName || '').toUpperCase();
      if (SKIP.has(tag)) return null;
      if (el.hasAttribute && el.hasAttribute('data-zi-chart')) {
        try {
          const info = JSON.parse(el.getAttribute('data-zi-chart') || '{}');
          const rc = el.getBoundingClientRect();
          count++;
          return {
            domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null, tag, kind: 'box',
            absX: snapHalf(rc.left + sx), absY: snapHalf(rc.top + sy),
            w: Math.max(1, Math.round(rc.width)), h: Math.max(1, Math.round(rc.height)),
            children: [
              ...(info.bars || []).map(b => ({
                kind: 'box',
                absX: Math.round(b.x + sx), absY: Math.round(b.y + sy),
                w: Math.max(1, Math.round(b.w)), h: Math.max(1, Math.round(b.h)),
                fill: toHex(b.fill) || '#4C7FE0',
              })),
              ...(info.segs || []).map(sg => ({
                kind: 'box',
                absX: Math.round(sg.x + sx), absY: Math.round(sg.y + sy),
                w: Math.max(1, Math.round(sg.w)), h: Math.max(1, Math.round(sg.h)),
                fill: toHex(sg.fill) || '#4C7FE0',
                rotation: Math.round(sg.rotate * 100) / 100,
              })),
              ...(info.axisLabels || []).map(lb => ({
                kind: 'label', text: lb.text,
                absX: Math.round(lb.x + sx), absY: Math.round(lb.y + sy),
                w: Math.max(8, Math.round(Number(lb.tw) > 0 ? Number(lb.tw) : String(lb.text).length * lb.size * 0.7)),
                h: Math.round(lb.size * 1.5),
                color: '#8FA3BD', fontSize: lb.size, textAlign: lb.align,
              })),
            ],
          };
        } catch (e) {}
      }
      if (tag === 'CANVAS') {
        if (typeof window !== 'undefined') window.__canvasSeen = (window.__canvasSeen||0)+1;
        // 图表优先：若能拿到 ECharts 数据，重建成可编辑的折线/柱形段
        try {
          const zi = el.dataset && el.dataset.__zi;
          const info = zi !== undefined && window.__zisegs ? window.__zisegs[zi] : null;
          if (info && ((info.segs && info.segs.length) || (info.bars && info.bars.length))) {
            const rc = el.getBoundingClientRect();
            count++;
            return {
              domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null, tag, kind: 'box',
              absX: snapHalf(rc.left + sx), absY: snapHalf(rc.top + sy),
              w: Math.max(1, Math.round(rc.width)), h: Math.max(1, Math.round(rc.height)),
              children: [
                ...(info.bars || []).map(b => ({
                  kind: 'box',
                  absX: Math.round(b.x + sx), absY: Math.round(b.y + sy),
                  w: Math.max(1, Math.round(b.w)), h: Math.max(1, Math.round(b.h)),
                  fill: toHex(b.fill) || '#4C7FE0',
                })),
                ...(info.segs || []).map(sg => ({
                  kind: 'box',
                  absX: Math.round(sg.x + sx), absY: Math.round(sg.y + sy),
                  w: Math.max(1, Math.round(sg.w)), h: Math.max(1, Math.round(sg.h)),
                  fill: toHex(sg.fill) || '#4C7FE0',
                  rotation: Math.round(sg.rotate * 100) / 100,
                })),
                ...(info.axisLabels || []).map(lb => ({
                  kind: 'label', text: lb.text,
                  absX: Math.round(lb.x + sx), absY: Math.round(lb.y + sy),
                  w: Math.max(8, Math.round(Number(lb.tw) > 0 ? Number(lb.tw) : String(lb.text).length * lb.size * 0.7)),
                  h: Math.round(lb.size * 1.5),
                  color: lb.color || '#8FA3BD', fontSize: lb.size, textAlign: lb.align,
                  ...(lb.weight ? { fontWeight: lb.weight } : {}),
                })),
              ],
            };
          }
        } catch (e) {}
        try {
          const r0 = el.getBoundingClientRect();
          const cw = Math.max(1, el.width || Math.round(r0.width));
          const ch = Math.max(1, el.height || Math.round(r0.height));
          const off = document.createElement('canvas');
          off.width = cw; off.height = ch;
          off.getContext('2d').drawImage(el, 0, 0, cw, ch);
          count++;
          return {
            domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null, tag, kind: 'image',
            absX: snapHalf(r0.left + sx), absY: snapHalf(r0.top + sy),
            w: Math.max(2, Math.round(r0.width)), h: Math.max(2, Math.round(r0.height)),
            dataUrl: off.toDataURL('image/png'), alt: 'CANVAS_HIT',
          };
        } catch (e) {
          return null;
        }
      }
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return null;
      const textAttrs = textStyleAttrs(cs);
      const { maxLines: _unusedMaxLines, ...textAttrsNoClamp } = textAttrs;
      let rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return null;
      // 表格：TABLE/TR/TD/TH 的边界全部走 tableGeom —— 同一列所有单元格共用一条列界，
      // 相邻格首尾相接不重叠；colspan/rowspan 的宽高就是所跨列宽和/行高和。
      // 行高仍以 <tr> 实测为准（同一行各格上下边框/内边距常差 1px），但统一到同一行界。
      let tableRect = null;
      let groupName = null;
      if (tag === 'TABLE' || tag === 'TR' || tag === 'TD' || tag === 'TH') {
        const tableEl = tag === 'TABLE' ? el : el.closest('table');
        const geom = tableEl ? tableGeom(tableEl) : null;
        if (geom) {
          if (tag === 'TABLE') {
            groupName = `表格 ${++tableSeq}`;
            tableRect = geom.table;
            if (typeof window !== 'undefined' && window.__ZI_NATIVE_TABLES__) collectNativeTable(el, geom, groupName);
          } else if (tag === 'TR') {
            const r = el.rowIndex;
            if (r >= 0 && r < geom.rowCount) {
              groupName = geom.headerRows[r] ? `表头行 ${++tableRowSeq}` : `表格行 ${++tableRowSeq}`;
              tableRect = {
                left: geom.colEdge[0], top: geom.rowEdge[r],
                width: geom.colEdge[geom.cols] - geom.colEdge[0],
                height: geom.rowEdge[r + 1] - geom.rowEdge[r],
              };
            }
          } else {
            const gc = geom.byCell.get(el);
            if (gc) {
              tableRect = {
                left: geom.colEdge[gc.c], top: geom.rowEdge[gc.r],
                width: geom.colEdge[gc.c + gc.cs] - geom.colEdge[gc.c],
                height: geom.rowEdge[gc.r + gc.rs] - geom.rowEdge[gc.r],
              };
            }
          }
        }
      }

      count++;
      let absX, absY, w, h;
      if (tableRect) {
        absX = tableRect.left;
        absY = tableRect.top;
        w = Math.max(2, tableRect.width);
        h = Math.max(2, tableRect.height);
      } else {
        absX = snapHalf(rect.left + sx);
        absY = snapHalf(rect.top + sy);
        // sticky/fixed（页头、底部 Tab、悬浮按钮）一律按首屏视口内的初始静态位置还原：
        // 不再把 fixed 底栏/悬浮按钮整体平移到整页底部（用户要看到首屏位置；滚动固定行为
        // 由 warning 如实告知）。回顶由 warmup + 采集前强制回顶保证 scrollY=0。
        w = Math.max(2, snapHalf(rect.width));
        h = Math.max(2, snapHalf(rect.height));
      }

      // CSS transform 旋转 → Axure 原生旋转（DOA 50）：getBoundingClientRect 给的是旋转后的
      // 包围盒，必须还原成未旋转盒子（offsetWidth/offsetHeight）+ 中心点 + 角度；
      // scale/斜切原生表达不了 → 用包围盒近似 + warning（不静默）。
      let cssRotation;
      try {
        const tfRaw = cs.transform;
        const mm = tfRaw && tfRaw !== 'none' ? tfRaw.match(/matrix\(([^)]+)\)/) : null;
        if (mm && !tableRect) {
          const m6 = mm[1].split(',').map(Number);
          const ang = Math.round(Math.atan2(m6[1], m6[0]) * 1800 / Math.PI) / 10;
          const sxScale = Math.hypot(m6[0], m6[1]), syScale = Math.hypot(m6[2], m6[3]);
          if (Math.abs(sxScale - 1) < 0.02 && Math.abs(syScale - 1) < 0.02 && Math.abs(ang) > 0.1) {
            cssRotation = ang;
            const ow = Math.max(2, el.offsetWidth || w), oh = Math.max(2, el.offsetHeight || h);
            absX = snapHalf(rect.left + rect.width / 2 - ow / 2 + sx);
            absY = snapHalf(rect.top + rect.height / 2 - oh / 2 + sy);
            w = Math.max(2, Math.round(ow)); h = Math.max(2, Math.round(oh));
          } else if (Math.abs(sxScale - 1) >= 0.02 || Math.abs(syScale - 1) >= 0.02) {
            noteStyleFallback('transform-scale', el);
          }
        }
      } catch (e) {}

      // 渐变文字（background-clip:text）的背景渐变属于字形，不是形状底色：不进 gradient 分支，
      // 否则导出成一个无字形的纯渐变矩形（压在文字上）。文字颜色改走 textColorOf（渐变首色）。
      const gradText = isGradientText(cs);
      const bgImg = !gradText && cs.backgroundImage && cs.backgroundImage !== 'none' && cs.backgroundImage.includes('gradient')
        ? cs.backgroundImage
        : null;
      // 大面积渐变元素本身就是背景层（已单独截图垫底），fill 置空让截图透出来
      const vpArea = Math.max(1, (window.__ziVpW || 1280) * (window.__ziVpH || 900));
      const isBgLayer = !!bgImg && (rect.width * rect.height) >= vpArea * 0.6;
      // 线性/径向渐变走 Axure 原生渐变填充；conic/repeating 原生表达不了 → 纯色首色兜底 + warning
      const gradient = normGradient(bgImg, rect.width, rect.height);
      if (bgImg && !gradient) {
        const kind = /conic-gradient/i.test(bgImg) ? 'conic-gradient' : (/repeating-/i.test(bgImg) ? 'repeating-gradient' : 'gradient-unsupported');
        noteStyleFallback(kind, el, { css: String(bgImg).slice(0, 70) });
      }
      const fill = isBgLayer ? undefined : (gradient ? toHex(cs.backgroundColor) : (bgImg || toHex(cs.backgroundColor)));
      const radius = parseRadius(cs);
      const cornerRadii = parseCornerRadii(cs);
      const borders = extractBorders(cs);
      if (cornerRadii) noteStyleFallback('corner-radii', el, { radii: cornerRadii.join(' ') });
      if (borders.borderDetail) {
        const dashed = borders.borderDetail.some(s => s.style && s.style !== 'solid');
        noteStyleFallback(dashed ? 'border-style' : 'border-sides', el, { sides: borders.borderDetail.length });
      }
      const shadow = cs.boxShadow && cs.boxShadow !== 'none' ? cs.boxShadow : undefined;
      const shadows = parseBoxShadow(cs.boxShadow);
      if (Array.isArray(shadows) && shadows.length > 1) noteStyleFallback('multi-shadow', el, { count: shadows.length });
      // 元素级背景图（url()）：按 background-size/position/repeat 画成位图，作为底层子图片节点
      const bgUrl = /url\(/i.test(String(cs.backgroundImage || '')) ? await bgImageToDataUrl(el, cs, w, h) : null;
      if (/url\(/i.test(String(cs.backgroundImage || '')) && !bgUrl) noteStyleFallback('background-image', el);
      const opacity = parseFloat(cs.opacity) < 0.99 ? Number(parseFloat(cs.opacity).toFixed(2)) : undefined;
      const zRaw = cs.zIndex;
      const zNum = zRaw && zRaw !== 'auto' ? Number(zRaw) : NaN;
      const zVal = Number.isFinite(zNum) && cs.position !== 'static' ? zNum : undefined;
      const color = textColorOf(cs);
      const fontSize = Math.max(10, roundFontSize(parseFloat(cs.fontSize) || 14));
      const rawWeight = parseInt(cs.fontWeight, 10);
      const fontWeight = Number.isFinite(rawWeight) ? rawWeight : 400;
      const rawLh = parseFloat(cs.lineHeight);
      // 行高保留 0.1 精度：浏览器给的多是 21.5、24.5 这类值，取整会让整段文字累积错位
      const lineHeight = Number.isFinite(rawLh) && rawLh > 0 ? Math.round(rawLh * 10) / 10 : undefined;
      const textAlign = ['center', 'right', 'left'].includes(cs.textAlign) ? cs.textAlign : undefined;
      // 完整 CSS 候选链（含 -apple-system/system-ui/ui-monospace 等别名与后备字体）交给服务端解析；
      // 写入 Axure 前由 layout.fontresolver 解析成本机真实字体族名。
      const fontFamily = (cs.fontFamily || '').trim() || undefined;

      // canvas 无法提取结构，整块截图后当图片贴入，避免出现空白区
      if (tag === 'CANVAS') {
        const dataUrl = await (async () => {
          try {
            const cw = Math.max(1, el.width || w);
            const ch = Math.max(1, el.height || h);
            const off = document.createElement('canvas');
            off.width = cw; off.height = ch;
            off.getContext('2d').drawImage(el, 0, 0, cw, ch);
            return off.toDataURL('image/png');
          } catch { return null; }
        })();
        if (dataUrl) {
          return {
            domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null, tag, absX, absY, w, h,
            kind: 'image', dataUrl, alt: 'CANVAS_HIT',
            ...(radius !== undefined ? { radius } : {}),
          };
        }
      }

      // 源页 position:fixed → 记录「固定到浏览器」pin（轴向对齐 + 边距）。
      // 真值样本：DynamicPanel pin 字段 horizontal/vertical-pin-alignment 0 左/上（margin=left/top）；
      // 1 中、2 右/下 按 Axure 通用约定；margin 为到所贴边的距离（px）。
      let fixedPin;
      try {
        if (cs.position === 'fixed' && !tableRect) {
          const vw0 = window.innerWidth || 0, vh0 = window.innerHeight || 0;
          if (vw0 > 0 && vh0 > 0) {
            const ld = rect.left, rd = vw0 - rect.right, td = rect.top, bd = vh0 - rect.bottom;
            let h, hm, v, vm;
            if (ld <= 4) { h = 0; hm = Math.round(ld); }
            else if (rd <= 4) { h = 2; hm = Math.round(rd); }
            else { h = 1; hm = 0; } // 不贴边（如 left:50%+translateX(-50%)）→ 横向居中
            if (td <= 4) { v = 0; vm = Math.round(td); }
            else if (cs.bottom && cs.bottom !== 'auto' && bd >= -2) { v = 2; vm = Math.round(Math.max(0, bd)); } // bottom: 104px 这类不贴底边也要按 bottom 固定
            else { v = 1; vm = 0; }
            fixedPin = { h, v, hm: Math.max(0, hm), vm: Math.max(0, vm) };
          }
        }
      } catch (e) {}
      const base = {
        domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null,
        tag,
        absX,
        absY,
        w,
        h,
        ...(fixedPin ? { fixed: fixedPin } : {}),
        ...(groupName ? { tableGroup: true, name: groupName } : {}),
        ...(fill ? { fill } : {}),
        ...(radius !== undefined ? { radius } : {}),
        ...(cornerRadii ? { cornerRadii } : {}),
        ...borders,
        ...(shadow ? { shadow } : {}),
        ...(shadows ? { shadows } : {}),
        ...(gradient ? { gradient } : {}),
        ...(opacity !== undefined ? { opacity } : {}),
        ...(cssRotation !== undefined ? { rotation: cssRotation } : {}),
        ...(zVal !== undefined ? { z: zVal } : {}),
        ...(bgUrl ? { elementBg: bgUrl } : {}),
      };

      // 纯图标 → 图片：image 类型不接受填充/圆角/描边这些盒子属性，带上会编译失败
      const iconNode = (dataUrl, ow, oh) => ({
        domId: base.domId, nav: base.nav || null, tag: base.tag,
        absX: snapHalf(base.absX + (base.w - (ow ?? base.w)) / 2),
        absY: snapHalf(base.absY + (base.h - (oh ?? base.h)) / 2),
        w: ow ?? base.w, h: oh ?? base.h,
        kind: 'image', dataUrl, alt: 'emoji-icon',
      });

      if (tag === 'HR') {
        return { ...base, kind: 'divider', color: borders.stroke || fill || '#CBD5E1' };
      }
      if (tag === 'IMG') {
        const rawFit = getComputedStyle(el).objectFit;
        const imgFit = ['cover', 'contain', 'fill', 'none', 'scale-down'].includes(rawFit) ? rawFit : undefined;
        const dataUrl = await imgToDataUrl(el, imgFit);
        return { ...base, kind: 'image', dataUrl, alt: el.alt || '', ...(imgFit ? { fit: imgFit } : {}) };
      }
      if (tag === 'SVG') {
        // SVG 里的 <text> 是绝对定位的浮动标注：原页同一行两个线路标签可能本身就贴在一起/重叠，
        // 转换后按同一行、水平重叠最小位移右移后者，避免预览与 Axure 里两行字叠在一起。
        const deoverlapSvgLabels = (nodes, gap = 2) => {
          if (!Array.isArray(nodes) || nodes.length < 2) return nodes;
          for (let pass = 0; pass < 6; pass++) {
            let moved = false;
            const order = nodes.map((_, i) => i).sort((ia, ib) => (nodes[ia].absX ?? nodes[ia].x ?? 0) - (nodes[ib].absX ?? nodes[ib].x ?? 0));
            for (let ai = 0; ai < order.length; ai++) {
              for (let bi = ai + 1; bi < order.length; bi++) {
                const a = nodes[order[ai]], b = nodes[order[bi]];
                if (!a || !b) continue;
                const oy = Math.min((a.absY ?? 0) + a.h, (b.absY ?? 0) + b.h) - Math.max(a.absY ?? 0, b.absY ?? 0);
                if (oy <= 0) continue;
                const ox = Math.min((a.absX ?? 0) + a.w, (b.absX ?? 0) + b.w) - Math.max(a.absX ?? 0, b.absX ?? 0);
                if (ox <= 0) continue;
                const dx = ox + gap;
                b.absX = Math.round(((b.absX ?? 0) + dx) * 2) / 2;
                if (typeof b.x === 'number') b.x = Math.round((b.x + dx) * 2) / 2;
                moved = true;
              }
            }
            if (!moved) break;
          }
          return nodes;
        };
        // 默认只直通图表级 SVG（尺寸门槛在 svgToPaths 里）；图标要显式开 ICON_VECTOR 才转路径
        // R2v：stroke-dasharray 不再让整张图退回位图 —— 虚线元素在 Node 侧按真实长度切成
        // 实心短段再轮廓化（见 vector-paths.mjs 的 outlineStrokeSubpaths），
        // 这样「一条虚线折线」不会拖累同一张图里所有实心图形变成位图。
        const vec = svgToPaths(el) || (window.__ICON_VECTOR__ ? svgToPaths(el, { icon: true }) : null);
        if (vec) {
          // 图标少色分组（≤2 色，见 svgToPaths）：每组单独一个 vector，各自带自己的填充/描边；
          // 按色分组（图表 R2 多色拆分 / 图标 R5 ≤2 色）：每组一个 vector，各自带自己的填充/描边；
          // 单形状只能吃一种颜色，硬合会让双色图标/饼图变成单色块。
          if (Array.isArray(vec.groups) && vec.groups.length > 1) {
            const gBase = { ...base };
            delete gBase.fill;
            delete gBase.stroke;
            delete gBase.strokeWidth;
            const gNodes = vec.groups.filter(g => g.paths.length).map(g => ({
              ...gBase, kind: 'vector', w: vec.w, h: vec.h, vbW: vec.vbW, vbH: vec.vbH,
              paths: g.paths,
              ...(g.fill ? { fill: g.fill } : {}),
              ...(g.stroke ? { stroke: g.stroke, strokeWidth: g.sw } : {}),
            }));
            const tNodes = [];
            for (const t of el.querySelectorAll('text')) {
              const txt = (t.textContent || '').trim();
              if (!txt) continue;
              const tb = t.getBoundingClientRect();
              if (tb.width < 1 || tb.height < 1) continue;
              const tcs = getComputedStyle(t);
              const tf0 = Math.round(parseFloat(tcs.fontSize) || 12);
              tNodes.push({
                domId: null, nav: null, tag: 'SPAN', kind: 'label',
                absX: snapHalf(tb.left + sx), absY: snapHalf(tb.top + sy),
                x: tb.left - rect.left, y: tb.top - rect.top,
                // SVG <text> 的 getBoundingClientRect 往往小于实际墨迹宽；服务端回退字体
                // 下 10px 标签可宽约 1.5em，留足余量避免转换后右缘裁切。
                w: Math.ceil(tb.width) + Math.ceil(tf0 * 1.5), h: Math.ceil(tb.height),
                text: txt, color: toHex(tcs.fill || t.getAttribute('fill') || 'rgb(17,24,39)'),
                fontSize: tf0,
                fontWeight: parseInt(tcs.fontWeight, 10) || 400, textPaddingX: 0,
              });
            }
            return tNodes.length ? [...gNodes, ...deoverlapSvgLabels(tNodes)] : gNodes;
          }
          const { icon: _icon, groups: _groups, ...vecFields } = vec;
          const vecNode = { ...base, kind: 'vector', ...vecFields };
          // SVG 里的 <text>（典型：坐标轴标签 "0:00"）不能被 vector 吞掉，
          // 单独生成文字节点随 vector 一起返回。
          const tNodes = [];
          for (const t of el.querySelectorAll('text')) {
            const txt = (t.textContent || '').trim();
            if (!txt) continue;
            const tb = t.getBoundingClientRect();
            if (tb.width < 1 || tb.height < 1) continue;
            const tcs = getComputedStyle(t);
            const tfill = toHex(tcs.fill || t.getAttribute('fill') || 'rgb(17,24,39)');
            const tf1 = Math.round(parseFloat(tcs.fontSize) || 12);
            tNodes.push({
              domId: null, nav: null, tag: 'SPAN', kind: 'label',
              absX: snapHalf(tb.left + sx), absY: snapHalf(tb.top + sy),
              x: tb.left - rect.left, y: tb.top - rect.top,
              // SVG <text> 的 getBoundingClientRect 往往小于实际墨迹宽；服务端回退字体
              // 下 10px 标签可宽约 1.5em，留足余量避免转换后右缘裁切。
              w: Math.ceil(tb.width) + Math.ceil(tf1 * 1.5), h: Math.ceil(tb.height),
              text: txt,
              color: tfill,
              fontSize: tf1,
              fontWeight: parseInt(tcs.fontWeight, 10) || 400,
              textPaddingX: 0,
            });
          }
          return tNodes.length ? [vecNode, ...deoverlapSvgLabels(tNodes)] : vecNode;
        }
        const dataUrl = await svgToDataUrl(el);
        return { ...base, kind: 'image', dataUrl, isSvg: true };
      }
      if (tag === 'INPUT') {
        const itype = (el.type || 'text').toLowerCase();
        if (itype === 'hidden') return null;
        if (itype === 'checkbox' || itype === 'radio') {
          const labelEl = (el.labels && el.labels[0]) || el.closest('label')
            || (el.nextElementSibling && (el.nextElementSibling.tagName === 'LABEL' || el.nextElementSibling.tagName === 'SPAN') ? el.nextElementSibling : null);
          // 独立 label（<label for> 或紧邻 label/span）会被 walker 当成普通节点单独采集，
          // 保留链接文字的下划线与两行排版；这时控件自身不再重复携带整句标签文本，
          // 否则 Checkbox 自带文本与独立文字形状叠在同一位置，官方导出就是重叠乱码。
          // 包裹式 <label><input>文字</label> 由上面的 LABEL 分支整体转成一个控件，文字仍留在控件里。
          const labelIsSeparate = !!labelEl && !labelEl.contains(el);
          const text = labelIsSeparate ? '' : (labelTextForControl(el) || '');
          const labelBox = labelEl ? labelEl.getBoundingClientRect() : null;
          const estTextW = Array.from(text).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? fontSize * 1.15 : fontSize * 0.65), 0);
          // 无可见标签的复选框/单选框按控件自身尺寸还原；带标签时才需要给文字预留宽度，
          // 否则表格里的 13px 复选框会被撑到 48/77px 并压住相邻列文字。
          const hasLabel = Boolean(text);
          const ctrlW = hasLabel ? Math.max(base.w, labelBox ? Math.ceil(labelBox.width) + 16 : 0, Math.ceil(estTextW + 32), 48) : Math.max(base.w, 20);
          const ctrlH = hasLabel ? Math.max(base.h, labelBox ? Math.ceil(labelBox.height) : 0, 24) : Math.max(base.h, 16);
          return {
            ...base,
            w: ctrlW,
            h: ctrlH,
            kind: itype,
            checked: Boolean(el.checked),
            text,
            ...(itype === 'radio' && el.name ? { group: el.name } : {}),
            ...(el.disabled ? { disabled: true } : {}),
            ...(color ? { color } : {}),
            fontSize,
          };
        }
        if (itype === 'button' || itype === 'submit' || itype === 'reset') {
          return {
            ...base,
            kind: 'button',
            text: el.value || '按钮',
            ...(color ? { color } : {}),
            fontSize,
            fontWeight,
            ...(el.disabled ? { disabled: true } : {}),
          };
        }
        if (itype === 'file') {
          // 原生 file 控件自身显示「选择文件」；关联的 label[for] 已经作为字段名单独出节点，
          // 不能再塞进按钮文字里（否则窄输入框里的按钮文案重复且必然溢出）。
          const ownLabel = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
          const ft = ownLabel || '选择文件';
          const fileW = Math.max(base.w, Math.ceil(Array.from(ft).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? fontSize * 1.1 : fontSize * 0.65), 0) + 20));
          return {
            ...base,
            w: fileW,
            kind: 'button',
            text: ft.slice(0, 60),
            ...(color ? { color } : {}),
            fontSize,
            fontWeight,
            ...(el.disabled ? { disabled: true } : {}),
          };
        }
        return {
          ...base,
          kind: 'input',
          value: el.value || '',
          placeholder: el.placeholder || '',
          ...(el.maxLength > 0 ? { maxLength: el.maxLength } : {}),
          ...(el.readOnly ? { readOnly: true } : {}),
          ...(el.disabled ? { disabled: true } : {}),
          ...(color ? { color } : {}),
          fontSize,
        };
      }
      if (tag === 'TEXTAREA') {
        return {
          ...base,
          kind: 'input',
          multiline: true,
          value: el.value || '',
          placeholder: el.placeholder || '',
          ...(el.readOnly ? { readOnly: true } : {}),
          ...(el.disabled ? { disabled: true } : {}),
          ...(color ? { color } : {}),
          fontSize,
        };
      }
      if (tag === 'SELECT') {
        const options = Array.from(el.options).map(o => (o.textContent || '').trim()).filter(Boolean);
        return {
          ...base,
          kind: 'combobox',
          options: options.length ? options : ['选项1'],
          selectedIndex: el.selectedIndex >= 0 ? el.selectedIndex : 0,
          ...(el.disabled ? { disabled: true } : {}),
          ...(color ? { color } : {}),
          fontSize,
        };
      }
      // 样式画出来的「假按钮」：DIV/SPAN + 圆角/底色/边框 + cursor:pointer + 内联 onclick，
      // 缺一不认（无 onclick 的 chip/标签、无圆角的色块都保持原样，避免吞掉可编辑文字）。
      const fakeBtn = (tag === 'DIV' || tag === 'SPAN') && !el.getAttribute('role')
        && cs.cursor === 'pointer' && el.hasAttribute('onclick')
        && radius !== undefined && radius >= 4 && (fill || borders.stroke)
        && w >= 40 && h >= 24 && h <= 64 && onlyInlineChildren(el)
        && !el.closest('button,a,label');
      if (tag === 'BUTTON' || el.getAttribute('role') === 'button' || (tag === 'A' && onlyInlineChildren(el)) || fakeBtn) {
        const lt = labelText(el, fontSize, cs);
        // 纯图标按钮（🔄 🔔 ▦ ☺ ↗ ⚙ …）：画成图片贴回原位
        if (lt.iconOnly && STRIP_EMOJI) {
          const icon = iconToImage(el, rect, cs, fontSize, fontWeight);
          if (icon) return iconNode(icon.dataUrl, icon.w, icon.h);
        }
        // 混合按钮（emoji + 文字，如「📍 全部区域 · 5 项任务 ▾」）：button 原生文本走字体，
        // emoji 在导出端常渲染成空白/方框。把 emoji 拆成小图、其余文字拆成 label 子块装进同尺寸
        // 的透明/带底 box，保留按钮原背景/圆角/交互（不换 kind 就无需动交互目标）。
        if (STRIP_EMOJI && EMOJI_TEST.test(lt.text) && !lt.iconOnly) {
          try {
            const kids = [];
            const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            let tn;
            const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
            while ((tn = tw.nextNode())) {
              const raw = tn.nodeValue || '';
              if (!raw.trim()) continue;
              const pcs = getComputedStyle(tn.parentElement || el);
              const grp = [];
              let cur = '', cstart = 0, cend = 0, cemoji = false;
              const flush = () => { if (cur && cur.trim()) grp.push({ text: cur, start: cstart, end: cend, emoji: cemoji }); cur = ''; };
              for (const it of seg.segment(raw)) {
                const isE = EMOJI_TEST.test(it.segment);
                if (cur && isE !== cemoji) flush();
                if (!cur) { cstart = it.index; cemoji = isE; }
                cur += it.segment; cend = it.index + it.segment.length;
              }
              flush();
              for (const g of grp) {
                let s0 = g.start, e0 = g.end;
                const piece = raw.slice(s0, e0);
                if (!g.emoji) {
                  const lead = (piece.match(/^\s+/) || [''])[0].length;
                  const trail = (piece.match(/\s+$/) || [''])[0].length;
                  s0 += lead; e0 -= trail;
                  if (e0 <= s0) continue;
                }
                const r = document.createRange(); r.setStart(tn, s0); r.setEnd(tn, e0);
                const pr = r.getBoundingClientRect();
                if (pr.width < 1 || pr.height < 1) continue;
                const ax = snapHalf(pr.left + sx), ay = snapHalf(pr.top + sy);
                if (g.emoji) {
                  const gl = glyphToImage(raw.slice(s0, e0), pr, pcs, Math.round(parseFloat(pcs.fontSize) || fontSize), Number(pcs.fontWeight) || fontWeight);
                  const du = gl && gl.dataUrl;
                  if (du) kids.push({ domId: null, nav: null, tag: 'SPAN', kind: 'image', alt: 'emoji-icon', absX: ax, absY: ay, x: ax - base.absX, y: ay - base.absY, w: Math.max(8, Math.round(pr.width)), h: Math.max(8, Math.round(pr.height)), dataUrl: du });
                } else {
                  kids.push({ domId: null, nav: null, tag: 'SPAN', kind: 'label', absX: ax, absY: ay, x: ax - base.absX, y: ay - base.absY, w: Math.max(8, Math.round(pr.width) + 8), h: Math.max(8, Math.ceil(pr.height) + 2), text: applyTextTransform(raw.slice(s0, e0), pcs.textTransform), color: textColorOf(pcs) || color || '#333333', fontSize: roundFontSize(parseFloat(pcs.fontSize) || fontSize), fontWeight: Number(pcs.fontWeight) || fontWeight, ...(pcs.fontFamily ? { fontFamily: pcs.fontFamily } : {}), ...textStyleAttrs(pcs), textPaddingX: 0 });
                }
              }
            }
            if (kids.some(k => k.kind === 'image')) {
              return { ...base, kind: 'box', layout: 'stack', children: kids };
            }
          } catch (e) { /* fall through to text button */ }
        }
        // 卡片式按钮（多行结构：名称 + 图标 + 图例…）：labelText 会把整块文字拼成一行，
        // 超过按钮宽度压到相邻卡片；让给通用容器分支按子元素位置逐个提取。
        const layoutButton = lt.rows > 1 && el.children.length > 1;
        if (!layoutButton) {
        const txt = applyTextTransform(lt.text.replace(/\n+/g, ' ').slice(0, 120), cs.textTransform);
        // 完全透明的“按钮”（典型是深色侧边栏里的菜单项）转成文字，否则会渲染成白底块盖住背景
        const bareBtn = !fill && !borders.stroke && !(cs.backgroundImage && cs.backgroundImage !== 'none') && !shadow;
        if (bareBtn && txt) {
          return {
            ...base, kind: 'label', text: txt,
            ...(color ? { color } : {}), fontSize, fontWeight,
            ...(lineHeight ? { lineHeight } : {}),
            ...(fontFamily ? { fontFamily } : {}),
            ...textAttrsNoClamp,
            textPaddingX: 0,
          };
        }
        if (txt || el.children.length === 0) {
          if (fakeBtn) semanticWidgets.push({ kind: 'button', via: 'visual-button', tag, domId: base.domId || null, text: txt, x: base.absX, y: base.absY, w: base.w, h: base.h });
          // 源页 flex 挤压时按钮会被压成比文字还窄（portal-home 搜索按钮只剩 14px），
          // 原生 button 至少保证单行文字 + 16px 内边距，避免文字被裁。
          const estBtnW = txt ? Array.from(txt).reduce((acc, ch) => acc + (/[\u2e80-\uffff]/.test(ch) ? fontSize : fontSize * 0.58), 0) : 0;
          const minBtnW = txt ? Math.ceil(estBtnW) + 16 : base.w;
          return {
            ...base,
            ...(minBtnW > base.w ? { absX: base.absX + base.w - minBtnW, w: minBtnW } : {}),
            kind: 'button',
            text: txt || '按钮',
            ...(color ? { color } : {}),
            fontSize,
            fontWeight,
            ...(fontFamily ? { fontFamily } : {}),
            ...textAttrsNoClamp,
            ...(el.disabled ? { disabled: true } : {}),
          };
        }
        } // !layoutButton
      }

      // label 包着隐藏的原生 checkbox/radio（视觉由 CSS 画）：转成原生控件，别当纯文本
      if (tag === 'LABEL' && !el.getAttribute('for')) {
        const ci = el.querySelector('input[type=checkbox],input[type=radio]');
        if (ci) {
          const itype = (ci.type || '').toLowerCase();
          const lt = labelText(el, fontSize, cs);
          const text = String(lt.text || '').replace(/^[\s☑☐✓✔✗✕■□●○]+/, '').replace(/\s+/g, ' ').trim();
          // 内联 label 在容器右缘会换行，getBoundingClientRect 会返回跨行 union（宽接近整行、
          // 高两行、top 仍是首行）——原样当原生控件会生成一个巨大控件压住同行前两项。
          // 原生 radio/checkbox 只能单行：按单行固有宽收窄，wrap 时下移到下一行起点。
          const singleH = 18;
          const wrapped = base.h > singleH + 8;
          let wNode = base.w, yNode = base.absY;
          if (wrapped) {
            const estW = Array.from(text).reduce((acc, ch) => acc + (/[\u2e80-\uffff]/.test(ch) ? fontSize : fontSize * 0.58), 0);
            wNode = Math.max(78, Math.ceil(fontSize * 2 + estW));
            yNode = base.absY + Math.max(0, Math.round(base.h - singleH));
          }
          return {
            ...base,
            ...(wrapped ? { absY: yNode, w: wNode, h: singleH } : {}),
            kind: itype,
            checked: Boolean(ci.checked),
            text,
            ...(itype === 'radio' && ci.name ? { group: ci.name } : {}),
            ...(ci.disabled ? { disabled: true } : {}),
            ...(color ? { color } : {}),
            fontSize,
          };
        }
      }
      // ── 语义化「样式假控件」识别：可编辑性升级 ──
      // 只处理 DIV/SPAN/P 叶子：真 INPUT/SELECT/TEXTAREA/BUTTON 已在上面处理。
      // 每类都要显式语义（role/contenteditable）或强视觉门槛，宁可漏认（保持原样），
      // 不能误认——误认会把原本可编辑的文字/容器吞进一个原生控件里。
      if ((tag === 'DIV' || tag === 'SPAN' || tag === 'P') && !el.closest('button,a')) {
        const role2 = (el.getAttribute('role') || '').toLowerCase();
        const edAttr = el.getAttribute('contenteditable');
        const selfEditable = edAttr !== null && (edAttr === '' || /^(true|plaintext-only)$/i.test(edAttr));
        const interactiveDesc = el.querySelector('input,textarea,select,option,button,a,[role="button"],[role="option"],[role="menuitem"],[role="tab"],[role="checkbox"],[role="switch"],[role="combobox"],[role="textbox"]');
        const leafOk = !interactiveDesc && Array.from(el.querySelectorAll('*')).every(d => {
          const t = d.tagName;
          return INLINE_TEXT_ONLY.has(t) || t === 'SVG' || t === 'PATH' || t === 'CIRCLE' || t === 'RECT' || t === 'LINE' || t === 'POLYLINE' || t === 'POLYGON' || t === 'IMG' || t === 'PICTURE';
        });
        const hasBorder = !!borders.stroke;
        // 完整四边框才算「框」：只有底边线的（如侧栏品牌区、选项卡标题）不是输入框，
        // 且无底色时文字对比度按白底估算会把深底白字误判成浅灰占位文字。
        const fullBorder = hasBorder && !borders.borderSides;
        const hasFill = !!fill;
        const pointer = cs.cursor === 'pointer';
        const ariaDisabled = el.getAttribute('aria-disabled') === 'true';
        const lt = leafOk ? labelText(el, fontSize, cs) : null;
        const txt = lt ? lt.text.replace(/\s+/g, ' ').trim() : '';
        const stripArrow = s => s.replace(/[▾▼⌄▽⌃⌵▴∨]/g, '').replace(/\s+/g, ' ').trim();
        // 原生表单控件的属性白名单（rplang FORM_STYLE）不含 shadow/gradient/opacity/borderSides，
        // 假控件是从 DIV 视觉元素转来的，必须把这些不支持的样式键剔掉，否则编译报 E_PROPERTY。
        const formBase = (() => {
          const { shadow: _sh, shadows: _shs, gradient: _gr, opacity: _op, borderSides: _bs, ...rest } = base;
          return rest;
        })();
        const estTextW = s => Array.from(String(s || '')).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? fontSize * 1.15 : fontSize * 0.65), 0);
        const hexRgb = h => {
          const m = /^#?([0-9a-f]{6})$/i.exec(String(h || ''));
          if (!m) return null;
          const n = parseInt(m[1], 16);
          return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
        };
        const relLum = rgb => {
          const a = rgb.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
          return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
        };
        const contrastOn = (fg, bg) => {
          const a = hexRgb(fg), b = hexRgb(bg);
          if (!a || !b) return 21;
          const l1 = relLum(a), l2 = relLum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const sem = (kind, via, text) => semanticWidgets.push({ kind, via, tag, domId: base.domId || null, text: text || '', x: base.absX, y: base.absY, w: base.w, h: base.h });

        // ① 开关：显式 role=switch → 原生 Checkbox（文本取 aria-label，否则「开关」）
        if (role2 === 'switch' && leafOk) {
          const labelAttr = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ');
          const t = (labelAttr || (txt && txt.length <= 20 && !/^[开关]$/.test(txt) ? txt : '') || '开关').slice(0, 60);
          const checked = el.getAttribute('aria-checked') === 'true' || el.hasAttribute('checked');
          sem('checkbox', 'role=switch', t);
          return {
            ...formBase,
            w: Math.max(base.w, Math.ceil(estTextW(t) + 32), 48),
            h: Math.max(base.h, 24),
            kind: 'checkbox', text: t, checked,
            ...(ariaDisabled ? { disabled: true } : {}),
            ...(color ? { color } : {}),
            fontSize,
          };
        }

        // ② 假下拉：显式 role=combobox，或无 role 但「边框+底色+箭头/aria-haspopup+非指针+宽高比」
        // 视觉下拉要求较高（保守）：h 26~60、w>=100 且 w>=2.5h、单行文本 <=40 字、光标非 pointer。
        const arrowGlyph = /[▾▼⌄▽⌃⌵▴∨]/.test(txt);
        const arrowIcon = !!el.querySelector('svg,img');
        const haspopup = ['listbox', 'menu', 'true'].includes((el.getAttribute('aria-haspopup') || '').toLowerCase());
        const visualCombo = role2 === '' && leafOk && fullBorder && hasFill && !pointer && (arrowGlyph || arrowIcon || haspopup)
          && w >= 100 && h >= 26 && h <= 60 && w >= 2.5 * h
          && lt.rows <= 1 && stripArrow(txt).length <= 40 && !el.closest('label');
        if (leafOk && (role2 === 'combobox' || visualCombo)) {
          const curVal = stripArrow(txt) || (el.getAttribute('aria-label') || '').trim() || '';
          sem('combobox', role2 === 'combobox' ? 'role=combobox' : 'visual-select', curVal);
          return {
            ...formBase,
            kind: 'combobox',
            options: [curVal || '选项1'],
            selectedIndex: 0,
            ...(ariaDisabled ? { disabled: true } : {}),
            ...(color ? { color } : {}),
            fontSize,
          };
        }

        // ③ 假输入框：
        //   显式：role=textbox/searchbox、contenteditable
        //   视觉单行：边框或底色 + 非指针 + 宽高比>=2.5 + 单行短文本 + (placeholder 属性 或 浅灰占位色对比<3)
        //   视觉多行（模拟 textarea）：边框+底色 + 非指针 + h 72~200 + w>=200 且 w>=2.5h + 单行短文本
        const phAttr = (el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('aria-placeholder') || '').trim();
        const visualInput1 = leafOk && !role2 && !selfEditable && (fullBorder || hasFill) && !pointer && !el.hasAttribute('onclick')
          && !el.closest('label') && h >= 24 && h <= 60 && w >= 100 && w >= 2.5 * h && lt.rows <= 1
          && (phAttr ? txt.length <= 60 : (txt.length >= 1 && txt.length <= 60))
          && (!!phAttr || contrastOn(color || '#000000', hasFill ? fill : '#FFFFFF') < 3.0);
        const visualInputMulti = leafOk && !role2 && !selfEditable && fullBorder && hasFill && !pointer && !el.hasAttribute('onclick')
          && !el.closest('label') && h >= 72 && h <= 200 && w >= 200 && w >= 2.5 * h && lt.rows === 1
          && txt.length >= 1 && txt.length <= 200;
        if (leafOk && (role2 === 'textbox' || role2 === 'searchbox' || selfEditable || visualInput1 || visualInputMulti)) {
          const multiline = visualInputMulti || h > 60 || lt.rows > 1;
          const explicitText = role2 === 'textbox' || role2 === 'searchbox' || selfEditable;
          const grayHint = visualInput1 && !phAttr;
          const value = explicitText ? (txt || '') : (visualInputMulti ? (txt || '') : (grayHint ? '' : txt));
          const placeholder = phAttr || (grayHint ? txt : '');
          sem('input', role2 === 'textbox' ? 'role=textbox' : role2 === 'searchbox' ? 'role=searchbox' : selfEditable ? 'contenteditable' : visualInputMulti ? 'visual-textarea' : 'visual-input', value || placeholder);
          return {
            ...formBase,
            kind: 'input',
            ...(multiline ? { multiline: true } : {}),
            value, placeholder,
            ...(ariaDisabled ? { disabled: true } : {}),
            ...(color ? { color } : {}),
            fontSize,
          };
        }
      }
      if (onlyInlineChildren(el) || isInlineRichLabel(el)) {
        const lt = labelText(el, fontSize, cs);
        const _prefix = lt.text ? listPrefixOf(el) : '';
        const txt = _prefix ? _prefix + lt.text : lt.text;
        if (txt) {
          // 「☑ 站内消息」这类用字符画出来的复选框：不转成文字，转成原生复选框，
          // 否则文字按宽度重排会错位（系统设置页踩过）
          {
            const _m = txt.match(/^\s*([☑☐✓✔✗✕■□●○])\s*(.*)$/);
            // 只有符号本身、没有标签文字的（✓ 打勾图标等）不是复选框，交给后面纯图标分支画成图
            if (_m && _m[2].trim()) {
              return {
                ...base,
                kind: 'checkbox',
                text: (_m[2] || '选项').replace(/\s+/g, ' ').slice(0, 60),
                checked: /[☑✓✔■●]/.test(_m[1]),
                ...(color ? { color } : {}),
                fontSize,
              };
            }
          }
          // 纯图标（⚡ 🔔 ▦ ☺ ↗ ⚙ …）：转成高分辨率图片，别留成一个漂着的符号文本块
          if (lt.iconOnly && STRIP_EMOJI) {
            const icon = iconToImage(el, rect, cs, fontSize, fontWeight);
            if (icon) return iconNode(icon.dataUrl, icon.w, icon.h);
          }
          // 混合文本里的 emoji（如通知铃铛 🔔 + 角标数字、菜单「📈 负荷分析」）：
          // 单独的 emoji 文本在 Axure/PIL 字体栈里常是零墨水的缺字，且拼进正文会撑歪行框。
          // 把每个 emoji 字形按实际 Range 位置栅格化成小图片节点，文字部分继续保留为可编辑文本。
          let emojiPieces = [];
          if (STRIP_EMOJI) {
            try {
              const tw2 = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
              let tn;
              while ((tn = tw2.nextNode())) {
                const val = tn.nodeValue || '';
                if (!EMOJI_TEST.test(val)) continue;
                let segs = [];
                try {
                  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
                    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
                    segs = [...seg.segment(val)].map(x => ({ s: x.segment, i: x.index }));
                  }
                } catch {}
                if (!segs.length) {
                  let i = 0;
                  for (const g of val) { segs.push({ s: g, i }); i += g.length; }
                }
                for (const sg of segs) {
                  if (!EMOJI_TEST.test(sg.s)) continue;
                  const r2 = document.createRange();
                  r2.setStart(tn, sg.i); r2.setEnd(tn, sg.i + sg.s.length);
                  const pr = r2.getBoundingClientRect();
                  if (pr.width < 1 || pr.height < 1) continue;
                  const gl = glyphToImage(sg.s, pr, cs, fontSize, fontWeight);
                  const dataUrl = gl && gl.dataUrl;
                  if (dataUrl) emojiPieces.push({ dataUrl, absX: snapHalf(pr.left + sx), absY: snapHalf(pr.top + sy), w: Math.max(1, Math.round(pr.width)), h: Math.max(1, Math.round(pr.height)) });
                }
              }
            } catch {}
          }
          // emoji 被栅格化成独立小图后，文字标签必须从「第一个非 emoji 字符」起排，
          // 否则标签仍从容器左缘开始画，开头几个字会被同位置的 emoji 图盖住
          // （如 About 里「⭐ 128 stars」的星标盖住「12」）。
          let firstTextLeft = null;
          if (emojiPieces.length) {
            try {
              const tw3 = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
              let tn3;
              outerWalk: while ((tn3 = tw3.nextNode())) {
                const val = tn3.nodeValue || '';
                let segs = [];
                try {
                  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
                    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
                    segs = [...seg.segment(val)].map(x => ({ s: x.segment, i: x.index }));
                  }
                } catch {}
                if (!segs.length) {
                  let i = 0;
                  for (const g of val) { segs.push({ s: g, i }); i += g.length; }
                }
                for (const sg of segs) {
                  if (!sg.s.trim() || EMOJI_TEST.test(sg.s)) continue;
                  const r3 = document.createRange();
                  r3.setStart(tn3, sg.i); r3.setEnd(tn3, sg.i + sg.s.length);
                  const pr3 = r3.getBoundingClientRect();
                  if (pr3.width > 0.5) { firstTextLeft = snapHalf(pr3.left + sx); break outerWalk; }
                }
              }
            } catch {}
          }
          const cleanTxt = applyTextTransform(STRIP_EMOJI && emojiPieces.length ? String(txt).replace(EMOJI_GLOBAL, '').replace(/\s+/g, ' ').trim() : txt, cs.textTransform);
          const range = document.createRange();
          range.selectNodeContents(el);
          const ink = range.getBoundingClientRect();
          const padL = parseFloat(cs.paddingLeft) || 0;
          const padR = parseFloat(cs.paddingRight) || 0;
          const visibleText = node => {
            if (node.nodeType === 3) return node.nodeValue || '';
            if (node.nodeType !== 1) return '';
            const ncs = getComputedStyle(node);
            if (node.hidden || ncs.display === 'none' || ncs.visibility === 'hidden' || ncs.visibility === 'collapse' || parseFloat(ncs.opacity) === 0) return '';
            let out = '';
            for (const ch of node.childNodes) out += visibleText(ch);
            return out;
          };
          // white-space: pre*：保留原始换行与连续空格（span 文本不折叠/不裁剪），
          // 否则 pre-wrap 段落的 spans 与段落 text 的视觉行对不上，富文本合并会退化成单行。
          const preserveWs = /^pre/.test(String(cs.whiteSpace || '').toLowerCase());
          const normSpanWs = s => preserveWs ? String(s).replace(/\r\n?/g, '\n') : String(s).replace(/\s+/g, ' ');
          const rawSpans = [...el.childNodes].map(child => {
            if (child.nodeType === Node.ELEMENT_NODE) {
              // 显式 <br> 必须在富文本 runs 里留下换行：多 run 段落交给 layout 的
              // _wrap_spans_paragraphs 按 span 文本里的 "\n" 分段（只放在 node.text 里的换行
              // 在存在 spans 时被忽略，u2/u6 的 h1 会挤成一行、两端被裁）。
              if ((child.tagName || '').toUpperCase() === 'BR') {
                return { text: '\n', fontSize, fontWeight, color: color || '#000000', ...spanStyleAttrs(cs) };
              }
              const ccs = getComputedStyle(child);
              if (child.hidden || ccs.display === 'none' || ccs.visibility === 'hidden' || ccs.visibility === 'collapse' || parseFloat(ccs.opacity) === 0) return null;
              const _vtxt = applyTextTransform(normSpanWs(visibleText(child)), ccs.textTransform);
              return { text: emojiPieces.length ? (preserveWs ? _vtxt.replace(EMOJI_GLOBAL, '') : _vtxt.replace(EMOJI_GLOBAL, '').replace(/\s+/g, ' ').trimStart()) : _vtxt, fontSize: roundFontSize(parseFloat(ccs.fontSize) || fontSize),
                fontWeight: Number(ccs.fontWeight) || fontWeight, color: textColorOf(ccs) || color || '#000000', ...spanStyleAttrs(ccs) };
            }
            const _ntxt = applyTextTransform(normSpanWs(child.nodeValue || ''), cs.textTransform);
            return { text: emojiPieces.length ? (preserveWs ? _ntxt.replace(EMOJI_GLOBAL, '') : _ntxt.replace(EMOJI_GLOBAL, '').replace(/\s+/g, ' ').trimStart()) : _ntxt, fontSize: roundFontSize(parseFloat(cs.fontSize) || fontSize),
              fontWeight: Number(cs.fontWeight) || fontWeight, color: textColorOf(cs) || color || '#000000', ...spanStyleAttrs(cs) };
          }).filter(span => span && span.text);
          const spans = [];
          let pendingSpace = '';
          for (const span of rawSpans) {
            // <br> 的换行：挂到前一个 run 的文本尾部（首行即 <br> 时保留一个独立换行 run）
            if (span.text === '\n') {
              if (spans.length) spans[spans.length - 1] = { ...spans[spans.length - 1], text: spans[spans.length - 1].text + '\n' };
              else spans.push(span);
              pendingSpace = '';
              continue;
            }
            if (preserveWs) { spans.push(span); continue; }
            if (!span.text.trim()) {
              if (spans.length) pendingSpace = ' ';
              continue;
            }
            // 纯图标片段（⚡ 🔔 🖥️ …）不单独成一个 run：Axure 一个文本元件只能一种样式，
            // 单独成 run 会被编译拆成一个独立的符号元件，行内图标就变成漂着的孤儿。
            // 并进相邻文本、跟着正文一起排，位置才不会错开。
            if (STRIP_EMOJI && isIconOnly(span.text)) {
              pendingSpace = '';
              const prevSpan = spans[spans.length - 1];
              // 只有与前一 run 同样式（同字号/字重/颜色）的图标片段才能并进去；
              // 像 "97.3<span style=font-size:15px>%</span>" 里的大号 "%" 是正文的一部分，
              // 并进前一段会丢掉自己的字号，整串按 34px 量宽就会把盒子撑爆/裁切。
              const styleKey = s => [s.fontSize, s.fontWeight, s.color, s.fontFamily || '', s.italic ? 1 : 0, s.underline ? 1 : 0, s.strikethrough ? 1 : 0, s.letterSpacing || 0].join('|');
              const sameStyle = prevSpan && styleKey(prevSpan) === styleKey(span);
              if (sameStyle) spans[spans.length - 1] = { ...prevSpan, text: prevSpan.text + span.text.trim() };
              else spans.push({ ...span, text: span.text.trim() });
              continue;
            }
            const nextText = pendingSpace ? pendingSpace + span.text.trimStart() : span.text;
            pendingSpace = '';
            spans.push({ ...span, text: nextText });
          }
          // 大页面兜底：文本 run 可能上万条，Math.max(fontSize, ...spans.map(...)) 会把每个字号
          // 当成一个函数实参压进同一次调用，参数一多 V8 直接 RangeError: Maximum call stack
          // size exceeded（big.html 上就是这条链先炸的）。改成迭代取最大，结果完全一致。
          let largestFont = fontSize;
          for (const span of spans) { if (span.fontSize > largestFont) largestFont = span.fontSize; }
          // 剥过 emoji 的块按「视觉行数」定段落，别再被 emoji 撑高的行框骗成 paragraph
          // flex 容器里 range 的 ink 高度等于整行框（容易被图标撑高），只有视觉多行才算段落
          const isFlexLike = /flex|grid/.test(cs.display || '');
          // SVG <text> 不会像 HTML 段落那样折行，不能套用「多行段落」判据，否则会跳过宽度余量；
          // 否则短标签（如坐标轴 10px 的「短路电流 (kA)」）会被按 DOM 原始窄宽输出而裁切。
          const isPara = !(el.ownerSVGElement || (el.closest && el.closest('svg'))) && (lt.rows > 1 || (!isFlexLike && ink.height > largestFont * 1.65) || (textAttrs.maxLines && textAttrs.maxLines > 1));
          const distinct = new Set(spans.map(({ fontSize, fontWeight, color, fontFamily, italic, underline, strikethrough, letterSpacing }) =>
            [fontSize, fontWeight, color, fontFamily || '', italic ? 1 : 0, underline ? 1 : 0, strikethrough ? 1 : 0, letterSpacing || 0].join('/')));
          // DOM/Range 量出的文字宽度是 Chrome 字体回退下的结果，服务端渲染（Axure/预览）用的
          // 回退字体会更宽：SVG <text> 尤其明显（10px 标签可宽约 1.2em），HTML 标签也会宽
          // 约 0.4~0.6em。按字号留出余量，否则转换后文字墨迹超出声明盒子会在右缘被裁。
          const textWidthPad = el.ownerSVGElement ? Math.ceil(fontSize * 1.5) : Math.ceil(fontSize * 0.6);
          // text-overflow:ellipsis（单行省略）必须保持源容器宽：撑宽到整行墨迹宽会让
          // Axure 的省略号永远没有触发条件（保留全文+Trimming 也不生效时就成了溢出）。
          const isEllipsisClip = String(textAttrs.textOverflow || '').toLowerCase() === 'ellipsis';
          const extraW = (!isPara && !isEllipsisClip) ? Math.max(w + textWidthPad, Math.ceil(ink.width + padL + padR + 2 + textWidthPad)) : w;
          const parentRect = el.parentElement?.getBoundingClientRect?.();
          // 「贴父级右缘」只有在父级是 flex/grid 的末端对齐、或元素本身浮动/绝对定位时才是真的右对齐。
          // 普通块流里的 li（ol 有 padding-left:26px、li 再 padding-left:4px，盒子右缘自然贴父级右缘）
          // 不是右对齐——旧判据只看几何，把 u9 的有序列表整段判成右对齐、第二处引用也判成右对齐。
          const parentCS = parentRect ? getComputedStyle(el.parentElement) : null;
          const flexEndParent = !!parentCS && /flex|grid/.test(String(parentCS.display || ''))
            && /(flex-end|end|right|space-between|space-around|space-evenly)/.test(String(parentCS.justifyContent || '') + ' ' + String(parentCS.justifyItems || ''));
          const anchoredRight = cs.float === 'right' || cs.position === 'absolute' || cs.position === 'fixed';
          const flushRight = Boolean(parentRect && parentRect.width > 0 && Math.abs(parentRect.right - rect.right) <= 2 && rect.left - parentRect.left > 24 && (flexEndParent || anchoredRight));
          // line-height:normal 时 cs.lineHeight 是 NaN，改用视觉行距；单行没有行距就交给布局层按字体实测
          const lineHeightFinal = lineHeight ?? (lt.lineStep ? Math.round(lt.lineStep * 10) / 10 : undefined);
          const adjAbsX = extraW > w && flushRight ? Math.max(Math.round(parentRect.left + sx), absX - (extraW - w)) : absX;
          const cleanSpans = spans.map(sp => ({ ...sp, text: emojiPieces.length ? (preserveWs ? sp.text.replace(EMOJI_GLOBAL, '') : sp.text.replace(EMOJI_GLOBAL, '').replace(/\s+/g, ' ').trim()) : sp.text })).filter(sp => sp.text);
          const labelNode = {
            ...base,
            absX: adjAbsX,
            w: extraW,
            textPaddingX: fill || borders.stroke ? Math.round((padL + padR) / 2) : 0,
            ...(fill || borders.stroke ? {
              textPaddingLeft: Math.round(padL * 2) / 2, textPaddingRight: Math.round(padR * 2) / 2,
              textPaddingTop: Math.round((parseFloat(cs.paddingTop) || 0) * 2) / 2,
              textPaddingBottom: Math.round((parseFloat(cs.paddingBottom) || 0) * 2) / 2,
            } : {}),
            ...(distinct.size > 1 && cleanSpans.length ? { spans: cleanSpans } : {}),
            kind: isPara ? 'paragraph' : 'label',
            text: cleanTxt,
            ...(color ? { color } : {}),
            fontSize,
            fontWeight,
            ...(lineHeightFinal ? { lineHeight: lineHeightFinal } : {}),
            ...(textAlign ? { textAlign } : (flushRight && !isPara ? { textAlign: 'right' } : {})),
            ...(fontFamily ? { fontFamily } : {}),
            ...textAttrs,
          };
          if (emojiPieces.length) {
            const pieces = emojiPieces.map(ep => ({
              domId: null, tag: 'SPAN', absX: ep.absX, absY: ep.absY, w: ep.w, h: ep.h,
              kind: 'image', dataUrl: ep.dataUrl, alt: 'emoji-icon',
            }));
            if (!cleanTxt) {
              if (pieces.length === 1) return { ...base, ...iconNode(pieces[0].dataUrl), absX: pieces[0].absX, absY: pieces[0].absY, w: pieces[0].w, h: pieces[0].h };
              return { ...base, kind: 'box', children: pieces };
            }
            // 去掉子标签继承的盒子样式，背景/描边留给外层 box，避免叠两层
            const { fill: _f, stroke: _s, strokeWidth: _sw, borderSides: _bs, shadow: _sh, shadows: _shs, gradient: _g, radius: _r, opacity: _op, domId: _d, nav: _n, ...labelBare } = labelNode;
            if (firstTextLeft != null && firstTextLeft > labelBare.absX + 0.5) {
              const _shift = firstTextLeft - labelBare.absX;
              labelBare.absX = firstTextLeft;
              labelBare.w = Math.max(1, labelBare.w - _shift);
            }
            return {
              ...base,
              kind: 'box',
              children: [
                { ...labelBare, domId: null, nav: null },
                ...pieces,
              ],
            };
          }
          // 元素级背景图 + 文字：文字标签留给外壳 box，底图由 normalize 按 elementBg 补在最底层
          if (bgUrl) {
            const { fill: _bf, stroke: _bs2, strokeWidth: _bsw, borderSides: _bbs, shadow: _bsh, shadows: _bshs, gradient: _bg, radius: _br, opacity: _bop, elementBg: _beb, domId: _bd, nav: _bn, ...labelBare } = labelNode;
            return { ...base, kind: 'box', children: [{ ...labelBare, domId: null, nav: null }] };
          }
          return labelNode;
        }
      }

      const children = [];
      for (const ch of el.children) {
        // 节点预算用完就收手：大页面有上万个兄弟节点，继续 await 只会空转到超时。
        if (count >= MAX_NODES) break;
        const parsed = await walk(ch, depth + 1);
        if (Array.isArray(parsed)) children.push(...parsed.filter(Boolean));
        else if (parsed) children.push(parsed);
      }
      // 容器自己带着裸文字（典型：<a><svg/>工作台</a>）时补一个文字节点，避免文字整体丢失
      if (children.length > 0 && hasOwnText(el)) {
        const own = ownTextLabel(el, rect, cs, absX, absY);
        if (own) {
          if (own.text) children.push({
            domId: null, nav: el.getAttribute('data-zi-nav') || null, tag: 'SPAN', kind: 'label',
            absX: absX + own.x, absY: absY + own.y,
            x: own.x, y: own.y, w: own.w, h: own.h,
            text: own.text, color: own.color,
            fontSize: own.fontSize, fontWeight: own.fontWeight,
            ...(own.fontFamily ? { fontFamily: own.fontFamily } : {}),
            textPaddingX: 0,
          });
          for (const ep of (own.emojiPieces || [])) {
            children.push({
              domId: null, nav: null, tag: 'SPAN', kind: 'image',
              absX: ep.absX, absY: ep.absY, w: ep.w, h: ep.h,
              dataUrl: ep.dataUrl, alt: 'emoji-icon',
            });
          }
        }
      }
      if (!children.length && !fill && !borders.stroke && !shadow && !shadows && !gradient && !bgUrl && !cornerRadii) return null;
      // 语义容器（nav/aside/header/main/footer/form/列表）：名字带进组，tableGroup 防塌陷吞名
      const semName = semanticGroupName(el);
      return { ...base, ...(semName ? { name: semName, tableGroup: true } : {}), kind: 'box', children };
    };

    // 隐藏块包装：量完立即复原原页面状态；隐藏根及其整棵子树都标 hidden（否则容器隐藏后子元件仍会铺在页面上）。
    const walk = async (el, depth) => {
      if (!el || el.nodeType !== 1) return null;
      try {
        const cs = getComputedStyle(el);
        const hidden = cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse'
          || parseFloat(cs.opacity || '1') === 0;
        if (!hidden) return walkNode(el, depth);
        // 交互目标如果没被临时显示、此刻仍是隐藏的（例如触发的 JS 交互没被识别、role=dialog 弹窗没有可用入口），
        // 也走隐藏纳入分支（临时显示量测 + 标 hidden），不能直接 walkNode —— walkNode 会因 display:none 跳过整块（u4 订单详情）。
        // 已被 ixShow 临时显示的交互目标（data-zi-ixshow）此时是可见的，走上一条 walkNode 分支，行为不变。
        // 多视图页面里“其他视图”天然是隐藏的：它们由多视图检测按页单独采集，
        // 不能当成本页的隐藏块再塞进来（否则每页都会重复收录别的视图，如 baseline-full 设置页混入报表表格）。
        const mustKeep = ixMustInclude.has(el);
        try {
          if (!mustKeep && el.matches && el.matches('.view, .views, .page, .pages, .screen, .page-view, [data-view], [data-page]')) return null;
          if (!mustKeep && el.closest && el.closest('.view, .views, .page, .pages, .screen, .page-view, [data-view], [data-page]')) return null;
        } catch (e) {}
        // 悬停/点击弹出的菜单、下拉、建议、提示由交互采集负责（它们本来就是初始隐藏），
        // 这里再收录会与交互目标重复、名字被重命名后产生悬空「初始隐藏」动作。
        try {
          const _hk = `${String(el.className || '')} ${String(el.id || '')}`;
          if (!mustKeep && /(^|[\s_-])(menus?|submenu|dropdown|popover|autocomplete|suggest|suggestions|tooltip)([\s_-]|$)/i.test(_hk)) return null;
        } catch (e) {}
        // 表格内部的隐藏行/单元格交给表格模型（rowHidden/detailHeights）处理，不在这里逐格入稿，
        // 否则会给随后被中继器替换掉的单元格生成悬空的「初始隐藏」动作。
        try { if (!mustKeep && el.closest && el.closest('table')) return null; } catch (e) {}
        // 只纳入「有内容」的隐藏块：纯空占位（例如 u3 初始无字的 .err span，文案由脚本校验时写入）
        // 不凭空造空元件；这类动态内容不在本包保证范围。
        const probeText = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        const hasPayload = probeText.length > 0
          || !!(el.hasAttribute && el.hasAttribute('data-zi-toast-restore'))
          || !!el.querySelector('input:not([type="hidden"]),select,textarea,button,img,svg,canvas,[role="button"],[role="dialog"]');
        if (!hasPayload) return null;
        if (hiddenIncludedEls.has(el)) return null;
        if (hiddenIncludedEls.size >= MAX_HIDDEN_BLOCKS) return null;
        hiddenIncludedEls.add(el);
        // 探针记录过的轻提示（u10 toast）：二次采集时把它的文案注回文本节点，生成文本类元件；
        // 空盒子上 set-text 会被 rp1 校验拒绝（E_TARGET_TYPE: set-text requires label/paragraph/button/badge/input/textarea）。
        const _toastTx = el.getAttribute && el.getAttribute('data-zi-toast-text');
        if (_toastTx && !String(el.textContent || '').trim()) { try { el.textContent = _toastTx; } catch (e) {} }
        const restore = hiddenReveal(el);
        let node = null;
        hiddenCollectDepth++;
        try { node = await walkNode(el, depth); }
        finally { hiddenCollectDepth--; restore(); }
        if (!node) { hiddenIncludedEls.delete(el); return null; }
        markHiddenDeep(node);
        try {
          hiddenIncludedInfo.push({
            id: el.id || null, tag: el.tagName.toLowerCase(),
            cls: String(el.className || '').slice(0, 80),
            text: probeText.slice(0, 60) || String(el.getAttribute('aria-label') || '').slice(0, 60),
            controls: el.querySelectorAll('input,select,textarea,button,a').length,
          });
        } catch (e) {}
        return node;
      } catch (e) {
        try { if (hiddenIncludedEls.has(el)) hiddenIncludedEls.delete(el); } catch (e2) {}
        return null;
      }
    };

    const bodyCs = getComputedStyle(document.body);
    // 整页内容边界：逐元素迭代聚合，绝不把上千个矩形 spread 成一次调用的实参。
    // 旧写法 Math.min(...content.map(r => r.left)) 在 big.html（14 万个 body 子元素）上
    // 直接 RangeError: Maximum call stack size exceeded —— 不是递归深，是实参表太长。
    // 节点数兜底：超过 MAX_BOUNDS_ELEMENTS 个可见顶层元素就不再继续量（多出的部分不影响
    // 「内容大致边界」的用途，却会把 14 万次 getBoundingClientRect 全量跑一遍）。
    const MAX_BOUNDS_ELEMENTS = 20000;
    let boundsX = Infinity, boundsY = Infinity, boundsR = -Infinity, boundsB = -Infinity, boundsN = 0;
    for (const el of document.body.children) {
      if (boundsN >= MAX_BOUNDS_ELEMENTS) break;
      if (SKIP.has(el.tagName)) continue;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      boundsN++;
      if (r.left < boundsX) boundsX = r.left;
      if (r.top < boundsY) boundsY = r.top;
      if (r.right > boundsR) boundsR = r.right;
      if (r.bottom > boundsB) boundsB = r.bottom;
    }
    const contentBounds = boundsN ? {
      x: boundsX + sx,
      y: boundsY + sy,
      right: boundsR + sx,
      bottom: boundsB + sy,
    } : null;
    const behaviors = [];
    for (const el of document.querySelectorAll('[onclick], [onchange], [oninput], [onsubmit], a[href]')) {
      // 用 ixId 保证元素有 id：旧写法只取 el.id，无 id 的锚点/链接（u9 目录、u7 申请链接等）行为全被丢掉
      const __bid = (() => { try { return ixId(el); } catch (e) { return el.id || null; } })();
      for (const trigger of ['onclick', 'onchange', 'oninput', 'onsubmit']) {
        if (el.hasAttribute(trigger)) behaviors.push({ nodeId: __bid, trigger, code: el.getAttribute(trigger).slice(0, 2048) });
      }
      if (el.matches('a[href]')) behaviors.push({ nodeId: __bid, trigger: 'href', code: el.getAttribute('href') });
    }
    // JS 事件监听（addEventListener）：静态扫描页面脚本，变量绑定、querySelectorAll 循环/forEach
    // 绑定的监听也要记成行为项（scriptListener）。以前只认 getElementById(...).addEventListener 直连，
    // u10 的退出/开关/Tab 监听（全部经变量/循环绑定）完全没被 detected，用户只看到 href 5。
    {
      const listenerSeen = new WeakMap();
      const listenerKeySeen = new Set();
      const markListener = (el, event, code) => {
        if (!el || !event) return;
        const e = String(event).toLowerCase();
        if (el === document || el === window) {
          const key = (el === document ? 'document' : 'window') + '|' + e;
          if (listenerKeySeen.has(key)) return;
          listenerKeySeen.add(key);
          behaviors.push({ nodeId: null, trigger: e, code: String(code || '').slice(0, 160), scriptListener: true });
          return;
        }
        let set = listenerSeen.get(el);
        if (!set) { set = new Set(); listenerSeen.set(el, set); }
        if (set.has(e)) return;
        set.add(e);
        behaviors.push({ nodeId: ixId(el), trigger: e, code: String(code || '').slice(0, 160), scriptListener: true });
      };
      const qsa = (sel) => { try { return [...document.querySelectorAll(sel)]; } catch { return []; } };
      const one = (sel) => { try { return document.querySelector(sel); } catch { return null; } };
      const balancedEnd = (text, openIdx) => {
        let depth = 0;
        for (let i = openIdx; i < text.length; i++) {
          const c = text[i];
          if (c === '{') depth++;
          else if (c === '}') { depth--; if (depth === 0) return i; }
        }
        return -1;
      };
      const declRe = /(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)|document\.querySelector(All)?\(\s*['"]([^'"]+)['"]\s*\)|document\.getElementsByClassName\(\s*['"]([^'"]+)['"]\s*\)|document\.getElementsByTagName\(\s*['"]([^'"]+)['"]\s*\)|\$\(\s*['"]([^'"]+)['"]\s*\))/g;
      const listenersIn = (text) => {
        declRe.lastIndex = 0;
        // 直接链式：document.getElementById('x').addEventListener / document.querySelector('.x').addEventListener
        let m;
        const directById = /document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*addEventListener\(\s*['"]([a-z]+)['"]/gi;
        while ((m = directById.exec(text))) markListener(document.getElementById(m[1]), m[2], m[0]);
        const directQs = /document\.querySelector\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*addEventListener\(\s*['"]([a-z]+)['"]/gi;
        while ((m = directQs.exec(text))) markListener(one(m[1]), m[2], m[0]);
        const directDollar = /\$\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*addEventListener\(\s*['"]([a-z]+)['"]/gi;
        while ((m = directDollar.exec(text))) markListener(document.getElementById(m[1]), m[2], m[0]);
        const directDoc = /document\.addEventListener\(\s*['"]([a-z]+)['"]/gi;
        while ((m = directDoc.exec(text))) markListener(document, m[1], m[0]);
        const directWin = /window\.addEventListener\(\s*['"]([a-z]+)['"]/gi;
        while ((m = directWin.exec(text))) markListener(window, m[1], m[0]);
        // 变量声明：document.getElementById / querySelector / querySelectorAll / getElementsBy*, $('id')
        const decls = new Map();
        while ((m = declRe.exec(text))) {
          const name = m[1];
          if (m[2]) decls.set(name, { kind: 'id', value: m[2] });
          else if (m[4]) decls.set(name, { kind: m[3] ? 'all' : 'one', value: m[4] });
          else if (m[5]) decls.set(name, { kind: 'cls', value: m[5] });
          else if (m[6]) decls.set(name, { kind: 'tag', value: m[6] });
          else if (m[7]) decls.set(name, { kind: 'id', value: m[7] });
        }
        const resolveDecl = (d) => {
          if (!d) return [];
          if (d.kind === 'id') { const el = document.getElementById(d.value); return el ? [el] : []; }
          if (d.kind === 'one') { const el = one(d.value); return el ? [el] : []; }
          if (d.kind === 'all') return qsa(d.value);
          if (d.kind === 'cls') { try { return [...document.getElementsByClassName(d.value)]; } catch { return []; } }
          if (d.kind === 'tag') { try { return [...document.getElementsByTagName(d.value)]; } catch { return []; } }
          return [];
        };
        for (const [name, d] of decls) {
          const varListener = new RegExp('\\b' + name + '\\s*\\.\\s*addEventListener\\(\\s*[\'"]([a-z]+)[\'"]', 'gi');
          while ((m = varListener.exec(text))) for (const el of resolveDecl(d)) markListener(el, m[1], m[0]);
          const indexedListener = new RegExp('\\b' + name + '\\s*\\[[^\\]]+\\]\\s*\\.\\s*addEventListener\\(\\s*[\'"]([a-z]+)[\'"]', 'gi');
          while ((m = indexedListener.exec(text))) for (const el of resolveDecl(d)) markListener(el, m[1], m[0]);
          if (d.kind === 'all') {
            const forEachVar = new RegExp('\\b' + name + '\\s*\\.forEach\\(\\s*function\\s*\\(\\s*([A-Za-z_$][\\w$]*)\\s*\\)|\\b' + name + '\\s*\\.forEach\\(\\s*\\(?\\s*([A-Za-z_$][\\w$]*)\\s*\\)?\\s*=>', 'g');
            while ((m = forEachVar.exec(text))) {
              const param = m[1] || m[2];
              const open = text.indexOf('{', forEachVar.lastIndex - 1);
              if (!param || open < 0) continue;
              const end = balancedEnd(text, open);
              const body = end > open ? text.slice(open, end) : '';
              const inner = new RegExp('\\b' + param + '\\s*\\.\\s*addEventListener\\(\\s*[\'"]([a-z]+)[\'"]', 'gi');
              let im;
              while ((im = inner.exec(body))) for (const el of resolveDecl(d)) markListener(el, im[1], im[0]);
            }
          }
        }
        // document.querySelectorAll('sel').forEach(function(x){ x.addEventListener('ev', ...) })
        const directForEach = /document\.querySelectorAll\(\s*['"]([^'"]+)['"]\s*\)\s*\.forEach\(\s*(?:function\s*\(\s*([A-Za-z_$][\w$]*)\s*\)|\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>)/g;
        while ((m = directForEach.exec(text))) {
          const sel = m[1], param = m[2] || m[3];
          const open = text.indexOf('{', directForEach.lastIndex - 1);
          if (!param || open < 0) continue;
          const end = balancedEnd(text, open);
          const body = end > open ? text.slice(open, end) : '';
          const inner = new RegExp('\\b' + param + '\\s*\\.\\s*addEventListener\\(\\s*[\'"]([a-z]+)[\'"]', 'gi');
          let im;
          while ((im = inner.exec(body))) for (const el of qsa(sel)) markListener(el, im[1], im[0]);
        }
      };
      for (const script of document.scripts) {
        const text = script.textContent || '';
        if (!/addEventListener/.test(text)) continue;
        try { listenersIn(text); } catch (e) {}
      }
    }
    // 预先提取图表数据：ECharts / Chart.js / Highcharts / 像素兜底
  try {
    (function analyzeCharts() {
      const out = {};
      const cssColor = (c) => {
        if (!c) return '#4C7FE0';
        if (typeof c === 'string') return c;
        if (Array.isArray(c)) return typeof c[0] === 'string' ? c[0] : '#4C7FE0';
        if (c.colorStops && c.colorStops[0]) return c.colorStops[0].color || '#4C7FE0';
        return '#4C7FE0';
      };
      const toSegs = (pts, color, rc, segs) => {
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i], b = pts[i + 1];
          if (!a || !b || a[0] == null || b[0] == null) continue;
          const dx = b[0] - a[0], dy = b[1] - a[1];
          const L = Math.hypot(dx, dy);
          if (L < 0.5) continue;
          const ang = Math.atan2(dy, dx) * 180 / Math.PI;
          const L2 = L + 1.2;
          segs.push({
            x: rc.left + (a[0] + b[0]) / 2 - L2 / 2,
            y: rc.top + (a[1] + b[1]) / 2 - 1.2,
            w: L2, h: 2.4, rotate: ang, fill: color,
          });
        }
      };

      const CHART_PALETTE = ['#5470c6', '#91cc75', '#fac858', '#ee6666', '#73c0de', '#3ba272', '#fc8452', '#9a60b4', '#ea7ccc'];

      // 扇区近似：Axure 没有真圆弧，用一组绕圆心旋转的细矩形拼圆环/扇形（能看出形状即可）
      // cx/cy = 圆心（canvas 内坐标），r0 = 内半径，rr = 外半径，a0/a1 = 起止角（弧度）
      const pieWedges = (cx, cy, r0, rr, a0, a1, color, rc, segs) => {
        const inner = Math.max(0, Math.min(r0, rr));
        const outer = Math.max(r0, rr);
        const span = a1 - a0;
        if (!(outer - inner > 0.5) || Math.abs(span) < 0.02) return;
        const rm = (inner + outer) / 2;
        const radial = outer - inner;
        const n = Math.max(3, Math.min(12, Math.ceil(Math.abs(span) * 180 / Math.PI / 8)));
        const step = span / n;
        for (let k = 0; k < n; k++) {
          const mid = a0 + step * (k + 0.5);
          const px = cx + rm * Math.cos(mid);
          const py = cy + rm * Math.sin(mid);
          const arc = Math.max(2.5, rm * Math.abs(step) * 1.45);
          segs.push({
            x: rc.left + px - radial / 2,
            y: rc.top + py - arc / 2,
            w: Math.max(2, radial),
            h: arc,
            rotate: Math.round(mid * 180 / Math.PI * 100) / 100,
            fill: color,
          });
        }
      };

      // ECharts 饼/环图：优先用内部布局 getItemLayout（拿得到真实圆心、内外半径、角度），
      // 拿不到就按 startAngle/clockwise/radius/center 自己算占比
      const readEchartsPie = (inst, si, sr, rc, res, palette) => {
        const data = Array.isArray(sr.data) ? sr.data : [];
        if (!data.length) return;
        const pct = v => {
          if (v === null || v === undefined) return NaN;
          if (typeof v === 'number') return v;
          const m = String(v).match(/(-?[\d.]+)%/);
          return m ? Number(m[1]) / 100 : NaN;
        };
        let layouts = null;
        try {
          const sm = inst.getModel().getSeriesByIndex(si);
          const sd = sm && sm.getData && sm.getData();
          if (sd) layouts = data.map((_, i) => { try { return sd.getItemLayout(i); } catch (e) { return null; } });
        } catch (e) {}
        const usable = Array.isArray(layouts) && layouts.some(l => l && l.cx !== undefined && l.cy !== undefined);
        if (!usable) {
          const total = data.reduce((sum, d) => sum + Math.max(0, Number((d && d.value) || 0)), 0) || 1;
          const R = Math.min(rc.width, rc.height) / 2;
          const cxp = pct(sr.center && sr.center[0]);
          const cyp = pct(sr.center && sr.center[1]);
          const cx = isNaN(cxp) ? rc.width / 2 : cxp * rc.width;
          const cy = isNaN(cyp) ? rc.height / 2 : cyp * rc.height;
          const radius = Array.isArray(sr.radius) ? sr.radius : [0, sr.radius === undefined || sr.radius === null ? '75%' : sr.radius];
          const rad0 = pct(radius[0]);
          const rad1 = pct(radius[1]);
          const r0 = isNaN(rad0) ? 0 : rad0 * R;
          const r1 = isNaN(rad1) ? R * 0.75 : rad1 * R;
          const dir = sr.clockwise === false ? -1 : 1;
          let a = ((sr.startAngle === undefined || sr.startAngle === null ? 90 : Number(sr.startAngle)) * Math.PI) / 180;
          layouts = data.map(d => {
            const span = (Math.max(0, Number((d && d.value) || 0)) / total) * Math.PI * 2 * dir;
            const seg = { cx, cy, r0, r: r1, startAngle: a, endAngle: a + span };
            a += span;
            return seg;
          });
        }
        data.forEach((d, i) => {
          const L = layouts[i];
          if (!L || L.cx === undefined || L.cy === undefined) return;
          const item = d && typeof d === 'object' ? d : {};
          const fill = (item.itemStyle && item.itemStyle.color) || palette[i % palette.length];
          const s0 = Math.min(L.startAngle, L.endAngle);
          const s1 = Math.max(L.startAngle, L.endAngle);
          pieWedges(L.cx, L.cy, L.r0 || 0, L.r || L.outerRadius || 0, s0, s1, cssColor(fill), rc, res.segs);
        });
      };

      // ① ECharts
      const readEcharts = (inst, rc, res) => {
        const o = inst.getOption();
        (o.series || []).forEach((sr, si) => {
          const palette = (Array.isArray(o.color) && o.color.length ? o.color : CHART_PALETTE);
          if (sr.type === 'pie') { try { readEchartsPie(inst, si, sr, rc, res, palette); } catch (e) {} return; }
          const col = cssColor((sr.lineStyle && sr.lineStyle.color) || (sr.itemStyle && sr.itemStyle.color) || sr.color);
          if (sr.type === 'line') {
            const pts = [];
            (sr.data || []).forEach((v, i) => {
              const val = (v && typeof v === 'object') ? v.value : v;
              try { const xy = inst.convertToPixel({ seriesIndex: si }, [i, val]); if (xy) pts.push(xy); } catch (e) {}
            });
            toSegs(pts, col, rc, res.segs);
          } else if (sr.type === 'bar') {
            (sr.data || []).forEach((v, i) => {
              const val = (v && typeof v === 'object') ? v.value : v;
              try {
                const a = inst.convertToPixel({ seriesIndex: si }, [i, 0]);
                const b = inst.convertToPixel({ seriesIndex: si }, [i, val]);
                if (!a || !b) return;
                const top = Math.min(a[1], b[1]), h = Math.abs(a[1] - b[1]);
                if (h <= 1) return;
                const nb = Math.max(1, (sr.data || []).length);
                const bw = Math.max(4, Math.min(48, (rc.width / nb) * 0.55));
                res.bars.push({ x: rc.left + b[0] - bw / 2, y: rc.top + top, w: bw, h: h, fill: col });
              } catch (e) {}
            });
          }
        });
        // 坐标轴标签
        try {
          const xa = (o.xAxis || [])[0];
          const ya = (o.yAxis || [])[0];
          if (xa && xa.data && xa.data.length) {
            const total = xa.data.length;
            const step = total > 8 ? Math.ceil(total / 8) : 1;
            xa.data.forEach((t, i) => {
              if (i % step !== 0 && i !== total - 1) return;
              try {
                const px = inst.convertToPixel({ xAxisIndex: 0 }, i);
                if (px !== null && px !== undefined) {
                  res.axisLabels.push({ text: String(t), x: rc.left + px, y: rc.bottom - 14, align: 'center', size: 10 });
                }
              } catch (e) {}
            });
          }
          if (ya) {
            let min = ya.min !== undefined && ya.min !== null ? Number(ya.min) : null;
            let max = ya.max !== undefined && ya.max !== null ? Number(ya.max) : null;
            if (min === null || max === null) {
              try {
                const mdl = inst.getModel().getComponent('yAxis', 0);
                const ext = mdl.axis.scale.getExtent();
                if (min === null) min = ext[0];
                if (max === null) max = ext[1];
              } catch (e) {}
            }
            if (min !== null && max !== null) {
              for (let i = 0; i <= 5; i++) {
                const v = min + (max - min) * (i / 5);
                try {
                  const py = inst.convertToPixel({ yAxisIndex: 0 }, v);
                  if (py !== null && py !== undefined) {
                    res.axisLabels.push({ text: String(Math.round(v * 10) / 10), x: rc.left + 2, y: rc.top + py - 6, align: 'left', size: 10 });
                  }
                } catch (e) {}
              }
            }
          }
        } catch (e) {}
      };

      // ② Chart.js
      const readChartJs = (ch, rc, res) => {
        (ch.data && ch.data.datasets || []).forEach((d, di) => {
          let meta = null;
          try { meta = ch.getDatasetMeta(di); } catch (e) { return; }
          if (!meta || meta.hidden) return;
          const type = meta.type || (ch.config && ch.config.type) || 'line';
          const col = cssColor(d.borderColor || d.backgroundColor);
          if (type === 'line') {
            const pts = (meta.data || []).map(el => {
              try { const p = el.getProps ? el.getProps(['x', 'y'], true) : el; return [p.x, p.y]; } catch (e) { return null; }
            });
            toSegs(pts, col, rc, res.segs);
          } else if (type === 'bar') {
            (meta.data || []).forEach(el => {
              try {
                const p = el.getProps ? el.getProps(['x', 'y', 'base', 'width', 'height'], true) : el;
                const w = p.width || el.width || 0;
                const base = p.base != null ? p.base : p.y;
                const top = Math.min(p.y, base), h = Math.abs(p.y - base);
                if (w > 1 && h > 1) res.bars.push({ x: rc.left + p.x - w / 2, y: rc.top + top, w: w, h: h, fill: col });
              } catch (e) {}
            });
          } else if (type === 'pie' || type === 'doughnut' || type === 'polarArea') {
            // 饼/环：每个数据元拿到圆心、内外半径、起止角，拼成一组旋转矩形近似扇区
            (meta.data || []).forEach((el, i) => {
              try {
                const p = el.getProps
                  ? el.getProps(['x', 'y', 'startAngle', 'endAngle', 'innerRadius', 'outerRadius'], true)
                  : el;
                const bg = d.backgroundColor;
                const fill = cssColor(Array.isArray(bg) ? bg[i] : (bg || d.borderColor));
                const a0 = Math.min(p.startAngle || 0, p.endAngle || 0);
                const a1 = Math.max(p.startAngle || 0, p.endAngle || 0);
                pieWedges(p.x || 0, p.y || 0, p.innerRadius || 0, p.outerRadius || 0, a0, a1, fill, rc, res.segs);
              } catch (e) {}
            });
          }
        });
        // 坐标轴刻度
        try {
          const sx = ch.scales && ch.scales.x, sy = ch.scales && ch.scales.y;
          if (sx && sx.ticks) {
            const list = sx.ticks;
            const step = list.length > 8 ? Math.ceil(list.length / 8) : 1;
            list.forEach((t, i) => {
              if (i % step !== 0 && i !== list.length - 1) return;
              try {
                const px = sx.getPixelForValue(t.value);
                if (px != null) res.axisLabels.push({ text: String(t.label != null ? t.label : t.value), x: rc.left + px, y: rc.bottom - 13, align: 'center', size: 10 });
              } catch (e) {}
            });
          }
          if (sy && sy.ticks) {
            sy.ticks.forEach(t => {
              try {
                const py = sy.getPixelForValue(t.value);
                if (py != null) res.axisLabels.push({ text: String(t.label != null ? t.label : t.value), x: rc.left + 2, y: rc.top + py - 6, align: 'left', size: 10 });
              } catch (e) {}
            });
          }
        } catch (e) {}
      };

      // ③ Highcharts
      const readHighcharts = (hc, rc, res) => {
        (hc.series || []).forEach(s => {
          const col = cssColor(s.color);
          const pts = (s.points || []).filter(p => p && p.plotX != null && p.plotY != null);
          const t = s.type || 'line';
          if (t === 'line' || t === 'spline' || t === 'area' || t === 'areaspline') {
            toSegs(pts.map(p => [p.plotX, p.plotY]), col, rc, res.segs);
          } else if (t === 'column' || t === 'bar') {
            pts.forEach(p => {
              const sa = p.shapeArgs || {};
              const w = sa.width || 12;
              const h = Math.abs(sa.height || 0) || Math.abs(p.barH || 0);
              if (h > 1 && w > 1) {
                res.bars.push({
                  x: rc.left + (sa.x != null ? sa.x : p.plotX - w / 2),
                  y: rc.top + (sa.y != null ? sa.y : p.plotY),
                  w: w, h: h, fill: col,
                });
              }
            });
          }
        });
      };

      // ④ 像素兜底：只识别柱状图（纯色底 + 竖向色块），折线精度不足不猜
      // 像素兜底：只在「看起来确实是一组分立的柱子」时才提取。
      // 折线、面积、饼环这些连续图形按列切会切出一排竖条，比贴图难看得多，
      // 所以宁可放弃（返回空，交给后面的整块截图兜底），也不硬凑。
      const readPixels = (cv, rc, res) => {
        if (res.segs.length || res.bars.length) return;
        let ctx = null;
        try { ctx = cv.getContext('2d', { willReadFrequently: true }); } catch (e) { return; }
        if (!ctx) return;
        const W = cv.width, H = cv.height;
        if (W < 60 || H < 60) return;
        let d = null;
        try { d = ctx.getImageData(0, 0, W, H).data; } catch (e) { return; }
        if (!d || d.length < W * H * 4) return;
        const k = (W / rc.width) || 1;
        // 背景色取四角里最亮的那个（图表区四角通常是底色，不会被图形占满）
        const corners = [[2, 2], [W - 3, 2], [2, H - 3], [W - 3, H - 3]];
        let br = 255, bg = 255, bb = 255, bestLum = -1;
        for (const [cx0, cy0] of corners) {
          const i = (cy0 * W + cx0) * 4;
          const lum = d[i] + d[i + 1] + d[i + 2];
          if (lum > bestLum) { bestLum = lum; br = d[i]; bg = d[i + 1]; bb = d[i + 2]; }
        }
        const diff = (i) => Math.max(Math.abs(d[i] - br), Math.abs(d[i + 1] - bg), Math.abs(d[i + 2] - bb));
        const isInk = (i) => diff(i) > 16;

        // 逐列墨迹数
        const colCount = new Int32Array(W);
        let inkTotal = 0;
        for (let x = 0; x < W; x++) {
          let c = 0;
          for (let y = 0; y < H; y++) { if (isInk((y * W + x) * 4)) c++; }
          colCount[x] = c; inkTotal += c;
        }
        // 整片都在画东西 → 连续图形（折线/面积/散点），不是柱子
        if (inkTotal > W * H * 0.78) return;   // 网格线/轴标签也算墨迹，放宽

        const thr = Math.max(6, H * 0.08);
        const segsX = [];
        let x0 = -1;
        for (let x = 0; x <= W; x++) {
          const on = x < W && colCount[x] > thr;
          if (on && x0 < 0) x0 = x;
          if ((!on || x === W) && x0 >= 0) { segsX.push([x0, x]); x0 = -1; }
        }
        // 柱子少于 2 根、或者多到像噪点，都不认
        if (segsX.length < 2 || segsX.length > 80) return;

        const bars = [];
        for (const [sx, ex] of segsX) {
          const w = ex - sx;
          if (w < 12 || w > 140) continue;      // 太窄（轴标签文字）或过宽，跳过
          // 逐行判断这一列区间里有没有墨迹
          const rowInk = new Uint8Array(H);
          for (let y = 0; y < H; y++) {
            let c = 0;
            for (let x = sx; x < ex; x++) if (isInk((y * W + x) * 4)) c++;
            rowInk[y] = c > (ex - sx) * 0.5 ? 1 : 0;   // 过半算实心行，排除细网格线
          }
          let bot = -1;
          for (let y = H - 1; y >= 0; y--) if (rowInk[y]) { bot = y; break; }
          if (bot < 0) continue;
          let top = bot;
          let gap = 0;
          for (let y = bot; y >= 0; y--) {
            if (rowInk[y]) { top = y; gap = 0; }
            else if (++gap > 3) break;                  // 连续 4 行空 → 柱顶
          }
          const h = bot - top;
          if (h < 18) continue;                 // 太矮（刻度文字/圆点）
          // 柱子应该是实心的：框内墨迹占比够高
          let ink = 0;
          for (let y = top; y <= bot; y++) {
            for (let x = sx; x < ex; x++) { if (isInk((y * W + x) * 4)) ink++; }
          }
          const fillRatio = ink / Math.max(1, w * (h + 1));
          if (fillRatio < 0.35) continue;       // 太稀，是线条不是柱体
          // 颜色取框内众数（量化到每通道 16 级），比取中点稳
          const bucket = new Map();
          for (let y = top; y <= bot; y += 2) {
            for (let x = sx; x < ex; x += 2) {
              const i = (y * W + x) * 4;
              if (!isInk(i)) continue;
              const key = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
              const b = bucket.get(key) || { n: 0, r: 0, g: 0, b: 0 };
              b.n++; b.r += d[i]; b.g += d[i + 1]; b.b += d[i + 2];
              bucket.set(key, b);
            }
          }
          let top1 = null;
          for (const b of bucket.values()) if (!top1 || b.n > top1.n) top1 = b;
          if (!top1) continue;
          const mr = top1.r / top1.n, mg = top1.g / top1.n, mb = top1.b / top1.n;
          // 接近白/接近页面底色的块不是图表柱体（按钮、卡片、底板）
          const isNearWhite = mr > 244 && mg > 244 && mb > 244;
          const isNearBg = Math.max(Math.abs(mr - br), Math.abs(mg - bg), Math.abs(mb - bb)) < 24;
          if (isNearWhite || isNearBg) continue;
          const hex = '#' + [top1.r / top1.n, top1.g / top1.n, top1.b / top1.n]
            .map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
          bars.push({ x: rc.left + sx / k, y: rc.top + top / k, w: w / k, h: h / k, fill: hex });
        }
        // 护栏：漏掉太多就不认（宁可整块贴图保视觉，也不交一张缺柱子的图）
        const covered = bars.reduce((a, b) => a + b.w, 0);
        const span = bars.length ? (Math.max(...bars.map(b => b.x + b.w)) - Math.min(...bars.map(b => b.x))) : 0;
        // 严格护栏：柱数够多、柱间有空隙、覆盖够宽。宁可整块贴图保视觉，也不交一张缺柱子的图。
        const okCoverage = bars.length >= 4 && covered / Math.max(1, span) > 0.18 && covered / rc.width > 0.12;
        if (okCoverage) res.bars = bars;

        // 折线像素拟合已撤：指标零变化、判据不可靠，改走 SVG 直通（见 svgToPaths）
      };

      [...document.querySelectorAll('canvas')].forEach((cv, idx) => {
        cv.dataset.__zi = String(idx);
        const rc = cv.getBoundingClientRect();
        const res = { segs: [], bars: [], axisLabels: [] };
        let inst = null, node = cv;
        for (let k = 0; k < 6 && node && !inst; k++) {
          try { inst = (window.echarts && window.echarts.getInstanceByDom(node)) || null; } catch (e) {}
          node = node.parentElement;
        }
        let preferCanvasImage = false;
        try {
          if (inst) {
            readEcharts(inst, rc, res);
          } else if (window.Chart && typeof window.Chart.getChart === 'function') {
            const ch = window.Chart.getChart(cv);
            if (ch) {
              // Chart.js 折线/曲线/面积图按数据重建时只能拆成数百个旋转小方块，呈虚线且失真；
              // 直接保留 canvas 位图，视觉与原页一致（柱状/饼图仍可重建为可编辑块）。
              const ct = String((ch.config && ch.config.type) || '').toLowerCase();
              preferCanvasImage = ct === 'line' || ct === 'radar' || ct === 'scatter' || ct === 'bubble';
              if (!preferCanvasImage) readChartJs(ch, rc, res);
            }
          } else if (window.Highcharts && Array.isArray(window.Highcharts.charts)) {
            const hc = window.Highcharts.charts.find(c => c && c.container && c.container.contains(cv));
            if (hc) readHighcharts(hc, rc, res);
          }
        } catch (e) {}
        if (preferCanvasImage) return;
        if (!res.segs.length && !res.bars.length && !res.axisLabels.length) {
          try { readPixels(cv, rc, res); } catch (e) {}
        }
        // 补充：从 2D 绘制录制里取 canvas 文字（数值标签/品类/刻度）——readPixels 只认柱体
        try {
          const dr = (window.__ZI_CANVAS_DRAWS__ || []).find(x => x.canvas === cv);
          if (dr && dr.ops && dr.ops.length) {
            const kx = rc.width / Math.max(1, cv.width || rc.width), ky = rc.height / Math.max(1, cv.height || rc.height);
            for (const op of dr.ops) {
              if (op.op !== 'fillText' || !op.text) continue;
              const mm = /(\d+(?:\.\d+)?)px/.exec(op.font || '');
              const fsz = mm ? Number(mm[1]) : 12;
              // 真实字体度量：hook 在画的时候用 ctx.measureText 量过（op.tw）；无录制时退回按字号估算
              const tw = (Number(op.tw) > 0 ? Number(op.tw) : Math.max(8, Array.from(op.text).reduce((a, ch) => a + (ch.charCodeAt(0) > 127 ? fsz : fsz * 0.6), 0)));
              let lx = rc.left + op.x * kx;
              const bl = String(op.baseline || 'alphabetic');
              let ly = rc.top + op.y * ky - (bl === 'top' || bl === 'hanging' ? 0 : bl === 'middle' ? fsz / 2 : bl === 'bottom' || bl === 'ideographic' ? fsz : fsz * 0.8);
              if (op.align === 'center') lx -= tw / 2; else if (op.align === 'right') lx -= tw;
              res.axisLabels.push({ text: op.text, x: lx, y: ly, align: op.align, size: fsz, color: op.fill, weight: /bold/i.test(op.font || '') ? 700 : 400, font: op.font, tw });
            }
          }
        } catch (e) {}
        if (res.segs.length || res.bars.length || res.axisLabels.length) {
          out[idx] = res;
        }
      });

      // Highcharts 是 SVG 渲染，没有 canvas：按容器打标记交给 walk
      try {
        const HCs = (window.Highcharts && Array.isArray(window.Highcharts.charts)) ? window.Highcharts.charts : [];
        HCs.forEach((hc, hi) => {
          if (!hc || !hc.container) return;
          const rc = hc.container.getBoundingClientRect();
          if (rc.width < 30 || rc.height < 30) return;
          const res = { segs: [], bars: [], axisLabels: [] };
          try { readHighcharts(hc, rc, res); } catch (e) {}
          try {
            const tickList = (ax) => {
              const t = ax && ax.ticks;
              if (!t) return [];
              if (Array.isArray(t)) return t;
              return Object.keys(t).map(k => t[k]).filter(Boolean);
            };
            (hc.xAxis || []).forEach(ax => {
              if (!ax || typeof ax.toPixels !== 'function') return;
              tickList(ax).forEach(t => {
                if (!t || t.pos == null) return;
                const txt = (t.label && (t.label.textStr != null ? t.label.textStr : t.label.text)) || '';
                if (!txt) return;
                let px = null;
                try { px = ax.toPixels(Number(t.pos)); } catch (e) {}
                if (px == null || !isFinite(px)) return;
                res.axisLabels.push({ text: String(txt), x: rc.left + px, y: rc.bottom - 13, align: 'center', size: 10 });
              });
            });
            (hc.yAxis || []).forEach(ax => {
              if (!ax || typeof ax.toPixels !== 'function') return;
              tickList(ax).forEach(t => {
                if (!t || t.pos == null) return;
                const txt = (t.label && (t.label.textStr != null ? t.label.textStr : t.label.text)) || '';
                if (!txt) return;
                let py = null;
                try { py = ax.toPixels(Number(t.pos)); } catch (e) {}
                if (py == null || !isFinite(py)) return;
                res.axisLabels.push({ text: String(txt), x: rc.left + 2, y: rc.top + py - 6, align: 'left', size: 10 });
              });
            });
          } catch (e) {}
          if (res.segs.length || res.bars.length) {
            try { hc.container.setAttribute('data-zi-chart', JSON.stringify({ i: hi, ...res })); } catch (e) {}
          }
        });
      } catch (e) {}

      window.__zisegs = out;
    })();
  } catch (e) { window.__zisegs = {}; }

  try { window.__ziVpW = window.innerWidth; window.__ziVpH = window.innerHeight; } catch (e) {}
  // 原生稿不保留滚动条：真实可滚动容器（overflow-y auto/scroll 且内容超出可视区）
  // 按完整内容展开后再采集，后续内容随流下移，不再出现“所有行从 430px 盒子里溢出来压住下方提示”。
  const expandedScrolls = [];
  try {
    for (const el of document.querySelectorAll('body *')) {
      if (expandedScrolls.length >= 20) break;
      const tag = el.tagName;
      if (/^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE|OPTION|OPTGROUP|BODY|HTML|CANVAS|SVG)$/.test(tag)) continue;
      const ecs = getComputedStyle(el);
      const eoy = ecs.overflowY;
      if (eoy !== 'auto' && eoy !== 'scroll') continue;
      if (el.clientWidth < 24 || el.clientHeight < 24) continue;
      if (el.scrollHeight <= el.clientHeight + 8) continue;
      const er = el.getBoundingClientRect();
      if (er.width < 1 || er.height < 1) continue;
      expandedScrolls.push({ id: el.id || null, cls: String(el.className || '').slice(0, 80), text: String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40), scrollH: el.scrollHeight, clientH: el.clientHeight });
      el.style.maxHeight = 'none';
      el.style.height = 'auto';
      el.style.overflowY = 'visible';
    }
  } catch (e) {}

  // 原生表格/中继器采集：预分配 DOM id，保证控件（含表外 chips / 分页器 / 排序头）在
  // normalizeImportedTree 里都能通过 domId 找到唯一可编辑元件。
  if (typeof window !== 'undefined' && window.__ZI_NATIVE_TABLES__) {
    try {
      let ziTid = 0;
      const assignId = el => { if (el && !el.id) el.id = `zi_tbl_${++ziTid}`; };
      for (const el of document.querySelectorAll('table button, table a[href], table input:not([type="hidden"]), table select, table textarea, table [role="button"], table [onclick], table [data-sort], table [data-expand]')) assignId(el);
      for (const el of document.querySelectorAll('[data-sort], [data-filter-column], [data-expand], [data-pagination] [data-page], .pagination [data-page], .pagination button, .pagination a')) assignId(el);
    } catch (e) {}
  }
  const rootTree = await walk(document.body, 0);
    // 兜底：walk 可能因祖先剪枝错过 canvas，这里单独补一次
    try {
      const seen = new Set();
      (function collect(n) {
        if (!n) return;
        if (n.alt === 'CANVAS_HIT') seen.add((n.domId || '') + '@' + n.absX + ',' + n.absY);
        (n.children || []).forEach(collect);
      })(rootTree);
      const extra = [];
      document.querySelectorAll('canvas').forEach((cv) => {
        try {
          // 已经重建成可编辑线段的图表，不再重复贴图为图片
          const zi = cv.dataset && cv.dataset.__zi;
          if (zi !== undefined && window.__zisegs && window.__zisegs[zi]) return;
          const r0 = cv.getBoundingClientRect();
          if (r0.width < 2 || r0.height < 2) return;
          // 去重键必须和上面 collect 用的 absX/absY 同口径（snapHalf）：
          // 原先一边取整一边取半像素，同名 canvas 会被 walk 采到后又被兜底再贴一张到页面根层，
          // 重复图不随原容器一起隐藏，弹窗外的页面上会凭空漏出一条图表带。
          const key = (cv.id || '') + '@' + snapHalf(r0.left + sx) + ',' + snapHalf(r0.top + sy);
          if (seen.has(key)) return;
          const off = document.createElement('canvas');
          off.width = cv.width || Math.round(r0.width);
          off.height = cv.height || Math.round(r0.height);
          off.getContext('2d').drawImage(cv, 0, 0, off.width, off.height);
          extra.push({
            domId: cv.id || null, tag: 'CANVAS', kind: 'image',
            absX: snapHalf(r0.left + sx), absY: snapHalf(r0.top + sy),
            w: Math.round(r0.width), h: Math.round(r0.height),
            dataUrl: off.toDataURL('image/png'), alt: 'CANVAS_HIT',
          });
        } catch (e) {}
      });
      if (extra.length && rootTree && Array.isArray(rootTree.children)) {
        rootTree.children.push(...extra);
        if (typeof window !== 'undefined') window.__canvasExtra = extra.length;
      }
    } catch (e) {}
    // 交互目标是为提取临时显示出来的：量完立刻还原，页面高度/滚动条回到原状再算 pageH
    try { ixRestore(); } catch (e) {}
    // 记录初始隐藏且「未被纳入原生稿」的内容块（超过采集上限/无法量测等），用于向上层如实告警。
    // 已由 walk 包装纳入的块、已作为交互目标采集的块不再重复报「未纳入」。
    const hiddenBlocks = [];
    // 初始隐藏的空占位（典型：校验错误提示 span，文案由页面脚本在提交时写入）：
    // 页面源码里没有文字，静态采集无内容可入稿 → 单独记下来如实告警，而不是静默丢掉。
    const hiddenPlaceholders = [];
    try {
      const _skipTags = /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE)$/;
      const _placeholderHint = /(^|[\s_-])(err|error|msg|message|alert|hint|tip|placeholder)([\s_-]|$)/i;
      // 已被采集为交互目标（hover 菜单/点击展开/探针浮层）的隐藏块不是“丢失内容”。
      const _keptHidden = new Set();
      try {
        for (const ix of (ixInteractions || [])) {
          for (const id of [...((ix && ix.targetIds) || []), ...((ix && ix.hideTargetIds) || [])]) _keptHidden.add(String(id));
        }
      } catch (e) {}
      const scanHidden = (el) => {
        if (!el || el.nodeType !== 1 || hiddenBlocks.length >= 30) return;
        if (_skipTags.test(el.tagName)) return;
        const cs = getComputedStyle(el);
        const hidden = !!el.hidden || cs.display === 'none' || cs.visibility === 'hidden';
        if (hidden) {
          const cls = String(el.className || '');
          // 已经由 run2-hidden 包装纳入原生稿（hidden 元件）：不再告警未纳入。
          if (hiddenIncludedEls.has(el)) return;
          if (el.id && _keptHidden.has(String(el.id))) return;
          const txt = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          const ctrls = el.querySelectorAll('input,select,textarea,button,a').length;
          if (txt.length >= 8 || ctrls > 0) {
            hiddenBlocks.push({ id: el.id || null, tag: el.tagName.toLowerCase(), cls: cls.slice(0, 80), text: txt.slice(0, 60), controls: ctrls });
          } else if (!txt && !ctrls && (el.matches && el.matches('[role="alert"],[aria-live]') || _placeholderHint.test(cls))) {
            hiddenPlaceholders.push({ id: el.id || null, tag: el.tagName.toLowerCase(), cls: cls.slice(0, 80) });
          }
          return;
        }
        for (const c of el.children) scanHidden(c);
      };
      if (document.body) scanHidden(document.body);
    } catch (e) {}
    // 记录 fixed/sticky 元素：Axure 原生稿只能按初始位置静态还原，滚动固定行为需告知用户。
    const fixedBlocks = [];
    try {
      const all = document.querySelectorAll('body *');
      for (const el of all) {
        if (fixedBlocks.length >= 20) break;
        const tag = el.tagName;
        if (/^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE|OPTION|OPTGROUP)$/.test(tag)) continue;
        const cs = getComputedStyle(el);
        const pos = cs.position;
        if (pos !== 'fixed' && pos !== 'sticky') continue;
        // 弹窗/抽屉自身常为 position:fixed，它们会被折进动态面板或由「可交互原页」承载，不按滚动固定条告警。
        try {
          if (el.closest('.modal,.dialog,.drawer,.popup,.overlay,.lightbox,[role="dialog"],[aria-modal="true"]')) continue;
        } catch (e) {}
        const r = el.getBoundingClientRect();
        if (r.width * r.height < 400) continue;
        const txt = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        fixedBlocks.push({ type: pos, id: el.id || null, cls: String(el.className || '').slice(0, 80), text: txt.slice(0, 40), w: Math.round(r.width), h: Math.round(r.height) });
      }
    } catch (e) {}
    // 记录滚/裁剪容器（overflow hidden/auto/scroll 且内容超出可视区）：Axure 原生稿不保留滚动裁剪。
    const clippedBlocks = [];
    try {
      for (const el of document.querySelectorAll('body *')) {
        if (clippedBlocks.length >= 20) break;
        const tag = el.tagName;
        if (/^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE|OPTION|OPTGROUP|BODY|HTML)$/.test(tag)) continue;
        const cs = getComputedStyle(el);
        const ox = cs.overflowX, oy = cs.overflowY;
        const clipX = ox === 'hidden' || ox === 'auto' || ox === 'scroll';
        const clipY = oy === 'hidden' || oy === 'auto' || oy === 'scroll';
        if (!clipX && !clipY) continue;
        const ch = el.clientHeight, cw = el.clientWidth;
        const scrollable = oy === 'auto' || oy === 'scroll' || ox === 'auto' || ox === 'scroll';
        const overY = clipY && el.scrollHeight > ch + 8;
        const overX = clipX && el.scrollWidth > cw + 8;
        if (!overY && !overX) continue;
        if (cw < 24 || ch < 24) continue;
        // 只报真正可滚动容器或大面积裁剪；单行省略号（几像素溢出）不告警。
        const bigClip = (clipY && el.scrollHeight > ch + 60) || (clipX && el.scrollWidth > cw + 60);
        if (!scrollable && !bigClip) continue;
        const txt = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        clippedBlocks.push({ id: el.id || null, cls: String(el.className || '').slice(0, 80), text: txt.slice(0, 40), overX, overY, scrollH: el.scrollHeight, clientH: ch, scrollW: el.scrollWidth, clientW: cw });
      }
    } catch (e) {}
    // M4a 语义布局：未覆盖区域不静默。既不是语义组（或语义组内部成员），又带可见边界
    // 或 position:absolute/fixed 的顶层容器 → 仍按绝对坐标还原，写进 summary 让上层出 warning。
    const layoutUncovered = [];
    try {
      const uncoveredEls = new Set();
      const all = document.querySelectorAll('body div, body section, body article, body aside');
      for (const el of all) {
        if (layoutUncovered.length >= 20) break;
        const tag = (el.tagName || '').toUpperCase();
        if (!/^(DIV|SECTION|ARTICLE|ASIDE)$/.test(tag)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 120 || r.height < 40) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        let covered = false;
        for (let p = el; p && p !== document.body; p = p.parentElement) if (SEMANTIC_EL_SET.has(p)) { covered = true; break; }
        if (covered) continue;
        let under = false;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (uncoveredEls.has(p)) { under = true; break; }
        if (under) continue;
        const abs = cs.position === 'absolute' || cs.position === 'fixed';
        if (!abs && !hasVisibleBoundary(cs)) continue;
        const txt = cssText(el.innerText || el.textContent || '');
        if (txt.length < 2 && !el.querySelector('a,button,img,svg,canvas')) continue;
        const label = cssText(el.getAttribute('aria-label') || '').slice(0, 16) || txt.slice(0, 16) || cssText(el.id) || '未命名区域';
        layoutUncovered.push({
          name: label, tag: tag.toLowerCase(), reason: abs ? 'absolute' : 'unstyled-card',
          cls: String(el.className || '').slice(0, 60), w: Math.round(r.width), h: Math.round(r.height), text: txt.slice(0, 40),
        });
        uncoveredEls.add(el);
      }
    } catch (e) {}
    return {
      title: document.title || 'HTML 导入页',
      url: location.href,
      bodyFill: toHex(bodyCs.backgroundColor) || toHex(getComputedStyle(document.documentElement).backgroundColor) || '#FFFFFF',
      pageW: Math.max(320, Math.round(document.documentElement.scrollWidth || window.innerWidth)),
      pageH: Math.max(320, Math.round(document.documentElement.scrollHeight || window.innerHeight)),
      root: rootTree,
      contentBounds,
      behaviors,
      interactions: ixInteractions,
      interactionsSkipped: ixSkipped,
      semanticWidgets,
      layoutUncovered,
      nativeTables: nativeTableModels,
      nativeTableSkipped,
      canvasTotal: document.querySelectorAll('canvas').length,
      canvasSeen: (typeof window !== 'undefined' && window.__canvasSeen) || 0,
      hiddenBlocks,
      hiddenIncluded: hiddenIncludedInfo,
      hiddenPlaceholders,
      fixedBlocks,
      clippedBlocks,
      expandedScrolls,
      styleFallbacks,
      styleFallbackCounts: { ...styleFallbackCount },
      pageBg: (() => {
        try {
          const vpArea = Math.max(1, window.innerWidth * window.innerHeight);
          // 节点数兜底：大页面有 14 万个 div，逐个 getComputedStyle 会把采集卡死；
          // 页面级背景板都在文档靠前的位置，取前 MAX_BG_CANDIDATES 个候选足够。
          const MAX_BG_CANDIDATES = 8000;
          const cands = [document.body, document.documentElement];
          {
            let n = 0;
            for (const el of document.querySelectorAll('div,main,section,header,aside,article')) {
              if (n >= MAX_BG_CANDIDATES) break;
              cands.push(el); n++;
            }
          }
          const pathOf = (el) => {
            const parts = [];
            let cur = el;
            while (cur && cur !== document.body && parts.length < 8) {
              if (cur.id) { parts.unshift('#' + (window.CSS && CSS.escape ? CSS.escape(cur.id) : cur.id)); break; }
              const parent = cur.parentElement;
              if (!parent) break;
              const idx = [...parent.children].indexOf(cur) + 1;
              parts.unshift(cur.tagName.toLowerCase() + ':nth-child(' + idx + ')');
              cur = parent;
            }
            return parts.join(' > ');
          };
          let best = null;
          cands.forEach(el => {
            if (!el) return;
            let cs; try { cs = getComputedStyle(el); } catch (e) { return; }
            const bg = cs.backgroundImage || '';
            if (bg === 'none' || !(bg.includes('gradient') || bg.includes('url('))) return;
            const r = el.getBoundingClientRect();
            const area = Math.max(0, r.width) * Math.max(0, r.height);
            if (area < vpArea * 0.35) return;
            if (!best || area > best.area) best = { area, bg, el };
          });
          if (!best) return { hasGradient: false, hasImage: false, path: '', isBody: false };
          return {
            hasGradient: best.bg.includes('gradient'),
            hasImage: best.bg.includes('url('),
            path: best.el === document.body || best.el === document.documentElement ? '' : pathOf(best.el),
            isBody: best.el === document.body || best.el === document.documentElement,
          };
        } catch { return { hasGradient: false, hasImage: false, path: '', isBody: false }; }
      })(),
    };
}

function sanitizeColor(v) {
  if (!v) return undefined;
  const t = String(v).trim();
  if (!t || t === 'none' || t === 'transparent') return undefined;
  if (/^\$[a-z0-9_-]+$/i.test(t)) return t;
  const rgbm = t.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([0-9.]+)\s*)?\)/i);
  if (rgbm) {
    const h = (n) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0');
    const a = rgbm[4] === undefined ? '' : h(Number(rgbm[4]) * 255);
    return '#' + h(rgbm[1]) + h(rgbm[2]) + h(rgbm[3]) + a;
  }
  if (/^#([0-9a-f]{3,8})$/i.test(t)) return t;
  const hex = t.match(/#[0-9a-f]{6,8}/i);
  if (hex) return hex[0];
  return undefined;
}

// 在页面里跑：找出「切换视图」的那一组导航项，并逐个点一遍验证它真的换了内容。
// 只认三种明确信号，不猜：data-page / data-view / data-tab / data-nav，或 role=tab。
// 返回 [{ i, label, ok }]，ok 表示点下去内容区确实变了。
function detectNavViews() {
  const SELS = ['data-page', 'data-view', 'data-tab', 'data-nav'];
  const groups = new Map();
  for (const attr of SELS) {
    document.querySelectorAll('[' + attr + ']').forEach(el => {
      const p = el.parentElement;
      if (!p) return;
      const key = attr + '#' + (p.className || p.tagName);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(el);
    });
  }
  document.querySelectorAll('[role="tab"]').forEach(el => {
    const p = el.parentElement;
    if (!p) return;
    const key = 'role#' + (p.className || p.tagName);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(el);
  });

  let best = null;
  groups.forEach((arr, key) => {
    if (arr.length < 2 || arr.length > 12) return;
    const live = arr.filter(el => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width >= 16 && r.height >= 10;
    });
    if (live.length < 2) return;
    const labels = live.map(el => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim());
    const uniq = new Set(labels.filter(Boolean));
    if (uniq.size < live.length * 0.6) return; // 文字大量重复 → 不是导航
    if (!best || live.length > best.items.length) best = { key, items: live, labels };
  });
  if (!best) return [];

  // 点一遍，看主内容区的文字有没有变
  const sig = () => {
    const host = document.querySelector('.content, [class*="content"], main, #content') || document.body;
    return (host.innerText || '').replace(/\s+/g, '').slice(0, 400);
  };
  const out = [];
  const first = best.items.findIndex(el => /(^|\s)(active|is-active|selected|current|on)(\s|$)/.test(el.className || ''));
  for (let i = 0; i < best.items.length; i++) {
    const el = best.items[i];
    try {
      el.click();
      out.push({ i, label: best.labels[i], sig: sig() });
    } catch (e) {
      out.push({ i, label: best.labels[i], sig: '' });
    }
  }
  // 恢复初始状态
  try { best.items[first >= 0 ? first : 0].click(); } catch (e) {}

  const base = out[0] ? out[0].sig : '';
  return out.map(v => ({ i: v.i, label: v.label, distinct: v.sig !== base || v.i === 0 }));
}

function normalizeImportedTree(node, parentAbsX, parentAbsY, state) {
  if (!node) return null;
  // Collapsing pure wrapper containers with 1 child prevents deep empty nesting in RP/1 & Studio.
  // 表格组（isGroup）按结构语义保留，不能被单子容器塌陷吃掉。
  let cur = node;
  while (
    cur.kind === 'box'
    && !cur.tableGroup
    && !cur.fill
    && !cur.stroke
    && !cur.borderSides
    && !cur.shadow
    && !cur.shadows
    && !cur.gradient
    && cur.radius === undefined
    && cur.opacity === undefined
    && !cur.elementBg
    && Array.isArray(cur.children)
    && cur.children.length === 1
    && cur !== state.rootRef
    // 初始隐藏（run2-hidden）的块必须保留自己的节点，不然 hidden 标记会随单子容器塌陷丢掉。
    && !cur.hidden
    // 交互目标/触发元素必须保留自己的节点：被塌陷合并后，Axure 交互就没有可指向的元件了
    && !(state.interactionIds && cur.domId && state.interactionIds.has(cur.domId))
  ) {
    cur = cur.children[0];
  }

  let baseId = String(cur.domId || `html_${cur.kind.replace(/[^a-z0-9_]/gi, '_')}_${++state.seq}`)
    .replace(/[^A-Za-z0-9_-]/g, '_');
  if (!/^[A-Za-z_]/.test(baseId)) baseId = `n_${baseId}`;
  let id = baseId;
  let dup = 2;
  while (state.usedIds.has(id)) id = `${baseId}_${dup++}`;
  state.usedIds.add(id);

  // 相对父的一次取整：半像素网格下的差值是 0.5 的整数倍，四舍五入到整数后
  // 父子/兄弟共享同一基准，不再出现「父向下、子向上」叠出的 1px 缝。
  const relX = Math.round(cur.absX - parentAbsX);
  const relY = Math.round(cur.absY - parentAbsY);
  const out = {
    id,
    // rplang 节点白名单里没有 'vector'（E_NODE_TYPE）：矢量图先落 box，
    // 真有可转换路径时后面的 vectorImporter 分支再补 paths。
    type: (cur.kind === 'box' || cur.kind === 'vector') ? 'box' : cur.kind,
    // 负偏移是真实布局（负 margin、居中溢出、定位图标外挂），夹到 0 会让多个元件叠在父左上角；
    // 交给布局层按父内区叠加，Axure 也允许元件落在父边界外。
    // 根节点保留源页视口里的偏移（页面裁剪时是 bounds.x/y，例如 body padding 28px）；
    // 非裁剪页面 rootTree 从 (0,0) 起，absX/absY 本来就是 0，行为不变。
    x: cur === state.rootRef ? Math.round(cur.absX || 0) : relX,
    y: cur === state.rootRef ? Math.round(cur.absY || 0) : relY,
    w: Math.max(1, Math.round(cur.w)),
    h: Math.max(1, Math.round(cur.h)),
  };

  if (cur.domId && !state.nodesByDomId.has(cur.domId)) state.nodesByDomId.set(cur.domId, out);
  if (cur.nav) out.nav = cur.nav;
  if (cur.fixed) out.fixed = cur.fixed;
  if (cur.hidden) out.hidden = true;
  if (out.type === 'box') out.layout = 'stack';
  // 表格结构语义：table/tr 的组名即结构标记（layout.py 按「表格 N/表格行 N」前缀提升为
  // 原生编组）。rp1 的 rplang 白名单不接受 isGroup 扩展键（编译 E_PROPERTY），故只用 name。
  // 可读元件名：Axure 图层面板直接显示 name，采集 id（html_label_65）没法辨认。
  // 按「控件类型/标签语义 + 文本」给中文名，重名加序号；表格组名（cur.name）优先。
  if (!out.name) {
    const TAG_CN = { NAV:'导航', ASIDE:'侧边栏', HEADER:'页头', FOOTER:'页脚', MAIN:'主内容', SECTION:'区块', ARTICLE:'文章', FORM:'表单', TABLE:'表格', THEAD:'表头', TBODY:'表体', TR:'表格行', TD:'单元格', TH:'表头格', UL:'列表', OL:'列表', LI:'列表项', DL:'描述列表', FIGURE:'图片区', FIGCAPTION:'图注', DIALOG:'弹窗', LABEL:'标签', BUTTON:'按钮', A:'链接', INPUT:'输入框', SELECT:'下拉框', TEXTAREA:'多行文本', IMG:'图片', SVG:'图标', CANVAS:'图形', VIDEO:'视频', DETAILS:'折叠面板', SUMMARY:'折叠标题', P:'文字', SPAN:'文字', H1:'标题', H2:'标题', H3:'标题' };
    const KIND_CN = { label:'文字', image:'图片', vector:'图形', divider:'分割线', table:'表格', row:'表格行', cell:'单元格', checkbox:'复选框', radio:'单选框', button:'按钮', input:'输入框', textarea:'多行文本', combobox:'下拉框', listbox:'列表框' };
    const trimName = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 10);
    // 语义命名（能力 5）：从子树文本补语义——区块-设置、标签-高优先级、图标-关闭、圆点、头像、缩略图
    const subTxt = (n) => {
      if (!n || typeof n !== 'object') return '';
      if (typeof n.text === 'string' && n.text.trim()) return n.text;
      for (const k of (n.children || [])) { const t = subTxt(k); if (t) return t; }
      return '';
    };
    const firstTxt = trimName(subTxt(cur));
    let nm = '';
    if (cur.kind === 'label') nm = trimName(cur.text) || (firstTxt ? '装饰-' + firstTxt : '文字');
    else if (cur.kind === 'button') nm = trimName(cur.text) || (cur.alt ? trimName(cur.alt) : (firstTxt ? '按钮-' + firstTxt : '按钮'));
    else if (cur.kind === 'image') { const a = String(cur.alt || ''); nm = (a && a !== 'CANVAS_HIT' && a !== 'emoji-icon' && !a.startsWith('http')) ? trimName(a) : ((Number(cur.w) || 0) <= 40 && (Number(cur.h) || 0) <= 40 ? '图标' : '图片'); }
    else if (cur.kind === 'box' || cur.kind === 'vector') {
      const t = (cur.tag || '').toUpperCase();
      const w0 = Number(cur.w) || 0, h0 = Number(cur.h) || 0, r0 = Number(cur.radius) || 0;
      const hasImg = (cur.children || []).some(k => k && k.kind === 'image');
      if (cur.kind === 'vector') nm = (t === 'SVG' ? '图标' : '图形') + (firstTxt ? '-' + firstTxt : '');
      else if (w0 <= 12 && h0 <= 12 && r0 >= 4) nm = '圆点';
      else if (w0 <= 48 && h0 <= 48 && r0 >= 12 && hasImg) nm = '缩略图';
      else if (w0 <= 48 && h0 <= 48 && r0 >= 10 && firstTxt) nm = '头像';
      else if (h0 <= 30 && r0 >= 6 && firstTxt) nm = '标签-' + firstTxt;
      else {
        const base = TAG_CN[t] || '区块';
        if (base === '区块') nm = firstTxt ? ('区块-' + firstTxt) : '区块';
        else if ((base === '文章' || base === '表单' || base === '列表项') && firstTxt) nm = base + '-' + firstTxt;
        else nm = base;
      }
    } else nm = KIND_CN[cur.kind] || '区块';
    if (!nm) nm = '区块';
    state.nameCount = state.nameCount || new Map();
    const n = (state.nameCount.get(nm) || 0) + 1;
    state.nameCount.set(nm, n);
    out.name = n > 1 ? nm + ' ' + n : nm;
    if (process.env.PROTO_DEBUG) console.error('[nm]', cur.kind, cur.tag || '', '->', out.name);
  }
  if (cur.name) out.name = cur.name;
  const safeFill = sanitizeColor(cur.fill);
  if (safeFill) {
    out.fill = safeFill;
    state.bgHistogram.set(safeFill, (state.bgHistogram.get(safeFill) || 0) + 1);
  }
  if (cur.radius !== undefined) out.radius = cur.radius;
  const safeStroke = sanitizeColor(cur.stroke);
  if (safeStroke) out.stroke = safeStroke;
  if (cur.strokeWidth) out.strokeWidth = cur.strokeWidth;
  if (cur.borderSides !== undefined && cur.borderSides !== null) {
    const bs = cur.borderSides;
    if (typeof bs === 'number') out.borderSides = bs;
    else {
      // 边掩码约定必须与 proto_engine/layout.py `_node_border_sides` / make_axvg_vector_shape、
      // native-scene.mjs（DOA 80）一致：left=1 top=2 right=4 bottom=8。
      // 旧表把 top/right/bottom/left 写成 1/2/4/8（左边=8 被 layout 解成 bottom、右边=2 被解成 top）：
      // 于是 u9 引用的左竖线变成署名下方横线、u6 统计的右竖线变成顶边横线、u3 卡片标题左竖线变下划线。
      const map = { left: 1, top: 2, right: 4, bottom: 8 };
      let mask = 0;
      for (const tok of String(bs).toLowerCase().split(/[\s,]+/)) {
        if (map[tok]) mask |= map[tok];
      }
      if (mask) out.borderSides = mask;
    }
  }
  // RP/1 的 shadow 属性既接受 CSS 串也接受结构化数组；优先给数组，让 Axure 用原生阴影效果（可编辑）
  // 弱阴影（极淡、几乎不动的）不值得为它把整块栅格化成位图：
  // 可编辑性的损失远大于那点视觉。只有明显阴影才保留。
  if (Array.isArray(cur.shadows) && cur.shadows.length) {
    const strong = cur.shadows.filter(sh => {
      const blur = Number(sh.blur) || 0;
      const dy = Math.abs(Number(sh.y) || 0);
      const al = sh.opacity === undefined ? 1 : Number(sh.opacity);
      const spread = Number(sh.spread) || 0;
      // 淡阴影三档判据：①贴身细影 ②大半径但极淡 ③负 spread（收缩，几乎看不见）。
      // 命中就算「不值得为它整块栅格化」——1176×319 的表格容器变成一张位图，
      // 可编辑性损失远大于那点视觉。
      if (blur <= 6 && dy <= 2 && al <= 0.12) return false;
      if (al <= 0.14 && blur <= 32 && spread <= -6) return false;
      return true;
    });
    if (strong.length) out.shadow = strong;
  }
  else if (cur.shadow) out.shadow = cur.shadow;
  if (cur.gradient) out.gradient = cur.gradient;
  if (cur.opacity !== undefined) out.opacity = cur.opacity;
  // 样式兜底用的附加信息（layout 消费；rplang 白名单已放行）：
  //   cornerRadii 四角独立圆角、borderDetail 逐边颜色/线宽/虚实、z 层叠顺序
  if (Array.isArray(cur.cornerRadii) && cur.cornerRadii.length === 4) out.cornerRadii = cur.cornerRadii.slice();
  if (Array.isArray(cur.borderDetail) && cur.borderDetail.length) out.borderDetail = cur.borderDetail;
  if (typeof cur.z === 'number' && Number.isFinite(cur.z)) out.z = cur.z;

  // 图表级 SVG：把精确路径挂到 out.paths，交给 native-scene 写成 Axure 自定义形状
  // （Shape:300 + ControlPoints），不 return，位置/尺寸/颜色继续走正常 box 流程。
  // R2v：每个 vector 节点只承载「一组同画法」的路径（浏览器侧已按 fill/stroke 分组）；
  // 纯描边路径先轮廓化成填充多边形，Axure 才画得出 1px 网格线与 2.5px 折线。
  if (cur.kind === 'vector' && Array.isArray(cur.paths) && cur.paths.length && state.vectorImporter) {
    const vbW = cur.vbW || cur.w || 1, vbH = cur.vbH || cur.h || 1;
    const subpaths = [];
    let vFill = null, vStroke = null, vSw = 0, outlined = 0, flattened = 0;
    const pushRing = (ring, closed, hole, mat) => {
      const mf = mat
        ? q => ({ x: q.x * mat[0] + mat[1], y: q.y * mat[2] + mat[3] })
        : q => ({ x: q.x, y: q.y });
      const pts = (ring || []).map(pt => {
        const m = mf(pt);
        const o = { x: Math.round((m.x / vbW) * 10000) / 10000, y: Math.round((m.y / vbH) * 10000) / 10000 };
        if (pt.in) { const mi = mf(pt.in); o.in = { x: mi.x / vbW, y: mi.y / vbH }; }
        if (pt.out) { const mo = mf(pt.out); o.out = { x: mo.x / vbW, y: mo.y / vbH }; }
        return o;
      }).filter(pt => Number.isFinite(pt.x) && Number.isFinite(pt.y));
      if (pts.length < 2) return false;
      subpaths.push({ closed: Boolean(closed), hole: Boolean(hole), points: pts });
      return true;
    };
    for (const pth of cur.paths.slice(0, 40)) {
      let sp = [];
      try { sp = state.vectorImporter(pth.d) || []; } catch { sp = []; }
      if (!sp.length) continue;

      const strokeOnly = !pth.fill && pth.stroke;
      if (strokeOnly) {
        // 描边 → 填充轮廓。轮廓器内部先展平贝塞尔，输出的点列已经是折线。
        let rings = [];
        if (state.strokeOutliner) {
          try { rings = state.strokeOutliner(sp, pth.sw || 1, pth.dash || null, pth.dashOffset || 0) || []; } catch { rings = []; }
        }
        if (!rings.length) continue;          // 轮廓化失败：这条描边宁可不画，也不能画成错的多边形
        outlined++;
        for (const ring of rings) pushRing(ring.points, true, Boolean(ring.hole), pth.mat);
        if (!vFill) vFill = pth.stroke;
        if (!vStroke) { vStroke = pth.stroke; vSw = pth.sw || 1; }
        if (subpaths.length >= 200) break;
        continue;
      }
      // 实心图形：弧线/贝塞尔先展平成折线点，否则圆环会退化成一个六边形
      if (state.vectorFlattener) {
        sp = sp.map(one => {
          try {
            const ring = state.vectorFlattener(one, 14) || [];
            if (ring.length >= 2) return { closed: one.closed, hole: one.hole, points: ring };
          } catch {}
          return one;
        });
        flattened++;
      }
      for (const one of sp) {
        pushRing(one.points, one.closed, one.hole, pth.mat);
        if (!vFill && pth.fill) vFill = pth.fill;
        if (!vStroke && pth.stroke) { vStroke = pth.stroke; vSw = pth.sw || 1; }
      }
      if (subpaths.length >= 200) break;
    }
    if (process.env.PROTO_DEBUG) console.error('[vector] built', subpaths.length, 'subpaths (outlined', outlined, 'flattened', flattened, ') for', cur.name || '?');
    if (subpaths.length) {
      out.type = 'box';            // 浏览器侧给的是 kind:'vector'，这里必须落回合法组件类型
      out.layout = 'stack';
      out.paths = subpaths;
      delete out.children;          // 路径已经代表整张图，子孙节点不再单独出（否则会被 group 化吞掉 paths）
      // 轮廓化之后颜色一律走 fill：描边色已经变成多边形自己的面积颜色
      const paintColor = vFill || vStroke;
      if (paintColor) { out.fill = paintColor; delete out.stroke; delete out.strokeWidth; }
      else if (vStroke) { out.stroke = vStroke; out.strokeWidth = vSw; delete out.fill; }
    }
  }
  if (cur.kind === 'image') {
    if (cur.dataUrl && state.assetsDir) {
      const m = cur.dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
      if (m) {
        const buf = Buffer.from(m[2], 'base64');
        const hash = createHash('sha1').update(buf).digest('hex').slice(0, 12);
        const prefix = cur.isSvg ? 'html-svg' : 'html-img';
        const fileName = `${prefix}-${hash}.${m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()}`;
        const assetAbs = join(state.assetsDir, fileName);
        mkdirSync(state.assetsDir, { recursive: true });
        if (!existsSync(assetAbs)) writeFileSync(assetAbs, buf);
        out.src = `assets/${fileName}`;
        state.savedAssets.push(out.src);
        if (cur.isSvg) state.svgCount++;
        else state.imageCount++;
      }
    }
    // object-fit 语义已在 imgToDataUrl 里固化为「按框比例裁好的像素」；
    // Axure 侧的 patternFillType 枚举没有可靠文档，硬猜会画出比拉伸更糟的图，
    // 所以这里不往 DSL 写 fit（RP/1 的 image 属性白名单也不含它）。
    if (!out.src) {
      out.type = 'box';
      out.fill = out.fill || '#E2E8F0';
    } else {
      // RP/1 的 image 属性白名单不含 fill / stroke / strokeWidth / borderSides（Axure 图片没有
      // 底色与描边概念）：图片铺满框后底色本来就看不见，描边由外层容器画即可。
      // 留着会让编译报 E_PROPERTY —— 长页面里带 background / border 的 img 一定会踩到。
      delete out.fill;
      delete out.stroke;
      delete out.strokeWidth;
      delete out.borderSides;
    }
  } else if (cur.kind === 'divider') {
    out.color = cur.color || '#CBD5E1';
  } else if (cur.kind === 'checkbox' || cur.kind === 'radio') {
    state.formControlCount++;
    out.text = cur.text || '';
    out.checked = Boolean(cur.checked);
    if (cur.group) out.group = cur.group;
    if (cur.disabled) out.disabled = true;
    if (cur.color) out.color = cur.color;
    if (cur.fontSize) out.fontSize = cur.fontSize;
  } else if (cur.kind === 'combobox') {
    state.formControlCount++;
    out.options = cur.options;
    out.selectedIndex = cur.selectedIndex ?? 0;
    if (cur.disabled) out.disabled = true;
    if (cur.color) out.color = cur.color;
    if (cur.fontSize) out.fontSize = cur.fontSize;
  } else if (cur.kind === 'input') {
    state.formControlCount++;
    if (cur.multiline) out.multiline = true;
    if (cur.value) out.value = cur.value;
    if (cur.placeholder) out.placeholder = cur.placeholder;
    if (cur.maxLength && !cur.multiline) out.maxLength = cur.maxLength;
    if (cur.readOnly) out.readOnly = true;
    if (cur.disabled) out.disabled = true;
    if (cur.color) out.color = cur.color;
    if (cur.fontSize) out.fontSize = cur.fontSize;
  } else if (cur.kind === 'button') {
    state.formControlCount++;
    // Axure 按钮默认样式自带白色填充；CSS 里没有底色的透明按钮（悬停/幽灵按钮、链接按钮）必须显式透明，
    // 否则会在深色渐变背景上变成白底白字。
    if (!cur.fill && !cur.gradient) out.fill = '#FFFFFF00';
    out.text = cur.text || '按钮';
    if (cur.color) out.color = cur.color;
    if (cur.fontSize) out.fontSize = cur.fontSize;
    if (cur.fontWeight) out.fontWeight = cur.fontWeight;
    if (cur.fontFamily) out.fontFamily = cur.fontFamily;
    for (const k of ['italic', 'underline', 'strikethrough', 'letterSpacing', 'verticalAlign', 'whiteSpace',
      'textOverflow', 'wordBreak', 'textTransform', 'textShadow']) {
      if (cur[k] !== undefined && cur[k] !== false && cur[k] !== '') out[k] = cur[k];
    }
    if (cur.disabled) out.disabled = true;
  } else if (cur.kind === 'label' || cur.kind === 'paragraph') {
    out.text = cur.text || '';
    if (cur.color) {
      out.color = cur.color;
      state.textHistogram.set(cur.color, (state.textHistogram.get(cur.color) || 0) + 1);
    }
    if (cur.fontSize) out.fontSize = cur.fontSize;
    if (cur.fontWeight) out.fontWeight = cur.fontWeight;
    if (cur.spans) out.spans = cur.spans;
    if (cur.textPaddingX !== undefined) out.textPaddingX = cur.textPaddingX;
    for (const k of ['textPaddingLeft', 'textPaddingRight', 'textPaddingTop', 'textPaddingBottom']) {
      if (cur[k] !== undefined) out[k] = cur[k];
    }
    if (cur.lineHeight) out.lineHeight = cur.lineHeight;
    if (cur.textAlign) out.align = cur.textAlign;
    if (cur.fontFamily) out.fontFamily = cur.fontFamily;
    for (const k of ['italic', 'underline', 'strikethrough', 'letterSpacing', 'verticalAlign', 'whiteSpace',
      'textOverflow', 'maxLines', 'wordBreak', 'textTransform', 'textShadow']) {
      if (cur[k] !== undefined && cur[k] !== false && cur[k] !== '') out[k] = cur[k];
    }
  }

  if (cur.rotation !== undefined && cur.rotation !== null) out.rotation = cur.rotation;

  // 带矢量路径的节点不能再收子节点：paths 已经代表整张图，收了子节点会被容器分支吞掉
  if (Array.isArray(cur.children) && cur.children.length > 0 && out.type === 'box' && !out.paths) {
    out.children = cur.children
      .map(ch => normalizeImportedTree(ch, cur.absX, cur.absY, state))
      .filter(Boolean);
    if (state.parentOf) for (const ch of out.children) state.parentOf.set(ch.id, out);
  }
  // 元素级背景图：最底层补一张图片子节点（layout 里排在文字/子内容之下）。
  if (cur.elementBg && out.type === 'box' && !out.paths) {
    const bgNode = normalizeImportedTree({
      kind: 'image', dataUrl: cur.elementBg, alt: 'ELEMENT_BG', absX: cur.absX, absY: cur.absY, w: cur.w, h: cur.h, domId: null,
    }, cur.absX, cur.absY, state);
    if (bgNode) {
      out.children = out.children || [];
      out.children.unshift(bgNode);
      if (state.parentOf) state.parentOf.set(bgNode.id, out);
    }
  }
  state.nodeCount++;
  if (process.env.PROTO_DEBUG && out.paths) console.error('[out.paths]', out.id, out.type, 'n=', out.paths.length);
  return out;
}

// R4：把交互采集结果写成 RP/1 的显式交互（show/hide/toggle + 悬停显隐），
// 并给「初始不可见」的目标节点打 hidden —— 不打的话打开原型会看到所有面板与弹窗同时铺在页面上。
// 只做静态可判定的四类（details / aria 标签页 / 弹窗 / :hover 菜单），推不出来的由采集端记入 skipped。
function applyImportedInteractions(interactions, state, { panels = false, modals = false } = {}) {
  const report = { detected: 0, converted: 0, dropped: 0, items: [] };
  if (!Array.isArray(interactions) || !interactions.length) return report;
  const nodeOf = id => (id ? (String(id) === 'root' ? (state.rootNode || null) : state.nodesByDomId.get(String(id)) || null) : null);
  const push = (node, event, action) => {
    if (!node) return;
    if (!node.on) node.on = {};
    if (!node.on[event]) node.on[event] = [];
    node.on[event].push(action);
  };
  // modals 开关（仅 11 产物，由调用方决定）：采集端新补的弹窗动作可能与
  // importHtmlBehaviors 对同一 onclick 生成的动作重复，这里按 type+target 去重。
  // 开关关闭时不走这条路径，产物与改动前保持一致。
  const pushModal = (node, event, action) => {
    if (modals && node && node.on && Array.isArray(node.on[event])
      && node.on[event].some(a => a && a.type === action.type && a.target === action.target)) return;
    push(node, event, action);
  };
  // 动态浮层（探针真正打开后采集到的菜单/弹窗）在 Axure 里是平铺的：容器被隐藏 ≠ 里面的内容跟着隐藏。
  // 所以「初始隐藏 / 显示 / 隐藏」必须作用到整棵子树，否则弹窗内容会漏在主页面上、关掉容器后还会残留。
  const descendantsOf = (node) => {
    const out = [];
    const queue = [...((node && node.children) || [])];
    while (queue.length) {
      const c = queue.shift();
      if (!c) continue;
      out.push(c);
      if (Array.isArray(c.children)) queue.push(...c.children);
    }
    return out;
  };
  const subtreeOf = (nodes) => {
    const seen = new Set();
    const out = [];
    for (const n of nodes) {
      if (!n) continue;
      for (const x of [n, ...descendantsOf(n)]) if (!seen.has(x.id)) { seen.add(x.id); out.push(x); }
    }
    return out;
  };
  // 这几种交互操作的「目标」是浮层容器，容器的显示/隐藏要连带它的后代一起
  const subtreeKind = k => k === 'probe-show' || k === 'probe-hide' || k === 'probe-toggle' || k === 'probe-reveal' || k === 'modal' || k === 'modal-close' || k === 'form';
  // 弹窗遮罩若是一个包住卡片/表单的大容器（如 .overlay 内含 .modal），把 hide 绑在大容器上会让
  // 点击卡片内部也向上冒泡触发关闭（u5/u10 复测：点输入框/标题/文本整窗关闭）。此时改绑到该容器的
  // 整幅背景子形状（leaf 且面积≈容器，如 bg-...）：只有点遮罩空白处才命中它，点卡片内容不命中。
  const maskBgNodes = [];   // 遮罩底形（新建）记录：交互处理末尾强制清 hidden，避免它随原容器被 OnLoad 隐藏导致遮罩消失
  const maskHostOf = (node) => {
    if (!node || !Array.isArray(node.children) || !node.children.length) return null;
    if (!(Number(node.w) > 0 && Number(node.h) > 0)) return null;
    if (subtreeOf([node]).length - 1 < 6) return null;
    for (const ch of node.children) {
      const leaf = !Array.isArray(ch.children) || ch.children.length === 0;
      if (leaf && ch.w >= node.w * 0.85 && ch.h >= node.h * 0.85) return ch;
    }
    // 背景是容器自身的 fill（没有独立背景子形状，如 .overlay 含 .modal）：把 fill 拆成一个最底层的
    // 遮罩底形状，hide 绑到它上面——点遮罩空白命中它，点卡片/表单（在它上面）不会命中，也不会冒泡到它。
    if (node.fill || node.gradient) {
      const bgId = `${node.id}__maskbg`;
      const existing = node.children.find(ch => ch && ch.id === bgId);
      if (existing) return existing;
      const bg = {
        id: bgId, type: 'box', name: `bg-${node.name || node.id}`,
        x: 0, y: 0, w: node.w, h: node.h,
        ...(node.fill ? { fill: node.fill } : {}),
        ...(node.gradient ? { gradient: node.gradient } : {}),
      };
      delete node.fill;
      delete node.gradient;
      node.children.unshift(bg);
      maskBgNodes.push(bg);
      try { if (state.parentOf) state.parentOf.set(bg.id, node); } catch (e) {}
      return bg;
    }
    return null;
  };
  // 行内展开/收起（probe-toggle，如 u7 查看详情）的隐藏目标如果嵌在卡片等容器里，展开后会被后续兄弟卡片盖住
  // （Axure 不会随显隐重排，后绘制的卡片在上层）。把这类目标连同子树提升到页面顶层末尾（坐标换算成页面绝对坐标），
  // 展开时它显示在所有内容之上——位置与收起态布局不变，也不会像展开态采集那样留出大片空白。
  const liftToggleTarget = (n) => {
    try {
      const root = state.rootNode;
      if (!root || !n || n === root) return;
      const p = state.parentOf?.get(n.id);
      if (!p || p === root) return;
      for (let a = p; a && a !== root; a = state.parentOf?.get(a.id)) {
        if (a.type === 'dynamic-panel' || a.type === 'panel') return;
      }
      let dx = 0, dy = 0;
      for (let a = p; a && a !== root; a = state.parentOf?.get(a.id)) { dx += Number(a.x) || 0; dy += Number(a.y) || 0; }
      if (Array.isArray(p.children)) p.children = p.children.filter(ch => ch !== n);
      n.x = (Number(n.x) || 0) + dx;
      n.y = (Number(n.y) || 0) + dy;
      root.children = Array.isArray(root.children) ? root.children : [];
      root.children.push(n);
      state.parentOf?.set(n.id, root);
    } catch (e) {}
  };
  // 文本变化 → set-text 的（目标节点，新文本）：优先按 domId；行内 span 被合并进段落时，
  // 按旧文案在 scope 内找到包含它的最小文字元件，把旧文案整段替换成新文案。
  const pickTextTarget = (st, scopeRoots) => {
    const text = String(st.text == null ? '' : st.text);
    const from = st.from != null ? String(st.from) : '';
    const n0 = nodeOf(st.domId) || (st.parentId ? nodeOf(st.parentId) : null);
    if (n0) {
      const tx0 = String(n0.text == null ? '' : n0.text);
      // 目标元件文本含旧文案 → 旧→新替换；已是新文案（默认态）→ 写它自己的文本；否则直接写新文案
      if (from && tx0.includes(from) && tx0 !== from) return { n: n0, text: tx0.split(from).join(text) };
      if (tx0.includes(text)) return { n: n0, text: tx0 };
      return { n: n0, text: tx0 && from && tx0.length > from.length ? tx0.split(from).join(text) : text };
    }
    if (!from) return null;
    const roots = scopeRoots && scopeRoots.length ? scopeRoots : [state.rootNode];
    const cands = [];
    for (const root of roots) for (const t of subtreeOf([root])) {
      if (!t || (t.type !== 'label' && t.type !== 'paragraph' && t.type !== 'button')) continue;
      const tx = String(t.text == null ? '' : t.text);
      if (tx.includes(from)) cands.push(t);
    }
    if (cands.length) {
      cands.sort((a, b) => String(a.text).length - String(b.text).length);
      const nn = cands[0];
      return { n: nn, text: String(nn.text == null ? '' : nn.text).split(from).join(text) };
    }
    // 过渡后的文案恰好就是原生稿的默认文本（如 u2 年付→月付回到默认月付态）：from 是另一状态的文本、
    // 找不到；改按新文案匹配默认节点，set-text 写它自己的默认文本，用于从另一状态切回来。
    if (text) {
      const cands2 = [];
      for (const root of roots) for (const t of subtreeOf([root])) {
        if (!t || (t.type !== 'label' && t.type !== 'paragraph' && t.type !== 'button')) continue;
        const tx = String(t.text == null ? '' : t.text);
        if (tx.includes(text)) cands2.push(t);
      }
      if (cands2.length) {
        cands2.sort((a, b) => String(a.text).length - String(b.text).length);
        return { n: cands2[0], text: String(cands2[0].text == null ? '' : cands2[0].text) };
      }
    }
    return null;
  };
  // 预先算出「初始隐藏」的整棵子树（右键动作分发时要把这些浮层内部的元件排除掉）
  const initialHiddenIds = new Set();
  for (const ix of interactions) {
    if (!ix.initiallyHidden || !subtreeKind(ix.kind)) continue;
    const ns = (ix.targetIds || []).map(nodeOf);
    for (const n of subtreeOf(ns)) initialHiddenIds.add(n.id);
  }
  // ── M4b：表单校验（原生 cases）与弹窗关闭复位 ────────────────────────────────
  // 表单约束 → Axure 原生条件谓词（与 native-condition.mjs 的编辑态谓词边界对齐）：
  //   必填空值：GetWidgetText / GetSelectedOption == ""；checkbox/radio：GetCheckState == false
  //   长度：length(v) 比较数字 → GetWidgetValueLength 比较数字（条件构建器可编辑）
  //   格式（email / pattern）：换算成 contains / startsWith / charAt / indexOf 组成的公式条件
  //   （Axure 原生 STO 公式，仍写入 case.when；条件构建器里不可逐项编辑）
  const reportWarnings = [];
  const presentAst = f => ({ op: '!=', left: { widget: { ref: f.node.id } }, right: '' });
  const textRef = f => ({ widget: { ref: f.node.id } });
  const astAnd = (a, b) => (a ? (b ? { op: '&&', left: a, right: b } : a) : b);
  const astOr = (a, b) => (a ? (b ? { op: '||', left: a, right: b } : a) : b);
  const patternClassSet = cls => {
    let set = '';
    for (let i = 0; i < cls.length; i++) {
      if (cls[i] === '\\') return null;
      if (i + 2 < cls.length && cls[i + 1] === '-') {
        const a = cls.charCodeAt(i), b = cls.charCodeAt(i + 2);
        if (b < a || b - a > 64) return null;
        for (let c = a; c <= b; c++) set += String.fromCharCode(c);
        i += 2;
      } else set += cls[i];
    }
    return set;
  };
  // 保守地把常见 HTML pattern 翻译成 valid 条件（AST）；做不到就返回 unsupported 原因（调用处 warning）。
  const translatePattern = pattern => {
    if (typeof pattern !== 'string' || !pattern) return { unsupported: 'pattern 为空' };
    const head = pattern.startsWith('^'), tail = pattern.endsWith('$');
    if (!head || !tail) return { unsupported: 'pattern 未同时以 ^ 开头、$ 结尾' };
    const body = pattern.slice(1, -1);
    if (!body) return { unsupported: 'pattern 为空串' };
    if (/[|()*+?]/.test(body)) return { unsupported: '含 |、分组、*、+、? 等复杂结构' };
    const tokens = [];
    for (let i = 0; i < body.length;) {
      let set = null;
      if (body[i] === '\\' && body[i + 1] === 'd') { set = '0123456789'; i += 2; }
      else if (body[i] === '\\' && body[i + 1] === 'w') { set = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_'; i += 2; }
      else if (body[i] === '[') {
        const end = body.indexOf(']', i);
        if (end < 0) return { unsupported: '字符集缺少 ]' };
        const inner = body.slice(i + 1, end);
        if (inner === '\\d') set = '0123456789';
        else set = patternClassSet(inner);
        if (!set) return { unsupported: `字符集 [${inner}] 过大或包含转义，无法展开为字面集合` };
        i = end + 1;
      } else if (body[i] === '\\') {
        if (i + 1 >= body.length) return { unsupported: '转义不完整' };
        set = body[i + 1]; i += 2;
      } else if (body[i] === '{' || body[i] === '}') return { unsupported: '量词位置不合法' };
      else { set = body[i]; i += 1; }
      let count = 1;
      if (body[i] === '{') {
        const m = /^\{(\d+)\}/.exec(body.slice(i));
        if (!m) return { unsupported: '只支持 {n} 形式的确切量词' };
        count = Number(m[1]);
        if (!(count >= 1) || count > 64) return { unsupported: `量词 {n} 超出可表达范围（${m[1]}）` };
        i += m[0].length;
      } else if (body[i] === '*' || body[i] === '+' || body[i] === '?') {
        return { unsupported: '变长量词（* + ?）无法在原生条件里逐位展开' };
      }
      tokens.push({ set, count });
    }
    if (!tokens.length) return { unsupported: '没有可解析的字符片段' };
    const total = tokens.reduce((n, t) => n + t.count, 0);
    let valid = { op: '==', left: { fn: 'length', args: [textRef({ node: { id: '__ID__' } })] }, right: total };
    // 长度条件（稍后用真实字段替换 __ID__）
    let pos = 0;
    const parts = [valid];
    for (const t of tokens) {
      for (let k = 0; k < t.count; k++, pos++) {
        const at = { fn: 'charAt', args: [{ widget: { ref: '__ID__' } }, pos] };
        if (t.set.length === 1) parts.push({ op: '==', left: at, right: t.set });
        else parts.push({ op: '>=', left: { fn: 'indexOf', args: [t.set, at] }, right: 0 });
      }
    }
    valid = parts.reduce((a, b) => astAnd(a, b), null);
    return { valid, length: total };
  };
  const bindPatternAst = (ast, id) => JSON.parse(JSON.stringify(ast).replaceAll('__ID__', id));
  const resetActionsFor = (resets, prefixOf) => {
    const acts = [];
    const seen = new Set();
    for (const c of resets || []) {
      const n = nodeOf(c.domId);
      if (!n) { reportWarnings.push(`弹窗复位：控件 ${c.domId} 没有对应元件，已跳过`); continue; }
      const target = prefixOf ? prefixOf(n) : n.id;
      if (c.kind === 'checkbox' || c.kind === 'radio') {
        if (n.type !== 'checkbox' && n.type !== 'radio') { reportWarnings.push(`弹窗复位：「${n.name || n.id}」不是勾选控件，无法 set-check`); continue; }
        const k = `check:${target}`; if (seen.has(k)) continue; seen.add(k);
        acts.push({ type: 'set-check', target, checked: !!c.checked });
      } else if (c.kind === 'combobox') {
        if (n.type !== 'combobox') { reportWarnings.push(`弹窗复位：「${n.name || n.id}」不是下拉框，无法 set-option`); continue; }
        const k = `opt:${target}`; if (seen.has(k)) continue; seen.add(k);
        acts.push({ type: 'set-option', target, value: String(c.value || '') });
      } else if (c.multiline || n.multiline) {
        reportWarnings.push(`弹窗复位：「${n.name || n.id}」是多行文本框，原生 set-text 只支持单行 TextBox/VectorShape，未生成复位动作`);
      } else if (n.type === 'input') {
        const k = `text:${target}`; if (seen.has(k)) continue; seen.add(k);
        acts.push({ type: 'set-text', target, text: String(c.value ?? '') });
      } else {
        reportWarnings.push(`弹窗复位：「${n.name || n.id}」类型 ${n.type} 不支持原生复位`);
      }
    }
    return acts;
  };
  // 每个控件字段的校验规则（按源页顺序；每个违规一个 case，最后 else = 合法）
  const formCasesFor = ix => {
    const fields = [];
    for (const f of ix.fields || []) {
      const node = nodeOf(f.domId);
      if (!node) { reportWarnings.push(`表单控件「${f.label || f.domId}」没有对应的可编辑元件，已跳过它的校验`); continue; }
      if (!['input', 'combobox', 'checkbox', 'radio'].includes(node.type)) { reportWarnings.push(`表单控件「${f.label || f.domId}」类型 ${node.type} 不支持原生校验，已跳过`); continue; }
      fields.push({ ...f, node });
    }
    if (!fields.length) return null;
    const errNodes = fields.map(f => (f.errorDomId ? nodeOf(f.errorDomId) : null));
    const successNode = ix.successDomId ? nodeOf(ix.successDomId) : null;
    const formNode = ix.formDomId ? nodeOf(ix.formDomId) : null;
    // 初始隐藏时整棵子树都被打上 hidden（Axure 里容器隐藏不会连带隐藏子元件），
    // 因此显示/隐藏错误提示与成功块时必须覆盖整棵子树，否则只显示一个空壳（u1/u3/u6 复测发现）。
    const subtreeVis = (node, type) => (node ? subtreeOf([node]).map(x => ({ type, target: x.id, duration: 0 })) : []);
    const hideAllErrors = errNodes.filter(Boolean).flatMap(n => subtreeVis(n, 'hide'));
    const hideSuccess = subtreeVis(successNode, 'hide');
    // 成功块在表单外时才隐藏表单容器（成功块在表单内会被一起藏掉，u1 源页本身也保留表单）；
    // 没有可编辑表单容器就不猜，改为如实 warning。
    const canHideForm = !!(successNode && !ix.successInsideForm);
    const hideForm = canHideForm && formNode ? subtreeVis(formNode, 'hide') : [];
    // 成功块在表单外时，源页是「隐藏表单→卡片收缩→成功块出现在原表单位置」。Axure 静态稿不会重排，
    // 成功块若停在初始隐藏时的坐标（常在卡片/页脚下方），提交后会被遮住或滑出首屏（u3/u6 复测）。
    // 把它移到表单容器的位置（同父坐标系换算），提交后成功提示出现在用户眼前。
    if (successNode && formNode && !ix.successInsideForm) {
      const absOf = (n) => {
        let x = Number(n.x) || 0, y = Number(n.y) || 0, p = state.parentOf?.get(n.id), guard = 0;
        while (p && p !== state.rootNode && guard++ < 40) { x += Number(p.x) || 0; y += Number(p.y) || 0; p = state.parentOf?.get(p.id); }
        return { x, y };
      };
      const fm = absOf(formNode), sm = absOf(successNode);
      if (sm.y > fm.y + 2) {
        const par = state.parentOf?.get(successNode.id) || state.rootNode;
        const pa = absOf(par);
        successNode.x = Math.round(fm.x - pa.x);
        successNode.y = Math.round(fm.y - pa.y);
      }
    }
    // 每个 {cases} 数组是一组独立的 if/else-if；多组并列写入事件数组即可同时判断多个字段。
    const groups = [];
    groups.push({ cases: [{ label: '重置错误提示', actions: [...hideAllErrors, ...hideSuccess] }] });
    const fieldGroups = new Map();
    const violationWheres = [];
    const pushViolation = (f, when, label) => {
      const acts = [];
      const fi = fields.indexOf(f);
      const en = errNodes[fi];
      if (en) acts.push(...subtreeVis(en, 'show'));
      if (f.node.type === 'input' || f.node.type === 'combobox') acts.push({ type: 'focus', target: f.node.id });
      if (!en && f.errorDomId && !String(f.errorText || '').trim()) {
        reportWarnings.push(`表单控件「${f.label || f.domId}」的错误提示文案由脚本运行时写入（静态采集为空，未入稿），未生成 show 动作，该分支只保留 focus`);
      } else if (!en) {
        reportWarnings.push(`表单控件「${f.label || f.domId}」缺少错误提示元素（data-error-for / aria-describedby / 邻近 .field-err/.error），未生成 show 动作`);
      }
      let cond = when;
      if (!f.required && f.kind !== 'checkbox' && f.kind !== 'radio') cond = astAnd(presentAst(f), when);
      violationWheres.push(cond);
      if (!en && !acts.length) return;
      // 同一字段的多条规则（必填/长度/格式）共用一组 if/else-if，避免同一字段同时冒多条；
      // 不同字段各为一组（多个 {cases} 分组独立判断），空提交时能同时显示所有不合格字段的错误。
      let fg = fieldGroups.get(fi);
      if (!fg) { fg = []; fieldGroups.set(fi, fg); groups.push({ cases: fg }); }
      fg.push({ label, when: cond, actions: acts });
    };
    for (const f of fields) {
      const label = f.label || '该项';
      const inputish = f.node.type === 'input' || f.node.type === 'combobox';
      if (f.required) {
        let when;
        if (f.node.type === 'checkbox' || f.node.type === 'radio') when = { op: '==', left: { widget: { ref: `${f.node.id}.checked` } }, right: false };
        else if (f.node.type === 'combobox' && f.defaultOption && f.defaultOptionValue === '') when = { op: '==', left: textRef(f), right: f.defaultOption };
        else when = { op: '==', left: textRef(f), right: '' };
        pushViolation(f, when, `${label}未填写：显示错误提示`);
      }
      if (!inputish) continue;
      if (f.minLength > 0) pushViolation(f, { op: '<', left: { fn: 'length', args: [textRef(f)] }, right: f.minLength }, `${label}长度不足 ${f.minLength} 位：显示错误提示`);
      // 多行备注的 HTML maxlength 由浏览器自己限制（源页对它没有 JS 校验也没有提示位），不生成只会 focus 的“超长”空用例/告警
      const maxAttrOnlyNoHint = f.type === 'textarea' && !f.errorDomId && !f.required;
      if (f.maxLength > 0 && !maxAttrOnlyNoHint) pushViolation(f, { op: '>', left: { fn: 'length', args: [textRef(f)] }, right: f.maxLength }, `${label}超过 ${f.maxLength} 位：显示错误提示`);
      if (f.type === 'email') {
        const valid = astAnd({ fn: 'contains', args: [textRef(f), '@'] }, { fn: 'contains', args: [textRef(f), '.'] });
        pushViolation(f, { fn: 'not', args: [valid] }, `${label}格式不正确：显示错误提示`);
      } else if (f.type === 'url') {
        reportWarnings.push(`表单控件「${label}」的 url 格式校验无法用 Axure 原生谓词表达（没有 URL 解析函数），未生成该格式校验，请手动补充`);
      }
      if (f.type === 'number') {
        if (f.min !== undefined && Number.isFinite(Number(f.min))) {
          const v = { fn: 'number', args: [textRef(f)] };
          pushViolation(f, { fn: 'not', args: [{ op: '>=', left: v, right: Number(f.min) }] }, `${label}小于最小值 ${f.min}：显示错误提示`);
        }
        if (f.max !== undefined && Number.isFinite(Number(f.max))) {
          const v = { fn: 'number', args: [textRef(f)] };
          pushViolation(f, { fn: 'not', args: [{ op: '<=', left: v, right: Number(f.max) }] }, `${label}大于最大值 ${f.max}：显示错误提示`);
        }
      }
      if (f.type === 'date') {
        // 日期区间校验：date 值 "YYYY-MM-DD" → 数字 YYYYMMDD（去掉两个 '-' 再 number），与今天（nowYear*10000+(nowMonth+1)*100+nowDay）
        // 或 min/max 的 YYYYMMDD 比较；比较前要求非空（空值由必填规则负责，避免同一字段同时报两条）。
        const dText = textRef(f);
        const dNum = { fn: 'number', args: [{ fn: 'remove', args: [{ fn: 'remove', args: [dText, '-'] }, '-'] }] };
        const notEmptyD = { op: '!=', left: dText, right: '' };
        // Axure STO 的 Now.getMonth() 返回 1–12（sto.js: funcs.getMonth = this.getMonth() + 1），不是 JS 的 0–11
        const todayNum = { op: '+', left: { op: '+', left: { op: '*', left: { fn: 'nowYear', args: [] }, right: 10000 }, right: { op: '*', left: { fn: 'nowMonth', args: [] }, right: 100 } }, right: { fn: 'nowDay', args: [] } };
        const staticYmd = (v) => { const t = String(v || '').trim(); if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return Number(t.replace(/-/g, '')); if (/^\d{8}$/.test(t)) return Number(t); return NaN; };
        const todayStrNow = (() => { const d0 = new Date(); return d0.getFullYear() + '-' + String(d0.getMonth() + 1).padStart(2, '0') + '-' + String(d0.getDate()).padStart(2, '0'); })();
        if (f.min !== undefined && String(f.min) === todayStrNow) {
          // min 是脚本在载入时设成「今天」的（日期输入常见）：用动态 nowYear/Month/Day 规则，跨天仍有效
          pushViolation(f, { op: '&&', left: notEmptyD, right: { op: '<', left: dNum, right: todayNum } }, `${label}早于今天：显示错误提示`);
        } else if (f.min !== undefined && Number.isFinite(staticYmd(f.min))) {
          pushViolation(f, { op: '&&', left: notEmptyD, right: { op: '<', left: dNum, right: staticYmd(f.min) } }, `${label}早于最早可选日期 ${f.min}：显示错误提示`);
        } else if (/今天|今日|之后|以后|未来|today/i.test(String(f.errorText || ''))) {
          pushViolation(f, { op: '&&', left: notEmptyD, right: { op: '<', left: dNum, right: todayNum } }, `${label}早于今天：显示错误提示`);
        }
        if (f.max !== undefined && Number.isFinite(staticYmd(f.max))) {
          pushViolation(f, { op: '&&', left: notEmptyD, right: { op: '>', left: dNum, right: staticYmd(f.max) } }, `${label}晚于最晚可选日期 ${f.max}：显示错误提示`);
        }
      }
      if (f.pattern && f.kind === 'input') {
        const tp = translatePattern(f.pattern);
        if (tp.unsupported) {
          reportWarnings.push(`表单控件「${label}」的 pattern（${f.pattern}）无法拆成原生条件：${tp.unsupported}；未生成该格式校验，请手动补充`);
        } else {
          // 手机号（源页先 digits = phone.replace(/[\s-]/g,'') 再验 11 位）：pattern 里的文本引用先做 digits 化，
          // remove 只去首次匹配 → 重复 4 次去空格 + 4 次去横线（覆盖常见书写）
          const isPhone = /phone|tel|手机|电话/i.test(String(f.domId || '') + ' ' + String(label) + ' ' + String(f.type || ''));
          let valid;
          if (isPhone) {
            let digits = textRef(f);
            for (let i = 0; i < 4; i++) digits = { fn: 'remove', args: [digits, ' '] };
            for (let i = 0; i < 4; i++) digits = { fn: 'remove', args: [digits, '-'] };
            const deep = JSON.parse(JSON.stringify(tp.valid));
            const swap = (o) => {
              if (!o || typeof o !== 'object') return o;
              if (Array.isArray(o)) return o.map(swap);
              if (o.widget && o.widget.ref === '__ID__') return JSON.parse(JSON.stringify(digits));
              for (const k of Object.keys(o)) o[k] = swap(o[k]);
              return o;
            };
            valid = swap(deep);
          } else {
            valid = bindPatternAst(tp.valid, f.node.id);
          }
          pushViolation(f, { fn: 'not', args: [valid] }, `${label}格式不符合要求：显示错误提示`);
        }
      }
    }
    // 合法分支：所有字段的违规条件都不成立（独立的一组，不依赖前面分组的 else）
    const successActs = subtreeVis(successNode, 'show');
    const okLabel = canHideForm && hideForm.length
      ? '校验通过：隐藏错误提示、隐藏表单并显示成功提示'
      : '校验通过：隐藏错误提示并显示成功提示';
    const allViolations = violationWheres.length ? violationWheres.reduce((a, b) => astOr(a, b), null) : null;
    const successCase = { label: okLabel, actions: [...hideAllErrors, ...successActs, ...hideForm] };
    if (allViolations) successCase.when = { fn: 'not', args: [allViolations] };
    groups.push({ cases: [successCase] });
    if (!successNode) reportWarnings.push(`表单「${ix.formDomId || ''}」缺少成功提示元素（data-success-for / .form-success / .success / 邻近兄弟），合法分支只隐藏错误提示`);
    else if (canHideForm && !formNode) reportWarnings.push(`表单「${ix.formDomId || ''}」没有对应的可编辑容器元件，合法分支未生成隐藏表单动作`);
    return groups;
  };
  // ── 表单校验交互处理（kind='form'）──────────────────────────────────────────
  const modalResetPlans = []; // [{ panelId, resets }] 供页面级 Esc 关闭使用
  const seenModalClose = new Set(); // 多入口/多模态检测会对同一关闭按钮重复登记，按 触发+目标 去重
  // panels 开关（仅 Axure 11 产物，由调用方决定）：把「一组标签页的互斥 show/hide」折叠成
  // 一个动态面板 + 每标签页一个状态，交互改写成 set-panel-state。
  // 只在这组目标都能定位、同父容器、互不重叠时启用；任何一条不满足就整组回退原方案。
  const panelByTarget = new Map(); // 目标节点 id -> { panelId, stateId }
  if (panels) {
    const groups = new Map();
    for (const ix of interactions) {
      if (ix.kind !== 'tabs') continue;
      const key = [...(ix.targetIds ?? []), ...(ix.otherTargetIds ?? [])].map(String).sort().join('|');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(ix);
    }
    for (const [, entries] of groups) {
      const skip = reason => {
        for (const e of entries) report.items.push({ kind: 'tabs', trigger: e.triggerId || null,
          status: 'panel-skipped', reason });
      };
      const entryNodes = entries.map(e => (e.targetIds ?? []).map(nodeOf));
      if (entryNodes.some(ns => !ns.length || ns.some(n => !n))) { skip('标签页内容里有元件被塌陷合并，无法放进面板状态'); continue; }
      const all = [...new Map(entryNodes.flat().map(n => [n.id, n])).values()];
      if (all.length !== entryNodes.flat().length) { skip('同一个内容被多个标签页共用，无法拆成互斥状态'); continue; }
      if (all.some(n => n.type === 'dynamic-panel')) { skip('标签页内容本身是动态面板，嵌套面板不自动折叠'); continue; }
      const parent = state.parentOf?.get(all[0].id);
      if (!parent || all.some(n => state.parentOf?.get(n.id) !== parent)) { skip('标签页内容不在同一个容器里'); continue; }
      const triggers = new Set(entries.map(e => e.triggerId).filter(Boolean));
      if (all.some(n => triggers.has(n.id))) { skip('标签页内容包含触发按钮本身'); continue; }

      const minX = Math.min(...all.map(n => n.x ?? 0));
      const minY = Math.min(...all.map(n => n.y ?? 0));
      const w = Math.max(32, Math.max(...all.map(n => (n.x ?? 0) + (n.w ?? 0))) - minX);
      const h = Math.max(32, Math.max(...all.map(n => (n.y ?? 0) + (n.h ?? 0))) - minY);
      let panelId = `panel_${all[0].id}`.replace(/[^A-Za-z0-9_-]/g, '_');
      let k = 2;
      while (state.usedIds?.has(panelId)) panelId = `panel_${all[0].id}_${k++}`;
      state.usedIds?.add(panelId);

      // 可读命名：面板名 = 页签组名（采集到的 aria-label/title，缺省取前几个页签名拼接）；
      // 状态名 = 各页签的按钮文字（缺省回退「状态N」），同名追加序号。
      // 名称会进入 .rp 的元件名，以及物化阶段按「页名__面板名__状态名」拼的状态文件名：
      // 斜杠等路径字符会让文件名变成不存在的子目录（编译 E_SOURCE_IO），这里统一清掉。
      const cleanName = (v) => String(v || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      const tabTextOf = (e) => {
        const raw = e.triggerLabel || (nodeOf(e.triggerId) || {}).text || '';
        return cleanName(raw).slice(0, 20);
      };
      let panelName = cleanName(entries.find(e => e.groupLabel)?.groupLabel || '').slice(0, 24)
        || entries.map(tabTextOf).filter(Boolean).slice(0, 3).join('、').slice(0, 24) || '页签面板';
      const usedPanelNames = state.usedPanelNames || (state.usedPanelNames = new Set());
      let panelNameN = 2;
      while (usedPanelNames.has(panelName)) panelName = `${panelName} ${panelNameN++}`;
      usedPanelNames.add(panelName);
      const usedStateNames = new Set();
      const stateNameOf = (e, i) => {
        const base = tabTextOf(e) || `状态${i + 1}`;
        let nm = base, n = 2;
        while (usedStateNames.has(nm)) nm = `${base} ${n++}`;
        usedStateNames.add(nm);
        return nm;
      };

      const states = [];
      entries.forEach((e, i) => {
        const stateId = `s${i + 1}`;
        const kids = (e.targetIds ?? []).map(nodeOf);
        states.push({ id: stateId, name: stateNameOf(e, i), root: {
          // 状态内容坐标相对动态面板左上角，根容器必须用 stack：默认 column 会把带显式 x/y 的子项当页面绝对坐标，
          // 导致整个面板状态内容渲染到页面 (0,0) 并压住页头/卡片（overlays/02 多视图页的根因）。
          id: `${panelId}_${stateId}_root`, type: 'box', layout: 'stack', x: 0, y: 0, w, h,
          children: kids.map(n => {
            const copy = { ...n, x: (n.x ?? 0) - minX, y: (n.y ?? 0) - minY };
            delete copy.hidden;
            // 后续交互若仍引用这个内容，应该指向状态里的拷贝，而不是已移出树的原节点
            for (const [dom, nd] of state.nodesByDomId) if (nd === n) state.nodesByDomId.set(dom, copy);
            return copy;
          }),
        } });
        for (const n of kids) panelByTarget.set(n.id, { panelId, stateId });
      });
      // 多视图拆页时，每页当前激活的标签（aria-expanded=true）应作为动态面板的默认状态；
      // 否则设备状态/交接班记录页会默认显示「今日计划」状态，切页后内容不对。
      const activeIdx = entries.findIndex(e => e && e.selected);
      if (activeIdx > 0) states.unshift(states.splice(activeIdx, 1)[0]);

      const at = parent.children.indexOf(all[0]);
      parent.children = parent.children.filter(ch => !all.includes(ch));
      parent.children.splice(at < 0 ? parent.children.length : at, 0, {
        id: panelId, type: 'dynamic-panel', name: panelName, x: minX, y: minY, w, h, states,
      });
      report.items.push({ kind: 'tabs-panel', panel: panelId, name: panelName, states: states.map(s => s.id),
        stateNames: states.map(s => s.name), targets: all.map(n => n.id) });
    }
  }
  // ── R12：探针浮层 → 命名动态面板（原生 DynamicPanel，默认隐藏）──────────────
  // 探针真正打开过的右键菜单 / 弹窗（probe-show / probe-hide）不再整棵子树平铺隐藏、
  // 也不再给每个元件单独挂显隐动作；而是把浮层全部子树元件收进一个 dynamic-panel 的唯一状态里，
  // 面板挂在页面顶层、打开/关闭只显隐这个面板。嵌套浮层或内部元件 > PANEL_MAX_NODES 的浮层
  // 当前不做折叠（保留平铺），并记一条 probe-panel-skipped 说明需要服务端拆成独立子页面兜底。
  const PANEL_MAX_NODES = 800;
  const overlayPanelOfDom = new Map();   // 浮层根 DOM id → 面板 id
  const foldedOverlayIds = new Set();    // 折进面板的原子树节点 id
  const foldedNodePanel = new Map();     // 折进面板的任意节点 id → { panelId, stateId, root }
  const overlayPanels = [];              // 折叠出的面板 [{id,name,nodes}]
  if (state.rootNode && Array.isArray(interactions)) {
    const probeIxs = interactions.filter(ix => ix.kind === 'probe-show' || ix.kind === 'probe-hide');
    const showIxs = probeIxs.filter(ix => ix.kind === 'probe-show');
    const candDoms = new Set();
    for (const ix of probeIxs) for (const id of [...(ix.targetIds || []), ...(ix.hideTargetIds || [])]) candDoms.add(String(id));
    const usedNames = state.usedPanelNames || (state.usedPanelNames = new Set());
    if (!state.usedPanelNamesSeeded) {
      state.usedPanelNamesSeeded = true;
      const walk = n => { if (!n) return; if (n.name) usedNames.add(String(n.name)); for (const ch of (n.children || [])) walk(ch); for (const st of (n.states || [])) walk(st.root); };
      walk(state.rootNode);
    }
    // 候选根归并：同一条 probe-show 里的多个 target、或映射到同一个节点对象的多个 DOM id 视为同一浮层
    const uf = new Map();
    const ufFind = d => { let r = d; while (uf.get(r) && uf.get(r) !== r) r = uf.get(r); let x = d; while (uf.get(x) && uf.get(x) !== r) { const nx = uf.get(x); uf.set(x, r); x = nx; } return r; };
    const ufUnion = (a, b) => { const ra = ufFind(a), rb = ufFind(b); if (ra !== rb) uf.set(rb, ra); };
    for (const d of candDoms) uf.set(d, d);
    for (const ix of showIxs) {
      const ids = (ix.targetIds || []).map(String).filter(d => candDoms.has(d));
      for (let i = 1; i < ids.length; i++) ufUnion(ids[0], ids[i]);
    }
    for (const d of candDoms) { const n = nodeOf(d); if (!n) continue; let peer = null; for (const d2 of candDoms) { if (d2 === d) break; if (nodeOf(d2) === n) { peer = d2; break; } } if (peer) ufUnion(peer, d); }
    const comps = new Map();
    for (const d of candDoms) { const r = ufFind(d); if (!comps.has(r)) comps.set(r, new Set()); comps.get(r).add(d); }
    const candNodes = new Set();
    for (const d of candDoms) { const n = nodeOf(d); if (n) candNodes.add(n); }
    const absPos = n => {
      let ax = Number(n.x) || 0, ay = Number(n.y) || 0, p = state.parentOf?.get(n.id);
      while (p && p !== state.rootNode) { ax += Number(p.x) || 0; ay += Number(p.y) || 0; p = state.parentOf?.get(p.id); }
      return { ax, ay };
    };
    const cjkClean = s => String(s || '').replace(/^[\s\u2600-\u27BF\uFE0F\u200D\uD83C-\uDBFF\uDC00-\uDFFF📈📊📉📋✕✖×＋+▶◀·•]+/u, '').split(/\n/)[0].replace(/\s*来源[:：].*$/, '').replace(/\s+/g, ' ').trim().slice(0, 20);
    for (const doms of comps.values()) {
      const domList = [...doms];
      const nodes = [];
      for (const d of domList) { const n = nodeOf(d); if (n && !nodes.includes(n)) nodes.push(n); }
      if (!nodes.length) continue;
      const skip = reason => { report.items.push({ kind: 'probe-panel-skipped', status: 'panel-skipped', targets: domList.slice(), reason }); };
      if (nodes.some(n => n === state.rootNode || n.type === 'dynamic-panel' || n.type === 'panel')) { skip('浮层根是页面根或已是动态面板，不折叠'); continue; }
      // 只折叠“本身就是浮层根”的候选；候选是另一候选的后代/祖先都视为嵌套或误识别
      let problem = null;
      for (const n of nodes) {
        const sub = new Set(subtreeOf([n]).map(x => x.id));
        for (const c of candNodes) {
          if (c === n) continue;
          if (sub.has(c.id)) { problem = { kind: 'nested', partner: c.id }; break; }
          let anc = state.parentOf?.get(n.id);
          while (anc) { if (anc === c) { problem = { kind: 'ancestor', partner: c.id }; break; } anc = state.parentOf?.get(anc.id); }
          if (problem) break;
        }
        if (problem) break;
      }
      if (problem) { skip(problem.kind === 'nested' ? `嵌套浮层（候选 ${problem.partner} 位于本浮层内部），当前只折叠单层，需拆成独立子页面兜底` : `候选根 ${problem.partner} 包含本浮层根，嵌套浮层需拆成独立子页面兜底`); continue; }
      const nodeSet = new Set();
      for (const n of nodes) for (const t of subtreeOf([n])) nodeSet.add(t);
      if (nodeSet.size > PANEL_MAX_NODES) { skip(`浮层内部元件 ${nodeSet.size} 个 > ${PANEL_MAX_NODES}，需拆成独立子页面兜底`); continue; }
      // 名字：菜单/弹窗/抽屉前缀 + 可读描述（aria-label > 标题 > 触发按钮文字）
      const metaOf = d => { for (const ix of probeIxs) { const m = ix.meta && ix.meta[d]; if (m) return m; } return {}; };
      const infos = domList.map(d => ({ dom: d, ...metaOf(d) }));
      const sig = infos.map(m => `${m.dom} ${m.cls || ''} ${m.role || ''}`).join(' ').toLowerCase();
      let prefix = '浮层', generic = '浮层';
      if (/contextmenu|context-menu|ctx-menu|ctxmenu|context_menu|right-menu|rightmenu/.test(sig)) { prefix = '菜单'; generic = '右键菜单'; }
      else if (/drawer|offcanvas/.test(sig)) { prefix = '抽屉'; generic = '抽屉'; }
      else if (/modal|dialog|lightbox/.test(sig)) { prefix = '弹窗'; generic = '弹窗'; }
      else if (/menu|dropdown/.test(sig)) { prefix = '菜单'; generic = '菜单'; }
      let descriptor = '';
      for (const m of infos) { const h = cjkClean(m.aria) || cjkClean(m.heading); if (h) { descriptor = h; break; } }
      if (!descriptor) {
        for (const ix of probeIxs) {
          if (ix.kind !== 'probe-show' || !(ix.targetIds || []).some(id => doms.has(String(id))) || !ix.label) continue;
          let l = cjkClean(ix.label).replace(/^(打开|查看|显示|展开|弹出|唤起|open|view|show|launch)\s*/i, '').trim();
          if (l.endsWith(prefix)) l = l.slice(0, -prefix.length).trim();
          if (l) { descriptor = l; break; }
        }
      }
      let baseName = descriptor ? `${prefix}-${descriptor}` : generic;
      if (descriptor === prefix) baseName = prefix;
      let panelName = baseName, ni = 2;
      while (usedNames.has(panelName)) panelName = `${baseName} ${ni++}`;
      usedNames.add(panelName);
      // 面板 id：只允许合法 id 字符，避开已有节点 id / name
      const rawDom = domList[0] || 'overlay';
      const cleaned = String(rawDom).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 44);
      let baseId = cleaned ? `panel_${cleaned}` : 'panel_overlay';
      const usedIds = state.usedIds || (state.usedIds = new Set());
      let panelId = baseId, ki = 2;
      while (usedIds.has(panelId) || state.parentOf?.has(panelId)) panelId = `${baseId}_${ki++}`;
      usedIds.add(panelId);
      // 位置：面板挂页面顶层，坐标取浮层根的页面绝对位置；状态内子元件坐标归一到面板左上角
      const pos = nodes.map(n => ({ n, ...absPos(n) }));
      const panelX = Math.round(Math.min(...pos.map(p => p.ax)));
      const panelY = Math.round(Math.min(...pos.map(p => p.ay)));
      const pw = Math.max(32, Math.round(Math.max(...pos.map(p => p.ax + (Number(p.n.w) || 0))) - panelX));
      const ph = Math.max(32, Math.round(Math.max(...pos.map(p => p.ay + (Number(p.n.h) || 0))) - panelY));
      const copies = pos.map(p => ({ old: p.n, copy: { ...p.n, x: Math.round(p.ax - panelX), y: Math.round(p.ay - panelY) } }));
      // 折进面板的内容由面板整体负责显隐：子元件若带 hidden 会生成页面 OnLoad 隐藏，
      // 只显示面板时子元件仍然藏着 → 打开是空壳（u10 退出弹窗复测发现）。
      const clearHiddenDeep = (n) => {
        if (!n || typeof n !== 'object') return;
        delete n.hidden;
        if (Array.isArray(n.children)) for (const ch of n.children) clearHiddenDeep(ch);
      };
      // 只有在浮层根采集时就是 hidden（整棵子树被隐藏块纳入逻辑打了 hidden）时，才把继承来的 hidden 清掉；
      // 若浮层根采集时可见（探针已打开，如 u4 订单弹窗），子元件里的 hidden 是页面自身的条件隐藏
      // （「立即发货」「该订单已取消」），必须保留，否则会一直显示并压住「关闭」。
      const rootWasHidden = nodes.some(n => n && n.hidden === true);
      if (rootWasHidden) for (const { copy } of copies) clearHiddenDeep(copy);
      for (const { old } of copies) {
        const par = state.parentOf?.get(old.id);
        if (par && Array.isArray(par.children)) par.children = par.children.filter(ch => ch !== old);
      }
      const stateRootId = `${panelId}_s1_root`;
      usedIds.add(stateRootId);
      // layout:'stack'：浮层内部元件本来就是绝对定位，子项 x/y 是相对面板左上角的坐标。
      // 不能用默认 column 流式布局（预览/审计把状态根摆在面板位置时，显式 x/y 会被当作绝对坐标而错位）。
      const stateRoot = { id: stateRootId, type: 'box', layout: 'stack', x: 0, y: 0, w: pw, h: ph, gap: 0, padding: 0, children: copies.map(c => c.copy) };
      for (const { old, copy } of copies) {
        state.parentOf?.set(copy.id, stateRoot);
        for (const [dom, nd] of (state.nodesByDomId || new Map())) if (nd === old) state.nodesByDomId.set(dom, copy);
      }
      for (const t of nodeSet) foldedOverlayIds.add(t.id);
      for (const t of nodeSet) foldedNodePanel.set(t.id, { panelId, stateId: 's1', root: nodes.includes(t) });
      const panelNode = { id: panelId, type: 'dynamic-panel', name: panelName, x: panelX, y: panelY, w: pw, h: ph, hidden: true, states: [{ id: 's1', name: '默认', root: stateRoot }] };
      state.rootNode.children = Array.isArray(state.rootNode.children) ? state.rootNode.children : [];
      state.rootNode.children.push(panelNode);
      state.parentOf?.set(panelId, state.rootNode);
      for (const d of domList) overlayPanelOfDom.set(d, panelId);
      // 浮层根（或祖先）是 fixed 定位 → 该面板按 lightbox 显示（居中于当前视口、盖住页面内容）。
      const anyFixed = domList.some(d => probeIxs.some(ix => ix.meta && ix.meta[d] && ix.meta[d].fixed));
      overlayPanels.push({ id: panelId, name: panelName, nodes: nodeSet.size, fixed: anyFixed });
      report.items.push({ kind: 'probe-panel', status: 'folded', panel: panelId, name: panelName, state: 's1', nodes: nodeSet.size, targets: domList.slice() });
    }
  }
  // 折叠后的模态面板集合：modal / modal-close 的目标 DOM 若折进了面板，该面板应走 lightbox 模态显示。
  // 必须在下面的交互转换循环之前算好（probe-show 的 addShow 会用到）。
  const modalPanelIds = new Set();
  for (const op of overlayPanels) if (op.fixed) modalPanelIds.add(op.id);
  for (const ix of interactions) {
    if (ix.kind !== 'modal' && ix.kind !== 'modal-close') continue;
    for (const id of ix.targetIds || []) {
      const pid = overlayPanelOfDom.get(String(id));
      if (pid) modalPanelIds.add(pid);
    }
  }
  for (const ix of interactions) {
    report.detected++;
    const trigger = nodeOf(ix.triggerId);
    const targets = (ix.targetIds || []).map(nodeOf);
    const others = (ix.otherTargetIds || []).map(nodeOf);
    const missingTarget = ix.kind !== 'probe-statetext' && (!targets.length || targets.some(t => !t));
    if (!trigger || missingTarget) {
      report.dropped++;
      report.items.push({
        kind: ix.kind, trigger: ix.triggerId || null, status: 'dropped',
        reason: !trigger
          ? '触发元素没有对应的可编辑元件（纯包裹层被合并）'
          : '目标元素没有对应的可编辑元件（纯包裹层被合并，或初始隐藏后未进入产物）',
      });
      continue;
    }
    // 已折进面板状态的内容由面板负责显隐，不再打 hidden（否则状态内容会整块不可见）
    const panelMapped = targets.length && targets.every(t => t && panelByTarget.has(t.id));
    if (ix.initiallyHidden && !panelMapped) {
      for (const t of (subtreeKind(ix.kind) ? subtreeOf(targets) : targets)) {
        // 已收进动态面板的元件由面板整体负责初始隐藏，不能逐棵打 hidden（否则面板打开后仍是隐形）
        if (foldedOverlayIds.has(t.id)) continue;
        t.hidden = true;
      }
    }
    if (ix.kind === 'form') {
      // 表单校验：提交按钮 OnClick 多 Case（when 条件 → show 错误提示 + focus；else → hide 错误 + show 成功提示）。
      // 已有普通动作数组（内联 onclick 接管）时并进每个 case 的 actions，保证原动作不丢；
      // 已有 cases 结构的按钮不叠加，如实 warning。
      const cases = formCasesFor(ix);
      if (!cases) continue;
      const prev = trigger.on?.click;
      if (prev && !Array.isArray(prev)) {
        reportWarnings.push(`提交按钮「${trigger.name || trigger.id}」已有交互事件，未叠加表单校验（请手动合并）`);
        report.items.push({ kind: 'form', trigger: trigger.id, status: 'panel-skipped', reason: '提交按钮已有非数组 click 交互，无法安全叠加' });
        continue;
      }
      const prior = Array.isArray(prev) ? prev.slice() : [];
      // 多组 cases（每组独立 if/else-if）→ 事件数组里放多个 {cases}，原有动作用例原样保留在最前
      const merged = [];
      if (prior.length) merged.push({ cases: prior.map(a => ({ label: '原有动作', actions: [a] })) });
      for (const g of cases) merged.push({ cases: g.cases.map(c => ({ ...c, actions: [...prior, ...c.actions] })) });
      if (!trigger.on) trigger.on = {};
      trigger.on.click = merged;
      // 清空/重置/重填按钮（无 form 的伪表单探测记录 resetBtnIds）：清空字段值 + 隐藏错误提示与成功块
      try {
        for (const rid of ix.resetBtnIds || []) {
          const rn = nodeOf(rid); if (!rn) continue;
          const racts = [];
          for (const f of (ix.fields || [])) {
            const fn = nodeOf(f.domId); if (!fn) continue;
            if (fn.type === 'input') racts.push({ type: 'set-text', target: fn.id, text: '' });
            else if (fn.type === 'combobox') racts.push({ type: 'set-option', target: fn.id, value: String(f.defaultOption || '') });
            else if (fn.type === 'checkbox' || fn.type === 'radio') racts.push({ type: 'set-check', target: fn.id, checked: false });
          }
          for (const f of (ix.fields || [])) { const en = f.errorDomId ? nodeOf(f.errorDomId) : null; if (en) racts.push(...subtreeOf([en]).map(x => ({ type: 'hide', target: x.id, duration: 0 }))); }
          if (ix.successDomId) { const sn = nodeOf(ix.successDomId); if (sn) racts.push(...subtreeOf([sn]).map(x => ({ type: 'hide', target: x.id, duration: 0 }))); }
          if (!racts.length) continue;
          rn.on = rn.on || {};
          rn.on.click = [{ cases: [{ label: '清空重填', actions: racts }] }];
          report.items.push({ kind: 'form-reset', trigger: rn.id, status: 'converted', actions: racts.length });
        }
      } catch (e) { reportWarnings.push('清空按钮绑定失败：' + String((e && e.message) || e)); }
      const totalCases = cases.reduce((n, g) => n + g.cases.length, 0);
      report.items.push({ kind: 'form', trigger: trigger.id, status: 'converted', cases: totalCases,
        conditionalCases: cases.reduce((n, g) => n + g.cases.filter(c => c.when).length, 0), event: 'click' });
      // 成功块里的「重新填写一份 / 再提交一份需求」：点击后显示表单、隐藏成功块并清空字段
      // （源页 u3/u6 都有这个按钮，之前 0 交互，演示时无法再填一次）。
      const resetSuccessNode = ix.successDomId ? nodeOf(ix.successDomId) : null;
      const resetFormNode = ix.formDomId ? nodeOf(ix.formDomId) : null;
      const resetVisActs = (nd, type) => (nd ? subtreeOf([nd]).map(x => ({ type, target: x.id, duration: 0 })) : []);
      if (resetSuccessNode) {
        const resetBtnRe = /重新填写|再提交一份|再提交|再填|重填|重新填写一份|again|reset/i;
        for (const b of subtreeOf([resetSuccessNode])) {
          if (!b || b === resetSuccessNode) continue;
          const label = String(b.text != null ? b.text : (b.name || ''));
          if (!resetBtnRe.test(label)) continue;
          if (b.on && b.on.click && (!Array.isArray(b.on.click) || b.on.click.length)) continue;
          const acts = [];
          if (resetFormNode) {
            // 显示表单时排除字段错误提示（并在末尾显式 hide）：错误提示初始隐藏，重置恢复表单时应保持隐藏
            // （u3 实测重置后 6 条校验错误又冒出来）
            const errSet = new Set();
            for (const f0 of ix.fields || []) { const en0 = f0.errorDomId ? nodeOf(f0.errorDomId) : null; if (en0) for (const x of subtreeOf([en0])) errSet.add(x); }
            acts.push(...subtreeOf([resetFormNode]).filter(x => !errSet.has(x)).map(x => ({ type: 'show', target: x.id, duration: 0 })));
            for (const x of errSet) if (x.id) acts.push({ type: 'hide', target: x.id, duration: 0 });
          }
          acts.push(...resetVisActs(resetSuccessNode, 'hide'));
          for (const f of ix.fields || []) {
            const n = nodeOf(f.domId);
            if (!n) continue;
            if (n.type === 'input' && !n.multiline) acts.push({ type: 'set-text', target: n.id, text: '' });
            else if (n.type === 'checkbox' || n.type === 'radio') acts.push({ type: 'set-check', target: n.id, checked: false });
            else if (n.type === 'combobox') acts.push({ type: 'set-option', target: n.id, value: String(f.defaultOption || f.defaultText || '') });
          }
          if (!acts.length) continue;
          if (!b.on) b.on = {};
          b.on.click = acts;
          report.items.push({ kind: 'form-reset', trigger: b.id, status: 'converted', event: 'click' });
        }
      }
      report.converted++;
      continue;
    }
    if (ix.kind === 'details') {
      // 展开/收起：Axure 的「切换显示」正好对应 summary 的折叠语义
      push(trigger, 'click', { type: 'toggle', target: targets[0].id });
    } else if (ix.kind === 'tabs') {
      const mapped = targets.map(t => panelByTarget.get(t.id));
      if (mapped.length === targets.length && mapped.every(m => m && m.panelId === mapped[0].panelId && m.stateId === mapped[0].stateId)) {
        // panels 开关：互斥显隐 → 动态面板状态切换
        push(trigger, 'click', { type: 'set-panel-state', target: mapped[0].panelId, state: mapped[0].stateId });
      } else {
        push(trigger, 'click', { type: 'show', target: targets[0].id });
        for (const o of others) if (o) push(trigger, 'click', { type: 'hide', target: o.id });
      }
      // 按钮选中态：自己选中、同组其余取消（Axure 的 set-selected = 设置选中状态）
      push(trigger, 'click', { type: 'set-selected', target: trigger.id, selected: true });
      for (const id of ix.groupButtonIds || []) {
        const btn = nodeOf(id);
        if (btn) push(trigger, 'click', { type: 'set-selected', target: btn.id, selected: false });
      }
      if (ix.selected) trigger.selected = true;
    } else if (ix.kind === 'modal') {
      // 弹窗本身通常还带一层遮罩：一起显示，避免浮空卡片盖在页面上没有背板。
      // 事件跟随采集到的 ix.event（默认 click；右键触发的菜单/弹窗走 contextmenu）。
      const ev = ix.event || 'click';
      // 若弹窗根已折进动态面板（ARIA/data-modal-open/内联 onclick 等静态检测与探针命中的是同一个浮层），
      // 不能再逐个 show 面板状态里的元件（它们在嵌套作用域里，页面层引用会 E_REFERENCE），只显示面板本身。
      const foldPanel = targets.length && targets.every(t => foldedNodePanel.get(t.id)?.root)
        ? foldedNodePanel.get(targets[0].id).panelId : null;
      if (foldPanel) {
        // 目标已折成动态面板：一次 show 整个面板，并用 Axure 的 lightbox 显示方式 = 原生模态弹窗
        //（居中文档、自动遮罩、点击蒙层外可选关闭由 Axure 运行时处理；不再逐个显隐弹窗内部控件）。
        (ix.dedupe ? pushModal : push)(trigger, ev, { type: 'show', target: foldPanel, showType: 'lightbox', duration: 0 });
        (ix.dedupe ? pushModal : push)(trigger, ev, { type: 'scroll-to', target: foldPanel, direction: 'vertical', duration: 0 });
        // 同一模态里未折进面板的其它目标（例如独立遮罩层）：一并 show（面板走 lightbox）
        for (const t of targets) {
          if (foldedNodePanel.get(t.id)) continue;
          (ix.dedupe ? pushModal : push)(trigger, ev, { type: 'show', target: t.id, duration: 0 });
        }
        if (Array.isArray(ix.resets) && ix.resets.length) modalResetPlans.push({ panelId: foldPanel, resets: ix.resets });
      } else for (const t of subtreeOf(targets)) (ix.dedupe ? pushModal : push)(trigger, ev, { type: 'show', target: t.id, duration: 0 });
    } else if (ix.kind === 'modal-close') {
      const ev = ix.event || 'click';
      // 与 probe-hide 同理：容器型遮罩改绑到整幅背景子形状，避免点卡片内内容误关。
      const closeHost = maskHostOf(trigger) || trigger;
      const closeKey = `${trigger.id}|${targets.map(t => (t ? t.id : '?')).join(',')}`;
      if (seenModalClose.has(closeKey)) continue;
      seenModalClose.add(closeKey);
      const foldPanel = targets.length && targets.every(t => foldedNodePanel.get(t.id)?.root)
        ? foldedNodePanel.get(targets[0].id).panelId : null;
      if (foldPanel) {
        // 关闭复位：把面板里的表单控件恢复为源页初始值（set-text / set-check / set-option）。
        // 复位动作必须排在 hide 之前：Axure 运行时 SetCheckState/SetSelectedOption 对已隐藏的控件不生效。
        const resets = resetActionsFor(ix.resets);
        for (const a of resets) (ix.dedupe ? pushModal : push)(closeHost, ev, a);
        (ix.dedupe ? pushModal : push)(closeHost, ev, { type: 'hide', target: foldPanel, duration: 0 });
        if (resets.length) modalResetPlans.push({ panelId: foldPanel, resets: ix.resets });
      } else {
        for (const t of subtreeOf(targets)) (ix.dedupe ? pushModal : push)(closeHost, ev, { type: 'hide', target: t.id });
      }
    } else if (ix.kind === 'hover') {
      push(trigger, 'mouseover', { type: 'show', target: targets[0].id });
      push(trigger, 'mouseout', { type: 'hide', target: targets[0].id });
    } else if (ix.kind === 'probe-show' || ix.kind === 'probe-hide') {
      // R11：先真正打开页面再采集出来的动态浮层动作（右键菜单 / 懒渲染弹窗）。
      // 事件按采集到的原始事件走（click / contextmenu …），triggerId 为 'root' 时挂到页面根容器。
      const ev = ix.event || 'click';
      const hasAction = (host, type, id) => Array.isArray(host.on && host.on[ev])
        && host.on[ev].some(a => a && a.type === type && a.target === id);
      // duration: 0（瞬间显隐）——原页面的 class 切换没有逐块淡入动画，且浮层内容动辄几百个元件，
      // 默认 250ms 淡入会被 Axure 逐条等待，弹窗会分几十秒才完全出现。
      const addShow = (host, tid) => {
        const existing = Array.isArray(host.on && host.on[ev]) ? host.on[ev].find(a => a && a.type === 'show' && a.target === tid) : null;
        const isModalPanel = modalPanelIds.has(tid);
        const ensureScroll = () => {
          const list = Array.isArray(host.on && host.on[ev]) ? host.on[ev] : null;
          if (list && list.some(a => a && a.type === 'scroll-to' && a.target === tid)) return;
          push(host, ev, { type: 'scroll-to', target: tid, direction: 'vertical', duration: 0 });
        };
        if (existing) { if (isModalPanel && !existing.showType) existing.showType = 'lightbox'; if (isModalPanel) ensureScroll(); return; }
        const act = { type: 'show', target: tid, duration: 0 };
        if (isModalPanel) { act.showType = 'lightbox'; act.duration = 0; }
        push(host, ev, act);
        // 灯箱面板在页面上的绝对位置不变：从页面下方（页脚等）触发时，先滚动到面板所在位置再显示，
        // 否则面板在视口外看不到（u1/u10 复测：滚到设置区点「退出登录」/页脚打开须知看不到弹窗）。
        if (isModalPanel) ensureScroll();
      };
      const addHide = (host, tid) => { if (!hasAction(host, 'hide', tid)) push(host, ev, { type: 'hide', target: tid, duration: 0 }); };
      // 目标若是探针浮层根且已折进动态面板 → 直接显隐面板；否则仍按原子树平铺显隐
      const eachTarget = (id, fn) => {
        const pid = overlayPanelOfDom.get(String(id));
        if (pid) { fn(pid); return; }
        const n = nodeOf(id);
        if (!n) return;
        for (const t of subtreeOf([n])) fn(t.id);
      };
      const hosts = [trigger];
      // 原页面通常是 document 级 contextmenu 监听（任意位置右键都能弹出菜单）；Axure 的右键事件只发给
      // 命中的那个元件（平铺，不冒泡到页面根），所以把同样的动作挂到所有初始可见的元件上。
      if (ev === 'contextmenu' && String(ix.triggerId) === 'root') {
        const seenHost = new Set([trigger.id]);
        // nodesByDomId 只收那些带 HTML id 的元件；这里要遍历整棵树（标签、图形、线段都在内）
        for (const n of subtreeOf([state.rootNode || trigger])) {
          if (!n || seenHost.has(n.id) || initialHiddenIds.has(n.id) || n.hidden) continue;
          seenHost.add(n.id); hosts.push(n);
        }
      }
      // 文本变化（探针记录的点击前后可见文本 diff）：u4/u5 同理，先 set-text 再显隐。
      // 行内 span 被合并进段落时没有独立节点：按旧文案在作用域内找到包含它的最小文字元件整段替换；
      // 同一目标被多条差异命中时按顺序在文本上替换。
      if (Array.isArray(ix.setTexts)) {
        const tscope = ix.kind === 'probe-hide' ? null : targets;
        const mods = new Map();
        for (const st of ix.setTexts) {
          const r = pickTextTarget(st, tscope);
          if (!r) continue;
          const prev = mods.get(r.n.id);
          if (prev) { const fr = String(st.from == null ? '' : st.from); if (fr) prev.text = prev.text.split(fr).join(String(st.text == null ? '' : st.text)); continue; }
          mods.set(r.n.id, { node: r.n, text: r.text });
        }
        for (const { node: n, text } of mods.values()) {
          const list = trigger.on && trigger.on[ev];
          if (Array.isArray(list) && list.some(a => a && a.type === 'set-text' && a.target === n.id)) continue;
          push(trigger, ev, { type: 'set-text', target: n.id, text });
        }
      }
      if (ix.kind === 'probe-hide') {
        const mh = maskHostOf(trigger);
        for (const host of (mh ? [mh] : hosts)) {
          for (const id of ix.targetIds || []) eachTarget(id, tid => addHide(host, tid));
          // 确认类关闭同时隐藏的页面可见元素（u10 确认退出后会员标签 display:none）：逐元素 hide
          for (const id of ix.hideDomIds || []) eachTarget(id, tid => addHide(host, tid));
          // 点击后新出现的提示条（u10 toast）：写文案 → 显示 → 停留 1800ms → 隐藏（对应源页 setTimeout 1800）
          for (const st of (ix.showTexts || [])) {
            const n = nodeOf(st.domId); if (!n) continue;
            // 提示容器可能被采成 box + 子 label（u10 的 toast 就是 box「区块 40」+ 文本子块）：
            // set-text 只能作用在文本类元件上，找容器内第一个文本子元件写文案；show/hide 作用在整个容器。
            const isTextKind = (t) => t && (t.type === 'label' || t.type === 'paragraph' || t.type === 'button' || t.type === 'badge');
            const tn = isTextKind(n) ? n : (subtreeOf([n]).find(isTextKind) || null);
            if (tn && !hasAction(host, 'set-text', tn.id)) push(host, ev, { type: 'set-text', target: tn.id, text: String(st.text == null ? '' : st.text) });
            for (const t of subtreeOf([n])) {
              if (!hasAction(host, 'show', t.id)) push(host, ev, { type: 'show', target: t.id, duration: 0 });
            }
            const list = host.on && host.on[ev];
            if (!(Array.isArray(list) && list.some(a => a && a.type === 'wait'))) push(host, ev, { type: 'wait', ms: 1800 });
            for (const t of subtreeOf([n])) addHide(host, t.id);
          }
        }
      } else {
        for (const host of hosts) {
          for (const id of ix.targetIds || []) eachTarget(id, tid => addShow(host, tid));
          for (const id of ix.hideTargetIds || []) {
            eachTarget(id, tid => addHide(host, tid));
          }
        }
      }
    } else if (ix.kind === 'probe-reveal') {
      // 点击后隐藏元素出现 / 可见元素消失（非浮层、非 toggle）→ show / hide（整组子树，与 toggle 一致）
      const ev = ix.event || 'click';
      const addReveal = (ids, type) => {
        for (const id of ids || []) {
          const n = nodeOf(id); if (!n) continue;
          if (panelByTarget.has(n.id)) continue; // 面板状态内容由状态切换负责
          liftToggleTarget(n);
          for (const t of subtreeOf([n])) {
            if (panelByTarget.has(t.id)) continue;
            // 目标已折进弹窗/浮层动态面板状态（houtai 保存→errName 在 panel_userModal/s1 里）
            // → 用状态内路径引用（同 set-text target=panel/s1/xxx），否则从按钮的 page 作用域解析不到。
            const ft = foldedNodePanel.get(t.id);
            push(trigger, ev, { type, target: ft ? (ft.panelId + '/' + ft.stateId + '/' + t.id) : t.id, duration: 0 });
          }
        }
      };
      addReveal(ix.targetIds, 'show');
      addReveal(ix.hideTargetIds, 'hide');
    } else if (ix.kind === 'probe-statetext') {
      const ev = ix.event || 'click';
      if (Array.isArray(ix.setTexts)) {
        const mods = new Map();
        for (const st of ix.setTexts) {
          const r = pickTextTarget(st, null);
          if (!r) continue;
          const prev = mods.get(r.n.id);
          if (prev) { const fr = String(st.from == null ? '' : st.from); if (fr) prev.text = prev.text.split(fr).join(String(st.text == null ? '' : st.text)); continue; }
          mods.set(r.n.id, { node: r.n, text: r.text });
        }
        for (const { node: n, text } of mods.values()) {
          const list = trigger.on && trigger.on[ev];
          if (Array.isArray(list) && list.some(a => a && a.type === 'set-text' && a.target === n.id)) continue;
          push(trigger, ev, { type: 'set-text', target: n.id, text });
        }
      }
    } else if (ix.kind === 'probe-toggle') {
      const ev = ix.event || 'click';
      // 目标已折进动态面板状态（tab/浮层）时显隐由 setPanelState 负责；再补 toggle 会生成
      // 页面作用域指向面板内部元件的无效引用（E_REFERENCE，如 aria-expanded 的 tab 按钮）。
      const hasPanelSwitch = Array.isArray(trigger.on?.[ev]) && trigger.on[ev].some(a => a && a.type === 'set-panel-state');
      // 展开/收起按钮的文案随状态切换（u7「查看详情」↔「收起详情」）：用条件用例实现双向切换，而不是只切显隐。
      const tt = ix.toggleText;
      if (tt && tt.off && tt.on && !hasPanelSwitch) {
        const tgts = (ix.targetIds || []).map(nodeOf).filter(Boolean);
        const subs = []; const seenT = new Set();
        for (const n of tgts) {
          if (panelByTarget.has(n.id) || foldedNodePanel.has(n.id)) continue;
          liftToggleTarget(n);
          for (const t of subtreeOf([n])) {
            if (seenT.has(t.id) || panelByTarget.has(t.id) || foldedNodePanel.has(t.id)) continue;
            seenT.add(t.id); subs.push(t);
          }
        }
        const prev = trigger.on && trigger.on[ev];
        if (subs.length && (!prev || (Array.isArray(prev) && prev.length === 0))) {
          if (!trigger.on) trigger.on = {};
          const toggles = subs.map(t => ({ type: 'toggle', target: t.id, duration: 0 }));
          trigger.on[ev] = { cases: [
            { label: `收起（当前为「${String(tt.on).slice(0, 14)}」）`, when: { op: '==', left: { widget: { ref: trigger.id } }, right: tt.on }, actions: [...toggles, { type: 'set-text', target: trigger.id, text: tt.off }] },
            { label: `展开（当前为「${String(tt.off).slice(0, 14)}」）`, else: true, actions: [...toggles, { type: 'set-text', target: trigger.id, text: tt.on }] },
          ] };
          report.converted++;
          report.items.push({ kind: ix.kind, trigger: trigger.id, status: 'converted', targets: tgts.map(t => t.id), event: 'click' });
          continue;
        }
      }
      for (const id of ix.targetIds || []) {
        const n = nodeOf(id); if (!n) continue;
        if (hasPanelSwitch || panelByTarget.has(n.id) || foldedNodePanel.has(n.id)) continue;
        liftToggleTarget(n);
        for (const t of subtreeOf([n])) {
          if (panelByTarget.has(t.id) || foldedNodePanel.has(t.id)) continue;
          push(trigger, ev, { type: 'toggle', target: t.id, duration: 0 });
        }
      }
    }
    report.converted++;
    report.items.push({
      kind: ix.kind, trigger: trigger.id, status: 'converted',
      targets: targets.map(t => t.id), event: ix.kind === 'hover' ? 'mouseover/mouseout' : ix.event,
    });
  }
  // ── R12b：折叠后的引用收尾 ─────────────────────────────────────────────────
  // 浮层折进动态面板后，原先平铺时代留下的动作引用（静态 modal/close、内联 behavior、hover 等）可能仍指向
  // 已移进面板状态的元件 id：页面作用域引用它们会 E_REFERENCE。
  // - 页面作用域（host 不在面板状态里）上指向折叠元件的显隐动作：根节点 → 整个面板；内部节点 → 作用域路径；
  // - 同一种 type+target 的重复显隐动作合并（探针 0ms 版本优先保留）。
  if (foldedNodePanel.size) {
    const scopedRef = (pid, id) => `${pid}/s1/${id}`;
    const remapHost = (host, remap) => {
      if (!host || !host.on || typeof host.on !== 'object') return;
      for (const ev of Object.keys(host.on)) {
        const list = host.on[ev];
        if (!Array.isArray(list)) continue;
        const out = [];
        for (const a of list) {
          if (!a || typeof a !== 'object' || typeof a.target !== 'string') { out.push(a); continue; }
          let mapped = a;
          if (remap && foldedNodePanel.has(a.target)) {
            const info = foldedNodePanel.get(a.target);
            const vis = a.type === 'show' || a.type === 'hide' || a.type === 'toggle';
            mapped = { ...a, target: vis && info.root ? info.panelId : scopedRef(info.panelId, a.target) };
          }
          const vis = mapped.type === 'show' || mapped.type === 'hide' || mapped.type === 'toggle';
          if (vis) {
            const at = out.findIndex(x => x && x.type === mapped.type && x.target === mapped.target);
            if (at >= 0) {
              // 同一种显隐重复：探针动作带 duration:0，优先于静态检测的默认时长
              if (mapped.duration !== undefined && out[at].duration === undefined) out[at] = mapped;
              continue;
            }
          }
          out.push(mapped);
        }
        host.on[ev] = out;
      }
    };
    // 页面作用域的 host：从页面根沿 children 遍历（动态面板的 states 不在 children 里，天然不进面板内部）
    const pageHosts = subtreeOf([state.rootNode]);
    for (const host of pageHosts) remapHost(host, true);
    // 面板状态内的 host：引用已经在同一个状态作用域里，不改写 target；只把静态 modal-close 与探针 hide
    // 叠加出来的重复显隐动作合并成一条。
    for (const host of pageHosts) {
      for (const st of (host.states || [])) if (st && st.root) for (const h of subtreeOf([st.root])) remapHost(h, false);
    }
  }
  // ── M4b：页面级 Esc 关闭（页面 OnKeyUp）────────────────────────────────────
  // Axure 11 预览运行时把 window 的 keyup 派发成页面级 onKeyUp（events.js initKeyEvents($(window))），
  // 所以关闭动作挂在页面事件上；精确的“仅 Escape”由 keyPressed('Escape') 条件表达：
  // native-condition 把它转成原生条件 GetKeyPressed() == KeyPressLiteral，ix-actions 写 KeyPressLiteral 对象。
  if (modalResetPlans.length || (state.sourceHasEsc && foldedNodePanel.size)) {
    const panels = new Map();
    for (const p of modalResetPlans) if (!panels.has(p.panelId)) panels.set(p.panelId, p.resets);
    // 源页有 Escape 监听但没有表单重置计划的浮层（u10「退出登录」确认弹层、u4 详情等）：只 hide 面板
    const escOnly = new Set();
    if (state.sourceHasEsc) for (const info of foldedNodePanel.values()) if (info && info.panelId) escOnly.add(info.panelId);
    const actions = [];
    const pathInPanel = (panelId, n) => {
      const panel = (state.rootNode?.children || []).find(c => c.type === 'dynamic-panel' && c.id === panelId);
      if (!panel) return null;
      for (const s of panel.states || []) {
        // RP/1 的逻辑 id 是「作用域 + 节点 id」：同一面板状态里的元件不论视觉上嵌套几层，
        // 逻辑上都在 panelId/stateId/<id> 下（children 共用同一 scope）。
        let found = false;
        const walk = node => {
          for (const x of node.children || []) {
            if (x === n) found = true;
            walk(x);
          }
        };
        walk(s.root);
        if (found) return `${panelId}/${s.id}/${n.id}`;
      }
      return null;
    };
    for (const [panelId, resets] of panels) {
      // 页面作用域引用面板状态内的控件必须用完整相对路径（panelId/s1/<控件id>）
      actions.push(...resetActionsFor(resets, n => pathInPanel(panelId, n) || `${panelId}/s1/${n.id}`));
    }
    // 复位排在隐藏之前（隐藏后 SetCheckState/SetSelectedOption 不再生效）
    for (const panelId of panels.keys()) actions.push({ type: 'hide', target: panelId, duration: 0 });
    for (const panelId of escOnly) if (!panels.has(panelId)) actions.push({ type: 'hide', target: panelId, duration: 0 });
    state.pageOn = state.pageOn || {};
    // 条件：keyPressed('Escape')（rp_language）→ native-condition 转成原生可编辑条件
    // GetKeyPressed() == KeyPressLiteral（keys=AxKeys.Escape=13）；ix-actions 写 KeyPressLiteral。
    const escCase = { label: panels.size ? '按 Esc 关闭弹窗并复位控件' : '按 Esc 关闭弹窗', when: { fn: 'keyPressed', args: ['Escape'] }, actions };
    const existing = state.pageOn.keyup;
    if (existing && Array.isArray(existing.cases)) existing.cases.push(escCase);
    else state.pageOn.keyup = { cases: [escCase] };
    report.items.push({ kind: 'modal', status: 'converted', mode: 'esc', event: 'OnKeyUp', panels: [...new Set([...panels.keys(), ...escOnly])], condition: 'GetKeyPressed() == KeyPressLiteral(Escape)' });
  }
  report.warnings = reportWarnings;
  for (const bg of maskBgNodes) delete bg.hidden;
  return report;
}

function importHtmlBehaviors(behaviors, state, originalUrl) {
  const id = String.raw`document\.getElementById\(\s*(['"])([\w:-]+)\1\s*\)`;
  const getTarget = raw => state.nodesByDomId.get(raw);
  const textAssignment = new RegExp(`^${id}\\s*\\.\\s*(?:textContent|innerText)\\s*=\\s*(.+)$`);
  const visibleAssignment = new RegExp(`^${id}\\s*\\.\\s*(style\\.display|hidden)\\s*=\\s*(.+)$`);
  const atom = /(?:document\.getElementById\(\s*(['"])([\w:-]+)\1\s*\)\.value)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/y;
  const marks = { onclick: 'click', onchange: 'change', oninput: 'change', href: 'click' };
  const literal = value => {
    const token = value.replace(/;\s*$/, '').trim();
    if (token.startsWith('"')) {
      try { return JSON.parse(token); } catch { return null; }
    }
    if (/^'[^'\\]*'$/.test(token)) return token.slice(1, -1);
    return null;
  };
  const linkAction = href => {
    if (typeof href !== 'string') return null;
    if (href === '#') {
      // 回到顶部：scroll-to 页面最上方的元件（root 不是可引用元件）
      const top = Array.isArray(state.rootNode?.children) && state.rootNode.children.length ? state.rootNode.children[0] : null;
      return top ? { type: 'scroll-to', target: top.id } : null;
    }
    if (href.startsWith('#')) {
      const target = getTarget(href.slice(1));
      return target ? { type: 'scroll-to', target: target.id } : null;
    }
    try {
      const url = new URL(href, originalUrl);
      return ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)
        ? { type: 'open-link', url: url.href, window: 'current' } : null;
    } catch { return null; }
  };
  const items = [];
  for (const signal of behaviors) {
    const node = getTarget(signal.nodeId);
    const code = signal.code.trim().replace(/;\s*$/, '');
    let action;
    if (node && marks[signal.trigger] && !signal.scriptListener) {
      const text = code.match(textAssignment);
      const display = code.match(visibleAssignment);
      const nav = code.match(/^(?:window\.)?location\.href\s*=\s*(.+)$/);
      if (signal.trigger === 'href') action = linkAction(code);
      else if (nav) action = linkAction(literal(nav[1]));
      else if (text && getTarget(text[2])) {
        const expression = text[3];
        const args = [];
        let offset = 0;
        while (offset < expression.length) {
          while (/\s/.test(expression[offset] || '')) offset++;
          atom.lastIndex = offset;
          const found = atom.exec(expression);
          if (!found) break;
          const referenced = found[2] ? getTarget(found[2]) : null;
          const value = found[3] ? literal(found[3]) : referenced && ['input', 'combobox'].includes(referenced.type) ? { widget: referenced.id } : null;
          if (value === null) break;
          args.push(value);
          offset = atom.lastIndex;
          while (/\s/.test(expression[offset] || '')) offset++;
          if (offset < expression.length && expression[offset++] !== '+') { offset = -1; break; }
          if (expression[offset - 1] === '+' && offset >= expression.length) { offset = -1; break; }
        }
        if (args.length && offset === expression.length) action = { type: 'set-text', target: getTarget(text[2]).id,
          text: args.length === 1 ? args[0] : { fn: 'concat', args } };
      } else if (display && getTarget(display[2])) {
        const selector = display[3] === 'hidden' ? display[4] : literal(display[4]);
        const hidden = display[3] === 'hidden' ? selector === 'true' : selector === 'none';
        if ((display[3] === 'hidden' ? ['true', 'false'] : ['none', 'block', '']).includes(selector)) {
          action = { type: hidden ? 'hide' : 'show', target: getTarget(display[2]).id };
        }
      }
    }
    if (action) {
      const event = marks[signal.trigger];
      node.on ??= {};
      (node.on[event] ??= []).push(action);
      items.push({ nodeId: node.id, trigger: signal.trigger, status: 'converted', rp1Action: action });
    } else {
      items.push({ nodeId: signal.nodeId, trigger: signal.trigger, status: 'dropped',
        ...(signal.scriptListener ? { scriptListener: true } : {}),
        source: code.slice(0, 160),
        reason: signal.scriptListener
          ? 'JS 事件监听未转换：页面脚本通过 addEventListener 绑定，静态转换无法还原脚本行为。'
          : !node ? '没有对应的可编辑源节点。' : '超出受支持的静态 DOM 动作范围。' });
    }
  }
  const converted = items.filter(item => item.status === 'converted').length;
  return { detected: items.length, converted, dropped: items.length - converted, items };
}

// M2：把表格模型里的行内控件/排序/筛选/分页与 normalizeImportedTree 产出的可编辑节点对齐：
//  · 节点名写回模型（native-repeater-table 用同名创建行模板元件，plan 交互按名绑定）；
//  · 行内链接/按钮的 URL 中出现的当前行单元格值替换成 {{COL:N}} 占位（materialize 时再解析成
//    [[Item.ColumnN]] 并带中继器作用域，官方导出 STO 才能编译成 item 表达式）；
//  · 非首行同名控件保留自己的节点但不保留交互（行模板只有一个实例，重复触发会变成找不到目标）；
//  · 还原不了的行内行为逐条写 model.warnings（原因 + 行/列 + 控件文字）。
// 能力 3 第一步：显隐让位/复位（垂直流重排）。
// 转换稿里的元件都是绝对坐标：原页是正常流（显示错误提示会把后面字段推下去、展开卡片会把后面的卡片推下去），
// 在 Axure 里显示/隐藏一个块不会自动移动下面的元件 → 提示文字压住下一行、展开的内容叠在下一张卡片上。
// 这里对最终树做一次后处理：页面级 show/hide 动作的目标 T 若是普通块（不是动态面板/浮层），
// 找到「在 T 下方且水平范围重叠」的最外层节点（不含 T 的祖先/子孙），在同一个 case 里追加 move 动作：
// show → y + T.h，hide → y - T.h（相对位移 delta）。toggle 已转成条件 show/hide 的情况（u7 查看/收起）自然生效。
function applyFlowReflow(rootNode) {
  if (!rootNode || typeof rootNode !== 'object') return 0;
  const rect = new Map(), parentOf = new Map(), byId = new Map(), all = [];
  const walk = (n, ox, oy, inPanel) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) walk(x, ox, oy, inPanel); return; }
    const x = ox + (Number(n.x) || 0), y = oy + (Number(n.y) || 0);
    const w = Number(n.w) || 0, h = Number(n.h) || 0;
    if (n.id) byId.set(String(n.id), n);
    rect.set(n, { x, y, w, h });
    if (n.type || n.kind) {
      if (!inPanel) all.push(n);
      if (Array.isArray(n.children)) for (const c of n.children) { if (c && typeof c === 'object') parentOf.set(c, n); walk(c, x, y, inPanel); }
      if (Array.isArray(n.states)) for (const st of n.states) { if (st && st.root) walk(st.root, 0, 0, true); }
    } else if (Array.isArray(n.children)) {
      for (const c of n.children) walk(c, ox, oy, inPanel);
    }
  };
  walk(rootNode, 0, 0, false);
  const mainSet = new Set(all);
  // 换块 set-size 用的「有可见样式」判断：拆分前算一次（拆分后样式会搬到 bg 叶子，A 本身无样式）
  const FLOW_VIS_KEYS = ['fill', 'fill2', 'gradient', 'stroke', 'strokeWidth', 'radius', 'shadow', 'borderSides', 'borderDetail', 'strokeDashPattern', 'opacity', 'clip'];
  const flowVisSet = new Set(all.filter(n => n && FLOW_VIS_KEYS.some(k => n[k] !== undefined)));
  const bgSplitOf = new Map();
  const bgIds = new Set();
  const isAnc = (a, b) => { let p = parentOf.get(b), d = 0; while (p && d++ < 60) { if (p === a) return true; p = parentOf.get(p); } return false; };
  const isVis = id => ({ fn: 'isVisible', args: [String(id)] });
  const and = (a, b) => (a ? (b ? { op: '&&', left: a, right: b } : a) : b);
  let added = 0;
  // 下方重叠的最外层流节点（排除本组显隐目标，它们自己会被显隐处理，不该被彼此推拉）
  const blockBelow = (block, exclude) => {
    const [bx, by, bw, bh] = block;
    const below = [];
    for (const F of all) {
      if (!F.id || exclude.has(F) || F === rootNode) continue;
      if (F.type === 'dynamic-panel' || Array.isArray(F.states)) continue;
      const fr = rect.get(F);
      if (!fr || fr.w < 2 || fr.h < 2) continue;
      // 展开块原先隐藏不占位：后续节点可能落在它的原坐标范围内（u7 第 2/3 张卡）→ 以块顶为界
      if (fr.y < by - 2) continue;
      const ov = Math.min(fr.x + fr.w, bx + bw) - Math.max(fr.x, bx);
      if (ov <= Math.min(fr.w, bw) * 0.25) continue;
      below.push(F);
    }
    return below.filter(F => !below.some(A => A !== F && isAnc(A, F)));
  };
  const movesFor = (T, type, exclude) => {
    const tr = rect.get(T);
    if (!tr || tr.h < 6 || tr.w < 6) return null;
    const tops = blockBelow([tr.x, tr.y, tr.w, tr.h], exclude);
    if (!tops.length) return null;
    const dy = type === 'show' ? tr.h : -tr.h;
    return tops.map(F => { added++; return { type: 'move', target: F.id, mode: 'delta', x: 0, y: dy, duration: 0 }; });
  };
  // 一个 case（或一段直接动作）的让位守卫：每个目标一条 {when, actions}；
  // 守卫的条件 = 原条件 && 可见性真的变化（show: !isVisible(T)，hide: isVisible(T)）。
  // 这样「重置错误提示」里 hide 一个本来就隐藏的元素不会拉动页面（u6 再提交复位偏 656px 的根因）。
  const handleCase = (c, caseWhen, directActs) => {
    const acts = c ? (c.actions || []) : (directActs || []);
    const showT = [], hideT = [], toggles = [], allTargets = new Set();
    for (const it of acts) {
      if (!it || typeof it !== 'object') continue;
      if (it.type === 'show' || it.type === 'hide') {
        const T = byId.get(String(it.target));
        if (!T) continue;
        allTargets.add(T);
        if (T.type === 'dynamic-panel' || Array.isArray(T.states)) continue;
        if (it.showType === 'lightbox') continue;
        (it.type === 'show' ? showT : hideT).push(T);
      } else if (it.type === 'toggle') {
        const T = byId.get(String(it.target));
        if (T && mainSet.has(T) && T.type !== 'dynamic-panel' && !Array.isArray(T.states)) { allTargets.add(T); toggles.push(T); }
      }
    }
    // 显隐/切换目标所在的祖先容器（卡片、表单容器等）不能被当成「下方节点」推走：
    // 块在卡片内部时，卡片自身的顶与块顶同高，会被误判为排在后面（u7 展开把卡片 1 自己移了 498）。
    const excludeSet = new Set(allTargets);
    for (const T of allTargets) { let p = parentOf.get(T), d0 = 0; while (p && d0++ < 60) { excludeSet.add(p); p = parentOf.get(p); } }
    const dominated = (T, arr) => arr.some(A => A !== T && isAnc(A, T));
    const baseWhen = caseWhen;
    const guards = [];
    // ── 换块让位（u6 表单 → 成功块）──────────────────────────────────────────────
    // 同一 case 里「一块显示、另一块隐藏」（两块都是 >=100 高的块、同父、高度不同）时：
    // 让位量不能逐块相加（+328−631），要按最外层祖先的真实高度差。祖先链自底向上算新高度
    // （最内层共同父按块高差；再往上的祖先被其他兄弟内容撑住、并保留自身内边距），
    // 最外层祖先之外的后续节点按它的高度差移动；祖先链发 set-size（正/反向各一套）。
    let swapPlan = null;
    {
      const topsShow = showT.filter(T => !dominated(T, showT));
      const topsHide = hideT.filter(T => !dominated(T, hideT));
      const bigShow = topsShow.filter(T => (Number(T.h) || 0) >= 100);
      const bigHide = topsHide.filter(T => (Number(T.h) || 0) >= 100);
      if (bigShow.length === 1 && bigHide.length === 1) {
        const S0 = bigShow[0], H0 = bigHide[0];
        const P0 = parentOf.get(S0);
        if (P0 && P0 === parentOf.get(H0) && P0 !== rootNode && (Number(S0.h) || 0) !== (Number(H0.h) || 0)) {
          const contentBottom = (D2) => {
            const kids = (D2.children || []).filter(c => c && typeof c === 'object' && (c.type || c.kind));
            if (!kids.length) return Number(D2.h) || 0;
            let m = 0;
            for (const c of kids) m = Math.max(m, (Number(c.y) || 0) + contentBottom(c));
            return m;
          };
          const chainSizes = (delta) => {
            const out = [];
            let pathChild = null, pathNewH = 0, A = P0, g = 0;
            while (A && A !== rootNode && g++ < 40) {
              const oh = Number(A.h) || 0;
              let nh;
              if (A === P0) nh = Math.round(oh + delta);
              else {
                let otherBottom = 0, maxChildBottom = 0;
                for (const c of (A.children || [])) {
                  if (!c || typeof c !== 'object' || !(c.type || c.kind)) continue;
                  if (bgIds.has(c.id)) continue; // 拆出来的背景形状不算「兄弟内容」（它跟着所属 box 变）
                  const cb = (Number(c.y) || 0) + (Number(c.h) || 0);
                  maxChildBottom = Math.max(maxChildBottom, cb);
                  if (c === pathChild) continue;
                  otherBottom = Math.max(otherBottom, (Number(c.y) || 0) + contentBottom(c));
                }
                const pad = Math.max(0, oh - maxChildBottom);
                const pathBottom = (Number(pathChild?.y) || 0) + pathNewH;
                nh = Math.round(Math.max(otherBottom, pathBottom) + pad);
              }
              out.push({ A, oh, nh });
              pathChild = A; pathNewH = nh; A = parentOf.get(A);
            }
            return out;
          };
          // 目标态（S0 可见、H0 隐藏）与前态（S0 隐藏、H0 可见）各自相对静态初始态的高度：
          // 均含兄弟内容钳制。例 u6：提交方向 post 卡片 408/网格 615/区块 815，pre 为初始 711/711/911。
          const dPost = (S0.hidden ? (Number(S0.h) || 0) : 0) - (!H0.hidden ? (Number(H0.h) || 0) : 0);
          const dPre = (S0.hidden ? 0 : -(Number(S0.h) || 0)) + (H0.hidden ? (Number(H0.h) || 0) : 0);
          const post = chainSizes(dPost), pre = chainSizes(dPre);
          // 只有「有可见样式」的祖先 box 才需要 set-size（外观收缩）；无 fill/stroke 的纯容器
          // 不拆背景、不 resize（u3 侧边栏 1 无样式 → 造出空背景盒被编译器丢掉，set-size 按名找不到）
          const VIS_KEYS = FLOW_VIS_KEYS;
          const hasVis = (A) => flowVisSet.has(A);
          const boxOf = (ch) => ch.filter(e => e.A.id && mainSet.has(e.A) && e.A.type === 'box' && e.oh > 4 && e.nh > 4 && hasVis(e.A));
          const pb = boxOf(post), rb = boxOf(pre);
          const outerEntry = post.length ? post[post.length - 1] : null;
          const outerA = outerEntry && outerEntry.A;
          if (pb.length && rb.length && outerA && outerA.id) {
            const or = rect.get(outerA);
            const exclude2 = new Set(excludeSet);
            (function addDesc(D2) { for (const c of (D2.children || [])) { if (!c || typeof c !== 'object') continue; if (c.type || c.kind) exclude2.add(c); addDesc(c); } })(outerA);
            const below = or ? blockBelow([or.x, or.y, or.w, or.h], exclude2) : [];
            const preOuter = pre.find(e => e.A === outerA), postOuter = post.find(e => e.A === outerA);
            // Axure 的 Layer（Group）Set Size 会按百分比缩放子元件位置（u6 实测：标题/图标叠在一起）。
            // 所以带外观又有子件的祖先 box 不能直接 set-size：把它的外观（fill/stroke/radius/shadow…）
            // 搬到一个前插的同级背景叶子 box（无子件 → 编译成普通 vectorShape，set-size 只改它的尺寸），
            // 容器本身去掉外观只留子件；set-size 改指这个背景形状。
            const splitBg = (A) => {
              if (bgSplitOf.has(A)) return bgSplitOf.get(A);
              const kids = (A.children || []).filter(c => c && typeof c === 'object' && (c.type || c.kind));
              if (!kids.length) return A.id; // 叶子 box：本身就会编译成普通形状
              const par = parentOf.get(A);
              if (!par || !Array.isArray(par.children)) return A.id;
              const pr = rect.get(par), ar = rect.get(A);
              if (!pr || !ar) return A.id;
              let bgId = String(A.id) + '__bg'; let n = 2;
              while (byId.has(bgId)) bgId = String(A.id) + '__bg' + (n++);
              const bg = { id: bgId, type: 'box', name: (A.name ? A.name + '·背景' : '背景'), x: Math.round(ar.x - pr.x), y: Math.round(ar.y - pr.y), w: ar.w, h: ar.h };
              for (const k of VIS_KEYS) if (A[k] !== undefined) { bg[k] = A[k]; delete A[k]; }
              const idx = par.children.indexOf(A);
              par.children.splice(idx, 0, bg);
              byId.set(bgId, bg); rect.set(bg, { x: ar.x, y: ar.y, w: ar.w, h: ar.h }); parentOf.set(bg, par);
              bgSplitOf.set(A, bgId); bgIds.add(bgId);
              return bgId;
            };
            const mkActs = (sizes, dy) => {
              const a2 = [];
              for (const F2 of below) { if (F2.id) a2.push({ type: 'move', target: F2.id, mode: 'delta', x: 0, y: dy, duration: 0 }); }
              // 祖先 set-size 无条件发（包括 nh===oh 的复位态）：否则反向只移动页脚、祖先框停在缩小态
              for (const e of sizes) if (hasVis(e.A)) a2.push({ type: 'set-size', target: splitBg(e.A), height: e.nh, duration: 0 });
              return a2;
            };
            swapPlan = {
              S0, H0,
              actsPost: mkActs(pb, (postOuter ? postOuter.nh : 0) - (preOuter ? preOuter.nh : 0)),
              actsPre: mkActs(rb, (preOuter ? preOuter.nh : 0) - (postOuter ? postOuter.nh : 0)),
            };
          }
        }
      }
    }
    for (const T of showT) {
      if (dominated(T, showT)) continue;
      if (swapPlan && T === swapPlan.S0) continue;
      const mv = movesFor(T, 'show', excludeSet);
      if (mv) guards.push({ when: and(baseWhen, { fn: 'not', args: [isVis(T.id)] }), actions: mv });
    }
    for (const T of hideT) {
      if (dominated(T, hideT)) continue;
      if (swapPlan && T === swapPlan.H0) continue;
      const mv = movesFor(T, 'hide', excludeSet);
      if (mv) guards.push({ when: and(baseWhen, isVis(T.id)), actions: mv });
    }
    if (swapPlan) {
      const visH0 = isVis(swapPlan.H0.id), visS0 = isVis(swapPlan.S0.id);
      // 方向一：S0 当前隐藏、H0 当前可见 → 执行后变成 S0 可见、H0 隐藏（post 尺寸 + 外层高度差）
      guards.push({ when: and(baseWhen, and({ fn: 'not', args: [visS0] }, visH0)), actions: swapPlan.actsPost });
      // 方向二：反向（再提交一份需求：显示表单、隐藏成功块）→ pre 尺寸（初始高）+ 反向位移
      guards.push({ when: and(baseWhen, and(visS0, { fn: 'not', args: [visH0] })), actions: swapPlan.actsPre });
    }
    // toggle 条件组（u7 查看/收起详情）：按用例方向把一组 toggle 目标合成块，收起 −块高 / 展开 +块高
    {
      const desc = String((c && (c.description || c.label)) || '');
      const dir = /收起|折叠|collapse/i.test(desc) ? 'hide' : (/展开|expand/i.test(desc) ? 'show' : '');
      if (dir && toggles.length) {
        const trs = toggles.map(n => rect.get(n)).filter(r => r && r.w >= 2 && r.h >= 6);
        if (trs.length) {
          const bx = Math.min(...trs.map(r => r.x)), by = Math.min(...trs.map(r => r.y));
          const bx2 = Math.max(...trs.map(r => r.x + r.w)), by2 = Math.max(...trs.map(r => r.y + r.h));
          const bh = by2 - by;
          if (bh >= 6) {
            const tops = blockBelow([bx, by, bx2 - bx, bh], excludeSet);
            if (tops.length) {
              const dy = dir === 'show' ? bh : -bh;
              const mv = tops.map(F => { added++; return { type: 'move', target: F.id, mode: 'delta', x: 0, y: dy, duration: 0 }; });
              // toggle 的方向已由按钮文案条件（==收起详情 / 非收起）唯一确定，不再叠加 isVisible：
              // 实测对 toggle 目标（隐藏的 box 分组）读可见性会在收起分支求值时中断后续 case（u7 收起失效）
              guards.push({ when: baseWhen, actions: mv });
            }
          }
        }
      }
    }
    return guards;
  };
  // 事件序列：{cases:[...]} 是一个 if/else 链（else 必须收尾），守卫要作为独立组插在它前面；
  // 连续的直接动作（u6 再提交按钮的 show/hide 平铺列表）视为一组，守卫整组插在段首。
  const processEvent = (evValue) => {
    let seq;
    if (Array.isArray(evValue)) seq = evValue;
    else if (evValue && typeof evValue === 'object' && Array.isArray(evValue.cases)) seq = [evValue];
    else return evValue;
    const out = [];
    let i = 0;
    while (i < seq.length) {
      const el = seq[i];
      if (el && Array.isArray(el.cases)) {
        // toggle 条件组（u7 查看/收起详情）保持轮 10 的已验证形态：按文案方向把 move 追加进 case 动作，
        // 不展开链、不加可见性守卫（实测展开后收起分支在 Axure 里不触发）。
        if (el.cases.some(c => Array.isArray(c.actions) && c.actions.some(a => a && a.type === 'toggle'))) {
          for (const c of el.cases) {
            const acts = c && Array.isArray(c.actions) ? c.actions : [];
            const toggles = [], tset = new Set();
            for (const it of acts) {
              if (!it || it.type !== 'toggle' || !it.target) continue;
              const T = byId.get(String(it.target));
              if (T && mainSet.has(T) && T.type !== 'dynamic-panel' && !Array.isArray(T.states)) { toggles.push(T); tset.add(T); }
            }
            if (!toggles.length) continue;
            const desc = String((c && (c.description || c.label)) || '');
            const dir = /收起|折叠|collapse/i.test(desc) ? 'hide' : (/展开|expand/i.test(desc) ? 'show' : '');
            if (!dir) continue;
            const excludeSet = new Set(tset);
            for (const T of tset) { let p = parentOf.get(T), d0 = 0; while (p && d0++ < 60) { excludeSet.add(p); p = parentOf.get(p); } }
            const trs = toggles.map(n => rect.get(n)).filter(r => r && r.w >= 2 && r.h >= 6);
            if (!trs.length) continue;
            const bx = Math.min(...trs.map(r => r.x)), by = Math.min(...trs.map(r => r.y));
            const bx2 = Math.max(...trs.map(r => r.x + r.w)), by2 = Math.max(...trs.map(r => r.y + r.h));
            const bh = by2 - by;
            if (bh < 6) continue;
            const tops = blockBelow([bx, by, bx2 - bx, bh], excludeSet);
            const dy = dir === 'show' ? bh : -bh;
            for (const F of tops) { if (!F.id) continue; acts.push({ type: 'move', target: F.id, mode: 'delta', x: 0, y: dy, duration: 0 }); added++; }
          }
          out.push(el);
          i++;
          continue;
        }
        // cases 链保持原样（c.when/else 不动，测试与原生语义都不变），守卫插在链前：
        // 每个守卫的条件 = 「前面所有 case 都不成立」&& 该 case 的条件 && 可见性真的变化。
        // 这样同一字段的多条规则（未填/长度不足，else-if 链）在空提交时只有第一条的可见性条件成立，
        // 不会重复推挤（u1 实测 4 字段的按钮从错误地推 114px 修正为 4×19=76px）。
        let prevOr;
        for (const c of el.cases) {
          let cond;
          if (c && c.when !== undefined) cond = c.when;
          if (prevOr) cond = cond !== undefined ? { op: '&&', left: { fn: 'not', args: [prevOr] }, right: cond } : { fn: 'not', args: [prevOr] };
          for (const g of handleCase(c, cond, null)) out.push({ cases: [g] });
          if (c && c.when !== undefined) prevOr = prevOr ? { op: '||', left: prevOr, right: c.when } : c.when;
        }
        out.push(el);
        i++;
      } else {
        const seg = [];
        while (i < seq.length && !(seq[i] && Array.isArray(seq[i].cases))) { seg.push(seq[i]); i++; }
        for (const g of handleCase(null, undefined, seg)) out.push({ cases: [g] });
        out.push(...seg);
      }
    }
    return out;
  };
  const seenVisit = new WeakSet();
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) visit(x); return; }
    if (seenVisit.has(n)) return;
    seenVisit.add(n);
    if (n.on && typeof n.on === 'object') {
      for (const ev of Object.keys(n.on)) {
        // 只处理 click 级事件：hover 交互常与浮层折叠进面板的宿主共享/相邻，面板内副本引用
        // 页面级节点会触发跨作用域 E_REFERENCE（baseline-full 实测），hover 保持既有形态。
        if (ev !== 'click' && ev !== 'tap') continue;
        const v = n.on[ev];
        const nv = processEvent(v);
        if (nv !== v) n.on[ev] = nv;
      }
    }
    if (Array.isArray(n.children)) n.children.forEach(visit);
    // 不递归面板 states：面板内是浮层/内联交互，其动作引用页面级元件会跨作用域（编译 E_REFERENCE），
    // 且旧版（轮10）也只处理页面级 host，面板内交互不参与垂直流让位。
  };
  visit(rootNode);
  return added;
}

// 能力 2 最后一块：列表筛选（u7 城市/类型 chips）。探针给出「chip 组 × 卡片可见性」矩阵后，
// 生成原生交互：全局变量 f_g<gi> 存当前选中值（初始 all），chip 点击 set-variable 后按数据顺序
// 对每张卡做条件显隐（多组 AND）并用 f_pos 累加把可见卡重新贴到列表顶（move location，间距=相邻卡高差）；
// 同时累加 f_cnt 更新「共 N 个职位」计数与空状态。
function applyFilterPlans(plans, state) {
  if (!plans || !plans.ok || !Array.isArray(plans.groups) || !Array.isArray(plans.cards)) return 0;
  const ALL_RE = /^(全部|不限|所有|all)/i;
  const groups = plans.groups.filter(g => Array.isArray(g.chips) && g.chips.length > 1 && g.chips.some(c => ALL_RE.test(String(c.text || ''))));
  const nodes = plans.cards.map(id => state.nodesByDomId.get(String(id))).filter(Boolean);
  if (!groups.length || nodes.length < 3) return 0;
  const absOf = (n) => { let x = Number(n.x) || 0, y = Number(n.y) || 0, p = state.parentOf?.get(n.id), g = 0; while (p && p !== state.rootNode && g++ < 60) { x += Number(p.x) || 0; y += Number(p.y) || 0; p = state.parentOf?.get(p.id); } return { x, y }; };
  const cards = nodes.map(n => ({ n, abs: absOf(n) })).sort((a, b) => a.abs.y - b.abs.y || a.abs.x - b.abs.x);
  const diffs = []; for (let i = 1; i < cards.length; i++) { const d0 = cards[i].abs.y - cards[i - 1].abs.y; if (d0 > 20) diffs.push(d0); }
  diffs.sort((a, b) => a - b);
  const fallbackGap = (Number(cards[0].n.h) || 100) + 14;
  const gap = diffs.length ? diffs[Math.floor(diffs.length / 2)] : fallbackGap;
  if (!(gap > 20)) return 0;
  const cardVals = cards.map((c, i) => groups.map(g => {
    for (const ch of g.chips) {
      if (ALL_RE.test(String(ch.text || ''))) continue;
      if ((ch.visible || []).includes(i)) return String(ch.text);
    }
    return null;
  }));
  const subtreeOf = (n, out = []) => { if (!n || typeof n !== 'object') return out; out.push(n); for (const k of (n.children || [])) subtreeOf(k, out); return out; };
  const togglesOf = (node) => {
    const set = new Set();
    for (const nd of subtreeOf(node)) {
      if (!nd.on || typeof nd.on !== 'object') continue;
      for (const ev of Object.keys(nd.on)) {
        const v = nd.on[ev];
        const seq = Array.isArray(v) ? v : (v && Array.isArray(v.cases) ? [{ cases: v.cases }] : (v ? [v] : []));
        for (const el of seq) {
          if (!el || typeof el !== 'object') continue;
          if (Array.isArray(el.cases)) for (const c2 of el.cases) for (const a of (c2.actions || [])) if (a && a.type === 'toggle' && a.target) set.add(String(a.target));
          else if (el.type === 'toggle' && el.target) set.add(String(el.target));
        }
      }
    }
    return set;
  };
  const detailSets = cards.map(c => togglesOf(c.n));
  state.variables = state.variables || {};
  const varNames = groups.map((g, gi) => `f_g${gi}`);
  for (const vn of varNames) if (!(vn in state.variables)) state.variables[vn] = { type: 'text', value: 'all' };
  if (!('f_pos' in state.variables)) state.variables['f_pos'] = { type: 'number', value: 0 };
  if (!('f_cnt' in state.variables)) state.variables['f_cnt'] = { type: 'number', value: 0 };
  const countNode = state.nodesByDomId.get('resultCount') || null;
  const emptyNode = state.nodesByDomId.get('emptyState') || null;
  const isTextTarget = (n) => n && ['label', 'paragraph', 'button', 'badge', 'input', 'textarea'].includes(n.type);
  // 关键词搜索（u7）：#keyword 输入框文本参与每张卡的匹配（空关键词不限制）
  const allNodes = (() => { const out = []; const w = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(w); return; } out.push(n); for (const k of (n.children || [])) w(k); if (Array.isArray(n.states)) for (const st of n.states) if (st && st.root) w(st.root); }; w(state.rootNode); return out; })();
  const kwNode = state.nodesByDomId.get('keyword') || allNodes.find(n => n.id === 'keyword') || null;
  const kwRef = kwNode ? kwNode.id : null;
  if (kwRef) for (const vn of ['kw_t', 'kw_r1', 'kw_r2', 'kw_r3', 'kw_r4', 'kw_w1', 'kw_w2', 'kw_w3', 'kw_w4', 'kw_w5']) if (!(vn in state.variables)) state.variables[vn] = { type: 'text', value: '' };
  // 源页 haystack = data-keywords + textContent（小写），按空白分词后 every 词都要出现。
  // 卡片可见文本很长、在条件里会重复多次 → 每张卡建一个页面级隐藏「检索文本」label（静态小写文本），
  // 条件里只引用它的文本。（data-keywords 属性未采集：近似只用卡片可见文本，与之前一致。）
  const hayRefs = [];
  if (kwRef) {
    state.rootNode.children = state.rootNode.children || [];
    cards.forEach((c, i) => {
      const ts = subtreeOf(c.n).filter(nd => nd && ['label', 'paragraph', 'button', 'badge'].includes(nd.type) && String(nd.text || '').trim()).map(nd => String(nd.text));
      const hayId = '__hay' + i;
      let hn = allNodes.find(n => n && n.id === hayId);
      if (!hn) {
        hn = { id: hayId, type: 'label', name: '检索文本 ' + (i + 1), text: ts.join(' ').toLowerCase(), x: 0, y: 0, w: 10, h: 10, hidden: true };
        state.rootNode.children.push(hn);
        allNodes.push(hn);
      }
      hayRefs[i] = hayId;
    });
  }
  const matchCond = (i) => {
    let cond = null;
    groups.forEach((g, gi) => {
      const vn = varNames[gi];
      const v = cardVals[i][gi];
      const allCond = { op: '==', left: { variable: vn }, right: 'all' };
      const c = v !== null ? { op: '||', left: allCond, right: { op: '==', left: { variable: vn }, right: v } } : allCond;
      cond = cond ? { op: '&&', left: cond, right: c } : c;
    });
    if (kwRef) {
      // 关键词多词 AND（源页：kw 按空白分词 every(word => haystack.includes(word))）。
      // 分词在点击动作开头用 set-variable 写进 kw_w1..kw_w5（表达式：indexOf(' ')+slice+trim 链），
      // 条件里只引用变量与隐藏的检索文本 label —— 避免表达式树被重复展开（曾把 compile-plan 撑到 358MB）。
      const hay = { widget: { ref: hayRefs[i] } };
      let kwc = { fn: 'contains', args: [hay, { variable: 'kw_w1' }] };
      for (const vn of ['kw_w2', 'kw_w3', 'kw_w4', 'kw_w5']) {
        kwc = { op: '&&', left: kwc, right: { op: '||', left: { op: '==', left: { variable: vn }, right: '' }, right: { fn: 'contains', args: [hay, { variable: vn }] } } };
      }
      cond = cond ? { op: '&&', left: cond, right: kwc } : kwc;
    }
    return cond || { op: '==', left: { variable: varNames[0] }, right: 'all' };
  };
  const showList = (i) => {
    const ex = new Set();
    for (const t of detailSets[i]) ex.add(String(t));
    return subtreeOf(cards[i].n).filter(nd => nd.id && !ex.has(String(nd.id))).map(nd => ({ type: 'show', target: nd.id, duration: 0 }));
  };
  const hideList = (i) => {
    const list = subtreeOf(cards[i].n).filter(nd => nd.id).map(nd => ({ type: 'hide', target: nd.id, duration: 0 }));
    const seen = new Set(list.map(a => a.target));
    for (const t of detailSets[i]) {
      const dn = state.nodesByDomId.get(String(t)) || byIdLookup(state, String(t));
      if (!dn) continue;
      for (const nd of subtreeOf(dn)) if (nd.id && !seen.has(nd.id)) { seen.add(nd.id); list.push({ type: 'hide', target: nd.id, duration: 0 }); }
    }
    return list;
  };
  const applyActs = () => {
    const acts = [];
    if (kwRef) {
      const kv = n => ({ variable: n });
      const tpl = n => ({ fn: 'concat', args: [kv(n), ' '] });
      const pIdx = n => ({ fn: 'indexOf', args: [tpl(n), ' '] });
      const wordOf = n => ({ fn: 'trim', args: [{ fn: 'slice', args: [tpl(n), 0, pIdx(n)] }] });
      const restOf = n => ({ fn: 'trim', args: [{ fn: 'slice', args: [tpl(n), { op: '+', left: pIdx(n), right: 1 }] }] });
      const kwW = { widget: { ref: kwRef } };
      const ph = String((kwNode && kwNode.placeholder) || '');
      const isPh = ph ? { op: '||', left: { op: '==', left: kwW, right: '' }, right: { op: '==', left: kwW, right: ph } } : { op: '==', left: kwW, right: '' };
      acts.push({ cases: [
        { when: isPh, actions: [{ type: 'set-variable', variable: 'kw_t', value: '' }] },
        { else: true, actions: [{ type: 'set-variable', variable: 'kw_t', value: { fn: 'lower', args: [{ fn: 'trim', args: [kwW] }] } }] },
      ] });
      acts.push({ type: 'set-variable', variable: 'kw_w1', value: wordOf('kw_t') });
      acts.push({ type: 'set-variable', variable: 'kw_r1', value: restOf('kw_t') });
      acts.push({ type: 'set-variable', variable: 'kw_w2', value: wordOf('kw_r1') });
      acts.push({ type: 'set-variable', variable: 'kw_r2', value: restOf('kw_r1') });
      acts.push({ type: 'set-variable', variable: 'kw_w3', value: wordOf('kw_r2') });
      acts.push({ type: 'set-variable', variable: 'kw_r4', value: restOf('kw_r2') });
      acts.push({ type: 'set-variable', variable: 'kw_w4', value: wordOf('kw_r4') });
      acts.push({ type: 'set-variable', variable: 'kw_r3', value: restOf('kw_r4') });
      acts.push({ type: 'set-variable', variable: 'kw_w5', value: { fn: 'trim', args: [kv('kw_r3')] } });
    }
    acts.push({ type: 'set-variable', variable: 'f_pos', value: Math.round(cards[0].abs.y) });
    acts.push({ type: 'set-variable', variable: 'f_cnt', value: 0 });
    for (let i = 0; i < cards.length; i++) {
      acts.push({ cases: [
        { when: matchCond(i), actions: [
          ...showList(i),
          { type: 'move', target: cards[i].n.id, mode: 'location', x: Math.round(cards[i].abs.x), y: { variable: 'f_pos' }, duration: 0 },
          { type: 'set-variable', variable: 'f_pos', value: { op: '+', left: { variable: 'f_pos' }, right: gap } },
          { type: 'set-variable', variable: 'f_cnt', value: { op: '+', left: { variable: 'f_cnt' }, right: 1 } },
        ] },
        { else: true, actions: hideList(i) },
      ] });
    }
    if (countNode && isTextTarget(countNode)) {
      acts.push({ type: 'set-text', target: countNode.id, text: { fn: 'concat', args: ['共 ', { fn: 'text', args: [{ variable: 'f_cnt' }] }, ' 个职位'] } });
    }
    if (emptyNode) {
      const showAll = subtreeOf(emptyNode).filter(nd => nd.id).map(nd => ({ type: 'show', target: nd.id, duration: 0 }));
      const hideAll = subtreeOf(emptyNode).filter(nd => nd.id).map(nd => ({ type: 'hide', target: nd.id, duration: 0 }));
      acts.push({ cases: [{ when: { op: '==', left: { variable: 'f_cnt' }, right: 0 }, actions: showAll }, { else: true, actions: hideAll }] });
    }
    return acts;
  };
  // chips 的选中视觉：rp1 没有「选中样式」动作，这里用「选中态副本」盖章：
  // 原 chip 统一改成未选中样式，每组给每个 chip 复制一个 active 样式副本（初始只有 active 的副本可见），
  // 点击任一 chip 时隐藏本组全部副本、只显示自己那份副本（副本与 chip 共用同一 click 动作）。
  const STYLE_KEYS = ['fill', 'stroke', 'strokeWidth', 'borderSides', 'borderTop', 'borderBottom', 'color', 'fontSize', 'fontWeight', 'fontFamily', 'radius', 'letterSpacing', 'lineHeight', 'align', 'valign', 'textPaddingX', 'textPaddingLeft', 'textPaddingRight', 'textPaddingTop', 'textPaddingBottom', 'gradient', 'shadow', 'opacity', 'rotation', 'width', 'height'];
  const grabStyle = (nd) => { const o = {}; for (const k of STYLE_KEYS) if (nd[k] !== undefined) o[k] = nd[k]; return o; };
  let added = 0;
  const selByGroup = [];
  groups.forEach((g, gi) => {
    const nodesOfGroup = g.chips.map(ch => state.nodesByDomId.get(String(ch.id)) || null);
    const activeIdx = g.chips.findIndex(ch => ch.active);
    const activeNode = nodesOfGroup[activeIdx >= 0 ? activeIdx : 0];
    const normalNode = nodesOfGroup.find((nd, i) => nd && i !== (activeIdx >= 0 ? activeIdx : 0)) || activeNode;
    const activeStyle = activeNode ? grabStyle(activeNode) : {};
    const normalStyle = normalNode ? grabStyle(normalNode) : {};
    const selMap = new Array(g.chips.length).fill(null);
    if (activeNode && normalNode) {
      g.chips.forEach((ch, i) => {
        const node = nodesOfGroup[i];
        if (!node) return;
        // 原 chip → 未选中样式（「全部」原本是蓝色 active，也要改成灰）
        for (const k of STYLE_KEYS) { if (normalStyle[k] !== undefined) node[k] = normalStyle[k]; else delete node[k]; }
        const parent = state.parentOf?.get(node.id) || state.rootNode;
        if (!parent) return;
        let clone;
        try { clone = { ...node }; if ('children' in clone) clone.children = []; } catch (e) { return; }
        const selId = String(node.id) + '__sel';
        if (state.usedIds) state.usedIds.add(selId);
        clone.id = selId;
        clone.name = String(node.name || ch.text || '') + '（选中）';
        if (clone.domId) delete clone.domId;
        delete clone.on; delete clone.visible;
        for (const k of STYLE_KEYS) { if (activeStyle[k] !== undefined) clone[k] = activeStyle[k]; }
        clone.hidden = !(i === (activeIdx >= 0 ? activeIdx : 0));
        if (clone.hidden === false) delete clone.hidden;
        parent.children = parent.children || [];
        parent.children.push(clone);
        selMap[i] = selId;
      });
    }
    for (let i = 0; i < g.chips.length; i++) {
      const ch = g.chips[i];
      const node = nodesOfGroup[i];
      if (!node) continue;
      node.on = node.on || {};
      const setAct = { type: 'set-variable', variable: varNames[gi], value: ALL_RE.test(String(ch.text || '')) ? 'all' : String(ch.text) };
      const prev = node.on.click;
      const prevActs = prev ? (Array.isArray(prev) ? prev : [prev]) : [];
      const clickActs = [...prevActs, setAct, ...applyActs()];
      // 本组选中副本切换（放在筛选动作之后；副本自身也共用这个数组）
      const selIds = selMap.map(x => x).filter(Boolean);
      if (selIds.length) {
        for (const sid of selIds) clickActs.push({ type: 'hide', target: sid, duration: 0 });
        if (selMap[i]) clickActs.push({ type: 'show', target: selMap[i], duration: 0 });
      }
      node.on.click = clickActs;
      added++;
    }
    selByGroup[gi] = selMap;
    // 副本共用对应 chip 的 click 数组（此时数组已完整；对象引用共享）
    if (selMap.some(Boolean)) {
      const parent = state.parentOf?.get(nodesOfGroup.find(Boolean).id) || state.rootNode;
      for (let i = 0; i < g.chips.length; i++) {
        if (!selMap[i]) continue;
        const clone = (parent.children || []).find(nd => nd && nd.id === selMap[i]);
        if (clone) { clone.on = { click: nodesOfGroup[i].on.click }; }
      }
    }
  });
  // 搜索按钮 / 热门搜索标签 / 清除筛选条件（u7 原页行为：填入关键词或清空后重新筛选）
  // 源页：搜索提交、热门搜索点击后都会 scrollIntoView(#jobs)（#jobs = section.filters）。
  let jobsNode = state.nodesByDomId.get('jobs') || allNodes.find(n => n && (n.id === 'jobs' || n.domId === 'jobs')) || null;
  if (!jobsNode) {
    // #jobs（section.filters）的 domId 在转换里丢了：用筛选 chip 节点的最近公共祖先当滚动目标
    try {
      const chipNodes = [];
      for (const g of groups) for (const ch of (g.chips || [])) { const nd = state.nodesByDomId.get(String(ch.id)); if (nd) chipNodes.push(nd); }
      if (chipNodes.length) {
        const anc = (a, b) => { let p = state.parentOf?.get(b.id), d = 0; while (p && d++ < 60) { if (p === a) return true; p = state.parentOf?.get(p.id); } return false; };
        let p0 = state.parentOf?.get(chipNodes[0].id);
        while (p0 && p0 !== state.rootNode) {
          if (chipNodes.every(c => c === p0 || anc(p0, c))) { jobsNode = p0; break; }
          p0 = state.parentOf?.get(p0.id);
        }
      }
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] u7 jobs lca failed', e && e.message); }
  }
  const scrollJobs = jobsNode && jobsNode.id ? { type: 'scroll-to', target: jobsNode.id } : null;
  if (process.env.ZEE_DEBUG) console.error('[dbg] u7 jobs scroll target', jobsNode ? jobsNode.id : 'none');
  const searchBtn = allNodes.find(n => n.type === 'button' && /搜索职位/.test(String(n.text || '')));
  if (searchBtn) { searchBtn.on = searchBtn.on || {}; searchBtn.on.click = [...applyActs(), ...(scrollJobs ? [scrollJobs] : [])]; added++; }
  const hotBox = allNodes.find(n => n.type === 'box' && /热门搜索/.test(String(n.name || '')));
  if (hotBox && kwRef) {
    for (const nd of subtreeOf(hotBox)) {
      if (nd.type !== 'button') continue;
      const t = String(nd.text || '').trim();
      if (!t || t.length > 12) continue;
      nd.on = nd.on || {};
      nd.on.click = [{ type: 'set-text', target: kwRef, text: t }, ...applyActs(), ...(scrollJobs ? [scrollJobs] : [])];
      added++;
    }
  }
  const clearBtn = state.nodesByDomId.get('clearFilters') || allNodes.find(n => n.id === 'clearFilters');
  if (clearBtn) {
    const acts = [];
    if (kwRef) acts.push({ type: 'set-text', target: kwRef, text: '' });
    groups.forEach((g, gi) => acts.push({ type: 'set-variable', variable: varNames[gi], value: 'all' }));
    for (let gi = 0; gi < groups.length; gi++) {
      const sm = selByGroup[gi] || [];
      for (let ci = 0; ci < sm.length; ci++) if (sm[ci]) acts.push({ type: ci === 0 ? 'show' : 'hide', target: sm[ci], duration: 0 });
    }
    clearBtn.on = clearBtn.on || {};
    clearBtn.on.click = [...acts, ...applyActs()];
    added++;
  }
  return added;
}
function byIdLookup(state, id) {
  let hit = null;
  (function w(n) {
    if (hit || !n || typeof n !== 'object') return;
    if (n.id === id) { hit = n; return; }
    for (const k of (n.children || [])) w(k);
  })(state.rootNode);
  return hit;
}

// 能力 2：u5「合法提交 → 新增一张卡片」（data-add 的静态等价实现）。
// 场景：表单提交按钮文字含「创建/新建/新增/添加」且成功分支（label 含「校验通过」）存在；
// 页面有 todo/待办 列容器（id/name 匹配），其 children 是多张同构卡片。
// 做法：克隆待办列最后一张卡为 2 份隐藏模板（id 加 __a1/__a2，去掉卡片的点击详情），
// 成功分支里按变量 f_addt（0/1）选择模板：show 全部模板节点 + set-text 填表单值（标题/优先级/负责人/头像/截止/类型）
// + 下方重叠节点下移（+卡高+间距）+ f_addt+1；末尾 set-text 计数标签「count-xxx」= 基数 + f_addt；并关闭新建弹层。
function applyFormAdd(state) {
  if (!state || !state.rootNode) return 0;
  state.variables = state.variables || {};
  const panelNodes = new Set();
  const walkNodes = (n, out = [], inPanel = false) => {
    if (!n || typeof n !== 'object') return out;
    out.push(n);
    if (inPanel) panelNodes.add(n);
    for (const k of (n.children || [])) walkNodes(k, out, inPanel);
    if (Array.isArray(n.states)) for (const st of n.states) if (st && st.root) walkNodes(st.root, out, true);
    return out;
  };
  const all = walkNodes(state.rootNode);
  const isTextKind = (n) => n && ['label', 'paragraph', 'button', 'badge'].includes(n.type) && typeof n.text === 'string' && String(n.text).trim();
  let successCase = null, submitBtn = null;
  for (const n of all) {
    if (n.type !== 'button' || !n.on || typeof n.on !== 'object') continue;
    if (!/创建|新建|新增|添加/.test(String(n.text || n.name || ''))) continue;
    const click = n.on.click;
    const seq = Array.isArray(click) ? click : (click ? [click] : []);
    let hit = null;
    for (const el of seq) {
      if (!el || typeof el !== 'object') continue;
      const cs = Array.isArray(el.cases) ? el.cases : [];
      for (const c of cs) if (c && Array.isArray(c.actions) && /校验通过/.test(String(c.label || c.description || ''))) hit = c;
    }
    if (hit) { successCase = hit; submitBtn = n; break; }
  }
  if (!successCase) { if (process.env.ZEE_DEBUG) { const bts = all.filter(n => n && n.type === 'button' && n.on).map(n => ({ t: String(n.text || n.name || '').slice(0, 12), ks: Object.keys(n.on || {}), ct: Array.isArray(n.on.click) ? 'arr' : typeof n.on.click })); console.error('[dbg] form add buttons', JSON.stringify(bts).slice(0, 500)); } if (process.env.ZEE_DEBUG) console.error('[dbg] form add skip #2'); return 0; }
  let colNode = null;
  for (const n of all) {
    if (!n.id || !Array.isArray(n.children) || n.children.length < 2) continue;
    const sig = String(n.id) + ' ' + String(n.name || '');
    if (!/todo|待办/i.test(sig)) continue;
    const kids = n.children.filter(c => c && c.children && c.children.length > 2 && (Number(c.h) || 0) > 40);
    if (kids.length >= 2) { colNode = n; break; }
  }
  if (!colNode) return 0;
  const cards = colNode.children.filter(c => c && c.children && c.children.length > 2 && (Number(c.h) || 0) > 40).slice().sort((a, b) => (Number(a.y) || 0) - (Number(b.y) || 0));
  if (!cards.length) return 0;
  const byId = id => state.nodesByDomId.get(String(id)) || all.find(n => n.id === id) || null;
  const titleInput = byId('fTitle'); const priSel = byId('fPri'); const ownerSel = byId('fOwner'); const dueInput = byId('fDue');
  if (!titleInput || !ownerSel || !priSel || !dueInput) return 0;
  const ownerOpts = Array.isArray(ownerSel.options) ? ownerSel.options.map(x => (typeof x === 'string' ? x : (x && (x.text || x.label)) || '')) : [];
  if (!ownerOpts.length) return 0;
  const tplCard = cards[cards.length - 1];
  let gap = 10; const diffs2 = [];
  for (let i = 1; i < cards.length; i++) { const d0 = (Number(cards[i].y) || 0) - ((Number(cards[i - 1].y) || 0) + (Number(cards[i - 1].h) || 0)); if (d0 >= 0 && d0 < 60) diffs2.push(d0); }
  if (diffs2.length) gap = Math.min(...diffs2);
  const cardH = Number(tplCard.h) || 101;
  const step = cardH + gap;
  const pickFields = (sub) => {
    const ts = walkNodes(sub).filter(isTextKind);
    const used = new Set();
    const pick = (re, pred) => { for (const n of ts) { if (used.has(n)) continue; const t = String(n.text || '').trim(); if (re ? re.test(t) : (pred && pred(t))) { used.add(n); return n; } } return null; };
    const pri = pick(/^(高|中|低)优先级$/);
    const owner = pick(null, t => ownerOpts.includes(t));
    const avatar = pick(null, t => t.length <= 2 && ownerOpts.some(o => o.includes(t)) && !(owner && t === String(owner.text).trim()));
    const due = pick(/^\d{1,2}[-/]\d{1,2}$/);
    const title = ts.filter(n => !used.has(n) && String(n.text).trim().length >= 5).sort((a, b) => String(b.text).length - String(a.text).length)[0] || null;
    if (title) used.add(title);
    const typeTag = ts.filter(n => !used.has(n) && String(n.text).trim().length <= 4)[0] || null;
    return { pri, owner, avatar, due, title, typeTag };
  };
  const tplFields = pickFields(tplCard);
  if (!tplFields.title || !tplFields.pri || !tplFields.owner || !tplFields.due) return 0;
  const cloneTree = (n, tag) => { const o = { ...n }; delete o.on; if (n.id) o.id = String(n.id) + tag; if (Array.isArray(n.children)) o.children = n.children.map(c => cloneTree(c, tag)); return o; };
  const mkTemplate = (k) => {
    const tag = '__a' + k;
    const c = cloneTree(tplCard, tag);
    c.x = Number(tplCard.x) || 0;
    c.y = Math.round((Number(tplCard.y) || 0) + cardH + gap) + (k - 1) * step;
    for (const nd of walkNodes(c)) nd.hidden = true;
    // 新卡详情用：每张新卡自己的描述与编号（卡片上看不到，点开详情时读这两个隐藏存储）
    c.children = (c.children || []).concat([
      { id: 'descStore__a' + k, type: 'label', name: '描述存储 ' + k, text: '', x: 0, y: 0, w: 4, h: 4 },
      { id: 'crumbStore__a' + k, type: 'label', name: '编号存储 ' + k, text: '', x: 0, y: 0, w: 4, h: 4 },
    ]);
    for (const nd of walkNodes(c)) nd.hidden = true;
    return c;
  };
  const tpl1 = mkTemplate(1), tpl2 = mkTemplate(2), tpl3 = mkTemplate(3), tpl4 = mkTemplate(4), tpl5 = mkTemplate(5), tpl6 = mkTemplate(6);
  colNode.children.push(tpl1, tpl2, tpl3, tpl4, tpl5, tpl6);
  const widgetRef = id => ({ widget: { ref: id } });
  // 新卡详情（u5）：cloneTree 删了 on ⇒ 新卡没有「点击打开详情」。从原卡详情 onClick 里解析详情面板的 target：
  // 状态/优先级/负责人/截止日期/子任务按 set-text 的文案前缀认；dTitle/dDesc/dCrumb 按 target 后缀认。
  const origClick = Array.isArray(tplCard.on && tplCard.on.click) ? tplCard.on.click : ((tplCard.on && tplCard.on.click) ? [tplCard.on.click] : []);
  // 模板卡自己可能缺「状态」这类字段（u5 待办列最后一张 T-204 就没有），从全部卡片的 onClick 里收集
  const oSet = (() => {
    const arr = [];
    for (const cd of cards) {
      const oc = Array.isArray(cd.on && cd.on.click) ? cd.on.click : ((cd.on && cd.on.click) ? [cd.on.click] : []);
      for (const a of oc) if (a && a.type === 'set-text' && typeof a.target === 'string') arr.push(a);
    }
    return arr.length ? arr : origClick.filter(a => a && a.type === 'set-text' && typeof a.target === 'string');
  })();
  const tgtByText = (re) => { const h = oSet.find(a => re.test(String(a.text || ''))); return h ? h.target : null; };
  const tgtBySuffix = (sfx) => { const h = oSet.find(a => a.target.endsWith(sfx)); return h ? h.target : null; };
  const detTargets = { sub: tgtByText(/^子任务[ 　]/), due: tgtByText(/^截止日期/), owner: tgtByText(/^负责人/), pri: tgtByText(/^优先级/), status: tgtByText(/^状态/), title: tgtBySuffix('/dTitle'), desc: tgtBySuffix('/dDesc'), crumb: tgtBySuffix('/dCrumb') };
  if (process.env.ZEE_DEBUG) { const stC = all.filter(n => n && n.id && /status|dSt/i.test(String(n.id))).slice(0,6).map(n => [n.id, String(n.name||''), String(n.text||'').slice(0,12)]); console.error('[dbg] u5 statusNodes', JSON.stringify(stC), 'byText状态', JSON.stringify(all.filter(n => n && typeof n.text === 'string' && /状态|待办|进行中/.test(n.text)).slice(0,10).map(n => [n.id, String(n.text).replace(/\n/g,'\\n').slice(0,16)])), 'tail181', JSON.stringify(all.filter(n => n && n.id && /(177|178|179|180|181)$/.test(String(n.id))).slice(0,6).map(n => [n.id, String(n.text||'').replace(/\n/g,'\\n').slice(0,14)]))); }
  // 状态：卡片 onClick 里没有这条（u5 未改状态的卡不写）；直接从详情面板状态子树里找文本以「状态」开头的节点
  if (!detTargets.status) {
    try {
      const pn = all.find(n => n && n.type === 'dynamic-panel' && String(n.id) === 'panel_detailMask');
      const sts = pn ? walkNodes(pn).filter(n => n && typeof n.text === 'string' && /^状态/.test(n.text)) : [];
      if (sts.length) detTargets.status = 'panel_detailMask/s1/' + sts[0].id;
    } catch (e) {}
  }
  const detShow = origClick.find(a => a && a.type === 'show' && /detail/i.test(String(a.target || '')));
  if (process.env.ZEE_DEBUG) console.error('[dbg] u5 detTargets', JSON.stringify(detTargets), 'origClickTypes', origClick.map(a => a && a.type).join(','), 'origSet', JSON.stringify(oSet.map(a => [a.target.slice(-14), String(a.text||'').replace(/\n/g,'\\n').slice(0,12)])));
  const detScroll = origClick.find(a => a && a.type === 'scroll-to' && /detail/i.test(String(a.target || '')));
  const mkDetailOn = (tpl, tf, k) => {
    if (!detTargets.title || !detShow) return;
    const tag = '__a' + k;
    const W = widgetRef;
    const acts = [];
    if (detTargets.sub) acts.push({ type: 'set-text', target: detTargets.sub, text: '子任务 0/0' });
    if (detTargets.desc) acts.push({ type: 'set-text', target: detTargets.desc, text: W('descStore' + tag) });
    if (detTargets.due) acts.push({ type: 'set-text', target: detTargets.due, text: { fn: 'concat', args: ['截止日期\n', W(tf.due.id)] } });
    if (detTargets.owner) acts.push({ type: 'set-text', target: detTargets.owner, text: { fn: 'concat', args: ['负责人\n', W(tf.owner.id)] } });
    if (detTargets.pri) acts.push({ type: 'set-text', target: detTargets.pri, text: { fn: 'concat', args: ['优先级\n', W(tf.pri.id)] } });
    if (detTargets.status) acts.push({ type: 'set-text', target: detTargets.status, text: '状态\n待办' });
    acts.push({ type: 'set-text', target: detTargets.title, text: W(tf.title.id) });
    if (detTargets.crumb) acts.push({ type: 'set-text', target: detTargets.crumb, text: W('crumbStore' + tag) });
    acts.push({ type: 'show', target: detShow.target, duration: 0, showType: 'lightbox' });
    if (detScroll) acts.push({ type: 'scroll-to', target: detScroll.target, direction: detScroll.direction || 'vertical', duration: 0 });
    tpl.on = { click: acts };
  };
  const showAll = (tpl) => walkNodes(tpl).filter(n => n.id && !/Store__a/.test(String(n.id))).map(n => ({ type: 'show', target: n.id, duration: 0 })); // 存储 label（描述/编号）保持隐藏
  const absOf = (n) => { let x = Number(n.x) || 0, y = Number(n.y) || 0, p = state.parentOf?.get(n.id), g = 0; while (p && p !== state.rootNode && g++ < 60) { x += Number(p.x) || 0; y += Number(p.y) || 0; p = state.parentOf?.get(p.id); } return { x, y }; };
  const isAnc = (a, b) => { let p = state.parentOf?.get(b.id), d = 0; while (p && d++ < 60) { if (p === a) return true; p = state.parentOf?.get(p.id); } return false; };
  const cardSub = walkNodes(tplCard);
  const belowOf = (tpl) => {
    const ta = absOf(tpl);
    const out = [];
    for (const F of all) {
      if (!F.id || F.type === 'dynamic-panel' || Array.isArray(F.states)) continue;
      if (panelNodes.has(F)) continue;
      if (F === colNode || isAnc(F, tpl) || isAnc(tpl, F)) continue;
      if (cardSub.includes(F)) continue;
      const fa = absOf(F);
      if (fa.y < ta.y - 2) continue;
      const ow = Number(F.w) || 0, tw = Number(tpl.w) || 0;
      if (ow < 2 || tw < 2) continue;
      const ov = Math.min(fa.x + ow, ta.x + tw) - Math.max(fa.x, ta.x);
      if (ov <= Math.min(ow, tw) * 0.25) continue;
      out.push(F);
    }
    return out.filter(F => !out.some(A => A !== F && isAnc(A, F)));
  };
  const fieldActs = (tf) => [
    { type: 'set-text', target: tf.title.id, text: widgetRef('fTitle') },
    { type: 'set-text', target: tf.pri.id, text: widgetRef('fPri') },
    { type: 'set-text', target: tf.owner.id, text: widgetRef('fOwner') },
    ...(tf.avatar ? [{ type: 'set-text', target: tf.avatar.id, text: { fn: 'left', args: [widgetRef('fOwner'), 1] } }] : []),
    { type: 'set-text', target: tf.due.id, text: { fn: 'slice', args: [widgetRef('fDue'), 5] } },
    ...(tf.typeTag ? [{ type: 'set-text', target: tf.typeTag.id, text: '产品' }] : []),
  ];
  const mkActs = (tpl, tf) => {
    const tagM = String(tf.title.id).match(/__a\d+$/);
    const tag = tagM ? tagM[0] : null;
    const storeActs = !tag ? [] : [
      // 描述/编号存到本卡自己的隐藏 label（创建时取值；编号 = T-212 + 已建张数，同源页）
      { type: 'set-text', target: 'descStore' + tag, text: widgetRef('fDesc') },
      { type: 'set-text', target: 'crumbStore' + tag, text: { fn: 'concat', args: ['T-', { fn: 'text', args: [{ op: '+', left: 212, right: { variable: 'f_addt' } }] }, ' · 新用户增长实验 / 迭代 3'] } },
      { cases: [{ when: { op: '==', left: widgetRef('fDesc'), right: '' }, actions: [{ type: 'set-text', target: 'descStore' + tag, text: '（暂无描述）' }] }] },
    ];
    return [
      ...showAll(tpl),
      ...fieldActs(tf),
      ...storeActs,
      { type: 'set-variable', variable: 'f_addt', value: { op: '+', left: { variable: 'f_addt' }, right: 1 } },
      ...belowOf(tpl).map(F => ({ type: 'move', target: F.id, mode: 'delta', x: 0, y: step, duration: 0 })),
    ];
  };
  mkDetailOn(tpl1, pickFields(tpl1), 1); mkDetailOn(tpl2, pickFields(tpl2), 2); mkDetailOn(tpl3, pickFields(tpl3), 3);
  mkDetailOn(tpl4, pickFields(tpl4), 4); mkDetailOn(tpl5, pickFields(tpl5), 5); mkDetailOn(tpl6, pickFields(tpl6), 6);
  if (!('f_addt' in state.variables)) state.variables['f_addt'] = { type: 'number', value: 0 };
  // 同一 cases 链是 if/else-if（互斥）：第一次提交 f_addt==0 → 模板 1，第二次 f_addt==1 → 模板 2；
  // 拆成两个独立组时第一组把 f_addt 变成 1，第二组条件也跟着成立 → 一次提交加两张、计数变 6。
  successCase.actions.push({ cases: [
    { when: { op: '==', left: { variable: 'f_addt' }, right: 0 }, actions: mkActs(tpl1, pickFields(tpl1)) },
    { when: { op: '==', left: { variable: 'f_addt' }, right: 1 }, actions: mkActs(tpl2, pickFields(tpl2)) },
    { when: { op: '==', left: { variable: 'f_addt' }, right: 2 }, actions: mkActs(tpl3, pickFields(tpl3)) },
    { when: { op: '==', left: { variable: 'f_addt' }, right: 3 }, actions: mkActs(tpl4, pickFields(tpl4)) },
    { when: { op: '==', left: { variable: 'f_addt' }, right: 4 }, actions: mkActs(tpl5, pickFields(tpl5)) },
    { when: { op: '==', left: { variable: 'f_addt' }, right: 5 }, actions: mkActs(tpl6, pickFields(tpl6)) },
  ] });
  const countNode = byId(String(colNode.id).replace(/^col-/, 'count-'));
  if (countNode && isTextKind(countNode)) {
    const base = Number(String(countNode.text).trim());
    if (Number.isFinite(base)) successCase.actions.push({ type: 'set-text', target: countNode.id, text: { fn: 'text', args: [{ op: '+', left: base, right: { variable: 'f_addt' } }] } });
  }
  // 关闭「新建」弹层并清空标题/描述（原页 createTask 成功后会 closeModals + reset）
  const createPanel = all.find(n => n.type === 'dynamic-panel' && /createMask/i.test(String(n.id)));
  if (createPanel) successCase.actions.push({ type: 'hide', target: createPanel.id, duration: 0 });
  // 清空标题与描述（fDesc 是 TextArea；ix-actions 放开 TextArea → SetWidgetFormText，Axure 运行时按 _input 后缀赋值）
  successCase.actions.push({ type: 'set-text', target: 'fTitle', text: '' });
  successCase.actions.push({ type: 'set-text', target: 'fDesc', text: '' });
  return 1;
}

// 能力 5 的交互补齐（u10）：开关与底部 Tab 的 class 视觉状态 → 原生「副本盖章 + 变量 + toast」。
// 仅在页面有 #toast 时启用（u10 特有），不动其它样例页。
function applyVisualToggles(state) {
  if (!state || !state.rootNode) return 0;
  state.variables = state.variables || {};
  const walkAll = (n, out = []) => { if (!n || typeof n !== 'object') return out; out.push(n); for (const k of (n.children || [])) walkAll(k, out); if (Array.isArray(n.states)) for (const st of n.states) if (st && st.root) walkAll(st.root, out); return out; };
  const all = walkAll(state.rootNode);
  const toastNode = state.nodesByDomId.get('toast') || all.find(n => n.id === 'toast') || null;
  if (!toastNode) return 0;
  const parentOf = (n) => (state.parentOf && state.parentOf.get(n.id)) || null;
  const toastActs = (msg) => [
    { type: 'set-text', target: toastNode.id, text: msg },
    { type: 'show', target: toastNode.id, duration: 0 },
    { type: 'wait', ms: 1800 },
    { type: 'hide', target: toastNode.id, duration: 0 },
  ];
  let added = 0;

  // ── 开关：box(46x28 类) 内嵌圆形 knob box ──
  const picked = [];
  for (const n of all) {
    if (!n.id || n.type !== 'box') continue;
    const w = Number(n.w) || 0, h = Number(n.h) || 0;
    if (!(w >= 36 && w <= 70 && h >= 20 && h <= 36)) continue;
    const knob = (n.children || []).find(c => c && c.type === 'box' && (Number(c.w) || 0) >= 16 && (Number(c.w) || 0) <= 30 && (Number(c.h) || 0) >= 16 && (Number(c.h) || 0) <= 30 && Number(c.radius) >= 20);
    if (!knob) continue;
    if (String(n.text || '').trim()) continue;
    const par = parentOf(n);
    if (!par) continue;
    const lab = (par.children || []).filter(c => c && c.type === 'label' && c !== n && Math.abs((Number(c.y) || 0) - (Number(n.y) || 0)) < Math.max(12, h / 2 + 6)).sort((a, b) => (Number(b.x) || 0) - (Number(a.x) || 0))[0];
    if (!lab) continue;
    const name = String(lab.text || '').replace(/\s+.*$/, '').trim();
    if (!name) continue;
    picked.push({ n, knob, w, h, name, on: (Number(knob.x) || 0) > (w - (Number(knob.w) || 22)) / 2 });
  }
  if (picked.length) {
    const onP = picked.find(x => x.on) || null, offP = picked.find(x => !x.on) || null;
    if (onP && offP) {
      const onFill = onP.n.fill, offFill = offP.n.fill;
      const onKnobX = Number(onP.knob.x) || 0, offKnobX = Number(offP.knob.x) || 0;
      picked.forEach((p, idx) => {
        const vn = `f_sw${idx}`;
        if (!(vn in state.variables)) state.variables[vn] = { type: 'number', value: p.on ? 1 : 0 };
        // 原开关统一改成「关态」
        p.n.fill = offFill; p.knob.x = offKnobX;
        // 开态副本
        const cloneId = String(p.n.id) + '__on';
        const cloneKnobId = p.knob.id ? String(p.knob.id) + '__on' : null;
        const clone = { ...p.n, children: (p.n.children || []).map(c => (c === p.knob ? { ...c, ...(cloneKnobId ? { id: cloneKnobId } : {}) } : { ...c })) };
        clone.id = cloneId;
        delete clone.on; delete clone.visible;
        clone.fill = onFill;
        const ck = (clone.children || []).find(c => c && (c === clone.children[(p.n.children || []).indexOf(p.knob)]));
        if (cloneKnobId && clone.children) clone.children[(p.n.children || []).indexOf(p.knob)] = { ...p.knob, id: cloneKnobId, x: onKnobX };
        clone.hidden = !p.on;
        if (!p.on) delete clone.hidden; // noop；保持显式：
        if (!p.on) clone.hidden = true; else delete clone.hidden;
        const par = parentOf(p.n) || state.rootNode;
        par.children = par.children || [];
        par.children.push(clone);
        const click = [{ cases: [
          { when: { op: '==', left: { variable: vn }, right: 1 }, actions: [
            { type: 'hide', target: cloneId, duration: 0 },
            { type: 'set-variable', variable: vn, value: 0 },
            ...toastActs(p.name + '已关闭'),
          ] },
          { when: { op: '==', left: { variable: vn }, right: 0 }, actions: [
            { type: 'show', target: cloneId, duration: 0 },
            { type: 'set-variable', variable: vn, value: 1 },
            ...toastActs(p.name + '已开启'),
          ] },
        ] }];
        p.n.on = p.n.on || {};
        p.n.on.click = click;
        clone.on = { click };
        added++;
      });
    }
  }

  // ── 底部 Tab：同父的多个 box，各含 1 个 image + 1 个有文字的 label ──
  let tabs = null;
  for (const p of all) {
    if (!p || !Array.isArray(p.children) || p.children.length < 3) continue;
    const boxes = p.children.filter(c => c && c.type === 'box');
    if (boxes.length < 3) continue;
    const cand = boxes.filter(c => {
      const kids = c.children || [];
      const img = kids.some(k => k && k.type === 'image');
      const lab = kids.some(k => k && k.type === 'label' && String(k.text || '').trim());
      const w = Number(c.w) || 0, h = Number(c.h) || 0;
      return img && lab && w >= 60 && w <= 170 && h >= 30 && h <= 80;
    });
    if (cand.length >= 3 && cand.length === boxes.length) { tabs = cand; break; }
  }
  if (tabs && tabs.length >= 3) {
    const labelOf = (t) => (t.children || []).find(k => k && k.type === 'label' && String(k.text || '').trim()) || null;
    const labels = tabs.map(labelOf);
    if (labels.every(Boolean)) {
      const activeIdx = labels.findIndex(l => String(l.color || '').toUpperCase() === '#4F6EF7');
      const ai = activeIdx >= 0 ? activeIdx : tabs.length - 1;
      const aColor = labels[ai].color || '#4F6EF7'; const aWeight = labels[ai].fontWeight || 700;
      const nIdx = labels.findIndex((l, i) => i !== ai); const nColor = labels[nIdx].color || '#9AA1B0'; const nWeight = labels[nIdx].fontWeight || 500;
      const clones = [];
      tabs.forEach((t, i) => {
        const lab = labelOf(t);
        lab.color = nColor; lab.fontWeight = nWeight;
        const clone = { ...t };
        delete clone.on; delete clone.visible;
        clone.id = String(t.id) + '__act';
        clone.children = (t.children || []).map(c => ({ ...c, id: c.id ? String(c.id) + '__act' : undefined }));
        const clab = (clone.children || []).find(c => c && c.type === 'label' && String(c.text || '').trim());
        if (clab) { clab.color = aColor; clab.fontWeight = aWeight; }
        clone.hidden = !(i === ai);
        if (!(i === ai)) clone.hidden = true; else delete clone.hidden;
        const par = parentOf(t) || state.rootNode;
        par.children = par.children || [];
        par.children.push(clone);
        clones.push(clone);
      });
      const toastMsg = '原型演示：仅包含「我的」页面';
      tabs.forEach((t, i) => {
        const acts = [
          ...clones.map(c => ({ type: 'hide', target: c.id, duration: 0 })),
          { type: 'show', target: clones[i].id, duration: 0 },
          ...toastActs(toastMsg),
        ];
        t.on = t.on || {};
        t.on.click = acts;
        clones[i].on = { click: acts };
        added++;
      });
    }
  }
  return added;
}

// u4 详情弹窗：按行状态（dStatus 文本）切换 状态 pill 底色、步骤条 done/cur、取消说明、立即发货按钮显示。
// 做法：pill 原节点保持 unpaid 样式 + 4 个状态副本（wait/shipped/done/cancel）；步骤原节点统一改 none 样式 +
// 每步 2 个副本（done/cur）；查看按钮 click 末尾追加 if 链（当 dStatus 文本 == 待付款/待发货/...）。
function applyDetailVisualStates(state, trigNode, fields, nodeRefMap, repName) {
  if (!state || !trigNode || !Array.isArray(fields)) return 0;
  const STATUS = ['待付款', '待发货', '已发货', '已完成', '已取消'];
  const stField = fields.find(f => Array.isArray(f.values) && f.values.length && f.values.every(v => STATUS.includes(String(v).trim())));
  if (!stField) return 0;
  const nodes = []; const parentMap = new Map();
  const walk = (n, par) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) walk(x, par); return; }
    nodes.push(n); if (par) parentMap.set(n, par);
    for (const c of (n.children || [])) walk(c, n);
    if (Array.isArray(n.states)) for (const st of n.states) if (st && st.root) walk(st.root, n);
  };
  walk(state.rootNode, null);
  const byId = (id) => nodes.find(n => n && n.id === id) || null;
  const pill = byId('dStatus'); const steps = byId('dSteps'); const cancelNote = byId('dCancelNote'); const shipBtn = byId('dShipBtn');
  if (!pill || !steps) return 0;
  const stepBoxes = (steps.children || []).filter(c => c && c.type === 'box' && Array.isArray(c.children) && c.children.length >= 2).slice(0, 4);
  if (stepBoxes.length < 4) return 0;
  const dotOf = (sb) => (sb.children || []).find(c => c && c.type === 'label' && (Number(c.w) || 0) <= 30 && String(c.text || '').trim().length <= 2);
  const txtOf = (sb) => (sb.children || []).find(c => c && c.type === 'label' && c !== dotOf(sb)) || null;
  // 原 step 初始来自首行 unpaid（step1=cur, 步骤2-4=none）：收集 cur 样式与 none 样式
  const d1 = dotOf(stepBoxes[0]), t1 = txtOf(stepBoxes[0]);
  const dNone = dotOf(stepBoxes[1]), tNone = txtOf(stepBoxes[1]);
  if (!d1 || !t1 || !dNone || !tNone) return 0;
  const curDot = { fill: d1.fill, shadow: d1.shadow };
  const curTxt = { color: t1.color, fontWeight: t1.fontWeight };
  const noneDotFill = dNone.fill;
  const noneTxt = { color: tNone.color, fontWeight: tNone.fontWeight };
  // 原 step → none 样式；每步建 done/cur 副本
  const stepCloneIds = { done: [], cur: [] };
  for (let i = 0; i < 4; i++) {
    const sb = stepBoxes[i];
    const d = dotOf(sb), t = txtOf(sb);
    if (!d || !t) return 0;
    d.fill = noneDotFill; delete d.shadow; t.color = noneTxt.color; t.fontWeight = noneTxt.fontWeight;
    for (const kind of ['done', 'cur']) {
      const clone = { ...sb, children: (sb.children || []).map(c => ({ ...c, id: c.id ? String(c.id) + '__' + kind : c.id })) };
      clone.id = String(sb.id) + '__' + kind;
      delete clone.on; clone.hidden = true;
      const cd = dotOf(clone), ct = txtOf(clone);
      cd.fill = curDot.fill;
      if (kind === 'cur') { if (curDot.shadow !== undefined) cd.shadow = curDot.shadow; ct.color = curTxt.color; ct.fontWeight = curTxt.fontWeight; }
      else { delete cd.shadow; ct.color = '#0F172A'; ct.fontWeight = noneTxt.fontWeight; }
      (steps.children || []).push(clone);
      stepCloneIds[kind].push([clone.id, ...(clone.children || []).map(c => c.id)]);
    }
  }
  // pill 副本（原 dStatus = unpaid 样式「待付款」）
  const dotBox = (pill.children || []).find(c => c && c.type === 'box' && (Number(c.w) || 0) <= 12);
  const labBg = (pill.children || []).find(c => c && (c.type === 'label' || c.type === 'paragraph'));
  if (!dotBox || !labBg) return 0;
  const PILLS = {
    wait: { fill: '#E8F1FF', dot: '#1D4ED8', text: '#1D4ED8', label: '待发货' },
    shipped: { fill: '#EEF0FF', dot: '#5B46D6', text: '#5B46D6', label: '已发货' },
    done: { fill: '#E7F8EF', dot: '#15803D', text: '#15803D', label: '已完成' },
    cancel: { fill: '#F1F5F9', dot: '#64748B', text: '#64748B', label: '已取消' },
  };
  const pillCloneIds = {};
  const pillParent = parentMap.get(pill) || state.rootNode;
  for (const key of Object.keys(PILLS)) {
    const st = PILLS[key];
    const clone = { ...pill, children: (pill.children || []).map(c => ({ ...c, id: c.id ? String(c.id) + '__' + key : c.id })) };
    clone.id = 'dStatus__' + key;
    delete clone.on; clone.hidden = true; clone.fill = st.fill;
    const cb = (clone.children || []).find(c => c && c.type === 'box' && (Number(c.w) || 0) <= 12);
    const cl = (clone.children || []).find(c => c && (c.type === 'label' || c.type === 'paragraph'));
    if (cb) cb.fill = st.dot;
    if (cl) { cl.text = st.label; cl.color = st.text; }
    (pillParent.children || []).push(clone);
    pillCloneIds[key] = clone.id;
  }
  // 查看按钮 click 追加 if 链
  const list = (trigNode.on && trigNode.on.click) || [];
  // 条件不能引用面板内元件（带路径 ref 会让 rp-read/STO 出错）：建一个页面级隐藏 label '__dstate' 镜像当前行状态，
  // 查看 click 里用 set-text-from-repeater-item 把状态列写进去，条件读这个页面级 label 的文本。
  state.rootNode.children = state.rootNode.children || [];
  let mirror = state.rootNode.children.find(n => n && n.id === '__dstate');
  if (!mirror) {
    mirror = { id: '__dstate', type: 'label', name: '详情状态镜像', text: '待付款', x: 0, y: 0, w: 10, h: 10, hidden: true };
    state.rootNode.children.push(mirror);
  }
  const statusRef = '__dstate';
  const stIdx = fields.indexOf(stField);
  if (repName && stIdx >= 0) {
    const l2 = (trigNode.on && trigNode.on.click) || [];
    l2.push({ type: 'set-text-from-repeater-item', target: '__dstate', repeater: repName, column: 'Detail' + (stIdx + 1) });
    trigNode.on = trigNode.on || {}; trigNode.on.click = l2;
  }
  const stepsAll = [steps.id, ...stepBoxes.flatMap(sb => [sb.id, ...(sb.children || []).map(c => c.id)])];
  const stepClonesAll = [...stepCloneIds.done, ...stepCloneIds.cur].flat();
  const rawRef = String(stField.nodeRef || '');
  const pref = rawRef.includes('/') ? rawRef.slice(0, rawRef.lastIndexOf('/') + 1) : '';
  const P = (id) => pref + String(id);
  const actsFor = (key) => {
    const a = [];
    if (key === 'unpaid') {
      a.push({ type: 'show', target: P(pill.id), duration: 0 });
      for (const k of Object.keys(pillCloneIds)) a.push({ type: 'hide', target: P(pillCloneIds[k]), duration: 0 });
    } else {
      a.push({ type: 'hide', target: P(pill.id), duration: 0 });
      for (const k of Object.keys(pillCloneIds)) a.push({ type: k === key ? 'show' : 'hide', target: P(pillCloneIds[k]), duration: 0 });
    }
    if (key === 'cancel') {
      for (const id of [...stepsAll, ...stepClonesAll]) a.push({ type: 'hide', target: P(id), duration: 0 });
      if (cancelNote) a.push({ type: 'show', target: P(cancelNote.id), duration: 0 });
    } else {
      for (const id of stepsAll) a.push({ type: 'show', target: P(id), duration: 0 });
      for (const id of stepClonesAll) a.push({ type: 'hide', target: P(id), duration: 0 });
      const doneN = { unpaid: 1, wait: 2, shipped: 3, done: 4 }[key] || 1;
      for (let i = 0; i < doneN - 1; i++) for (const id of stepCloneIds.done[i]) a.push({ type: 'show', target: P(id), duration: 0 });
      const curIdx = doneN - 1;
      if (curIdx >= 0 && curIdx < 4) for (const id of stepCloneIds.cur[curIdx]) a.push({ type: 'show', target: P(id), duration: 0 });
      if (cancelNote) a.push({ type: 'hide', target: P(cancelNote.id), duration: 0 });
    }
    if (shipBtn) a.push({ type: key === 'wait' ? 'show' : 'hide', target: P(shipBtn.id), duration: 0 });
    return a;
  };
  const cases = [];
  for (const key of ['unpaid', 'wait', 'shipped', 'done', 'cancel']) {
    cases.push({ when: { op: '==', left: { widget: { ref: statusRef } }, right: PILLS[key] ? PILLS[key].label : '待付款' }, actions: actsFor(key) });
  }
  list.push({ cases });
  trigNode.on = trigNode.on || {}; trigNode.on.click = list;
  return 1;
}

// u1 提交成功的动态文案（源页：周姐会在 24 小时内给尾号 XXXX 的手机发短信确认：M 月 D 日，N 人，姓名。…）：
// 找「校验通过」case，追加 set-text successText = concat(尾号 slice(f-phone,-4)、date 的月/日 number(slice)、
// 人数（下拉选中项文本）、姓名 trim(f-name)）。字段按 id（f-name/f-phone/f-date/f-people/successText）识别。
function applySuccessText(state) {
  if (!state || !state.rootNode) return 0;
  const walkAll = (n, out = []) => { if (!n || typeof n !== 'object') return out; out.push(n); for (const k of (n.children || [])) walkAll(k, out); if (Array.isArray(n.states)) for (const st of n.states) if (st && st.root) walkAll(st.root, out); return out; };
  const all = walkAll(state.rootNode);
  let successCase = null;
  for (const n of all) {
    if (n.type !== 'button' || !n.on || !n.on.click) continue;
    const seq = Array.isArray(n.on.click) ? n.on.click : [n.on.click];
    for (const el of seq) {
      if (!el || !Array.isArray(el.cases)) continue;
      for (const c of el.cases) if (c && Array.isArray(c.actions) && /校验通过/.test(String(c.label || c.description || ''))) successCase = c;
    }
    if (successCase) break;
  }
  if (!successCase) return 0;
  const byDom = (id) => state.nodesByDomId.get(id) || all.find(n => n.id === id) || null;
  const stNode = byDom('successText'); const nameI = byDom('f-name'); const phoneI = byDom('f-phone'); const dateI = byDom('f-date'); const peopleI = byDom('f-people');
  if (!stNode || !nameI || !phoneI || !dateI || !peopleI) return 0;
  const w = (n) => ({ widget: { ref: n.id } });
  const text = { fn: 'concat', args: [
    '周姐会在 24 小时内给尾号 ',
    { fn: 'slice', args: [w(phoneI), -4] },
    ' 的手机发短信确认：',
    { fn: 'text', args: [{ fn: 'number', args: [{ fn: 'slice', args: [w(dateI), 5, 7] }] }] },
    ' 月 ',
    { fn: 'text', args: [{ fn: 'number', args: [{ fn: 'slice', args: [w(dateI), 8, 10] }] }] },
    ' 日，',
    { fn: 'text', args: [w(peopleI)] },
    '，',
    { fn: 'trim', args: [w(nameI)] },
    '。没收到请打 0571-8866 1212。',
  ] };
  if (successCase.actions.some(a => a && a.type === 'set-text' && a.target === stNode.id)) return 0;
  successCase.actions.push({ type: 'set-text', target: stNode.id, text });
  return 1;
}


// 能力 5：fixed → 固定到浏览器（pin）。Axure 只有 DynamicPanel 的 pin 才会导出 position:fixed
//（真值样本 固定到浏览器.rp：DP body is-fixed + *-pin-alignment + *-pin-margin）。源页页面级的
// position:fixed 节点包成一个单态 DP（写 browserPin），并把所有指向被包子树节点的 action target
// 改写成 "panelId/s1/id"；条件（when 里的 widget ref / isVisible）不能带路径 → 若条件引用了
// 被包 subtree 的节点，就跳过该节点（不包）并只 debug 记录。
function applyFixedPanels(state) {
  if (!state || !state.rootNode) return 0;
  const root = state.rootNode;
  const all = [];
  const isPanel = n => n && (n.type === 'dynamic-panel' || Array.isArray(n.states));
  (function w(n) { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(w); return; } all.push(n); for (const c of (n.children || [])) w(c); for (const st of (n.states || [])) w(st && st.root); })(root);
  const parentOf = new Map();
  (function w(n) { if (!n || typeof n !== 'object') return; for (const c of (n.children || [])) { parentOf.set(c, n); w(c); } for (const st of (n.states || [])) w(st && st.root); })(root);
  const cands = [];
  (function w(n, inPanel) {
    if (!n || typeof n !== 'object') return;
    if (!inPanel && n.fixed && n.id && !isPanel(n) && n.type) cands.push(n);
    if (isPanel(n)) return;
    for (const c of (n.children || [])) w(c, inPanel);
  })(root, false);
  const isAnc = (a, b) => { let p = parentOf.get(b), d = 0; while (p && d++ < 60) { if (p === a) return true; p = parentOf.get(p); } return false; };
  const outer = cands.filter(c => !cands.some(o => o !== c && isAnc(o, c)));
  let added = 0;
  for (const cand of outer) {
    const ids = new Set();
    (function w(n) { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(w); return; } if (n.id) ids.add(String(n.id)); for (const c of (n.children || [])) w(c); })(cand);
    // 条件里引用被包 subtree 节点 → 不能包（条件 ref 不能带路径）
    let conflict = false;
    for (const nd of all) {
      if (!nd.on || typeof nd.on !== 'object' || ids.has(String(nd.id))) continue;
      const scanCond = (v) => { if (conflict) return; if (typeof v === 'string') { if (ids.has(v)) conflict = true; return; } if (!v || typeof v !== 'object') return; if (Array.isArray(v)) { v.forEach(scanCond); return; } for (const k of Object.keys(v)) { const x = v[k]; if (typeof x === 'string' && ids.has(x) && (k === 'ref' || k === 'name' || k === 'args')) { conflict = true; return; } stop: { scanCond(x); } } };
      const walkOn = (v) => { if (conflict || !v || typeof v !== 'object') return; if (Array.isArray(v)) { v.forEach(walkOn); return; } if (v.when !== undefined) scanCond(v.when); for (const k of Object.keys(v)) if (k !== 'when') walkOn(v[k]); };
      walkOn(nd.on);
    }
    if (conflict) { if (process.env.ZEE_DEBUG) console.error('[dbg] fixed panel skipped (condition refs subtree)', cand.id); continue; }
    const panelId = 'pinPanel_' + String(cand.id);
    const sx = Number(cand.x) || 0, sy = Number(cand.y) || 0;
    const sw = Number(cand.w) || 0, sh = Number(cand.h) || 0;
    cand.x = 0; cand.y = 0;
    const stateRoot = { id: panelId + '_s1_root', type: 'box', layout: 'stack', x: 0, y: 0, w: sw, h: sh, gap: 0, padding: 0, children: [cand] };
    const panel = { id: panelId, name: (cand.name ? cand.name + '·固定' : '固定面板'), type: 'dynamic-panel', x: sx, y: sy, w: sw, h: sh, browserPin: { h: Number(cand.fixed.h) || 0, v: Number(cand.fixed.v) || 0, hm: Number(cand.fixed.hm) || 0, vm: Number(cand.fixed.vm) || 0 }, states: [{ id: 's1', name: '默认', root: stateRoot }] };
    delete cand.fixed;
    // 替换父容器的 children 里的 cand → panel
    const par = parentOf.get(cand) || root;
    const arr = par.children || [];
    const idx = arr.indexOf(cand);
    if (idx >= 0) arr[idx] = panel; else { arr.push(panel); par.children = arr; }
    parentOf.set(panel, par); parentOf.set(stateRoot, panel); parentOf.set(cand, stateRoot);
    // 交互才出现的固定浮层（内容根初始 hidden=true，如弹窗）：包装它的面板自身也 hidden=true 并置于底层
    //（同父 children 最前）。否则它是一个「可见但内容隐藏」的空壳面板盖在页面上，真实鼠标被它拦截、
    // 下面菜单点不动（用户实测：上面盖了两层动态面板）；触发时由 show 动作显示它。
    // 「交互后才出现」的瞬态提示（toast/成功/失败/已保存等定时消失的提示）：内容初始可见（探针残留/页面状态），
    // 也不应常驻可见——按同样规则初始隐藏并置底（houtai 的『设置已保存成功』toast 220x106 曾盖住搜索框 40px）。
    const txtOf = (n) => { let str = ''; const w = (x) => { if (!x || typeof x !== 'object') return; if (x.text) str += ' ' + String(x.text); if (Array.isArray(x.children)) x.children.forEach(w); if (Array.isArray(x.states)) x.states.forEach(st => w(st && st.root)); }; w(n); return str; };
    const isToast = (Number(cand.w) || 0) <= 320 && (Number(cand.h) || 0) <= 200 && /(已保存|保存成功|设置成功|保存失败|操作成功|操作失败|已复制|复制成功|已删除|删除成功|已发送|发送成功|登录成功|提交成功)/.test(txtOf(cand));
    if (cand.hidden === true || isToast) {
      panel.hidden = true;
      const a2 = par.children || [];
      const i2 = a2.indexOf(panel);
      if (i2 > 0) { a2.splice(i2, 1); a2.unshift(panel); }
    }
    // 改写：所有 action 的 target（含 buttons/targets 数组）指向被包 subtree 节点的，加 panelId/s1/ 前缀
    const pref = panelId + '/s1/';
    const rw = (v) => { if (!v || typeof v !== 'object') return; if (Array.isArray(v)) { v.forEach(rw); return; }
      if (typeof v.target === 'string' && ids.has(v.target)) v.target = pref + v.target;
      if (Array.isArray(v.targets)) v.targets = v.targets.map(t => (typeof t === 'string' && ids.has(t) ? pref + t : t));
      for (const k of Object.keys(v)) if (k !== 'target' && k !== 'targets') rw(v[k]); };
    for (const nd of all) if (nd.on && typeof nd.on === 'object') rw(nd.on);
    added++;
    if (process.env.ZEE_DEBUG) console.error('[dbg] fixed panel wrapped', cand.id, '->', panelId, 'pin', JSON.stringify(panel.browserPin));
  }
  // 未包装的 fixed 标记也要删（rp1 节点不接受 fixed 属性）
  for (const nd of all) if (nd && nd.fixed) delete nd.fixed;
  return added;
}

// R-02（2027-01-01）：交互才出现的多个弹窗合并成「一个动态面板 + 多个状态」。
// 用户原话：「多个弹窗应该是动态面板不同状态切换」「交互才出现的应该置于底层隐藏，触发后才显示放出来，关闭后应该置于底层，不可见」。
// 做法：同一父下的弹窗类动态面板（probe 折叠的「弹窗-/浮层-」隐藏面板 + applyFixedPanels 包装的遮罩级固定隐藏面板）
// 合并到第一个面板（宿主）的 states 里（s1..sN）；改写所有动作 target；打开：setPanelState 切状态 → show（lightbox）→ bring-to-front；
// 关闭：hide → send-to-back。宿主初始 hidden 且位于同父 children 最前（置底）。
function applyModalMerging(state) {
  if (!state || !state.rootNode) return 0;
  const root = state.rootNode;
  const parentOf = state.parentOf || null;
  const isModalPanel = (n) => {
    if (!n || n.type !== 'dynamic-panel' || !Array.isArray(n.states) || !n.states.length) return false;
    if (n.hidden !== true) return false;
    const nm = String(n.name || '');
    if (/^(弹窗|浮层)/.test(nm)) return true;
    if (/^pinPanel_/.test(String(n.id || ''))) {
      const w = Number(n.w) || 0, h = Number(n.h) || 0;
      return w >= 400 && h >= 300; // 全屏遮罩级固定浮层＝弹窗；toast 等小提示（≤320x200）不算
    }
    return false;
  };
  const likeActions = (arr) => Array.isArray(arr) && arr.length && arr.every(a => a && typeof a === 'object' && (typeof a.type === 'string' || Array.isArray(a.cases) || Array.isArray(a.actions)));
  const mapActionList = (v, cb) => {
    if (Array.isArray(v)) {
      let list = v;
      if (likeActions(list)) {
        list = cb(list);
        for (const a of list) {
          if (!a || typeof a !== 'object') continue;
          if (Array.isArray(a.actions)) a.actions = mapActionList(a.actions, cb);
          if (Array.isArray(a.cases)) for (const c of a.cases) if (c && Array.isArray(c.actions)) c.actions = mapActionList(c.actions, cb);
          if (Array.isArray(a.then)) a.then = mapActionList(a.then, cb);
          if (Array.isArray(a.else)) a.else = mapActionList(a.else, cb);
        }
        return list;
      }
      return list.map(x => (x && typeof x === 'object' ? mapActionList(x, cb) : x));
    }
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (k === 'when' || k === 'label' || k === 'name') continue;
        v[k] = mapActionList(v[k], cb);
      }
    }
    return v;
  };
  const statesOfOld = new Map(); // oldPanelId → Map(oldStateId → newStateId)
  const hostOf = new Map();      // oldPanelId → hostPanelId
  const modalHosts = new Set();  // 所有弹窗宿主（合并后的 + 未合并的单弹窗）
  const showState = new WeakMap(); // show 动作 → 新状态 id（来自旧面板的打开动作）
  const merged = [];             // 被合并的旧面板（非 host）
  let mergedCount = 0;
  const baseName = (p) => String(p.name || '').replace(/^(弹窗|浮层|卡片|区块|抽屉|菜单)[-·:：\s]+/, '').replace(/·固定$/, '').replace(/\s*\(\d+\)$/, '').trim() || '默认';
  const collect = (parent) => {
    const arr = Array.isArray(parent.children) ? parent.children : null;
    if (arr) {
      const modals = arr.filter(isModalPanel);
      if (modals.length >= 2) {
        const host = modals[0];
        const idsOf = (n) => { const s = new Set(); (function w(x){ if (!x || typeof x !== 'object') return; if (x.id != null) s.add(String(x.id)); for (const c of (x.children||[])) w(c); for (const st of (x.states||[])) w(st && st.root); })(n); return s; };
        const hostIds = idsOf(host);
        const others = [];
        for (const p of modals.slice(1)) {
          let clash = false;
          for (const id of idsOf(p)) if (hostIds.has(id)) { clash = true; break; }
          if (!clash) others.push(p);
        }
        if (others.length) {
          const newW = Math.max(...modals.map(p => Number(p.w) || 0)) || Number(host.w) || 0;
          const newH = Math.max(...modals.map(p => Number(p.h) || 0)) || Number(host.h) || 0;
          // 宿主自身状态名可读化（「默认」→ 面板名去前缀/固定后缀）
          for (const st of host.states) if (st && (!st.name || st.name === '默认')) st.name = baseName(host);
          const usedNames = new Set(host.states.map(st => String((st && st.name) || '')));
          const hostStateIds = new Set(host.states.map(st => String((st && st.id) || '')));
          for (const p of [host, ...others]) {
            const map = new Map();
            const oldSids = p.states.map(st => String(st && st.id));
            for (let si = 0; si < p.states.length; si++) {
              const st = p.states[si];
              if (!st) continue;
              let newSid = oldSids[si];
              const rootEl = st.root;
              const dx = Math.round((newW - (Number(p.w) || 0)) / 2);
              const dy = Math.round((newH - (Number(p.h) || 0)) / 2);
              if (p !== host) {
                let k = hostStateIds.size + 1;
                while (hostStateIds.has('s' + k)) k++;
                newSid = 's' + k;
                hostStateIds.add(newSid);
                let sn = baseName(p);
                if (st.name && st.name !== '默认') sn = `${sn}-${st.name}`;
                const baseSn = sn; let sni = 2;
                while (usedNames.has(sn)) sn = `${baseSn} ${sni++}`;
                usedNames.add(sn);
                host.states.push({ id: newSid, name: sn, root: rootEl });
              }
              if (rootEl) {
                rootEl.w = newW; rootEl.h = newH;
                if (p !== host) rootEl.id = `${host.id}_${newSid}_root`;
                if (dx || dy) for (const ch of (rootEl.children || [])) { ch.x = (Number(ch.x) || 0) + dx; ch.y = (Number(ch.y) || 0) + dy; }
                if (p !== host && parentOf) {
                  const fix = (nd, par) => { parentOf.set(nd, par); for (const c of (nd.children || [])) fix(c, nd); for (const s2 of (nd.states || [])) if (s2 && s2.root) fix(s2.root, nd); };
                  fix(rootEl, host);
                }
              }
              map.set(oldSids[si], newSid);
            }
            statesOfOld.set(String(p.id), map);
            hostOf.set(String(p.id), String(host.id));
            if (p !== host) merged.push(p);
          }
          host.w = newW; host.h = newH;
          for (const p of others) {
            const i = arr.indexOf(p);
            if (i >= 0) arr.splice(i, 1);
            if (parentOf) parentOf.delete(p);
          }
          // host 置底（同父 children 最前）
          const hi = arr.indexOf(host);
          if (hi > 0) { arr.splice(hi, 1); arr.unshift(host); }
          // 面板名保留各状态可读名（如「弹窗（规则须知、任务详情）」）：Axure 里一眼看清这个面板有哪些弹窗状态；
          // 既有依赖面板名（按浮层名找 show/hide 目标）的检查也因此仍能匹配。
          const pfx = modals.every(p => /^浮层/.test(String(p.name || ''))) ? '浮层' : '弹窗';
          const stNames = host.states.map(st => String((st && st.name) || '')).filter(Boolean);
          host.name = stNames.length ? `${pfx}（${stNames.join('、')}）` : pfx;
          mergedCount++;
        }
      }
    }
    for (const c of [...(arr || [])]) collect(c);
    for (const st of (parent.states || [])) if (st && st.root) collect(st.root);
  };
  collect(root);

  // 未合并的单弹窗也纳入「打开置顶 / 关闭置底」增强
  (function w(n) { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(w); return; } if (isModalPanel(n) && !merged.includes(n)) modalHosts.add(String(n.id)); for (const c of (n.children || [])) w(c); for (const st of (n.states || [])) w(st && st.root); })(root);
  for (const m of merged) modalHosts.add(hostOf.get(String(m.id)));

  // 改写所有动作 target（旧面板/state → 宿主/新 state）
  if (merged.length) {
    const remap = (t) => {
      if (typeof t !== 'string') return t;
      const i = t.indexOf('/');
      const head = i < 0 ? t : t.slice(0, i);
      const map = statesOfOld.get(head);
      if (!map) return t;
      const hostId = hostOf.get(head);
      if (i < 0) return hostId;
      const rest = t.slice(i + 1);
      const j = rest.indexOf('/');
      const sid = j < 0 ? rest : rest.slice(0, j);
      const tail = j < 0 ? '' : rest.slice(j);
      const ns = map.get(sid) || map.get('s1') || 's1';
      return hostId + '/' + ns + tail;
    };
    const rewrite = (n) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(rewrite); return; }
      if (typeof n.target === 'string') {
        const head = n.target.split('/')[0];
        const map = statesOfOld.get(head);
        if (map) {
          if ((n.type === 'show' || n.type === 'toggle') && n.target === head && !showState.has(n)) {
            showState.set(n, map.get('s1') || 's1');
          }
          n.target = remap(n.target);
        }
      }
      if (n.type === 'set-panel-state' && typeof n.target === 'string' && typeof n.state === 'string') {
        const map = statesOfOld.get(n.target.split('/')[0]);
        if (map) n.state = map.get(n.state) || n.state;
      }
      for (const k of Object.keys(n)) {
        if (k === 'when' || k === 'label') continue;
        const v = n[k];
        if (v && typeof v === 'object') rewrite(v);
      }
    };
    (function w(n) { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(w); return; } for (const st of (n.states || [])) w(st && st.root); for (const c of (n.children || [])) w(c); if (n.on && typeof n.on === 'object') rewrite(n.on); })(root);
    // 页面级事件（如 on.keyup 的 Esc 关闭弹窗）同样引用旧面板 id
    if (state.pageOn && typeof state.pageOn === 'object') rewrite(state.pageOn);
  }

  // 打开：setPanelState（来自被合并旧面板）→ show → bring-to-front；关闭：hide → send-to-back
  if (modalHosts.size) {
    const enhance = (list) => {
      const out = [];
      for (const a of list) {
        if (!a || typeof a !== 'object') { out.push(a); continue; }
        const base = typeof a.target === 'string' ? a.target.split('/')[0] : null;
        if (a.type === 'show' && base && modalHosts.has(base)) {
          const st = showState.get(a);
          if (st && !out.some(x => x && x.type === 'set-panel-state' && x.target === base)) out.push({ type: 'set-panel-state', target: base, state: st });
          out.push(a);
          if (!list.some(x => x && x.type === 'bring-to-front' && x.target === base)) out.push({ type: 'bring-to-front', target: base });
        } else if (a.type === 'hide' && base && modalHosts.has(base)) {
          out.push(a);
          if (!list.some(x => x && x.type === 'send-to-back' && x.target === base)) out.push({ type: 'send-to-back', target: base });
        } else out.push(a);
      }
      return out;
    };
    (function w(n) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(w); return; }
      if (n.on && typeof n.on === 'object') n.on = mapActionList(n.on, enhance);
      for (const st of (n.states || [])) w(st && st.root);
      for (const c of (n.children || [])) w(c);
    })(root);
    if (state.pageOn && typeof state.pageOn === 'object') state.pageOn = mapActionList(state.pageOn, enhance);
  }
  return mergedCount;
}

// R-03（2027-01-01）：「列表项整组显隐」折叠（u7 22k 动作治理）。
// 现象：筛选/重建式 JS 交互把每个列表项（卡片）的每个子控件都单独 show/hide（u7 每卡 18 节点 × 40 个按钮 → 22,372 动作 / 3.45MB）。
// 做法：当某容器的整棵子树节点总是被同一动作块「整组、同方向、同属性」show/hide 时，把该容器包进单状态 dynamic-panel
//（尺寸/位置=容器本身，初始可见性随原容器），动作收敛：块内对子树节点的 show/hide → 对面板 1 条（去重）；
// move 容器根 → move 面板（整张卡片带着走，不会被面板裁剪）；其它指向子树节点的动作（set-text/toggle 等）→ 面板/s1/节点路径。
// 安全判据：子树全部节点都被 show/hide 直接引用；所有动作块中没有「只操作部分节点」或「同块混向」的例外块。
export function applyVisibilityGroups(state) {
  if (!state || !state.rootNode) return 0;
  const rootNode = state.rootNode;
  const parentOf = new Map();
  const allNodes = [];
  (function w(n, p) {
    if (!n || typeof n !== 'object') return;
    parentOf.set(n, p);
    allNodes.push(n);
    if (Array.isArray(n.children)) for (const c of n.children) w(c, n);
    if (Array.isArray(n.states)) for (const st of n.states) if (st && st.root) w(st.root, n);
  })(rootNode, null);
  const idOf = (n) => (n && n.id != null ? String(n.id) : '');
  const subOf = (n) => { const out = []; (function w(x) { out.push(x); for (const c of (x.children || [])) w(c); })(n); return out; };
  const likeActions = (arr) => Array.isArray(arr) && arr.length && arr.every(a => a && typeof a === 'object' && (typeof a.type === 'string' || Array.isArray(a.cases) || Array.isArray(a.actions)));
  const blocks = [];
  const blockOwner = new WeakMap();
  const eachBlock = (v, ownerNode = null) => {
    if (Array.isArray(v)) {
      if (likeActions(v)) {
        blocks.push(v); blockOwner.set(v, ownerNode);
        for (const a of v) { if (!a || typeof a !== 'object') continue; if (Array.isArray(a.actions)) eachBlock(a.actions); if (Array.isArray(a.cases)) for (const c of a.cases) if (c && Array.isArray(c.actions)) eachBlock(c.actions); }
        return;
      }
      for (const x of v) if (x && typeof x === 'object') eachBlock(x);
      return;
    }
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (k === 'when' || k === 'label') continue;
        const x = v[k];
        if (x && typeof x === 'object') eachBlock(x);
      }
    }
  };
  for (const n of allNodes) if (n.on && typeof n.on === 'object') eachBlock(n.on, n);
  if (state.pageOn && typeof state.pageOn === 'object') eachBlock(state.pageOn, null);
  const refd = new Set();
  for (const list of blocks) for (const a of list) {
    if (a && (a.type === 'show' || a.type === 'hide') && typeof a.target === 'string' && !a.target.includes('/')) refd.add(a.target);
  }
  const cands = [];
  const sigOf = (a) => JSON.stringify(Object.keys(a).filter(k => k !== 'target').sort().map(k => [k, a[k]]));
  for (const n of allNodes) {
    if (n === rootNode) continue;
    // 初始隐藏的容器（u7 的详情区 job-1..10 与空状态：hidden=true）不折叠：它们被 toggle 单独控制，
    // 折叠后卡片面板内按钮对它的动作会变成「A 面板状态 → B 面板内节点」的跨面板引用 → rp 读回断链
    //（TypeError widgetName undefined.body / DiagramObjectPath wid 找不到）。详情保持页面级，卡片面板内的
    // toggle/show/hide 裸 id 经作用域上溯到 page_1 即可解析。
    if (n.hidden === true) continue;
    if (!Array.isArray(n.children) || !n.children.length) continue;
    const id = idOf(n);
    if (!id) continue;
    const sub = subOf(n);
    if (sub.length < 3) continue;
    // 表单字段区块（同父多个字段组整组 hide/show）不是列表项：含输入控件/中继器的容器不折——
    // u6 复现：联系电话/预算范围/项目描述/提交预约 4 个字段区块被折后，条件与表达式引用输入控件 → rp-read 断链
    //（TypeError widgetName undefined.body，wid 不在 rp 对象表里）。
    const subTypes = new Set(sub.map(x => String(x.type || '')));
    if (['input', 'textarea', 'combobox', 'checkbox', 'radio', 'listbox', 'repeater'].some(t => subTypes.has(t))) continue;
    const P = new Set(sub.map(idOf).filter(Boolean));
    if (P.size !== sub.length || !P.has(id)) continue;
    if (![...P].every(x => refd.has(x))) continue;
    let ok = true;
    for (const list of blocks) {
      const ss = []; const hh = [];
      for (const a of list) {
        if (!a || typeof a !== 'object') continue;
        if ((a.type === 'show' || a.type === 'hide') && typeof a.target === 'string' && P.has(a.target)) (a.type === 'show' ? ss : hh).push(a);
      }
      if (!ss.length && !hh.length) continue;
      if (ss.length && hh.length) { ok = false; break; }
      const arr = ss.length ? ss : hh;
      if (new Set(arr.map(a => a.target)).size !== P.size) { ok = false; break; }
      if (new Set(arr.map(sigOf)).size !== 1) { ok = false; break; }
    }
    if (ok) cands.push(n);
  }
  if (!cands.length) return 0;
  const candSet = new Set(cands);
  const chosen0 = cands.filter(n => { let p = parentOf.get(n); while (p) { if (candSet.has(p)) return false; p = parentOf.get(p); } return true; });
  // 只折叠「列表项成组」：同父下必须 ≥2 个满足整组条件的兄弟；孤立的表单/容器（如单个表单整组 hide 错误提示）
  // 不折——否则提交按钮被吸进面板，rp-read 对面板内按钮的交互输出为空（r3-form 回归）。
  const grouped = chosen0.filter(n => { const par = parentOf.get(n); return chosen0.filter(x => parentOf.get(x) === par).length >= 2; });
  if (!grouped.length) return 0;
  // 跨面板安全过滤：折叠后「A 面板状态内的动作 → B 面板内的 set-text 等节点引用」会断链
  //（u6 复现：4 个折叠组后 rp-read widgetName undefined.body）。show/hide/toggle 收敛为面板引用、move 根→面板，安全；
  // 其它引用（set-text 等）必须动作与目标同属一个折叠组（或动作为页面级）才安全。迭代去掉不安全的根。
  const byId = new Map();
  for (const n of allNodes) { const id = idOf(n); if (id) byId.set(id, n); }
  const rootOfNode = new Map();
  for (const n of grouped) for (const x of subOf(n)) rootOfNode.set(x, n);
  const unsafeFor = (n) => {
    for (const list of blocks) {
      const actNode = blockOwner.get(list) || null;
      const actRoot = actNode ? rootOfNode.get(actNode) || null : null;
      for (const a of list) {
        if (!a || typeof a !== 'object' || typeof a.target !== 'string') continue;
        const t = a.target; const head = t.split('/')[0];
        const tNode = byId.get(head);
        if (!tNode || rootOfNode.get(tNode) !== n) continue;
        if (a.type === 'show' || a.type === 'hide' || a.type === 'toggle') continue;
        if (a.type === 'move' && t === head && head === idOf(n)) continue;
        if (actRoot && actRoot !== n) return true;
      }
    }
    return false;
  };
  let chosenSafe = grouped;
  for (let r = 0; r < grouped.length + 1; r++) {
    const bad = chosenSafe.filter(unsafeFor);
    if (!bad.length) break;
    chosenSafe = chosenSafe.filter(n => !bad.includes(n));
  }
  const chosen = chosenSafe;
  if (!chosen.length) return 0;
  const owner = new Map();
  const used = new Set(allNodes.map(idOf).filter(Boolean));
  let added = 0;
  for (const n of chosen) {
    const rootId = idOf(n);
    const par = parentOf.get(n);
    if (!par || !Array.isArray(par.children)) continue;
    let panelId = 'grp_' + rootId; let k = 2;
    while (used.has(panelId)) panelId = 'grp_' + rootId + '_' + (k++);
    used.add(panelId);
    const px = Number(n.x) || 0, py = Number(n.y) || 0, pw = Number(n.w) || 0, ph = Number(n.h) || 0;
    const hidden = n.hidden === true;
    delete n.hidden;
    n.x = 0; n.y = 0;
    const stRoot = { id: panelId + '_s1_root', type: 'box', layout: 'stack', x: 0, y: 0, w: pw, h: ph, gap: 0, padding: 0, children: [n] };
    // 面板名里的 / \ : * ? " < > | 会拼进 axvg 状态文件路径（E_SOURCE_IO），换成 ·
    const safeGroupName = String(n.name || '组').replace(/[\/\\:*?"<>|]/g, '·');
    const panel = { id: panelId, type: 'dynamic-panel', name: safeGroupName + '·组', x: px, y: py, w: pw, h: ph, states: [{ id: 's1', name: '默认', root: stRoot }] };
    if (hidden) panel.hidden = true;
    const idx = par.children.indexOf(n);
    if (idx >= 0) par.children[idx] = panel;
    parentOf.set(panel, par); parentOf.set(stRoot, panel); parentOf.set(n, stRoot);
    // 编译器里 box 容器不占作用域段：state 内节点的 logical 是 page/panel/s1/<节点id>（没有容器根段），
    // 例如 page_1/grp_job-1/s1/html_box_41。所以子树内节点的引用就是 panelId/s1/<节点id>。
    for (const x of subOf(n)) { const xi = idOf(x); if (xi) owner.set(xi, { rootId, panelId }); }
    added++;
  }
  if (!added) return 0;
  const rewrite = (list) => {
    const out = []; const seen = new Set();
    for (const a of list) {
      if (!a || typeof a !== 'object' || typeof a.target !== 'string') { out.push(a); continue; }
      const t = a.target; const head = t.split('/')[0];
      const own = owner.get(head);
      if (!own) { out.push(a); continue; }
      // show/hide/toggle 对子树节点的整组动作都收敛为「对面板」：toggle 也整组切换（纯子节点路径跨面板引用会断链）
      if (a.type === 'show' || a.type === 'hide' || a.type === 'toggle') {
        const key = a.type + '|' + own.panelId;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...a, target: own.panelId });
      } else if (a.type === 'move' && t === head && head === own.rootId) {
        out.push({ ...a, target: own.panelId });
      } else {
        // 子树内节点 → 面板状态内引用：panel/s1/<节点id>（box 容器不占 scope 段）
        out.push({ ...a, target: own.panelId + '/s1/' + t });
      }
    }
    return out;
  };
  const mapBlocks = (v) => {
    if (Array.isArray(v)) {
      if (likeActions(v)) {
        const nl = rewrite(v);
        if (nl !== v) { v.length = 0; for (const x of nl) v.push(x); }
        for (const a of v) { if (!a || typeof a !== 'object') continue; if (Array.isArray(a.actions)) mapBlocks(a.actions); if (Array.isArray(a.cases)) for (const c of a.cases) if (c && Array.isArray(c.actions)) mapBlocks(c.actions); }
        return;
      }
      for (const x of v) if (x && typeof x === 'object') mapBlocks(x);
      return;
    }
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (k === 'when' || k === 'label') continue;
        const x = v[k];
        if (x && typeof x === 'object') mapBlocks(x);
      }
    }
  };
  for (const n of allNodes) if (n.on && typeof n.on === 'object') mapBlocks(n.on);
  if (state.pageOn && typeof state.pageOn === 'object') mapBlocks(state.pageOn);
  return added;
}

// 能力 5 语义命名：泛型名（图标/文字/区块/按钮/列表项…）继承最近具名祖先——「卡片-设置·图标」「区块-设置·文字」。
// 放在所有按 name 查找的交互生成之后，只改可读名，不动几何/交互。
// 面板内「关闭/取消」按钮兜底：面板被固定包装（pinPanel_*）后，探针原来绑的 hide 目标可能
// 在重命名中丢失（u5 列表页详情），按钮没有 onClick → 打开后关不掉。这里给无 click 的
// 关闭/取消按钮补 hide 本面板（不进入嵌套面板，避免关错层）。
function applyPanelCloseButtons(state) {
  if (!state || !state.rootNode) return 0;
  let added = 0;
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (n.type === 'dynamic-panel' && n.name && Array.isArray(n.states)) {
      const inside = [];
      const w2 = (x) => {
        if (!x || typeof x !== 'object') return;
        if (Array.isArray(x)) { x.forEach(w2); return; }
        if (x !== n && x.type === 'dynamic-panel') return;
        inside.push(x);
        for (const c of (x.children || [])) w2(c);
      };
      for (const st of n.states) w2(st && st.root);
      for (const b of inside) {
        if (!b || b.type !== 'button' || (b.on && b.on.click)) continue;
        const tx = String(b.text || b.name || '').trim();
        if (!/^(关闭|取消|close|×|✕|✖)$/i.test(tx) && !/关闭/.test(String(b.name || ''))) continue;
        b.on = b.on || {};
        b.on.click = [{ type: 'hide', target: String(n.id || n.name), duration: 0 }];
        added++;
      }
    }
    for (const c of (n.children || [])) visit(c);
    for (const st of (n.states || [])) visit(st && st.root);
  };
  visit(state.rootNode);
  return added;
}

function applySemanticNames(state) {
  if (!state || !state.rootNode) return 0;
  const GENERIC = /^(区块|文字|图片|列表项|链接|按钮|图标|图形|装饰|圆点|缩略图|头像|标签)( \d+)?$/;
  let changed = 0;
  const used = new Set();
  const walk = (n, anc) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) walk(x, anc); return; }
    const nm = String(n.name || '');
    let curAnc = anc;
    if (nm) {
      if (GENERIC.test(nm)) {
        if (anc) {
          const base = anc + '·' + nm.replace(/ \d+$/, '');
          let cand = base, i = 2;
          while (used.has(cand)) cand = base + '·' + i++;
          n.name = cand; used.add(cand); changed++;
        } else used.add(nm);
      } else {
        // 原名字由 nameCount 保证唯一；登记占位，避免后来继承的名字与它撞名
        if (used.has(nm)) { let i = 2; while (used.has(nm + ' ' + i)) i++; n.name = nm + ' ' + i; }
        used.add(n.name); curAnc = n.name;
      }
    }
    for (const k of (n.children || [])) walk(k, curAnc);
    if (Array.isArray(n.states)) for (const st of n.states) if (st && st.root) walk(st.root, curAnc);
  };
  walk(state.rootNode, '');
  return changed;
}

// 月付/年付 二段切换按钮的选中视觉（u2 定价页）：原按钮改「非选中」样式（取年付按钮样式），
// 各自复制一个「选中」样式副本（取月付按钮的深色样式、初始只显示月付那份），点击时互斥显隐副本；
// 价格文字变化由既有 set-text 动作负责（本函数只补视觉）。
function applyBillingToggle(state) {
  if (!state || !state.rootNode) return 0;
  const walkAll = (n, out = []) => { if (!n || typeof n !== 'object') return out; out.push(n); for (const k of (n.children || [])) walkAll(k, out); if (Array.isArray(n.states)) for (const st of n.states) if (st && st.root) walkAll(st.root, out); return out; };
  const allNodes = walkAll(state.rootNode);
  const btnM = allNodes.find(n => n.type === 'button' && /月付/.test(String(n.text || '')));
  const btnY = allNodes.find(n => n.type === 'button' && /年付/.test(String(n.text || '')));
  if (!btnM || !btnY) return 0;
  const parentOf = (n) => (state.parentOf && state.parentOf.get(n.id)) || state.rootNode;
  if (parentOf(btnM) !== parentOf(btnY)) return 0;
  const KEYS = ['fill', 'color', 'shadow', 'fontWeight', 'fontSize', 'stroke', 'strokeWidth', 'borderSides', 'strokeDashPattern'];
  const grab = (n) => { const o = {}; for (const k of KEYS) if (n[k] !== undefined) o[k] = n[k]; return o; };
  const activeStyle = grab(btnM), normalStyle = grab(btnY);
  for (const k of KEYS) { if (normalStyle[k] !== undefined) btnM[k] = normalStyle[k]; else delete btnM[k]; }
  const mkClone = (src, style, hidden) => {
    const c = { ...src, id: String(src.id) + '__act', name: String(src.name || src.text || '') + '（选中）' };
    delete c.on; if (hidden) c.hidden = true; else delete c.hidden;
    for (const k of KEYS) { if (style[k] !== undefined) c[k] = style[k]; else delete c[k]; }
    return c;
  };
  const cM = mkClone(btnM, activeStyle, false);
  const cY = mkClone(btnY, activeStyle, true);
  parentOf(btnM).children.push(cM); parentOf(btnY).children.push(cY);
  const seqOf = (b) => { const p = b.on && b.on.click; return !p ? [] : (Array.isArray(p) ? [...p] : [p]); };
  btnM.on = btnM.on || {}; btnM.on.click = [...seqOf(btnM), { type: 'show', target: cM.id, duration: 0 }, { type: 'hide', target: cY.id, duration: 0 }];
  btnY.on = btnY.on || {}; btnY.on.click = [...seqOf(btnY), { type: 'show', target: cY.id, duration: 0 }, { type: 'hide', target: cM.id, duration: 0 }];
  cM.on = { click: btnM.on.click };
  cY.on = { click: btnY.on.click };
  return 1;
}

function annotateNativeTableModels(models, state, harvest = null) {
  if (!Array.isArray(models)) return;
  const cellText = cell => {
    if (!cell) return '';
    if (typeof cell === 'string') return cell.trim();
    return (cell.runs || []).map(run => run.text ?? '').join('').trim();
  };
  const uniqueNames = names => {
    const seen = new Map();
    return names.map((name, index) => {
      const base = name || `列 ${index + 1}`;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return count === 1 ? base : `${base}${count}`;
    });
  };
  const warn = (model, entry) => {
    model.warnings ??= [];
    model.warnings.push(entry);
  };
  for (const model of models) {
    if (!model || !Array.isArray(model.cells) || !Array.isArray(model.columnWidths)) continue;
    const headerFlags = Array.isArray(model.headerRows) && model.headerRows.length === model.cells.length
      ? model.headerRows
      : model.cells.map((_, r) => r === 0);
    const headerCount = headerFlags.filter(Boolean).length;
    const columnCount = model.columnWidths.length;
    const headerRows = model.cells.slice(0, headerCount);
    const rawNames = [];
    for (let c = 0; c < columnCount; c++) {
      let name = '';
      for (let r = headerRows.length - 1; r >= 0 && !name; r--) name = cellText(headerRows[r][c]);
      rawNames.push(name);
    }
    const displayNames = uniqueNames(rawNames);
    model.displayNames = displayNames;
    const rowHidden = Array.isArray(model.rowHidden) ? model.rowHidden : [];
    // 首个可见数据行 = 行模板行（native-repeater-table 同样把 Dataset 建在它上面）。
    let templateRow = -1;
    for (let r = headerCount; r < model.cells.length; r++) {
      if (headerFlags[r]) continue;
      if (rowHidden[r]) continue;
      templateRow = r;
      break;
    }
    const rowValuesOf = r => (model.cells[r] || []).map(cellText);
    // ── 能力 2：JS 驱动表格的数据与控件（表格数据探针采到的跨页行 / 排序头 / 筛选下拉 / 分页器）──
    {
      const hv = harvest && Array.isArray(harvest.tables) ? harvest.tables[models.indexOf(model)] : null;
      if (hv && hv.ok) {
        const hdr0 = String((hv.headerTexts || [])[0] || '').replace(/[\s⇅↑↓▲▼]/g, '');
        const mod0 = String(rawNames[0] || '').replace(/[\s⇅↑↓▲▼]/g, '');
        const colsOk = !hv.colCount || hv.colCount === columnCount;
        const headOk = !hdr0 || !mod0 || hdr0.slice(0, 2) === mod0.slice(0, 2);
        if (colsOk && headOk) {
          // 遍历整棵归一化树：nodesByDomId 只收有 DOM id 的节点，分页按钮/表头文字没有 id 时不在里面。
          const allNodes = [];
          const nodePos = new Map();
          const nodeRef = new Map();
          {
            const seen = new Set();
            const wNode = (n, ox, oy, scope) => {
              if (!n || typeof n !== 'object') return;
              if (Array.isArray(n)) { for (const x of n) wNode(x, ox, oy, scope); return; }
              const ax = ox + (Number(n.x) || 0), ay = oy + (Number(n.y) || 0);
              if (!seen.has(n) && (n.type || n.kind)) {
                seen.add(n);
                nodePos.set(n, { cx: ax + (Number(n.w) || 0) / 2, cy: ay + (Number(n.h) || 0) / 2 });
                nodeRef.set(n, (scope || '') + n.id);
                allNodes.push(n);
              }
              if (Array.isArray(n.children)) for (const c of n.children) wNode(c, ax, ay, scope);
              // 动态面板状态内元件的 rp1 引用是 panelId/stateId/widgetId（如 panel_detail/s1/xxx）
              if (Array.isArray(n.states)) for (const st of n.states) wNode(st && st.root, ax, ay, (scope || '') + n.id + '/' + ((st && st.id) || 's1') + '/');
            };
            wNode(state.rootNode, 0, 0, '');
          }
          const nearRect = (n, rect, tol = 48) => {
            if (!rect) return false;
            const pos = nodePos.get(n); if (!pos) return false;
            const rx = rect.x + rect.w / 2, ry = rect.y + rect.h / 2;
            return Math.abs(pos.cx - rx) <= tol && Math.abs(pos.cy - ry) <= tol;
          };
          const pickCtl = (cands, rect) => {
            if (cands.length <= 1) return cands[0] || null;
            const nr = cands.filter(n => nearRect(n, rect));
            return nr.length === 1 ? nr[0] : null;
          };
          const normT = s => String(s || '').replace(/[\s⇅↑↓▲▼]/g, '').toLowerCase();
          // 探针采到的数据行（含翻页得到的其它页行；每行列数与模型一致才用）
          const hrows = (hv.rows || []).filter(r => Array.isArray(r) && r.length === columnCount && r.some(x => String(x || '').trim()));
          const modelDataRows = (model.cells || []).length - headerCount;
          if (hrows.length > 0 && hrows.length >= modelDataRows) {
            model.harvestRows = hrows.map(r => r.map(x => String(x || '')));
          }
          if (hv.pageSize && !model.pageSize) model.pageSize = Math.floor(Number(hv.pageSize)) || model.pageSize;
          // 分页器：按文案找到树里的按钮/标签节点（同名多候选 → 跳过并告警，不绑错）
          if (Array.isArray(hv.pagers) && hv.pagers.length && !(model.paginationControls && model.paginationControls.length)) {
            model.paginationControls = [];
            for (const p of hv.pagers) {
              if (!['value', 'previous', 'next'].includes(p.kind)) continue;
              const label = String(p.text || '').trim();
              if (!label) continue;
              const cands = allNodes.filter(n => ['label', 'button', 'box'].includes(n.type) && (normT(n.text) === normT(label) || normT(n.name) === normT(label)));
              const picked = pickCtl(cands, p.rect);
              if (!picked) { warn(model, { kind: 'pager-node', message: `表格「${model.name}」的分页控件「${label}」在可编辑树里有 ${cands.length} 个同名候选，未绑定翻页交互` }); continue; }
              // 初始页的「上一页」在原页是 disabled 按钮：固化 disabled 后 Axure 永远不会响应点击；
              // 分页由中继器当前页驱动，这里清掉 disabled 让翻页按钮始终可点（官方预览实测发现）。
              if (picked.disabled) delete picked.disabled;
              model.paginationControls.push({ domId: picked.domId, name: picked.name, pageType: p.kind, page: String(p.page || '1'), label });
            }
          }
          // 排序表头：点过会改变行序的表头（按表头文字定位树里的文字节点）
          if (Array.isArray(hv.sorts) && hv.sorts.length && !(model.sortControls && model.sortControls.length)) {
            model.sortControls = model.sortControls || [];
            for (const srt of hv.sorts) {
              const colIdx = Number(srt.colIndex);
              if (!(colIdx >= 0 && colIdx < columnCount)) continue;
              const key = normT(srt.headerText);
              if (!key) continue;
              // 表头文字带排序箭头（⇅/↑/↓），图表标题可能叫同样的字（「访客数 UV」）：必须带箭头才认表头节点。
              const hasArrow = (n) => /[⇅↑↓▲▼]/.test(String(n.name || '') + String(n.text || ''));
              let cands = allNodes.filter(n => ['label', 'button', 'box'].includes(n.type) && normT(n.name || n.text) === key && hasArrow(n));
              if (!cands.length) cands = allNodes.filter(n => n.type === 'label' && normT(n.text) === key && hasArrow(n));
              // 探针已实测「点这个表头会改变行序」：表头不一定带箭头符号（u8 有 ⇅，别的表格没有）——
              // 带箭头找不到时退回纯文字匹配，仍由 pickCtl 按表头位置（rect）选最近的节点。
              if (!cands.length) cands = allNodes.filter(n => ['label', 'button', 'box'].includes(n.type) && normT(n.name || n.text) === key);
              const picked = pickCtl(cands, srt.rect);
              if (!picked) {
                if (process.env.ZEE_DEBUG) console.error('[dbg] sort-node', srt.headerText, cands.length, JSON.stringify(cands.slice(0, 4).map(n => [n.type, n.name, n.text, nodePos.get(n)])));
                warn(model, { kind: 'sort-node', message: `表格「${model.name}」的排序表头「${srt.headerText}」在可编辑树里有 ${cands.length} 个候选，未绑定排序交互` }); continue;
              }
              // 去重键：有 domId 用 domId，没有就用 name（无 id 节点的 domId 全是 undefined，旧判断会把后面的表头全判重跳过）
              const pickKey = picked.domId || ('n:' + picked.name + ':' + picked.type);
              model.sortControls = model.sortControls.filter(x => x && (x.controlKey !== pickKey));
              model.sortControls.push({
                controlKey: pickKey,
                domId: picked.domId, name: picked.name, col: colIdx,
                columnHeader: displayNames[colIdx] || rawNames[colIdx] || '',
                sortColumn: displayNames[colIdx] || rawNames[colIdx] || '',
                direction: srt.ascending ? 'asc' : 'desc',
                text: srt.headerText, jsSort: true, numeric: !!srt.numeric,
              });
            }
          }
          // 行内详情（u4 每行「查看」→ 订单详情逐行内容）：详情字段 → 额外隐藏数据列；
          // 模板行的触发按钮补 set-text-from-repeater-item（把 [[Item.DetailN]] 写到页面详情元件）。
          {
            const det = hv.details;
            const hasMerges = model.hasMerges === true || (Array.isArray(model.visualMerges) && model.visualMerges.some(m => ((m && m.rowSpan) || 1) > 1 || ((m && m.columnSpan) || 1) > 1));
            if (det && Array.isArray(det.fields) && det.fields.length && Array.isArray(model.harvestRows) && model.harvestRows.length && !hasMerges) {
              const fields = [];
              const dropped = [];
              const textKind = (n) => n && (n.type === 'label' || n.type === 'paragraph' || n.type === 'button' || n.type === 'badge');
              const squeeze = (x) => String(x || '').replace(/\s+/g, '');
              const usedRefs = new Set();
              const inPanel = (n) => String(nodeRef.get(n) || '').includes('/');
              const tryResolve = (f, weak) => {
                let node = null, vals = f.values || [];
                if (!weak) {
                  node = textKind(state.nodesByDomId.get(String(f.domId))) ? state.nodesByDomId.get(String(f.domId)) : null;
                  // u5 列表行详情：面板内节点（dDesc 等）不在 nodesByDomId（只登记了主树带 DOM id 的节点），
                  // 但 rp1 里节点 id 仍是 DOM id（#dDesc）→ 直接按 id 精确找，避免 weak 文本匹配找错节点
                  if (!node) node = allNodes.find(n => n && String(n.id) === String(f.domId) && textKind(n) && inPanel(n)) || null;
                  if (!node && Array.isArray(f.parentValues) && f.parentValues.some(x => x)) {
                    // 被合并进父文字节点的字段（「订单号 XX」「实付金额 ¥XX」）：在动态面板内按默认整段文本找节点
                    // （提取时相邻文本会去掉/加上空格，这里忽略空白比较）
                    const pv0 = squeeze(f.parentValues.find(x => x));
                    if (pv0) {
                      let cands = allNodes.filter(n => textKind(n) && inPanel(n) && squeeze(n.text) === pv0);
                      if (cands.length !== 1) cands = allNodes.filter(n => textKind(n) && inPanel(n) && squeeze(n.text).includes(pv0));
                      if (cands.length === 1) { node = cands[0]; vals = f.parentValues; }
                    }
                    // u5 列表详情：合并节点（「状态\n已完成」）的默认文本是模板行最后一个值，
                    // 与第一行 parentValues（「状态待办」）不相等；按标签前缀（节点文本首行）匹配，
                    // 值重构成「标签\n逐行值」保持两行外观。
                    if (!node && f.parentValues && f.parentValues.some(x => x)) {
                      const pv1 = squeeze(f.parentValues.find(x => x));
                      const lblOf = n => squeeze(String(n.text || '').split('\n')[0]);
                      // 只认含换行的合并节点（「状态\n待办」），排除同名的单行表头文字（「状态」「优先级」）
                      let cands = allNodes.filter(n => textKind(n) && inPanel(n) && String(n.text || '').includes('\n') && lblOf(n) && pv1.startsWith(lblOf(n)));
                      if (cands.length !== 1) {
                        // 单行节点（如「子任务 1/3」）：节点文本本身较长且是父文本开头
                        cands = allNodes.filter(n => textKind(n) && inPanel(n) && squeeze(n.text).length >= 5 && pv1.startsWith(squeeze(n.text).slice(0, 6)) && pv1.length <= squeeze(n.text).length + 12);
                      }
                      if (cands.length === 1) {
                        const lblRaw = String(cands[0].text || '').split('\n')[0];
                        if (String(cands[0].text || '').includes('\n')) {
                          node = cands[0];
                          vals = f.values.map(v => lblRaw + '\n' + v);
                        } else if (f.parentValues.every(x => x)) {
                          node = cands[0];
                          vals = f.parentValues;
                        }
                      }
                    }
                  }
                } else {
                  // 每行重建 innerHTML 的详情字段（u4 商品明细：商品名/规格/单价×数量/小计）：按首行默认整段文本
                  // 在动态面板内找文字节点（先精确、再包含）；节点默认内容就是首行值。
                  // 要求每一行都有值：有些行没有该元素（如取消单隐藏步骤条）的字段不靠弱匹配猜节点。
                  if (!Array.isArray(f.values) || f.values.some(x => String(x || '').trim() === '')) return false;
                  const v0 = squeeze(f.values.find(x => x));
                  if (v0) {
                    let cands = allNodes.filter(n => textKind(n) && inPanel(n) && squeeze(n.text) === v0);
                    if (cands.length !== 1) cands = allNodes.filter(n => textKind(n) && inPanel(n) && squeeze(n.text).includes(v0));
                    if (cands.length === 1) node = cands[0];
                  }
                }
                if (!node) return false;
                const nref = nodeRef.get(node) || node.id;
                if (usedRefs.has(nref)) return true; // 同一合并节点被多个叶子/父级同时命中（实付金额 span + b）→ 去重
                // 所有行文本完全相同的字段是静态标题/说明（订单详情、收货人…），不生成逐行写文本动作
                const distinct = new Set(vals.map(x => String(x)));
                if (distinct.size <= 1) return true;
                usedRefs.add(nref);
                fields.push({ domId: f.domId, nodeId: node.id, nodeRef: nref, nodeName: node.name, values: vals });
                return true;
              };
              const pendingWeak = [];
              for (const f of det.fields) { if (!tryResolve(f, false)) pendingWeak.push(f); }
              for (const f of pendingWeak) {
                if (!tryResolve(f, true)) {
                  // 详情字段初始为空文本（b2 d-name/d-price/d-stock）→ 提取时没进树；若 harvest 记下了
                  // 它所属的初始隐藏容器（panelDomId）在树里，补一个空 label 节点再绑
                  let created = false;
                  try {
                    const host = f.panelDomId ? (state.nodesByDomId.get(String(f.panelDomId)) || allNodes.find(n => String(n.id) === String(f.panelDomId))) : null;
                    if (host && f.domId && !state.nodesByDomId.get(String(f.domId))) {
                      const r0 = f.rect || {};
                      const hx = Number(host.x) || 0, hy = Number(host.y) || 0;
                      const nd = { id: String(f.domId), type: 'label', name: String(f.domId), text: '', x: (Number(r0.x) || hx) - hx, y: (Number(r0.y) || hy) - hy, w: Math.max(1, Number(r0.w) || 20), h: Math.max(1, Number(r0.h) || 20) };
                      (host.children = host.children || []).push(nd);
                      state.nodesByDomId.set(String(f.domId), nd);
                      allNodes.push(nd); nodeRef.set(nd, String(f.domId));
                      created = tryResolve(f, false);
                      // 这块面板原来是隐藏子树（子节点全标了 hidden）：面板本身保留 hidden，但子节点要恢复
                      // 可见——否则 show 面板后「关闭」按钮/『单价：』等标签仍然看不见（b2 实测）
                      try { for (const c of (host.children || [])) if (c && c.hidden) delete c.hidden; state.__detailHostFix = host; } catch (e) {}
                    }
                  } catch (e) {}
                  if (!created) {
                    if (process.env.ZEE_DEBUG) console.error('[dbg] detail-miss', f.domId, JSON.stringify(String((f.values || []).find(x => x) || '').slice(0, 20)));
                    dropped.push(String(f.domId) + ':no-node');
                  }
                }
              }
              if (fields.length) {
                const repName = /中继器/.test(String(model.name || '')) ? String(model.name) : `${model.name} 中继器`;
                const trigRe = /^(查看|详情|查看详情|编辑|处理)$/;
                const trigCtl = (model.controls || []).find(c => c && c.row === templateRow && trigRe.test(String(c.text || '').trim()));
                const trigNode = trigCtl ? (trigCtl.domId ? state.nodesByDomId.get(String(trigCtl.domId)) : null) : null;
                // 整行可点（u5 列表 tr[onclick]=openDetail）：模板行没有「查看」按钮，
                // 行节点「表格行 N」转中继器后会被删 → 不能在其 on.click 上挂 set-text-from-repeater-item。
                // 这里只记录字段；由 native-repeater-table 在重建的模板列形状（单元格-<列名>）上生成
                // OnClick（show 面板 + 逐字段 set-text-from-repeater-item）。
                const rowBox = !trigNode ? allNodes.find(n => n && n.name === `表格行 ${templateRow + 1}`) : null;
                const rowShow = rowBox && rowBox.on && (Array.isArray(rowBox.on.click) ? rowBox.on.click : [rowBox.on.click])
                  .find(a => a && a.type === 'show' && /detail/i.test(String(a.target || '')));
                if (!trigNode && rowBox && fields.length) {
                  // 详情面板：取字段节点路径 'pinPanel_xxx/s1/dTitle' 的第一段（applyFixedPanels 之后已被改写）
                  let panel = rowShow ? String(rowShow.target) : '';
                  if (!panel) {
                    for (const f of fields) { const ref = String(f.nodeRef || ''); const seg = ref.split('/'); if (seg.length >= 3) { panel = seg[0]; break; } }
                  }
                  if (panel) {
                    // planInteractions 的动作按名字绑定：show 目标要面板的 name（id 找不到）
                    const panelId0 = panel; // nodeRef 前缀用的是面板 id（panel 之后会被换成面板 name 给 show 用）
                    const panelNode = allNodes.find(n => n && String(n.id) === panel);
                    if (panelNode && panelNode.name) panel = String(panelNode.name);
                    // 只保留带稳定 id 的字段（dCrumb/dTitle/dStatus/dPri/dOwner/dDue/dDesc/dSubCount…）；
                    // innerHTML 重建的子任务区/操作记录区字段是临时 id（zi_tbd_*），逐行结构不同、不支持（记为限制）
                    const sfields = fields.filter(f => f.domId && !/^zi_tbd_/.test(String(f.domId)));
                    // 列表视图里整个浮层是隐藏子树 → 面板内节点都带 hidden；show 面板后还要把这些节点逐一点亮
                    const showHidden = [];
                    { const seenH = new Set();
                      for (const n of allNodes) {
                        const r = String(nodeRef.get(n) || '');
                        if (!r.startsWith(panelId0 + '/')) continue;
                        if (!n.hidden || !n.name) continue;
                        const nm = String(n.name).trim();
                        if (nm && !seenH.has(nm)) { seenH.add(nm); showHidden.push(nm); }
                      }
                    }
                    model.jsRowClickDetail = {
                      panel, showType: (rowShow && rowShow.showType) || 'lightbox',
                      showHidden,
                      fields: sfields.map((f, i) => ({ column: 'Detail' + (i + 1), values: f.values, nodeName: f.nodeName, nodeRef: f.nodeRef })),
                    };
                    if (process.env.ZEE_DEBUG) console.error('[dbg] rowClickDetail', model.name, 'panel=' + panel, 'fields=' + fields.length, JSON.stringify(sfields.map(f => [String(f.domId).slice(0, 24), String(f.nodeName).slice(0, 24)])));
                  }
                }
                if (trigNode) {
                  trigNode.on = trigNode.on || {};
                  const list = (trigNode.on.click ||= []);
                  // 详情面板是普通隐藏块（b2 #detail，不是折叠面板）：按钮点击还要 show 它（探针不认 addEventListener 时不生成 show）
                  try {
                    const detPanel = (det.fields || []).map(x => x && x.panelDomId).find(Boolean);
                    const hostN = detPanel ? (state.nodesByDomId.get(String(detPanel)) || allNodes.find(n => String(n.id) === String(detPanel))) : null;
                    if (hostN && hostN.id && !list.some(a => a && a.type === 'show' && String(a.target) === String(hostN.id))) list.push({ type: 'show', target: hostN.id, duration: 0 });
                    if (hostN && hostN.id && state.__detailHostFix === hostN) {
                      for (const c of (hostN.children || [])) if (c && c.hidden) delete c.hidden;
                      // 面板内的「关闭/取消」按钮：事件是 addEventListener 时不认 → 补 hide 本面板
                      const walkClose = (arr) => { for (const c of arr || []) { if (!c) continue; if (c.type === 'button' && /^(关闭|取消|close|×|✕|✖)$/i.test(String(c.text || c.name || '').trim()) && !(c.on && c.on.click)) { c.on = c.on || {}; c.on.click = [{ type: 'hide', target: hostN.id, duration: 0 }]; } walkClose(c.children); } };
                      walkClose(hostN.children);
                    }
                  } catch (e) {}
                  for (let fi = 0; fi < fields.length; fi++) {
                    const col = 'Detail' + (fi + 1);
                    if (!list.some(a => a && a.type === 'set-text-from-repeater-item' && a.target === fields[fi].nodeRef)) {
                      list.push({ type: 'set-text-from-repeater-item', target: fields[fi].nodeRef, repeater: repName, column: col });
                    }
                  }
                  model.jsDetailFields = fields.map((f, i) => ({ column: 'Detail' + (i + 1), values: f.values, nodeName: f.nodeName }));
                  // u4 详情「立即发货」：面板按钮不在行上下文 → 记录详情里的订单号元件与 toast 名称，
                  // 由 native-repeater-table 用「订单号元件文本 == TargetItem.<唯一键>」定位当前行改状态列。
                  try {
                    const rowsD = [];
                    for (let r = headerCount; r < model.cells.length; r++) if (!headerFlags[r] && !rowHidden[r]) rowsD.push(r);
                    const kc = [];
                    for (let c = 0; c < columnCount; c++) {
                      const vs = rowsD.map(r => String(model.cells[r]?.[c] ? cellText(model.cells[r][c]) : '').trim());
                      if (vs.every(v => v) && new Set(vs).size === vs.length && rowsD.length > 1) kc.push({ c, keyLike: /订单|单号|编号|号|id|no\.?|key/i.test(String(rawNames[c] || '')) });
                    }
                    const keyC = (kc.find(x => x.keyLike) || kc[0] || { c: -1 }).c;
                    const keyVals = keyC >= 0 ? rowsD.map(r => String(model.cells[r]?.[keyC] ? cellText(model.cells[r][keyC]) : '').trim()) : [];
                    // 键列单元格常是「订单号+支付方式」多段文本、详情字段是「订单号 前缀+编号」：
                    // 用最长公共子串找详情里对应的订单号字段（取跨行最稳的那个），并记住前缀长度。
                    const lcsOf = (a, b) => { let best = 0, at = 0; for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) { let l = 0; while (i + l < a.length && j + l < b.length && a[i + l] === b[j + l]) l++; if (l > best) { best = l; at = i; } } return { best, at }; };
                    let ofIdx = -1, ofScore = 0;
                    if (keyVals.length) fields.forEach((f, i) => {
                      if (!Array.isArray(f.values) || !f.values.length) return;
                      let score = 0;
                      for (const kv of keyVals.slice(0, 5)) {
                        let m = 0;
                        for (const fv of f.values.slice(0, 5)) m = Math.max(m, lcsOf(String(fv), String(kv)).best);
                        score += m;
                      }
                      if (score > ofScore) { ofScore = score; ofIdx = i; }
                    });
                    if (ofScore < 4 * Math.min(5, keyVals.length)) ofIdx = -1;
                    const prefixLen = ofIdx >= 0 && keyVals[0] ? lcsOf(String(fields[ofIdx].values[0]), String(keyVals[0])).at : 0;
                    const shipNode = allNodes.find(n => n && n.id === 'dShipBtn');
                    const panelNode = allNodes.find(n => n && n.id === 'panel_detail');
                    const toastNode = (state.nodesByDomId && state.nodesByDomId.get('toast')) || allNodes.find(n => n && n.id === 'toast') || null;
                    if (shipNode && shipNode.name && ofIdx >= 0 && toastNode && toastNode.name) {
                      // 页面级隐藏执行器：面板状态记录里的按钮不能直接引用页面级中继器 DataSet
                      //（跨记录 repeater 表达式不可用）→ 面板按钮 raise-event 触发本执行器，执行器在页面上下文改数据。
                      state.rootNode.children = state.rootNode.children || [];
                      let runner = state.rootNode.children.find(n => n && n.id === '__shipRunner');
                      if (!runner) {
                        runner = { id: '__shipRunner', type: 'label', name: '发货执行器', text: '', x: 0, y: 0, w: 10, h: 10, hidden: true };
                        state.rootNode.children.push(runner);
                      }
                      model.jsDetailShip = { trigger: shipNode.name, orderNode: fields[ofIdx].nodeName, orderSlice: prefixLen, toastNode: toastNode.name, panelNode: panelNode ? panelNode.name : '', runnerNode: runner.name || '' };
                    }
                    if (process.env.ZEE_DEBUG) console.error('[dbg] detail ship', JSON.stringify(model.jsDetailShip || null), 'ofIdx', ofIdx);
                  } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] detail ship failed:', e && e.message); }
                  // u4 详情视觉状态（pill 底色/步骤高亮/取消说明/立即发货显隐）：挂在「查看」按钮 click 末尾
                  try {
                    if (applyDetailVisualStates(state, trigNode, fields, nodeRef, repName)) {
                      if (process.env.ZEE_DEBUG) console.error('[dbg] detail visual states wired');
                    }
                  } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] detail visual states failed:', e && e.message); }
                  if (process.env.ZEE_DEBUG) console.error('[dbg] detail wired', model.name, 'fields', fields.length, 'dropped', JSON.stringify(dropped), JSON.stringify(fields.map(f => [f.nodeName, String((f.values || [])[0] || '').slice(0, 14), new Set(f.values || []).size])));
                } else {
                  warn(model, { kind: 'detail-trigger-missing', message: `表格「${model.name}」的行内详情触发按钮没有对应的可编辑元件，未生成逐行详情填充` });
                }
              }
            }
          }
          // 筛选下拉：按选项集匹配 combobox 节点（u8 来源渠道筛选）
          const flt = Array.isArray(hv.filters) ? hv.filters.find(f => f && f.colIndex >= 0 && Array.isArray(f.options) && f.options.length >= 2) : null;
          if (flt) {
            const wantOpts = flt.options.map(o => String(o.text || ''));
            const combos = allNodes.filter(n => n.type === 'combobox' && Array.isArray(n.options) && n.options.some(o => wantOpts.includes(String(o))));
            if (combos.length === 1) {
              model.jsFilter = {
                name: combos[0].name, domId: combos[0].domId,
                column: displayNames[flt.colIndex] || rawNames[flt.colIndex] || '',
                colIndex: flt.colIndex,
                options: flt.options.map((o, i) => ({ text: String(o.text || ''), clear: i === flt.clearIndex || /^全部/.test(String(o.text || '')) })),
              };
            } else {
              warn(model, { kind: 'filter-node', message: `表格「${model.name}」的筛选下拉在可编辑树里有 ${combos.length} 个匹配的下拉框，未生成筛选交互` });
            }
          }
          if (process.env.ZEE_DEBUG) console.error('[dbg] annotate harvest', model.name, JSON.stringify({ sorts: (model.sortControls || []).map(x => [x.name, x.col, x.columnHeader]), pagers: (model.paginationControls || []).map(x => [x.name, x.label, x.pageType]), filter: model.jsFilter && [model.jsFilter.name, model.jsFilter.column], hrows: (model.harvestRows || []).length }));
        }
      }
    }
    const templateUrl = (url, rowValues) => {
      let out = String(url ?? '');
      const pairs = rowValues.map((value, index) => ({ value, index }))
        .filter(p => p.value && p.value.length >= 2)
        .sort((a, b) => b.value.length - a.value.length);
      for (const { value, index } of pairs) {
        if (!out.includes(value)) continue;
        out = out.split(value).join(`{{COL:${index + 1}}}`);
      }
      return out;
    };
    const sig = ctl => `${ctl.col}|${ctl.kind}|${ctl.text || ''}|${ctl.tag}`;
    const templateControls = (model.controls || []).filter(c => c.row === templateRow);
    const templateSigs = new Set(templateControls.map(sig));
    // ── 能力 2：只在部分行出现的操作按钮（u4「发货」）——模板行也要有、按数据条件显隐、点击改状态 ──
    const ROW_ACTION_RE = /^(发货|确认收货|确认|取消|删除|驳回|通过|完成|关闭|停用|启用|上架|下架|重发|退款|审核)$/;
    const handledVariantSigs = new Set();
    try {
      const dataRows = [];
      for (let r = headerCount; r < model.cells.length; r++) if (!headerFlags[r] && !rowHidden[r]) dataRows.push(r);
      const seenVariant = new Set();
      for (const ctl of model.controls || []) {
        if (ctl.row === templateRow || headerFlags[ctl.row] || rowHidden[ctl.row]) continue;
        const text = String(ctl.text || '').trim();
        const csig = sig(ctl);
        if (templateSigs.has(csig) || seenVariant.has(csig) || !ROW_ACTION_RE.test(text)) continue;
        seenVariant.add(csig);
        const withRows = (model.controls || []).filter(c => sig(c) === csig && !headerFlags[c.row] && !rowHidden[c.row]).map(c => c.row);
        const withoutRows = dataRows.filter(r => !withRows.includes(r));
        if (!withRows.length || !withoutRows.length) continue;
        const candCols = [];
        for (let c = 0; c < columnCount; c++) {
          const wv = withRows.map(r => String(model.cells[r]?.[c] ? cellText(model.cells[r][c]) : '').trim());
          if (!wv.length || new Set(wv).size !== 1) continue;
          const V = wv[0]; if (!V) continue;
          const ov = withoutRows.map(r => String(model.cells[r]?.[c] ? cellText(model.cells[r][c]) : '').trim());
          if (ov.every(x => x === V)) continue;
          candCols.push({ c, V, statusLike: /状态|status/i.test(String(rawNames[c] || '')) });
        }
        const pick = candCols.find(x => x.statusLike) || candCols[0];
        if (!pick) continue;
        const colVals = dataRows.map(r => String(model.cells[r]?.[pick.c] ? cellText(model.cells[r][pick.c]) : '').trim());
        const nextValue = colVals.find(v => v && v !== pick.V && v.startsWith('已') && v.includes(text)) || colVals.find(v => v && v !== pick.V && v.startsWith('已')) || '';
        if (!nextValue) continue;
        const node = ctl.domId ? state.nodesByDomId.get(String(ctl.domId)) : null;
        if (!node || !node.name) continue;
        // 唯一键列（用于 data-update 精确定位被点击的那一行）：某列在所有数据行里值都不同且非空；
        // 优先表头像订单号/编号/ID 的列。
        let keyColumnIndex = -1;
        try {
          const keyCands = [];
          for (let c = 0; c < columnCount; c++) {
            const vals = dataRows.map(r => String(model.cells[r]?.[c] ? cellText(model.cells[r][c]) : '').trim());
            if (vals.every(v => v) && new Set(vals).size === vals.length && dataRows.length > 1) {
              keyCands.push({ c, keyLike: /订单|单号|编号|号|id|no\.?|key/i.test(String(rawNames[c] || '')) });
            }
          }
          keyColumnIndex = (keyCands.find(x => x.keyLike) || keyCands[0] || { c: -1 }).c;
        } catch (e) {}
        model.jsRowControls = model.jsRowControls || [];
        model.jsRowControls.push({
          name: node.name, text, row: ctl.row, col: ctl.col, kind: ctl.kind, x: ctl.x, y: ctl.y, w: ctl.w, h: ctl.h,
          condColumnIndex: pick.c, condColumn: rawNames[pick.c] || displayNames[pick.c], condValue: pick.V, nextValue,
          targetCell: displayNames[pick.c] || rawNames[pick.c], keyColumnIndex,
        });
        handledVariantSigs.add(csig);
        if (process.env.ZEE_DEBUG) console.error('[dbg] row-control wired', model.name, text, 'cond', pick.c, pick.V, '->', nextValue, 'name', node.name);
      }
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] row-control scan failed', e && e.message); }
    const duplicateNodes = [];
    for (const ctl of model.controls || []) {
      if (headerFlags[ctl.row]) continue;
      if (rowHidden[ctl.row]) {
        if (ctl.onclick || ctl.onchange) warn(model, { kind: 'detail-row-control', message: `表格「${model.name}」隐藏明细行里的控件「${ctl.text || ctl.tag}」的行为未还原（隐藏行内容只在展开时显示）`, row: ctl.row, col: ctl.col, control: ctl.text || ctl.tag });
        continue;
      }
      const node = ctl.domId ? state.nodesByDomId.get(String(ctl.domId)) : null;
      if (!node) {
        warn(model, { kind: 'row-control-missing-node', message: `表格「${model.name}」第 ${ctl.row + 1} 行第 ${ctl.col + 1} 列的控件「${ctl.text || ctl.tag}」没有对应的可编辑元件，未纳入行模板`, row: ctl.row, col: ctl.col, control: ctl.text || ctl.tag });
        continue;
      }
      ctl.name = node.name;
      if (ctl.row !== templateRow) {
        if (!templateSigs.has(sig(ctl)) && !handledVariantSigs.has(sig(ctl))) warn(model, { kind: 'row-control-variant', message: `表格「${model.name}」第 ${ctl.row + 1} 行的控件「${ctl.text || ctl.tag}」在首行没有对应控件，未纳入行模板`, row: ctl.row, col: ctl.col, control: ctl.text || ctl.tag });
        else if (node.on) duplicateNodes.push(node);
        continue;
      }
      if (templateRow < 0) continue;
      const rowValues = rowValuesOf(ctl.row);
      const clickActions = Array.isArray(node.on?.click) ? node.on.click : null;
      let hasLinkAction = false;
      if (clickActions) {
        for (const action of clickActions) {
          if (!action || (action.type !== 'open-link' && action.type !== 'link')) continue;
          if (typeof action.url === 'string') action.url = templateUrl(action.url, rowValues);
          hasLinkAction = true;
        }
      }
      const navUrl = ctl.navigate || (ctl.href || '');
      if (navUrl && !hasLinkAction) {
        node.on ??= {};
        (node.on.click ??= []).push({ type: 'open-link', url: templateUrl(navUrl, rowValues), window: 'current' });
        hasLinkAction = true;
      }
      const interactiveKinds = new Set(['input', 'select', 'textarea', 'checkbox', 'radio']);
      if (interactiveKinds.has(ctl.kind)) {
        if (ctl.onchange) warn(model, { kind: 'row-control-event', message: `表格「${model.name}」第 ${ctl.row + 1} 行第 ${ctl.col + 1} 列的输入控件「${ctl.text || ctl.tag}」的 change/input 行为未还原（已保留为行模板内的独立控件）`, row: ctl.row, col: ctl.col, control: ctl.text || ctl.tag });
        continue;
      }
      // 行模板控件已有任何可点击动作（探针/静态采集生成的 show/hide/toggle 等）时，不再报「点击行为未还原」。
      const hasAnyClick = Array.isArray(node.on?.click) && node.on.click.length > 0;
      if (!hasLinkAction && !ctl.expand && !hasAnyClick) {
        const reason = ctl.onclick ? `onclick="${String(ctl.onclick).slice(0, 80)}" 超出静态可还原范围` : '没有可识别的链接/跳转目标';
        warn(model, { kind: 'row-control-action', message: `表格「${model.name}」第 ${ctl.row + 1} 行第 ${ctl.col + 1} 列的控件「${ctl.text || ctl.tag}」点击行为未还原（${reason}），已保留为行模板内的独立按钮/控件，需要手动补交互`, row: ctl.row, col: ctl.col, control: ctl.text || ctl.tag, tag: ctl.tag });
      }
    }
    for (const node of duplicateNodes) {
      // 同名模板控件只有一个实例；其余行同名控件被中继器删掉，清掉它们的交互避免悬空触发。
      delete node.on;
    }
    // 排序/筛选/分页控件：补节点名（native-repeater-table 生成 plan 交互用）。
    for (const [listName, list] of [['sortControls', model.sortControls], ['filterControls', model.filterControls], ['paginationControls', model.paginationControls]]) {
      for (const item of list || []) {
        if (item.name) continue; // 表格数据探针已按整棵树定位并写好节点名（表头/分页按钮常无 DOM id）
        const node = item.domId ? state.nodesByDomId.get(String(item.domId)) : null;
        if (node) item.name = node.name;
        else warn(model, { kind: `${listName}-missing-node`, message: `表格「${model.name}」的${listName === 'sortControls' ? '排序表头' : listName === 'filterControls' ? '筛选控件' : '分页控件'}「${item.text || item.label || item.columnHeader || ''}」没有对应的可编辑元件，未还原`, control: item.text || item.label || item.columnHeader || '' });
      }
    }
  }
}

/**
 * R7 动态页面预热：滚动到底再回顶。
 *
 * 为什么要有它：1440×900 视口只截首屏、extract 只读初始 DOM，
 * 长页面的下半截、IntersectionObserver 懒加载图片、滚动后才插入的区块会整块漏采。
 *
 * 做法（只滚动，不点击、不改内容）：
 *   1. 以 0.8 屏为步长多步滚到底（最多 60 步、内容高 8000px 上限）；
 *   2. 每一步等「资源请求数 + DOM 变更数」不再变化、且没有未完成图片 —— 自适应等待，
 *      单步最多 900ms（页面一直在动的就等满，不动的立刻继续，不再固定白等）；
 *   3. 回顶后再等一次稳定（最多 900ms），sticky/固定元素与首屏按顶部状态采集；
 *   4. 整个预热有 3s 总预算，超预算就停在当前位置，不会把带动画的长页拖住。
 *
 * 返回滚动统计（步数 / 内容高度 / 是否到底 / 资源数），失败不阻断转换。
 */
async function warmupDynamicPage(page, { viewport = null, budgetMs = 3000, timeoutMs = 90000 } = {}) {
  const vh = Math.max(320, Math.round(viewport?.height || 900));
  const started = Date.now();
  const script = `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const t0 = Date.now();
    const MAX_H = 8000;
    const BUDGET = ${Math.max(600, Number(budgetMs) || 3000)};
    const vh = ${vh};
    let mut = 0, mo = null;
    try {
      mo = new MutationObserver(ls => { mut += ls.length; });
      mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch (e) {}
    const net = () => { try { return performance.getEntriesByType('resource').length; } catch (e) { return 0; } };
    const imgsPending = () => {
      let n = 0;
      try { for (const im of document.images) { if (!im.complete || !im.naturalWidth) n++; } } catch (e) {}
      return n;
    };
    const contentH = () => Math.min(MAX_H, Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0,
      window.innerHeight || vh
    ));
    // 自适应稳定：网络计数、DOM 变更计数都不再变化，且没有未完成的图片
    const settle = async (maxMs) => {
      const end = Math.min(t0 + BUDGET, Date.now() + Math.max(120, maxMs));
      let lastNet = net(), lastMut = mut;
      while (Date.now() < end) {
        await sleep(100);
        const n = net(), m = mut;
        if (n === lastNet && m === lastMut && imgsPending() === 0) return true;
        lastNet = n; lastMut = m;
      }
      return false;
    };
    await settle(600);                    // 首屏先稳定（替代原先固定 900ms 的白等）
    // 预热期间一律瞬间滚动：页面若写了 html{scroll-behavior:smooth}，window.scrollTo(0,0)
    // 会变成动画，settle 只看网络/DOM 变更会立刻返回、采集就落在滚动途中（sticky/fixed
    // 被量到页面中段或底部）。这里临时把滚动行为改成 auto，滚完再恢复原内联样式。
    const rootEl = document.documentElement;
    const prevHtmlBehavior = rootEl ? rootEl.style.scrollBehavior : '';
    const prevBodyBehavior = document.body ? document.body.style.scrollBehavior : '';
    const forceScroll = (top) => {
      try { if (rootEl) rootEl.style.scrollBehavior = 'auto'; } catch (e) {}
      try { if (document.body) document.body.style.scrollBehavior = 'auto'; } catch (e) {}
      try { window.scrollTo({ top, left: 0, behavior: 'instant' }); } catch (e) { try { window.scrollTo(0, top); } catch (e2) {} }
      try { if (rootEl) rootEl.style.scrollBehavior = prevHtmlBehavior; } catch (e) {}
      try { if (document.body) document.body.style.scrollBehavior = prevBodyBehavior; } catch (e) {}
    };
    const atTopNow = () => (window.scrollX || 0) === 0 && (window.scrollY || 0) === 0;
    let y = 0, steps = 0;
    const MAX_STEPS = 60;
    while (steps < MAX_STEPS && Date.now() < t0 + BUDGET) {
      const h = contentH();
      if (y >= h - 2) break;
      y = Math.min(h, y + Math.max(200, Math.floor(vh * 0.8)));
      forceScroll(y);
      steps++;
      await sleep(60);
      await settle(900);
    }
    const atBottom = y >= contentH() - 2;
    // 回顶必须真正落地才算完成：smooth 动画不再依赖 settle（settle 并不观察滚动位置），
    // 直接轮询 scrollY 直到为 0；中途兜底再强制一次瞬间回顶。
    forceScroll(0);
    for (let i = 0; i < 20 && !atTopNow(); i++) {
      await sleep(50);
      if (i === 4) forceScroll(0);
    }
    forceScroll(0);
    await settle(900);
    try { mo && mo.disconnect(); } catch (e) {}
    return {
      steps,
      scrollHeight: contentH(),
      atBottom,
      mutations: mut,
      resources: net(),
      atTop: atTopNow(),
      elapsedMs: Date.now() - t0,
      budgetExhausted: Date.now() - t0 >= BUDGET,
    };
  })()`;
  try {
    const out = await page.evaluate(script, { timeoutMs: Math.min(20000, Math.max(8000, timeoutMs)) });
    return { ok: true, ...(out || {}), ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), ms: Date.now() - started };
  }
}

/**
 * R7 整页截图：采集完成后的视觉基准。
 * 视口高度按内容扩展到最长（上限 8000px），再用 captureBeyondViewport 截整页。
 * 固定的 8000px 上限：超过就截到 8000，避免一张截图几百 MB 把内存打爆。
 * 截完必须把视口还原成 1440×900，后面的 pageBg 处理仍按原视口算。
 */
async function captureFullPage(page, { viewport = null, pageH = 0, assetsDir = null, maxH = 20000 } = {}) {
  const started = Date.now();
  const w = Math.max(320, Math.round(viewport?.width || 1440));
  const vh = Math.max(320, Math.round(viewport?.height || 900));
  const dpr = Number(viewport?.dpr || 1);
  const h = Math.min(maxH, Math.max(vh, Math.round(Number(pageH) || 0)));
  const out = { ok: false, w, h };
  try {
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile: false });
    await new Promise(r => setTimeout(r, 140));
    const shot = await page.screenshot({ clip: { x: 0, y: 0, w, h, scale: 1 }, captureBeyondViewport: true });
    out.bytes = shot.length;
    if (assetsDir && shot && shot.length > 200) {
      mkdirSync(assetsDir, { recursive: true });
      const name = `fullpage-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.png`;
      const p = join(assetsDir, name);
      writeFileSync(p, shot);
      out.path = p;
      out.name = name;
    }
    out.ok = true;
  } catch (e) {
    out.error = String((e && e.message) || e);
  } finally {
    // 复原视口：后续 pageBg 截图仍在原视口下进行
    try {
      await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: vh, deviceScaleFactor: dpr, mobile: false });
    } catch (e) {}
  }
  out.ms = Date.now() - started;
  return out;
}

export async function importHtmlToRp1Spec(input, {
  viewport = null,
  cwd = null,
  assetsDir = (() => {
    try {
      const d = join(tmpdir(), 'zee-html-assets');
      mkdirSync(d, { recursive: true });
      return d;
    } catch { return null; }
  })(),
  name = null,
  domain = null,
  timeoutMs = 15000,
  fitCanvas = 'auto',
  beforeExtract = null,
  settleMs = 120,
  runScript = false,
  // R7：是否截整页视觉基准。多视图页只截第一视图（其余视图同尺寸整页图只增内存）
  captureFullPageShot = true,
  // 原生 Table 采集开关（仅 Axure 11 生效）：{tables:true}
  nativeWidgets = null,
  // R8 性能：调用方可以传一个已启动的浏览器复用（多视图/多页采集时省掉每次重开 Chromium）
  browser: sharedBrowser = null,
} = {}) {
  findChromeExecutable();
  const rawInput = String(input).trim();
  let server = null;
  let targetUrl = rawInput;
  let localHtmlPath = null;

  if (/^file:\/\//i.test(rawInput)) {
    localHtmlPath = fileURLToPath(rawInput);
  } else if (!/^https?:\/\//i.test(rawInput)) {
    const workDir = resolveWorkDir(cwd);
    localHtmlPath = isAbsolute(rawInput) ? resolve(rawInput) : resolve(workDir, rawInput);
  }

  if (localHtmlPath) {
    assertNotProtected(localHtmlPath);
    if (!existsSync(localHtmlPath)) {
      throw Object.assign(new Error(`HTML 文件不存在：${localHtmlPath}`), { code: 'E_HTML_INPUT_NOT_FOUND' });
    }
    server = startLocalHtmlServer(dirname(localHtmlPath));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    targetUrl = pathToFileURL(localHtmlPath).href;
  }

  let effectiveDomain = domain === 'mobile' || domain === 'web'
    ? domain
    : ((viewport?.width && viewport.width <= 520) ? 'mobile' : 'web');
  const vp = {
    width: Math.min(3840, Math.max(320, Math.round(viewport?.width ?? (effectiveDomain === 'mobile' ? 402 : 1280)))),
    height: Math.min(2160, Math.max(320, Math.round(viewport?.height ?? (effectiveDomain === 'mobile' ? 874 : 900)))),
    dpr: viewport?.dpr ?? 1,
  };

  let browser = sharedBrowser || null;
  // 自己启动的浏览器才自己关；外部复用的由调用方统一关闭
  const ownsBrowser = !sharedBrowser;
  let page = null;
  // R8 性能诊断：ZEE_DEBUG=1 时打印每段耗时，定位慢在哪一段（默认零开销、不输出）
  const _t = { start: Date.now() };
  const _mark = k => { if (process.env.ZEE_DEBUG) _t[k] = Date.now(); };
  try {
    if (!browser) browser = await launchChrome({ headless: true, width: vp.width, height: vp.height, dpr: vp.dpr });
    page = await browser.openPage('about:blank');
    _mark('launch');
    await page.send('Emulation.setScriptExecutionDisabled', { value: !runScript });
    // 图表 canvas 录制：页面脚本运行前 hook 2D 绘制调用（clearRect 开新批次，fillRect/fillText 记录），
    // 供 canvas 图表转成可编辑形状时补上数值/刻度/品类标签（readPixels 只认柱体，文字要另采）。
    try {
      const hookSrc = `(() => {
        if (window.__ziCanvasHook) return; window.__ziCanvasHook = 1;
        const list = window.__ZI_CANVAS_DRAWS__ = [];
        const P = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype; if (!P) return;
        const getRec = c => { let r = list.find(x => x.canvas === c); if (!r) { r = { canvas: c, ops: [] }; list.push(r); } return r; };
        const wrap = (name, fn) => { const o = P[name]; if (typeof o !== 'function') return; P[name] = function () { try { fn(this, arguments); } catch (e) {} return o.apply(this, arguments); }; };
        wrap('clearRect', (ctx) => { const r = list.find(x => x.canvas === ctx.canvas); if (r) r.ops.length = 0; });
        wrap('fillRect', (ctx, a) => { getRec(ctx.canvas).ops.push({ op: 'fillRect', x: +a[0], y: +a[1], w: +a[2], h: +a[3], fill: String(ctx.fillStyle) }); });
        wrap('fillText', (ctx, a) => { let tw = 0; try { tw = ctx.measureText(String(a[0])).width; } catch (e) {} getRec(ctx.canvas).ops.push({ op: 'fillText', text: String(a[0]), x: +a[1], y: +a[2], fill: String(ctx.fillStyle), font: String(ctx.font), align: String(ctx.textAlign || 'start'), baseline: String(ctx.textBaseline || 'alphabetic'), tw }); });
      })();`;
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: hookSrc });
    } catch (e) {}
    await page.navigate(targetUrl, timeoutMs);
    await page.send('Emulation.setScriptExecutionDisabled', { value: false });
    _mark('nav');
    await page.evaluate('document.fonts ? document.fonts.ready.catch(() => {}) : Promise.resolve()');
    // 首屏不再固定白等 900ms：先给最多 150ms 让布局落地，紧随其后的滚动预热会用
    // 自适应 settle（网络/DOM 稳定就继续，页面一直在动才等满，总预算 3s）把首屏与
    // 视图切换后的内容补稳 —— 固定 900ms 是纯白等，实际 150~600ms 就稳定了。
    await new Promise(r => setTimeout(r, Math.min(settleMs, 150)));
    if (beforeExtract) {
      try { await page.evaluate(beforeExtract, timeoutMs); } catch (e) { /* 预处理失败不阻断 */ }
      await new Promise(r => setTimeout(r, Math.min(settleMs, 150)));
    }
    _mark('preBefore');
    // R7：滚动到底再回顶（多步 + 自适应等待，上限 3s），懒加载/滚动后出现的内容进入 DOM
    const dynamic = await warmupDynamicPage(page, { viewport: vp, budgetMs: 3000, timeoutMs });
    _mark('warmup');
    if (process.env.ZEE_DEBUG) console.error('[dbg] warmup', JSON.stringify(dynamic));
    // 实验开关从 Node 环境透到页面（浏览器里没有 process）
    if (process.env.SVG_VECTOR !== '0') {
      await page.evaluate('window.__SVG_VECTOR__ = true').catch(() => {});
    }
    // 图标矢量化是独立开关（默认关）：只把单色/少色小图标转 VectorShape，
    // 复杂/多色 SVG 仍走 dataURL 贴图；关着时产物必须与改动前完全一致。
    if (process.env.ICON_VECTOR === '1') {
      await page.evaluate('window.__ICON_VECTOR__ = true').catch(() => {});
    }
    // 原生 Table 模型采集开关：与页面提取同一次 evaluate 完成
    if (nativeWidgets?.tables || nativeWidgets?.repeaters || nativeWidgets?.detectOnly) await page.evaluate('window.__ZI_NATIVE_TABLES__ = true').catch(() => {});
    // modals 开关（默认开，仅 11）：采集端在 aria 弹窗之外补「隐藏容器识别 / 遮罩点击 / data-dismiss 关闭」。
    // 关着时不设这个页面变量，采集结果与改动前逐字段一致。
    if (nativeWidgets?.modals) await page.evaluate('window.__ZI_MODALS__ = true').catch(() => {});
    // 表单校验 / 弹窗复位（M4b，仅 11 且开关打开）：关着时采集结果与改动前逐字段一致（9 产物不变）
    if (nativeWidgets?.forms) await page.evaluate('window.__ZI_FORMS__ = true').catch(() => {});
    if (process.env.ZEE_PROBE_LEGACY_WAIT) await page.evaluate('window.__ZI_PROBE_LEGACY_WAIT__ = true').catch(() => {});
    let extracted = await page.evaluate(`(${extractInBrowserDom.toString()})()`, { timeoutMs });
    _mark('extract');
    if (process.env.ZEE_DEBUG) console.error('[dbg] canvasTotal=', extracted?.canvasTotal, 'canvasSeen=', extracted?.canvasSeen, 'nodeCount=', extracted?.root ? 'has-root' : 'no-root');
    if (!extracted || !extracted.root) {
      throw Object.assign(new Error('这个页面里没有提取到可见元素。常见原因：页面内容是脚本运行时才生成的、整个页面套在一个 iframe 里，或者文件本身几乎是空的。换一个有实际内容的 HTML 再试。'), { code: 'E_HTML_EXTRACT_EMPTY' });
    }
    // R7：采集完成后截整页作为视觉基准（窗口高度按内容扩展到最长，上限 8000px）
    const fullPageShot = captureFullPageShot ? await captureFullPage(page, {
      viewport: vp,
      pageH: Math.max(Number(extracted.pageH) || 0, Number(dynamic?.scrollHeight) || 0),
      assetsDir,
      maxH: 8000,
    }) : null;
    _mark('shot');
    if (process.env.ZEE_DEBUG) console.error('[dbg] fullpage', fullPageShot ? (fullPageShot.ok + ' ' + fullPageShot.w + 'x' + fullPageShot.h) : 'skipped', (fullPageShot && (fullPageShot.bytes || fullPageShot.error)) || '');
    // 能力 2 第一步：JS 驱动的表格（排序/筛选/分页由脚本实现，控件没有 data-* 标记）：
    // 在真实页面上把分页翻一遍、表头点一遍、筛选选项切一遍，采全数据行与控件语义（见 probeTableData）。
    // 页面状态由探针自行还原；只在 11 版原生表格/中继器开着时做。
    let tableHarvest = null;
    if (runScript && (nativeWidgets?.tables || nativeWidgets?.repeaters) && process.env.ZEE_TABLE_HARVEST !== '0') {
      try {
        tableHarvest = await page.evaluate(`(${probeTableData.toString()})()`, { timeoutMs: Math.max(8000, timeoutMs) });
        if (process.env.ZEE_DEBUG) console.error('[dbg] table harvest', JSON.stringify(tableHarvest && tableHarvest.tables ? tableHarvest.tables.map(t => ({ ok: t.ok, rows: (t.rows || []).length, pageSize: t.pageSize, pagers: (t.pagers || []).length, sorts: t.sorts, filters: t.filters && t.filters.map(f => ({ colIndex: f.colIndex, clearIndex: f.clearIndex, options: (f.options || []).map(o => o.text) })), det: t.details && { fields: t.details.fields.length, rows: t.details.rows, captured: t.details.captured, fails: t.details.fails, sample: t.details.fields.slice(0, 24).map(f => [f.domId, String(f.values[0] || '').slice(0, 12), String(f.values[13] || '').slice(0, 12), new Set(f.values).size]) }, notes: t.notes })) : tableHarvest));
        const dirty = !!(tableHarvest && (tableHarvest.tables || []).some(t => (t.notes || []).includes('sort-restore-mismatch')));
        if (dirty) {
          // 排序没还原：重载页面回到干净的初始态，避免浮层探针与后续采集读到错状态。
          await page.navigate(localHtmlPath ? pathToFileURL(localHtmlPath).href : String(extracted.url || ''), timeoutMs).catch(() => {});
          await page.waitForFunction('document.readyState === "complete"', { timeoutMs: 8000 }).catch(() => {});
          // 这里的作用域（importHtmlToRp1Spec）没有 sleep 辅助函数：写 await sleep(500) 会抛
          // "sleep is not defined"，被外层 catch 吞掉 → 整份 tableHarvest（排序/分页/逐行详情）丢失（b2 盲测）
          await new Promise(r => setTimeout(r, 500));
        }
      } catch (e) {
        if (process.env.ZEE_DEBUG) console.error('[dbg] table harvest failed:', (e && e.message) || e);
      }
    }
    // R11：动态浮层探测（右键菜单 / 点击后才懒渲染的弹窗）。
    // 第一次采集已把「初始可见」的页面存好（整页基准截图也在上面截完），这里用真实点击/右键
    // 事件把浮层打开、等 Chart.js 等内容渲染稳定，再采一次包含浮层内容的树；浮层由探测记录的
    // 交互在 Axure 里默认隐藏、点击后再显示。探测不到就完全沿用第一次的产物，不影响既有页面。
    let overlayProbe = null;
    if (runScript && process.env.ZEE_DYNAMIC_OVERLAYS !== '0') {
      try {
        const pr = await page.evaluate(`(${probeDynamicOverlays.toString()})()`, { timeoutMs: Math.max(4000, timeoutMs) });
        if (pr && Array.isArray(pr.interactions) && pr.interactions.length) {
          // 浮层的 DOM 语义线索（aria-label/标题/role/class）随每条探针交互带过去，供折动态面板时命名
          if (pr.meta) for (const ix of pr.interactions) ix.meta = pr.meta;
          overlayProbe = pr;
          if (process.env.ZEE_DEBUG) console.error('[dbg] overlay probe', JSON.stringify({ n: pr.interactions.length, prepared: pr.prepared, dirty: pr.dirty, notes: pr.notes }));
          if (!pr.sideEffect && !pr.dirty) {
            // 探针在原页上补过 id 的按钮/文本（如 u2 状态切换组）需要一次二次采集才能落进可编辑树；
            // 页面状态已被探针复原（!dirty）或已准备（prepared）都可以安全重采。
            // 探针点击/聚焦后可能残留 activeElement（如 tabindex=0 的 ? 图标带 :focus .tipbox{display:block}），
            // 直接二次采集会把原本隐藏的 tooltip 文本并进图标。采集前主动失焦。
            await page.evaluate('(() => { const ae = document.activeElement; if (ae && ae.blur) ae.blur(); return 1; })()', { timeoutMs: 4000 }).catch(() => {});
            const rich = await page.evaluate(`(${extractInBrowserDom.toString()})()`, { timeoutMs });
            if (rich && rich.root) {
              rich.interactions = [...(rich.interactions || []), ...pr.interactions];
              extracted = rich;
            } else if (process.env.ZEE_DEBUG) console.error('[dbg] rich extract empty');
          } else if (pr.sideEffect) {
            // 确认类关闭带页面副作用（u10 确认退出：昵称变「未登录」）：不二次采集，避免把副作用状态采进产物；
            // 把探针交互并入初始产物（弹窗隐藏内容已在第二轮入稿，节点/目标可解析）。
            extracted.interactions = [...(extracted.interactions || []), ...pr.interactions];
          } else {
            // 探针只发现了可点击显隐（如行内 toggle），没有留下可二次采集的准备态：
            // 不重新采集（保持原页初始布局），只把探针交互并入第一次采集的树。
            extracted.interactions = [...(extracted.interactions || []), ...pr.interactions];
          }
        }
      } catch (e) {
        if (process.env.ZEE_DEBUG) console.error('[dbg] overlay probe failed:', (e && e.message) || e);
      }
    }
    const _phases = () => ({
      launch: _t.launch - _t.start,
      nav: _t.nav - _t.launch,
      preBefore: _t.preBefore - _t.nav,
      warmup: _t.warmup - _t.preBefore,
      extract: _t.extract - _t.warmup,
      shot: _t.shot - _t.extract,
      bg: (_t.bgDone || 0) ? _t.bgDone - _t.shot : 0,
      dsl: (_t.dslDone || 0) ? _t.dslDone - (_t.bgDone || _t.shot) : 0,
      total: (_t.dslDone || _t.shot) - _t.start,
    });

    // 能力 2 最后一块：列表筛选探测（chip 组点击 → 卡片可见性矩阵）。逐 chip 点击并还原；
    // 为 chip 与卡片补 id 后重采一次树，让「筛选计划」与转换树节点对上。
    let filterProbe = null;
    if (runScript && extracted && extracted.root) {
      try {
        const fp = await page.evaluate(`(${probeFilterGroups.toString()})()`, { timeoutMs: Math.max(4000, timeoutMs) });
        if (fp && fp.ok && Array.isArray(fp.groups) && fp.groups.length && Array.isArray(fp.cards) && fp.cards.length) {
          await page.evaluate('(() => { const ae = document.activeElement; if (ae && ae.blur) ae.blur(); return 1; })()', { timeoutMs: 4000 }).catch(() => {});
          const rich3 = await page.evaluate(`(${extractInBrowserDom.toString()})()`, { timeoutMs });
          if (rich3 && rich3.root) {
            const extra = (extracted.interactions || []).filter(ix => ix && /^probe-/.test(ix.kind || ''));
            rich3.interactions = [...(rich3.interactions || []), ...extra];
            extracted = rich3;
            filterProbe = fp;
          }
        }
        if (process.env.ZEE_DEBUG) console.error('[dbg] filter probe', JSON.stringify({ ok: !!(fp && fp.ok), groups: (fp && fp.groups || []).length, cards: (fp && fp.cards || []).length }));
      } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] filter probe failed:', (e && e.message) || e); }
    }

    // 页面级渐变/背景图 → 单独截一张纯背景垫底（先隐藏 body 子元素），视觉接近 100%
    if (assetsDir && extracted.pageBg && (extracted.pageBg.hasGradient || extracted.pageBg.hasImage)) {
      try {
        const bgPath = String((extracted.pageBg && extracted.pageBg.path) || '').replace(/'/g, "\\'");
        await page.evaluate(`(() => {
          window.__zbg = [];
          const hide = (el) => { window.__zbg.push([el, el.style.visibility]); el.style.visibility = 'hidden'; };
          let keep = null;
          if ('${bgPath}') { try { keep = document.querySelector('${bgPath}'); } catch (e) { keep = null; } }
          if (keep) {
            // 只隐藏背景容器的子孙，保留容器本身的背景
            [...keep.children].forEach(ch => { if (!/^(SCRIPT|STYLE|LINK|META)$/.test(ch.tagName)) hide(ch); });
            let cur = keep.parentElement;
            while (cur && cur !== document.body) {
              [...cur.children].forEach(ch => { if (ch !== keep && !/^(SCRIPT|STYLE|LINK|META)$/.test(ch.tagName)) hide(ch); });
              cur = cur.parentElement;
            }
            [...document.body.children].forEach(ch => {
              if (ch === keep || ch.contains(keep) || /^(SCRIPT|STYLE|LINK|META)$/.test(ch.tagName)) return;
              hide(ch);
            });
          } else {
            for (const ch of document.body.children) { if (/^(SCRIPT|STYLE|LINK|META)$/.test(ch.tagName)) continue; hide(ch); }
          }
          return 1;
        })()`, { timeoutMs: 8000 });
        await new Promise(r => setTimeout(r, 350));
        const bw = Math.max(320, Math.round(extracted.pageW || vp.width));
        const bh = Math.max(240, Math.round(extracted.pageH || vp.height));
        const shot = await page.screenshot({ clip: { x: 0, y: 0, w: bw, h: bh, scale: 1 } });
        await page.evaluate(`(() => { for (const it of (window.__zbg || [])) { try { it[0].style.visibility = it[1]; } catch (e) {} } return 1; })()`, { timeoutMs: 8000 });
        if (shot && shot.length > 2000) {
          extracted.root.children = extracted.root.children || [];
          extracted.root.children.unshift({
            kind: 'image',
            dataUrl: 'data:image/png;base64,' + shot.toString('base64'),
            alt: 'PAGE_BG',
            absX: extracted.root.absX, absY: extracted.root.absY,
            w: extracted.root.w, h: extracted.root.h,
          });
          if (process.env.ZEE_DEBUG) console.error('[dbg] page background captured', shot.length, 'B');
        }
      } catch (e) {
        if (process.env.ZEE_DEBUG) console.error('[dbg] bg capture failed:', e.message);
      }
    }
    _t.bgDone = Date.now();

    const state = {
      rootRef: extracted.root,
      seq: 0,
      vectorImporter: (await import('../studio/vector-paths.mjs')).parseSvgPathD,
      vectorFlattener: (await import('../studio/vector-paths.mjs')).flattenSubpath,
      // R2v：描边轮廓化。Axure 的 VectorShape 没有「开放路径描边」语义，
      // 网格线/折线必须先变成有宽度的填充多边形（虚线按 dash 切段）。
      strokeOutliner: (await import('../studio/vector-paths.mjs')).outlineStrokeSubpaths,
      usedIds: new Set(['root']),
      assetsDir,
      savedAssets: [],
      nodeCount: 0,
      formControlCount: 0,
      imageCount: 0,
      svgCount: 0,
      nodesByDomId: new Map(),
      // panels 开关：父容器索引，用于把一组标签页内容折叠进同一个动态面板
      parentOf: new Map(),
      // R4：交互涉及的 DOM id（触发 + 目标），用于阻止「单子容器塌陷」把它们合并掉
      interactionIds: new Set(),
      bgHistogram: new Map(),
      textHistogram: new Map(),
      filterPlans: filterProbe,
      // 源页是否有 Escape keydown 监听（u1 规则弹窗/u4 详情/u5 浮层/u10 确认弹层）：有则给折叠浮层补页面级 Esc 关闭
      sourceHasEsc: (() => { try { const src = localHtmlPath ? readFileSync(localHtmlPath, 'utf8') : rawInput; return /keydown/i.test(src) && /['"`]Escape['"`]/.test(src); } catch { return false; } })(),
    };
    // R4：记录交互涉及的 DOM id，normalize 的单子容器塌陷要跳过它们
    for (const ix of [...(extracted.interactions || [])]) {
      for (const id of [ix.triggerId, ...(ix.targetIds || []), ...(ix.otherTargetIds || []), ...(ix.groupButtonIds || []), ...(ix.hideTargetIds || [])]) {
        if (id) state.interactionIds.add(String(id));
      }
    }
    const bounds = extracted.contentBounds;
    const narrow = bounds && bounds.right - bounds.x <= vp.width * 0.75;
    const cropContent = bounds && (fitCanvas === 'content' || (fitCanvas === 'auto' && narrow));
    if (cropContent) {
      // 画布保留内容在源页视口里的偏移（body padding / 居中留白）：根节点原点是 bounds 左上角，
      // 画布宽高取到 bounds 右下角（见 normalizeImportedTree 不再把 root 强制归零）。
      // 旧实现把根挪到 (0,0) 且画布只取内容包围盒：官方渲染里内容整体左上偏移（visual-gradient 差 28px）。
      const contentW = Math.max(32, Math.round(bounds.right - bounds.x));
      Object.assign(extracted.root, { absX: Math.round(bounds.x), absY: Math.round(bounds.y),
        w: Math.max(32, Math.round(bounds.right)), h: Math.max(32, Math.round(bounds.bottom)) });
      if (!domain && contentW <= 520) effectiveDomain = 'mobile';
    }
    const rootNode = normalizeImportedTree(extracted.root, 0, 0, state);
    rootNode.id = 'root';
    if (!cropContent) {
      rootNode.w = Math.max(rootNode.w, Math.min(3840, extracted.pageW || vp.width));
      rootNode.h = fitCanvas === 'auto' && bounds
        ? Math.max(320, Math.min(20000, Math.ceil(bounds.bottom)))
        : Math.max(rootNode.h, Math.min(20000, extracted.pageH || vp.height));
    }
    const behaviorReport = importHtmlBehaviors(extracted.behaviors, state, localHtmlPath ? pathToFileURL(localHtmlPath).href : extracted.url);
    // R4：细节/标签页/弹窗/悬停菜单 → 显式 Axure 交互（与上面的 DOM 行为接管互不覆盖）
    // 动态浮层的右键/点击动作的触发点可能是页面根容器（document 级监听）
    state.rootNode = rootNode;
    const interactionReport = applyImportedInteractions(extracted.interactions, state,
      { panels: !!(nativeWidgets && nativeWidgets.panels), modals: !!(nativeWidgets && nativeWidgets.modals) });
    // 能力 3：显隐让位/复位（垂直流重排）——给 show/hide 追加下方重叠节点的 move 动作
    try {
      const _moved = applyFlowReflow(state.rootNode);
      if (process.env.ZEE_DEBUG && _moved) console.error('[dbg] flow reflow moves', _moved);
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] flow reflow failed', e && e.message); }
    // 能力 2：列表筛选（u7 城市/类型）——在让位之后生成，交互自带 move 重排，不受垂直让位影响
    try {
      const _filtered = applyFilterPlans(state.filterPlans, state);
      if (process.env.ZEE_DEBUG && _filtered) console.error('[dbg] filter plans applied', _filtered, 'vars', Object.keys(state.variables || {}).join(','));
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] filter plans failed:', e && e.message); }
    // 能力 2：u5 表单合法提交 → 新增卡片（模板卡）
    try {
      const _added = applyFormAdd(state);
      if (process.env.ZEE_DEBUG && _added) console.error('[dbg] form add applied');
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] form add failed:', e && e.message); }
    // u10：开关与底部 Tab 的选中视觉（副本盖章 + toast）
    try {
      const _vt = applyVisualToggles(state);
      if (process.env.ZEE_DEBUG && _vt) console.error('[dbg] visual toggles applied', _vt);
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] visual toggles failed:', e && e.message); }
    // u1 成功提示的动态文案（尾号/日期/人数/姓名）
    try {
      const _st = applySuccessText(state);
      if (process.env.ZEE_DEBUG && _st) console.error('[dbg] success text applied');
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] success text failed:', e && e.message); }
    // u2 定价页「月付/年付」切换按钮的选中高亮（副本盖章）
    try {
      if (applyBillingToggle(state)) { if (process.env.ZEE_DEBUG) console.error('[dbg] billing toggle applied'); }
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] billing toggle failed:', e && e.message); }
    // 能力 5：语义命名后处理（泛型名继承最近具名祖先）
    try {
      const _nm = applySemanticNames(state);
      if (process.env.ZEE_DEBUG && _nm) console.error('[dbg] semantic names:', _nm);
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] semantic names failed:', e && e.message); }
    // [test] pin 注入钩子：ZEE_PIN_TEST=panelId,h,v,hm,vm —— 仅用于验证 pin 链路（rp1→plan→createPanel→导出）
    if (process.env.ZEE_PIN_TEST) {
      try {
        const [pid0, h0, v0, hm0, vm0] = String(process.env.ZEE_PIN_TEST).split(',');
        const hit = [];
        (function w(nd) { if (!nd || typeof nd !== 'object') return; if (Array.isArray(nd)) { nd.forEach(w); return; } if (nd.type === 'dynamic-panel' && String(nd.id) === pid0) hit.push(nd); for (const c of (nd.children || [])) w(c); for (const st of (nd.states || [])) w(st && st.root); })(state.rootNode);
        for (const nd of hit) nd.browserPin = { h: Number(h0) || 0, v: Number(v0) || 0, hm: Number(hm0) || 0, vm: Number(vm0) || 0 };
        console.error('[dbg] pin test injected', hit.length, pid0);
      } catch (e) { console.error('[dbg] pin test failed', e && e.message); }
    }
    // 能力 5：源页 position:fixed → 包单态 DynamicPanel + browserPin（固定到浏览器）
    try {
      const _fx = applyFixedPanels(state);
      if (process.env.ZEE_DEBUG && _fx) console.error('[dbg] fixed panels wrapped', _fx);
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] fixed panels failed:', e && e.message); }
    // 面板内关闭/取消按钮的 hide 兜底（pin 包装后缺失）
    try {
      const _pc = applyPanelCloseButtons(state);
      if (process.env.ZEE_DEBUG && _pc) console.error('[dbg] panel close buttons added', _pc);
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] panel close failed:', e && e.message); }
    // R-02：多个弹窗合并成「一个动态面板 + 多状态」；打开切状态并置顶、关闭隐藏并置底
    try {
      const _mm = applyModalMerging(state);
      if (process.env.ZEE_DEBUG && _mm) console.error('[dbg] modal panels merged', _mm);
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] modal merge failed:', e && e.stack ? e.stack : e); }
    // R-03：列表项整组显隐折叠（u7 筛选逐子控件 show/hide → 卡片面板 1 条）
    try {
      const _vg = applyVisibilityGroups(state);
      if (process.env.ZEE_DEBUG && _vg) console.error('[dbg] visibility groups folded', _vg);
    } catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] visibility groups failed:', e && e.stack ? e.stack : e); }
    if (!(nativeWidgets && nativeWidgets.detectOnly)) {
      try { annotateNativeTableModels(extracted.nativeTables, state, tableHarvest); }
      catch (e) { if (process.env.ZEE_DEBUG) console.error('[dbg] annotate native tables failed:', e && e.message); }
    }
    rootNode.fill = rootNode.fill || extracted.bodyFill || '#FFFFFF';

    const topSolidColor = map => [...map.entries()].find(([c]) => /^#[0-9A-Fa-f]{6}$/.test(c))?.[0];
    const palette = {
      bg: rgbToHex(extracted.bodyFill) || '#F8FAFC',
      surface: '#FFFFFF',
      'surface-2': '#F1F5F9',
      border: '#CBD5E1',
      text: topSolidColor(state.textHistogram) || '#0F172A',
      muted: '#64748B',
      brand: topSolidColor(state.bgHistogram) || '#2563EB',
    };

    const pageW = rootNode.w;
    const pageH = rootNode.h;
    const spec = {
      language: 'rp/1',
      target: 9,
      ...(state.variables && Object.keys(state.variables).length ? { variables: state.variables } : {}),
      name: safeName(name || extracted.title || 'HTML 导入原型'),
      domain: effectiveDomain,
      theme: effectiveDomain === 'mobile' ? 'mobile-hifi' : 'enterprise-light',
      palette,
      pages: [
        {
          id: 'page_1',
          name: safeName(extracted.title || 'Page 1', 60),
          canvas: { w: pageW, h: pageH },
          ...(state.pageOn ? { on: state.pageOn } : {}),
          root: rootNode,
        },
      ],
    };

    // 页面原文里的 ${...} 是字面量（教程/代码块常见），不能被 RP/1 当成模板表达式求值：
    // 写进 .rp1 前统一转义成 \${...}（id/name 是身份标识，保持原样）。
    // 真实 RP/1 源里手写的 ${...} 表达式不经过这里，行为不变。
    const escapeTemplateLiterals = (val, key) => {
      if (typeof val === 'string') {
        if (key === 'id' || key === 'name') return val;
        return val.replace(/(^|[^\\])\$\{/g, '$1\\${');
      }
      if (Array.isArray(val)) return val.map((v) => escapeTemplateLiterals(v));
      if (val && typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val)) out[k] = escapeTemplateLiterals(v, k);
        return out;
      }
      return val;
    };
    const _tDsl = Date.now();
    const dslProc = spawnPythonSync(['-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from rp_dsl import spec_to_dsl
sys.stdout.write(spec_to_dsl(json.loads(sys.stdin.read())))
`, SCRIPTS_DIR], {
      input: JSON.stringify(escapeTemplateLiterals(spec)),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    _t.dslDone = Date.now();
    if (process.env.ZEE_DEBUG) console.error('[dbg] phases', JSON.stringify(_phases()));
    if (dslProc.status !== 0) {
      throw Object.assign(new Error(`HTML 转 RP/1 源码失败：${dslProc.stderr || dslProc.stdout || dslProc.error?.message}`), { code: 'E_HTML_TO_RP1' });
    }

    // M4a 语义布局：数量摘要进 rp1 顶部注释（产物说明），未覆盖区域进 summary（上层汇总为 warning）
    const _semCount = { card: 0, list: 0, nav: 0 };
    try {
      const walkSem = (n) => {
        if (!n) return;
        const nm = String(n.name || '');
        if (nm.startsWith('卡片-')) _semCount.card++;
        else if (nm.startsWith('列表-')) _semCount.list++;
        else if (nm.startsWith('导航-')) _semCount.nav++;
        for (const ch of n.children || []) walkSem(ch);
      };
      walkSem(rootNode);
    } catch (e) {}
    const _layoutUncovered = Array.isArray(extracted.layoutUncovered) ? extracted.layoutUncovered : [];
    const _layoutNote = `# 语义布局：卡片 ${_semCount.card} 组 / 列表 ${_semCount.list} 组 / 导航 ${_semCount.nav} 组；`
      + `未覆盖区域 ${_layoutUncovered.length} 处（仍为绝对定位/未语义化，改宽/改文案不会自动重排）。`;

    return {
      spec,
      nativeModels: { tables: Array.isArray(extracted.nativeTables) ? extracted.nativeTables : [] },
      nativeTableSkipped: Array.isArray(extracted.nativeTableSkipped) ? extracted.nativeTableSkipped : [],
      rp1Text: `# HTML 行为接管：发现 ${behaviorReport.detected}，转换 ${behaviorReport.converted}，未转换 ${behaviorReport.dropped}。\n${_layoutNote}\n${dslProc.stdout}`,
      assets: state.savedAssets,
      summary: {
        behaviorReport, interactionReport, interactionsSkipped: extracted.interactionsSkipped || [], fitCanvas,
        nativeTableInteractive: (Array.isArray(extracted.nativeTables) ? extracted.nativeTables : []).filter(t => t && t.interactive).length,
        formModalWarnings: Array.isArray(interactionReport.warnings) ? interactionReport.warnings : [],
        semanticWidgets: Array.isArray(extracted.semanticWidgets) ? extracted.semanticWidgets : [],
        layoutUncovered: _layoutUncovered,
        url: localHtmlPath ? basename(localHtmlPath) : targetUrl,
        title: extracted.title || null,
        pageW,
        pageH,
        // R7：滚动预热统计（步数/内容高度/是否到底）与整页截图基准（路径/尺寸）
        dynamic,
        fullPageShot,
        // R11：动态浮层探测结果（是否跑到、准备了哪些容器、记录了几条动作）
        dynamicOverlays: overlayProbe ? {
          ran: !!overlayProbe.ran, prepared: !!overlayProbe.prepared, dirty: !!overlayProbe.dirty,
          contextTargetId: overlayProbe.contextTargetId || null,
          containers: overlayProbe.containers || [],
          interactions: (overlayProbe.interactions || []).length,
          panels: (interactionReport.items || []).filter(it => it && (it.kind === 'probe-panel' || it.kind === 'probe-panel-skipped')),
          notes: overlayProbe.notes || [],
        } : null,
        nodeCount: state.nodeCount,
        hiddenBlocks: Array.isArray(extracted.hiddenBlocks) ? extracted.hiddenBlocks : [],
        hiddenIncluded: Array.isArray(extracted.hiddenIncluded) ? extracted.hiddenIncluded : [],
        hiddenPlaceholders: Array.isArray(extracted.hiddenPlaceholders) ? extracted.hiddenPlaceholders : [],
        fixedBlocks: Array.isArray(extracted.fixedBlocks) ? extracted.fixedBlocks : [],
        clippedBlocks: Array.isArray(extracted.clippedBlocks) ? extracted.clippedBlocks : [],
        expandedScrolls: Array.isArray(extracted.expandedScrolls) ? extracted.expandedScrolls : [],
        nativeTableSkipped: Array.isArray(extracted.nativeTableSkipped) ? extracted.nativeTableSkipped : [],
        styleFallbacks: Array.isArray(extracted.styleFallbacks) ? extracted.styleFallbacks : [],
        styleFallbackCounts: extracted.styleFallbackCounts && typeof extracted.styleFallbackCounts === 'object' ? extracted.styleFallbackCounts : {},
        formControlCount: state.formControlCount,
        imageCount: state.imageCount,
        svgCount: state.svgCount,
      },
    };
  } finally {
    // 复用外部浏览器时只关自己这一页，不关整个浏览器
    try { if (page && !ownsBrowser) await page.close(); } catch {}
    if (ownsBrowser) { try { await browser?.close(); } catch {} }
    try { server?.close(); server?.closeAllConnections?.(); } catch {}
  }
}

#!/usr/bin/env node
// 裁页入画 · M0「按操作还原」全流程 UI 回归（只新增本脚本，不改产品代码）
//
// 用法：
//   "/Applications/裁页入画.app/Contents/Resources/bin/node" proto-studio/scripts/ui-m0-flow-e2e.mjs
//   （或在已有 Node 20+ 的环境：node proto-studio/scripts/ui-m0-flow-e2e.mjs）
//
// ⚠ 仅隔离实例：脚本自己 freePort()、mkdtemp 创建临时 PROTO_DATA / PROTO_OUT、随机 PROTO_API_TOKEN、
//    关掉 usage 上报（PROTO_USAGE_TEST=1，指向 127.0.0.1:1），spawn 自己的 server.mjs；绝不连接 7788 正式实例，
//    不读写正式数据目录 / 配置 / 历史。测试结束关闭浏览器、杀 server、删除临时目录，并按 0/1 退出。
//
// 覆盖流程（1440x1000 视口）：
//   1. 进入「HTML 转原型」→ 点「按操作还原」→ DataTransfer 填 #m0FileIn 上传固定 fixture interact-tabs.html
//   2. 等扫描出画面 → 选至少 1 个画面 + 勾选 layCollection / layFlat（存在时）→ 点 #sceneView [data-r="go"]
//   3. 等结果视图 #m0Res 显示且 #m0ArtBar .m0-art 至少一个 done；检查步骤 / 卡片数 / 底部生成按钮在视口内
//   4. 结果页交互：网页 / 结果图 / 对照、页码、切产物、缩放−与复位、重置确认后取消、全屏 Esc 退出、
//      侧栏收起 / 展开并测量两栏变宽与 iframe 舞台贴合（尽量贴合 #m0SlotPh）
//   5. 收集 Runtime.exceptionThrown 与 console error，汇总 PASS/FAIL/SKIP，有 FAIL 时退出码 1
// 输出：每条 PASS/FAIL/SKIP 带名称与关键测量值，最后一行 SUMMARY。
//
// 说明：界面能力不存在时（例如只有一个产物、单页无页码）记 SKIP 而不是 FAIL；发现的产品问题只报告不改代码。
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const FIXTURE = path.join(DIR, 'tests', 'fixtures', 'interact-tabs.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

let browser = null;
let serverProc = null;
let isoDir = '';
let serverErr = '';
let pass = 0, fail = 0, skip = 0;
const ck = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
  else { fail++; console.log('FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
};
const sk = (name, why) => { skip++; console.log('SKIP ' + name + (why ? ' :: ' + JSON.stringify(why) : '')); };
const errTail = () => (serverErr || '').slice(-1500);

async function main() {
  const html = fs.readFileSync(FIXTURE, 'utf8');
  isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-m0-flow-e2e-'));
  const port = await freePort();
  const token = 'm0-flow-e2e-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const BASE = `http://127.0.0.1:${port}`;
  if (port === 7788) throw new Error('freePort 意外返回了正式端口 7788，拒绝运行');

  serverProc = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env,
      PORT: String(port),
      PROTO_DATA: path.join(isoDir, 'data'),
      PROTO_OUT: path.join(isoDir, 'out'),
      PROTO_API_TOKEN: token,
      PROTO_USAGE_TEST: '1',
      PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage',
      ZEE_PYTHON: '/usr/bin/python3',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  serverProc.stderr.on('data', (b) => { serverErr += String(b); });

  let up = false;
  for (let i = 0; i < 160; i++) {
    if (serverProc.exitCode !== null) break;
    try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch (e) { /* 还在启动 */ }
    await sleep(150);
  }
  if (!up) throw new Error(`隔离 server 未启动（port=${port}）\n` + errTail());

  browser = await launchChrome({ headless: true, width: 1440, height: 1000, dpr: 1 });
  const page = await browser.openPage('about:blank');
  const ev = async (src) => await page.evaluate(src);
  const exceptions = [];
  const consoleErrors = [];
  await page.send('Runtime.enable');
  page.on('Runtime.exceptionThrown', (p) => {
    try { exceptions.push((p.exceptionDetails.exception && p.exceptionDetails.exception.description) || p.exceptionDetails.text || 'exception'); } catch (e) { exceptions.push('exception'); }
  });
  page.on('Runtime.consoleAPICalled', (p) => {
    try {
      if (p.type !== 'error') return;
      const txt = (p.args || []).map((a) => (a.value !== undefined ? String(a.value) : (a.description || ''))).join(' ').trim();
      consoleErrors.push(txt || '(空 console.error)');
    } catch (e) { consoleErrors.push('console.error'); }
  });

  const waitFor = async (fn, timeoutMs, intervalMs = 300) => {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < timeoutMs) {
      try { last = await fn(); if (last) return last; } catch (e) { last = null; }
      await sleep(intervalMs);
    }
    return null;
  };

  await page.navigate(BASE + '/?m0flow=' + Date.now(), 20000);
  await sleep(1600);
  const ready = await waitFor(() => ev(`window.__m0Ready === true && !!document.getElementById('m0Nav') && !!document.getElementById('m0Methods')`), 15000, 200);
  if (!ready) throw new Error('M0 页面未就绪（window.__m0Ready 未置位）');

  /* ============ 1. 进入 HTML 转原型 → 按操作还原 → 上传 ============ */
  await ev(`(()=>{ const b=document.querySelector('#m0Nav button[data-primary="web"]'); if(b) b.click(); return true; })()`);
  await sleep(400);
  const filePage = await ev(`(()=>{
    const shown = (el) => { if(!el) return false; const cs=getComputedStyle(el); const b=el.getBoundingClientRect(); return cs.display!=='none' && cs.visibility!=='hidden' && b.width>1 && b.height>1; };
    return {
      fileShown: shown(document.getElementById('wsFile')),
      snapBtn: !!document.querySelector('#m0Methods .m0-method[data-method="snapshot"]'),
      active: ((document.querySelector('#m0Methods .m0-method.on')||{}).dataset||{}).method || '',
    };
  })()`);
  ck('1.1 进入「HTML 转原型」页（按操作还原入口存在）', filePage.fileShown && filePage.snapBtn, filePage);

  await ev(`(()=>{ const b=document.querySelector('#m0Methods .m0-method[data-method="snapshot"]'); if(b) b.click(); return true; })()`);
  await sleep(300);
  const snapOn = await ev(`!!document.querySelector('#m0Methods .m0-method.on[data-method="snapshot"]')`);
  ck('1.2 点「按操作还原」后该方式被选中', snapOn, { snapOn });

  const upRes = await ev(`(()=>{
    const html = ${JSON.stringify(html)};
    const inp = document.getElementById('m0FileIn');
    if (!inp) return 'no-input';
    const dt = new DataTransfer();
    dt.items.add(new File([html], 'interact-tabs.html', { type: 'text/html' }));
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  })()`);
  ck('1.3 用 DataTransfer 给 #m0FileIn 填入 fixture HTML 并触发 change', upRes === 'ok', { upRes, fixture: 'tests/fixtures/interact-tabs.html', bytes: html.length });

  /* ============ 2. 等待扫描出画面 → 勾选画面与两种生成方式 ============ */
  const sceneState = () => ev(`(()=>{
    const q = (s) => document.querySelector(s);
    const shown = (el) => { if(!el) return false; const cs=getComputedStyle(el); const b=el.getBoundingClientRect(); return !el.hidden && cs.display!=='none' && cs.visibility!=='hidden' && b.width>1 && b.height>1; };
    const r = (el) => { if(!el) return null; const b=el.getBoundingClientRect(); return {x:Math.round(b.x),y:Math.round(b.y),w:Math.round(b.width),h:Math.round(b.height)}; };
    const sv = document.getElementById('sceneView');
    const steps = q('#sceneView .sc-steps');
    const go = q('#sceneView [data-r="go"]');
    const foot = q('#sceneView [data-r="foot"]');
    const banner = q('#sceneView [data-r="banner"]');
    return {
      svShown: shown(sv),
      stepsTxt: steps ? steps.innerText.replace(/\\s+/g,' ').trim() : '',
      cards: document.querySelectorAll('#sceneView .sc-item').length,
      cbs: Array.from(document.querySelectorAll('#sceneView [data-r="list"] input[type=checkbox]')).map(c => ({sid:c.getAttribute('data-sid')||'', checked:c.checked, disabled:c.disabled})),
      layouts: Array.from(document.querySelectorAll('#sceneView .sc-layout input[type=checkbox]')).map(c => ({r:c.getAttribute('data-r')||'', v:c.value, checked:c.checked})),
      footShown: shown(foot),
      goShown: shown(go),
      goRect: r(go),
      goDisabled: !!(go && go.disabled),
      goText: go ? (go.textContent||'').trim() : '',
      banner: banner && !banner.hidden ? (banner.innerText||'').replace(/\\s+/g,' ').slice(0, 200) : '',
      vw: window.innerWidth, vh: window.innerHeight,
    };
  })()`);

  const scanned = await waitFor(async () => {
    const s = await sceneState();
    if (s.banner && /失败|错误/.test(s.banner)) return { error: s.banner };
    if (s.svShown && s.cbs.length > 0 && s.footShown) return s;
    return null;
  }, 150000, 500);
  const scanOk = !!(scanned && !scanned.error);
  ck('2.1 扫描出可选画面（#sceneView 可见、#sceneView [data-r="list"] 复选框数 > 0）', scanOk,
    scanOk ? { cards: scanned.cards, checkboxes: scanned.cbs.length, checked: scanned.cbs.filter(c => c.checked).length } : { scanned: scanned || null, server: errTail().slice(-400) });
  if (!scanOk) return; // 后续都依赖扫描结果

  const stepsOk = /1\s*选择画面/.test(scanned.stepsTxt) && /2\s*生成原型/.test(scanned.stepsTxt);
  ck('2.2 步骤导航为「1 选择画面 → 2 生成原型」', stepsOk, scanned.stepsTxt);
  ck('2.3 扫描出的画面卡片数 > 0（.sc-item）', scanned.cards > 0, { cards: scanned.cards });
  const goInView = !!scanned.goRect && scanned.goShown && scanned.goRect.x >= -1 && scanned.goRect.y >= -1
    && scanned.goRect.x + scanned.goRect.w <= scanned.vw + 1 && scanned.goRect.y + scanned.goRect.h <= scanned.vh + 1;
  ck('2.4 底部生成按钮（[data-r="go"]）在视口内', goInView, { goRect: scanned.goRect, vw: scanned.vw, vh: scanned.vh, goText: scanned.goText });

  // 选至少 1 个画面（默认推荐选择为空时手动勾第一个）
  if (!scanned.cbs.some((c) => c.checked)) {
    await ev(`(()=>{ const c=document.querySelector('#sceneView [data-r="list"] input[type=checkbox]'); if(c) c.click(); return true; })()`);
    await sleep(300);
  }
  // 两种生成方式：存在就必须勾选（layCollection / layFlat）
  const layBefore = await ev(`Array.from(document.querySelectorAll('#sceneView .sc-layout input[type=checkbox]')).map(c => ({r:c.getAttribute('data-r')||'', checked:c.checked}))`);
  const layNames = layBefore.map((x) => x.r);
  if (layNames.includes('layCollection') || layNames.includes('layFlat')) {
    for (const r of ['layCollection', 'layFlat']) {
      if (!layNames.includes(r)) continue;
      const on = await ev(`!!document.querySelector('#sceneView .sc-layout input[data-r="${r}"]:checked')`);
      if (!on) {
        await ev(`(()=>{ const c=document.querySelector('#sceneView .sc-layout input[data-r="${r}"]'); if(c) c.click(); return true; })()`);
        await sleep(250);
      }
    }
  }
  await sleep(300);
  const picked = await sceneState();
  const anyPicked = picked.cbs.some((c) => c.checked);
  const layOn = picked.layouts.filter((x) => x.checked).map((x) => x.r);
  ck('2.5 已勾选至少 1 个画面', anyPicked, { sid: picked.cbs.filter(c => c.checked).map(c => c.sid) });
  if (layNames.includes('layCollection') || layNames.includes('layFlat')) {
    const needOn = ['layCollection', 'layFlat'].filter((r) => layNames.includes(r));
    ck('2.6 两种生成方式（layCollection / layFlat）存在且已勾选', needOn.every((r) => layOn.includes(r)), { present: layNames, checked: layOn });
  } else {
    sk('2.6 两种生成方式（#sceneView .sc-layout input）', '界面没有生成方式复选框（可能为单方式版本）');
  }

  /* ============ 3. 点生成 → 等结果视图 ============ */
  const goUsable = picked.goShown && !picked.goDisabled && picked.goText && /生成/.test(picked.goText);
  if (goUsable) {
    await ev(`document.querySelector('#sceneView [data-r="go"]').click()`);
  } else {
    ck('3.0 生成按钮可点击', false, { goShown: picked.goShown, goDisabled: picked.goDisabled, goText: picked.goText, banner: picked.banner });
    return;
  }

  const resultState = () => ev(`(()=>{
    const q = (s) => document.querySelector(s);
    const shown = (el) => { if(!el) return false; const cs=getComputedStyle(el); const b=el.getBoundingClientRect(); return cs.display!=='none' && cs.visibility!=='hidden' && b.width>1 && b.height>1; };
    const res = q('#m0Res'); const ws = q('#wsResult');
    const arts = Array.from(document.querySelectorAll('#m0ArtBar .m0-art')).map(b => ({
      aid: b.dataset.aid || '', runtime: !!b.dataset.runtime, on: b.classList.contains('on'),
      done: !!b.querySelector('.m0-st.done'), failed: !!b.querySelector('.m0-st.failed'),
      st: (b.querySelector('.m0-st') ? b.querySelector('.m0-st').className : ''),
      txt: (b.innerText || '').replace(/\\s+/g,' ').slice(0, 70),
    }));
    const banner = q('#m0Banner');
    return {
      wsShown: shown(ws), resShown: shown(res),
      scOp: !!(res && res.classList.contains('sc-op')),
      arts, doneCount: arts.filter(a => a.done && !a.runtime).length,
      failedCount: arts.filter(a => a.failed && !a.runtime).length,
      banner: banner && !banner.hidden ? (banner.innerText || '').replace(/\\s+/g,' ').slice(0, 240) : '',
      name: ((q('#m0ResName')||{}).textContent||''), rhdTitle: ((q('#m0RhdTitle')||{}).textContent||''),
      sceneBanner: (() => { const b=q('#sceneView [data-r="banner"]'); return b && !b.hidden ? (b.innerText||'').replace(/\\s+/g,' ').slice(0,200) : ''; })(),
    };
  })()`);

  const firstDone = await waitFor(async () => {
    const rs = await resultState();
    if (rs.failedCount > 0 && rs.doneCount === 0) return { error: rs };
    if (rs.resShown && !rs.scOp && rs.doneCount >= 1) return rs;
    return null;
  }, 200000, 800);
  const firstOk = !!(firstDone && !firstDone.error);
  ck('3.1 进入结果视图：#m0Res 显示、不再处于按操作还原选择态', firstOk && firstDone.resShown && !firstDone.scOp, firstOk ? { resShown: firstDone.resShown, scOp: firstDone.scOp, name: firstDone.name } : { firstDone: firstDone || null, server: errTail().slice(-500) });
  ck('3.2 #m0ArtBar .m0-art 至少一个 done', firstOk && firstDone.doneCount >= 1, firstOk ? firstDone.arts : { firstDone: firstDone || null });
  if (!firstOk) return;

  // 等所有原生产物结束（done/failed），才能可靠地切产物
  const allDone = await waitFor(async () => {
    const rs = await resultState();
    const native = rs.arts.filter((a) => !a.runtime);
    return native.length > 0 && native.every((a) => a.done || a.failed) ? rs : null;
  }, 150000, 800);
  if (allDone) {
    ck('3.3 全部原生产物完成且无失败', allDone.failedCount === 0 && allDone.doneCount === allDone.arts.filter(a => !a.runtime).length,
      { artCount: allDone.arts.length, doneCount: allDone.doneCount, failedCount: allDone.failedCount, banner: allDone.banner });
  } else {
    const late = await resultState();
    ck('3.3 全部原生产物完成且无失败', false, { timeout: true, arts: late.arts, banner: late.banner, sceneBanner: late.sceneBanner });
  }

  const measure = () => ev(`(()=>{
    const q = (s) => document.querySelector(s);
    const rect = (el) => { if(!el) return null; const b=el.getBoundingClientRect(); return {x:+b.x.toFixed(1),y:+b.y.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}; };
    const shown = (el) => { if(!el) return false; const cs=getComputedStyle(el); const b=el.getBoundingClientRect(); return cs.display!=='none' && cs.visibility!=='hidden' && b.width>1 && b.height>1; };
    const res = q('#m0Res');
    const slot = q('#m0Stage .m0-slot.on');
    const frame = slot ? slot.querySelector('.m0-frame') : null;
    const shot = q('#m0ShotSingle img');
    const pop = q('#m0ResetPop');
    const fullBtn = q('#m0FullBtn');
    const zoomVal = q('#m0ZoomVal');
    return {
      resShown: shown(res), view: res ? res.dataset.view : '',
      isFull: !!(res && res.classList.contains('is-full')),
      resRect: rect(res),
      vt: Array.from(document.querySelectorAll('#m0Vt button')).map(b => ({v:b.dataset.v||'', on:b.classList.contains('on'), sel:b.getAttribute('aria-selected')==='true'})),
      side: rect(q('#side')), sideFold: !!(q('#side') && q('#side').classList.contains('fold')),
      main: rect(q('#main')), src: rect(q('#m0PaneSrc')), right: rect(q('#m0PaneRight')),
      srcShown: shown(q('#m0PaneSrc')), rightShown: shown(q('#m0PaneRight')),
      ph: rect(q('#m0SlotPh')), phShown: shown(q('#m0SlotPh')),
      slot: rect(slot), slotShown: shown(slot),
      frame: rect(frame),
      zoom: zoomVal ? (zoomVal.textContent||'').trim() : '', zoomOut: !!q('#m0ZoomOut'), zoomIn: !!q('#m0ZoomIn'), zoomReset: !!zoomVal,
      shotImg: !!shot, shotLoaded: !!(shot && shot.naturalWidth > 0),
      pages: Array.from(document.querySelectorAll('#m0PageBar button.m0-pg')).map(b => ({side:b.dataset.side||'', page:b.dataset.page||'', on:b.classList.contains('on')})),
      artOn: ((q('#m0ArtBar .m0-art.on')||{}).dataset||{}).aid || '',
      artN: document.querySelectorAll('#m0ArtBar .m0-art:not([data-runtime])').length,
      abHidden: !!(q('#m0AB') && q('#m0AB').hidden),
      popShown: !!(pop && !pop.hidden && shown(pop)), popText: pop && !pop.hidden ? (pop.innerText||'').replace(/\\s+/g,' ').slice(0,160) : '',
      resetCancel: !!q('#m0ResetCancel'), resetOk: !!q('#m0ResetOk'),
      resetBtnDisabled: !!(q('#m0ResetBtn1') && q('#m0ResetBtn1').disabled), resetBtnShown: shown(q('#m0ResetBtn1')),
      fullBtnText: fullBtn ? (fullBtn.textContent||'').trim() : '',
      actions: rect(q('#m0Actions')), actionsShown: shown(q('#m0Actions')),
      name: ((q('#m0ResName')||{}).textContent||''), rhdTitle: ((q('#m0RhdTitle')||{}).textContent||''),
      frameSrc: frame ? frame.src : '',
      vw: window.innerWidth, vh: window.innerHeight,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  })()`);

  const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;
  const fit = (m) => {
    if (!m.ph || !m.slot) return false;
    return near(m.slot.x, m.ph.x) && near(m.slot.y, m.ph.y) && near(m.slot.w, m.ph.w) && near(m.slot.h, m.ph.h);
  };

  let m = await measure();
  ck('3.4 结果页两栏（原网页 + Axure 原型）可见、标题为「Axure 原型」、无横向溢出', m.srcShown && m.rightShown && m.rhdTitle === 'Axure 原型' && !m.overflowX, { srcShown: m.srcShown, rightShown: m.rightShown, rhdTitle: m.rhdTitle, overflowX: m.overflowX });
  const actInView = m.actions && m.actionsShown && m.actions.x >= -1 && m.actions.y >= -1 && m.actions.x + m.actions.w <= m.vw + 1 && m.actions.y + m.actions.h <= m.vh + 1;
  ck('3.5 底部操作条（#m0Actions）在视口内', !!actInView, { actions: m.actions, vw: m.vw, vh: m.vh });

  /* ============ 4. 结果页交互 ============ */
  // 4.1 视图：网页
  await ev(`document.querySelector('#m0Vt button[data-v="web"]').click()`); await sleep(350);
  m = await measure();
  ck('4.1 切「网页」视图：右栏隐藏、原网页可见', m.view === 'web' && m.vt.find(v => v.v === 'web').on && m.srcShown && !m.rightShown, { view: m.view, srcShown: m.srcShown, rightShown: m.rightShown });
  // 4.2 视图：结果图
  await ev(`document.querySelector('#m0Vt button[data-v="shot"]').click()`);
  const shotOk = await waitFor(async () => { const x = await measure(); return x.view === 'shot' && !x.srcShown && x.rightShown && x.shotImg && x.shotLoaded ? x : null; }, 25000, 400);
  m = shotOk || await measure();
  ck('4.2 切「结果图」视图：左栏隐藏、右栏显示且结果图已加载', !!shotOk, { view: m.view, srcShown: m.srcShown, rightShown: m.rightShown, shotImg: m.shotImg, shotLoaded: m.shotLoaded });
  // 4.3 视图：对照
  await ev(`document.querySelector('#m0Vt button[data-v="cmp"]').click()`); await sleep(350);
  m = await measure();
  ck('4.3 切回「对照」视图：两栏都显示', m.view === 'cmp' && m.vt.find(v => v.v === 'cmp').on && m.srcShown && m.rightShown, { view: m.view, srcShown: m.srcShown, rightShown: m.rightShown });

  // 4.4 页码（当前产物是多页跳转时应有 ≥2 页）
  const pgA = m.pages.filter(p => p.side === 'a');
  if (pgA.length >= 2) {
    const target = pgA.find(p => p.page === '2');
    if (target) {
      await ev(`(()=>{ const b=document.querySelector('#m0PageBar button.m0-pg[data-side="a"][data-page="2"]'); if(b) b.click(); return true; })()`);
      await sleep(450);
      const mm = await measure();
      const on = mm.pages.find(p => p.side === 'a' && p.on);
      ck('4.4 点页码「2」：页码条第 2 页变为选中', !!on && on.page === '2', { on, pages: mm.pages.filter(p => p.side === 'a') });
    } else sk('4.4 点页码「2」', '页码条没有第 2 页按钮');
  } else sk('4.4 点页码', { reason: '当前产物不超过 1 页，页码切换不可用', pages: pgA });

  // 4.5 切产物（至少两个原生产物才有意义）
  if (m.artN >= 2) {
    const first = m.artOn;
    const other = await ev(`(()=>{ const c=Array.from(document.querySelectorAll('#m0ArtBar .m0-art:not([data-runtime])')).find(b => b.dataset.aid !== ${JSON.stringify(m.artOn)}); if(!c) return ''; const aid=c.dataset.aid; c.click(); return aid; })()`);
    await sleep(600);
    const mm = await measure();
    ck('4.5 切产物：另一个产物被选中且页面仍是结果页', !!other && mm.artOn === other && mm.artOn !== first && mm.rhdTitle === 'Axure 原型', { before: first, clicked: other, after: mm.artOn, rhdTitle: mm.rhdTitle, view: mm.view });
    await ev(`(()=>{ const b=document.querySelector('#m0ArtBar .m0-art[data-aid=' + CSS.escape(${JSON.stringify(first)}) + ']'); if(b) b.click(); return true; })()`);
    await sleep(500);
    const back = await measure();
    ck('4.5b 切回原产物', back.artOn === first, { artOn: back.artOn, expected: first });
  } else {
    sk('4.5 切产物', { reason: '只有一个原生产物，产物切换条/ A|B 对比不可用', artN: m.artN, abHidden: m.abHidden });
  }

  // 4.6 缩放 − 与复位（当前视图 cmp，源网页可见）
  await ev(`document.querySelector('#m0Vt button[data-v="cmp"]').click()`); await sleep(300);
  m = await measure();
  const zoom0 = m.zoom;
  if (m.zoomOut && m.zoomReset) {
    await ev(`document.getElementById('m0ZoomOut').click()`); await sleep(300);
    const mz = await measure();
    const zoomed = parseFloat(mz.zoom) < parseFloat(zoom0);
    ck('4.6a 点缩放「−」：百分比变小', zoomed, { before: zoom0, after: mz.zoom });
    if (mz.slotShown) {
      const f = mz.frame && mz.slot ? (near(mz.frame.x, mz.slot.x, 2) && near(mz.frame.y, mz.slot.y, 2) && mz.frame.w > 0 && mz.frame.w <= mz.slot.w + 4) : false;
      ck('4.6b 缩放后原网页仍贴左栏左上角、宽度不超过面板', !!f, { frame: mz.frame, slot: mz.slot, zoom: mz.zoom });
    } else sk('4.6b 缩放后 iframe 舞台贴合', '当前没有可见的 .m0-slot.on');
    await ev(`document.getElementById('m0ZoomVal').click()`); await sleep(300);
    const mr = await measure();
    ck('4.6c 点缩放百分比（复位）：回到初始的适应宽度值', mr.zoom === zoom0, { before: zoom0, zoomed: mz.zoom, reset: mr.zoom });
  } else sk('4.6 缩放 − 与复位', { reason: '缩放控件不存在', zoomOut: m.zoomOut, zoomReset: m.zoomReset });

  // 4.7 重置按钮 → 弹确认 → 取消（不重载）
  m = await measure();
  if (m.resetBtnShown && !m.resetBtnDisabled) {
    const srcBefore = m.frameSrc;
    await sleep(600); // 等 iframe load 完成，确保按“已交互”走确认分支
    await ev(`document.getElementById('m0ResetBtn1').click()`); await sleep(350);
    const mp = await measure();
    ck('4.7a 点重置：弹出确认气泡（含「取消」「重置」）', mp.popShown && mp.resetCancel && mp.resetOk && /重置网页/.test(mp.popText), { popShown: mp.popShown, popText: mp.popText, cancel: mp.resetCancel, ok: mp.resetOk });
    if (mp.popShown && mp.resetCancel) {
      await ev(`document.getElementById('m0ResetCancel').click()`); await sleep(350);
      const mc = await measure();
      ck('4.7b 点「取消」：气泡关闭且原网页未重载（iframe src 不变）', !mc.popShown && mc.frameSrc === srcBefore, { popShown: mc.popShown, srcBefore, srcAfter: mc.frameSrc });
    }
  } else sk('4.7 重置确认后取消', { reason: '重置按钮不可用/不存在', shown: m.resetBtnShown, disabled: m.resetBtnDisabled });

  // 4.8 全屏进入 + Esc 退出
  await ev(`document.getElementById('m0FullBtn').click()`); await sleep(450);
  m = await measure();
  const fullEnter = m.isFull && m.fullBtnText.includes('退出全屏') && near(m.resRect.x, 0, 2) && near(m.resRect.y, 0, 2) && near(m.resRect.w, m.vw, 2) && near(m.resRect.h, m.vh, 2);
  ck('4.8a 点全屏：进入全屏（.is-full，铺满视口，按钮变「退出全屏」）', fullEnter, { isFull: m.isFull, fullBtnText: m.fullBtnText, resRect: m.resRect, vw: m.vw, vh: m.vh });
  if (fullEnter) {
    const ffit = fit(m);
    ck('4.8b 全屏时原网页 iframe 舞台仍贴合 #m0SlotPh', ffit, { ph: m.ph, slot: m.slot });
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(450);
    const me = await measure();
    ck('4.8c 按 Esc 退出全屏：.is-full 移除、按钮恢复「全屏」', !me.isFull && /全屏/.test(me.fullBtnText) && !me.fullBtnText.includes('退出'), { isFull: me.isFull, fullBtnText: me.fullBtnText, resRect: me.resRect });
  }

  // 4.9 侧栏收起 / 展开：两栏变宽 + iframe 贴合
  await ev(`document.querySelector('#m0Vt button[data-v="cmp"]').click()`); await sleep(350);
  const before = await measure();
  await ev(`document.getElementById('btnFold').click()`); await sleep(900);
  const folded = await measure();
  ck('4.9a 收起侧栏：主区与左右两栏变宽', folded.sideFold && folded.main.w > before.main.w + 150 && folded.src.w > before.src.w + 50 && folded.right.w > before.right.w + 50,
    { sideFold: folded.sideFold, side: [before.side && before.side.w, folded.side && folded.side.w], main: [before.main.w, folded.main.w], src: [before.src.w, folded.src.w], right: [before.right.w, folded.right.w] });
  ck('4.9b 收起侧栏后：.m0-slot.on 与 #m0SlotPh 贴合', fit(folded), { ph: folded.ph, slot: folded.slot });
  ck('4.9c 收起侧栏后：原网页等比放大贴满左栏宽度（左上角对齐，高度不超过左栏）', !!(folded.frame && folded.slot) && near(folded.frame.x, folded.slot.x, 2) && near(folded.frame.y, folded.slot.y, 2) && near(folded.frame.w, folded.slot.w, 3) && folded.frame.h > 0 && folded.frame.h <= folded.slot.h + 4, { frame: folded.frame, slot: folded.slot });
  await ev(`document.getElementById('btnFold').click()`); await sleep(900);
  const expanded = await measure();
  ck('4.9d 展开侧栏：布局恢复（主区/两栏宽度回到收起前）', !expanded.sideFold && near(expanded.main.w, before.main.w, 2) && near(expanded.src.w, before.src.w, 2) && near(expanded.right.w, before.right.w, 2),
    { sideFold: expanded.sideFold, main: [before.main.w, expanded.main.w], src: [before.src.w, expanded.src.w], right: [before.right.w, expanded.right.w] });
  ck('4.9e 展开后：.m0-slot.on 与 #m0SlotPh 仍贴合', fit(expanded), { ph: expanded.ph, slot: expanded.slot });

  /* ============ 5. 运行时错误汇总 ============ */
  ck('5.1 无 Runtime.exceptionThrown 未捕获异常', exceptions.length === 0, exceptions.slice(0, 3));
  ck('5.2 无 console.error', consoleErrors.length === 0, consoleErrors.slice(0, 3));
}

try {
  await main();
} catch (e) {
  fail++;
  console.log('FAIL (脚本异常) ' + (e && (e.stack || e.message) || e));
  if (serverErr) console.log('SERVER_STDERR_TAIL :: ' + errTail());
  process.exitCode = 1;
} finally {
  try { await browser?.close?.(); } catch (e) { /* ignore */ }
  try {
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill('SIGTERM');
      for (let i = 0; i < 20 && serverProc.exitCode === null; i++) await sleep(100);
      if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
  } catch (e) { /* ignore */ }
  try { if (isoDir) fs.rmSync(isoDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  console.log(`SUMMARY pass=${pass} fail=${fail} skip=${skip} ${fail ? 'RESULT FAIL' : 'RESULT ALL PASS'}`);
  if (fail) process.exitCode = 1;
}

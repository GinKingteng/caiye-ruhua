#!/usr/bin/env node
// 裁页入画 · 页面状态一致性与布局回归（只读，自起隔离实例；不碰 7788 与正式数据）
// 覆盖：
//   A. 首页/AI/设计检查内容紧贴侧栏右侧铺满、标题与切换器上下相邻、无横向溢出
//   B. 设置页是独立页面：隐藏顶栏/侧栏/底栏；⌘\ 不折叠侧栏；程序化导航被忽略；返回后原样恢复
//   C. 结果图可点击放大（dialog），Esc 关闭；结果图上的回车/空格也能打开
//   D. 英文下「1 页」→「1 page」、「＋ 新建任务」→「+ New task」
// 用法：node scripts/ui-m0-state-consistency.mjs
// 退出码：0 全过；1 有 FAIL。
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

let pass = 0, fail = 0, skip = 0;
const ck = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
  else { fail++; console.log('FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
};
const sk = (name, why) => { skip++; console.log('SKIP ' + name + (why ? ' :: ' + JSON.stringify(why) : '')); };

const RECT_FN = `const r=(s)=>{const e=document.querySelector(s); if(!e) return null; const b=e.getBoundingClientRect(); return {x:Math.round(b.x),y:Math.round(b.y),w:Math.round(b.width),h:Math.round(b.height),bottom:Math.round(b.bottom),right:Math.round(b.right)};};`;

let browser = null, serverProc = null, isoDir = '';
let serverErr = '';

async function main() {
  isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-m0-state-'));
  const port = await freePort();
  if (port === 7788) throw new Error('freePort 意外返回正式端口 7788，拒绝运行');
  const BASE = `http://127.0.0.1:${port}`;
  serverProc = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port),
      PROTO_DATA: path.join(isoDir, 'data'), PROTO_OUT: path.join(isoDir, 'out'),
      PROTO_API_TOKEN: 'm0-state-' + Date.now(), PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage',
      ZEE_PYTHON: '/usr/bin/python3',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  serverProc.stderr.on('data', (b) => { serverErr += String(b); });
  let up = false;
  for (let i = 0; i < 160; i++) {
    if (serverProc.exitCode !== null) break;
    try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch (e) { /* 启动中 */ }
    await sleep(150);
  }
  if (!up) throw new Error(`隔离 server 未启动（port=${port}）\n` + (serverErr || '').slice(-1200));

  browser = await launchChrome({ headless: true, width: 1440, height: 1000, dpr: 1 });
  const page = await browser.openPage('about:blank');
  const ev = async (src) => await page.evaluate(src);
  const exceptions = [], consoleErrors = [];
  await page.send('Runtime.enable');
  page.on('Runtime.exceptionThrown', (p) => { try { exceptions.push((p.exceptionDetails.exception && p.exceptionDetails.exception.description) || p.exceptionDetails.text || 'exception'); } catch (e) { exceptions.push('exception'); } });
  page.on('Runtime.consoleAPICalled', (p) => { try { if (p.type === 'error') consoleErrors.push((p.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ').trim()); } catch (e) { consoleErrors.push('console.error'); } });
  const waitFor = async (fn, ms, step = 250) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch (e) { /* 继续等 */ } await sleep(step); } return null; };

  await page.navigate(BASE + '/?m0state=' + Date.now(), 20000);
  await sleep(1400);
  const ready = await waitFor(() => ev(`window.__m0Ready === true && !!document.getElementById('m0Nav')`), 15000, 200);
  if (!ready) throw new Error('M0 页面未就绪');

  /* ---------- A. 三页布局：左对齐铺满、标题与切换器上下排 ---------- */
  const side = await ev(`(()=>{${RECT_FN} return r('#side');})()`);
  ck('A1 侧栏存在且宽度 264（1440 视口）', side && side.w === 264, side);
  const home = await ev(`(()=>{${RECT_FN} window.__M0__.openPrimary('web'); return true;})()`);
  await sleep(700);
  const ml = await ev(`(()=>{${RECT_FN} return {page:r('#wsFile .m0-page'), hd:r('#wsFile .m0-page-hd'), methods:r('#wsFile .m0-methods'), side:r('#side'), overflowX:document.documentElement.scrollWidth>innerWidth+1};})()`);
  ck('A2 首页工作台紧贴侧栏（左侧无居中大空白）', !!ml.page && !!ml.side && (ml.page.x - ml.side.right) >= 0 && (ml.page.x - ml.side.right) <= 40, { pageX: ml.page && ml.page.x, sideRight: ml.side && ml.side.right });
  ck('A3 首页还原方式在页头下方左上、不再被拉到右端', !!ml.page && !!ml.methods && ml.methods.x - ml.page.x <= 60 && ml.methods.y >= ml.page.y && ml.methods.y - ml.page.y <= 260, { pageX: ml.page && ml.page.x, methodsX: ml.methods && ml.methods.x, methodsY: ml.methods && ml.methods.y, pageY: ml.page && ml.page.y });
  ck('A4 首页无横向溢出', ml.overflowX === false, ml.overflowX);

  await ev(`window.__M0__.openPrimary('ai'); true`); await sleep(700);
  const ai = await ev(`(()=>{${RECT_FN} return {host:r('#wsAi .m0-ai-host'), h1:r('#wsAi h1'), side:r('#side'), overflowX:document.documentElement.scrollWidth>innerWidth+1};})()`);
  ck('A5 AI 页内容贴侧栏右侧（无居中大空白）且铺满宽度', !!ai.host && !!ai.side && (ai.host.x - ai.side.right) >= 0 && (ai.host.x - ai.side.right) <= 40 && ai.host.w >= 1000, { hostX: ai.host && ai.host.x, hostW: ai.host && ai.host.w, sideRight: ai.side && ai.side.right });
  ck('A6 AI 页无横向溢出', ai.overflowX === false, ai.overflowX);

  await ev(`window.__M0__.openPrimary('check'); true`); await sleep(800);
  const ckL = await ev(`(()=>{${RECT_FN} return {top:r('#wsCheck .m0-check-top'), hd:r('#wsCheck .m0-page-hd'), seg:r('#m0CheckSeg'), slot:r('#m0CheckSlot'), side:r('#side'), overflowX:document.documentElement.scrollWidth>innerWidth+1};})()`);
  ck('A7 设计检查内容贴侧栏右侧（无居中大空白）', !!ckL.top && !!ckL.side && (ckL.top.x - ckL.side.right) >= 0 && (ckL.top.x - ckL.side.right) <= 40, { topX: ckL.top && ckL.top.x, sideRight: ckL.side && ckL.side.right });
  ck('A8 设计检查体检/规范切换器在页头下方、不被拉到右端', !!ckL.top && !!ckL.seg && ckL.seg.x - ckL.top.x <= 60 && ckL.seg.y >= ckL.top.y && ckL.seg.y - ckL.top.y <= 260, { topX: ckL.top && ckL.top.x, segX: ckL.seg && ckL.seg.x, topY: ckL.top && ckL.top.y, segY: ckL.seg && ckL.seg.y });
  ck('A9 设计检查无横向溢出', ckL.overflowX === false, ckL.overflowX);

  /* ---------- B. 设置页状态隔离 ---------- */
  await ev(`document.getElementById('btnSet').click(); true`); await sleep(900);
  const setM = await ev(`(()=>{const q=(s)=>document.querySelector(s); const cs=(e)=>e?getComputedStyle(e):null; const r=(s)=>{const e=q(s); if(!e) return null; const b=e.getBoundingClientRect(); return {x:Math.round(b.x),y:Math.round(b.y),w:Math.round(b.width),h:Math.round(b.height)};}; return {header:cs(q('header'))&&cs(q('header')).display, footer:cs(q('footer'))&&cs(q('footer')).display, side:cs(q('#side'))&&cs(q('#side')).display, setPage:cs(q('#setPage'))&&cs(q('#setPage')).display, setRect:r('#setPage'), navRect:r('#m0Nav'), cancel:cs(q('#btnSetCancel'))&&cs(q('#btnSetCancel')).display, win:[innerWidth,innerHeight], body:document.body.className};})()`);
  ck('B1 设置页打开后隐藏顶栏、底栏、侧栏', setM.header === 'none' && setM.footer === 'none' && setM.side === 'none', { header: setM.header, footer: setM.footer, side: setM.side });
  ck('B2 设置页铺满视口', !!setM.setRect && setM.setRect.x === 0 && setM.setRect.y === 0 && setM.setRect.w === setM.win[0] && setM.setRect.h === setM.win[1], setM.setRect);
  ck('B3 设置页里一级导航不可见（rect 宽 0）', !!setM.navRect && setM.navRect.w === 0, setM.navRect);
  ck('B4 设置页只留一个取消入口（右上「取消」隐藏，保留「← 返回」）', setM.cancel === 'none', setM.cancel);
  const navBefore = await ev(`(document.querySelector('#m0Nav button.on')||{}).dataset.primary || ''`);
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'\\\\',metaKey:true,bubbles:true})); true`); await sleep(250);
  const foldAfter = await ev(`({fold:document.querySelector('#side').classList.contains('fold')})`);
  ck('B5 设置页内按 ⌘\\ 不折叠侧栏', foldAfter.fold === false, foldAfter);
  await ev(`document.querySelector('#m0Nav button[data-primary="check"]').click(); true`); await sleep(300);
  const navDuring = await ev(`({on:(document.querySelector('#m0Nav button.on')||{}).dataset.primary||'', setShown:!document.querySelector('#setPage').hidden})`);
  ck('B6 设置页内程序化导航被忽略（高亮与页面不变）', navDuring.on === navBefore && navDuring.setShown === true, { navBefore, during: navDuring });
  await ev(`document.getElementById('btnSetBack').click(); true`); await sleep(500);
  const afterBack = await ev(`(()=>{const q=(s)=>document.querySelector(s); const cs=(e)=>e?getComputedStyle(e):null; return {header:cs(q('header'))&&cs(q('header')).display, footer:cs(q('footer'))&&cs(q('footer')).display, side:cs(q('#side'))&&cs(q('#side')).display, setShown:!q('#setPage').hidden, navOn:(q('#m0Nav button.on')||{}).dataset.primary||'', fold:q('#side').classList.contains('fold')};})()`);
  ck('B7 返回后顶栏/底栏/侧栏恢复、设置页关闭、仍停在进入前的入口', afterBack.header === 'flex' && afterBack.footer === 'flex' && afterBack.side === 'flex' && afterBack.setShown === false && afterBack.navOn === navBefore && afterBack.fold === false, { navBefore, afterBack });

  /* ---------- C. 结果图放大查看（点击 + Esc） ---------- */
  await ev(`(()=>{ const el=document.getElementById('m0ShotSingle'); if(!el) return; el.innerHTML='<img id="lbProbeImg" alt="放大测试图" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">'; })(); true`);
  await sleep(200);
  await ev(`document.getElementById('lbProbeImg').click(); true`); await sleep(250);
  const lbOpen = await ev(`(()=>{const z=document.getElementById('m0ShotZoom'); if(!z) return {exists:false}; const zi=z.querySelector('img'); return {exists:true, hidden:z.hidden, role:z.getAttribute('role'), modal:z.getAttribute('aria-modal'), src:(zi&&zi.src||'').slice(0,30), active:(document.activeElement&&document.activeElement.className)||''};})()`);
  ck('C1 点击结果图打开放大层（dialog，显示点击的图）', lbOpen.exists && lbOpen.hidden === false && lbOpen.role === 'dialog' && lbOpen.modal === 'true' && lbOpen.src.startsWith('data:image/gif'), lbOpen);
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); true`); await sleep(200);
  const lbClosed = await ev(`(()=>{const z=document.getElementById('m0ShotZoom'); return !!z && z.hidden;})()`);
  ck('C2 Esc 关闭放大层', lbClosed === true, lbClosed);
  // 键盘（回车）也能打开
  await ev(`(()=>{const img=document.getElementById('lbProbeImg'); img.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));})(); true`); await sleep(250);
  const lbOpen2 = await ev(`(()=>{const z=document.getElementById('m0ShotZoom'); return !!z && z.hidden === false;})()`);
  ck('C3 结果图获得焦点后回车也能放大', lbOpen2 === true, lbOpen2);
  await ev(`(()=>{const z=document.getElementById('m0ShotZoom'); if(z) z.click();})(); true`); await sleep(200);
  const lbClosed2 = await ev(`(()=>{const z=document.getElementById('m0ShotZoom'); return !!z && z.hidden;})()`);
  ck('C4 点击放大层背景关闭', lbClosed2 === true, lbClosed2);
  await ev(`(()=>{const z=document.getElementById('m0ShotZoom'); if(z) z.remove(); const el=document.getElementById('m0ShotSingle'); if(el) el.innerHTML='';})(); true`);

  /* ---------- D. 英文文案修正（临时切英文检查两条，再切回中文） ---------- */
  const i18nOk = await ev(`(()=>{ try { if (!window.__i18n || !window.__i18n.setLang) return 'no-setLang'; window.__i18n.setLang('en-US'); return 'ok'; } catch(e){ return 'err:'+e.message; } })()`);
  if (i18nOk === 'ok') {
    await sleep(500);
    await ev(`(()=>{ const a=document.createElement('span'); a.id='i18nProbe1'; a.textContent='1 页'; document.body.appendChild(a); const b=document.createElement('span'); b.id='i18nProbe2'; b.textContent='＋ 新建任务'; document.body.appendChild(b); })(); true`);
    await sleep(700);
    const i18nTexts = await ev(`({one:(document.getElementById('i18nProbe1')||{}).textContent||'', plus:(document.getElementById('i18nProbe2')||{}).textContent||''})`);
    ck('D1 英文「1 页」显示为 1 page', i18nTexts.one === '1 page', i18nTexts.one);
    ck('D2 英文「＋ 新建任务」显示为 + New task', i18nTexts.plus === '+ New task', i18nTexts.plus);
    await ev(`(()=>{ const a=document.getElementById('i18nProbe1'); if(a) a.remove(); const b=document.getElementById('i18nProbe2'); if(b) b.remove(); try { window.__i18n.setLang('zh-CN'); } catch(e){} })(); true`);
    await sleep(300);
  } else sk('D1/D2 英文文案检查', i18nOk);

  ck('E1 全程无 Runtime 未捕获异常', exceptions.length === 0, exceptions.slice(0, 2));
  ck('E2 全程无 console.error', consoleErrors.length === 0, consoleErrors.slice(0, 2));

  console.log('SUMMARY pass=' + pass + ' fail=' + fail + ' skip=' + skip + ' RESULT ' + (fail ? 'FAIL' : (skip ? 'PASS_WITH_SKIP' : 'ALL PASS')));
  return fail ? 1 : 0;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  console.log('ERR ' + (e && e.stack || e));
  code = 1;
} finally {
  try { await browser?.close?.(); } catch (e) { /* 忽略 */ }
  try { if (serverProc && serverProc.exitCode === null) { serverProc.kill('SIGTERM'); await sleep(400); if (serverProc.exitCode === null) serverProc.kill('SIGKILL'); } } catch (e) { /* 忽略 */ }
  try { if (isoDir) fs.rmSync(isoDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  process.exit(code);
}

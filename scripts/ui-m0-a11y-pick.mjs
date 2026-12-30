#!/usr/bin/env node
// M0 回归：文件选择类型残留 + 设置页文案 + 设计令牌/无障碍。
// 用法：PORT=7823 node scripts/ui-m0-a11y-pick.mjs
// 可选：UX_SCENE_TASK_ID=... / UX_TASK_ID=...（只读查看已有任务，追加按操作还原/结果页检查）
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
const DIR = fileURLToPath(new URL('..', import.meta.url));
const PORT = Number(process.env.PORT || 7813);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser, fails = 0;
const ck = (name, cond, extra) => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); if (!cond) fails++; };
try {
  browser = await launchChrome({ headless: true, width: 1440, height: 1000, dpr: 1 });
  const page = await browser.openPage('about:blank');
  const errs = [];
  await page.send('Runtime.enable');
  page.on('Runtime.exceptionThrown', (p) => { try { errs.push((p.exceptionDetails.exception && p.exceptionDetails.exception.description) || p.exceptionDetails.text); } catch {} });
  const ev = async (s) => await page.evaluate(s);
  await page.navigate(BASE + '/?a11ypick=' + Date.now(), 20000); await sleep(1600);
  const tk = await ev(`(()=>{const cs=getComputedStyle(document.documentElement); return {scheme:cs.colorScheme,muted:cs.getPropertyValue('--muted').trim()};})()`);
  ck('浅色主题 color-scheme=light 且 muted=#69707A', tk.scheme === 'light' && tk.muted === '#69707A', tk);
  // 残留 proto-dir → HTML 转原型的选择文件必须清状态并触发普通 HTML 文件框
  await ev(`(()=>{window.__pickKind='proto-dir'; window.__fiClicks=0; const fi=document.getElementById('m0FileIn'); window.__fh=()=>{window.__fiClicks++;}; fi.addEventListener('click',window.__fh);})()`);
  await ev(`document.querySelector('#m0Dz .m0-dz-btn').click()`); await sleep(400);
  const pk = await ev(`(()=>{const r={kind:window.__pickKind, clicks:window.__fiClicks, accept:document.getElementById('m0FileIn').accept}; document.getElementById('m0FileIn').removeEventListener('click',window.__fh); return r;})()`);
  ck('残留 proto-dir 后点“选择文件…”清空旧类型并触发 accept=.html 的文件框', pk.kind === '' && pk.clicks === 1 && pk.accept.includes('.html'), pk);
  const m0src = fs.readFileSync(DIR + 'public/m0.js', 'utf8');
  ck('m0.js 选择入口统一走 pickHtmlFile 并在点击前清 __pickKind', m0src.includes('function pickHtmlFile') && m0src.includes("window.__pickKind = ''"), null);
  const sw = fs.readFileSync(DIR + 'mac/ProtoStudio.swift', 'utf8');
  ck('Swift 仅在 allowsDirectories 为真时才进入纯目录模式', /let canPickDirectory = parameters\.allowsDirectories/.test(sw) && /if canPickDirectory \{/.test(sw) && /panel\.canChooseFiles = !canPickDirectory/.test(sw), null);
  // 设置页：长文案已清理，控件仍在，保存按钮可达
  await ev(`document.getElementById('btnSet').click()`); await sleep(900);
  await ev(`document.querySelector('.set-nav button[data-sec="model"]')?.click()`); await sleep(350);
  const model = await ev(`(()=>{const sec=document.querySelector('.set-sec[data-sec="model"]'); const t=sec?sec.innerText:''; return {mlead:document.querySelectorAll('.mlead').length,lead:t.includes('想配几套就配几套'),long:t.includes('复杂页面用「规格渲染」'),hasMode:t.includes('生成方式')};})()`);
  ck('设置-模型页无长说明且保留生成方式控件', model.mlead === 0 && !model.lead && !model.long && model.hasMode, model);
  const save = await ev(`(()=>{const r=document.getElementById('btnSetSave').getBoundingClientRect(); return [Math.round(r.x),Math.round(r.width),Math.round(innerWidth)];})()`);
  ck('设置保存按钮在视口内', save[0] >= 0 && save[0] + save[1] <= save[2] + 1, save);
  await ev(`document.getElementById('btnSetCancel')?.click()`); await sleep(400);
  // 减弱动效
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }); await sleep(200);
  const rm = await ev(`getComputedStyle(document.getElementById('btnSet')).transitionDuration`);
  ck('prefers-reduced-motion: reduce 下过渡收敛', parseFloat(rm) < 0.01, rm);
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  const csssrc = fs.readFileSync(DIR + 'public/m0.css', 'utf8');
  const htmlsrc2 = fs.readFileSync(DIR + 'public/index.html', 'utf8');
  ck('焦点可见规则覆盖任务项/页码与全局兜底', csssrc.includes('.m0-task:focus-visible') && csssrc.includes('.m0-pg:focus-visible') && htmlsrc2.includes(':where(a,button,input,select,textarea,[tabindex]):focus-visible'), null);
  const toastAttr = await ev(`(()=>{const t=document.getElementById('toast'); return {role:t&&t.getAttribute('role'), live:t&&t.getAttribute('aria-live')};})()`);
  ck('toast 具备 role=status / aria-live=polite', toastAttr.role === 'status' && toastAttr.live === 'polite', toastAttr);
  // 首页/AI/设计检查/帮助层新短文案（不出现旧长文案）
  const txt0 = await ev(`document.body.innerText`);
  ck('首页不再出现旧的整段方式说明', !txt0.includes('先本地基线，再由 AI 做第二意见改写并过门禁'), null);
  await ev(`document.getElementById('m0ModeHelpBtn').focus(); document.getElementById('m0ModeHelpBtn').click()`); await sleep(250);
  const help = await ev(`document.querySelector('#m0ModeHelpMask').innerText`);
  ck('帮助层已精简（保留三种方式名与关键词）', help.includes('按页面还原') && help.includes('按操作还原') && help.includes('AI 增强') && !help.includes('Axure-ready HTML'), null);
  const hf = await ev(`document.activeElement && document.activeElement.id`);
  await ev(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}))`); await sleep(100);
  const hf2 = await ev(`document.activeElement && document.activeElement.id`);
  await ev(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`); await sleep(200);
  const hclose = await ev(`({hidden:document.getElementById('m0ModeHelpMask').hidden, active:document.activeElement&&document.activeElement.id})`);
  ck('帮助层打开聚焦关闭按钮、Tab 不逃出、Esc 关闭后焦点回到触发按钮', hf === 'm0ModeHelpX' && hf2 === 'm0ModeHelpX' && hclose.hidden && hclose.active === 'm0ModeHelpBtn', { hf, hf2, hclose });
  const sceneId = process.env.UX_SCENE_TASK_ID, taskId = process.env.UX_TASK_ID;
  if (sceneId) {
    await ev(`localStorage.setItem('cyrh.m0.route.v1', JSON.stringify({primary:'web', taskId:${JSON.stringify(sceneId)}, checkPanel:null}))`);
    await page.navigate(BASE + '/?a11ypick2=' + Date.now(), 20000);
    let sc = null;
    for (let i = 0; i < 260; i++) { await sleep(500); sc = await ev(`(()=>{const sv=document.getElementById('sceneView'); const q=s=>document.querySelector(s); return {visible:!!sv&&!sv.hidden, steps:q('#sceneView .sc-steps')?q('#sceneView .sc-steps').innerText.replace(/\\s+/g,' ').trim():'', cards:document.querySelectorAll('#sceneView .sc-item').length, help:document.querySelectorAll('#sceneView .sc-help').length};})()`); if (sc.visible && sc.cards > 0) break; }
    ck('按操作还原：步骤导航 1 选择画面 → 2 生成原型；卡片>0；无长说明', !!sc && sc.visible && /1\s*选择画面/.test(sc.steps) && /2\s*生成原型/.test(sc.steps) && sc.cards > 0 && sc.help === 0, sc);
  } else console.log('SKIP 按操作还原页面（未设置 UX_SCENE_TASK_ID）');
  if (taskId) {
    await ev(`localStorage.setItem('cyrh.m0.route.v1', JSON.stringify({primary:'web', taskId:${JSON.stringify(taskId)}, checkPanel:null}))`);
    await page.navigate(BASE + '/?a11ypick3=' + Date.now(), 20000); await sleep(4200);
    const m = async () => await ev(`(()=>{const q=s=>document.querySelector(s); const r=s=>{const e=q(s); if(!e) return null; const b=e.getBoundingClientRect(); return [Math.round(b.x),Math.round(b.width)]}; return {main:r('#main'),src:r('#m0PaneSrc'),right:r('#m0PaneRight'),slot:r('.m0-slot'),img:r('#m0ShotSingle img')};})()`);
    const a = await m(); await ev(`document.getElementById('btnFold').click()`); await sleep(650); const f = await m();
    ck('结果页：收起侧栏后两栏自适应且 iframe 贴合、右图变宽', f.main[1] > a.main[1] + 100 && f.src[1] > a.src[1] + 40 && f.right[1] > a.right[1] + 40 && Math.abs(f.slot[1] - (f.src[1] - 2)) <= 3 && f.img[1] > a.img[1] + 30, { before: { main: a.main[1], src: a.src[1], right: a.right[1], img: a.img[1] }, after: { main: f.main[1], src: f.src[1], right: f.right[1], img: f.img[1], slot: f.slot } });
    await ev(`document.getElementById('btnFold').click()`); await sleep(400);
  } else console.log('SKIP 结果页（未设置 UX_TASK_ID）');
  ck('无未捕获 JS 异常', errs.length === 0, errs.slice(0, 2));
  console.log(fails ? 'RESULT FAIL ' + fails : 'RESULT ALL PASS'); if (fails) process.exitCode = 1;
} catch (e) { console.log('ERR', e.stack || e); process.exitCode = 1; } finally { try { await browser?.close?.(); } catch {} }

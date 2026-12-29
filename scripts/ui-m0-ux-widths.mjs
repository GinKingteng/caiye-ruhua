#!/usr/bin/env node
// M0 多档视口走查（只能对隔离实例跑，或只读查看正式实例）：
//   PORT=7813 node scripts/ui-m0-ux-widths.mjs
//   PORT=7788 UX_TASK_ID=t_xxx node scripts/ui-m0-ux-widths.mjs   # 追加结果页多档走查（只读）
// 覆盖：首页/设置/结果页在 1440/1280/1180/1024/900/820/700/520 宽度下不横向溢出、
//       主入口可见、保存按钮在视口内、结果页按 820 断点左右并排/纵向堆叠。
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
const PORT = Number(process.env.PORT || 7813);
const BASE = `http://127.0.0.1:${PORT}`;
if (PORT === 7788 && process.env.UX_ALLOW_PROD !== '1' && process.env.UX_TASK_ID) {
  // 只读任务查看允许对正式实例运行；不做任何写入
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TASK_ID = process.env.UX_TASK_ID || '';
const widths = [1440, 1280, 1180, 1024, 900, 820, 700, 520];
let browser, fails = 0;
const ck = (name, cond, extra) => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); if (!cond) fails++; };
try {
  browser = await launchChrome({ headless: true, width: 1440, height: 1000, dpr: 1 });
  const page = await browser.openPage('about:blank');
  const errs = [];
  await page.send('Runtime.enable');
  page.on('Runtime.exceptionThrown', (p) => { try { errs.push((p.exceptionDetails.exception && p.exceptionDetails.exception.description) || p.exceptionDetails.text); } catch {} });
  await page.navigate(BASE + '/?uxwidths=' + Date.now(), 20000); await sleep(1800);
  const ev = async (s) => await page.evaluate(s);
  for (const w of widths) {
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(450);
    await ev(`(()=>{const n=document.getElementById('m0NewTask'); if(n) n.click();})()`); await sleep(450);
    const home = await ev(`(()=>{const q=s=>document.querySelector(s); const r=s=>{const e=q(s); if(!e) return null; const b=e.getBoundingClientRect(); return [Math.round(b.x),Math.round(b.y),Math.round(b.width),Math.round(b.height)]}; const vis=s=>{const e=q(s); if(!e) return false; const b=e.getBoundingClientRect(); const cs=getComputedStyle(e); return cs.display!=='none'&&cs.visibility!=='hidden'&&b.width>0&&b.height>0}; return {overflow:document.documentElement.scrollWidth>window.innerWidth+1, dz:vis('#m0Dz'), dzRect:r('#m0Dz')};})()`);
    ck('首页 ' + w + ' 无横向溢出', !home.overflow, home.overflow);
    ck('首页 ' + w + ' 主入口可见', home.dz, home.dzRect);
    await ev(`document.getElementById('btnSet').click()`); await sleep(700);
    const set = await ev(`(()=>{const q=s=>document.querySelector(s); const r=s=>{const e=q(s); if(!e) return null; const b=e.getBoundingClientRect(); return [Math.round(b.x),Math.round(b.y),Math.round(b.width),Math.round(b.height)]}; return {open:!!q('#setPage')&&!q('#setPage').hidden, overflow:document.documentElement.scrollWidth>innerWidth+1, save:r('#btnSetSave')};})()`);
    ck('设置 ' + w + ' 打开且无横向溢出', set.open && !set.overflow, { open: set.open, overflow: set.overflow });
    ck('设置 ' + w + ' 保存按钮在视口内', !!set.save && set.save[0] >= 0 && set.save[0] + set.save[2] <= w + 1, set.save);
    await ev(`document.getElementById('btnSetCancel')?.click()`); await sleep(400);
  }
  await page.send('Emulation.clearDeviceMetricsOverride');
  if (TASK_ID) {
    await ev(`localStorage.setItem('cyrh.m0.route.v1', JSON.stringify({primary:'web', taskId:${JSON.stringify(TASK_ID)}, checkPanel:null}))`);
    await page.navigate(BASE + '/?uxwidths2=' + Date.now(), 20000); await sleep(4000);
    for (const w of [1440, 1180, 1024, 900, 820, 700]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(450);
      const r = await ev(`(()=>{const q=s=>document.querySelector(s); const r=s=>{const e=q(s); if(!e) return null; const b=e.getBoundingClientRect(); return [Math.round(b.x),Math.round(b.y),Math.round(b.width),Math.round(b.height)]}; return {res:!!q('#m0Res')&&!q('#m0Res').hidden, overflow:document.documentElement.scrollWidth>innerWidth+1, src:r('#m0PaneSrc'), right:r('#m0PaneRight')};})()`);
      const side = w > 820;
      ck('结果页 ' + w + ' 无横向溢出', r.res && !r.overflow, { res: r.res, overflow: r.overflow });
      ck('结果页 ' + w + ' 布局符合断点', !!r.src && !!r.right && (side ? Math.abs(r.src[1] - r.right[1]) < 8 : r.right[1] >= r.src[1] + r.src[3] - 2), { src: r.src, right: r.right });
    }
  } else console.log('SKIP 结果页走查（未设置 UX_TASK_ID）');
  ck('无未捕获 JS 异常', errs.length === 0, errs.slice(0, 2));
  console.log(fails ? 'RESULT FAIL ' + fails : 'RESULT ALL PASS');
  if (fails) process.exitCode = 1;
} catch (e) { console.log('ERR', e.stack || e); process.exitCode = 1; } finally { try { await browser?.close?.(); } catch {} }

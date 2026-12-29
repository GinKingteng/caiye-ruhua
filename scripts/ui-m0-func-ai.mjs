#!/usr/bin/env node
// 裁页入画 · AI 生成原型页功能逐项验收（只读产品代码，不碰 7788/正式数据；自起隔离实例，全新数据=未配置模型）
// 覆盖：初始空态（无模型）、空输入拦截、草稿本地保存与刷新恢复、无模型生成引导到设置页、
//       先看网页版/直接出原型、Axure 9/11 切换、设计设定无输入提示、设计设定无 Key 时错误可见、按钮恢复可用。
// 用法：node scripts/ui-m0-func-ai.mjs
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
let pass = 0, fail = 0;
const ck = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
  else { fail++; console.log('FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
};
let browser = null, serverProc = null, isoDir = '', serverErr = '';

async function main() {
  isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-func-ai-'));
  const port = await freePort();
  if (port === 7788) throw new Error('freePort 返回正式端口，拒绝运行');
  const BASE = `http://127.0.0.1:${port}`;
  serverProc = spawn(process.execPath, [path.join(DIR, 'server.mjs')], {
    cwd: DIR,
    env: { ...process.env, PORT: String(port), PROTO_DATA: path.join(isoDir, 'data'), PROTO_OUT: path.join(isoDir, 'out'), PROTO_API_TOKEN: 'func-ai-' + Date.now(), PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', ZEE_PYTHON: '/usr/bin/python3' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  serverProc.stderr.on('data', (b) => { serverErr += String(b); });
  let up = false;
  for (let i = 0; i < 160; i++) { if (serverProc.exitCode !== null) break; try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch (e) { /* 启动中 */ } await sleep(150); }
  if (!up) throw new Error('隔离 server 未启动\n' + serverErr.slice(-1200));

  browser = await launchChrome({ headless: true, width: 1440, height: 1000, dpr: 1 });
  const page = await browser.openPage('about:blank');
  const ev = async (s) => await page.evaluate(s);
  await page.send('Runtime.enable');
  const exceptions = [];
  page.on('Runtime.exceptionThrown', (p) => { try { exceptions.push((p.exceptionDetails.exception && p.exceptionDetails.exception.description) || p.exceptionDetails.text || 'exception'); } catch (e) { exceptions.push('exception'); } });
  const waitFor = async (fn, ms, step = 200) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch (e) { /* 等 */ } await sleep(step); } return null; };

  const go = async () => {
    await page.navigate(BASE + '/?fa=' + Date.now(), 20000); await sleep(1400);
    if (!await waitFor(() => ev(`window.__m0Ready === true && !!document.getElementById('m0Nav')`), 15000, 200)) throw new Error('页面未就绪');
    await ev(`window.__M0__.openPrimary('ai'); true`); await sleep(600);
  };
  await go();
  const PROMPT = '做一个项目列表页，顶部有新建按钮和三个筛选标签，下面一张八行表格';
  const toast = async () => await ev(`(document.querySelector('#toast')||{}).textContent||''`);

  /* 初始态（全新数据没有模型） */
  const init = await ev(`(()=>{const q=s=>document.querySelector(s); const r=s=>{const e=q(s); if(!e)return null; const b=e.getBoundingClientRect(); return {x:Math.round(b.x),y:Math.round(b.y),w:Math.round(b.width),h:Math.round(b.height)};}; return {ta:r('#ta'), box:r('#aiPanel .ai-box'), ft:r('#aiPanel .ai-ft'), side:r('#side'), host:r('#wsAi .m0-ai-host'), note:(q('#aiNote')||{}).textContent||'', noteShown:!!q('#aiNote')&&!q('#aiNote').hidden, genDisabled:q('#btnAiGo').disabled, modelVal:q('#aiModel').value, modelDisabled:q('#aiModel').disabled, overflowX:document.documentElement.scrollWidth>innerWidth+1};})()`);
  ck('A1 AI 页输入框、底部工具栏、侧栏都在视口内且无横向溢出', !!init.ta && init.ta.h >= 200 && !!init.ft && init.ft.y + init.ft.h <= 1000 && init.overflowX === false, { ta: init.ta, ft: init.ft, overflowX: init.overflowX });
  ck('A2 AI 内容贴侧栏右侧（无居中大空白）并铺满可用宽度', !!init.host && (init.host.x - init.side.x - init.side.w) >= 0 && (init.host.x - init.side.x - init.side.w) <= 40 && init.host.w >= 1000, { host: init.host, side: init.side });
  ck('A3 未配置模型时有黄色引导提示，生成按钮仍可点（点了会引导去设置）', init.noteShown === true && /还没有可用模型/.test(init.note) && init.genDisabled === false && init.modelDisabled === true, { noteShown: init.noteShown, genDisabled: init.genDisabled, modelDisabled: init.modelDisabled });

  /* 空输入 */
  await ev(`document.getElementById('btnAiGo').click(); true`); await sleep(350);
  ck('B1 空输入点生成：提示「先写一句要什么页面」并把焦点放回输入框', (await toast()).includes('先写一句要什么页面') && (await ev(`document.activeElement && document.activeElement.id`)) === 'ta', { toast: await toast() });

  /* 草稿 */
  await ev(`(()=>{const t=document.getElementById('ta'); t.value=${JSON.stringify(PROMPT)}; t.dispatchEvent(new Event('input',{bubbles:true}));})(); true`); await sleep(200);
  const draft = await ev(`(localStorage.getItem('cyrh.draft.v1')||'').slice(0, 24)`);
  ck('B2 输入的需求即时存成本地草稿', draft.length > 0, draft);

  /* 无模型点生成 → 引导设置页 */
  await ev(`document.getElementById('btnAiGo').click(); true`); await sleep(1500);
  const noModel = await ev(`({toast:(document.querySelector('#toast')||{}).textContent||'', setShown:!document.getElementById('setPage').hidden, sec:(document.querySelector('#setNav button.on')||{}).dataset?.sec||''})`);
  ck('B3 无模型点生成：提示后自动打开设置页的「模型」分栏', /还没有可用的模型/.test(noModel.toast) && noModel.setShown === true && noModel.sec === 'model', noModel);
  await ev(`document.getElementById('btnSetBack').click(); true`); await sleep(500);

  /* 模式切换 + Axure 9/11 */
  await ev(`document.querySelector('#mode button[data-mode="rp"]').click(); true`); await sleep(250);
  const rp1 = await ev(`({on:(document.querySelector('#mode button.on')||{}).dataset?.mode||'', segShown:getComputedStyle(document.getElementById('genSeg')).display!=='none'})`);
  await ev(`document.querySelector('#genSeg button[data-rp="11"]').click(); true`); await sleep(200);
  const rp11 = await ev(`(document.querySelector('#genSeg button.on')||{}).dataset?.rp||''`);
  await ev(`document.querySelector('#mode button[data-mode="html"]').click(); true`); await sleep(200);
  const rp0 = await ev(`(document.querySelector('#mode button.on')||{}).dataset?.mode||''`);
  ck('B4 生成方式：先看网页版/直接出原型可切换，直接出原型时可选 Axure 9/11', rp1.on === 'rp' && rp1.segShown === true && rp11 === '11' && rp0 === 'html', { rp1, rp11, rp0 });

  /* 设计设定：空输入 */
  await ev(`(()=>{const t=document.getElementById('ta'); t.value=''; t.dispatchEvent(new Event('input',{bubbles:true}));})(); true`); await sleep(150);
  await ev(`document.getElementById('btnDesign').click(); true`); await sleep(350);
  ck('B5 没写需求就点设计设定：提示先写清需求', (await toast()).includes('先写清楚页面需求'), await toast());

  /* 设计设定：有需求但没 Key → 错误要让用户看得见、按钮恢复 */
  await ev(`(()=>{const t=document.getElementById('ta'); t.value=${JSON.stringify(PROMPT)}; t.dispatchEvent(new Event('input',{bubbles:true}));})(); true`); await sleep(150);
  await ev(`document.getElementById('btnDesign').click(); true`); await sleep(2600);
  const df = await ev(`(()=>{const r=document.getElementById('designRow'), m=document.getElementById('dRowMsg'); return {rowShown:!!r&&!r.hidden, msgShown:!!m&&getComputedStyle(m).display!=='none'&&(m.textContent||'').trim().length>0, msg:(m?m.textContent:'').slice(0,80), toast:(document.querySelector('#toast')||{}).textContent||'', btnDisabled:document.getElementById('btnDesign').disabled};})()`);
  ck('B6 没配 Key 点设计设定：错误提示可见（设计区域展开或 toast），按钮恢复可点', (df.msgShown === true || df.toast.length > 0) && df.btnDisabled === false, df);

  /* 刷新后草稿恢复 */
  await go();
  const taVal = await ev(`(document.getElementById('ta')||{}).value||''`);
  ck('B7 刷新后输入框草稿还在', taVal.includes('项目列表页'), taVal.slice(0, 24));

  ck('E1 全程无 Runtime 未捕获异常', exceptions.length === 0, exceptions.slice(0, 2));
  console.log('SUMMARY pass=' + pass + ' fail=' + fail + ' RESULT ' + (fail ? 'FAIL' : 'ALL PASS'));
  return fail ? 1 : 0;
}

let code = 1;
try { code = await main(); } catch (e) { console.log('ERR ' + (e && e.stack || e)); code = 1; }
finally {
  try { await browser?.close?.(); } catch (e) { /* 忽略 */ }
  try { if (serverProc && serverProc.exitCode === null) { serverProc.kill('SIGTERM'); await sleep(400); if (serverProc.exitCode === null) serverProc.kill('SIGKILL'); } } catch (e) { /* 忽略 */ }
  try { if (isoDir) fs.rmSync(isoDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  process.exit(code);
}

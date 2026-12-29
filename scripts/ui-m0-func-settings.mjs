#!/usr/bin/env node
// 裁页入画 · 设置页功能逐项验收（只读产品代码，不碰 7788/正式数据；自起隔离实例）
// 覆盖：四个分栏切换与内容、通用语言/统计、模型列表/添加、保存写盘、语言切换即时生效、
//       脏标记 + 返回确认（拒绝/确认）、产物分栏与 Axure 版本保存、关于分栏内容、测试选中模型的状态反馈。
// 用法：node scripts/ui-m0-func-settings.mjs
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

let browser = null, serverProc = null, isoDir = '';
let token = '', BASE = '';
let serverErr = '';

async function api(p) {
  const r = await fetch(BASE + p, { headers: { 'X-Caiye-Token': token } });
  const t = await r.text(); try { return JSON.parse(t); } catch (e) { return t; }
}

async function main() {
  isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-func-settings-'));
  const port = await freePort();
  if (port === 7788) throw new Error('freePort 返回正式端口，拒绝运行');
  BASE = `http://127.0.0.1:${port}`; token = 'func-settings-' + Date.now();
  serverProc = spawn(process.execPath, [process.argv[1].replace(/scripts[\\/].*$/, 'server.mjs')], {
    cwd: DIR,
    env: { ...process.env, PORT: String(port), PROTO_DATA: path.join(isoDir, 'data'), PROTO_OUT: path.join(isoDir, 'out'), PROTO_API_TOKEN: token, PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', ZEE_PYTHON: '/usr/bin/python3' },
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
  const waitFor = async (fn, ms, step = 250) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch (e) { /* 等 */ } await sleep(step); } return null; };

  await page.navigate(BASE + '/?fs=' + Date.now(), 20000);
  await sleep(1400);
  if (!await waitFor(() => ev(`window.__m0Ready === true && !!document.getElementById('btnSet')`), 15000, 200)) throw new Error('页面未就绪');

  const openSet = async () => { await ev(`document.getElementById('btnSet').click(); true`); await sleep(700); };
  const closeSet = async () => { await ev(`(()=>{ const b=document.getElementById('btnSetBack'); if(b) b.click(); })(); true`); await sleep(450); };
  await openSet();

  /* --- 分栏 --- */
  const initSec = await ev(`(document.querySelector('#setNav button.on')||{}).dataset?.sec || ''`);
  ck('F1 打开设置默认进入「模型」分栏，标题为「设置」', initSec === 'model' && (await ev(`document.getElementById('setTitle').textContent`)) === '设置', { initSec });
  const secs = ['general', 'model', 'out', 'about']; const secRes = {};
  for (const sec of secs) {
    await ev(`document.querySelector('#setNav button[data-sec="${sec}"]').click(); true`); await sleep(sec === 'about' ? 700 : 250);
    secRes[sec] = await ev(`(()=>{ const on=(document.querySelector('#setNav button.on')||{}).dataset?.sec||''; const shown=[...document.querySelectorAll('.set-sec')].filter(s=>getComputedStyle(s).display!=='none').map(s=>s.dataset.sec); return {on, shown}; })()`);
  }
  ck('F2 四个分栏（通用/模型/产物/关于）都能打开且只显示对应内容', secs.every((x) => secRes[x].on === x && secRes[x].shown.length === 1 && secRes[x].shown[0] === x), secRes);

  /* --- 通用 --- */
  await ev(`document.querySelector('#setNav button[data-sec="general"]').click(); true`); await sleep(300);
  const gen = await ev(`(()=>{const q=s=>document.querySelector(s); const o=q('#cfgLang'); return {lang:o?o.value:'', opts:o?[...o.options].map(x=>x.value):[], usage:!!q('#cfgUsage'), usageChecked:q('#cfgUsage')?q('#cfgUsage').checked:null};})()`);
  ck('F3 通用栏有语言（自动/简中/英文）与匿名统计开关', gen.opts.join(',') === 'auto,zh-CN,en-US' && gen.usage === true, gen);

  /* --- 模型 --- */
  await ev(`document.querySelector('#setNav button[data-sec="model"]').click(); true`); await sleep(300);
  const mdl = await ev(`(()=>{const q=s=>document.querySelector(s); const cards=[...document.querySelectorAll('#modelList .mcard')]; return {cards:cards.length, list:!!q('#modelList'), modes:q('#cfgAiMode')?[...q('#cfgAiMode').options].map(o=>o.value):[], addBtn:!!q('#btnAddModel'), testBtn:!!q('#btnTestModel')};})()`);
  ck('F4 模型栏：有模型列表区、生成方式 4 档、添加/测试按钮在位', mdl.list && mdl.modes.join(',') === 'auto,spec,chunked,single' && mdl.addBtn && mdl.testBtn, mdl);

  const cfgBefore = await api('/api/config');
  await ev(`document.getElementById('btnAddModel').click(); true`); await sleep(400);
  const added = await ev(`(()=>{const q=s=>document.querySelector(s); const cards=[...document.querySelectorAll('#modelList .mcard')]; const exp=q('#modelList .mcard.exp'); return {cards:cards.length, expInputs:exp?exp.querySelectorAll('[data-f]').length:0, dirty:q('#setDirty')?!q('#setDirty').hidden:null};})()`);
  ck('F5 点「＋ 添加一个模型」出现可编辑的模型卡（字段齐全）并提示有改动未保存', added.expInputs >= 5 && added.dirty === true, added);

  await ev(`document.getElementById('btnSetSave').click(); true`); await sleep(1200);
  const afterSave1 = await ev(`(()=>{const q=s=>document.querySelector(s); return {hidden:q('#setPage')?q('#setPage').hidden:null, toast:(q('#toast')||{}).textContent||''};})()`);
  const cfgAfter1 = await api('/api/config');
  ck('F6 点保存：设置页关闭、提示已保存、模型列表写盘', afterSave1.hidden === true && /保存/.test(afterSave1.toast) && (cfgAfter1.models || []).length === added.cards, { hidden: afterSave1.hidden, toast: afterSave1.toast, models: (cfgAfter1.models || []).length, expect: added.cards });

  /* --- 语言切换（保存后即时生效，再切回中文） --- */
  await openSet();
  await ev(`document.querySelector('#setNav button[data-sec="general"]').click(); true`); await sleep(250);
  await ev(`(()=>{ const s=document.getElementById('cfgLang'); s.value='en-US'; s.dispatchEvent(new Event('change',{bubbles:true})); })(); true`); await sleep(200);
  const dirtyLang = await ev(`(document.getElementById('setDirty')||{}).hidden === false`);
  ck('F7 改语言后出现「有改动未保存」', dirtyLang === true);
  await ev(`document.getElementById('btnSetSave').click(); true`); await sleep(900);
  const langRes = await ev(`({htmlLang:document.documentElement.lang||'', title:document.getElementById('setTitle').textContent})`);
  const cfgLang = await api('/api/config');
  ck('F8 保存语言为 English 后界面切为英文（html lang=en-US）', langRes.htmlLang === 'en-US' && (cfgLang.uiLang === 'en-US' || cfgLang.language === 'en-US'), { langRes, cfgLang: cfgLang.uiLang || cfgLang.language });
  // 切回中文
  await openSet();
  const enTitle = await ev(`document.getElementById('setTitle').textContent`);
  await ev(`document.querySelector('#setNav button[data-sec="general"]').click(); true`); await sleep(250);
  await ev(`(()=>{ const s=document.getElementById('cfgLang'); s.value='zh-CN'; s.dispatchEvent(new Event('change',{bubbles:true})); })(); true`); await sleep(200);
  await ev(`document.getElementById('btnSetSave').click(); true`); await sleep(900);
  const backZh = await ev(`({htmlLang:document.documentElement.lang||''})`);
  ck('F9 英文设置页文字已翻译，切回简体中文生效', enTitle !== '设置' && backZh.htmlLang === 'zh-CN', { enTitle, backZh });

  /* --- 脏标记 + 返回确认 --- */
  await openSet();
  await ev(`document.querySelector('#setNav button[data-sec="model"]').click(); true`); await sleep(250);
  const modeBefore = await ev(`document.getElementById('cfgAiMode').value`);
  await ev(`(()=>{ const s=document.getElementById('cfgAiMode'); s.value = s.value==='single' ? 'chunked' : 'single'; s.dispatchEvent(new Event('change',{bubbles:true})); })(); true`); await sleep(200);
  const dirtyMode = await ev(`(document.getElementById('setDirty')||{}).hidden === false`);
  ck('F10 改生成方式后出现「有改动未保存」', dirtyMode === true);
  await ev(`window.__origConfirm = window.confirm; window.confirm = () => false; true`);
  await ev(`document.getElementById('btnSetBack').click(); true`); await sleep(350);
  const stay = await ev(`!document.getElementById('setPage').hidden`);
  await ev(`window.confirm = () => true; true`);
  await ev(`document.getElementById('btnSetBack').click(); true`); await sleep(500);
  const gone = await ev(`document.getElementById('setPage').hidden`);
  ck('F11 返回时：确认框点取消留在设置页，点确定才关闭', stay === true && gone === true, { stay, gone });
  await openSet(); await sleep(300);
  const modeRestored = await ev(`document.getElementById('cfgAiMode').value`);
  ck('F12 未保存的改动被丢弃（重开恢复原值）', modeRestored === modeBefore, { modeBefore, modeRestored });

  /* --- 产物分栏 --- */
  await ev(`document.querySelector('#setNav button[data-sec="out"]').click(); true`); await sleep(300);
  const out = await ev(`(()=>{const q=s=>document.querySelector(s); return {outVal:q('#cfgOut')?q('#cfgOut').value:'', pick:!!q('#btnPickOut'), rp:[...document.querySelectorAll('#rpSeg button')].map(b=>b.dataset.rp)};})()`);
  ck('F13 产物栏显示保存位置输入框、更改按钮与 Axure 9/11 切换', out.outVal.length > 0 && out.pick && out.rp.join(',') === '9,11', out);
  const rpBefore = await ev(`(document.querySelector('#rpSeg button.on')||{}).dataset.rp||''`);
  const rpTarget = rpBefore === '9' ? '11' : '9';
  await ev(`document.querySelector('#rpSeg button[data-rp="${rpTarget}"]').click(); true`); await sleep(200);
  const rpDirty = await ev(`(document.getElementById('setDirty')||{}).hidden === false`);
  await ev(`document.getElementById('btnSetSave').click(); true`); await sleep(900);
  const cfgRp = await api('/api/config');
  ck('F14 切换 Axure 版本后保存写盘（脏标记已提示）', rpDirty === true && String(cfgRp.rpVersion) === rpTarget, { rpBefore, rpTarget, rp: cfgRp.rpVersion });

  /* --- 关于 --- */
  await openSet();
  await ev(`document.querySelector('#setNav button[data-sec="about"]').click(); true`); await sleep(700);
  const about = await ev(`(()=>{const q=s=>document.querySelector(s); return {text:(q('#setAbout')?q('#setAbout').textContent:'').replace(/\\s+/g,' ').slice(0,120), upd:!!q('#btnCheckUpdate'), site:!!q('#btnOpenSite')};})()`);
  ck('F15 关于栏显示版本信息（异步加载成功），有检查更新与官网按钮', about.text.length > 0 && !/读取中/.test(about.text) && about.upd && about.site, about);

  /* --- 测试选中模型的状态反馈（不判在线是否连通） --- */
  await ev(`document.querySelector('#setNav button[data-sec="model"]').click(); true`); await sleep(250);
  await ev(`document.getElementById('btnTestModel').click(); true`); await sleep(900);
  const testOut = await ev(`(document.getElementById('modelTestOut')||{}).textContent||''`);
  ck('F16 点「测试选中的」有明确状态反馈（正在试/没通/先加模型/通了）', testOut.length > 0, testOut.slice(0, 60));
  await closeSet();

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

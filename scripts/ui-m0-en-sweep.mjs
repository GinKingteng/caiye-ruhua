#!/usr/bin/env node
// 裁页入画 · 英文界面残留扫描（隔离实例，随机端口；绝不连接 7788 / 正式数据目录）
// 用法："<App>/Contents/Resources/bin/node" scripts/ui-m0-en-sweep.mjs [--json out.json]
// 覆盖：首页/上传区、设置四栏、HTML 转原型 + 按操作还原扫描、设计检查准备/预览/结果、m0 结果对照页；
//       可见中文文本 + 运行时属性(title/placeholder/aria-label/alt) + 动态句词典校验 + 900/1261/1440 溢出；
// 分类：ui(界面文案，必须为 0，scene.js 除外)、scene(scene.js 待接线，另行统计)、content(用户/来源内容，豁免)。
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import net from 'node:net'; import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const HAS = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const pyenv = '/Applications/裁页入画.app/Contents/Resources/pyenv';
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : '';

const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-en-sweep-'));
const port = await freePort();
if (port === 7788) throw new Error('7788');
const BASE = 'http://127.0.0.1:' + port;
const env = {
  ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
  PROTO_API_TOKEN: 'sweep-' + Date.now(), PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage',
  PROTO_UI_LANG: 'en-US', ZEE_PYTHON: pyenv + '/python/bin/python3', PYTHONPATH: pyenv + '/site',
};
const srv = spawn(process.execPath, [path.join(DIR, 'server.mjs')], { cwd: DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
let srvErr = ''; srv.stderr.on('data', (b) => { srvErr += String(b); });
let up = false;
for (let i = 0; i < 200; i++) { try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch {} await sleep(150); }
if (!up) { console.error('server 未启动\n' + srvErr.slice(-1200)); process.exit(1); }
let browser;
const report = { ui: [], scene: [], content: 0, states: {}, dynamic: [], overflow: [], langRestore: false, userContentKept: false };
try {
  browser = await launchChrome({ headless: true, width: 1440, height: 1000, dpr: 1 });
  const page = await browser.openPage('about:blank');
  const ev = (s) => page.evaluate(s);
  await page.navigate(BASE + '/?sweep=' + Date.now(), 20000); await sleep(1800);
  const DUMP = `(() => {
    const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;
    const out = [];
    const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const klass = (el) => {
      if (el.closest('.sc-ilabel,.sc-why,.sc-oscenes,.sc-fileinfo')) return 'content'; // 卡片标签/副行/文件名：含来源页面名（内容）
      if (el.closest('#sceneView [data-sid],#sceneView .sc-gbulk,#sceneView .sc-thumb')) return 'content'; // 复选框/缩略图 aria 里带来源画面名（内容）
      if (el.closest('#sceneView')) return 'scene';
      if (el.closest('[data-no-i18n]')) return 'content';
      if (el.closest('.ck-issue-title,.ck-issue-meta,.ck-detail,.ck-d-desc,.ck-quote,.ck-suggest,.ck-kv2,.ck-ev,.ck-detail .v,.m0-pg,#m0ResName,.m0-art,.m0-pg,[id="m0PageBar"]')) return 'content';
      if (el.closest('textarea,input,select')) return 'content'; // 用户输入/选项（模型名等）不扫
      return 'ui';
    };
    const desc = (p) => Array.from(function*(){ let q=p; for(let i=0;i<5&&q&&q.tagName;i++){ yield (q.id?'#'+q.id:(typeof q.className==='string'&&q.className.trim()?'.'+q.className.trim().split(/\\s+/).slice(0,2).join('.'):q.tagName)); q=q.parentElement; } }()).join(' < ');
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) {
      const s = (n.nodeValue || '').trim(); if (!s || !CJK.test(s)) continue; const p = n.parentElement; if (!p || !vis(p)) continue;
      if (p.closest('script,style,noscript,code,pre')) continue;
      const k = klass(p); if (k === 'content') { out.push({ kind: 'content' }); continue; }
      out.push({ kind: k, type: 'text', text: s.slice(0, 200), at: desc(p) });
    }
    for (const el of document.querySelectorAll('[title],[placeholder],[aria-label],[alt]')) {
      if (!vis(el)) continue;
      const k = klass(el);
      for (const a of ['title', 'placeholder', 'aria-label', 'alt']) {
        const v = el.getAttribute(a); if (!v || !CJK.test(v)) continue;
        if (k === 'content') { out.push({ kind: 'content' }); continue; }
        out.push({ kind: k, type: 'attr:' + a, text: v.slice(0, 200), at: el.tagName + (el.id ? '#' + el.id : '') });
      }
    }
    return out;
  })()`;
  const seen = new Set();
  const snap = async (name) => {
    await sleep(350);
    const rows = await ev(DUMP);
    const cnt = { ui: 0, scene: 0, content: 0 };
    for (const r of rows) {
      if (r.kind === 'content') { cnt.content++; continue; }
      cnt[r.kind]++;
      const key = r.kind + '|' + r.type + '|' + r.text;
      if (seen.has(key)) continue; seen.add(key);
      report[r.kind].push({ state: name, ...r });
    }
    report.states[name] = cnt;
    console.log(`# ${name}: UI=${cnt.ui} scene=${cnt.scene} content=${cnt.content}`);
  };
  await snap('home');
  await ev(`document.getElementById('btnSet').click()`); await sleep(700); await snap('settings');
  await ev(`document.getElementById('btnSetBack').click()`); await sleep(400);
  await ev(`document.querySelector('#m0Nav button[data-primary="web"]').click()`); await sleep(500); await snap('html');
  // 中文文件名样本：任务名属于用户内容，英文模式下必须原样保留
  const fixture = fs.readFileSync(path.join(DIR, 'tests/fixtures/interact-tabs.html'), 'utf8');
  await ev(`(()=>{ const b=document.querySelector('#m0Methods .m0-method[data-method="snapshot"]'); if(b) b.click(); })()`); await sleep(300);
  await ev(`(()=>{ const html=${JSON.stringify(fixture)}; const inp=document.getElementById('m0FileIn'); if(!inp) return; const dt=new DataTransfer(); dt.items.add(new File([html],'中文任务样本.html',{type:'text/html'})); inp.files=dt.files; inp.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  for (let i = 0; i < 300; i++) { if (await ev(`document.querySelectorAll('#sceneView .sc-item').length`)) break; await sleep(400); }
  await snap('scene-scan');
  const taskName = await ev(`(()=>{const el=document.querySelector('#taskList .task[data-id] .t-t span[data-no-i18n]')||document.querySelector('#taskList .nm'); return el?el.textContent.trim():''; })()`);
  report.userContentKept = /中文任务样本/.test(taskName);
  console.log('# 用户内容保留（中文任务名）:', report.userContentKept ? 'PASS' : 'FAIL', JSON.stringify(taskName));
  // 悬停/聚焦/输入候选（D 线）：用 focus-input.html 重扫，覆盖分组说明、默认不勾选说明条、卡片副行与标签
  const fi2 = path.join(DIR, 'tests/fixtures/focus-input.html');
  if (fs.existsSync(fi2)) {
    await ev(`(()=>{ const html=${JSON.stringify(fs.readFileSync(fi2, 'utf8'))}; const inp=document.getElementById('m0FileIn'); if(!inp) return; const dt=new DataTransfer(); dt.items.add(new File([html],'focus-input.html',{type:'text/html'})); inp.files=dt.files; inp.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    for (let i = 0; i < 300; i++) { if (await ev(`document.querySelectorAll('#sceneView .sc-item').length > 0 && /focus-input/.test((document.querySelector('#sceneView [data-r="fname"]')||{}).textContent||'')`)) break; await sleep(400); }
    await sleep(400); await snap('scene-hover-input');
  }
  // 设计检查：准备（含 drop 提示）→ 选文件 → 预览 → 结果
  await ev(`document.querySelector('#m0Nav button[data-primary="check"]').click()`); await sleep(1000); await snap('checkup-prepare');
  const pageHtml = fs.readFileSync(path.join(DIR, 'checkup/tests/fixtures/checkup/page.html'), 'utf8');
  await ev(`(()=>{ const inp=document.getElementById('ckProtoFile'); if(!inp) return; const dt=new DataTransfer(); dt.items.add(new File([${JSON.stringify(pageHtml)}],'page.html',{type:'text/html'})); inp.files=dt.files; inp.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await sleep(900); await snap('checkup-picked');
  await ev(`(()=>{const b=document.querySelector('[data-act="start-check"]'); if(b&&!b.disabled) b.click();})()`);
  for (let i = 0; i < 120; i++) { if (await ev(`document.getElementById('checkupView').dataset.step`) === 'preview') break; await sleep(400); }
  await snap('checkup-preview');
  await ev(`(()=>{const b=document.querySelector('#checkupView [data-act="confirm-start"]'); if(b) b.click();})()`);
  for (let i = 0; i < 400; i++) { if (await ev(`document.getElementById('checkupView').dataset.step`) === 'result') break; await sleep(500); }
  await snap('checkup-result');
  // 结果对照页：HTML 转原型 → 按操作还原 → 生成 → 结果
  await ev(`document.querySelector('#m0Nav button[data-primary="web"]').click()`); await sleep(700);
  await ev(`(()=>{ for (const c of document.querySelectorAll('#sceneView [data-r="list"] input[type=checkbox]')) if (!c.checked && !c.disabled) c.click(); for (const r of ['layCollection','layFlat']) { const c=document.querySelector('#sceneView .sc-layout input[data-r="'+r+'"]'); if (c && !c.checked) c.click(); } })()`);
  await sleep(400);
  await ev(`(()=>{const b=document.querySelector('#sceneView [data-r="go"]'); if(b) b.click();})()`);
  for (let i = 0; i < 400; i++) { if (await ev(`(()=>{const a=Array.from(document.querySelectorAll('#m0ArtBar .m0-art')); return a.length>0 && a.every(b=>b.querySelector('.m0-st.done')||b.querySelector('.m0-st.failed'));})()`)) break; await sleep(700); }
  await snap('result-default');
  // 动态句词典校验（toast/confirm/进度 的运行时拼接）
  const samples = ['连接中断，正在重试（1/2）','已等待 12 秒','没覆盖到的需求（3 条）','已停下（收掉 2 个进程）','已切换到第 2 版','有 2 份多页原型没有生成成功。 可点右上角「重选画面」少选几个再试。','每个任务最多记住 6 个产物的查看位置，已淘汰最早的 1 个','模型：默认','第 1 / 4 步','01 初始页面','文件数量超过上限（最多 500 个）','文件夹总大小超过 40 MB 上限'];
  const tRes = await ev(`(()=>{const arr=${JSON.stringify(samples)}; return arr.map(s=>[s, window.t(s)]);})()`);
  report.dynamic = tRes.map(([zh, en]) => ({ zh, en, pureEn: !HAS.test(en) && /[A-Za-z]/.test(en) || en === zh }));
  console.log('# 动态句：', report.dynamic.filter(x => x.zh !== x.en && x.pureEn && !HAS.test(x.en)).length + '/' + report.dynamic.length, '已英文化（未被词典覆盖的见 json）');
  // 切回中文精确还原
  const restored = await ev(`(()=>{ window.__i18n.setLang('zh-CN'); const ok = document.querySelector('#m0Nav button[data-primary="web"]').textContent.trim() === 'HTML 转原型' && document.querySelector('#m0Nav button[data-primary="check"]').textContent.trim() === '设计检查'; window.__i18n.setLang('en-US'); return ok; })()`);
  report.langRestore = restored;
  console.log('# 切回中文还原:', restored ? 'PASS' : 'FAIL');
  // 900/1261/1440 不溢出、不截断
  for (const w of [1440, 1261, 900]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    const o = await ev(`(()=>({ vw: innerWidth, doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, main: (()=>{const m=document.querySelector('#main'); return m?{sw:m.scrollWidth,cw:m.clientWidth}:null;})() }))()`);
    const bad = o.doc > o.vw + 1 || (o.main && o.main.sw > o.main.cw + 1);
    report.overflow.push({ width: w, ...o, bad });
    console.log('# 宽度', w, bad ? 'OVERFLOW' : 'OK', JSON.stringify(o));
  }
  await page.send('Emulation.clearDeviceMetricsOverride');
} catch (e) {
  console.error('SWEEP ERROR', e && e.stack || e); process.exitCode = 1;
} finally {
  try { if (browser) await browser.close(); } catch {}
  try { srv.kill('SIGTERM'); } catch {}
  try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(report, null, 1));
console.log('SUMMARY UI=' + report.ui.length + ' scene=' + report.scene.length + ' contentExempt=' + report.content + ' dynamicUncovered=' + report.dynamic.filter(x => HAS.test(x.en)).length + ' overflow=' + report.overflow.filter(x => x.bad).length + ' userContentKept=' + report.userContentKept + ' langRestore=' + report.langRestore);
if (report.ui.length) {
  console.log('--- UI 残留（scene 除外，应为 0）---');
  for (const x of report.ui.slice(0, 40)) console.log(`[${x.state}] ${x.type} ${JSON.stringify(x.text)} :: ${x.at}`);
}
if (report.scene.length) console.log('--- scene.js 残留（另行统计）---\n' + report.scene.slice(0, 60).map(x => `[${x.state}] ${x.type} ${JSON.stringify(x.text)} :: ${x.at}`).join('\n'));

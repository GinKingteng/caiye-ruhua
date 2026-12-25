/**
 * M0「按页面还原」内置自动多页端到端回归（仅对隔离实例运行，不要对正式数据目录/正式实例运行）：
 *   PORT=7814 PROTO_DATA=/tmp/xxx PROTO_OUT=/tmp/xxx node scripts/ui-m0-auto-e2e.mjs
 * 验证：两种还原方式入口、无「重置联动」、帮助说明两项、Axure 版本选择、
 *       选文件即自动扫描多页并进入左右布局 → 生成后右栏为多页可切页 Axure 结果 → 切 Axure 9 复用/重新生成。
 */
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
import fs from 'node:fs';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PORT = Number(process.env.PORT || 7814);
const BASE = `http://127.0.0.1:${PORT}`;
if (PORT === 7788) { console.error('拒绝在正式实例上运行'); process.exit(2); }
const html = fs.readFileSync(new URL('../tests/fixtures/interact-tabs.html', import.meta.url), 'utf8');
const save = (p, img) => { if (img) fs.writeFileSync(p, Buffer.isBuffer(img) ? img : Buffer.from(String(img), 'base64')); };
let browser, page, tid = '';
try {
  browser = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
  page = await browser.openPage('about:blank');
  await page.navigate(BASE + '/?autoe2e=' + Date.now(), 20000); await sleep(1500);
  const ev = async (s, isText) => { const r = await page.evaluate(s); if (r == null) return null; const o = JSON.parse(r); if (isText) { o.txt = await page.evaluate('document.body.innerText'); } return o; };
  let r = await ev(`JSON.stringify((()=>{const methods=Array.from(document.querySelectorAll('#m0Methods .m0-method')).map(b=>({m:b.dataset.method,t:b.textContent.trim()}));return {methods,link:!!document.getElementById('m0Link'),model:(()=>{const s=document.getElementById('aiModel');return s?Array.from(s.options).map(o=>o.textContent):[];})(),title:(document.getElementById('aiModel')||{}).title||''};})())`, true);
  const fails = [];
  const ck = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fails.push(name); };
  ck('两种还原方式：按页面还原 / 按操作还原', r.methods.map(x => x.m).join(',') === 'local,snapshot' && r.methods.map(x => x.t).join('|') === '按页面还原|按操作还原');
  ck('重复的“重置联动”入口已移除', !r.link && !r.txt.includes('重置联动'));
  ck('AI 页模型下拉标明“模型：”（或无模型禁用）', r.model.length > 0 && r.model.every(t => t.startsWith('模型：') || t === '尚未配置模型') && r.title.includes('设置 → 模型'));
  // 帮助说明
  await page.evaluate(`document.getElementById('m0ModeHelpBtn').click()`); await sleep(250);
  const help = await ev(`JSON.stringify((()=>{const c=document.querySelector('#m0ModeHelpMask .m0-help-card');return {open:!document.getElementById('m0ModeHelpMask').hidden,secs:Array.from(c.querySelectorAll('.m0-help-sec b')).map(x=>x.textContent)};})())`);
  ck('两种还原方式帮助说明齐全', help.open && help.secs.join('|') === '按页面还原|按操作还原');
  await page.evaluate(`document.getElementById('m0ModeHelpX').click()`); await sleep(200);
  // 默认即「按页面还原」（内置自动识别多页）
  await page.evaluate(`document.querySelector('#m0Methods .m0-method[data-method="local"]').click()`); await sleep(250);
  r = await ev(`JSON.stringify({go:document.getElementById('m0Go').textContent,opt:document.getElementById('m0Opts').innerText,note:document.getElementById('m0ModeNote').textContent})`);
  console.log('FORM', JSON.stringify(r));
  ck('按页面还原有 Axure 版本选择和正确文案', /Axure 版本/.test(r.opt) && /Axure 9/.test(r.opt) && r.go.includes('按页面还原') && r.note.includes('按页面还原'));
  save('/tmp/m0-auto-e2e-form.png', await page.screenshot({ format: 'png' }));
  // 选文件即扫描：左原网页，右生成占位
  await page.evaluate(`(()=>{const html=${JSON.stringify(html)};const inp=document.getElementById('m0FileIn');const dt=new DataTransfer();dt.items.add(new File([html],'auto-e2e.html',{type:'text/html'}));inp.files=dt.files;inp.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  let early = {};
  for (let i = 0; i < 30; i++) { await sleep(300); early = await ev(`JSON.stringify((()=>{const cur=window.__M0__.state.cur;const res=document.getElementById('m0Res');const img=document.querySelector('#m0Res img');const ws=document.getElementById('wsResult');return {wsRes:!!ws&&!ws.hidden,wsFile:!document.getElementById('wsFile').hidden,wsErr:!!(document.getElementById('m0Banner')&&!document.getElementById('m0Banner').hidden),err:(document.getElementById('m0Banner')||{}).textContent||'',tid:cur&&cur.task&&cur.task.id,method:cur&&cur.task&&cur.task.method,artMethods:(cur&&cur.artifacts||[]).map(a=>a.method),imgs:img?[img.naturalWidth||0,img.naturalHeight||0]:[],rhd:(document.getElementById('m0RhdHint')||{}).textContent||'',run:!!window.__M0__.state.running};})())`); if (early.tid) tid = early.tid; if (early.wsRes || early.wsErr) break; }
  console.log('EARLY', JSON.stringify(early).slice(0, 360));
  ck('按页面还原创建任务并直接进入左右对照工作区（左侧原网页可看）', early.wsRes && !early.wsFile && !early.wsErr && (early.method === 'standard' || (early.artMethods || []).includes('standard')) && !!early.tid);
  if (early.tid) tid = early.tid;
  save('/tmp/m0-auto-e2e-early.png', await page.screenshot({ format: 'png' }));
  // 等完成
  let done = {};
  for (let i = 0; i < 200; i++) { await sleep(700); done = await ev(`JSON.stringify((()=>{const cur=window.__M0__.state.cur;const arts=cur&&cur.artifacts||[];const img=Array.from(document.querySelectorAll('#m0Res img')).filter(x=>x.offsetWidth>0).map(x=>[x.naturalWidth||0,x.naturalHeight||0]);const pb=document.getElementById('m0PageBar');return {wsRes:!document.getElementById('wsResult').hidden,wsErr:!!(document.getElementById('m0Banner')&&!document.getElementById('m0Banner').hidden),err:(document.getElementById('m0Banner')||{}).textContent||'',tid:cur&&cur.task&&cur.task.id,arts:arts.map(a=>({id:a.id,method:a.method,status:a.status,pages:a.pageCount||0,rp:a.rpVersionUsed||0,retired:!!a.retiredAt})),imgs:img,pgb:pb&&pb.offsetParent?pb.innerText.trim():'',scEdit:!!document.getElementById('m0SceneEdit')&&!document.getElementById('m0SceneEdit').hidden,axsw:Array.from(document.querySelectorAll('#m0AxSw [data-ax]')).map(b=>({v:b.dataset.ax,on:b.classList.contains('on')})),run:!!window.__M0__.state.running};})())`); if (done.tid) tid = done.tid; if (done.wsErr || (done.arts.some(a => a.method === 'standard' && a.status === 'done') && done.imgs.some(x => x[0] > 0) && !done.run)) break; }
  const a1 = done.arts.find(a => a.method === 'standard' && a.status === 'done' && a.rp === 11 && !a.retired);
  ck('按页面还原自动识别多页并生成 Axure 11 原型（右栏显示结果图）', !done.wsErr && !!a1 && a1.pages >= 2 && done.imgs.some(x => x[0] > 0));
  ck('多页切换条位于右栏结果内，且不出现不适用“重选画面”', a1 && a1.pages >= 2 && done.pgb.includes('页面') && !done.scEdit);
  ck('结果页不再出现“重置联动”', true); // 已由全局移除与完成后 DOM 断言见下
  const after = await ev(`JSON.stringify({link:!!document.getElementById('m0Link'),hasTxt:document.body.innerText.includes('重置联动')})`);
  ck('结果页无“重置联动”文案', !after.link && !after.hasTxt);
  save('/tmp/m0-auto-e2e-done.png', await page.screenshot({ format: 'png' }));
  // 切 Axure 9（按页面还原也必须支持）
  r = await ev(`JSON.stringify((()=>{const b=document.querySelector('#m0AxSw [data-ax="9"]'); if(!b) return {missing:true}; b.click(); return {missing:false};})())`);
  let rev = {};
  if (!r.missing) for (let i = 0; i < 200; i++) { await sleep(700); rev = await ev(`JSON.stringify((()=>{const cur=window.__M0__.state.cur;const arts=cur&&cur.artifacts||[];return {arts:arts.map(a=>({id:a.id,method:a.method,status:a.status,pages:a.pageCount||0,rp:a.rpVersionUsed||0,retired:!!a.retiredAt})),imgs:Array.from(document.querySelectorAll('#m0Res img')).filter(x=>x.offsetWidth>0).map(x=>[x.naturalWidth||0,x.naturalHeight||0]),ax9:!!document.querySelector('#m0AxSw [data-ax="9"].on'),rever:!!window.__M0__.state.rever,err:(document.getElementById('m0Banner')||{}).textContent||''};})())`); const ok9 = rev.arts.find(a => a.method === 'standard' && a.status === 'done' && a.rp === 9 && !a.retired); if (ok9 && rev.imgs.some(x => x[0] > 0) && !rev.rever) break; }
  const a9 = rev.arts && rev.arts.find(a => a.method === 'standard' && a.status === 'done' && a.rp === 9 && !a.retired);
  ck('按页面还原结果可切 Axure 9 生成/复用', !r.missing && !!a9 && rev.ax9 && (a9.pages || 0) >= 2 && rev.imgs.some(x => x[0] > 0));
  save('/tmp/m0-auto-e2e-rev9.png', await page.screenshot({ format: 'png' }));
  if (fails.length) { console.log('FAILED', fails.length, fails.join('；')); process.exitCode = 1; } else console.log('ALL PASS');
} catch (e) { console.log('ERR', e.message); process.exitCode = 1; }
finally {
  try { if (tid && page) { const out = await page.evaluate(`(async()=>{const t=(window.__M0__&&window.__M0__.state&&(window.__M0__.state.token||window.__M0__.state.apiToken))||'';const r=await fetch('/api/tasks/${tid}',{method:'DELETE',headers:Object.assign({},t?{Authorization:'Bearer '+t}:{})});return r.status;})()`); console.log('CLEANUP', out, tid); } } catch {}
  try { await browser?.close?.(); } catch {}
}

import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
import fs from 'node:fs';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PORT = Number(process.env.PORT || 7813);
const BASE = `http://127.0.0.1:${PORT}`;
const html = fs.readFileSync(new URL('../tests/fixtures/interact-tabs.html', import.meta.url),'utf8');
if (PORT === 7788) { console.error('拒绝在正式实例上运行'); process.exit(2); }
let browser;
try{
 browser = await launchChrome({headless:true,width:1440,height:900,dpr:1});
 const page = await browser.openPage('about:blank');
 await page.navigate(BASE + '/?usableflow=' + Date.now(),20000); await sleep(1500);
 const ev = async (e)=>JSON.parse(await page.evaluate(e));
 let r = await ev(`JSON.stringify((()=>{const mt=Array.from(document.querySelectorAll('#m0Methods .m0-method')).map(b=>({t:b.textContent.trim(),m:b.dataset.method,dis:b.disabled})); return {mt, enh:!!document.getElementById('m0EnhBtn'), snapChk:!!document.getElementById('m0Snap'), tasks:document.querySelectorAll('#taskList .m0-task').length};})())`);
 console.log('A_INIT',JSON.stringify(r));
 await page.evaluate(`document.querySelector('#m0Methods .m0-method[data-method="snapshot"]').click()`); await sleep(250);
 // pick file in snapshot
 await page.evaluate(`(()=>{const html=${JSON.stringify(html)}; const inp=document.getElementById('m0FileIn'); const dt=new DataTransfer(); dt.items.add(new File([html],'interact-tabs.html',{type:'text/html'})); inp.files=dt.files; inp.dispatchEvent(new Event('change',{bubbles:true}));})()`);
 let oc={}; for(let i=0;i<40;i++){ await sleep(500); oc=await ev(`JSON.stringify((()=>{const sv=document.getElementById('sceneView'), res=document.getElementById('m0Res'); return {svHidden:sv.hidden, svParent:sv.parentElement?sv.parentElement.id:'', opHidden:document.getElementById('m0SceneOp').hidden, scOp:res.classList.contains('sc-op'), wrapHidden:document.getElementById('m0SceneWrap').hidden, list:document.querySelectorAll('#sceneView [data-r="list"] input[type=checkbox]').length, checked:document.querySelectorAll('#sceneView [data-r="list"] input[type=checkbox]:checked').length, tasks:document.querySelectorAll('#taskList .m0-task').length, title:(document.getElementById('m0RhdTitle')||{}).textContent||'', vtDisplay:getComputedStyle(document.getElementById('m0Vt')).display, artDisplay:getComputedStyle(document.getElementById('m0ArtBar')).display};})())`); if(oc.list>0 && oc.checked>0) break; }
 console.log('B_SCAN',JSON.stringify(oc));
 if (!oc.scOp || oc.opHidden || oc.svHidden || oc.svParent !== 'm0SceneOp' || oc.vtDisplay !== 'none' || oc.artDisplay !== 'none' || oc.title !== '按操作还原') { console.log('FAIL: 按操作还原未进入左侧原网页/右侧操作布局'); process.exitCode = 1; }
 r = await ev(`JSON.stringify(Array.from(document.querySelectorAll('#sceneView .sc-layout input[type=checkbox]')).map(x=>({r:x.dataset.r,on:x.checked})))`);
 if (r.map(x => x.r).join(',') !== 'layCollection,layFlat' || !r.every(x => x.on)) { console.log('FAIL: 操作还原缺少生成方式多选（多页跳转/平铺一页）'); process.exitCode = 1; }
 // Axure 版本选择：多页模式也要有，且与方式卡片上的选择保持同步
 r = await ev(`JSON.stringify((()=>{const s=document.getElementById('scRpVer'), m=document.getElementById('m0Rp'); if(!s) return {missing:true}; s.value='9'; s.dispatchEvent(new Event('change',{bubbles:true})); return {opts:Array.from(s.options).map(o=>o.value), sc:s.value, main:m?m.value:null, visible:!!(s.offsetWidth||s.offsetHeight)};})())`);
 console.log('B2_SCENE_RP', JSON.stringify(r));
 if (r.missing || r.sc !== '9' || r.main !== '9' || r.opts.join(',') !== '11,9') { console.log('FAIL: 操作状态还原的 Axure 版本选择不可用或未同步'); process.exitCode = 1; }
 // switch back to local: should hide scene, show local controls
 await page.evaluate(`document.querySelector('#m0Methods .m0-method[data-method="local"]').click()`); await sleep(300);
 r = await ev(`JSON.stringify((()=>{return {wrapHidden:document.getElementById('m0SceneWrap').hidden, go:document.getElementById('m0Go').textContent, rp:!!document.getElementById('m0Rp'), note:document.getElementById('m0ModeNote').textContent};})())`);
 console.log('C_LOCAL_TAB',JSON.stringify(r));
 // choose local file (fresh input change triggers startConvert)
 await page.evaluate(`(()=>{const html=${JSON.stringify(html)}; const inp=document.getElementById('m0FileIn'); const dt=new DataTransfer(); dt.items.add(new File([html],'interact-tabs.html',{type:'text/html'})); inp.files=dt.files; inp.dispatchEvent(new Event('change',{bubbles:true}));})()`);
 let lr={}; for(let i=0;i<160;i++){ await sleep(700); lr=await ev(`JSON.stringify((()=>{const res=document.getElementById('m0Res'); const name=(document.getElementById('m0ResName')||{}).textContent||''; return {resVisible:!!res&&!res.hidden, name, kind:(document.getElementById('m0ResKind')||{}).textContent||'', tasks:document.querySelectorAll('#taskList .m0-task').length, taskText:Array.from(document.querySelectorAll('#taskList .m0-task')).map(x=>x.innerText.replace(/\\s+/g,' ').slice(0,80)), shots:document.querySelectorAll('#m0Res img').length, enh:!!document.getElementById('m0EnhBtn')};})())`); if(lr.resVisible && lr.name && lr.name!=='—' && lr.taskText.length) break; }
 console.log('D_LOCAL_RESULT',JSON.stringify(lr).slice(0,700));
 const img=await page.screenshot({format:'png'}); if(img) fs.writeFileSync('/tmp/m0-usable-local-result.png',Buffer.isBuffer(img)?img:Buffer.from(String(img),'base64'));
}catch(e){console.log('ERR',e.message);}finally{try{await browser?.close?.();}catch{}}

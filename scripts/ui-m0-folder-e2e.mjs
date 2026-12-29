#!/usr/bin/env node
// 裁页入画 · 「文件夹整包上传」UI 回归（隔离实例 + headless Chrome + CDP）
//
// 用法：
//   "/Applications/裁页入画.app/Contents/Resources/bin/node" proto-studio/scripts/ui-m0-folder-e2e.mjs
//
// 仅隔离实例：自己 freePort()、mkdtemp 创建临时 PROTO_DATA / PROTO_OUT、随机 PROTO_API_TOKEN，
// 关闭 usage 上报、PROTO_OPEN_NOOP=1；绝不连 7788 / 正式数据。结束关闭浏览器、杀 server、删临时目录。
//
// 覆盖：
//   - 单一主按钮仍是「选择文件…」；「选择文件夹…」是 .m0-btn.sm.ghost 次级入口（非 .pri）；上限文案可见
//   - CDP DOM.setFileInputFiles 对 #m0FolderIn（webkitdirectory）传 fixture 目录 → chip 显示文件夹名/文件数/大小
//   - 多 HTML 出现入口下拉（5 个候选，默认 index.html），改选 about.html 生效，再改回
//   - 点「开始按页面还原」→ 任务创建 → 左栏 iframe 走 /src/<previewKey>/... → 在 iframe 执行上下文里断言：
//       site.css 生效（h1 颜色）、site.css @import 的 base.css 生效（letter-spacing）、url(../img/bg.png) 背景图、
//       img.naturalWidth>0、脚本渲染文字出现、点击按钮改变内容
//   - 等产物 done（#m0Res 可见）
//   - 「按操作还原」：新建 → 同目录 → 扫描出初始画面 → 生成至少 1 个 done 产物
//   - 刷新页面后重开该任务：预览仍加载 /src 且脚本/样式生效
// 输出每条 PASS/FAIL/SKIP 与最后一行 SUMMARY；有 FAIL 退出 1。
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 主仓目录下 cdp.mjs 的相对路径找不到 App 内置 Chrome，会回落到系统 Google Chrome；
// 系统 Chrome 把沙箱 iframe 放在单独 target，本脚本的 Page.getFrameTree 找不到它。
// 所以在没有显式指定浏览器时，优先用 App 自带的 headless shell（与发版运行环境一致）。
if (!process.env.CHROME_PATH && !process.env.CHROME_BIN) {
  const _b = '/Applications/裁页入画.app/Contents/Resources/chrome/chrome-headless-shell-mac-arm64/chrome-headless-shell';
  if (fs.existsSync(_b)) process.env.CHROME_PATH = _b;
}
const SERVER = path.join(DIR, 'server.mjs');
const FIXTURE_DIR = path.join(DIR, 'tests', 'fixtures', 'folder-site');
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
  if (!fs.existsSync(path.join(FIXTURE_DIR, 'index.html'))) throw new Error('缺少 fixture：' + FIXTURE_DIR);
  isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-m0-folder-e2e-'));
  const port = await freePort();
  if (port === 7788) throw new Error('freePort 意外返回正式端口 7788，拒绝运行');
  const token = 'm0-folder-e2e-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const BASE = `http://127.0.0.1:${port}`;
  serverProc = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(isoDir, 'data'), PROTO_OUT: path.join(isoDir, 'out'),
      PROTO_API_TOKEN: token, PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage',
      PROTO_OPEN_NOOP: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  serverProc.stderr.on('data', (b) => { serverErr += String(b); });
  let up = false;
  for (let i = 0; i < 200; i++) {
    if (serverProc.exitCode !== null) break;
    try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch (e) { /* retry */ }
    await sleep(150);
  }
  if (!up) throw new Error(`隔离 server 未启动（port=${port}）\n` + errTail());

  browser = await launchChrome({ headless: true, width: 1440, height: 1000, dpr: 1 });
  const page = await browser.openPage('about:blank');
  const ev = async (src) => await page.evaluate(src);
  const waitFor = async (fn, timeoutMs, intervalMs = 250) => {
    const t0 = Date.now(); let last = null;
    while (Date.now() - t0 < timeoutMs) {
      try { last = await fn(); if (last) return last; } catch (e) { last = null; }
      await sleep(intervalMs);
    }
    return null;
  };
  const exceptions = [];
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('DOM.enable');
  page.on('Runtime.exceptionThrown', (p) => { try { exceptions.push((p.exceptionDetails.exception && p.exceptionDetails.exception.description) || p.exceptionDetails.text || 'exception'); } catch (e) { exceptions.push('exception'); } });
  const pageShown = (id) => ev(`(()=>{ const el=document.getElementById(${JSON.stringify(id)}); if(!el) return false; const cs=getComputedStyle(el); const b=el.getBoundingClientRect(); return !el.hidden && cs.display!=='none' && cs.visibility!=='hidden' && b.width>1 && b.height>1; })()`);

  await page.navigate(BASE + '/?m0folder=' + Date.now(), 20000);
  const ready = await waitFor(() => ev(`window.__m0Ready === true && !!document.getElementById('m0FolderIn') && !!document.getElementById('m0Methods')`), 15000, 200);
  if (!ready) throw new Error('M0 页面未就绪');
  await ev(`(()=>{ const b=document.querySelector('#m0Nav button[data-primary="web"]'); if(b) b.click(); return true; })()`);
  await sleep(400);

  /* ============ 1. 入口与上限文案 ============ */
  const intro = await ev(`(()=>{
    const fb=document.getElementById('m0FolderBtn');
    const dzBtn=document.querySelector('#m0Dz .m0-dz-btn');
    const row=document.getElementById('m0FolderRow');
    return {
      dzBtnText: dzBtn ? dzBtn.textContent.trim() : '',
      dzBtnCount: document.querySelectorAll('.m0-dz-btn').length,
      dzInPri: !!(dzBtn && dzBtn.closest('.pri')),
      folderBtn: fb ? { text: fb.textContent.trim(), cls: fb.className, pri: fb.classList.contains('pri'), disabled: fb.disabled, tabIndex: fb.tabIndex } : null,
      rowTxt: row ? row.innerText.replace(/\\s+/g,' ').trim() : '',
      dzTxt: (document.getElementById('m0Dz')||{}).innerText || '',
      fileShown: !document.getElementById('wsFile').hidden,
    };
  })()`);
  ck('1.1 主按钮仍是唯一「选择文件…」（.m0-dz-btn 1 个，非 .pri）', intro.dzBtnText === '选择文件…' && intro.dzBtnCount === 1 && !intro.dzInPri, { dzBtnText: intro.dzBtnText, dzBtnCount: intro.dzBtnCount });
  ck('1.2 次级入口「选择文件夹…」存在：.m0-btn.sm.ghost、非 .pri、可 Tab 到达', !!intro.folderBtn && intro.folderBtn.text === '选择文件夹…' && /m0-btn/.test(intro.folderBtn.cls) && /\bsm\b/.test(intro.folderBtn.cls) && /\bghost\b/.test(intro.folderBtn.cls) && !intro.folderBtn.pri && intro.folderBtn.disabled === false && intro.folderBtn.tabIndex >= 0, intro.folderBtn);
  ck('1.3 文件夹上限在界面用中文写明（500 文件 / 单个 8 MB / 共 40 MB / 12 层）', /最多 500 个文件/.test(intro.rowTxt) && /单个 ≤ 8 MB/.test(intro.rowTxt) && /共 ≤ 40 MB/.test(intro.rowTxt) && /最多 12 层目录/.test(intro.rowTxt), intro.rowTxt);
  ck('1.4 拖入区提示已更新为「网页或文件夹」', /文件夹/.test(intro.dzTxt), intro.dzTxt.slice(0, 60));
  ck('1.5 首页（HTML 转原型）可见', intro.fileShown);

  /* ============ 2. CDP 给 webkitdirectory input 传 fixture 目录 ============ */
  const setFolderInput = async () => {
    // 清掉 value 再设置，确保同一目录重复选择也会触发 change
    await ev(`(()=>{ const f=document.getElementById('m0FolderIn'); try { f.value=''; } catch(e){}; return true; })()`);
    const doc = await page.send('DOM.getDocument', { depth: -1 });
    const q = await page.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#m0FolderIn' });
    if (!q || !q.nodeId) throw new Error('找不到 #m0FolderIn');
    await page.send('DOM.setFileInputFiles', { files: [FIXTURE_DIR], nodeId: q.nodeId });
  };
  await setFolderInput();
  const picked = await waitFor(() => ev(`(()=>{ const s=window.__M0__ && window.__M0__.state; return !!(s && s.file && s.file.folder && s.file.fileCount >= 15); })()`), 15000, 250);
  const folderState = await ev(`(()=>{
    const s=window.__M0__.state; const f=s.file||{};
    const chip=document.getElementById('m0FileChip');
    const row=document.getElementById('m0FolderEntry');
    const sel=document.getElementById('m0EntrySel');
    return {
      folder:s.file&&s.file.folder, name:f.name, fileCount:f.fileCount, entry:f.entry, size:f.size,
      htmls:f.htmls||[], chip: chip?chip.innerText.replace(/\\s+/g,' ').trim():'', chipShown: !!(chip && !chip.hidden),
      rowShown: !!(row && !row.hidden && getComputedStyle(row).display!=='none'),
      opts: sel ? Array.from(sel.options).map(o=>o.value) : [], selVal: sel ? sel.value : '',
    };
  })()`);
  ck('2.1 CDP 选择目录后出现文件夹 chip（名称/文件数/大小，不显示临时路径）', !!picked && folderState.folder && folderState.name === 'folder-site' && /15 个文件/.test(folderState.chip) && /folder-site/.test(folderState.chip) && !/^(\/|\/var|\/tmp)/.test(folderState.chip), { name: folderState.name, chip: folderState.chip, fileCount: folderState.fileCount });
  ck('2.2 多 HTML 时出现入口下拉：默认 index.html，选项含全部 5 个候选', folderState.rowShown && folderState.selVal === 'index.html' && folderState.opts.length === 5 && folderState.opts.includes('index.html') && folderState.opts.includes('about.html') && folderState.opts.includes('sub/page2.html'), { opts: folderState.opts, selVal: folderState.selVal });
  // 改选 about.html 再改回 index.html
  const switched = await ev(`(()=>{ const s=document.getElementById('m0EntrySel'); s.value='about.html'; s.dispatchEvent(new Event('change',{bubbles:true})); return window.__M0__.state.file.entry; })()`);
  ck('2.3 入口下拉可选其它页面（选 about.html 后状态生效）', switched === 'about.html', { switched });
  await ev(`(()=>{ const s=document.getElementById('m0EntrySel'); s.value='index.html'; s.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);

  /* ============ 3. 按页面还原：开始 → 任务创建 → iframe 内断言样式/图片/脚本 ============ */
  await ev(`(()=>{ const b=document.getElementById('m0Go'); if(b) b.click(); return true; })()`);
  const taskOpen = await waitFor(() => ev(`(()=>{ const s=window.__M0__.state; return !!(s.cur && s.cur.task && (s.cur.task.name==='folder-site' || s.cur.task.title==='folder-site') && document.querySelector('iframe.m0-frame')); })()`), 30000, 300);
  ck('3.1 任务创建并打开工作区（任务名取文件夹名 folder-site，iframe 出现）', !!taskOpen);
  const srcAttr = await ev(`(()=>{ const f=document.querySelector('iframe.m0-frame'); return f ? f.getAttribute('src') : ''; })()`);
  ck('3.2 源预览 iframe 走 /src/<previewKey>/index.html（非 /api/.../source 单 HTML）', /^\/src\/[a-f0-9]{32}\/index\.html$/.test(srcAttr || ''), { src: srcAttr });

  // 找到 iframe 的 frame id 与其 execution context
  const frameInfo = await waitFor(async () => {
    const ft = await page.send('Page.getFrameTree');
    const kids = (ft.frameTree && ft.frameTree.childFrames) || [];
    const hit = kids.find((c) => c.frame && /\/src\/[a-f0-9]{32}\//.test(c.frame.url || ''));
    return hit ? { frameId: hit.frame.id, url: hit.frame.url } : null;
  }, 20000, 300);
  if (!frameInfo) {
    ck('3.3 找到 /src 预览 iframe 的 frame', false);
  } else {
    const world = await page.send('Page.createIsolatedWorld', { frameId: frameInfo.frameId, worldName: 'caiye-folder-e2e' });
    const ctxId = world.executionContextId;
    const evalInFrame = async (expr) => {
      const r = await page.send('Runtime.evaluate', { expression: expr, contextId: ctxId, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('iframe evaluate: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result ? r.result.value : undefined;
    };
    const frameReady = await waitFor(async () => {
      try { return await evalInFrame(`document.readyState === 'complete' && !!document.getElementById('title') && !!document.querySelector('img.logo') && document.getElementById('js-text') && /脚本已运行/.test(document.getElementById('js-text').textContent || '')`); }
      catch (e) { return false; }
    }, 20000, 300);
    ck('3.3 iframe 页面加载完成且脚本已执行（#js-text = 脚本已运行）', !!frameReady, frameReady ? undefined : { frameUrl: frameInfo.url });
    const sty = await evalInFrame(`(()=>{
      const h1=document.querySelector('h1');
      const title=document.getElementById('title');
      const logo=document.querySelector('.logo');
      const cs=h1?getComputedStyle(h1):null; const ct=title?getComputedStyle(title):null; const cl=logo?getComputedStyle(logo):null;
      return {
        h1Color: cs?cs.color:'', letterSpacing: ct?ct.letterSpacing:'', bodyPad: getComputedStyle(document.body).paddingTop,
        logoBg: cl?cl.backgroundImage:'', logoW: document.querySelector('img.logo')?document.querySelector('img.logo').naturalWidth:-1,
        photoW: document.querySelector('img.photo')?document.querySelector('img.photo').naturalWidth:-1,
      };
    })()`);
    ck('3.4 外部 css 生效（site.css：h1 颜色 rgb(12, 34, 56)，body 16px 内边距）', sty.h1Color === 'rgb(12, 34, 56)' && sty.bodyPad === '16px', sty);
    ck('3.5 css 内 @import 生效（base.css：#title letter-spacing 1px）', sty.letterSpacing === '1px', { letterSpacing: sty.letterSpacing });
    ck('3.6 css 内 url(../img/bg.png) 生效（.logo background-image 指向 /src/.../img/bg.png）', /\/src\/[a-f0-9]{32}\/img\/bg\.png/.test(sty.logoBg || ''), { logoBg: (sty.logoBg || '').slice(-80) });
    ck('3.7 图片加载成功（img.naturalWidth > 0：logo 与 ./img/logo.png）', sty.logoW > 0 && sty.photoW > 0, { logoW: sty.logoW, photoW: sty.photoW });
    const clickRes = await evalInFrame(`(()=>{ const b=document.getElementById('toggle'); const out=document.getElementById('click-out'); if(!b||!out) return null; b.click(); return out.textContent; })()`);
    ck('3.8 预览内交互可用（点 #toggle 后 #click-out = 已点击 1 次）', clickRes === '已点击 1 次', { clickRes });
  }

  // 等转换完成（产物 done）并看到结果视图
  const doneArt = await waitFor(() => ev(`(()=>{ const s=window.__M0__.state; const c=s.cur; if(!c) return null; const a=(c.artifacts||[]).find(x=>x.status==='done'); return a?{id:a.id, rpName:a.rpName, pageCount:a.pageCount}:null; })()`), 180000, 500);
  ck('3.9 按页面还原转换完成：至少 1 个 done 产物', !!doneArt && !!doneArt.rpName, doneArt || { errTail: errTail().slice(-300) });
  const resShown = await waitFor(() => pageShown('wsResult'), 15000, 300);
  ck('3.10 结果工作区（#wsResult）可见', !!resShown);

  /* ============ 4. 按操作还原：新建 → 同目录 → 扫描 → 生成至少 1 个画面 ============ */
  const tid1 = await ev(`window.__M0__.state.cur && window.__M0__.state.cur.task ? window.__M0__.state.cur.task.id : ''`);
  await ev(`(()=>{ const b=document.getElementById('btnNewTask'); if(b) b.click(); return true; })()`);
  await sleep(600);
  await ev(`(()=>{ const b=document.querySelector('#m0Methods .m0-method[data-method="snapshot"]'); if(b) b.click(); return true; })()`);
  await sleep(300);
  const snapOn = await ev(`!!document.querySelector('#m0Methods .m0-method.on[data-method="snapshot"]')`);
  ck('4.1 切到「按操作还原」并新建任务', !!snapOn);
  await setFolderInput();
  const picked2 = await waitFor(() => ev(`(()=>{ const s=window.__M0__ && window.__M0__.state; return !!(s && s.file && s.file.folder && s.file.fileCount >= 15); })()`), 15000, 250);
  ck('4.2 再次选择目录成功', !!picked2);
  await ev(`(()=>{ const b=document.getElementById('m0Go'); if(b) b.click(); return true; })()`);
  // 扫描完成：sceneView 可见、有复选框、busy 结束、场景面板有初始画面兜底
  const sceneReady = await waitFor(() => ev(`(()=>{
    const sv=document.getElementById('sceneView'); if(!sv) return null;
    const cs=getComputedStyle(sv); const busy=!!(window.SceneUI && window.SceneUI.isBusy && window.SceneUI.isBusy());
    const cbs=Array.from(document.querySelectorAll('#sceneView [data-r="list"] input[type=checkbox]'));
    const banner=(document.querySelector('#sceneView [data-r="banner"]')||{}).textContent||'';
    if (cs.display!=='none' && !sv.hidden && !busy && cbs.length>0) return { cbs: cbs.length, checked: cbs.filter(c=>c.checked).length, banner: banner.trim() };
    return null;
  })()`), 120000, 500);
  ck('4.3 按操作还原：上传→扫描完成，出现可选画面（初始画面兜底）', !!sceneReady && sceneReady.cbs > 0 && sceneReady.checked > 0, sceneReady || { errTail: errTail().slice(-400) });
  if (sceneReady) {
    await ev(`(()=>{ const b=document.querySelector('#sceneView [data-r="go"]'); if(b) b.click(); return true; })()`);
    const sceneDone = await waitFor(() => ev(`(()=>{ const s=window.__M0__.state; const c=s.cur; if(!c) return null; const a=(c.artifacts||[]).find(x=>x.status==='done' && x.method==='snapshot'); return a?{id:a.id, rpName:a.rpName}:null; })()`), 180000, 500);
    ck('4.4 按操作还原生成至少 1 个 done 产物', !!sceneDone && !!sceneDone.rpName, sceneDone || { errTail: errTail().slice(-300) });
  } else {
    sk('4.4 按操作还原生成产物', '未扫描出画面，跳过生成');
  }

  /* ============ 5. 刷新页面后重开任务：预览仍加载 /src 且样式/脚本生效 ============ */
  await page.navigate(BASE + '/?m0folder=' + Date.now() + '&reopen=1', 20000);
  const ready2 = await waitFor(() => ev(`window.__m0Ready === true && !!window.__M0__`), 15000, 200);
  ck('5.1 刷新后页面就绪', !!ready2);
  if (tid1) {
    await ev(`(()=>{ window.__M0__.openTask(${JSON.stringify(tid1)}); return true; })()`);
    const reopened = await waitFor(() => ev(`(()=>{ const s=window.__M0__.state; return !!(s.cur && s.cur.task && s.cur.task.id===${JSON.stringify(tid1)} && document.querySelector('iframe.m0-frame')); })()`), 20000, 300);
    ck('5.2 刷新后重开任务成功（任务详情与 iframe 加载）', !!reopened);
    const src2 = await ev(`(()=>{ const f=document.querySelector('iframe.m0-frame'); return f?f.getAttribute('src'):''; })()`);
    ck('5.3 重开后预览仍走 /src', /^\/src\/[a-f0-9]{32}\/index\.html$/.test(src2 || ''), { src: src2 });
    const frame2 = await waitFor(async () => {
      const ft = await page.send('Page.getFrameTree');
      const kids = (ft.frameTree && ft.frameTree.childFrames) || [];
      const hit = kids.find((c) => c.frame && /\/src\/[a-f0-9]{32}\//.test(c.frame.url || ''));
      return hit ? { frameId: hit.frame.id } : null;
    }, 15000, 300);
    if (frame2) {
      const world2 = await page.send('Page.createIsolatedWorld', { frameId: frame2.frameId, worldName: 'caiye-folder-e2e-reopen' });
      const ev2 = async (expr) => {
        const r = await page.send('Runtime.evaluate', { expression: expr, contextId: world2.executionContextId, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error('reopen frame eval failed');
        return r.result ? r.result.value : undefined;
      };
      const ok2 = await waitFor(async () => { try { return await ev2(`document.readyState==='complete' && /脚本已运行/.test((document.getElementById('js-text')||{}).textContent||'') && getComputedStyle(document.querySelector('h1')).color === 'rgb(12, 34, 56)'`); } catch (e) { return false; } }, 15000, 300);
      ck('5.4 重开后样式与脚本仍生效（h1 颜色 + 脚本渲染文字）', !!ok2);
    } else {
      ck('5.4 重开后找到预览 iframe', false);
    }
  } else {
    sk('5.2-5.4 刷新重开', '没有记录到首个任务 id');
  }

  /* ============ 6. 异常/控制台 ============ */
  if (exceptions.length) console.log('WARN page exceptions: ' + JSON.stringify(exceptions.slice(0, 5)));
  ck('6.1 页面没有未捕获异常', exceptions.length === 0, exceptions.slice(0, 3));
}

try {
  await main();
} catch (e) {
  fail++;
  console.log('FAIL 脚本异常 :: ' + ((e && e.message) || e));
  console.log('server stderr tail:\n' + errTail());
} finally {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  try { if (serverProc) serverProc.kill('SIGKILL'); } catch { /* ignore */ }
  try { if (isoDir) fs.rmSync(isoDir, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\nSUMMARY pass=${pass} fail=${fail} skip=${skip}`);
  process.exit(fail ? 1 : 0);
}

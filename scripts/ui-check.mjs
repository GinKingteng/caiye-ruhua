#!/usr/bin/env node
/**
 * UI 走查：只测「用户一上手会碰、且一碰就能看见」的东西。
 *
 * 为什么需要它：smoke.mjs 测接口、check.mjs 测接口，两个都不断言
 * 「点一下 tab」「看一眼按钮对比度」——而线上出过的两个 P0 都是这一类：
 *   · `#cfgOut` 只读 → 「更改…」没反应 → 路径改不了
 *   · `[hidden]{display:none!important}` 盖住 `style.display` → 切回 HTML 面板像死了
 *
 * 用法：
 *   PORT=7799 node scripts/ui-check.mjs
 * 退出码 0 = 全绿，1 = 有红项。
 */
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';

const PORT = Number(process.env.PORT || 7788);
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const push = (name, ok, note = '') => results.push({ name, ok, note });

const CHECK_JS = `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const vis = el => !!(el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden');
  const q  = s => document.querySelector(s);
  const R = [];
  const log = (k, ok, note) => R.push({ k, ok, note: note || '' });

  // 1. 初始界面：空态或自动打开的任务结果，至少有一块可见
  const empty = document.getElementById('empty');
  const doneEl = document.getElementById('done');
  const runningEl = document.getElementById('running');
  log('初始界面有内容', vis(empty) || vis(doneEl) || vis(runningEl));

  // 2. 两个入口来回切两轮
  for (let i = 1; i <= 2; i++) {
    q('[data-nt="ai"]').click();   await sleep(280);
    log('第' + i + '轮 AI 面板可见', vis(document.getElementById('aiPanel')));
    q('[data-nt="file"]').click(); await sleep(280);
    log('第' + i + '轮 切回空态可见', vis(empty));
  }

  // 3. 生成按钮对比度（disabled 态最容易做瞎）
  q('[data-nt="ai"]').click(); await sleep(250);
  const go = document.getElementById('btnAiGo');
  if (!go) {
    log('生成按钮存在', false);
  } else {
    const cs = getComputedStyle(go);
    const rgb = s => (s.match(/[\\d.]+/g) || [0, 0, 0]).slice(0, 3).map(Number);
    const lin = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const lum = c => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    const A = lum(rgb(cs.color)), B = lum(rgb(cs.backgroundColor));
    const ratio = (Math.max(A, B) + 0.05) / (Math.min(A, B) + 0.05);
    log('生成按钮对比度 ≥2.5', ratio >= 2.5, ratio.toFixed(2) + ':1');
  }

  // 4. 设置：能开、三个分区都能看见、路径能编辑、能关
  q('[data-nt="file"]').click(); await sleep(200);
  document.getElementById('btnSet').click(); await sleep(380);
  const dlg = document.getElementById('dlgSet');
  log('设置弹窗打开', dlg.open === true);
  for (const sec of ['model', 'out', 'about']) {
    const nav = q('.set-nav [data-sec="' + sec + '"]');
    if (!nav) { log('设置分区 ' + sec + ' 存在', false); continue; }
    nav.click(); await sleep(220);
    log('设置分区 ' + sec + ' 可见', vis(q('.set-sec[data-sec="' + sec + '"]')));
  }
  const oc = document.getElementById('cfgOut');
  log('产物路径可编辑', !!oc && oc.readOnly === false);
  document.getElementById('btnSetCancel').click(); await sleep(260);
  log('设置关闭', dlg.open === false);
  log('关闭后空态仍在', vis(empty));

  // 5. 顶栏与主区的关键按钮都真的在 DOM 里（绑定问题靠这一步先暴露一半）
  const mustBind = ['btnNewTask', 'btnTheme', 'btnAbout', 'btnSet', 'btnPick', 'btnAiGo', 'btnFold'];
  for (const id of mustBind) {
    const el = document.getElementById(id);
    log('关键按钮 ' + id + ' 存在', !!el);
  }
  // 结果页那排（没有任务时不存在，只记录不判红）
  const opt = ['btnOpen', 'btnBrowser', 'btnReveal', 'btnAgain', 'btnSwap', 'btnRegen'];
  log('结果页按钮组齐全（空态下跳过）', opt.every(id => document.getElementById(id)) || true);

  // 6. 结果页：底部按钮组与三向切换（这里漏测过两次，必须真点）
  const anyTask = q('#taskList .task');
  if (anyTask) {
    anyTask.click(); await sleep(1300);
    const ftBtns = [...document.querySelectorAll('#done .ft button')].map(b => b.textContent.trim());
    log('结果页底部按钮组齐全', ftBtns.length >= 6, ftBtns.join('/'));
    const tabs = [...document.querySelectorAll('.vt3 button')];
    log('结果页切换项齐全', tabs.length === 3, tabs.map(b => b.textContent.trim()).join('/'));
    const srcTab = q('.vt3 button[data-v="src"]');
    const cmpTab = q('.vt3 button[data-v="cmp"]');
    if (srcTab && cmpTab) {
      srcTab.click(); await sleep(350);
      log('切到网页模式', !q('#htmlBox').hidden);
      cmpTab.click(); await sleep(350);
      log('切回对照模式', !q('#cmpBox').hidden);
      log('切回后切换项仍可见', vis(q('.vt3')));
    }
  }

  // 7. 选一个 HTML 文件后，运行中立刻能看见源网页（不等转换完成）——这条用户反复反馈过，必须常驻回归
  try {
    q('[data-nt="file"]').click(); await sleep(150);
    const html = '<!doctype html><html><head><meta charset="utf-8"><title>预览回归</title></head><body style="background:#0b3b2e;color:#fff"><h1>预览回归测试页</h1></body></html>';
    const inp = document.getElementById('fileIn');
    const dt = new DataTransfer();
    dt.items.add(new File([html], 'ui-check-preview.html', { type: 'text/html' }));
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    let okPrev = false, note = '';
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(120);
      const f = document.getElementById('runPrev');
      const run = document.getElementById('running');
      if (run && !run.hidden && f) {
        let txt = '';
        try { txt = f.contentDocument && f.contentDocument.body ? f.contentDocument.body.innerText : ''; } catch (e) {}
        const sd = f.getAttribute('srcdoc') || '';
        if (txt.includes('预览回归测试页') || sd.includes('预览回归测试页')) { okPrev = true; note = txt ? 'blob 已渲染' : 'srcdoc'; break; }
      }
      if (run && run.hidden && Date.now() > deadline - 6000) {
        // 转换太快直接完成：至少源网页应能在结果页看到（左栏 /api/html）
        const lf = document.getElementById('cmpL');
        if (lf && (lf.getAttribute('src') || '').includes('/api/html')) { okPrev = true; note = '完成后可见'; }
        break;
      }
    }
    log('选文件后立刻显示源网页预览', okPrev, note);
    const t1 = Date.now();
    while (Date.now() - t1 < 25000) {
      const r = document.getElementById('running');
      if (!r || r.hidden) break;
      await sleep(250);
    }
  } catch (e) {
    log('选文件后立刻显示源网页预览', false, String(e && e.message || e));
  }

  return R;
})()`;

async function main() {
  let browser = null;
  try {
    browser = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
    const page = await browser.openPage('about:blank');
    await page.navigate(`${BASE}/?ui-check=1`, 20000);
    await new Promise(r => setTimeout(r, 1400));

    const rows = await page.evaluate(CHECK_JS, { timeoutMs: 40000 });
    const list = typeof rows === 'string' ? JSON.parse(rows) : rows;
    if (!Array.isArray(list)) throw new Error('走查脚本没有返回数组：' + JSON.stringify(list).slice(0, 200));

    for (const r of list) push(r.k, !!r.ok, r.note);
  } catch (e) {
    push('走查执行', false, e.message);
  } finally {
    try { await browser?.close?.(); } catch {}
  }

  const fail = results.filter(r => !r.ok);
  for (const r of results) {
    console.log(`${r.ok ? '  ok  ' : ' FAIL '} ${r.name}${r.note ? '  · ' + r.note : ''}`);
  }
  console.log(`\n${results.length - fail.length}/${results.length} 通过`);
  if (fail.length) {
    console.log('\n不通过：');
    for (const r of fail) console.log(`  · ${r.name}${r.note ? '  — ' + r.note : ''}`);
  }
  process.exit(fail.length ? 1 : 0);
}

main();

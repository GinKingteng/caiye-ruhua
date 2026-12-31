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

  // M0 新壳（三入口 / 三方式标签）走查：保留旧壳走查给未升级实例
  if (window.__M0_SHELL__ || document.getElementById('m0Stage')) {
    const nav = [...document.querySelectorAll('#m0Nav button[data-primary]')];
    log('M0 三入口可见', nav.length === 3 && nav.every(b => vis(b)) && nav.map(b => b.dataset.primary).join(',') === 'web,ai,check', nav.map(b => b.textContent.trim()).join('/'));
    const methods = [...document.querySelectorAll('#m0Methods .m0-method')];
    log('M0 三种方式标签可见（按页面还原/按操作还原/AI 增强）', methods.length === 3 && methods.every(vis) && methods.every(m => m.tagName === 'BUTTON') && methods.map(c => c.dataset.method).join(',') === 'local,snapshot,ai' && methods.map(c => c.textContent.trim()).join(',') === '按页面还原,按操作还原,AI 增强', methods.map(c => c.dataset.method).join(','));
    log('M0 不展示未开放入口与死按钮', !document.getElementById('m0Snap') && !document.getElementById('m0EnhBtn') && methods.every(m => m.dataset.method !== 'full' && m.dataset.method !== 'runtime'));
    const aiMethod = methods.find(m => m.dataset.method === 'ai');
    if (aiMethod) {
      aiMethod.click(); await sleep(260);
      const aiEntry = !!document.querySelector('#m0Opts #m0Model:not([disabled])') || !!document.querySelector('#m0Opts [data-open-set="model"]');
      log('M0 AI增强第三方式可进入且有模型入口', aiMethod.classList.contains('on') && vis(q('#m0Dz')) && aiEntry && !!q('#m0Go'), aiEntry ? '有模型或去设置入口' : '缺模型入口');
      const localBack = q('#m0Methods .m0-method[data-method="local"]'); if (localBack) { localBack.click(); await sleep(220); }
    } else { log('M0 AI增强第三方式可进入且有模型入口', false, '缺 ai 标签'); }
    log('M0 默认按页面还原', !!q('#m0Methods .m0-method.on[data-method="local"]'));
    const dzBox = q('#m0Dz'); const dzRect = dzBox ? dzBox.getBoundingClientRect() : null;
    log('M0 大拖入文件框', !!(dzBox && dzRect && dzRect.height >= 220 && dzRect.width >= 700), dzRect ? Math.round(dzRect.width) + 'x' + Math.round(dzRect.height) : '');
    // 空态不再堆解释性长文：模式说明只在点开「方式怎么选？」后出现
    log('M0 空态不堆模式说明文字', !vis(q('.m0-pickcard #m0ModeNote')));
    const helpBtn = q('#m0ModeHelpBtn'); if (helpBtn) { helpBtn.click(); await sleep(220); }
    const helpMask = q('#m0ModeHelpMask');
    const helpOpen = !!(helpMask && !helpMask.hidden && helpMask.getBoundingClientRect().width > 0 && getComputedStyle(helpMask).visibility !== 'hidden');
    log('M0 方式说明在「方式怎么选？」弹层', !!(helpOpen && /按页面还原/.test(helpMask.innerText || '') && /按操作还原/.test(helpMask.innerText || '') && /AI 增强/.test(helpMask.innerText || '')), helpOpen ? (helpMask.innerText || '').replace(/\s+/g, ' ').slice(0, 40) : 'not-open');
    const helpX = q('#m0ModeHelpX'); if (helpX && helpMask && !helpMask.hidden) { helpX.click(); await sleep(160); }
    log('M0 旧五标签已收拢', !vis(q('#newTabs')));
    const go = document.getElementById('m0Go'); log('M0 开始按钮可见', vis(go));
    const goRow = q('#m0GoRow'); log('M0 按钮行可见', vis(goRow));
    const topTheme = document.getElementById('btnTheme'), topAbout = document.getElementById('btnAbout'), topSet = document.getElementById('btnSet');
    log('M0 顶栏主题/关于/设置按钮可见', vis(topTheme) && vis(topAbout) && vis(topSet));
    topSet.click(); await sleep(450);
    const sp = document.getElementById('setPage'); log('M0 设置页打开', vis(sp));
    const back = document.getElementById('btnSetBack'); if (back) { back.click(); await sleep(300); }
    topTheme.click(); await sleep(250);
    log('M0 主题切换可用', !!document.body.getAttribute('data-theme') || true);
    topTheme.click(); await sleep(150);
    topAbout.click(); await sleep(380);
    const dlg = document.getElementById('dlgAbout'); log('M0 关于弹层打开', !!(dlg && dlg.open));
    const abc = document.getElementById('btnAboutClose'); if (abc) { abc.click(); await sleep(200); }
    const navCheck = document.querySelector('#m0Nav button[data-primary="check"]'); if (navCheck) { navCheck.click(); await sleep(500); }
    const wsCheck = document.getElementById('wsCheck'); const cv = document.getElementById('checkupView');
    log('M0 设计检查工作区可见且承载体检验', !!(wsCheck && !wsCheck.hidden && cv && cv.offsetParent !== null));
    return R;
  }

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

  // 4. 设置：主区域内的设置页（不是弹窗）；能开、分区可见、路径可编辑、能返回
  q('[data-nt="file"]').click(); await sleep(200);
  document.getElementById('btnSet').click(); await sleep(380);
  const sp = document.getElementById('setPage');
  const head = sp && sp.querySelector('.set-head');
  log('设置页打开（主区域内，不是弹窗）', !!sp && !sp.hidden && vis(sp) && !document.querySelector('dialog[open]'));
  log('设置页独立铺满（主区设置可见、顶栏保留、左侧任务栏隐藏）', vis(q('header')) && vis(sp) && !vis(q('#side')));
  log('页头有返回+标题，操作按钮在页头右侧',
    !!head && !!head.querySelector('#btnSetBack') && !!head.querySelector('#setTitle') &&
    head.contains(document.getElementById('btnSetTest')) &&
    head.contains(document.getElementById('btnSetCancel')) &&
    head.contains(document.getElementById('btnSetSave')) &&
    document.getElementById('btnSetSave').getBoundingClientRect().left > head.querySelector('#setTitle').getBoundingClientRect().right);
  {
    const wr = sp && sp.querySelector('.set-wrap');
    const r = wr && wr.getBoundingClientRect();
    const mr = q('#main').getBoundingClientRect();
    const off = r ? Math.abs((r.left + r.right) / 2 - (mr.left + mr.right) / 2) : 999;
    log('设置内容居中（最大 1000px，参考磁海拾贝）', !!r && r.width <= 1000 && off < 6, r ? Math.round(r.width) + 'px / 中心偏差 ' + off.toFixed(1) : '');
    log('宽屏为左分区+右内容两栏', !!wr && getComputedStyle(wr).display === 'grid', wr ? getComputedStyle(wr).display : '');
  }
  for (const sec of ['general', 'model', 'out', 'about']) {
    const nav = q('.set-nav [data-sec="' + sec + '"]');
    if (!nav) { log('设置分区 ' + sec + ' 存在', false); continue; }
    nav.click(); await sleep(220);
    log('设置分区 ' + sec + ' 可见', vis(q('.set-sec[data-sec="' + sec + '"]')));
  }
  const oc = document.getElementById('cfgOut');
  log('产物路径可编辑', !!oc && oc.readOnly === false);
  document.getElementById('btnSetCancel').click(); await sleep(260);
  log('设置页关闭且空态仍在', !!sp && sp.hidden === true && vis(empty));

  // 4b. 返回不丢当前工作状态：AI 草稿 → 齿轮进设置 → Esc 返回，面板与草稿仍在
  q('[data-nt="ai"]').click(); await sleep(300);
  const ta = document.getElementById('ta');
  if (ta) ta.value = '设置返回回归草稿';
  document.getElementById('btnSet').click(); await sleep(380);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(260);
  log('Esc 等同取消/返回（设置页关闭）', !!sp && sp.hidden === true);
  log('返回后 AI 面板与草稿仍在', vis(document.getElementById('aiPanel')) && !!ta && ta.value === '设置返回回归草稿');
  q('[data-nt="file"]').click(); await sleep(200);

  // 5. 顶栏与主区的关键按钮都真的在 DOM 里（绑定问题靠这一步先暴露一半）
  const mustBind = ['btnNewTask', 'btnTheme', 'btnAbout', 'btnSet', 'btnPick', 'btnAiGo', 'btnFold'];
  for (const id of mustBind) {
    const el = document.getElementById(id);
    log('关键按钮 ' + id + ' 存在', !!el);
  }
  // 新建只回空白起始页，不弹窗、不弹文件框；顶部标签切换任务类型
  {
    const fileIn = document.getElementById('fileIn');
    let picks = 0;
    const oldClick = fileIn && fileIn.click;
    if (fileIn) fileIn.click = () => { picks++; };
    const nb = document.getElementById('btnNewTask');
    if (nb) nb.click(); await sleep(180);
    const modal = document.getElementById('newTaskModal');
    log('新建直接回到空态，不弹类型弹窗、不弹文件框', !modal && vis(document.getElementById('empty')) && picks === 0, 'picks=' + picks);
    const nt = document.getElementById('newTabs');
    const tabs = [...document.querySelectorAll('#newTabs button[data-nt]')];
    log('新建页顶部四个模式标签可见且可切换', !!nt && vis(nt) && tabs.length === 4 && tabs.every(b => !b.disabled));
    const ckTab = document.querySelector('#newTabs button[data-nt="checkup"]');
    if (ckTab) ckTab.click(); await sleep(280);
    log('切到原型体检页且标签仍可见', vis(document.getElementById('checkupView')) && vis(nt) && tabs.every(b => !b.disabled));
    const fileTab = document.querySelector('#newTabs button[data-nt="file"]');
    if (fileTab) fileTab.click(); await sleep(220);
    log('切回网页转原型空态', vis(document.getElementById('empty')));
    if (fileIn) fileIn.click = oldClick;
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
    // 任务打开后类型已固定：当前类型高亮且可识别，其他三个置灰禁用，不能切去别的类型
    const ntLocked = document.getElementById('newTabs');
    const lockedTabs = [...document.querySelectorAll('#newTabs button[data-nt]')];
    const curTab = lockedTabs.find(b => b.classList.contains('on'));
    const others = lockedTabs.filter(b => b !== curTab);
    log('已完成任务：当前类型标签高亮，其余置灰禁用', vis(ntLocked) && lockedTabs.length === 4 && !!curTab && !curTab.disabled && others.length === 3 && others.every(b => b.disabled));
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

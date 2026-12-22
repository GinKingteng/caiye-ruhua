#!/usr/bin/env node
/**
 * 原型体检（checkup）客户端点击走查 —— 技术方案 §10.5 / T20、§10.6。
 *
 * 用真实 Chrome（vendor/zee-rp/studio/cdp.mjs 的 launchChrome）在隔离服务实例上点一遍：
 *   A. 顶栏「原型体检」按钮 → 面板打开；模式切换（原型体检 / 提炼设计规范）；
 *      两个 AI 开关默认未勾选；HTML 导出格式固定勾选且禁用；无文件时「开始检查」禁用；
 *      关闭面板后旧界面两个标签仍可切换；历史抽屉能开能关。
 *   B. 样本端到端（有 fixture + Python + 浏览器时）：
 *      选文件 → 上传/校验完成 →「开始检查」→ 预览页「确认并开始检查」→ 运行阶段 → 结果页
 *      → 「重新导出」弹窗 → 导出完成 → 关闭 → 历史抽屉出现该记录 → 结果页重新检查可用。
 *
 * 隔离：自起临时 PORT / PROTO_OUT / PROTO_DATA / PROTO_API_TOKEN；不写正式目录。
 * 用法：
 *   node scripts/checkup-ui-click.mjs [--skip-flow] [--keep]
 * 退出码 0 = 全绿；1 = 有红项。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_FLOW = process.argv.includes('--skip-flow');
const KEEP = process.argv.includes('--keep');
const FIXTURE = path.join(REPO_ROOT, 'checkup', 'tests', 'fixtures', 'checkup', 'page.html');
const RUN_TIMEOUT_MS = Number(process.env.CHECKUP_TIMEOUT_MS || 240000);

const results = [];
const push = (name, ok, note = '') => results.push({ name, ok: !!ok, note });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

async function startServer({ out, data, token, port }) {
  const env = { ...process.env, PORT: String(port), PROTO_OUT: out, PROTO_DATA: data, PROTO_API_TOKEN: token };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(process.execPath, ['server.mjs'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25000;
  let up = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) break;
    try { const r = await fetch(base + '/api/health'); if (r.ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  return {
    proc, base, up, getLog: () => log.slice(-2000),
    async stop() {
      try { proc.kill('SIGTERM'); } catch {}
      const end = Date.now() + 3000;
      while (proc.exitCode === null && proc.signalCode === null && Date.now() < end) await sleep(50);
      try { proc.kill('SIGKILL'); } catch {}
    },
  };
}

const PART_A = `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const q = s => document.querySelector(s);
  const vis = el => { if (!el || el.hidden) return false; const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && r.width > 0 && r.height > 0; };
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = fn(); if (v) return v; } catch {} await sleep(120); } return null; };
  const R = [];
  const log = (k, ok, note) => R.push({ k, ok: !!ok, note: note || '' });

  try {
    const taskBtn = await waitFor(() => q('#btnNewTask'), 12000);
    log('顶栏出现「新建」入口', !!taskBtn, taskBtn ? taskBtn.textContent.trim() : '未找到 #btnNewTask');
    log('不再有「新建」下拉菜单', !q('#newMenu'));
    const btn = q('[data-nt="checkup"]');
    log('顶部四个模式标签存在', ['file','ai','checkup','spec'].every(k => q('[data-nt="' + k + '"]')));
    if (q('[data-nt="spec"]')) q('[data-nt="spec"]').click();
    await waitFor(() => q('[data-nt="spec"]') && q('[data-nt="spec"]').classList.contains('on') && vis(q('#checkupView')), 3000);
    log('顶部标签切到提炼规范生效', q('[data-nt="spec"]') && q('[data-nt="spec"]').classList.contains('on') && vis(q('#checkupView')));
    if (btn) btn.click();
    const view = await waitFor(() => q('#checkupView'), 6000);
    await waitFor(() => vis(q('#checkupView')), 4000);
    log('点击标签打开体检面板', view && vis(view), view ? '面板宽度 ' + Math.round(view.getBoundingClientRect().width) : '未找到 #checkupView');
    log('体检嵌入主工作区（不再全屏覆盖）', q('#checkupView') && q('#checkupView').parentElement && q('#checkupView').parentElement.id === 'main');
    const checkupTab = q('[data-nt="checkup"]');
    const specBtn = q('[data-nt="spec"]');
    log('模式切换存在', checkupTab && specBtn && checkupTab.textContent.includes('原型体检') && specBtn.textContent.includes('提炼设计规范'));
    log('默认模式为原型体检', checkupTab && checkupTab.classList.contains('on'));

    // AI 开关默认未勾选（无模型时可能被禁用）
    const aiSem = q('#ckAiSemantic');
    log('AI 语义检查默认未勾选', aiSem && aiSem.checked === false, aiSem ? (aiSem.disabled ? '（无模型已禁用）' : '') : '未找到 #ckAiSemantic');
    const aiSpecEl = q('#ckAiSpec');
    if (aiSpecEl) log('AI 规范增强默认未勾选', aiSpecEl.checked === false, aiSpecEl.disabled ? '（无模型已禁用）' : '');

    // 导出格式：HTML 固定勾选且禁用；Word/PDF 可选
    const fmtBoxes = [...document.querySelectorAll('.ck-checks input[type="checkbox"]')];
    const htmlBox = fmtBoxes.find(x => (x.parentElement.textContent || '').includes('HTML'));
    log('HTML 导出格式固定勾选且禁用', !!htmlBox && htmlBox.checked && htmlBox.disabled, htmlBox ? htmlBox.parentElement.textContent.trim() : '未找到 HTML 格式勾选');
    log('Word / PDF 导出格式可选', !!q('#ckFmtDocx') && !!q('#ckFmtPdf'));

    // 无文件时「开始检查」禁用
    const startBtn = q('[data-act="start-check"]');
    log('没有原型文件时「开始检查」禁用', !!startBtn && startBtn.disabled === true);

    // 切到提炼设计规范：只剩规范上传区，按钮叫「开始提炼」
    specBtn && specBtn.click();
    await waitFor(() => q('[data-act="start-check"]') && q('[data-act="start-check"]').textContent.includes('开始提炼'), 3000);
    log('切到「提炼设计规范」模式', q('[data-act="start-check"]') && q('[data-act="start-check"]').textContent.includes('开始提炼') && !q('#ckProtoFile'));
    const specIn = q('#ckSpecFile');
    log('规范文件接受 HTML 与 Axure', !!specIn && /\.html/.test(specIn.accept||'') && /\.rp/.test(specIn.accept||'') && /\.zip/.test(specIn.accept||''), specIn ? specIn.accept : '未找到 #ckSpecFile');
    q('[data-nt="checkup"]') && q('[data-nt="checkup"]').click();
    await waitFor(() => q('#ckProtoFile'), 3000);
    log('切回「原型体检」模式', !!q('#ckProtoFile'));

    // 切回网页转原型：四个模式标签保持可见，旧界面标签仍可切换
    const fileTab = q('[data-nt="file"]');
    if (fileTab) fileTab.click();
    await waitFor(() => !vis(q('#checkupView')), 3000);
    log('切回网页转原型隐藏体检', !vis(q('#checkupView')));
    const aiTab = q('[data-nt="ai"]');
    log('旧界面两个标签仍在', !!aiTab && !!fileTab);
    if (aiTab) { aiTab.click(); await sleep(300); }
    log('旧界面 AI 标签可切换', !!q('#aiPanel') && vis(q('#aiPanel')));
    if (fileTab) { fileTab.click(); await sleep(300); }
    log('旧界面文件标签可切换', !!(q('#empty') || q('#done') || q('#running')) && (vis(q('#empty')) || vis(q('#done')) || vis(q('#running'))));

    // 重新打开 + 历史抽屉开合
    if (q('[data-nt="checkup"]')) q('[data-nt="checkup"]').click();
    await waitFor(() => vis(q('#checkupView')), 4000);
    const histBtn = q('[data-act="open-history"]');
    if (histBtn) histBtn.click();
    await waitFor(() => q('.ck-hist'), 4000);
    log('历史抽屉可打开', !!q('.ck-hist') && vis(q('.ck-hist')));
    if (histBtn) histBtn.click();
    if (q('.ck-hist')) {
      const hc = q('[data-act="close-history"]');
      if (hc) hc.click();
    }
    await waitFor(() => !q('.ck-hist'), 3000);
    log('历史抽屉可关闭', !q('.ck-hist'));

    // 给后续流程留一个干净状态：resize 触发面板重渲染后保持打开
    window.dispatchEvent(new Event('resize'));
    await sleep(300);
  } catch (e) {
    log('A 部分执行', false, String(e && e.stack || e).slice(0, 400));
  }
  return R;
})()`;

function buildPartB(fixtureText) {
  const htmlStr = JSON.stringify(fixtureText);
  return `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const q = s => document.querySelector(s);
  const vis = el => { if (!el || el.hidden) return false; const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && r.width > 0 && r.height > 0; };
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = fn(); if (v) return v; } catch {} await sleep(180); } return null; };
  const alerts = () => [...document.querySelectorAll('.ck-alert.err')].map(x => (x.innerText || '').trim()).filter(Boolean).join(' | ');
  const R = [];
  window.confirm = () => true; // 无头浏览器不处理原生 confirm；真实客户端由 Swift WKUIDelegate 弹 NSAlert
  const log = (k, ok, note) => R.push({ k, ok: !!ok, note: note || '' });
  try {
    // 确保面板打开且处于准备步骤
    if (!vis(q('#checkupView'))) { const b = q('[data-nt="checkup"]'); if (b) b.click(); await waitFor(() => vis(q('#checkupView')), 5000); }
    const back = q('[data-act="back-prepare"]');
    if (back) { back.click(); await sleep(400); }

    // 1) 通过隐藏 input 送样本文件（DataTransfer 构造 File 触发 change）
    const input = await waitFor(() => q('#ckProtoFile'), 5000);
    if (!input) { log('找到原型文件输入框', false, '未找到 #ckProtoFile'); return R; }
    const dt = new DataTransfer();
    dt.items.add(new File([${htmlStr}], 'page.html', { type: 'text/html' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(300);
    log('选中样本文件后显示文件名', !!(await waitFor(() => document.querySelector('.ck-file b[title*="page.html"], .ck-file b') && ((document.querySelector('.ck-file b') || {}).textContent || '').includes('page.html'), 4000)) || !!(await waitFor(() => q('.ck-file'), 3000)), '');
    const startReady = await waitFor(() => { const b = q('[data-act="start-check"]'); return b && !b.disabled ? b : null; }, 40000);
    if (!startReady) {
      log('上传并校验后「开始检查」可点', false, '等待超时；提示：' + (alerts() || '无错误提示') + '；状态文本：' + ((q('.ck-file span') || {}).textContent || '').slice(0, 120));
      return R;
    }
    log('上传并校验后「开始检查」可点', true);

    // 2) 开始检查 → 预览
    startReady.click();
    const confirm = await waitFor(() => q('[data-act="confirm-start"]'), 20000);
    if (!confirm) { log('进入预览步骤', false, '超时；提示：' + (alerts() || '无错误提示')); return R; }
    log('进入预览步骤', true, (q('#checkupView .ck-wrap') ? '' : '') + '预览页有「确认并开始检查」');
    log('预览页有返回修改', !!q('[data-act="back-prepare"]'));

    // 3) 确认并开始 → 运行 → 结果
    confirm.click();
    let sawRunning = false;
    const resTop = await waitFor(() => {
      if (q('#ckRunStages')) sawRunning = true;
      const err = alerts();
      if (err && !q('#ckRunStages')) return { err };
      return q('.ck-res-top') ? q('.ck-res-top') : null;
    }, ${Math.max(10000, RUN_TIMEOUT_MS)});
    if (!resTop || resTop.err) {
      const err = (resTop && resTop.err) || alerts();
      log('运行完成并进入结果页', false, '超时/失败；提示：' + (err || '无错误提示') + '；阶段：' + ((q('#ckRunStages') || {}).textContent || '').slice(0, 160));
      return R;
    }
    log('运行阶段出现过（阶段进度条）', sawRunning, sawRunning ? '' : '未捕捉到运行中画面（任务很快完成）');
    log('进入结果页', true, (resTop.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120));
    log('结果页有「重新导出」', !!q('[data-act="open-export"]'));
    log('结果页有「打开报告」与「打开目录」', [...document.querySelectorAll('[data-act="open-external"]')].length >= 2);
    log('结果页有「重新检查」', !!q('[data-act="recheck"]'));

    // 4) 重新导出弹窗 → 开始导出 → 导出完成
    const expBtn = q('[data-act="open-export"]');
    if (expBtn) {
      expBtn.click();
      const doExp = await waitFor(() => { const b = q('[data-act="do-export"]'); return b && !b.disabled ? b : null; }, 6000);
      if (doExp) {
        doExp.click();
        const done = await waitFor(() => { const b = q('[data-act="close-export"]'); return b && (b.textContent || '').includes('完成') ? b : null; }, 90000);
        log('结果页重新导出完成', !!done, done ? '' : '弹窗提示：' + ((q('#ckModalRoot') || {}).innerText || '').replace(/\\s+/g, ' ').slice(0, 160));
        const closeExp = done || q('[data-act="close-export"]');
        if (closeExp) closeExp.click();
        await waitFor(() => !q('#ckModalRoot') || !vis(q('#ckModalRoot')), 4000);
      } else {
        log('结果页重新导出完成', false, '未出现「开始导出」按钮：' + ((q('#ckModalRoot') || {}).innerText || '').replace(/\\s+/g, ' ').slice(0, 160));
        const m = q('[data-act="close-export"]') || q('[data-act="export-mask"]');
        if (m) m.click();
      }
    }

    // 5) 历史抽屉里出现刚完成的记录
    const hb = q('[data-act="open-history"]');
    if (hb) hb.click();
    const hist = await waitFor(() => q('.ck-hist'), 5000);
    await sleep(600);
    const histText = (q('#ckHistList') || {}).innerText || '';
    log('历史抽屉出现体检记录', !!hist && /page\.html/.test(histText) === true, histText ? histText.replace(/\\s+/g, ' ').trim().slice(0, 100) : '历史列表为空');
    const hc = q('[data-act="close-history"]');
    if (hc) hc.click();
    await waitFor(() => !q('.ck-hist'), 3000);
    // 6) 体检记录合并到左侧任务列表，点击可重新打开结果
    const ckRow = await waitFor(() => q('#taskList .task[data-ck]'), 5000);
    log('体检记录同步到左侧任务列表', !!ckRow, ckRow ? (ckRow.innerText || '').replace(/\\s+/g, ' ').slice(0, 80) : '未找到体检任务');
    if (ckRow) {
      ckRow.click();
      await waitFor(() => vis(q('#checkupView')) && q('[data-nt="checkup"]') && q('[data-nt="checkup"]').classList.contains('on'), 5000);
    }
    log('左侧体检记录点击可重新打开结果', vis(q('#checkupView')) && q('[data-nt="checkup"]') && q('[data-nt="checkup"]').classList.contains('on'));
    // 7) 在结果页状态下逐一切换顶部四个标签，内容必须可见不空白
    const tab = k => q('[data-nt="' + k + '"]');
    const clickTab = async k => { const b = tab(k); if (b) b.click(); await sleep(350); };
    await clickTab('file');
    log('结果页→网页转原型可见内容', vis(q('#empty')) || vis(q('#done')) || vis(q('#running')) || vis(q('#queued')));
    await clickTab('ai');
    log('结果页→AI 起草可见内容', vis(q('#aiPanel')));
    await clickTab('checkup');
    await waitFor(() => vis(q('#checkupView')), 3000);
    log('AI→原型体检可见内容', vis(q('#checkupView')) && (q('#checkupView').innerText || '').trim().length > 0);
    await clickTab('spec');
    await waitFor(() => vis(q('#checkupView')) && /开始提炼/.test(q('#checkupView').innerText || ''), 3000);
    log('体检→提炼设计规范可见内容', vis(q('#checkupView')) && /开始提炼/.test(q('#checkupView').innerText || ''));
    await clickTab('checkup');
    await waitFor(() => vis(q('#checkupView')) && q('#ckSpecFile') === null, 3000);
    log('提炼→原型体检可见内容', vis(q('#checkupView')) && /开始检查/.test(q('#checkupView').innerText || ''));
  } catch (e) {
    log('B 部分执行', false, String(e && e.stack || e).slice(0, 400));
  }
  return R;
})()`;
}

function emit(rows) {
  if (!Array.isArray(rows)) throw new Error('走查脚本没有返回数组：' + JSON.stringify(rows).slice(0, 200));
  for (const r of rows) push(r.k, r.ok, r.note);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-checkup-ui-'));
  const out = path.join(tmpRoot, 'out');
  const data = path.join(tmpRoot, 'data');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const token = randomBytes(16).toString('hex');
  const port = await getFreePort();

  let srv = null;
  let browser = null;
  try {
    srv = await startServer({ out, data, token, port });
    if (!srv.up) throw new Error('隔离服务 25s 内未就绪；日志尾部：\n' + srv.getLog());
    console.log(`隔离实例：${srv.base}（OUT=${out}）`);

    browser = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
    const page = await browser.openPage('about:blank');
    await page.navigate(`${srv.base}/`, 20000);
    await sleep(1200);

    // A 部分
    emit(await page.evaluate(PART_A, { timeoutMs: 60000 }));

    // B 部分
    if (SKIP_FLOW) {
      push('样本端到端点击（--skip-flow）', true, '已跳过');
    } else if (!fs.existsSync(FIXTURE)) {
      push('样本端到端点击', false, `缺样本 ${path.relative(REPO_ROOT, FIXTURE)}`);
    } else {
      const fixtureText = fs.readFileSync(FIXTURE, 'utf8');
      emit(await page.evaluate(buildPartB(fixtureText), { timeoutMs: Math.max(120000, RUN_TIMEOUT_MS + 60000) }));
    }
  } catch (e) {
    push('走查执行', false, String(e && e.message || e).slice(0, 600));
  } finally {
    try { await browser?.close?.(); } catch {}
    try { await srv?.stop?.(); } catch {}
    if (KEEP) console.log(`临时目录保留：${tmpRoot}`);
    else { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} }
  }

  const fail = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '  ok  ' : ' FAIL '} ${r.name}${r.note ? '  · ' + r.note : ''}`);
  console.log(`\n${results.length - fail.length}/${results.length} 通过`);
  process.exit(fail.length ? 1 : 0);
}

main().catch((e) => {
  console.error('checkup-ui-click 异常：', e && e.stack || e);
  process.exit(1);
});

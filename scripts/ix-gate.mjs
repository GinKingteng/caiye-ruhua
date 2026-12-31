#!/usr/bin/env node
/**
 * 交互结构门禁（P0 最小集）：用 vendor 里的 rp-read（读真实 .rp 的解析层）断言交互夹具转换后的结构指标。
 *
 * 与 import-gate.mjs 的区别：import-gate 断言的是「rp1 文本里出现某片段」；这里读的是最终 .rp 文件的
 * 结构（页数 / 交互动作数 / 动态面板状态 / 页面引用有效性 / 悬空引用 / 命名），可度量、可失败。
 *
 * 用法：
 *   node scripts/ix-gate.mjs [--port <已有实例端口>] [--rp-version 11] [--out /tmp/caiye-ix-gate.json] [--verbose]
 *   默认自起隔离实例（随机端口 + 临时 PROTO_DATA/PROTO_OUT/PROTO_API_TOKEN），不碰正式数据/7788/7799。
 *
 * 指标（每样本）：
 *   pages、widgets、dynamicPanels、panelStates、interactions、actions、interactiveWidgets（带交互的元件数）、
 *   linkActions、pageRefsTotal、pageRefsValid、danglingRefs、warnings（rp-read problems 数）、
 *   namedWidgets、readableWidgets、pagesReadable（命名可读性计数）。
 *
 * 断言（每样本）：
 *   · 转换成功且 rpBytes>0；rp-read 可解析（records.unparseable==0）
 *   · pages == 期望页数；actions >= 下限；interactiveWidgets >= 下限；dynamicPanels/panelStates >= 下限（若给）
 *   · link 动作数 >= 下限；所有「打开页面「X」」的 X 都存在于 sitemap.pages（pageRefsValid == total）
 *   · danglingRefs == 0；warnings（problems）== 0
 *   · 页面名全部可读（非空/非 GUID/非 page_N）；namedWidgets >= 1；指定事件必须出现
 *
 * 局限（如实记录）：
 *   · 这里断言的是「结构存在且引用有效」，不是「点下去行为正确」——没有行为回放（HIR/ICP 目标见规划）。
 *   · focus-input 的 focus/input 目前是画面固化 + hover 交互，本门禁不把 focus/input 语义算通过。
 *   · rp-read 只解析 .rp，不等价于 Axure 真实打开/编译/渲染。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRp } from '../vendor/zee-rp/scripts/rp-read.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export const IX_CASES = [
  { file: 'interact-tabs.html', expect: { pages: 1, minActions: 6, minInteractiveWidgets: 2, minDynamicPanels: 1, minPanelStates: 2 }, note: 'tabs → 动态面板 + set-panel-state（另有 set-check）' },
  { file: 'interact-details.html', expect: { pages: 1, minActions: 3, minInteractiveWidgets: 1 }, note: 'details 展开/收起（toggle + OnLoad hide）' },
  { file: 'interact-hover.html', expect: { pages: 1, minActions: 4, minInteractiveWidgets: 2 }, note: 'CSS :hover 列表 → OnMouseOver/OnMouseOut show/hide' },
  { file: 'hover-menu.html', expect: { pages: 1, minActions: 2, minInteractiveWidgets: 1, minEvents: ['OnMouseOver', 'OnMouseOut'] }, note: 'hover 下拉菜单' },
  { file: 'accordion-toggle.html', expect: { pages: 1, minActions: 3, minInteractiveWidgets: 1 }, note: 'aria-expanded 手风琴 toggle' },
  { file: 'focus-input.html', expect: { pages: 1, minActions: 4, minInteractiveWidgets: 2 }, note: 'hover/focus/input 画面（目前是画面固化 + hover 交互）' },
  { file: 'spa-tabs.html', expect: { pages: 2, minActions: 2, minLinkActions: 2, minInteractiveWidgets: 1 }, note: 'JS 重渲染 tabs → 2 页 + 页面跳转（页面引用校验有真实数据）' },
  { file: 'dynamic-panel-stack.html', expect: { pages: 3, minActions: 12, minInteractiveWidgets: 3, minDynamicPanels: 1 }, note: '3 页 + 动态面板状态布局' },
  { file: 'table-with-links.html', expect: { pages: 1, minActions: 8, minInteractiveWidgets: 1, minEvents: ['OnClick', 'OnBeforeItemLoad'] }, note: 'M2：含行内链接/按钮/输入/下拉的表格 → 原生中继器 + 行模板控件（open-link 带 [[Item.ColumnN]]）' },
  { file: 'repeater-row-action.html', expect: { pages: 1, minActions: 20, minInteractiveWidgets: 8, minEvents: ['OnClick', 'OnBeforeItemLoad', 'OnItemLoad'] }, note: 'M2：行按钮/展开行 OnItemLoad when/排序/筛选/分页 → repeater-sort/filter/set-repeater-page + 逐条 warning' },
  // M4b（表单交互与弹窗行为）：结构下限 + 关键事件。条件细节（when 谓词/动作目标/复位）由 tests/form-ix.test.mjs 断言。
  { file: 'form-validation.html', expect: { pages: 1, minActions: 30, minInteractiveWidgets: 1, minEvents: ['OnClick'] }, note: '表单校验：提交按钮 click 多组 Case（每字段一组独立 if/else-if、同字段规则互斥）+ 入口复位组 + 合法条件组（所有违规取反）；阈值 50→30：旧值按“每条非法 case 都 hide 其它错误”的单链结构校准，并行结构改为入口复位组一次 hide，动作 38（能力有增无减，见第五轮记录）' },
  { file: 'modal-overlay.html', expect: { pages: 1, minActions: 5, minInteractiveWidgets: 2, minDynamicPanels: 1, minPanelStates: 1, minEvents: ['OnClick', 'OnKeyUp'] }, note: '弹窗：多入口同一面板 lightbox、遮罩 click hide、页面 OnKeyUp 关闭、关闭复位' },
];

// M1 交互版（按操作还原）：把已采集的 hover / focus / input 状态写成 Axure 原生交互。
// 每个夹具分别验证「开交互版」（初始页出现对应事件/动作/可解析目标）与「默认关」（初始页不出现新事件，画面页仍在）。
export const SCENE_IX_CASES = [
  {
    file: 'hover-ix.html', stateFilter: (s) => s.kind === 'hover',
    expect: { pages: 2, ixEvents: ['OnMouseOver', 'OnMouseOut'], actions: [
      { event: 'OnMouseOver', type: 'show' }, { event: 'OnMouseOut', type: 'hide' },
    ], defaultOff: { forbiddenEvents: ['OnMouseOver', 'OnMouseOut', 'OnFocus', 'OnLostFocus', 'OnTextChange'] } },
    note: 'CSS :hover 下拉 → mouseover 显示 / mouseout 隐藏（目标初始隐藏）',
  },
  {
    file: 'focus-ix.html', stateFilter: (s) => s.kind === 'input' && s.trigger === 'focus',
    expect: { pages: 2, ixEvents: ['OnFocus', 'OnLostFocus'], actions: [
      { event: 'OnFocus', type: 'show' }, { event: 'OnLostFocus', type: 'hide' },
    ], defaultOff: { forbiddenEvents: ['OnMouseOver', 'OnMouseOut', 'OnFocus', 'OnLostFocus', 'OnTextChange'] } },
    note: '聚焦建议框 → focus 显示 / blur 隐藏（聚焦边框高亮只保留在画面页）',
  },
  {
    file: 'input-ix.html', stateFilter: (s) => s.kind === 'input' && s.trigger === 'input',
    expect: { pages: 2, ixEvents: ['OnTextChange'], actions: [
      { event: 'OnTextChange', type: 'show' },
    ], defaultOff: { forbiddenEvents: ['OnMouseOver', 'OnMouseOut', 'OnFocus', 'OnLostFocus', 'OnTextChange'] } },
    note: '输入后建议框 → change（Axure OnTextChange）显示目标',
  },
];

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_REF_RE = /打开页面「([^」]+)」/;

/** 命名可读：非空、不是未命名、不是 GUID、不是纯编号、不是「类型+编号」的机器名 */
export function readableName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  if (s.includes('未命名')) return false;
  if (GUID_RE.test(s)) return false;
  if (/^#?\d+$/.test(s)) return false;
  if (/^(page|widget|panel|state|box|label|text)[_-]?\d+$/i.test(s)) return false;
  if (/^[0-9a-f]{8,}$/i.test(s) && !/[\u4e00-\u9fff]/.test(s)) return false;
  return true;
}

/**
 * 纯函数：对一个样本的 rp-read 结果做结构评估（供 CLI 与 selftest 共用）。
 * rp 为 readRp() 的返回；convOk/convError 是转换结果。
 */
export function evaluateCase(c, rp, convOk, convError = '') {
  const exp = c.expect || {};
  const fails = [];
  const chk = (cond, msg) => { if (!cond) fails.push(msg); };
  const pages = rp && rp.pages ? rp.pages : [];
  const pageNames = new Set((rp && rp.sitemap && rp.sitemap.pages || []).map(p => p.name));
  const actions = [];
  const events = new Set();
  let interactiveWidgets = 0;
  let widgets = 0, widgetsNamed = 0, widgetsReadable = 0;
  for (const pg of pages) {
    widgets += (pg.widgets || []).length;
    for (const w of (pg.widgets || [])) {
      if (w.name) widgetsNamed++;
      if (readableName(w.name)) widgetsReadable++;
      const wIx = w.interactions || [];
      if (wIx.length) interactiveWidgets++;
      for (const ix of wIx) {
        events.add(ix.event);
        for (const kase of (ix.cases || [])) for (const a of (kase.actions || [])) actions.push({ page: pg.name, widget: w.name, event: ix.event, type: a.type, human: a.human });
      }
    }
    for (const ix of (pg.interactions || [])) {
      events.add(ix.event);
      for (const kase of (ix.cases || [])) for (const a of (kase.actions || [])) actions.push({ page: pg.name, widget: '(页面)', event: ix.event, type: a.type, human: a.human });
    }
  }
  const linkActions = actions.filter(a => a.type === 'link');
  const pageRefs = [];
  let pageRefsInvalid = 0;
  for (const a of linkActions) {
    const m = PAGE_REF_RE.exec(String(a.human || ''));
    if (!m) continue; // 打开链接/刷新/返回上一页 不是页面引用
    const target = m[1];
    const valid = pageNames.has(target);
    if (!valid) pageRefsInvalid++;
    pageRefs.push({ page: a.page, widget: a.widget, target, valid });
  }
  const pagesReadable = (rp && rp.sitemap && rp.sitemap.pages || []).filter(p => readableName(p.name)).length;
  const counts = (rp && rp.counts) || {};
  const metrics = {
    file: c.file,
    pages: counts.pages ?? pages.length,
    pagesExpected: exp.pages ?? null,
    pagesReadable,
    widgets,
    widgetsNamed,
    widgetsReadable,
    readableRate: widgets ? +(widgetsReadable / widgets).toFixed(4) : null,
    dynamicPanels: counts.dynamicPanels ?? 0,
    panelStates: counts.panelStates ?? 0,
    interactions: counts.interactions ?? 0,
    actions: counts.actions ?? actions.length,
    interactiveWidgets,
    linkActions: linkActions.length,
    pageRefsTotal: pageRefs.length,
    pageRefsValid: pageRefs.length - pageRefsInvalid,
    danglingRefs: counts.danglingRefs ?? 0,
    warnings: (rp && Array.isArray(rp.problems) ? rp.problems.length : null),
    events: [...events].sort(),
  };

  chk(convOk === true, `转换失败：${convError || '未知错误'}`);
  chk(!!rp, 'rp-read 读不出结构');
  if (rp) {
    chk((rp.records && rp.records.unparseable || 0) === 0, `rp-read records.unparseable=${rp.records && rp.records.unparseable}`);
    chk(metrics.pages === exp.pages, `页数 ${metrics.pages} ≠ 期望 ${exp.pages}`);
    chk(metrics.actions >= (exp.minActions || 0), `动作数 ${metrics.actions} < 期望下限 ${exp.minActions || 0}`);
    chk(metrics.interactiveWidgets >= (exp.minInteractiveWidgets || 0), `interactiveWidgets ${metrics.interactiveWidgets} < 期望下限 ${exp.minInteractiveWidgets || 0}`);
    if (exp.minDynamicPanels) chk(metrics.dynamicPanels >= exp.minDynamicPanels, `dynamicPanels ${metrics.dynamicPanels} < 期望下限 ${exp.minDynamicPanels}`);
    if (exp.minPanelStates) chk(metrics.panelStates >= exp.minPanelStates, `panelStates ${metrics.panelStates} < 期望下限 ${exp.minPanelStates}`);
    chk(metrics.linkActions >= (exp.minLinkActions || 0), `link 动作数 ${metrics.linkActions} < 期望下限 ${exp.minLinkActions || 0}`);
    chk(pageRefsInvalid === 0, `页面引用无效 ${pageRefsInvalid} 个：${pageRefs.filter(r => !r.valid).map(r => r.target).join('、')}`);
    chk(metrics.danglingRefs === 0, `danglingRefs=${metrics.danglingRefs} ≠ 0`);
    chk(metrics.warnings === 0, `rp-read problems（warnings）=${metrics.warnings} ≠ 0`);
    chk(pagesReadable === metrics.pages, `页面名不可读 ${metrics.pages - pagesReadable}/${metrics.pages}`);
    chk(widgetsNamed >= 1, `widget 命名数 ${widgetsNamed} < 1`);
    for (const ev of (exp.minEvents || [])) chk(events.has(ev), `缺少事件 ${ev}`);
  }
  return { file: c.file, note: c.note || '', ok: fails.length === 0, failures: fails, metrics, pageRefs };
}

/** 动作 human 文本里的目标元件名：「显示 列表 1（250ms）」「隐藏 列表 1（250ms）」 */
function actionTargetName(a) {
  const m = /(?:显示|隐藏|切换显示|show|hide|toggle)\s+([^（(]+?)(?:（\d+ms|\(|$)/.exec(String(a.human || ''));
  return m ? m[1].trim() : '';
}

/**
 * 纯函数：按操作还原 · 交互版的结构评估（供 CLI 使用）。
 * ix=true：初始页（01 …）必须出现期望事件类型 + 动作类型，且每个显隐动作的目标在页内/全部页元件名里可解析；
 * ix=false：初始页不得出现 defaultOff.forbiddenEvents（旧行为：只有画面页 + 页面跳转）。
 */
export function evaluateSceneIxCase(c, rp, convOk, convError = '', { ix = true } = {}) {
  const fails = [];
  const chk = (cond, msg) => { if (!cond) fails.push(msg); };
  chk(convOk === true, `转换失败：${convError || '未知错误'}`);
  chk(!!rp, 'rp-read 读不出结构');
  const exp = c.expect || {};
  const pages = rp && rp.pages ? rp.pages : [];
  const names = pages.map((p) => p.name);
  const initial = pages.find((p) => /^01\s/.test(p.name) || String(p.name).includes('初始页面')) || pages[0];
  const events = new Set();
  const actions = [];
  if (initial) {
    for (const w of (initial.widgets || [])) {
      for (const ixed of (w.interactions || [])) {
        events.add(ixed.event);
        for (const k of (ixed.cases || [])) for (const a of (k.actions || [])) actions.push({ event: ixed.event, widget: w.name || w.id, type: a.type, human: a.human, target: actionTargetName(a) });
      }
    }
    for (const ixed of (initial.interactions || [])) {
      events.add(ixed.event);
      for (const k of (ixed.cases || [])) for (const a of (k.actions || [])) actions.push({ event: ixed.event, widget: '(页面)', type: a.type, human: a.human, target: actionTargetName(a) });
    }
  }
  const widgetNames = new Set();
  for (const pg of pages) for (const w of (pg.widgets || [])) if (w.name) widgetNames.add(w.name);
  if (rp) {
    chk((rp.records && rp.records.unparseable || 0) === 0, `rp-read records.unparseable=${rp.records && rp.records.unparseable}`);
    chk(names.length === (exp.pages ?? 2), `页数 ${names.length} ≠ 期望 ${exp.pages ?? 2}`);
    chk((rp.problems || []).length === 0, `rp-read problems（warnings）=${(rp.problems || []).length} ≠ 0`);
    chk(((rp.counts && rp.counts.danglingRefs) || 0) === 0, `danglingRefs=${rp.counts && rp.counts.danglingRefs} ≠ 0`);
    if (ix) {
      for (const ev of (exp.ixEvents || [])) chk(events.has(ev), `初始页缺少事件 ${ev}（实际：${[...events].join('、') || '无'}）`);
      for (const want of (exp.actions || [])) {
        const hit = actions.find((a) => a.event === want.event && a.type === want.type && a.target && widgetNames.has(a.target));
        chk(!!hit, `缺动作 ${want.event} ${want.type} <目标可解析>（实际：${actions.map((a) => `${a.event}:${a.type}:${a.target || '?'}`).join(' | ') || '无'}）`);
      }
      for (const a of actions) {
        if (['show', 'hide', 'toggle'].includes(a.type)) chk(!!a.target && widgetNames.has(a.target), `动作 ${a.event} ${a.type} 的目标「${a.target || '?'}」在元件名里找不到`);
      }
    } else {
      for (const ev of ((exp.defaultOff && exp.defaultOff.forbiddenEvents) || [])) chk(!events.has(ev), `默认关时初始页不应出现事件 ${ev}`);
    }
    // 画面页仍保留（交互版不删画面页）
    chk(names.some((n) => /^(0[2-9]|[1-9]\d)\s/.test(n)), '除初始页外还应保留勾选的画面页');
  }
  const metrics = {
    file: c.file, mode: ix ? 'ix-on' : 'ix-off', pages: names.length,
    events: [...events].sort(), actions: actions.map((a) => ({ event: a.event, type: a.type, target: a.target, widget: a.widget })),
    danglingRefs: rp && rp.counts ? rp.counts.danglingRefs : null, problems: rp && rp.problems ? rp.problems.length : null,
  };
  return { file: c.file, note: c.note || '', mode: metrics.mode, ok: fails.length === 0, failures: fails, metrics };
}

// ── CLI ──
function parseCli(argv) {
  const out = { port: 0, rpVersion: '11', out: '', verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]) || 0;
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7)) || 0;
    else if (a === '--rp-version') out.rpVersion = String(argv[++i] || '11');
    else if (a === '--out') out.out = argv[++i] || '';
    else if (a === '--verbose') out.verbose = true;
    else if (/^\d+$/.test(a)) out.port = Number(a);
  }
  return out;
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  let PORT = cli.port, BASE = '', token = '', child = null, isoDir = null;
  const cleanup = () => {
    try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch {}
    try { if (isoDir) fs.rmSync(isoDir, { recursive: true, force: true }); } catch {}
  };
  const boot = async () => {
    if (PORT) { BASE = `http://127.0.0.1:${PORT}`; }
    else {
      await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { PORT = s.address().port; s.close(resolve); }); });
      isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-ix-gate-'));
      fs.mkdirSync(path.join(isoDir, 'data'), { recursive: true });
      const py = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
      const pySite = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
      const hasPy = fs.existsSync(py);
      if (hasPy) fs.writeFileSync(path.join(isoDir, 'data', 'config.json'), JSON.stringify({ python: py }));
      child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
        cwd: ROOT,
        env: {
          ...process.env, PORT: String(PORT), PROTO_DATA: path.join(isoDir, 'data'), PROTO_OUT: path.join(isoDir, 'out'),
          PROTO_API_TOKEN: 'gate-tok', PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
          PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
          // 受限沙箱/CI 里 Chrome 自身沙箱起不来 → 测试用隔离实例显式放开（仅该子进程）
          ZEE_CHROME_NO_SANDBOX: process.env.ZEE_CHROME_NO_SANDBOX ?? '1',
          ...(hasPy ? { PYTHONPATH: [pySite, process.env.PYTHONPATH].filter(Boolean).join(':') } : {}),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      child.stderr.on('data', () => {});
      BASE = `http://127.0.0.1:${PORT}`;
    }
    for (let i = 0; i < 160; i++) {
      try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    try {
      const r = await fetch(BASE + '/'); const html = await r.text();
      const m = /window\.__CAIYE_TOKEN\s*=\s*("(?:[^"\\]|\\.)*")/.exec(html);
      if (m) { try { token = JSON.parse(m[1]); } catch {} }
    } catch {}
  };
  const postScene = async (c, ixOn) => {
    const html = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', c.file), 'utf8');
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['X-Caiye-Token'] = token;
    const post = async (p, body) => {
      const r = await fetch(BASE + p, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
      const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = { ok: false, error: t.slice(0, 200) }; }
      return { status: r.status, data: d };
    };
    const get = async (p) => {
      const r = await fetch(BASE + p, { headers });
      const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = { ok: false, error: t.slice(0, 200) }; }
      return { status: r.status, data: d };
    };
    const created = await post('/api/tasks', { htmlBase64: Buffer.from(html, 'utf8').toString('base64'), name: c.file, kind: 'web', subkind: 'scene', method: 'snapshot', deferArtifact: true, rpVersionRequested: cli.rpVersion });
    if (created.status !== 200 || !created.data.ok) return { ok: false, error: `创建任务失败：HTTP ${created.status} ${created.data.error || created.data.code || ''}` };
    const tid = created.data.taskId, vid = created.data.versionId;
    const g = await get(`/api/tasks/${encodeURIComponent(tid)}/versions/${encodeURIComponent(vid)}/snapshot-groups`);
    if (g.status !== 200 || !g.data.ok) return { ok: false, error: `读取画面分组失败：HTTP ${g.status} ${g.data.error || ''}` };
    const allStates = ((g.data.groups || []).flatMap((x) => x.states || []));
    const picked = allStates.filter(c.stateFilter);
    if (!picked.length) return { ok: false, error: `没有识别到期望的交互候选（${c.file}）；实际候选：${allStates.map((s) => s.kind + ':' + (s.trigger || s.label)).join('、')}` };
    const sub = await post(`/api/tasks/${encodeURIComponent(tid)}/versions/${encodeURIComponent(vid)}/artifacts`, {
      method: 'snapshot', rpVersion: cli.rpVersion, clientRequestId: `ix-gate-scene-${c.file}-${ixOn ? 'on' : 'off'}-${picked.map((s) => s.stateId).join('-')}`,
      options: { selectedStateIds: picked.map((s) => s.stateId), layout: 'collection', ix: !!ixOn },
    });
    if (sub.status !== 200 || !sub.data.ok) return { ok: false, error: `提交生成失败：HTTP ${sub.status} ${sub.data.error || sub.data.code || ''}` };
    const aid = (sub.data.artifactIds || [])[0];
    let art = null;
    for (let i = 0; i < 300; i++) {
      await new Promise((r) => setTimeout(r, 700));
      const t = await get(`/api/tasks/${encodeURIComponent(tid)}`);
      const list = t.data.artifacts || (t.data.task && t.data.task.artifacts) || (t.data.version && t.data.version.artifacts) || [];
      art = list.find((a) => a.id === aid) || null;
      if (art && ['done', 'failed', 'canceled', 'interrupted'].includes(art.status)) break;
    }
    if (!art) return { ok: false, error: '产物记录一直没出现' };
    if (art.status !== 'done') return { ok: false, error: `产物未完成：${art.status} ${art.error ? JSON.stringify(art.error).slice(0, 300) : ''}` };
    const rpName = art.rpName || art.relPath;
    const candidates = [isoDir ? path.join(isoDir, 'out', rpName) : '', path.join(ROOT, 'out', rpName)];
    const rpPath = candidates.find((p) => p && fs.existsSync(p));
    if (!rpPath) return { ok: false, error: `找不到生成的 rp：${rpName}（${candidates.join(' / ')}）` };
    try { return { ok: true, rp: readRp(fs.readFileSync(rpPath), { path: rpPath }), rpPath, artifact: art }; }
    catch (e) { return { ok: false, error: 'rp-read 失败：' + (e.message || e) }; }
  };

  const postImport = async (file) => {
    const html = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', file), 'utf8');
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['X-Caiye-Token'] = token;
    const r = await fetch(BASE + '/api/import-html', {
      method: 'POST', headers, body: JSON.stringify({ html, name: file, rpVersion: cli.rpVersion }),
      signal: AbortSignal.timeout(180000),
    });
    const t = await r.text();
    let d; try { d = JSON.parse(t); } catch { d = { ok: false, error: t.slice(0, 200) }; }
    return { status: r.status, data: d };
  };

  try {
    await boot();
    console.log(`  ix-gate：${PORT ? `实例端口 ${PORT}` : '隔离实例'}；rpVersion=${cli.rpVersion}；样本 ${IX_CASES.length} 个（rp-read 结构断言）`);
    const results = [];
    for (const c of IX_CASES) {
      const file = c.file;
      if (!fs.existsSync(path.join(ROOT, 'tests', 'fixtures', file))) {
        const ev = evaluateCase(c, null, false, `夹具不存在：${file}`);
        results.push(ev);
        console.log(`  FAIL ${file} — ${ev.failures.join('；')}`);
        continue;
      }
      let convOk = false, convErr = '', rp = null;
      try {
        const r = await postImport(file);
        const d = r.data || {};
        convOk = r.status === 200 && d.ok === true && Number(d.rpBytes) > 0 && !!d.rpPath && fs.existsSync(d.rpPath);
        convErr = convOk ? '' : `HTTP ${r.status} ${d.error || d.code || ''} rpBytes=${d.rpBytes}`;
        if (convOk) {
          try { rp = readRp(fs.readFileSync(d.rpPath), { path: d.rpPath }); }
          catch (e) { convErr = 'rp-read 失败：' + (e.message || e); }
        }
      } catch (e) { convErr = String(e.message || e); }
      const ev = evaluateCase(c, rp, convOk, convErr);
      results.push(ev);
      const m = ev.metrics;
      if (!ev.ok) console.log(`  FAIL ${file} — ${ev.failures.join('；')}`);
      else console.log(`  OK   ${file.padEnd(28)} pages ${m.pages}  actions ${String(m.actions).padStart(2)}  interactiveWidgets ${m.interactiveWidgets}  dynamicPanels ${m.dynamicPanels}  panelStates ${m.panelStates}  linkActions ${m.linkActions}/${m.pageRefsTotal} valid  danglingRefs ${m.danglingRefs}  warnings ${m.warnings}  namedWidgets ${m.widgetsNamed}/${m.widgets}  pagesReadable ${m.pagesReadable}/${m.pages}  readableRate ${m.readableRate ?? '—'}`);
      if (cli.verbose) console.log('       ' + JSON.stringify({ note: c.note, events: m.events, pageRefs: ev.pageRefs }));
    }
    // ---- M1：按操作还原 · 交互版（开 / 默认关）结构断言 ----
    const sceneResults = [];
    const sceneOutPath = cli.out ? cli.out.replace(/\.json$/i, '') + '-scene-ix.json' : '/tmp/caiye-ix-gate-scene-ix.json';
    if (cli.port) {
      console.log('  ix-gate：指定了 --port 外部实例，跳过按操作还原·交互版断言（需要自起隔离实例以读取产物 rp 文件）');
    } else {
      for (const c of SCENE_IX_CASES) {
        for (const ixOn of [true, false]) {
          if (!fs.existsSync(path.join(ROOT, 'tests', 'fixtures', c.file))) {
            const ev = evaluateSceneIxCase(c, null, false, `夹具不存在：${c.file}`, { ix: ixOn });
            sceneResults.push(ev); console.log(`  FAIL [scene ${ixOn ? 'ix-on' : 'ix-off'}] ${c.file} — ${ev.failures.join('；')}`);
            continue;
          }
          let res = { ok: false, error: '' };
          try { res = await postScene(c, ixOn); } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
          const ev = evaluateSceneIxCase(c, res.rp || null, res.ok === true, res.error || '', { ix: ixOn });
          sceneResults.push({ ...ev, file: c.file, mode: ixOn ? 'ix-on' : 'ix-off' });
          const m = ev.metrics;
          if (!ev.ok) console.log(`  FAIL [scene ${ixOn ? 'ix-on' : 'ix-off'}] ${c.file} — ${ev.failures.join('；')}`);
          else console.log(`  OK   [scene ${ixOn ? 'ix-on' : 'ix-off'}] ${c.file.padEnd(16)} pages ${m.pages}  events ${m.events.join(',')}  actions ${m.actions.map((a) => `${a.event}:${a.type}:${a.target}`).join(' | ')}  danglingRefs ${m.danglingRefs}  problems ${m.problems}`);
          if (cli.verbose) console.log('       ' + JSON.stringify({ note: c.note, intent: c.expect }));
        }
      }
      try { fs.writeFileSync(sceneOutPath, JSON.stringify({ generatedAt: new Date().toISOString(), rpVersion: cli.rpVersion, results: sceneResults }, null, 2), 'utf8'); console.log('  交互版结果已写 ' + sceneOutPath); } catch (e) { console.log('  交互版结果写盘失败：' + e.message); }
    }
    const sceneFail = sceneResults.filter((r) => !r.ok);
    const fail = results.filter(r => !r.ok).concat(sceneFail);
    const sum = k => results.reduce((s, r) => s + (Number(r.metrics[k]) || 0), 0);
    const summary = {
      cases: results.length, passed: results.length - fail.length, failed: fail.length,
      pages: sum('pages'), actions: sum('actions'), interactiveWidgets: sum('interactiveWidgets'),
      dynamicPanels: sum('dynamicPanels'), panelStates: sum('panelStates'),
      linkActions: sum('linkActions'), pageRefsTotal: sum('pageRefsTotal'), pageRefsValid: sum('pageRefsValid'),
      danglingRefs: sum('danglingRefs'), warnings: sum('warnings'),
      namedWidgets: sum('widgetsNamed'), widgets: sum('widgets'), pagesReadable: sum('pagesReadable'),
    };
    console.log('\n  ix-gate 指标汇总：' + JSON.stringify(summary));
    const outPath = cli.out || '/tmp/caiye-ix-gate.json';
    try { fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), rpVersion: cli.rpVersion, summary, results }, null, 2), 'utf8'); console.log('  结果已写 ' + outPath); } catch (e) { console.log('  结果写盘失败：' + e.message); }
    summary.sceneIxCases = sceneResults.length;
    summary.sceneIxPassed = sceneResults.length - sceneFail.length;
    summary.sceneIxFailed = sceneFail.length;
    console.log(`  ix gate: ${summary.passed} passed, ${summary.failed} failed（含按操作还原·交互版 ${summary.sceneIxPassed}/${summary.sceneIxCases}）`);
    cleanup();
    process.exit(fail.length ? 1 : 0);
  } catch (e) {
    console.error('ix-gate 异常：' + (e.stack || e.message || e));
    cleanup();
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

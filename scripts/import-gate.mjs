#!/usr/bin/env node
/**
 * 导入回归门禁：覆盖评测报告里的核心退化点，防止再次出现。
 * 用法：node scripts/import-gate.mjs [端口]；不带端口时自起隔离实例（临时目录 + 随机端口）。
 * 退出码 0 = 全过；1 = 有失败项。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
let PORT = Number(process.argv[2]) || 0;
let BASE = PORT ? `http://127.0.0.1:${PORT}` : '';
let __token = '';
let child = null;
let isoDir = null;

async function boot() {
  if (PORT) return;
  await new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { PORT = s.address().port; s.close(resolve); });
  });
  isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-import-gate-'));
  child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), PROTO_DATA: path.join(isoDir, 'data'), PROTO_OUT: path.join(isoDir, 'out'), PROTO_API_TOKEN: 'gate-tok', PROTO_USAGE_DISABLED: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  BASE = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('隔离实例没起来');
}
async function ensureToken() {
  if (__token) return;
  try {
    const r = await fetch(BASE + '/');
    const html = await r.text();
    const m = /window\.__CAIYE_TOKEN\s*=\s*("(?:[^"\\]|\\.)*")/.exec(html);
    if (m) { try { __token = JSON.parse(m[1]); } catch {} }
  } catch {}
}
async function postImport(name, opts = {}) {
  await ensureToken();
  const html = fs.readFileSync(path.isAbsolute(name) ? name : path.join(ROOT, 'tests/fixtures', name), 'utf8');
  const headers = { 'Content-Type': 'application/json' };
  if (__token) headers['X-Caiye-Token'] = __token;
  const r = await fetch(BASE + '/api/import-html', {
    method: 'POST', headers, body: JSON.stringify({ html, name, ...opts }), signal: AbortSignal.timeout(180000),
  });
  const t = await r.text();
  let d; try { d = JSON.parse(t); } catch { d = { raw: t.slice(0, 200) }; }
  return { status: r.status, data: d };
}
function newestRp1(dir) {
  const files = fs.readdirSync(dir).filter(f => f.startsWith('import-') && f.endsWith('.rp1'))
    .map(f => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }));
  files.sort((a, b) => b.m - a.m);
  return files[0] ? fs.readFileSync(path.join(dir, files[0].f), 'utf8') : '';
}
let pass = 0, fail = 0;
function check(cond, name, detail = '') {
  if (cond) { pass++; console.log('  OK   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
async function main() {
  await boot();
  // 1. 表单语义：label[for] 文字、readonly、file 输入变按钮
  try {
    const r = await postImport('form-semantics.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'form-semantics 导入成功', JSON.stringify(d).slice(0, 160));
    check(Number(d.rpVersionUsed) === 11 && !d.rpWarning, '表单样本走 Axure 11 原生控件不降级', `${d.rpVersionUsed} ${d.rpWarning || ''}`);
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(rp1.includes('供应商名称 *'), 'label[for] 字段名进入产物');
    check(rp1.includes('readOnly=true'), 'readonly 属性保留为只读');
    check(/button\s+#commitmentFile\b/.test(rp1) && rp1.includes('上传承诺书'), 'file 输入转为可见按钮而非空白输入框');
  } catch (e) { check(false, 'form-semantics 导入', e.message); }

  // 1b. 渐变深色顶栏 + 半透明白底白字：审计不能误报不可见文字
  try {
    const r = await postImport('gradient-contrast.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'gradient-contrast 导入成功', JSON.stringify(d).slice(0, 160));
    let audit = null;
    try { audit = JSON.parse(fs.readFileSync(d.auditPath, 'utf8')); } catch {}
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(rp1.includes('开始巡检') && /button\s+#/.test(rp1), '渐变色按钮进入产物');
    const inv = audit ? (audit.failures || []).filter(x => x.gate === 'no_invisible_text') : [];
    check(!!audit && inv.length === 0, '渐变/半透明背景上的白字不误报不可见', inv.map(x => x.widget + ' ' + x.contrastRatio).join(','));
  } catch (e) { check(false, 'gradient-contrast 导入', e.message); }

  // 1c. 初始隐藏条件区块：run2-hidden 起有内容的隐藏块进入原生稿（初始隐藏元件），
  //     旧断言只要求「未纳入」告警 —— 现在已纳入，改为断言文案进入产物、带 hidden=true、
  //     且不再误报「未纳入原生稿」；真的未纳入的块仍由 hiddenBlocks 告警（见新单测上限/动态内容）。
  try {
    const r = await postImport('hidden-conditional.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'hidden-conditional 导入成功', JSON.stringify(d).slice(0, 160));
    const ws = Array.isArray(d.warnings) ? d.warnings : [];
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(rp1.includes('发票抬头') && rp1.includes('纳税人识别号'), '隐藏条件区块内容进入原生稿', rp1.slice(0, 160));
    check(rp1.includes('hidden=true'), '隐藏条件区块元件标记为初始隐藏', rp1.slice(0, 160));
    check(!ws.some(w => w.includes('初始隐藏的内容未纳入原生稿')), '已纳入的隐藏区块不再误报未纳入', ws.join(' | ').slice(0, 160));
  } catch (e) { check(false, 'hidden-conditional 导入', e.message); }

  // 1d. fixed/sticky 定位：静态还原必须如实告知滚动行为限制
  try {
    const r = await postImport('fixed-sticky.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'fixed-sticky 导入成功', JSON.stringify(d).slice(0, 160));
    const ws = Array.isArray(d.warnings) ? d.warnings : [];
    check(ws.some(w => w.includes('滚动时不会固定在视口')), 'fixed/sticky 定位给出明确告警', ws.join(' | ').slice(0, 160));
    check(!ws.some(w => w.includes('弹窗内固定布局')), '弹窗自身 fixed 不按滚动固定条误报', ws.join(' | ').slice(0, 160));
  } catch (e) { check(false, 'fixed-sticky 导入', e.message); }

  // 1e. 滚动/裁剪容器：超出可视区的内容在原生稿不可滚动，必须如实告警
  try {
    const r = await postImport('overflow-scroll.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'overflow-scroll 导入成功', JSON.stringify(d).slice(0, 160));
    const ws = Array.isArray(d.warnings) ? d.warnings : [];
    check(ws.some(w => w.includes('不保留滚动裁剪') || w.includes('已按完整内容展开')), '溢出滚动容器给出明确告警', ws.join(' | ').slice(0, 160));
  } catch (e) { check(false, 'overflow-scroll 导入', e.message); }

  // 1f. 长页画布：不再压缩到 900 高或强制拆页，底部内容保留
  try {
    const r = await postImport('long-page.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'long-page 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    const m = rp1.match(/^page \S+ \[(\d+)x(\d+)\]/m);
    check(m && Number(m[2]) >= 1400, '长页画布高度随内容延伸', m ? m[1] + 'x' + m[2] : 'no page line');
    check(rp1.includes('长页页脚版权信息') && rp1.includes('底部文档'), '长页底部文档与页脚保留', '');
  } catch (e) { check(false, 'long-page 导入', e.message); }

  // 1g. 无 modal 类名、仅 role=dialog 的隐藏弹窗也应被探针识别
  try {
    const r = await postImport('role-dialog.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'role-dialog 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(rp1.includes('dynamic-panel #panel_sheet') && rp1.includes('角色弹窗标题'), 'role=dialog 弹窗进入原生面板', rp1.slice(0, 120));
  } catch (e) { check(false, 'role-dialog 导入', e.message); }

  // 1h. CSS :hover 下拉菜单：生成显式 mouseover/mouseout 交互并保留隐藏菜单内容
  try {
    const r = await postImport('hover-menu.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'hover-menu 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(rp1.includes('on.mouseover:') && rp1.includes('on.mouseout:') && rp1.includes('show target='), 'hover 菜单生成显式显示/隐藏交互', rp1.slice(0, 120));
    check(rp1.includes('全部项目') && rp1.includes('已归档'), 'hover 菜单内容进入产物', '');
    check(!(Array.isArray(d.warnings) ? d.warnings : []).some(w => w.includes('初始隐藏的内容未纳入原生稿')), '已生成 hover 交互的隐藏菜单不误报为丢失', (d.warnings || []).join(' | ').slice(0, 160));
  } catch (e) { check(false, 'hover-menu 导入', e.message); }

  // 2. 动态浮层综合夹具：右键菜单 + 多类弹窗 + 表单 + 图表，11 不降级
  try {
    const r = await postImport('overlay-form-matrix.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'overlay-form-matrix 导入成功', JSON.stringify(d).slice(0, 200));
    check(Number(d.rpVersionUsed) === 11 && !d.rpWarning, '综合浮层夹具不降级 Axure 9', `${d.rpVersionUsed} ${d.rpWarning || ''}`);
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(rp1.includes('button #') && /label #/.test(rp1), '夹具内按钮与文本保留');
  } catch (e) { check(false, 'overlay-form-matrix 导入', e.message); }

  // 2a. 动态面板状态布局：tab 折叠成 dynamic-panel 后，各 state 内坐标必须相对面板，不能掉到 (0,0)
  try {
    const r = await postImport('dynamic-panel-stack.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'dynamic-panel-stack 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(/dynamic-panel\s+#/.test(rp1) && /:state\s+s\d+[^\n]*layout=stack/.test(rp1), 'tab 折叠为动态面板且状态根保持 stack 布局');
    check(rp1.includes('关键设备实时状态') && rp1.includes('交接班记录') && rp1.includes('冲压机 A1'), '动态面板各状态内容进入产物');
    let audit = null;
    try { audit = JSON.parse(fs.readFileSync(d.auditPath, 'utf8')); } catch {}
    const af = audit ? (audit.failures || []) : null;
    check(!!audit && af.length === 0, '动态面板状态内容无溢出/重叠误报', JSON.stringify(af || []).slice(0, 200));
  } catch (e) { check(false, 'dynamic-panel-stack 导入', e.message); }

  // 1h. aria-expanded 手风琴 / 折叠面板：点击切换显隐
  try {
    const r = await postImport('accordion-toggle.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'accordion-toggle 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(rp1.includes('toggle target='), '折叠面板生成 toggle 交互');
    check(rp1.includes('完成 12 场业务访谈'), '初始隐藏的手风琴内容进入产物');
    check(rp1.includes('收起说明'), '折叠按钮文本进入产物');
    const warned = (d.srcWarnings || []).concat(d.warnings || []);
    check(!warned.some(w => String(w).includes('隐藏')), '已还原为 toggle 的隐藏内容不误报告警', JSON.stringify(warned).slice(0, 120));
  } catch (e) { check(false, 'accordion-toggle 导入', e.message); }

  // 1f. hover tooltip 嵌套在 inline 图标里：临时显示的隐藏目标不能被并入触发元素的文本
  try {
    const r = await postImport('hover-tooltip.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'hover-tooltip 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(rp1.includes('口径说明') && rp1.includes('mouseover') && rp1.includes('hidden=true'), '隐藏 tooltip 独立成节点并生成 hover 交互');
    check(!/paragraph[^\n]*"\?\\n口径说明/.test(rp1), '隐藏 tooltip 文本不被并入 ? 图标段落');
    let audit = null;
    try { audit = JSON.parse(fs.readFileSync(d.auditPath, 'utf8')); } catch {}
    check(!!audit && (audit.failures || []).length === 0, 'hover-tooltip 审计无重叠/裁切误报', JSON.stringify((audit && audit.failures) || []).slice(0, 160));
  } catch (e) { check(false, 'hover-tooltip 导入', e.message); }

  // 1g. 混合文本中的 emoji：应拆成独立图片节点，不能作为文字留进 Axure 导致缺字
  try {
    const r = await postImport('emoji-mixed.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'emoji-mixed 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(!rp1.includes('🔔') && !rp1.includes('📈') && !rp1.includes('✅'), 'emoji 从文本节点中移除（不产生缺字）');
    check(rp1.includes('容器裸文字铃铛'), '容器裸文字铃铛：同级文字保留');
    check((rp1.match(/emoji-icon|image #/g) || []).length >= 3, '混合 emoji 转成独立图片节点', (rp1.match(/emoji-icon|image #/g) || []).length);
    check(rp1.includes('消息通知') && rp1.includes('负荷分析') && rp1.includes('已完成数据同步'), 'emoji 周边文字完整保留');
    check(rp1.includes('全部区域 · 5 项任务'), '按钮内 emoji 拆分后文字完整保留');
    check(!/button[^\n]*📍/.test(rp1) && !/label[^\n]*📍/.test(rp1), '按钮内 emoji 不再留在文字节点');
    let audit = null;
    try { audit = JSON.parse(fs.readFileSync(d.auditPath, 'utf8')); } catch {}
    const auditFails = audit ? (audit.failures || []) : null;
    check(!!audit && auditFails.length === 0, 'emoji-mixed 审计无缺字/重叠/不可见误报（含角标与渐变按钮）', JSON.stringify(auditFails || []).slice(0, 160));
  } catch (e) { check(false, 'emoji-mixed 导入', e.message); }

  // 1h. 行内底色徽标 / 纯勾号图标 / 带 spans 的换行段落：
  //    - 有底色的 inline 子元素保留独立形状（铜色徽标不能丢底色只剩深色字）
  //    - 单独的 ✓ 是图标不是复选框（不能变成「☑ 选项」溢出）
  //    - 多行 spans 第二行要回到段首 x，不能接在第一行右侧压到邻列
  try {
    const r = await postImport('inline-styled-text.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'inline-styled-text 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    check(!/checkbox[^\n]*选项/.test(rp1), '单独的勾号/数字图标不被误转复选框', rp1.match(/checkbox[^\n]*/)?.[0] || '');
    check(rp1.includes('HL') && rp1.includes('设计装机容量'), '徽标文字与换行段落文字保留');
    let audit = null;
    try { audit = JSON.parse(fs.readFileSync(d.auditPath, 'utf8')); } catch {}
    check(!!audit && (audit.failures || []).length === 0, 'inline-styled-text 审计无重叠/裁切/不可见误报', JSON.stringify((audit && audit.failures) || []).slice(0, 200));
  } catch (e) { check(false, 'inline-styled-text 导入', e.message); }

  // 2b. 真实拓扑样例（含弹窗/右键）：设置环境变量 CAIYE_REAL_SAMPLE 指向原始 HTML 时运行
  if (process.env.CAIYE_REAL_SAMPLE && fs.existsSync(process.env.CAIYE_REAL_SAMPLE)) {
    try {
      const r = await postImport(process.env.CAIYE_REAL_SAMPLE, { rpVersion: '11' });
      const d = r.data || {};
      check(r.status === 200 && d.ok === true && Number(d.rpVersionUsed) === 11, '真实拓扑样例导入成功且走 Axure 11', JSON.stringify(d).slice(0, 160));
      const dir = d.rpPath ? path.dirname(d.rpPath) : '';
      const rp1 = dir ? newestRp1(dir) : '';
      check(rp1.includes('节点运行指标对比'), '真实样例的节点对比弹窗内容进入产物');
      check((rp1.match(/contextmenu/g) || []).length > 0 && /panel\s+#|dynamicPanel/.test(rp1), '真实样例的右键交互/动态面板进入产物');
    } catch (e) { check(false, '真实拓扑样例导入', e.message); }
  } else {
    console.log('  SKIP 真实拓扑样例（设置 CAIYE_REAL_SAMPLE=/path/to/稳定分析系统拓扑图节点对比功能.html 运行）');
  }

  // 3. 既有交互与表格回归
  for (const [file, ver] of [['interact-tabs.html', '9'], ['table-merge.html', '9']]) {
    try {
      const r = await postImport(file, { rpVersion: ver });
      const d = r.data || {};
      check(r.status === 200 && d.ok === true && d.rpBytes > 0, `${file} 回归导入成功`, JSON.stringify(d).slice(0, 160));
  } catch (e) { check(false, `${file} 回归导入`, e.message); }
  }

  // 3b. 纯 JS 重渲染的 tab 标签页：点击后整组按钮被 innerHTML 重建，
  //     仍须识别为两个视图、各自生成独立页面，并在页面间注入 goto 跳转。
  try {
    const r = await postImport('spa-tabs.html', { rpVersion: '11' });
    const d = r.data || {};
    check(r.status === 200 && d.ok === true, 'spa-tabs 导入成功', JSON.stringify(d).slice(0, 160));
    const dir = d.rpPath ? path.dirname(d.rpPath) : '';
    const rp1 = dir ? newestRp1(dir) : '';
    const pageNames = [...rp1.matchAll(/^page #page_\d+ \[[^\]]+\] name="([^"]+)"/gm)].map(m => m[1]);
    check(pageNames.some(n => n.includes('负荷配置')) && pageNames.some(n => n.includes('发电配置')),
      'SPA 重渲染 tab 生成负荷配置/发电配置两页', pageNames.join(' | '));
    check((rp1.match(/goto page_\d+/g) || []).length >= 2 && rp1.includes('负荷配置') && rp1.includes('发电配置'),
      'SPA tab 两页之间注入 goto 跳转', (rp1.match(/goto page_\d+/g) || []).join(','));
  } catch (e) { check(false, 'spa-tabs 导入', e.message); }
  console.log(`\nimport gate: ${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
}
function cleanup() {
  try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch {}
  try { if (isoDir) fs.rmSync(isoDir, { recursive: true, force: true }); } catch {}
}
try { await main(); } catch (e) { console.error(e); cleanup(); process.exit(1); }

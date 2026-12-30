// M4a 语义布局最小版验收：
// A4a-1 夹具 layout-card-list.html（卡片 + 列表 + 导航 + 未覆盖反例）经隔离实例转换后，
//       用 rp-read --json --full 断言语义组存在、命名可读/去重、成员归属与相对关系正确；
// A4a-2 对产出的 rp1 做「改宽 / 改文案」变体复核（scripts/layout-reflow-check.mjs）：
//       重编译成 .rp 后成员归属 / 左对齐与间距等相对关系保持，并如实记录不自动重排的边界；
// A4a-3 未覆盖区域（带边界但缺卡片结构、绝对定位）必须出现在转换响应 warnings 里，且目标可解析。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const RP_READ = fs.realpathSync(path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs'));
const REFLOW = path.join(DIR, 'scripts/layout-reflow-check.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/layout-card-list.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

let iso, child, port, base, respJson, rp, rp1Path, rp1Text, stderrBuf = '';
const TOKEN = 'layout-semantic-token';

before(async () => {
  iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-layout-semantic-'));
  port = await freePort();
  const py = process.env.ZEE_PYTHON || '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
  if (fs.existsSync(py)) {
    fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
    fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: py }));
  }
  child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
      // 受限自动化环境里 Chrome 自带沙箱会让渲染进程崩溃（本机无审批）：只让测试用 headless Chrome 关闭沙箱。
      ZEE_CHROME_NO_SANDBOX: process.env.ZEE_CHROME_NO_SANDBOX || '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (b) => { stderrBuf += String(b); });
  base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 160; i++) {
    if (child.exitCode !== null) break;
    try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  assert.ok(up, '隔离 server 未启动\n' + stderrBuf.slice(-1500));
  const html = fs.readFileSync(FIXTURE, 'utf8');
  const jobId = 'layout' + Date.now().toString(36);
  const r = await fetch(base + '/api/import-html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN },
    body: JSON.stringify({ html, name: path.basename(FIXTURE), rpVersion: 11, jobId }),
  });
  respJson = await r.json();
  assert.equal(r.status, 200, JSON.stringify(respJson).slice(0, 500) + '\n' + stderrBuf.slice(-800));
  assert.equal(respJson.ok, true, JSON.stringify(respJson).slice(0, 500));
  const rpPath = respJson.rpPath;
  assert.ok(rpPath && fs.existsSync(rpPath), '应产出 .rp：' + String(rpPath));
  const rr = spawnSync(process.execPath, [RP_READ, rpPath, '--json', '--full'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(rr.status, 0, 'rp-read 应成功：' + String(rr.stderr || '').slice(0, 400));
  rp = JSON.parse(rr.stdout);
  // 产物目录里取 rp1（import-<jobId>.rp1，或按时间取最新）
  const outDir = path.join(iso, 'out');
  const cand = path.join(outDir, `import-${jobId}.rp1`);
  if (fs.existsSync(cand)) rp1Path = cand;
  else {
    const files = fs.readdirSync(outDir).filter((f) => f.startsWith('import-') && f.endsWith('.rp1'))
      .map((f) => ({ f, m: fs.statSync(path.join(outDir, f)).mtimeMs })).sort((a, b) => b.m - a.m);
    assert.ok(files.length, '应产出 import-*.rp1');
    rp1Path = path.join(outDir, files[0].f);
  }
  rp1Text = fs.readFileSync(rp1Path, 'utf8');
});

after(async () => {
  try { if (child) child.kill('SIGTERM'); } catch {}
  await sleep(400);
  try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch {}
  try { if (iso) fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }); } catch {}
});

const pageWidgets = () => rp.pages[0].widgets || [];
const layerOf = (name) => pageWidgets().find((w) => w.type === 'Layer' && w.name === name);
const widgetsNamed = (name) => pageWidgets().filter((w) => w.name === name);
const layerNames = () => pageWidgets().filter((w) => w.type === 'Layer').map((w) => w.name);
const membersOf = (layer) => (layer.raw?.DiagramObjects || [])
  .map((d) => d?.body?.['name-block']?.text).filter(Boolean);
// 相对组左上角的坐标（rp-read 的 x/y 是页面绝对坐标；组成员也作为页面 widget 平铺列出）
function relOf(memberName, layer) {
  const w = widgetsNamed(memberName).find((x) => x.type !== 'Layer');
  assert.ok(w, `成员元件 ${memberName} 应在 rp-read widgets 中可解析`);
  return [Math.round(w.x - layer.x), Math.round(w.y - layer.y)];
}
const near = (a, b, tol = 1) => Math.abs(a - b) <= tol;

test('A4a-1 语义组：卡片/列表/导航成组、命名可读、成员归属与相对关系正确', () => {
  assert.equal(rp.problems.length, 0, 'rp-read problems 应为空：' + JSON.stringify(rp.problems).slice(0, 300));
  assert.equal(rp.counts.danglingRefs, 0, '不得有 dangling 引用');
  assert.equal(respJson.rpVersionUsed, 11, '夹具应按 Axure 11 生成（无原生表单控件降级）');
  assert.ok(!respJson.rpWarning, '不应有版本降级提示：' + respJson.rpWarning);

  const layers = layerNames();
  for (const want of ['卡片-基础版', '卡片-专业版', '列表-3项', '导航-主导航']) {
    assert.ok(layers.includes(want), `应有语义编组「${want}」；实际 Layer：${layers.join(' | ')}`);
  }
  // 语义名可读且唯一（不落回「文章」「区块」这类泛指名，不重名）
  assert.ok(!layers.includes('文章'), '卡片组不应仍叫「文章」：' + layers.join(' | '));
  assert.equal(new Set(layers).size, layers.length, 'Layer 名不得重复：' + layers.join(' | '));

  // 卡片一：成员归属（背景 + 标题 + 描述 + 链接），不能混入另一张卡片
  const c1 = layerOf('卡片-基础版');
  const m1 = membersOf(c1);
  assert.ok(m1.includes('bg-卡片-基础版'), '卡片一应含自己的背景元件：' + m1.join(' | '));
  assert.ok(m1.includes('基础版'), '卡片一应含标题「基础版」');
  assert.ok(m1.includes('适合个人使用的基本套'), '卡片一应含描述文本元件');
  assert.ok(m1.includes('查看详情'), '卡片一应含链接「查看详情」');
  assert.ok(!m1.includes('专业版') && !m1.includes('适合团队协作的专业套'), '卡片一不得混入卡片二成员：' + m1.join(' | '));
  // 卡片二
  const c2 = layerOf('卡片-专业版');
  const m2 = membersOf(c2);
  assert.ok(m2.includes('bg-卡片-专业版') && m2.includes('专业版') && m2.includes('适合团队协作的专业套') && m2.includes('查看详情 2'),
    '卡片二应含自己的背景/标题/描述/链接：' + m2.join(' | '));
  assert.ok(!m2.includes('基础版') && !m2.includes('查看详情'), '卡片二不得混入卡片一成员：' + m2.join(' | '));

  // 卡片一相对关系：背景贴组左上；标题/描述/链接左对齐同一 17px 内边距，纵向 17 → 49 → 84
  assert.deepEqual(relOf('bg-卡片-基础版', c1), [0, 0], '卡片背景应贴组左上角');
  assert.ok(near(relOf('基础版', c1)[0], 17) && near(relOf('基础版', c1)[1], 17), '标题相对卡片应 (17,17)：' + relOf('基础版', c1));
  assert.ok(near(relOf('适合个人使用的基本套', c1)[0], 17) && near(relOf('适合个人使用的基本套', c1)[1], 49), '描述相对卡片应 (17,49)：' + relOf('适合个人使用的基本套', c1));
  assert.ok(near(relOf('查看详情', c1)[0], 17) && near(relOf('查看详情', c1)[1], 84), '链接相对卡片应 (17,84)：' + relOf('查看详情', c1));
  assert.ok(c1.x === 24 && c1.y === 97, '卡片一组位置应在 (24,97)：' + JSON.stringify([c1.x, c1.y]));
  // 两张卡片水平并列（第二张在右侧 534px = 542 + 16 gap；组内相对 0,0 的成员应在各自组内）
  assert.ok(c2.x === 582 && c2.y === 97, '卡片二组位置应在 (582,97)：' + JSON.stringify([c2.x, c2.y]));

  // 列表：3 项成员、相对 37px 内边距、行距 28、左对齐同列
  const ul = layerOf('列表-3项');
  const mu = membersOf(ul);
  for (const t of ['无限页面转换', '语义成组布局', '原生交互保留']) assert.ok(mu.includes(t), `列表组应含「${t}」：${mu.join(' | ')}`);
  assert.ok(mu.includes('bg-列表-3项'), '列表组应含自己的背景元件：' + mu.join(' | '));
  const l1 = relOf('无限页面转换', ul), l2 = relOf('语义成组布局', ul), l3 = relOf('原生交互保留', ul);
  assert.ok(near(l1[0], 37) && near(l1[1], 17), '列表首项相对 (37,17)：' + l1);
  assert.ok(near(l2[0], 37) && near(l2[1], 45), '列表第二项相对 (37,45)：' + l2);
  assert.ok(near(l3[0], 37) && near(l3[1], 73), '列表第三项相对 (37,73)：' + l3);

  // 导航：4 个菜单项同一基线、相对 x 0/48/96/144（项目宽 28 + gap 20）
  const nav = layerOf('导航-主导航');
  const mn = membersOf(nav);
  for (const t of ['首页', '功能', '价格', '文档']) assert.ok(mn.includes(t), `导航组应含「${t}」：${mn.join(' | ')}`);
  assert.ok(mn.length === 4, '导航组应只有 4 个菜单项：' + mn.join(' | '));
  const nx = [relOf('首页', nav), relOf('功能', nav), relOf('价格', nav), relOf('文档', nav)];
  assert.ok(nx.every(([x, y], i) => near(x, i * 48) && near(y, 0)), '导航项相对位置应为 (0/48/96/144, 0)：' + JSON.stringify(nx));
  // 嵌套归属：导航在页头组内
  const header = pageWidgets().find((w) => w.type === 'Layer' && w.name === '页头 1');
  assert.ok(header, '应有页头 1 组');
  const hm = membersOf(header);
  assert.ok(hm.includes('导航-主导航'), '导航组应嵌套在页头组内（子组归属正确）：' + hm.join(' | '));
  assert.ok(hm.includes('裁页工作台'), '页头组应含品牌文字');
});

test('A4a-3 未覆盖区域：转换响应 warnings 明示，目标在 rp 中可解析', () => {
  const ws = Array.isArray(respJson.warnings) ? respJson.warnings : [];
  const layoutWarn = ws.find((w) => /未覆盖/.test(w) && /(绝对定位|未语义化)/.test(w));
  assert.ok(layoutWarn, 'warnings 应有「未覆盖区域仍为绝对定位/未语义化」提示：' + JSON.stringify(ws).slice(0, 500));
  assert.ok(/限时优惠|悬浮提示/.test(layoutWarn), 'warning 应点名未覆盖区域（限时优惠横幅 / 悬浮提示）：' + layoutWarn);
  // 反例区域的元件在 rp 中仍可解析（warning 目标不是悬空）
  const target = pageWidgets().some((w) => /限时优惠/.test(String(w.text || '')) || /悬浮提示/.test(String(w.text || '') + String(w.name || '')));
  assert.ok(target, '未覆盖区域（限时优惠横幅 / 悬浮提示）的元件应仍在 rp 中可见可解析');
  // 产物 rp1 顶部有语义布局说明（产物说明一侧）
  assert.match(rp1Text, /#\s*语义布局/, 'rp1 顶部应有语义布局摘要注释');
});

test('A4a-1b 同名语义组去重：同标题卡片组名加 (2)，两组都保留自己的成员', { timeout: 120000 }, async () => {
  const dupHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>同标题卡片去重</title>
<style>
body{margin:0;padding:24px;background:#f8fafc;font:14px sans-serif}
.wrap{width:900px}
.card{width:440px;display:inline-block;vertical-align:top;margin-right:16px;padding:16px;background:#fff;border:1px solid #cbd5e1;border-radius:8px}
.card h3{margin:0 0 8px;font-size:16px}
.card p{margin:0}
</style></head><body><div class="wrap">
<div class="card"><h3>同款套餐</h3><p>第一张同标题卡片的内容</p></div>
<div class="card"><h3>同款套餐</h3><p>第二张同标题卡片的内容</p></div>
</div></body></html>`;
  const r = await fetch(base + '/api/import-html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN },
    body: JSON.stringify({ html: dupHtml, name: 'layout-dup-card.html', rpVersion: 11, jobId: 'layoutdup' + Date.now().toString(36) }),
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j).slice(0, 400));
  assert.equal(j.ok, true);
  const rr = spawnSync(process.execPath, [RP_READ, j.rpPath, '--json', '--full'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  assert.equal(rr.status, 0, String(rr.stderr || '').slice(0, 300));
  const rp2 = JSON.parse(rr.stdout);
  assert.equal(rp2.problems.length, 0, JSON.stringify(rp2.problems).slice(0, 200));
  const names = (rp2.pages[0].widgets || []).filter((w) => w.type === 'Layer').map((w) => w.name);
  assert.ok(names.includes('卡片-同款套餐'), '第一张同标题卡片应叫「卡片-同款套餐」：' + names.join(' | '));
  assert.ok(names.includes('卡片-同款套餐 (2)'), '第二张同标题卡片应去重为「卡片-同款套餐 (2)」：' + names.join(' | '));
  const layers = rp2.pages[0].widgets.filter((w) => w.type === 'Layer');
  const mem = (n) => (layers.find((w) => w.name === n)?.raw?.DiagramObjects || []).map((d) => d?.body?.['name-block']?.text).filter(Boolean);
  assert.ok(mem('卡片-同款套餐').some((x) => /第一张同标题/.test(x)), '第一组应含第一张卡片的描述：' + mem('卡片-同款套餐').join(' | '));
  assert.ok(!mem('卡片-同款套餐').some((x) => /第二张同标题/.test(x)), '第一组不得混入第二张卡片的描述');
  assert.ok(mem('卡片-同款套餐 (2)').some((x) => /第二张同标题/.test(x)), '去重后的第二组应含第二张卡片的描述：' + mem('卡片-同款套餐 (2)').join(' | '));
  assert.ok(!mem('卡片-同款套餐 (2)').some((x) => /第一张同标题/.test(x)), '第二组不得混入第一张卡片的描述');
});

test('A4a-2 改宽 / 改文案复核：重编译后成员归属与相对关系保持，边界如实记录', { timeout: 180000 }, () => {
  const outDir = path.join(iso, 'reflow');
  const rr = spawnSync(process.execPath, [REFLOW, rp1Path, '--out', outDir, '--json'], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: process.env,
  });
  assert.equal(rr.status, 0, 'layout-reflow-check 应通过：' + String(rr.stderr || '').slice(0, 800) + '\n' + String(rr.stdout || '').slice(0, 400));
  const rep = JSON.parse(rr.stdout);
  assert.equal(rep.ok, true, '复核报告应 ok');
  assert.equal(rep.card, '卡片-基础版');
  assert.ok(rep.checks.widenGroupGrew, '改宽后组宽应 +120');
  assert.ok(rep.checks.widenSameMembers, '改宽后成员归属不变');
  assert.ok(rep.checks.widenRelativeKept, '改宽后组内相对位置/间距保持（左/上锚定）');
  assert.ok(rep.checks.copyApplied && rep.checks.copySameMembers, '改文案应写入且成员归属不变');
  assert.ok(rep.checks.copyRelativeKept, '改文案后其余元件相对位置保持');
  assert.ok(rep.checks.copyGroupSizeKept, '改文案（单行内）后卡片组尺寸保持');
  // 边界要如实写出来（不夸大自动重排）
  assert.ok(rep.boundaries.some((b) => /不自动拉伸|不随|不会自动/.test(b)), '报告应写明不自动重排的边界');
  assert.ok(fs.existsSync(path.join(outDir, 'reflow-report.json')), '复核报告应落盘');
});

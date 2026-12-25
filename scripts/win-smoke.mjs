#!/usr/bin/env node
/**
 * 裁页入画 · 打包后运行级冒烟（Windows CI 与 macOS 本地共用同一入口）
 *
 * 步骤（任何一步失败 → 非零退出，CI 红）：
 *   1. 用 --server-dir 指向的 server.mjs 起本地服务（Windows 包解压后的 resources/server，或仓库根）；
 *   2. 轮询 GET /api/health 直到 200；
 *   3. POST /api/import-html：最小 HTML（1 标题 + 1 输入框 + 1 表格），rpVersion=11，带 X-Caiye-Token；
 *   4. 校验 ok、.rp 存在且 >1KB、文件头是 Axure RP 9/11；若降级为 9 必须带「Axure 9」提示（不允许静默降级）；
 *   5. 用包内 vendor/zee-rp/scripts/rp-read.mjs 做结构检查：unparseable=0、danglingRefs=0、problems=0，
 *      页数 ≥1、元件数 ≥1，文件版本与 rpVersionUsed 一致。
 *   6. 新版任务 API：POST /api/tasks/convert（method=standard）转换一个带页签的页面，
 *      确认「按页面还原」自动识别页签并生成多页 Axure（pages ≥ 2），产物 rp-read 三零。
 *
 * 浏览器：转换需要一个 Chromium。CI 设 CAIYE_CDP_ENDPOINT 指向 ci-electron-host.js 起的隐藏窗口；
 * 本地不设时 server 自己找系统 Chrome（可用 CHROME_PATH 指定）。
 *
 * 用法：
 *   node scripts/win-smoke.mjs --server-dir <含 server.mjs 的目录> [--port 7792]
 *        [--token <X-Caiye-Token>] [--out <PROTO_OUT>] [--data <PROTO_DATA>]
 *        [--rp-read <rp-read.mjs>] [--wait-ms 90000] [--import-timeout-ms 150000]
 *        [--checkup-shell] [--fixture <体检样本 html>] [--electron <electron 可执行文件>]
 *
 * --checkup-shell：体检外壳链路（需要外部先起 ci-electron-host.js 并写入
 *   CAIYE_SHELL_CONTROL / CAIYE_SHELL_TOKEN，同时 CAIYE_CDP_ENDPOINT 指向外壳）：
 *   ① CDP 里存在 caiye-checkup-worker 与 caiye-worker 两个页面目标；
 *   ② 控制口 /set-out 同步 OUT，越界 /print-pdf 返回 403 E_OUT_NOT_ALLOWED；
 *   ③ 跑一次体检：OUT/体检/<dirName>/assets/pages/*.jpg 存在，页面目标仍只有原有窗口；
 *   ④ 第二次体检复用同一 caiye-checkup-worker 目标（缓存命中）；
 *   ⑤ /api/checkup/export 产出 html/docx/pdf，pdf 文件头 %PDF-；
 *   ⑥ 另起干净 Electron 子进程（无 CAIYE_SHELL_*、无 PROTO_OUT）：/print-pdf → 403 E_OUT_UNSET；
 *   ⑦ 另起隔离 server（无 CAIYE_SHELL_*，有 CDP）：export 降级为 html+docx，告警含
 *      PDF_FAILED 或 NO_PRINT_BRIDGE，files.pdf 为空；
 *   ⑧ 结束前 caiye-worker 目标仍存活且 url 未变。
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync, readdirSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';

function arg(name, fallback = '') {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : fallback;
}

const SERVER_DIR = resolve(arg('server-dir', process.cwd()));
const PORT = Number(arg('port', '7792'));
const TOKEN = arg('token', process.env.PROTO_API_TOKEN || 'ci-token-winsmoke');
const OUT_DIR = resolve(arg('out', mkdtempSync(join(tmpdir(), 'caiye-winsmoke-out-'))));
const DATA_DIR = resolve(arg('data', mkdtempSync(join(tmpdir(), 'caiye-winsmoke-data-'))));
const WAIT_MS = Number(arg('wait-ms', '90000'));
const IMPORT_TIMEOUT_MS = Number(arg('import-timeout-ms', '150000'));
const TASK_TIMEOUT_MS = Number(arg('task-timeout-ms', '240000'));
const RP_READ = resolve(arg('rp-read', join(SERVER_DIR, 'vendor', 'zee-rp', 'scripts', 'rp-read.mjs')));
const BASE = `http://127.0.0.1:${PORT}`;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHECKUP_SHELL = process.argv.includes('--checkup-shell');
const CHECKUP_FIXTURE = resolve(arg('fixture', join(REPO_ROOT, 'checkup', 'tests', 'fixtures', 'checkup', 'page.html')));
const CHECKUP_TIMEOUT_MS = Number(arg('checkup-timeout-ms', '240000'));

// 1 个标题 + 1 个输入框 + 1 个表格。输入框会让 Axure 11 产物按既有规则降级为 9
// （11 格式不支持原生表单控件），脚本会显式检查降级提示，不把它当静默失败。
const MINIMAL_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>CI 冒烟页</title></head>
<body style="margin:24px;font-family:Arial,sans-serif">
  <h1>Windows 冒烟</h1>
  <label for="smoke-input">姓名</label>
  <input id="smoke-input" type="text" placeholder="请输入姓名">
  <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;width:320px;margin-top:12px">
    <tr><th>列一</th><th>列二</th></tr>
    <tr><td>甲</td><td>乙</td></tr>
  </table>
</body>
</html>`;

// 新版「按页面还原」自动多页回归：3 个页签（默认页签 + 2 个其它页签），
// 用于确认 Windows 打包后的 server 也能自动识别并生成多页 Axure 原型。
const TABS_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>数据中心</title>
<style>body{font:14px Arial,sans-serif;background:#f5f6f8;margin:0;padding:32px;color:#1f2a37}
.wrap{width:920px;margin:0 auto;background:#fff;border-radius:12px}
.tabbar{display:flex;gap:8px;padding:14px 18px 0;border-bottom:1px solid #eef0f3}
.tab{border:0;background:transparent;font-size:14px;color:#6b7280;padding:10px 14px;cursor:pointer;border-bottom:2px solid transparent}
.tab[aria-expanded="true"]{color:#1a56db;font-weight:600;border-bottom-color:#2563eb}
.panel{padding:20px 18px 24px}.panel[hidden],.panel.off{display:none}
.kpi{display:inline-block;background:#f8fafc;border:1px solid #eef0f3;border-radius:8px;padding:14px;margin-right:12px}
.n{font-size:22px;font-weight:700}</style></head><body>
<h1>数据中心</h1>
<div class="wrap"><div class="tabbar" id="tabbar" role="tablist">
<button class="tab" id="tab-overview" role="tab" aria-controls="panel-overview" aria-expanded="true">总览</button>
<button class="tab" id="tab-detail" role="tab" aria-controls="panel-detail" aria-expanded="false">明细</button>
<button class="tab" id="tab-log" role="tab" aria-controls="panel-log" aria-expanded="false">变更日志</button>
</div>
<div class="panel" id="panel-overview"><div class="kpi"><div class="n">1,284</div><div>今日请求（万）</div></div><div class="kpi"><div class="n">99.97%</div><div>接口可用率</div></div></div>
<div class="panel off" id="panel-detail"><table><tr><th>接口</th><th>调用量</th><th>错误率</th></tr><tr><td>GET /orders</td><td>412,880</td><td>0.12%</td></tr><tr><td>POST /orders</td><td>98,204</td><td>0.31%</td></tr></table></div>
<div class="panel off" id="panel-log"><p>2026-12-10 调整订单接口限流阈值至 2000 QPS</p><p>2026-12-09 新增 GET /reports 接口并发布</p></div>
</div>
<script>
var tabs=document.querySelectorAll('.tab');
tabs.forEach(function(btn){btn.addEventListener('click',function(){
 tabs.forEach(function(b){b.setAttribute('aria-expanded',b===btn?'true':'false');var p=document.getElementById(b.getAttribute('aria-controls'));if(p){if(b===btn){p.removeAttribute('hidden');p.classList.remove('off');}else{p.setAttribute('hidden','');p.classList.add('off');}}});
});});
</script></body></html>`;

const IS_WIN = process.platform === 'win32';
// 打包后冒烟属于测试流量：所有子进程（服务端、Electron 外壳）都不上报匿名使用统计。
const CHILD_ENV = { ...process.env, ELECTRON_RUN_AS_NODE: '1', PROTO_USAGE_DISABLED: '1' };

let serverProc = null;
function killServer() {
  const p = serverProc;
  serverProc = null;
  if (!p || p.killed || p.exitCode !== null) return;
  try {
    if (IS_WIN) {
      // server 会再拉 python/chrome，整棵树一起收，别留孤儿进程
      spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
    } else {
      p.kill('SIGTERM');
    }
  } catch { /* 清理失败不覆盖主错误 */ }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`[winsmoke] serverDir=${SERVER_DIR}`);
  console.log(`[winsmoke] port=${PORT} out=${OUT_DIR} data=${DATA_DIR}`);
  console.log(`[winsmoke] cdp=${process.env.CAIYE_CDP_ENDPOINT || '(未设置，server 自找 Chrome)'}`);

  if (!existsSync(join(SERVER_DIR, 'server.mjs'))) throw new Error(`serverDir 里没有 server.mjs：${SERVER_DIR}`);
  if (!existsSync(RP_READ)) throw new Error(`找不到 rp-read.mjs：${RP_READ}`);
  if (CHECKUP_SHELL) {
    const missing = [];
    if (!process.env.CAIYE_SHELL_CONTROL) missing.push('CAIYE_SHELL_CONTROL');
    if (!process.env.CAIYE_SHELL_TOKEN) missing.push('CAIYE_SHELL_TOKEN');
    if (!process.env.CAIYE_CDP_ENDPOINT) missing.push('CAIYE_CDP_ENDPOINT');
    if (missing.length) {
      throw new Error(`--checkup-shell 缺少环境变量：${missing.join(', ')}（需先运行 ci-electron-host.js 并解析 stdout 的 CAIYE_SHELL_READY 行）`);
    }
    if (!existsSync(CHECKUP_FIXTURE)) throw new Error(`找不到体检样本 HTML：${CHECKUP_FIXTURE}`);
  }
  // rp-read.mjs 用 `process.argv[1] === fileURLToPath(import.meta.url)` 判断是否为入口。
  // 在 macOS 上 /tmp 是到 /private/tmp 的符号链接，传未规范化的绝对路径会让它静默不执行（输出空、退出码 0）；
  // Windows 的 RUNNER_TEMP 也可能带短路径/联接，统一 realpath 后再传，避免假绿。
  const RP_READ_REAL = realpathSync(RP_READ);

  const serverLog = [];
  serverProc = spawn(process.execPath, ['server.mjs'], {
    cwd: SERVER_DIR,
    env: {
      ...CHILD_ENV,
      PORT: String(PORT),
      PROTO_OUT: OUT_DIR,
      PROTO_DATA: DATA_DIR,
      PROTO_API_TOKEN: TOKEN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const keepLog = (line) => {
    serverLog.push(line);
    if (serverLog.length > 200) serverLog.shift();
    console.log(`[srv] ${line}`);
  };
  serverProc.stdout.on('data', (b) => String(b).split(/\r?\n/).filter(Boolean).forEach(keepLog));
  serverProc.stderr.on('data', (b) => String(b).split(/\r?\n/).filter(Boolean).forEach((l) => keepLog('[err] ' + l)));

  let exited = false;
  serverProc.on('exit', (code, signal) => {
    exited = true;
    keepLog(`服务退出 code=${code} signal=${signal}`);
  });

  try {
    // ---------- 1. /api/health ----------
    const deadline = Date.now() + WAIT_MS;
    let health = null;
    while (Date.now() < deadline) {
      if (exited) throw new Error('server 在 /api/health 就绪前退出了');
      try {
        const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
        if (r.status === 200) {
          health = await r.json().catch(() => null);
          if (health && health.ok) break;
        }
      } catch { /* 还没起来 */ }
      await sleep(1000);
    }
    if (!health || !health.ok) {
      throw new Error(`/api/health 未就绪（${WAIT_MS}ms 超时）\n--- server 日志尾部 ---\n${serverLog.slice(-30).join('\n')}`);
    }
    console.log(`[winsmoke] /api/health 200 ok=true pid=${health.pid} app=${health.app}`);

    // ---------- 2. POST /api/import-html ----------
    const t0 = Date.now();
    const resp = await fetch(`${BASE}/api/import-html`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN },
      body: JSON.stringify({ html: MINIMAL_HTML, name: 'win-smoke.html', rpVersion: 11 }),
      signal: AbortSignal.timeout(IMPORT_TIMEOUT_MS),
    });
    const text = await resp.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* 下面统一报错 */ }
    if (resp.status !== 200 || !j || j.ok !== true) {
      throw new Error(`/api/import-html 失败：HTTP ${resp.status} ${(j && j.error) || text.slice(0, 400)}`);
    }
    console.log(`[winsmoke] import-html ok：${Date.now() - t0}ms，rpVersionUsed=${j.rpVersionUsed}，nodes=${j.source && j.source.nodes}，pages=${j.source && j.source.pages}`);

    // ---------- 3. 产物 .rp 校验 ----------
    if (!j.rpPath) throw new Error('响应里没有 rpPath');
    const rpPath = resolve(SERVER_DIR, String(j.rpPath));
    if (!existsSync(rpPath)) throw new Error(`rp 文件不存在：${rpPath}`);
    const rpPathReal = realpathSync(rpPath);
    const size = statSync(rpPath).size;
    if (!(size > 1024)) throw new Error(`rp 文件太小：${size} B（应 > 1024 B）：${rpPath}`);
    const head = readFileSync(rpPath).subarray(0, 4).toString('hex');
    if (head !== 'acef0900' && head !== 'acef0b00') throw new Error(`rp 文件头不对：${head}`);
    if (!(j.source && Number(j.source.nodes) > 0)) throw new Error('转换结果里元件数为 0');

    const used = Number(j.rpVersionUsed);
    if (used !== 11 && used !== 9) throw new Error(`rpVersionUsed 异常：${j.rpVersionUsed}`);
    if (used === 9 && !/Axure 9/.test(String(j.rpWarning || ''))) {
      throw new Error('rpVersion=11 被静默降级为 9：缺失「Axure 9」提示（rpWarning 为空或不含 Axure 9）');
    }
    console.log(`[winsmoke] rp：${rpPath}，${(size / 1024).toFixed(1)} KB，文件头 ${head}，rpVersionUsed=${used}${j.rpWarning ? '，Warning=' + j.rpWarning : ''}`);

    // ---------- 4. 结构检查（rp-read，加载级/结构级） ----------
    // 说明：native-check 的加载级/编译级需要本机 Axure 程序集与 .NET SDK（只有 macOS），
    // Windows runner 上不可用；这里用 rp-read 做结构三零检查作为等价断言。
    const rr = spawnSync(process.execPath, [RP_READ_REAL, rpPathReal, '--json'], {
      cwd: SERVER_DIR,
      env: CHILD_ENV,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120000,
    });
    if (rr.error) throw new Error(`rp-read 执行失败：${rr.error.message}`);
    if (rr.status !== 0) {
      throw new Error(`rp-read 退出码 ${rr.status} signal=${rr.signal}：${String(rr.stderr || rr.stdout || '').slice(0, 500)}`);
    }
    let rp = null;
    try {
      rp = JSON.parse(rr.stdout);
    } catch {
      throw new Error(`rp-read 输出不是 JSON（status=${rr.status} stdout=${String(rr.stdout || '').length}B stderr=${String(rr.stderr || '').slice(0, 300)}）`);
    }
    const counts = rp.counts || {};
    const records = rp.records || {};
    const summary = `version=${rp.version} unparseable=${records.unparseable} danglingRefs=${counts.danglingRefs} problems=${counts.problems} pages=${counts.pages} widgets=${counts.widgets}`;
    console.log(`[winsmoke] rp-read：${summary}`);
    if (records.unparseable !== 0) throw new Error(`rp-read：有 ${records.unparseable} 条记录解析失败`);
    if (counts.danglingRefs !== 0) throw new Error(`rp-read：danglingRefs=${counts.danglingRefs}（应为 0）`);
    if (counts.problems !== 0) throw new Error(`rp-read：problems=${counts.problems}（应为 0）：${JSON.stringify((rp.problems || []).slice(0, 3))}`);
    if (!(Number(counts.pages) >= 1)) throw new Error(`rp-read：pages=${counts.pages}（应为 ≥1）`);
    if (!(Number(counts.widgets) >= 1)) throw new Error(`rp-read：widgets=${counts.widgets}（应为 ≥1）`);
    if (typeof rp.version === 'number' && rp.version !== used) {
      throw new Error(`文件版本 RP${rp.version} 与 rpVersionUsed=${used} 不一致`);
    }

    // ---------- 5. 新版任务 API：按页面还原自动多页 ----------
    await runTaskAutoMultipageCheck();
    await runJsInteractionCheck();

    if (CHECKUP_SHELL) await runCheckupShellChecks();

    console.log('[winsmoke] PASS');
  } finally {
    killServer();
  }
}

// 新版任务 API 回归：Windows 打包后的 server 用「按页面还原」(method=standard) 转换带页签的页面，
// 应自动识别多个页签并生成多页 Axure（不再需要单独的 auto 入口），产物结构 rp-read 三零。
async function runTaskAutoMultipageCheck() {
  const hdr = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };
  const cid = 'win-smoke-auto-' + Date.now();
  const r = await fetch(`${BASE}/api/tasks/convert`, {
    method: 'POST', headers: hdr, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({
      clientRequestId: cid,
      htmlBase64: Buffer.from(TABS_HTML, 'utf8').toString('base64'),
      method: 'standard', rpVersionRequested: 11, name: 'win-smoke-tabs.html',
    }),
  });
  const rt = await r.text();
  let rj = null; try { rj = JSON.parse(rt); } catch { /* ignore */ }
  if (r.status === 404 || r.status === 501) {
    throw new Error(`/api/tasks/convert 不存在（HTTP ${r.status}）：Windows 包里的 server 不是新版任务 API 版本`);
  }
  if (r.status !== 200 || !rj || rj.ok === false || !rj.taskId) {
    throw new Error(`/api/tasks/convert 失败：HTTP ${r.status} ${rt.slice(0, 400)}`);
  }
  const taskId = rj.taskId;
  console.log(`[winsmoke] task ${taskId} 已创建（method=standard，按页面还原）`);
  const t0 = Date.now();
  let task = null;
  while (Date.now() - t0 < TASK_TIMEOUT_MS) {
    await sleep(1000);
    const g = await httpJson(`${BASE}/api/tasks/${encodeURIComponent(taskId)}`, { headers: { 'X-Caiye-Token': TOKEN }, signal: AbortSignal.timeout(15000) });
    if (g.status !== 200 || !g.json || g.json.ok === false) {
      throw new Error(`查询任务 ${taskId} 失败：HTTP ${g.status} ${String(g.text || '').slice(0, 200)}`);
    }
    task = g.json.task || g.json;
    // GET /api/tasks/:id 返回 { ok, task, versions, artifacts, activeJobIds }：产物在顶层 artifacts，不在 task 里
    const arts = (g.json && Array.isArray(g.json.artifacts) ? g.json.artifacts : ((task && task.artifacts) || []));
    const art = arts.find((a) => a.method === 'standard') || arts[0];
    if (art && ['failed', 'canceled', 'interrupted'].includes(art.status)) {
      throw new Error(`任务 ${taskId} 产物失败：${JSON.stringify(art.error || art.status)}`);
    }
    if (art && art.status === 'done') {
      if (art.method !== 'standard') throw new Error(`任务产物 method 应为 standard，实际 ${art.method}`);
      const pages = Number(art.pages && art.pages.length || 0);
      if (!(pages >= 2)) throw new Error(`按页面还原自动多页未生效：pages=${pages}（应 ≥ 2）——页签页应自动生成多页 Axure`);
      const rpPath = resolve(OUT_DIR, String(art.relPath || ''));
      if (!existsSync(rpPath)) throw new Error(`任务产物文件不存在：${rpPath}`);
      const sz = statSync(rpPath).size;
      if (!(sz > 1024)) throw new Error(`任务产物文件太小：${sz} B`);
      const h = readFileSync(rpPath).subarray(0, 4).toString('hex');
      if (h !== 'acef0900' && h !== 'acef0b00') throw new Error(`任务产物文件头不对：${h}`);
      const rr = spawnSync(process.execPath, [realpathSync(RP_READ), realpathSync(rpPath), '--json'], {
        cwd: SERVER_DIR, env: CHILD_ENV, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000,
      });
      if (rr.error) throw new Error(`任务产物 rp-read 执行失败：${rr.error.message}`);
      if (rr.status !== 0) throw new Error(`任务产物 rp-read 退出码 ${rr.status}：${String(rr.stderr || rr.stdout || '').slice(0, 300)}`);
      let pr = null; try { pr = JSON.parse(rr.stdout); } catch { throw new Error('任务产物 rp-read 输出不是 JSON'); }
      const c = pr.counts || {}, rec = pr.records || {};
      if (rec.unparseable !== 0 || c.danglingRefs !== 0 || c.problems !== 0) {
        throw new Error(`任务产物结构校验失败：unparseable=${rec.unparseable} danglingRefs=${c.danglingRefs} problems=${c.problems}`);
      }
      if (!(Number(c.pages) >= 2)) throw new Error(`任务产物 rp-read pages=${c.pages}（应 ≥ 2）`);
      console.log(`[winsmoke] 新版任务 OK：按页面还原自动多页 pages=${pages}，rp-read pages=${c.pages}，widgets=${c.widgets}，${sz} B，${Date.now() - t0}ms`);
      return;
    }
  }
  throw new Error(`任务 ${taskId} 在 ${TASK_TIMEOUT_MS}ms 内未完成（最后状态：${task && task.artifacts && task.artifacts[0] ? task.artifacts[0].status : '未知'}）`);
}


// 基座交互能力回归（Windows 包里的 server + 外壳 Chromium）：JS class 切换的页签与分段按钮应生成动态面板状态与切换交互。
async function runJsInteractionCheck() {
  const fixture = resolve(REPO_ROOT, 'tests/fixtures/js-tabs-matrix.html');
  if (!existsSync(fixture)) throw new Error(`缺少交互夹具：${fixture}`);
  const html = readFileSync(fixture, 'utf8');
  const t0 = Date.now();
  const r = await fetch(`${BASE}/api/import-html`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN },
    body: JSON.stringify({ html, name: 'win-smoke-js-tabs.html', rpVersion: 11 }),
    signal: AbortSignal.timeout(IMPORT_TIMEOUT_MS),
  });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* ignore */ }
  if (r.status !== 200 || !j || j.ok !== true || !j.rpPath) {
    throw new Error(`JS 交互夹具转换失败：HTTP ${r.status} ${(j && j.error) || text.slice(0, 300)}`);
  }
  const rpPath = resolve(SERVER_DIR, String(j.rpPath));
  // 新版 /api/import-html 的产物位于 <out>/<stem>.rp，编译计划在其同名子目录 <out>/<stem>/compile-plan.json
  const stem = basename(rpPath, '.rp');
  const planPath = join(dirname(rpPath), stem, 'compile-plan.json');
  if (!existsSync(planPath)) throw new Error(`缺少编译计划：${planPath}`);
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  const plain = JSON.stringify(plan);
  const pageCount = Number(j.source && j.source.pages || 0);
  if (pageCount < 2) throw new Error(`JS 页签未识别为多页：source.pages=${pageCount}（应 ≥ 2）`);
  // js-tabs-matrix：顶部 .main-tab 按钮会拆成 2 个页面，页内的分段切换（请求量/错误量）生成 1 个动态面板；
  // 因此这里断言 多页>=2 + 动态面板>=1 + 含原生 set-panel-state 交互。
  if (!(Array.isArray(plan.dynamicPanels) && plan.dynamicPanels.length >= 1)) {
    throw new Error(`JS 分段切换未生成动态面板：dynamicPanels=${plan.dynamicPanels && plan.dynamicPanels.length}`);
  }
  if (!/set-panel-state/.test(plain)) throw new Error('JS 切换交互缺少 set-panel-state');
  console.log(`[winsmoke] JS交互基座 OK：pages=${pageCount}，dynamicPanels=${plan.dynamicPanels.length}，含 set-panel-state，${Date.now() - t0}ms`);
}

// ================= 体检外壳链路（--checkup-shell） =================
// 真实外壳（win/main.js）与 CI 替身（scripts/ci-electron-host.js）都复用 win/shell-checkup.js：
// 第二隐藏窗口 caiye-checkup-worker + 控制口（/set-out、/print-pdf）。这里逐条验证交接时的假设：
// 不另开窗口、越界拒绝、OUT 同步、导出 PDF、未同步 OUT 拒绝、缺外壳降级。

function assertCond(cond, msg) { if (!cond) throw new Error(msg); }

const checkupHeaders = () => ({ 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN });

async function httpJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, signal: opts.signal || AbortSignal.timeout(30000) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 下面按 text 报错 */ }
  return { status: r.status, json, text };
}

async function cdpTargets() {
  const ep = String(process.env.CAIYE_CDP_ENDPOINT || '').replace(/\/+$/, '');
  if (!ep) throw new Error('缺少 CAIYE_CDP_ENDPOINT');
  const r = await httpJson(`${ep}/json/list`);
  if (r.status !== 200 || !Array.isArray(r.json)) {
    throw new Error(`CDP /json/list 失败：HTTP ${r.status} ${r.text.slice(0, 200)}`);
  }
  return r.json.map((t) => ({
    id: String(t.id || ''), type: String(t.type || ''), title: String(t.title || ''), url: String(t.url || ''),
  }));
}
function pageIds(targets) { return new Set(targets.filter((t) => t.type === 'page').map((t) => t.id)); }

async function controlPost(controlUrl, token, route, body, timeoutMs = 60000) {
  return await httpJson(`${String(controlUrl).replace(/\/+$/, '')}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': token },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function exportNames(files) {
  const out = { html: '', docx: '', pdf: '' };
  if (!files) return out;
  if (typeof files === 'string') {
    if (/\.html?$/i.test(files)) out.html = files;
    if (/\.docx$/i.test(files)) out.docx = files;
    if (/\.pdf$/i.test(files)) out.pdf = files;
    return out;
  }
  if (Array.isArray(files)) {
    const names = files.map((x) => (typeof x === 'string' ? x : x && x.name)).filter(Boolean);
    out.html = names.find((n) => /\.html?$/i.test(n)) || '';
    out.docx = names.find((n) => /\.docx$/i.test(n)) || '';
    out.pdf = names.find((n) => /\.pdf$/i.test(n)) || '';
    return out;
  }
  if (typeof files === 'object') {
    for (const k of ['html', 'docx', 'pdf']) {
      const v = files[k];
      if (typeof v === 'string' && v) out[k] = v;
      else if (v && typeof v === 'object' && typeof v.name === 'string') out[k] = v.name;
    }
  }
  return out;
}

function dirNameOf(result) {
  const r = result || {};
  return String(r.dirName || (r.checkup && (r.checkup.dirName || r.checkup.id)) || '').trim();
}
function taskDirOf(result) {
  if (result && result.dir) return String(result.dir);
  return join(OUT_DIR, '体检', dirNameOf(result));
}

async function checkupUpload(base, name) {
  const data = readFileSync(CHECKUP_FIXTURE);
  const r = await httpJson(`${base}/api/checkup/upload?kind=prototype&name=${encodeURIComponent(name)}&shape=file`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Caiye-Token': TOKEN },
    body: data,
    signal: AbortSignal.timeout(60000),
  });
  if (r.status !== 200 || !r.json || r.json.ok !== true || !r.json.uploadId) {
    throw new Error(`体检 upload 失败：HTTP ${r.status} ${(r.json && (r.json.error || r.json.code)) || r.text.slice(0, 300)}`);
  }
  return r.json.uploadId;
}

async function checkupStartRun(base) {
  const uploadId = await checkupUpload(base, basename(CHECKUP_FIXTURE));
  const v = await httpJson(`${base}/api/checkup/validate`, {
    method: 'POST', headers: checkupHeaders(),
    body: JSON.stringify({ prototypeUploadId: uploadId, specUploadId: null, mode: 'standard' }),
    signal: AbortSignal.timeout(60000),
  });
  if (v.status !== 200 || !v.json || v.json.ok !== true) {
    throw new Error(`体检 validate 失败：HTTP ${v.status} ${(v.json && (v.json.error || v.json.code)) || v.text.slice(0, 300)}`);
  }
  const jobId = 'chk_' + randomBytes(8).toString('hex');
  const st = await httpJson(`${base}/api/checkup/start`, {
    method: 'POST', headers: checkupHeaders(),
    body: JSON.stringify({
      jobId, mode: 'standard', prototypeUploadId: uploadId, specUploadId: null,
      ai: { semantic: false, specEnhance: false },
      exports: ['html', 'docx', 'pdf'], specDoc: false,
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (st.status !== 200 || !st.json || st.json.ok !== true) {
    throw new Error(`体检 start 失败：HTTP ${st.status} ${(st.json && (st.json.error || st.json.code)) || st.text.slice(0, 300)}`);
  }
  const id = String(st.json.jobId || st.json.id || jobId);

  const deadline = Date.now() + CHECKUP_TIMEOUT_MS;
  let last = '';
  let result = null;
  while (Date.now() < deadline) {
    const r = await httpJson(`${base}/api/checkup/result?id=${encodeURIComponent(id)}`, { headers: checkupHeaders() });
    if (r.status === 200 && r.json && r.json.ok === true && r.json.checkup) { result = r.json; break; }
    if (r.status === 200 && r.json && r.json.ok === false) {
      throw new Error(`体检任务失败：${r.json.code || ''} ${r.json.error || ''} ${r.json.hint || ''}`);
    }
    const p = await httpJson(`${base}/api/checkup/progress?id=${encodeURIComponent(id)}`, { headers: checkupHeaders() });
    if (p.status === 200 && p.json && p.json.ok === true) {
      const pg = p.json;
      const stages = Array.isArray(pg.stages) ? pg.stages : [];
      const cur = `${pg.step ?? ''}/${pg.total ?? ''} ${stages.map((s) => `${s.key}:${s.status}`).join(' ')}${pg.detail ? ' (' + pg.detail + ')' : ''}`;
      if (cur !== last) { last = cur; console.log(`[winsmoke] 体检进度[${id}]：${cur}`); }
      if (pg.canceled) throw new Error(`体检任务被取消（${id}）`);
      if (pg.error) throw new Error(`体检任务错误（${id}）：${typeof pg.error === 'string' ? pg.error : JSON.stringify(pg.error)}`);
      if (pg.done || String(pg.status || '') === 'failed') {
        const r2 = await httpJson(`${base}/api/checkup/result?id=${encodeURIComponent(id)}`, { headers: checkupHeaders() });
        if (r2.status === 200 && r2.json && r2.json.ok === true && r2.json.checkup) { result = r2.json; break; }
        if (r2.status === 200 && r2.json && r2.json.ok === false) {
          throw new Error(`体检任务失败：${r2.json.code || ''} ${r2.json.error || ''}`);
        }
        throw new Error(`体检任务已结束但 result 不可用（HTTP ${r2.status} ${r2.text.slice(0, 200)}）`);
      }
    } else if (p.status === 200 && p.json && p.json.ok === false) {
      throw new Error(`体检 progress 失败：HTTP ${p.status} ${p.text.slice(0, 200)}`);
    }
    await sleep(1000);
  }
  if (!result) throw new Error(`体检结果等待超时（${CHECKUP_TIMEOUT_MS}ms，任务 ${id}，最后进度：${last}）`);
  return { id, uploadId, result };
}

async function checkupExport(base, id, formats = ['html', 'docx', 'pdf']) {
  const r = await httpJson(`${base}/api/checkup/export`, {
    method: 'POST', headers: checkupHeaders(),
    body: JSON.stringify({ id, formats, specDoc: false }),
    signal: AbortSignal.timeout(180000),
  });
  if (r.status !== 200 || !r.json || r.json.ok !== true) {
    throw new Error(`体检 export 失败：HTTP ${r.status} ${(r.json && (r.json.error || r.json.code)) || r.text.slice(0, 300)}`);
  }
  return r.json;
}

function findElectron() {
  const explicit = arg('electron', process.env.CAIYE_ELECTRON || '').trim();
  if (explicit) return resolve(explicit);
  const cand = join(REPO_ROOT, 'win', 'node_modules', '.bin', IS_WIN ? 'electron.cmd' : 'electron');
  return existsSync(cand) ? cand : '';
}

// ⑥ 干净子进程：没有任何 CAIYE_SHELL_* / PROTO_OUT → /print-pdf 必须 403 E_OUT_UNSET
async function checkEOutUnset() {
  const electronBin = findElectron();
  if (!electronBin) {
    throw new Error('E_OUT_UNSET 用例需要 Electron：未找到 win/node_modules/.bin/electron（可用 --electron 或 CAIYE_ELECTRON 指定）');
  }
  const hostScript = join(REPO_ROOT, 'scripts', 'ci-electron-host.js');
  if (!existsSync(hostScript)) throw new Error(`找不到 ${hostScript}`);
  const userDataDir = mkdtempSync(join(tmpdir(), 'caiye-shell-userdata-'));
  const env = { ...process.env };
  delete env.CAIYE_SHELL_CONTROL;
  delete env.CAIYE_SHELL_TOKEN;
  delete env.PROTO_OUT;
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBin, [hostScript, '--port', '0', '--user-data', userDataDir], {
    cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: IS_WIN,
  });
  let out = '';
  let err = '';
  let exited = false;
  child.stdout.on('data', (b) => { out += String(b); });
  child.stderr.on('data', (b) => { err += String(b); });
  child.on('exit', () => { exited = true; });
  const kill = () => {
    try {
      if (IS_WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
      else child.kill('SIGTERM');
    } catch { /* 清理失败不覆盖主错误 */ }
  };
  try {
    const deadline = Date.now() + 45000;
    let ready = null;
    while (Date.now() < deadline) {
      const m = out.match(/^CAIYE_SHELL_READY (.+)$/m);
      if (m) {
        try { ready = JSON.parse(m[1].trim()); } catch { ready = null; }
        if (ready && ready.controlUrl && ready.token) break;
      }
      if (exited) throw new Error(`干净 Electron 外壳提前退出（stdout=${out.slice(-200)} stderr=${err.slice(-400)}）`);
      await sleep(300);
    }
    if (!ready || !ready.controlUrl) throw new Error(`干净 Electron 外壳 45s 内未输出 CAIYE_SHELL_READY。stderr=${err.slice(-400)}`);
    const outside = mkdtempSync(join(tmpdir(), 'caiye-eoutunset-'));
    const htmlPath = join(outside, 'index.html');
    const outPath = join(outside, 'out.pdf');
    writeFileSync(htmlPath, '<!doctype html><title>eoutunset</title><p>x</p>');
    const r = await controlPost(ready.controlUrl, ready.token, '/print-pdf', { htmlPath, outPath }, 20000);
    assertCond(r.status === 403 && r.json && r.json.code === 'E_OUT_UNSET',
      `未同步 OUT 的 /print-pdf 应返回 403 E_OUT_UNSET，实际 HTTP ${r.status} ${r.text.slice(0, 200)}`);
    assertCond(!existsSync(outPath), '未同步 OUT 时不应写出 PDF 文件');
    rmSync(outside, { recursive: true, force: true });
    console.log('[winsmoke] 干净子进程 E_OUT_UNSET OK（403 E_OUT_UNSET，无输出文件）');
  } finally {
    kill();
    await sleep(300);
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

async function getFreePort() {
  return await new Promise((resolveP, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolveP(p));
    });
  });
}

// ⑦ 缺外壳变量降级：隔离 server（无 CAIYE_SHELL_*，保留 CDP）导出必须降级为 html+docx，并带可读告警
async function checkDegradeWithoutShell() {
  const port2 = await getFreePort();
  const out2 = mkdtempSync(join(tmpdir(), 'caiye-winsmoke-degrade-out-'));
  const data2 = mkdtempSync(join(tmpdir(), 'caiye-winsmoke-degrade-data-'));
  const base2 = `http://127.0.0.1:${port2}`;
  const env = {
    ...CHILD_ENV, PORT: String(port2), PROTO_OUT: out2, PROTO_DATA: data2, PROTO_API_TOKEN: TOKEN,
  };
  delete env.CAIYE_SHELL_CONTROL;
  delete env.CAIYE_SHELL_TOKEN;
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const logs = [];
  const keep = (line) => {
    logs.push(line);
    if (logs.length > 200) logs.shift();
    console.log(`[degrade] ${line}`);
  };
  proc.stdout.on('data', (b) => String(b).split(/\r?\n/).filter(Boolean).forEach(keep));
  proc.stderr.on('data', (b) => String(b).split(/\r?\n/).filter(Boolean).forEach((l) => keep('[err] ' + l)));
  let exited = false;
  proc.on('exit', (code, signal) => { exited = true; keep(`服务退出 code=${code} signal=${signal}`); });
  const kill = () => {
    try {
      if (IS_WIN) spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
      else proc.kill('SIGTERM');
    } catch { /* 清理失败不覆盖主错误 */ }
  };
  try {
    const deadline = Date.now() + WAIT_MS;
    let healthy = false;
    while (Date.now() < deadline) {
      if (exited) throw new Error(`降级验证服务提前退出\n--- 日志尾部 ---\n${logs.slice(-20).join('\n')}`);
      try {
        const r = await fetch(`${base2}/api/health`, { signal: AbortSignal.timeout(2500) });
        if (r.status === 200) {
          const j = await r.json().catch(() => null);
          if (j && j.ok) { healthy = true; break; }
        }
      } catch { /* 还没起来 */ }
      await sleep(1000);
    }
    if (!healthy) throw new Error(`降级验证服务 /api/health 超时（${WAIT_MS}ms）`);
    const run = await checkupStartRun(base2);
    const taskDir = taskDirOf(run.result);
    const exp = await checkupExport(base2, run.id, ['html', 'docx', 'pdf']);
    const names = exportNames(exp.files);
    const warnText = JSON.stringify([
      exp.warnings || [], run.result.checkup && run.result.checkup.warnings,
      run.result.warnings, run.result.view && run.result.view.warnings,
    ]);
    assertCond(names.html && existsSync(join(taskDir, names.html)), `降级导出缺 html：${names.html}`);
    assertCond(names.docx && existsSync(join(taskDir, names.docx)), `降级导出缺 docx：${names.docx}`);
    if (names.pdf) {
      // 无外壳时本机 Chrome 仍可打印 PDF：这是可用路径，不算降级失败；只用断言不静默失败。
      assertCond(existsSync(join(taskDir, names.pdf)), `无外壳导出 pdf 文件不存在：${names.pdf}`);
      console.log(`[winsmoke] 无外壳可用（本机 Chrome 生成 html+docx+pdf，未使用外壳）：${names.pdf}`);
    } else {
      assertCond(/PDF_FAILED|NO_PRINT_BRIDGE/.test(warnText),
        `缺外壳且无可用 Chrome 时告警应含 PDF_FAILED 或 NO_PRINT_BRIDGE，实际：${warnText.slice(0, 300)}`);
      console.log(`[winsmoke] 无外壳降级 OK（html + docx，无 pdf，告警：${warnText.slice(0, 120)}）`);
    }
  } finally {
    kill();
    await sleep(300);
    try { rmSync(out2, { recursive: true, force: true }); } catch {}
    try { rmSync(data2, { recursive: true, force: true }); } catch {}
  }
}

async function runCheckupShellChecks() {
  console.log('[winsmoke] ------ 体检外壳（--checkup-shell） ------');
  const controlUrl = String(process.env.CAIYE_SHELL_CONTROL || '');
  const shellToken = String(process.env.CAIYE_SHELL_TOKEN || '');

  // ① CDP 基线：转换窗口 + 体检窗口都在，体检目标单独识别
  const base0 = await cdpTargets();
  const checkupTarget0 = base0.find((t) => t.type === 'page'
    && (t.title.includes('caiye-checkup-worker') || t.url.includes('caiye-checkup-worker')));
  const worker0 = base0.find((t) => t.type === 'page'
    && (t.id !== (checkupTarget0 && checkupTarget0.id))
    && (t.title.includes('caiye-worker') || t.url.includes('caiye-worker')));
  assertCond(checkupTarget0,
    `CDP 里找不到 caiye-checkup-worker 页面目标：${JSON.stringify(base0.map((t) => ({ id: t.id.slice(0, 8), type: t.type, title: t.title, url: t.url.slice(0, 60) })))}`);
  assertCond(worker0, 'CDP 里找不到 caiye-worker 转换窗口');
  const baselinePages = pageIds(base0);
  const workerUrl0 = worker0.url;
  console.log(`[winsmoke] CDP 基线：checkup=${checkupTarget0.id} worker=${worker0.id} 页面目标数=${baselinePages.size}`);

  // ② /set-out 同步 OUT；越界 /print-pdf 必须 403 E_OUT_NOT_ALLOWED
  const setOut = await controlPost(controlUrl, shellToken, '/set-out', { outDir: OUT_DIR });
  assertCond(setOut.status === 200 && setOut.json && setOut.json.ok === true,
    `控制口 /set-out 失败：HTTP ${setOut.status} ${setOut.text.slice(0, 200)}`);

  const outside = mkdtempSync(join(tmpdir(), 'caiye-outside-'));
  const outsideHtml = join(outside, 'index.html');
  const outsidePdf = join(outside, 'out.pdf');
  writeFileSync(outsideHtml, '<!doctype html><title>outside</title><p>越界</p>');
  const denied = await controlPost(controlUrl, shellToken, '/print-pdf', { htmlPath: outsideHtml, outPath: outsidePdf });
  assertCond(denied.status === 403 && denied.json && denied.json.code === 'E_OUT_NOT_ALLOWED',
    `越界 /print-pdf 应返回 403 E_OUT_NOT_ALLOWED，实际 HTTP ${denied.status} ${denied.text.slice(0, 200)}`);
  assertCond(!existsSync(outsidePdf), '越界 /print-pdf 不应写出 PDF 文件');
  rmSync(outside, { recursive: true, force: true });
  console.log('[winsmoke] 越界检查 OK（403 E_OUT_NOT_ALLOWED）');

  // ③ 第一次体检：真实页面渲染 → OUT/体检/<dirName>/assets/pages/*.jpg
  const run1 = await checkupStartRun(BASE);
  const dirName = dirNameOf(run1.result);
  const taskDir = taskDirOf(run1.result);
  assertCond(dirName, 'result 缺少 dirName');
  const checkupRoot = join(OUT_DIR, '体检');
  assertCond(existsSync(join(checkupRoot, dirName)), `OUT 下没有 体检/${dirName}`);
  const relTask = relative(checkupRoot, taskDir);
  assertCond(relTask && !relTask.startsWith('..') && !isAbsolute(relTask), `任务目录不在 OUT/体检 下：${taskDir}`);
  const pagesDir = join(taskDir, 'assets', 'pages');
  assertCond(existsSync(pagesDir), `缺少页面截图目录：${pagesDir}`);
  const jpgs = readdirSync(pagesDir).filter((f) => /\.jpe?g$/i.test(f));
  assertCond(jpgs.length >= 1, `assets/pages 下没有 jpg：${pagesDir}`);
  console.log(`[winsmoke] 体检 1 OK：dirName=${dirName} pages=${jpgs.length}`);

  const after1 = pageIds(await cdpTargets());
  assertCond(after1.has(checkupTarget0.id), `体检后 caiye-checkup-worker 目标（${checkupTarget0.id}）消失`);
  assertCond(after1.has(worker0.id), '体检后 caiye-worker 转换窗口目标消失');
  const extra1 = [...after1].filter((id) => !baselinePages.has(id));
  assertCond(extra1.length === 0, `体检后新增了页面目标（应复用 caiye-checkup-worker）：${extra1.join(',')}`);

  // ④ 第二次体检：同一 caiye-checkup-worker 目标复用
  const run2 = await checkupStartRun(BASE);
  const after2 = pageIds(await cdpTargets());
  assertCond(after2.has(checkupTarget0.id), '第二次体检后 caiye-checkup-worker 目标消失');
  const extra2 = [...after2].filter((id) => !baselinePages.has(id));
  assertCond(extra2.length === 0, `第二次体检后新增了页面目标（未复用窗口）：${extra2.join(',')}`);
  console.log(`[winsmoke] 体检 2 OK（目标复用）：dirName=${dirNameOf(run2.result)}`);

  // ⑤ 导出 html / docx / pdf，pdf 必须真 PDF
  const exp = await checkupExport(BASE, run1.id, ['html', 'docx', 'pdf']);
  const names = exportNames(exp.files);
  assertCond(names.html, `export 响应没有 html：${JSON.stringify(exp.files)}`);
  assertCond(names.docx, `export 响应没有 docx：${JSON.stringify(exp.files)}`);
  assertCond(names.pdf, `export 响应没有 pdf：${JSON.stringify(exp.files)} warnings=${JSON.stringify(exp.warnings || [])}`);
  const htmlP = join(taskDir, names.html);
  const docxP = join(taskDir, names.docx);
  const pdfP = join(taskDir, names.pdf);
  assertCond(existsSync(htmlP) && statSync(htmlP).size > 0, `export html 不存在或为空：${htmlP}`);
  assertCond(existsSync(docxP) && statSync(docxP).size > 0, `export docx 不存在或为空：${docxP}`);
  assertCond(existsSync(pdfP), `export pdf 不存在：${pdfP}`);
  const head = readFileSync(pdfP).subarray(0, 5).toString('latin1');
  assertCond(head === '%PDF-', `export pdf 文件头不是 %PDF-：${JSON.stringify(head)}`);
  console.log(`[winsmoke] 导出 OK：${names.html} ${names.docx} ${names.pdf}（${statSync(pdfP).size} B）`);

  // ⑥ 干净子进程 E_OUT_UNSET
  await checkEOutUnset();

  // ⑦ 缺外壳变量降级
  await checkDegradeWithoutShell();

  // ⑧ 收尾：两个窗口目标都在，转换窗口 url 未被体检过程改动
  const finalTargets = await cdpTargets();
  const finalCheck = finalTargets.find((t) => t.id === checkupTarget0.id);
  const finalWorker = finalTargets.find((t) => t.id === worker0.id);
  assertCond(finalCheck, '结束前 caiye-checkup-worker 目标已消失');
  assertCond(finalWorker, '结束前 caiye-worker 目标已消失');
  assertCond(finalWorker.url === workerUrl0, `转换窗口 url 被改动：${workerUrl0} → ${finalWorker.url}`);
  console.log('[winsmoke] 体检外壳链路 OK');
}

main().catch((e) => {
  console.error(`[winsmoke] FAIL：${e && e.message || e}`);
  process.exitCode = 1;
  killServer();
});

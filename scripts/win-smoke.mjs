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
 *
 * 浏览器：转换需要一个 Chromium。CI 设 CAIYE_CDP_ENDPOINT 指向 ci-electron-host.js 起的隐藏窗口；
 * 本地不设时 server 自己找系统 Chrome（可用 CHROME_PATH 指定）。
 *
 * 用法：
 *   node scripts/win-smoke.mjs --server-dir <含 server.mjs 的目录> [--port 7792]
 *        [--token <X-Caiye-Token>] [--out <PROTO_OUT>] [--data <PROTO_DATA>]
 *        [--rp-read <rp-read.mjs>] [--wait-ms 90000] [--import-timeout-ms 150000]
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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
const RP_READ = resolve(arg('rp-read', join(SERVER_DIR, 'vendor', 'zee-rp', 'scripts', 'rp-read.mjs')));
const BASE = `http://127.0.0.1:${PORT}`;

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

const IS_WIN = process.platform === 'win32';
const CHILD_ENV = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };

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

    console.log('[winsmoke] PASS');
  } finally {
    killServer();
  }
}

main().catch((e) => {
  console.error(`[winsmoke] FAIL：${e && e.message || e}`);
  process.exitCode = 1;
  killServer();
});

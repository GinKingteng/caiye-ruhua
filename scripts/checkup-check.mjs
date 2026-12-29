#!/usr/bin/env node
/**
 * 原型体检（checkup）检查入口 —— 技术方案 §11 / T20。
 *
 * 做四件事（每项独立 try/catch，失败不影响后面的项）：
 *   1. 跑 checkup/tests/unit 下的 node:test 单元测试；
 *   2. 起一个隔离实例（随机端口 + 临时 PROTO_OUT / PROTO_DATA / PROTO_API_TOKEN，绝不碰正式目录）；
 *   3. HTTP 冒烟：/api/checkup/rules、/api/checkup/history；
 *   4. 样本端到端（需要样本 HTML、可用浏览器、装了 PIL+jsonschema 的 Python）：
 *      upload → validate → start → progress → result → artifact（报告不含 <script）→
 *      artifact 越界 400 E_PATH、asset 越界被拒、history 出现该记录。
 *
 * 用法：
 *   node scripts/checkup-check.mjs [--require-browser] [--keep]
 *     --require-browser  任何跳过（缺浏览器 / 缺 Python / 缺样本）都算失败，CI 用
 *     --keep             保留临时目录（排查用）
 * 退出码 0 = 通过；1 = 有失败项（或 --require-browser 下有跳过）。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { findChromeExecutable } from '../vendor/zee-rp/studio/cdp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRE_BROWSER = process.argv.includes('--require-browser');
const KEEP = process.argv.includes('--keep');
const FIXTURE = path.join(REPO_ROOT, 'checkup', 'tests', 'fixtures', 'checkup', 'page.html');
const TIMEOUT_MS = Number(process.env.CHECKUP_TIMEOUT_MS || 240000);

const results = [];
const rec = (name, status, note = '') => results.push({ name, status, note });
const pass = (name, note = '') => rec(name, 'ok', note);
const fail = (name, note = '') => rec(name, 'fail', note);
const skip = (name, note = '') => rec(name, 'skip', note);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function checkPython() {
  const tried = [];
  const cands = [...new Set([process.env.ZEE_PYTHON, 'python3', 'python'].filter(Boolean))];
  for (const exe of cands) {
    const r = spawnSync(exe, ['-c', 'import sys; import PIL; print(sys.executable)'], {
      encoding: 'utf8', timeout: 8000, windowsHide: true,
    });
    if (r.status === 0) return { ok: true, exe, path: (r.stdout || '').trim(), tried };
    const why = String((r.stderr || r.error?.message || '') + '').trim().split('\n').pop() || `退出码 ${r.status}`;
    tried.push(`${exe}: ${why}`);
  }
  return { ok: false, tried };
}

function detectBrowser() {
  if (process.env.CAIYE_CDP_ENDPOINT) return { ok: true, detail: 'external ' + process.env.CAIYE_CDP_ENDPOINT };
  try {
    return { ok: true, detail: findChromeExecutable() };
  } catch (e) {
    return { ok: false, detail: String(e && e.message || e) };
  }
}

function killProc(proc, signal = 'SIGTERM') {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill(signal); } catch {}
}

async function startServer({ out, data, token, port }) {
  const env = { ...process.env, PORT: String(port), PROTO_OUT: out, PROTO_DATA: data, PROTO_API_TOKEN: token };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let log = '';
  const cap = (d) => { log += d.toString(); if (log.length > 24000) log = log.slice(-12000); };
  proc.stdout.on('data', cap);
  proc.stderr.on('data', cap);
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25000;
  let up = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) break;
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) { up = true; break; }
    } catch {}
    await sleep(150);
  }
  return {
    proc, base, up,
    exited: proc.exitCode !== null || proc.signalCode !== null,
    getLog: () => log.slice(-2000),
    async stop() {
      killProc(proc, 'SIGTERM');
      const end = Date.now() + 3000;
      while (proc.exitCode === null && proc.signalCode === null && Date.now() < end) await sleep(50);
      killProc(proc, 'SIGKILL');
    },
  };
}

async function api(base, token, pathname, { method = 'GET', json, body, headers = {} } = {}) {
  const init = { method, headers: { 'X-Caiye-Token': token, ...headers } };
  if (json !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(json); }
  else if (body !== undefined) { init.body = body; }
  const r = await fetch(base + pathname, init);
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}

function collectTests(dir) {
  const files = [];
  if (!fs.existsSync(dir)) return files;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...collectTests(full));
    else if (e.isFile() && /\.(test|spec)\.mjs$/i.test(e.name)) files.push(full);
  }
  return files.sort();
}

function runUnitTests() {
  const files = collectTests(path.join(REPO_ROOT, 'checkup', 'tests', 'unit'));
  if (!files.length) { skip('单元测试（checkup/tests/unit）', '没有找到 *.test.mjs'); return; }
  const r = spawnSync(process.execPath, ['--test', ...files], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  if (r.error) { fail('单元测试', r.error.message); return; }
  const all = String((r.stdout || '') + '\n' + (r.stderr || '')).trim().split('\n');
  const failLines = all.filter(l => /not ok|✖|AssertionError|Error:|error:|expected|actual|失败|test\.mjs/.test(l) && !/# Subtest/.test(l)).slice(-60);
  const tail = (failLines.length ? failLines : all.slice(-60)).join('\n');
  if (r.status === 0 && !r.signal) pass('单元测试', `${files.length} 个文件`);
  else fail('单元测试', `退出码 ${r.status}${r.signal ? ' signal ' + r.signal : ''}\n${tail}`);
}

async function sampleFlow(srv, token, out, browser) {
  // 1. upload
  const html = fs.readFileSync(FIXTURE);
  const up = await api(srv.base, token, `/api/checkup/upload?kind=prototype&name=${encodeURIComponent('page.html')}&shape=file`, {
    method: 'POST', body: html, headers: { 'Content-Type': 'application/octet-stream' },
  });
  if (!(up.status === 200 && up.json && up.json.ok && up.json.uploadId)) {
    fail('样本 upload', `HTTP ${up.status} ${up.text.slice(0, 240)}`);
    return;
  }
  if (!(up.json.size === html.length && /^[0-9a-f]{64}$/.test(up.json.sha256 || ''))) {
    fail('样本 upload 元数据', `size=${up.json.size} sha256=${up.json.sha256}`);
    return;
  }
  pass('样本 upload', `uploadId=${up.json.uploadId}`);

  // 2. validate
  const val = await api(srv.base, token, '/api/checkup/validate', {
    method: 'POST', json: { prototypeUploadId: up.json.uploadId, mode: 'checkup' },
  });
  if (!(val.status === 200 && val.json && val.json.ok && val.json.prototype)) {
    fail('样本 validate', `HTTP ${val.status} ${val.text.slice(0, 240)}`);
    return;
  }
  pass('样本 validate', `pages=${val.json.prototype.pageCount} widgets=${val.json.prototype.widgetCount} axure=${val.json.prototype.axureVersion}`);

  // 3. start
  const jobId = 'chk_' + randomBytes(8).toString('hex');
  const start = await api(srv.base, token, '/api/checkup/start', {
    method: 'POST',
    json: {
      jobId, mode: 'checkup', prototypeUploadId: up.json.uploadId, specUploadId: null,
      ai: { semantic: false, specEnhance: false }, exports: ['html', 'docx'], specDoc: false, title: 'checkup-check',
    },
  });
  if (!(start.status === 200 && start.json && start.json.ok)) {
    fail('样本 start', `HTTP ${start.status} ${start.text.slice(0, 240)}`);
    return;
  }
  pass('样本 start', `jobId=${jobId}`);

  // 4. poll progress
  const t0 = Date.now();
  let lastProg = null;
  let done = false;
  while (Date.now() - t0 < TIMEOUT_MS) {
    const p = await api(srv.base, token, `/api/checkup/progress?id=${encodeURIComponent(jobId)}`);
    if (p.json && p.json.ok) lastProg = p.json;
    if (lastProg && (lastProg.done === true || lastProg.status === 'done' || lastProg.status === 'failed' || lastProg.status === 'error' || lastProg.status === 'canceled')) {
      done = true; break;
    }
    await sleep(500);
  }
  if (!done) {
    fail('样本 progress', `等待完成超时（${TIMEOUT_MS}ms）；最后状态 ${lastProg ? `${lastProg.status} step=${lastProg.step}/${lastProg.total} detail=${lastProg.detail || ''}` : '无'}`);
    return;
  }
  const stagesNote = (lastProg.stages || []).map((s) => `${s.key}:${s.status}`).join(' ');
  if (lastProg.status !== 'done' && lastProg.status !== 'completed') {
    fail('样本任务完成', `status=${lastProg.status} ${lastProg.detail || ''} ${stagesNote}`);
    return;
  }
  pass('样本 progress', `${Date.now() - t0}ms ${stagesNote}`);

  // 5. result
  const res = await api(srv.base, token, `/api/checkup/result?id=${encodeURIComponent(jobId)}`);
  if (!(res.status === 200 && res.json && res.json.ok && res.json.checkup && res.json.dirName)) {
    fail('样本 result', `HTTP ${res.status} ${res.text.slice(0, 240)}`);
    return;
  }
  const dirName = String(res.json.dirName);
  const taskDir = path.join(out, '体检', dirName);
  if (!fs.existsSync(taskDir) || !fs.existsSync(path.join(taskDir, 'checkup.json'))) {
    fail('样本产物目录', `缺 ${path.join(taskDir, 'checkup.json')}（dirName=${dirName}）`);
    return;
  }
  // 截图由视觉阶段异步写入：Windows CI 上偶尔 report:done 先到、文件晚一两秒落盘，这里最多等 10 秒再判定
  const pagesDir = path.join(taskDir, 'assets', 'pages');
  let pages = [];
  for (let i = 0; i < 40; i++) {
    pages = fs.existsSync(pagesDir) ? fs.readdirSync(pagesDir).filter((f) => /\.jpe?g$/i.test(f)) : [];
    if (pages.length) break;
    await sleep(250);
  }
  if (!pages.length) {
    fail('样本截图证据', `没有截图：${pagesDir}`);
    return;
  }
  pass('样本 result', `dirName=${dirName} 截图 ${pages.length} 张`);

  // 6. artifact 白名单 + 报告不含脚本
  const art = await fetch(`${srv.base}/api/checkup/artifact?id=${encodeURIComponent(jobId)}&file=report.html`, {
    headers: { 'X-Caiye-Token': token },
  });
  const artText = await art.text();
  if (art.status !== 200) fail('artifact report.html', `HTTP ${art.status} ${artText.slice(0, 200)}`);
  else if (/<script\b/i.test(artText)) fail('报告洁净', 'report.html 含 <script');
  else if (!/<html[\s>]/i.test(artText)) fail('报告洁净', 'report.html 不像 HTML');
  else pass('artifact report.html', `${artText.length} 字节，无 <script`);

  // 7. artifact 越界 → 400 E_PATH
  const bad = await api(srv.base, token, `/api/checkup/artifact?id=${encodeURIComponent(jobId)}&file=${encodeURIComponent('../server.mjs')}`);
  if (bad.status === 400 && bad.json && bad.json.code === 'E_PATH') pass('artifact 越界拒绝', '400 E_PATH');
  else fail('artifact 越界拒绝', `期望 400 E_PATH，实际 ${bad.status} ${bad.json ? bad.json.code : bad.text.slice(0, 120)}`);

  // 8. asset 越界 → 4xx
  const badAsset = await api(srv.base, token, `/api/checkup/asset?id=${encodeURIComponent(jobId)}&path=${encodeURIComponent('../checkup.json')}`);
  if (badAsset.status >= 400 && badAsset.status < 500 && (!badAsset.json || badAsset.json.ok !== true)) {
    if (!fs.existsSync(path.join(taskDir, '..', 'checkup.json'))) pass('asset 越界拒绝', `${badAsset.status} ${badAsset.json?.code || ''}`.trim());
    else fail('asset 越界确认', '上级目录意外出现 checkup.json');
  } else {
    fail('asset 越界拒绝', `期望 4xx，实际 ${badAsset.status} ${badAsset.text.slice(0, 120)}`);
  }

  // 9. history 记录
  const hist = await api(srv.base, token, '/api/checkup/history?page=1&size=20');
  const items = hist.json && Array.isArray(hist.json.items) ? hist.json.items : [];
  if (hist.status === 200 && items.some((x) => x.id === jobId)) pass('history 记录', `共 ${items.length} 条`);
  else fail('history 记录', `HTTP ${hist.status} 未找到 ${jobId}`);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-checkup-check-'));
  const out = path.join(tmpRoot, 'out');
  const data = path.join(tmpRoot, 'data');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const token = randomBytes(16).toString('hex');
  const port = await getFreePort();

  const py = checkPython();
  const browser = detectBrowser();

  console.log('体检检查（隔离实例）');
  console.log(`  PORT=${port}  PROTO_OUT=${out}  PROTO_DATA=${data}`);
  console.log(`  Python：${py.ok ? py.path + '（' + py.exe + '）' : '不可用 — ' + py.tried.join('；')}`);
  console.log(`  浏览器：${browser.ok ? browser.detail : '不可用 — ' + browser.detail}`);
  console.log('');

  // 1. 单元测试
  try { runUnitTests(); } catch (e) { fail('单元测试', String(e && e.message || e)); }

  // 2. 隔离服务
  let srv = null;
  try {
    srv = await startServer({ out, data, token, port });
    if (!srv.up) {
      fail('隔离服务启动', `${srv.exited ? '服务进程提前退出' : '25s 内未就绪'}；日志尾部：\n${srv.getLog()}`);
      srv = null;
    } else {
      pass('隔离服务启动', srv.base);
    }
  } catch (e) {
    fail('隔离服务启动', String(e && e.message || e));
  }

  if (srv) {
    try {
      const rules = await api(srv.base, token, '/api/checkup/rules');
      if (rules.status === 200 && rules.json && rules.json.ok && Array.isArray(rules.json.rules)) {
        pass('GET /api/checkup/rules', `${rules.json.rules.length} 条规则，rulesVersion=${rules.json.rulesVersion || '?'}`);
      } else {
        fail('GET /api/checkup/rules', `HTTP ${rules.status} ${rules.text.slice(0, 240)}`);
      }
    } catch (e) { fail('GET /api/checkup/rules', String(e && e.message || e)); }

    try {
      const hist = await api(srv.base, token, '/api/checkup/history?page=1&size=20');
      if (hist.status === 200 && hist.json && hist.json.ok && Array.isArray(hist.json.items)) {
        pass('GET /api/checkup/history', `${hist.json.items.length} 条`);
      } else {
        fail('GET /api/checkup/history', `HTTP ${hist.status} ${hist.text.slice(0, 240)}`);
      }
    } catch (e) { fail('GET /api/checkup/history', String(e && e.message || e)); }

    // 4. 样本端到端
    const blockers = [];
    if (!fs.existsSync(FIXTURE)) blockers.push(`缺样本 ${path.relative(REPO_ROOT, FIXTURE)}`);
    if (!browser.ok) blockers.push('无可用浏览器（设 CHROME_PATH 或 CAIYE_CDP_ENDPOINT）');
    if (!py.ok) blockers.push('无可用 Python（需 PIL；设 ZEE_PYTHON）');
    if (blockers.length) {
      skip('样本端到端', blockers.join('；'));
    } else {
      try {
        await sampleFlow(srv, token, out, browser);
      } catch (e) {
        fail('样本端到端', String(e && e.message || e));
      }
    }

    await srv.stop();
  }

  // 汇总
  console.log('');
  for (const r of results) {
    const tag = r.status === 'ok' ? '  ok  ' : r.status === 'skip' ? ' SKIP ' : ' FAIL ';
    console.log(`${tag} ${r.name}${r.note ? '  · ' + r.note : ''}`);
  }
  const failed = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skip').length;
  const passed = results.filter((r) => r.status === 'ok').length;
  console.log(`\n${passed} 通过 / ${skipped} 跳过 / ${failed} 失败`);

  if (KEEP) console.log(`临时目录保留：${tmpRoot}`);
  else { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} }

  if (failed > 0) process.exit(1);
  if (REQUIRE_BROWSER && skipped > 0) {
    console.error('--require-browser：存在跳过项，按失败处理');
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('checkup-check 异常：', e && e.stack || e);
  process.exit(1);
});

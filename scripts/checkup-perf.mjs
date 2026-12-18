#!/usr/bin/env node
/**
 * 原型体检（checkup）性能记录 —— 技术方案 §11 / T20。
 *
 * 在隔离实例（随机端口 + 临时 PROTO_OUT / PROTO_DATA / PROTO_API_TOKEN，不碰正式目录）上
 * 跑一次样本体检（upload → validate → start → progress → result → export），记录：
 *   - 总耗时（start → 结果就绪）
 *   - 各阶段耗时（按 progress 的 step 变化近似切分：parse / rules / ai / visual / report）
 *   - 服务端进程峰值常驻内存（macOS/Linux 轮询 ps rss；Windows 用 PeakWorkingSet64）
 *   - 导出耗时、产物文件大小、问题数、截图数
 *
 * 用法：
 *   node scripts/checkup-perf.mjs [--json] [--out <file.json>] [--keep]
 *   --json        stdout 只输出 JSON
 *   --out <file>  写入（已有为 {runs:[...]} 时追加）
 * 退出码 0 = 记录成功；1 = 环境缺失或失败。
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
const FIXTURE = path.join(REPO_ROOT, 'checkup', 'tests', 'fixtures', 'checkup', 'page.html');
const TIMEOUT_MS = Number(process.env.CHECKUP_TIMEOUT_MS || 240000);
const JSON_OUT = process.argv.includes('--json');
const KEEP = process.argv.includes('--keep');
const outIdx = process.argv.indexOf('--out');
const OUT_FILE = outIdx >= 0 ? process.argv[outIdx + 1] : '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

function checkPython() {
  const cands = [...new Set([process.env.ZEE_PYTHON, 'python3', 'python'].filter(Boolean))];
  for (const exe of cands) {
    const r = spawnSync(exe, ['-c', 'import PIL'], { timeout: 8000, windowsHide: true });
    if (r.status === 0) return { ok: true, exe };
  }
  return { ok: false };
}

function detectBrowser() {
  if (process.env.CAIYE_CDP_ENDPOINT) return { ok: true, detail: process.env.CAIYE_CDP_ENDPOINT };
  try { return { ok: true, detail: findChromeExecutable() }; } catch (e) { return { ok: false, detail: e.message }; }
}

function rssOf(pid) {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).WorkingSet64`], { encoding: 'utf8', timeout: 4000, windowsHide: true });
      const n = Number(String(r.stdout || '').trim());
      return Number.isFinite(n) && n > 0 ? n : 0;
    }
    const r = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
    const kb = Number(String(r.stdout || '').trim());
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0;
  } catch { return 0; }
}

function peakWin(pid) {
  try {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).PeakWorkingSet64`], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const n = Number(String(r.stdout || '').trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

async function api(base, token, pathname, { method = 'GET', json, body, headers = {} } = {}) {
  const init = { method, headers: { 'X-Caiye-Token': token, ...headers } };
  if (json !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(json); }
  else if (body !== undefined) init.body = body;
  const r = await fetch(base + pathname, init);
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text };
}

function fmtMs(ms) { return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms'; }
function fmtBytes(n) { return n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB'; }

async function main() {
  const missing = [];
  if (!fs.existsSync(FIXTURE)) missing.push(`样本 HTML（${path.relative(REPO_ROOT, FIXTURE)}）`);
  const py = checkPython();
  if (!py.ok) missing.push('可用 Python（需 PIL；设 ZEE_PYTHON）');
  const browser = detectBrowser();
  if (!browser.ok) missing.push(`可用浏览器（${browser.detail}）`);
  if (missing.length) {
    console.error('checkup-perf 缺少运行条件：\n  - ' + missing.join('\n  - '));
    process.exit(1);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-checkup-perf-'));
  const out = path.join(tmpRoot, 'out');
  const data = path.join(tmpRoot, 'data');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const token = randomBytes(16).toString('hex');
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;

  const env = { ...process.env, PORT: String(port), PROTO_OUT: out, PROTO_DATA: data, PROTO_API_TOKEN: token };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(process.execPath, ['server.mjs'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  let peakRss = 0;
  const sampleRss = () => { const r = rssOf(proc.pid); if (r > peakRss) peakRss = r; };
  const rssTimer = setInterval(sampleRss, 300);

  async function stopServer() {
    try { proc.kill('SIGTERM'); } catch {}
    const end = Date.now() + 3000;
    while (proc.exitCode === null && proc.signalCode === null && Date.now() < end) await sleep(50);
    try { proc.kill('SIGKILL'); } catch {}
  }

  let run = null;
  let error = '';
  try {
    const upEnd = Date.now() + 25000;
    let up = false;
    while (Date.now() < upEnd) {
      if (proc.exitCode !== null) break;
      try { const r = await fetch(base + '/api/health'); if (r.ok) { up = true; break; } } catch {}
      await sleep(120);
    }
    if (!up) throw new Error('隔离服务 25s 内未就绪；日志尾部：\n' + log.slice(-1500));

    const fixtureBytes = fs.statSync(FIXTURE).size;
    const up1 = await api(base, token, `/api/checkup/upload?kind=prototype&name=${encodeURIComponent('page.html')}&shape=file`, {
      method: 'POST', body: fs.readFileSync(FIXTURE), headers: { 'Content-Type': 'application/octet-stream' },
    });
    if (!(up1.status === 200 && up1.json && up1.json.ok)) throw new Error(`upload 失败：HTTP ${up1.status} ${up1.text.slice(0, 200)}`);
    const val = await api(base, token, '/api/checkup/validate', { method: 'POST', json: { prototypeUploadId: up1.json.uploadId, mode: 'checkup' } });
    if (!(val.status === 200 && val.json && val.json.ok)) throw new Error(`validate 失败：HTTP ${val.status} ${val.text.slice(0, 200)}`);

    const jobId = 'chk_' + randomBytes(8).toString('hex');
    const tStart = Date.now();
    const start = await api(base, token, '/api/checkup/start', {
      method: 'POST',
      json: {
        jobId, mode: 'checkup', prototypeUploadId: up1.json.uploadId, specUploadId: null,
        ai: { semantic: false, specEnhance: false }, exports: ['html', 'docx'], specDoc: false, title: 'perf',
      },
    });
    if (!(start.status === 200 && start.json && start.json.ok)) throw new Error(`start 失败：HTTP ${start.status} ${start.text.slice(0, 200)}`);

    // 轮询 progress，记录每次 step 变化时间
    const stageMarks = [];
    let lastStep = -1;
    let lastProg = null;
    const doneEnd = tStart + TIMEOUT_MS;
    let finished = false;
    while (Date.now() < doneEnd) {
      const p = await api(base, token, `/api/checkup/progress?id=${encodeURIComponent(jobId)}`);
      if (p.json && p.json.ok) {
        lastProg = p.json;
        if (typeof lastProg.step === 'number' && lastProg.step !== lastStep) {
          lastStep = lastProg.step;
          const stage = (lastProg.stages || []).find((s) => s.step === lastStep) || {};
          stageMarks.push({ t: Date.now() - tStart, step: lastStep, key: stage.key || ('step' + lastStep), label: stage.label || '' });
        }
        if (lastProg.done === true || ['done', 'completed', 'failed', 'error', 'canceled'].includes(lastProg.status)) { finished = true; break; }
      }
      await sleep(120);
    }
    if (!finished) throw new Error(`等待体检完成超时（${TIMEOUT_MS}ms）；最后状态：${lastProg ? JSON.stringify({ status: lastProg.status, step: lastProg.step, total: lastProg.total, detail: lastProg.detail }) : '无'}`);
    if (lastProg && lastProg.status && !['done', 'completed'].includes(lastProg.status)) {
      throw new Error(`体检未成功：status=${lastProg.status} ${lastProg.detail || ''}`);
    }
    const totalMs = Date.now() - tStart;
    sampleRss();

    const res = await api(base, token, `/api/checkup/result?id=${encodeURIComponent(jobId)}`);
    if (!(res.status === 200 && res.json && res.json.ok)) throw new Error(`result 失败：HTTP ${res.status} ${res.text.slice(0, 200)}`);

    // 导出耗时（html + docx，不触发 PDF 桥）
    const te0 = Date.now();
    const exp = await api(base, token, '/api/checkup/export', { method: 'POST', json: { id: jobId, formats: ['html', 'docx'] } });
    const exportMs = Date.now() - te0;
    if (!(exp.status === 200 && exp.json && exp.json.ok)) throw new Error(`export 失败：HTTP ${exp.status} ${exp.text.slice(0, 200)}`);

    // 阶段耗时：相邻标记差，最后一段到总耗时
    const stages = stageMarks.map((m, i) => {
      const next = i + 1 < stageMarks.length ? stageMarks[i + 1].t : totalMs;
      return { key: m.key, label: m.label, startMs: m.t, ms: next - m.t };
    });

    // 产物统计
    const taskDir = path.join(out, '体检', res.json.dirName || '');
    let pages = 0, files = 0, bytes = 0;
    if (res.json.dirName && fs.existsSync(taskDir)) {
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = path.join(d, e.name);
          if (e.isDirectory()) walk(f);
          else if (e.isFile()) {
            files++; bytes += fs.statSync(f).size;
            if (/\/assets\/pages\/.*\.jpe?g$/i.test(f.replace(/\\/g, '/'))) pages++;
          }
        }
      };
      walk(taskDir);
    }
    const view = res.json.view || {};
    const issues = Array.isArray(view.issues) ? view.issues.length : (typeof view.total === 'number' ? view.total : 0);

    run = {
      date: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      fixtureBytes,
      totalMs,
      stages,
      exportMs,
      peakRssBytes: peakRss || (proc.pid ? peakWin(proc.pid) : 0),
      result: { dirName: res.json.dirName || '', issues, pages, files, bytes },
    };
  } catch (e) {
    error = String(e && e.message || e);
  } finally {
    clearInterval(rssTimer);
    await stopServer();
    if (!KEEP) { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} }
  }

  if (error) {
    if (JSON_OUT) console.log(JSON.stringify({ ok: false, error }, null, 2));
    else console.error('checkup-perf 失败：' + error);
    process.exit(1);
  }

  if (OUT_FILE) {
    let doc = { runs: [] };
    try { const old = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')); if (old && Array.isArray(old.runs)) doc = old; } catch {}
    doc.runs.push(run);
    fs.mkdirSync(path.dirname(path.resolve(OUT_FILE)), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(doc, null, 2) + '\n');
  }

  if (JSON_OUT) {
    console.log(JSON.stringify(run, null, 2));
  } else {
    console.log('体检性能记录（隔离实例）');
    console.log(`  平台：${run.platform}/${run.arch}  Node ${run.node}  样本 ${run.fixtureBytes} B`);
    console.log(`  总耗时：${fmtMs(run.totalMs)}`);
    for (const s of run.stages) console.log(`    阶段 ${s.key}（${s.label}）：${fmtMs(s.ms)}`);
    console.log(`  导出（html+docx）：${fmtMs(run.exportMs)}`);
    console.log(`  服务端峰值内存：${fmtBytes(run.peakRssBytes)}`);
    console.log(`  产物：${run.result.files} 个文件 / ${fmtBytes(run.result.bytes)}；截图 ${run.result.pages} 张；问题 ${run.result.issues} 条；dirName=${run.result.dirName}`);
    if (OUT_FILE) console.log(`  已写入：${OUT_FILE}`);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('checkup-perf 异常：', e && e.stack || e);
  process.exit(1);
});

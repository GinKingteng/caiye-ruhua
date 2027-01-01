#!/usr/bin/env node
// 通用性回归门禁：把 manifest 里的每个 HTML 样例在隔离实例逐个转换（随机端口 + 临时 DATA/OUT/TOKEN），
// 记录 ok / rpBytes / elapsedMs / detected→converted / actions / 折叠组数（grp_ 面板）/ 多状态面板数，
// 并与基线（--prev）对比标出退化。用来拦住「只对某个样例有效、改别的样例就坏」的回归
//（2027-01-01：整组显隐折叠误把 u6 表单字段区块当列表项折叠 → u6 转换 500，批量重转才发现）。
// 用法：
//   node scripts/sample-regression-gate.mjs --manifest samples.json [--out <dir>] [--json <result.json>] [--prev <baseline.json>] [--timeout 260]
//   manifest：JSON 数组 [{ "name": "u6", "html": "/abs/path/page.html" }, ...]
// 输出：结果 JSON（stdout 表格 + --json 文件）。退出码：0 无退化；1 有退化/转换失败；2 参数或环境错误。
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const args = process.argv.slice(2);
const arg = (k, d = '') => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const manifestPath = arg('--manifest');
const outDir = arg('--out', '');
const jsonOut = arg('--json');
const prevPath = arg('--prev');
const timeoutMs = Number(arg('--timeout', '260')) * 1000;
if (!manifestPath) {
  console.error('用法: node scripts/sample-regression-gate.mjs --manifest samples.json [--out dir] [--json result.json] [--prev baseline.json] [--timeout 260]');
  process.exit(2);
}
let manifest;
try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (e) { console.error('manifest 读取失败：' + e.message); process.exit(2); }
if (!Array.isArray(manifest) || !manifest.length) { console.error('manifest 应为非空数组 [{name, html}]'); process.exit(2); }
let prev = {};
if (prevPath) { try { const pj = JSON.parse(fs.readFileSync(prevPath, 'utf8')); for (const s of (pj.samples || [])) prev[s.name] = s; } catch (e) { console.error('基线读取失败：' + e.message); process.exit(2); } }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FREE_PORT = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
function analyzeRp1(text) {
  const lines = text.split('\n');
  let panels = 0, fold = 0, multi = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)dynamic-panel #(\S+)\b/.exec(lines[i]);
    if (!m) continue;
    panels++;
    if (/^grp_/.test(m[2])) fold++;
    const base = m[1].length;
    let states = 0;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim()) continue;
      const ind = l.length - l.trimStart().length;
      if (ind <= base) break;
      if (ind === base + 2 && /^\s*:state /.test(l)) states++;
    }
    if (states >= 2) multi++;
  }
  return { panels, fold, multi };
}

const isoRoot = outDir ? path.resolve(outDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-sample-gate-'));
fs.mkdirSync(isoRoot, { recursive: true });
const port = await FREE_PORT();
const TOKEN = 'sample-gate-tok';
const env = {
  ...process.env,
  PATH: '/Applications/裁页入画.app/Contents/Resources/bin:' + path.join(process.env.HOME || '', '.dotnet') + ':' + (process.env.PATH || ''),
  PROTO_DATA: path.join(isoRoot, 'data'),
  PROTO_OUT: path.join(isoRoot, 'out'),
  PORT: String(port),
  PROTO_API_TOKEN: TOKEN,
  PROTO_USAGE_DISABLED: '1',
  PROTO_DISABLE_TASKS: '1',
};
if (!env.ZEE_CHROME_NO_SANDBOX) env.ZEE_CHROME_NO_SANDBOX = '1';
if (!env.CHROME_PATH && !env.CHROME_BIN) { console.error('需要 CHROME_PATH / CHROME_BIN（无头 Chrome 包装脚本）'); process.exit(2); }
const child = spawn(process.execPath, [SERVER], { cwd: DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = ''; child.stderr.on('data', (b) => { stderr += String(b).slice(-4000); });
const base = `http://127.0.0.1:${port}`;
const samples = [];
let hardFail = false;
try {
  let up = false;
  for (let i = 0; i < 200; i++) { if (child.exitCode !== null) break; try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {} await sleep(250); }
  if (!up) { console.error('隔离 server 未启动：' + stderr.slice(-600)); process.exit(2); }
  for (const item of manifest) {
    const name = String(item.name || path.basename(String(item.html || ''), '.html'));
    const htmlPath = path.resolve(String(item.html || ''));
    const rec = { name, html: htmlPath, ok: false };
    try {
      const html = fs.readFileSync(htmlPath, 'utf8');
      const outPath = env.PROTO_OUT;
      const before = new Set(fs.existsSync(outPath) ? fs.readdirSync(outPath).filter((f) => f.endsWith('.rp1')) : []);
      const t0 = Date.now();
      const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      let r;
      try {
        r = await fetch(base + '/api/import-html', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN }, body: JSON.stringify({ html, name: path.basename(htmlPath), rpVersion: 11 }), signal: ctrl.signal });
      } finally { clearTimeout(timer); }
      rec.ms = Date.now() - t0;
      let j = {}; try { j = await r.json(); } catch {}
      rec.http = r.status;
      rec.ok = r.status === 200 && j.ok === true;
      rec.error = j.ok === true ? null : String(j.error || j.code || '').slice(0, 120);
      if (rec.ok) {
        rec.rpBytes = j.rpBytes; rec.elapsedMs = j.elapsedMs;
        const ix = j.interactionSummary || {};
        rec.detected = ix.detected; rec.converted = ix.converted; rec.actions = ix.actions;
        rec.shown = (ix.actionsByType || {}).show; rec.hidden = (ix.actionsByType || {}).hide;
        rec.setPanelState = (ix.actionsByType || {}).setPanelState || 0;
        rec.warnings = Array.isArray(j.warnings) ? j.warnings.length : 0;
        const after = fs.readdirSync(outPath).filter((f) => f.endsWith('.rp1') && !before.has(f));
        if (after.length) {
          const rp1 = fs.readFileSync(path.join(outPath, after[after.length - 1]), 'utf8');
          Object.assign(rec, analyzeRp1(rp1));
        } else { rec.panels = rec.fold = rec.multi = null; }
      }
    } catch (e) { rec.error = String(e && e.message || e).slice(0, 160); rec.ok = false; }
    if (!rec.ok) hardFail = true;
    samples.push(rec);
    console.log(`${rec.ok ? 'ok ' : 'FAIL'} ${name.padEnd(10)} bytes=${rec.rpBytes ?? '-'} actions=${rec.actions ?? '-'} det/conv=${rec.detected ?? '-'}/${rec.converted ?? '-'} fold=${rec.fold ?? '-'} multi=${rec.multi ?? '-'} ms=${rec.ms}${rec.error ? ' err=' + rec.error : ''}`);
  }
} finally {
  try { child.kill('SIGKILL'); } catch {}
  if (!outDir) { try { fs.rmSync(isoRoot, { recursive: true, force: true }); } catch {} }
}

// 与基线对比：失败 / converted 下降 / actions 或 rpBytes 增长超 20% → 退化
const regressions = [];
for (const rec of samples) {
  const p = prev[rec.name]; if (!p) continue;
  const add = (why) => regressions.push({ name: rec.name, why });
  if (!rec.ok && p.ok) add('转换失败（基线 ok）');
  if (rec.ok && p.ok) {
    if ((rec.converted || 0) < p.converted) add(`converted 下降 ${p.converted}→${rec.converted ?? 0}`);
    if (typeof p.actions === 'number' && typeof rec.actions === 'number' && rec.actions > p.actions * 1.2) add(`actions 增长 ${p.actions}→${rec.actions}（>20%）`);
    if (typeof p.rpBytes === 'number' && typeof rec.rpBytes === 'number' && rec.rpBytes > p.rpBytes * 1.2) add(`rpBytes 增长 ${p.rpBytes}→${rec.rpBytes}（>20%）`);
    if (typeof p.fold === 'number' && typeof rec.fold === 'number' && rec.fold < p.fold) regressions.push({ name: rec.name, why: `fold 减少 ${p.fold}→${rec.fold}（仅提示）`, warn: true });
  }
}
const result = { generatedAt: new Date().toISOString(), manifest: manifestPath, samples, regressions };
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(result, null, 1));
console.log('');
console.log(`样例：${samples.length}  成功 ${samples.filter((s) => s.ok).length}  失败 ${samples.filter((s) => !s.ok).length}`);
for (const r of regressions) console.log(`${r.warn ? 'WARN' : 'REGRESSION'} ${r.name}: ${r.why}`);
const exit = hardFail || regressions.some((r) => !r.warn) ? 1 : 0;
if (jsonOut) console.log('结果：' + jsonOut);
process.exit(exit);

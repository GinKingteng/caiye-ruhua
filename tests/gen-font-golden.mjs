#!/usr/bin/env node
// 生成字体度量 golden：用本机真实 Chromium 的 canvas.measureText 测量，落盘到
// tests/fixtures/font-metrics.golden.json。字体度量测试（text-fidelity.test.mjs）只读这份真值。
//
// 运行：node tests/gen-font-golden.mjs [--chrome /path/to/chrome]
// 依赖：本机已安装 Google Chrome / Chromium（headless 一次性运行，独立 user-data-dir 在 /tmp）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(DIR, 'tests/fixtures/font-metrics.golden.json');
const argChrome = process.argv.indexOf('--chrome');
const CHROME = (argChrome > 0 && process.argv[argChrome + 1]) || process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(p => fs.existsSync(p));
if (!CHROME) {
  console.error('找不到 Chrome/Chromium；用 CHROME_PATH 或 --chrome 指定');
  process.exit(2);
}

const FAMILIES = ['Arial', 'Georgia', 'Courier New', 'Menlo', 'Times New Roman', 'PingFang SC', '-apple-system', 'system-ui', 'Hiragino Sans GB', 'Songti SC'];
const TEXTS = ['Hello world 0123', 'iiii llll', 'The quick brown fox jumps over the lazy dog', '裁页入画测试文本', 'const x = "a|b|c";'];
const CASES = [];
for (const family of FAMILIES) for (const text of TEXTS) CASES.push({ family, text, size: 14, weight: 400, letterSpacing: 0 });
for (const family of FAMILIES) for (const text of [TEXTS[0], TEXTS[4]]) CASES.push({ family, text, size: 13.5, weight: 400, letterSpacing: 0 });
for (const family of ['Arial', 'Courier New', 'Menlo', 'Georgia']) for (const text of [TEXTS[0], TEXTS[1]]) CASES.push({ family, text, size: 14, weight: 700, letterSpacing: 0 });
for (const family of ['Arial', 'Courier New', 'Menlo']) for (const text of [TEXTS[0], TEXTS[1]]) CASES.push({ family, text, size: 14, weight: 400, letterSpacing: 1.5 });

const script = `
const c = document.createElement('canvas').getContext('2d');
const CASES = ${JSON.stringify(CASES)};
const out = [];
for (const k of CASES) {
  c.letterSpacing = (k.letterSpacing || 0) + 'px';
  c.font = k.weight + ' ' + k.size + 'px "' + k.family + '"';
  let width = null, err = null;
  try { width = c.measureText(k.text).width; } catch (e) { err = String(e && e.message || e); }
  out.push({ ...k, width, err });
}
document.getElementById('out').textContent = JSON.stringify(out);
`;
const html = '<!doctype html><meta charset="utf-8"><body><pre id="out"></pre><script>' + script + '</script></body>';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-font-golden-'));
const page = path.join(tmp, 'measure.html');
fs.writeFileSync(page, html, 'utf8');
let version = '';
try { version = execFileSync(CHROME, ['--version'], { encoding: 'utf8' }).trim(); } catch {}
const dom = execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions',
  `--user-data-dir=${path.join(tmp, 'profile')}`, '--window-size=1280,900', '--dump-dom', 'file://' + page],
{ encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'] });
const m = /<pre id="out">([\s\S]*?)<\/pre>/.exec(dom);
if (!m) { console.error('Chrome 输出里找不到测量结果'); process.exit(1); }
const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const samples = JSON.parse(unescape(m[1])).filter(s => Number.isFinite(s.width));
const golden = {
  generatedAt: new Date().toISOString(),
  chromeVersion: version,
  method: 'canvas.measureText（ctx.letterSpacing 同步设置）；每行 {family,text,size,weight,letterSpacing,width}',
  platform: process.platform,
  toleranceRelative: 0.02,
  families: FAMILIES,
  samples,
};
fs.writeFileSync(OUT, JSON.stringify(golden, null, 2) + '\n', 'utf8');
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`wrote ${OUT} samples=${samples.length} chrome=${version}`);

#!/usr/bin/env node
/**
 * 回归自检：改完代码跑一遍，确认能力没退化。
 * 用法：node scripts/check.mjs [端口]
 * 退出码 0 = 全过；1 = 有失败项。
 *
 * 设计原则：
 * - 每一项独立 try/catch，一项失败不影响后面的项；
 * - 失败必须说清「哪一项、期望什么、实际什么」；
 * - 不为了通过而放宽标准：现在就是坏的，就标 FAIL。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

let PORT = Number(process.argv[2]) || 7788;
let BASE = `http://127.0.0.1:${PORT}`;

// 本地服务带会话令牌：先 GET / 从注入的 window.__CAIYE_TOKEN 取令牌，请求自动带 X-Caiye-Token / Cookie。
let __CAIYE_TOKEN = '';
let __CAIYE_COOKIE = '';
const __rawFetch = fetch;
async function ensureToken() {
  if (__CAIYE_TOKEN) return;
  try {
    const r = await __rawFetch(BASE + '/');
    const html = await r.text();
    const m = /window\.__CAIYE_TOKEN\s*=\s*("(?:[^"\\]|\\.)*")/.exec(html);
    if (m) { try { __CAIYE_TOKEN = JSON.parse(m[1]); } catch {} }
    const sc = r.headers.get('set-cookie') || '';
    const cm = /caiye_token=([^;]+)/.exec(sc);
    if (cm) __CAIYE_COOKIE = 'caiye_token=' + cm[1];
  } catch {}
}
async function apiFetch(url, opts = {}) {
  await ensureToken();
  const headers = { ...(opts.headers || {}) };
  if (__CAIYE_TOKEN && !headers['X-Caiye-Token']) headers['X-Caiye-Token'] = __CAIYE_TOKEN;
  if (__CAIYE_COOKIE) headers['Cookie'] = __CAIYE_COOKIE;
  return __rawFetch(url, { ...opts, headers });
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SERVER_SRC = path.join(ROOT, 'server.mjs');
const VIS_FIXTURE = path.join(ROOT, 'tests/fixtures/visual-gradient.html');

const results = [];
function ok(name, detail) { results.push({ ok: true, name, detail }); }
function bad(name, detail) { results.push({ ok: false, name, detail }); }

/** 发 JSON 请求；返回 {status, data}，data 解析失败时退回文本 */
async function j(p, opts) {
  const r = await apiFetch(BASE + p, opts);
  const t = await r.text();
  let d;
  try { d = JSON.parse(t); } catch { d = t; }
  return { status: r.status, data: d, headers: r.headers };
}

const jsonPost = (body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// 最小可用样本：一张卡片 + 一行表格 + 一个按钮（保留原样，历史基线）
const SAMPLE = `<!doctype html><html><head><meta charset="utf-8"><title>自检样本</title>
<style>body{font:14px -apple-system;background:#F5F6F7;margin:0;padding:32px}
.c{background:#fff;border-radius:12px;padding:24px;max-width:760px;margin:0 auto}
h1{font-size:20px;margin:0 0 8px}.s{color:#777;font-size:12px;margin-bottom:16px}
.b{background:#2563EB;color:#fff;border:0;border-radius:6px;padding:7px 14px;font-size:13px}
table{width:100%;border-collapse:collapse;margin-top:14px}
th{text-align:left;font-size:12px;color:#777;padding:8px;background:#F7F8FA}
td{padding:10px 8px;border-top:1px solid #eee;font-size:13px}</style></head>
<body><div class="c"><h1>自检样本页</h1><div class="s">共 3 条</div>
<button class="b">新建</button>
<table><tr><th>编号</th><th>名称</th><th>状态</th></tr>
<tr><td>A-001</td><td>甲</td><td>进行中</td></tr>
<tr><td>A-002</td><td>乙</td><td>已完成</td></tr>
<tr><td>A-003</td><td>丙</td><td>待处理</td></tr></table></div></body></html>`;

/* ---------------- 小工具 ---------------- */

/** 解 8 位 PNG（支持 color type 2/6，即 RGB/RGBA，预览图就是 2），返回 {w,h,ch,px} */
function decodePng(buf) {
  if (buf.length < 33 || buf.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('不是 PNG（文件头 ' + buf.slice(0, 4).toString('hex') + '）');
  }
  let p = 8, w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.slice(p + 4, p + 8).toString('ascii');
    const data = buf.slice(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('只支持 8 位 PNG（实际 ' + bitDepth + '）');
  const chMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const ch = chMap[colorType];
  if (!ch || !w || !h) throw new Error('不支持的 PNG 颜色类型 ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(stride * h);
  let prev = Buffer.alloc(stride), q = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[q++];
    const line = raw.slice(q, q + stride); q += stride;
    const cur = out.slice(y * stride, (y + 1) * stride);
    line.copy(cur);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      if (f === 1) cur[i] = (cur[i] + a) & 255;
      else if (f === 2) cur[i] = (cur[i] + b) & 255;
      else if (f === 3) cur[i] = (cur[i] + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        const pr = pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
        cur[i] = (cur[i] + pr) & 255;
      }
    }
    prev = cur;
  }
  return { w, h, ch, px: out };
}

/** 统计「深色像素」（文字/线条）与「非白像素」，用来发现字体没渲染的空白图 */
function inkStats(img) {
  const { w, h, ch, px } = img;
  let dark = 0, nonWhite = 0;
  for (let i = 0; i + ch <= px.length; i += ch) {
    const r = px[i], g = ch >= 3 ? px[i + 1] : r, b = ch >= 3 ? px[i + 2] : r;
    const lum = (r * 299 + g * 587 + b * 114) / 1000;
    if (lum < 160) dark++;
    if (r < 240 || g < 240 || b < 240) nonWhite++;
  }
  return { dark, nonWhite, total: w * h };
}

/** 在任意 JSON 结构里找渐变填充：type=2 且至少 2 个色标即 Axure 矢量渐变 */
function findGradient(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const v of node) { const g = findGradient(v); if (g) return g; }
    return null;
  }
  if (node.type === 2 && Array.isArray(node.stops) && node.stops.length >= 2) return node;
  for (const k of Object.keys(node)) { const g = findGradient(node[k]); if (g) return g; }
  return null;
}

/** 带超时的 POST，用于转换（避免一个请求把检查挂住） */
async function postJson(p, body, timeoutMs = 120000) {
  const r = await apiFetch(BASE + p, { ...jsonPost(body), signal: AbortSignal.timeout(timeoutMs) });
  const t = await r.text();
  let d;
  try { d = JSON.parse(t); } catch { d = t; }
  return { status: r.status, data: d };
}

/* ---------------- 主流程 ---------------- */

// 不指定端口时自起隔离实例（临时数据/产物目录 + 随机端口），测试绝不碰正式 config / history / 产物。
let __isoChild = null, __isoDir = null;
function cleanupIso() {
  try { if (__isoChild && __isoChild.exitCode === null) __isoChild.kill('SIGKILL'); } catch {}
  try { if (__isoDir) fs.rmSync(__isoDir, { recursive: true, force: true }); } catch {}
}
async function ensureServer() {
  if (process.argv[2]) return; // 显式端口=用已有实例（隔离仍由调用方负责）
  await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const pr = s.address().port; s.close(() => { PORT = pr; resolve(); }); });
  });
  __isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-check-'));
  __isoChild = spawn(process.execPath, [SERVER_SRC], {
    cwd: ROOT,
    // 自检实例隔离：匿名使用统计整体禁用，不写正式数据目录、不向外发送
    env: { ...process.env, PORT: String(PORT), PROTO_DATA: path.join(__isoDir, 'data'), PROTO_OUT: path.join(__isoDir, 'out'), PROTO_API_TOKEN: 'check-tok', PROTO_USAGE_TEST: '1', PROTO_USAGE_DISABLED: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  BASE = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 100; i++) {
    try { const r = await __rawFetch(BASE + '/api/health', { signal: AbortSignal.timeout(300) }); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('隔离实例没起来');
}
async function main() {
  await ensureServer();
  // 1. 服务在线
  let about = null;
  try {
    const r = await j('/api/about');
    about = r.data;
    r.status === 200 && r.data.version ? ok('服务在线', 'v' + r.data.version) : bad('服务在线', 'status ' + r.status);
  } catch (e) {
    bad('服务在线', e.message);
    return done(); // 服务都没起，后面的项没有意义
  }

  // 2. 本地转换（基线样本）
  let imp = null;
  try {
    const r = await postJson('/api/import-html', { html: SAMPLE, name: '自检样本.html' });
    imp = r.data;
    if (r.status === 200 && imp.ok && imp.rpPath) {
      ok('本地转换', `${imp.rpName} / ${Math.round((imp.elapsedMs || 0) / 1000 * 10) / 10}s`);
    } else bad('本地转换', JSON.stringify(imp).slice(0, 160));
  } catch (e) { bad('本地转换', e.message); }

  const outDir = imp && imp.previewPath ? path.dirname(imp.previewPath) : null;

  // 3. 预览图生成
  if (imp && imp.previewPath) {
    try {
      const st = fs.statSync(imp.previewPath);
      st.size > 1000 ? ok('预览图', Math.round(st.size / 1024) + ' KB') : bad('预览图', '文件太小 ' + st.size);
    } catch (e) { bad('预览图', e.message); }
  } else bad('预览图', '没有 previewPath');

  // 4. 中文渲染：预览图里必须有足够的深色像素。
  //    字体找不到时整页只有背景色（#F5F6F7 亮度 246，不算深色），这里能抓出来。
  if (imp && imp.previewPath) {
    try {
      const img = decodePng(fs.readFileSync(imp.previewPath));
      const s = inkStats(img);
      const pct = (s.dark / s.total) * 100;
      if (s.dark > 2000 && pct > 0.2) {
        ok('中文渲染', `${img.w}x${img.h} 深色像素 ${s.dark}（${pct.toFixed(2)}%）`);
      } else {
        bad('中文渲染', `深色像素只有 ${s.dark}（${pct.toFixed(2)}%），疑似字体没渲染`);
      }
    } catch (e) { bad('中文渲染', e.message); }
  } else bad('中文渲染', '没有 previewPath');

  // 5-6. 结构快照接口（右栏靠它）
  if (outDir) {
    const dir = path.basename(outDir);
    for (const n of [dir, dir + '.html']) {
      try {
        const r = await j('/api/tree?name=' + encodeURIComponent(n));
        if (r.status === 200 && r.data.frames && r.data.frames[0] && r.data.frames[0].els.length > 0) {
          ok('结构重绘 ' + n, r.data.frames[0].els.length + ' 元件');
        } else bad('结构重绘 ' + n, 'frames 为空');
      } catch (e) { bad('结构重绘 ' + n, e.message); }
    }
  } else {
    bad('结构重绘', '基线样本没转成，拿不到产物目录');
  }

  // 7. rp 文件：文件头 + 体积（原有基线项）
  if (imp && imp.rpPath) {
    try {
      const b = fs.readFileSync(imp.rpPath);
      const sig = b.slice(0, 4).toString('hex');
      sig === 'acef0900' || sig === 'acef0b00'
        ? ok('rp 文件', sig + ' / ' + Math.round(b.length / 1024) + ' KB')
        : bad('rp 文件', '文件头 ' + sig + '（期望 acef0900 或 acef0b00）');
    } catch (e) { bad('rp 文件', e.message); }
  } else bad('rp 文件', '没有 rpPath');

  // 8. rp 完整性：rp 不是 zip（unzip 会报 End-of-central-directory），
  //    用仓库自带的 rp-read.mjs 真正解析一遍，比只看文件头强。
  if (imp && imp.rpPath) {
    try {
      const buf = fs.readFileSync(imp.rpPath);
      if (buf.length <= 8 * 1024) throw new Error('文件只有 ' + buf.length + ' B，小于 8KB');
      const mod = await import(pathToFileURL(path.join(ROOT, 'vendor/zee-rp/scripts/rp-read.mjs')).href);
      const rp = mod.readRp(buf);
      const problems = [];
      if (rp.version !== 9 && rp.version !== 11) problems.push('版本 ' + rp.version + '（期望 9 或 11）');
      if (rp.records.unparseable > 0) problems.push(rp.records.unparseable + ' 条记录解析失败');
      if (!rp.pages || rp.pages.length < 1) problems.push('没有页面');
      if (!rp.counts || !(rp.counts.widgets > 0)) problems.push('没有元件');
      if (rp.problems && rp.problems.length) problems.push(rp.problems.length + ' 个结构问题');
      if (problems.length) bad('rp 完整性', problems.join('；'));
      else ok('rp 完整性', `RP9 / ${buf.length} B / ${rp.records.total} 条记录 / ${rp.pages.length} 页 / ${rp.counts.widgets} 元件`);
    } catch (e) { bad('rp 完整性', e.message); }
  } else bad('rp 完整性', '没有 rpPath');

  // 9. 审计报告
  if (imp && imp.auditPath) {
    try {
      const a = JSON.parse(fs.readFileSync(imp.auditPath, 'utf8'));
      ok('审计报告', Object.keys(a).slice(0, 3).join(','));
    } catch (e) { bad('审计报告', e.message); }
  } else bad('审计报告', '没有 auditPath');

  // 10. 结构树帧数：frames 至少 1 帧，且所有帧的元件数加起来 > 0
  if (outDir) {
    try {
      const r = await j('/api/tree?name=' + encodeURIComponent(path.basename(outDir)));
      const frames = r.data.frames || [];
      const els = frames.reduce((n, f) => n + ((f.els || []).length), 0);
      frames.length >= 1 && els > 0
        ? ok('结构树帧数', frames.length + ' 帧 / ' + els + ' 元件')
        : bad('结构树帧数', `frames=${frames.length}，元件总数=${els}（期望至少 1 帧且元件 > 0）`);
    } catch (e) { bad('结构树帧数', e.message); }
  } else bad('结构树帧数', '没有产物目录');

  // 11. 视觉样本转换（渐变 + 内嵌图片 + 中文），一次转换供后面三项复用。
  //     用固定 jobId，方便「版本记录」验证同一任务转两次。
  const VIS_JOB = 'check-visual-' + Date.now().toString(36);
  let vis = null;
  try {
    const html = fs.readFileSync(VIS_FIXTURE, 'utf8');
    const r = await postJson('/api/import-html', { html, name: '视觉样本.html', jobId: VIS_JOB });
    vis = r.data;
    if (r.status === 200 && vis.ok && vis.rpPath && vis.previewPath) {
      ok('视觉样本转换', `${vis.rpName} / ${Math.round((vis.elapsedMs || 0) / 1000 * 10) / 10}s / ${vis.source?.images ?? '?'} 张图`);
    } else bad('视觉样本转换', JSON.stringify(vis).slice(0, 160));
  } catch (e) { bad('视觉样本转换', e.message); }

  // 12. 渐变：CSS linear-gradient 必须在 axvg 里落成 type=2 的渐变填充，而不是纯色 type=1
  if (vis && vis.ok && vis.previewPath) {
    try {
      const axvgPath = path.join(path.dirname(vis.previewPath), 'page_1.axvg.json');
      const axvg = JSON.parse(fs.readFileSync(axvgPath, 'utf8'));
      const g = findGradient(axvg);
      if (g) {
        ok('渐变填充', `type 2 / gradientType ${g.gradientType} / ${g.stops.length} 个色标 / ${g.stops.map(s => s.color).join('→')}`);
      } else {
        bad('渐变填充', '产物 axvg 里没有 type=2 的渐变填充（CSS 渐变可能退化成了纯色）');
      }
    } catch (e) { bad('渐变填充', e.message); }
  } else bad('渐变填充', '视觉样本没转成，拿不到 axvg');

  // 13. 贴图资源：结构树里「只有 imageKey、没有内嵌 b64」的图片必须能走 /api/asset 取回来
  if (vis && vis.ok && vis.previewPath) {
    try {
      const dirName = path.basename(path.dirname(vis.previewPath));
      const tr = await j('/api/tree?name=' + encodeURIComponent(dirName));
      const els = (tr.data.frames || []).flatMap(f => f.els || []);
      const imgs = els.filter(e => e.kind === 'image');
      const keyed = imgs.find(e => e.imageKey);
      if (!keyed) {
        bad('贴图资源', `结构树里 ${imgs.length} 张图全带 b64，没有可走 /api/asset 的 imageKey`);
      } else {
        const ar = await apiFetch(BASE + '/api/asset?k=' + encodeURIComponent(keyed.imageKey));
        const buf = Buffer.from(await ar.arrayBuffer());
        const isPng = buf.slice(0, 4).toString('hex') === '89504e47';
        const type = ar.headers.get('content-type') || '';
        if (ar.status === 200 && /image\/png/.test(type) && buf.length > 1000 && isPng) {
          ok('贴图资源', `${keyed.imageKey.slice(0, 12)}… / ${buf.length} B / ${type}`);
        } else {
          bad('贴图资源', `status ${ar.status}，${buf.length} B，content-type=${type || '(缺)'}${isPng ? '' : '，返回的不是 PNG'}`);
        }
      }
    } catch (e) { bad('贴图资源', e.message); }
  } else bad('贴图资源', '视觉样本没转成，拿不到结构树');

  // 14. 版本记录：同一任务连续转两次，产物要各自保留，历史要累加。
  //     （前端 versions[] 存在 localStorage，纯 HTTP 看不到；这里验服务端可观测的后果。）
  //     注意：/api/import-html 的 history.id 是服务端自己的 stamp，不是传入的 jobId，
  //     所以按「总数 + 同标题条数」判断累加，而不是按 jobId 找记录。
  if (vis && vis.ok && vis.rpPath) {
    try {
      const before = await j('/api/history?page=1&size=100000&q=' + encodeURIComponent('渐变与图片自检'));
      const title = '渐变与图片自检';
      const n0 = (before.data.items || []).filter(x => String(x.title || '').includes(title)).length;
      const total0 = Number(before.data.total || 0);
      const html = fs.readFileSync(VIS_FIXTURE, 'utf8');
      const r2 = await postJson('/api/import-html', { html, name: '视觉样本.html', jobId: VIS_JOB });
      const d2 = r2.data;
      const after = await j('/api/history?page=1&size=100000&q=' + encodeURIComponent('渐变与图片自检'));
      const n1 = (after.data.items || []).filter(x => String(x.title || '').includes(title)).length;
      const total1 = Number(after.data.total || 0);
      const problems = [];
      if (r2.status !== 200 || !d2.ok) problems.push('第二次转换失败：' + JSON.stringify(d2).slice(0, 100));
      if (d2.rpPath === vis.rpPath) problems.push('两次 rpPath 相同（旧产物被覆盖）');
      if (d2.rpName === vis.rpName) problems.push('两次 rpName 相同（版本没有区分）');
      if (total1 < total0 + 1) problems.push(`历史总数 ${total0} → ${total1}，没有增长`);
      if (n1 !== n0 + 1) problems.push(`同标题历史 ${n0} → ${n1}，没有 +1`);
      for (const p of [vis.rpPath, d2.rpPath]) {
        if (!p || !fs.existsSync(p)) problems.push('产物不存在：' + p);
        else if (fs.statSync(p).size <= 8 * 1024) problems.push('产物太小：' + p);
      }
      if (problems.length) bad('版本记录', problems.join('；'));
      else ok('版本记录', `历史 ${total0}→${total1} 条；${vis.rpName} 与 ${d2.rpName} 都在`);
    } catch (e) { bad('版本记录', e.message); }
  } else bad('版本记录', '视觉样本没转成，无法验证');

  // 15. 取消接口：不存在的任务 id 应该 4xx，而不是 500 崩栈
  try {
    const r = await j('/api/cancel', jsonPost({ id: 'check-不存在-' + Date.now() }));
    r.status >= 400 && r.status < 500 && r.data && r.data.ok === false
      ? ok('取消接口', 'status ' + r.status)
      : bad('取消接口', `status ${r.status}（期望 4xx），body=${JSON.stringify(r.data).slice(0, 80)}`);
  } catch (e) { bad('取消接口', e.message); }

  // 16. 进度接口：不存在的 id 不能崩（500）
  try {
    const r = await j('/api/progress?id=check-不存在-' + Date.now());
    const jsonOk = r.data && typeof r.data === 'object';
    r.status !== 500 && jsonOk
      ? ok('进度接口', 'status ' + r.status)
      : bad('进度接口', `status ${r.status}，body=${JSON.stringify(r.data).slice(0, 80)}（期望不崩）`);
  } catch (e) { bad('进度接口', e.message); }

  // 17. 错误路径：空 html 应该给出明确错误，而不是 500 崩栈
  try {
    const r = await j('/api/import-html', jsonPost({ html: '', name: 'empty.html' }));
    const msg = String((r.data && r.data.error) || '');
    r.status === 400 && msg
      ? ok('空 HTML 拒绝', 'status 400 / ' + msg.slice(0, 30))
      : bad('空 HTML 拒绝', `status ${r.status}，error=${msg || '(无)'}（期望 400 + 明确错误）`);
  } catch (e) { bad('空 HTML 拒绝', e.message); }

  // 18. 大文件保护：readBody 有 8MB 上限，超过要快速拒绝且服务不倒
  try {
    const big = 'x'.repeat(8.5 * 1024 * 1024);
    const t0 = Date.now();
    const r = await apiFetch(BASE + '/api/import-html', {
      ...jsonPost({ html: big, name: 'big.html' }),
      signal: AbortSignal.timeout(30000),
    });
    const t = await r.text();
    const ms = Date.now() - t0;
    const refused = r.status >= 400 && /too large|太大|limit|8\s*MB/i.test(t);
    const alive = (await j('/api/about')).status === 200;
    if (refused && ms < 10000 && alive) {
      ok('大文件保护', `HTTP ${r.status} 拒绝 / ${ms}ms${r.status >= 500 ? '（状态码是 5xx，建议改成 4xx）' : ''}`);
    } else {
      bad('大文件保护', `status ${r.status} / ${ms}ms / 服务在线=${alive} / body=${t.slice(0, 60)}`);
    }
  } catch (e) { bad('大文件保护', e.message); }

  // 19-20. 静态资源缓存头：历史上被浏览器缓存坑过三次，必须 no-store
  for (const f of ['/', '/static/app.js']) {
    const name = '缓存头 ' + f;
    try {
      const r = await apiFetch(BASE + f);
      const cc = r.headers.get('cache-control') || '';
      await r.text(); // 释放连接
      /no-store/i.test(cc) ? ok(name, cc) : bad(name, `Cache-Control=${cc || '(缺)'}（期望 no-store）`);
    } catch (e) { bad(name, e.message); }
  }

  // 21. 路径穿越：/api/preview?name=../config.json 必须被拒，不能把配置吐出来
  try {
    const r = await apiFetch(BASE + '/api/preview?name=' + encodeURIComponent('../config.json'));
    const t = await r.text();
    const rejected = r.status >= 400 && r.status < 500;
    const leaked = /sk-[a-z0-9]{10,}|apiKey/i.test(t);
    if (rejected && !leaked) ok('路径穿越', 'status ' + r.status + ' 被拒');
    else bad('路径穿越', `status ${r.status}${leaked ? '，响应里疑似包含配置' : ''}`);
  } catch (e) { bad('路径穿越', e.message); }

  // 22. AI 未配置时的保护：空需求必须 400；无 Key 时 callAI 有明确守卫而不是挂住。
  //     当前配置里有 Key，所以无 Key 分支只能静态校验（不能为了测它去改用户配置）。
  try {
    const cfg = (await j('/api/config')).data || {};
    const r = await j('/api/generate', jsonPost({ prompt: '' }));
    const emptyOk = r.status === 400 && String((r.data && r.data.error) || '').includes('请先写需求');
    const src = fs.readFileSync(SERVER_SRC, 'utf8');
    // 多套模型后 Key 来自 activeModel()，守卫从 !cfg.apiKey 变成 !am.key，两种都认
    const guard = /if\s*\(\s*!(?:cfg\.apiKey|am\.key)\s*\)\s*throw new Error\(\s*['"]还没配置 API Key/.test(src);
    if (emptyOk && guard) {
      ok('AI 未配置保护', (cfg.hasKey ? '当前有 Key；' : '当前无 Key；') + '空需求 400 + 无 Key 守卫存在');
    } else {
      bad('AI 未配置保护', `空需求 ${r.status}${emptyOk ? '' : '（期望 400）'}；无 Key 守卫 ${guard ? '存在' : '缺失'}`);
    }
  } catch (e) { bad('AI 未配置保护', e.message); }

  // 23. Windows 可移植性静态检查：server.mjs 里不能有 POSIX 专用写法
  try {
    const src = fs.readFileSync(SERVER_SRC, 'utf8');
    const patterns = [
      { re: /\.split\(['"]\/['"]\)/, why: "split('/') 硬编码 POSIX 分隔符" },
      { re: /process\.kill\(-/, why: 'process.kill(-pid) 是 POSIX 进程组写法' },
      { re: /exec\(['"]open/, why: "exec('open …') 是 macOS 专用" },
      { re: /['"]\/bin\/ps['"]/, why: '/bin/ps 只在 POSIX 存在' },
      { re: /\.startsWith\(['"]\/['"]\)/, why: "startsWith('/') 把绝对路径写死成 POSIX" },
    ];
    const hits = patterns.filter(p => p.re.test(src)).map(p => p.why);
    hits.length === 0
      ? ok('Windows 可移植性', '5 类 POSIX 写法都没有')
      : bad('Windows 可移植性', hits.join('；'));
  } catch (e) { bad('Windows 可移植性', e.message); }

  // 24. 历史接口
  try {
    const r = await j('/api/history?page=1&size=5');
    r.status === 200 && Array.isArray(r.data.items) ? ok('历史接口', r.data.total + ' 条') : bad('历史接口', 'status ' + r.status);
  } catch (e) { bad('历史接口', e.message); }

  // 25. 配置接口带 outDir
  try {
    const r = await j('/api/config');
    r.data && r.data.outDir ? ok('配置接口', r.data.outDir) : bad('配置接口', '缺 outDir');
  } catch (e) { bad('配置接口', e.message); }

  // 26-27. 前端静态资源
  for (const f of ['/', '/static/app.js']) {
    try {
      const r = await apiFetch(BASE + f);
      const t = await r.text();
      r.status === 200 && t.length > 1000 ? ok('静态 ' + f, t.length + ' B') : bad('静态 ' + f, 'status ' + r.status);
    } catch (e) { bad('静态 ' + f, e.message); }
  }

  // 28. 迁移接口参数校验：相对路径必须在任何读写之前被拒（不触发真实搬移）。
  try {
    const r = await j('/api/outdir', jsonPost({ dir: 'relative/path' }));
    r.status === 400 && r.data && r.data.error
      ? ok('迁移参数校验', '相对路径被拒：' + r.data.error)
      : bad('迁移参数校验', `status ${r.status}，期望 400 + error；实际 ${JSON.stringify(r.data).slice(0, 100)}`);
  } catch (e) { bad('迁移参数校验', e.message); }

  // 29. 产物目录迁移：在隔离实例上搬出再搬回，验证零丢失。
  //     放在最后：它自建临时目录与临时服务，不碰 7788 的生产产物目录。
  await checkOutdirMigration();

  done();
}

/** 等一会儿 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 找空闲端口：listen(0) 拿到系统分配的端口后立刻关掉 */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

/** 递归列出目录下所有文件的相对路径（排序），路径统一用 / */
function listTree(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      if (fs.statSync(p).isDirectory()) walk(p, r);
      else out.push(r);
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}

/** 目录内容快照：路径=内容，用来判断往返后是否零丢失 */
function snapshotTree(dir) {
  return listTree(dir).map((r) => r + '=' + fs.readFileSync(path.join(dir, r), 'utf8')).join('|');
}

/**
 * 产物目录迁移检查（隔离实例，不碰 7788 的生产产物目录）。
 *
 * 为什么不在线上服务跑：生产产物目录有 1200+ 条目、3GB；/api/outdir 会把它整个搬走，
 * 实测在真实规模上调用还会把服务卡死（主线程阻塞在 readdir 的 opendir 上）。
 * 所以这里复制一份服务端代码到临时目录，用 PROTO_OUT 指向自建的小产物目录，
 * 在随机端口上跑一遍「搬出 → 搬回」，验证零丢失。
 *
 * 本项检查的是代码行为：如果 html-* 结构目录搬不走（例如 renameSync 没 import，
 * ReferenceError 被 catch 吞掉），这里必须失败，不能因为「散文件搬走了」就算通过。
 */
async function checkOutdirMigration() {
  const NAME = '产物目录迁移';
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'check-iso-'));
  const srv = path.join(iso, 'srv');
  const out1 = path.join(iso, 'out1');
  const out2 = path.join(iso, 'out2');
  let child = null;
  try {
    // 复制服务端最小运行集（不含 226MB 的 build/，也不带生产产物）
    fs.mkdirSync(srv, { recursive: true });
    for (const f of ['server.mjs', 'scene-snapshot.mjs', 'platform.mjs', 'rp1parse.mjs', 'i18n-server.mjs', 'usage.mjs']) {
      fs.copyFileSync(path.join(ROOT, f), path.join(srv, f));
    }
    for (const d of ['public', 'prompt', 'vendor', 'checkup', 'lib']) {
      fs.cpSync(path.join(ROOT, d), path.join(srv, d), { recursive: true, filter: (src) => !path.relative(path.join(ROOT, 'checkup'), src).split(path.sep).includes('tests') });
    }
    // 不把真实 Key 带进临时目录。
    // config.json 由用户首次保存设置时才生成，开发实例里可能根本没有 —— 读不到就用空配置，
    // 不能让整条检查因为「没有配置文件」而失败（那是环境差异，不是产品缺陷）。
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch { cfg = {}; }
    cfg.apiKey = '';
    cfg.outDir = out1;
    fs.writeFileSync(path.join(srv, 'config.json'), JSON.stringify(cfg, null, 2));

    // 样本：2 个结构目录（含子文件）+ 3 个散文件 + 不该搬的 assets/png
    const sample = {
      'html-aaaa1111/page_1.spec.json': '{"page":1}',
      'html-bbbb2222/states/s.json': '{"s":1}',
      '样本A.rp': 'rp-a',
      'a.html': '<html>a</html>',
      'audit-report.json': '{"ok":true}',
      'assets/html-img-1234567890ab.png': 'png',
      'keep-me.png': 'keep',
    };
    for (const [rel, text] of Object.entries(sample)) {
      const p = path.join(out1, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    }
    const before = snapshotTree(out1);
    const movable = ['a.html', 'audit-report.json', 'html-aaaa1111/page_1.spec.json', 'html-bbbb2222/states/s.json', '样本A.rp'];

    // 启动隔离实例
    const port = await freePort();
    const errBuf = [];
    child = spawn(process.execPath, [path.join(srv, 'server.mjs')], {
      cwd: srv,
      env: { ...process.env, PROTO_OUT: out1, PROTO_DATA: path.join(iso, 'data'), PROTO_API_TOKEN: 'check-tok', PORT: String(port), PROTO_USAGE_TEST: '1', PROTO_USAGE_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', () => {});
    child.stderr.on('data', (b) => errBuf.push(String(b)));
    let up = false;
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null) break;
      try {
        const r = await apiFetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(300) });
        if (r.ok) { up = true; break; }
      } catch { /* 还没起来 */ }
      await sleep(100);
    }
    if (!up) throw new Error('隔离实例没起来：' + errBuf.join('').slice(0, 200));

    const api = async (p, opts) => {
      const r = await apiFetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { ...(opts && opts.headers || {}), 'X-Caiye-Token': 'check-tok' }, signal: AbortSignal.timeout(20000) });
      return { status: r.status, data: JSON.parse(await r.text()) };
    };
    const problems = [];

    // 搬出
    const r1 = await api('/api/outdir', jsonPost({ dir: out2 }));
    if (!r1.data || r1.data.ok !== true) problems.push('搬出接口失败：' + JSON.stringify(r1.data).slice(0, 120));
    const movedFiles = listTree(out2);
    for (const f of movable) if (!movedFiles.includes(f)) problems.push('搬出后临时目录缺 ' + f);
    const leftFiles = listTree(out1);
    if (!leftFiles.includes('assets/html-img-1234567890ab.png')) problems.push('assets 被误搬走了（不该搬）');
    if (!leftFiles.includes('keep-me.png')) problems.push('keep-me.png 被误搬走了（不该搬）');
    if (r1.data && r1.data.moved !== 5) problems.push(`moved=${r1.data.moved}，期望 5（2 目录 + 3 文件）`);
    if (r1.data && r1.data.skipped) problems.push('搬出时有 ' + r1.data.skipped + ' 项被跳过（目录没搬走）');

    // 搬回
    const r2 = await api('/api/outdir', jsonPost({ dir: out1 }));
    if (!r2.data || r2.data.ok !== true) problems.push('搬回接口失败：' + JSON.stringify(r2.data).slice(0, 120));
    if (snapshotTree(out1) !== before) problems.push('搬回后与搬家前不一致（有丢失）');
    if (listTree(out2).length) problems.push('搬回后临时目录还剩 ' + listTree(out2).length + ' 项');

    problems.length ? bad(NAME, problems.join('；')) : ok(NAME, `${before.split('|').length} 个文件往返一致 / 隔离实例`);
  } catch (e) {
    bad(NAME, e.message);
  } finally {
    try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch { /* 已退出 */ }
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch { /* 清理失败不掩盖结果 */ }
  }
}

function done() {
  cleanupIso();
  const pass = results.filter(r => r.ok).length;
  const fail = results.length - pass;
  console.log('');
  for (const r of results) {
    console.log(`  ${r.ok ? ' OK ' : 'FAIL'}  ${r.name.padEnd(24)} ${r.detail || ''}`);
  }
  console.log(`\n  ${pass} 通过 / ${fail} 失败 / 共 ${results.length} 项\n`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });

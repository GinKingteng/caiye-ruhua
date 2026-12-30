#!/usr/bin/env node
/**
 * 度量探针：把一个 HTML 转出来，然后按固定口径算出可比较的数字。
 *
 * 存在的意义：没有数字就没有「优化」，只有「感觉好点了」。
 * 每轮迭代前后都跑这个，把结果存到 tests/baseline/<版本>.json，就能看出是进还是退。
 *
 * 用法：
 *   PORT=7799 node scripts/audit-metrics.mjs tests/fixtures/powergrid.html   # 单个样本（端口用 PORT 环境变量，默认 7788）
 *   PORT=7799 node scripts/audit-metrics.mjs tests/fixtures/*.html           # 按位置参数批量（旧用法，保持不变）
 *   node scripts/audit-metrics.mjs --all                     # 跑 fixtures 下全部 .html（旧用法，保持不变）
 *   node scripts/audit-metrics.mjs --all --static            # 不启浏览器，用静态文本抽取（降级口径，数字不可与 dom 口径混比）
 *
 *   # ↓ 固定样本集 + 与上一份 baseline 比退化（新用法；默认行为不带 --prev 时不变）
 *   node scripts/audit-metrics.mjs --manifest tests/baseline/manifest.json
 *   node scripts/audit-metrics.mjs --manifest tests/baseline/manifest.json --prev tests/baseline/<上一份>.json
 *   node scripts/audit-metrics.mjs --manifest tests/baseline/manifest.json --prev <上一份>.json --out /tmp/audit.json
 *   node scripts/audit-metrics.mjs --help
 *
 *   --manifest <path>  按清单 fixtures 列表跑（样本集不再靠位置参数浮动）；结果 JSON 里带 manifest 指纹。
 *   --prev <path>      读上一份 baseline（本脚本写出的 {stamp,total,warnings,results} 结构），对「每个可量化指标」
 *                      做退化判断（方向 + 容差，见下方 GATES 表），退化即 exit 1。
 *                      指标缺失 / null / unknown / not-run 一律记为「未验证」，不算 PASS，整体也不能判通过。
 *                      样本集指纹不同（或旧 baseline 文件名集合对不上）时总量指标不可比，同样记未验证。
 *   --out <path>       把结果 JSON 写到指定路径（默认仍写 tests/baseline/<stamp>.json）。
 *   --verbose          打印逐样本门禁的全部行（默认只打印非 PASS 明细）。
 *   结果 JSON 在默认 4 个键之外，会按需带 manifest / prev / gates 三个键（带 --prev 时写 prev 与 gates）。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 口径说明书（每个指标一句话，照着这段能复现出同样的数字）
 * ═══════════════════════════════════════════════════════════════════════
 * 【数据源】产物侧一律读产物目录下的 page_*.spec.json（每页一个），不是 /api/tree。
 *   原因：/api/tree 是「单页结构预览」接口，它固定读 page_1.spec.json ——
 *   拿它当「产物全部页面」，会把一个 6 页的产物量成 1 页（度量跟着接口一起错）。
 *
 * M2 原生元件率
 *   = (总元件数 − 贴图元件数 − 整页背景截图数) / 总元件数，跨全部产物页累加。
 *   贴图元件 = 带图片的元件（不可编辑）；整页背景截图（覆盖 ≥90% 画布的图）算保底手段，不计损失。
 *
 * M3 内容贴图面积
 *   = 内容贴图的矩形【并集】面积 / 页面可视面积，按页分别求并集后累加。
 *   · 并集：y 扫描线切带 + 每条带内 x 区间合并，多块贴图重叠的区域只算一次
 *     （旧版把外接矩形直接相加，powergrid 因此算出 122% —— 那是错的，不是页面有两倍面积）。
 *   · 先裁到画布 [0, 0, frameW, frameH]：画布外的贴图在页面上看不见、也点不到，不算面积。
 *   · 「内容」= 解码后图像内部还有东西的贴图；纯色底板见 M3b。
 *
 * M3b 底板贴图面积
 *   = 纯色底板贴图的矩形并集面积 / 页面可视面积。
 *   判定：解码 PNG，取图像内部区域（四周各裁掉短边的 12%，避开圆角/描边），
 *   若主色像素占比 ≥99.5% 且杂色像素 <40 个，判为「纯色底板」= 图里没有任何内容，
 *   只是把一块白底圆角卡片/面板/纯色按钮栅格化了。它不算内容损失（不计入 M3），
 *   但仍然是「不可编辑」，所以单列出来盯。判不准时一律按内容算（宁可高估损失，不藏缺陷）。
 *
 * M4 文字还原率
 *   = 源页【渲染后可见】的文字，按字符加权，在产物文字里被还原的比例。
 *   分母：本地 Chrome 打开源 HTML，遍历元素收集可见文本节点
 *     （checkVisibility 判隐藏，display:none 的隐藏视图/弹层不进分母；
 *      <select> 只算选中项，<input> 算 placeholder / value）；
 *   产物：第 1 页里所有元件的 text（含 rect —— 按钮上的字也是字，不只 kind=text）。
 *     只跟第 1 页对齐，不拿全部页一起去比 —— 否则多页产物会白捡别的页的字，把丢字掩盖掉；
 *   匹配：两边都归一化（NFKC 全半角、去空白、去标点符号、小写；日期/时间先换成占位符，
 *     因为页面上常有实时时钟，源页与产物差几秒，不归一会被误判成没还原），把源文本切成 2-gram，
 *     算有多少 2-gram 出现在产物全文里（容忍换行/加空格/长句被拆开），覆盖率 ≥80% 记该条还原，
 *     最后按字数加权平均。纯符号/emoji 行不算文字。
 *
 * M5 多页识别率
 *   = 产物页数 / 标注的真实视图数。
 *   分子 = 产物目录里 page_*.spec.json 的个数（产物真有这么多页）；
 *   分母 = tests/fixtures/<name>.expect.json 的 pages —— 人看过源码后写的真值。
 *   脚本同时用浏览器从 DOM 自动数一遍导航项（[data-page] 等）与视图容器（section.page 等），
 *   跟标注对不上就打警告「标注可能过期」，防止标注写死后跟源码脱钩。
 *   注意：产物根目录的 01-preview.png 只是一张首页预览图，不代表产物只有一页，别拿它当页数。
 *
 * M6 跳转
 *   = 产物里带 link 的元件数（本轮只报个数，跟标注的 navItems 一起看）。
 * ═══════════════════════════════════════════════════════════════════════
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { basename, dirname, join, resolve, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { loadManifest, loadPrev, computeGates, printGates } from './fidelity/gates.mjs';
import {
  measureM7b, summarizeM7b, evaluateM7bGate, m7bGateDetail, m7bThresholdPct, M7B_PREV_TOL_PCT,
} from './fidelity/m7b.mjs';

const PORT = process.env.PORT || 7788;
const BASE = `http://127.0.0.1:${PORT}`;

// 本地服务带会话令牌：从首页注入拿 window.__CAIYE_TOKEN，所有请求自动带 X-Caiye-Token（/cookie）。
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
const ROOT = resolve(import.meta.dirname, '..');

const ARGS = process.argv.slice(2);
const STATIC_TEXT = ARGS.includes('--static');       // 强制走降级文本口径

// 取 `--flag value` 或 `--flag=value` 的值；没有则返回 null。
function flagValue(name) {
  const i = ARGS.indexOf(name);
  if (i >= 0 && ARGS[i + 1] && !ARGS[i + 1].startsWith('-')) return ARGS[i + 1];
  const eq = ARGS.find(a => a.startsWith(name + '='));
  return eq ? eq.slice(name.length + 1) : null;
}
const VALUE_FLAGS = new Set(['--manifest', '--prev', '--out']);
const MANIFEST_ARG = flagValue('--manifest');
const PREV_ARG = flagValue('--prev');
const OUT_ARG = flagValue('--out');
const SHOW_HELP = ARGS.includes('--help') || ARGS.includes('-h');
const VERBOSE = ARGS.includes('--verbose');
const M7B = ARGS.includes('--m7b') || ARGS.includes('--axure-render');   // 真实 Axure 官方渲染（可选；不带时旧行为不变）

const USAGE = [
  '用法：',
  '  PORT=<端口> node scripts/audit-metrics.mjs <fixture.html> ...      # 旧用法：位置参数逐个跑',
  '  node scripts/audit-metrics.mjs --all [--static]                    # 旧用法：跑 tests/fixtures 下全部 .html',
  '  node scripts/audit-metrics.mjs --manifest tests/baseline/manifest.json [--prev <上一份.json>] [--out <结果.json>] [--verbose]',
  '  node scripts/audit-metrics.mjs --help',
  '',
  '  --manifest <path>   按清单 fixtures 固定样本集（样本数不再浮动）；结果 JSON 带 manifest 指纹。',
  '  --prev <path>       读上一份 baseline（{stamp,total,warnings,results} 结构），逐指标按 GATES（方向+容差）判退化：',
  '                      任何一项退化 → exit 1；指标缺失/null/unknown/not-run → 「未验证」，不算 PASS，整体也不能通过。',
  '  --out <path>        结果 JSON 写到指定路径（默认 tests/baseline/<stamp>.json）。',
  '  --verbose           打印逐样本门禁的全部行（默认只打印非 PASS 明细）。',
  '  --m7b, --axure-render  同时评估 M7b（真实 Axure 官方渲染）：每个样本转换出的 .rp → axure-official-preview',
  '                      官方 HTML + Chrome 1280×900 首屏，并用 capture-ref 的源页首屏图按 3×3 块 RGB 均值差',
  '                      计算 m7b.mean（越低越好；与 M7a 的 Pillow 离线代理是两把尺）。',
  '                      每个样本写 m7b:{status:completed|not-run|failed, mean, worstBlock, pages, ...}；',
  '                      无 Axure / 导出失败 → not-run/failed（整体不能是 pass）。绝对阈值 M7B_GATE_PCT 默认 3%；',
  '                      --prev 时按 +0.5pp 容差比对退化（gates 里为 avgM7bMean / m7b.mean；任一侧 not-run 或缺失 → 未验证）。',
  '                      不带此开关不调用官方渲染，旧的 --manifest --prev 门禁结果不变。',
  '',
  '  不带 --prev 时默认行为与原脚本一致（仍只有旧的 M7>阈值 硬门禁）；--prev 是增量门禁，不替换它。',
].join('\n');

const warnings = [];

function warn(msg) {
  if (!warnings.includes(msg)) warnings.push(msg);
}

function listFixtures() {
  const dir = join(ROOT, 'tests', 'fixtures');
  return readdirSync(dir).filter(f => f.endsWith('.html')).map(f => join(dir, f));
}

function areaOf(e) {
  const w = Math.max(0, Number(e.w) || 0);
  const h = Math.max(0, Number(e.h) || 0);
  return w * h;
}

async function convert(file, attempt = 1) {
  const html = readFileSync(file, 'utf8');
  const t0 = Date.now();
  let res;
  try {
    res = await apiFetch(BASE + '/api/import-html', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ html, name: basename(file) }),
      // 转换最慢的一次 35s；给 3 分钟上限，免得服务僵死时把整个度量挂住
      signal: AbortSignal.timeout(180000),
    });
  } catch (e) {
    // 服务正在重启的瞬间连接会被拒，等几秒重试（本机服务，最多 3 次）
    if (attempt < 3) {
      warn(`转换请求失败（${e.message}），4s 后重试（第 ${attempt}/2 次重试）`);
      await new Promise(r => setTimeout(r, 4000));
      return convert(file, attempt + 1);
    }
    return { ok: false, error: `转换接口请求失败：${e.message}` };
  }
  const d = await res.json();
  if (!d.ok) return { ok: false, error: d.error || '转换失败' };
  return { ok: true, data: d, wallMs: Date.now() - t0, html };
}

// ───────────────────────────────────────────────────────────────
// 一、PNG 解码（只为判断「这张图里到底有没有内容」）
//     截图管线固定产出 8bit、非隔行 PNG；解不了就当内容图，不猜。
// ───────────────────────────────────────────────────────────────

/** 纯 JS 解 PNG → {w,h,data(RGBA)}；不支持的一律返回 null */
function decodePng(buf) {
  if (!buf || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let pos = 8;
  let ihdr = null;
  let plte = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) break;
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      ihdr = {
        w: data.readUInt32BE(0),
        h: data.readUInt32BE(4),
        depth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'PLTE') plte = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!ihdr || !idat.length) return null;
  if (ihdr.depth !== 8 || ihdr.interlace !== 0) return null;   // 16bit / Adam7 少见，不硬解
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ihdr.colorType];
  if (!channels) return null;
  if (ihdr.colorType === 3 && !plte) return null;

  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const stride = ihdr.w * channels;
  if (raw.length < ihdr.h * (stride + 1)) return null;

  const out = Buffer.alloc(stride * ihdr.h);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < ihdr.h; y++) {
    const base = y * (stride + 1);
    const filter = raw[base];
    const line = raw.subarray(base + 1, base + 1 + stride);
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      } else if (filter !== 0) return null;
      cur[x] = v & 0xff;
    }
    prev = cur;
  }

  // 统一成 RGBA，方便后面统计颜色
  const px = Buffer.alloc(ihdr.w * ihdr.h * 4);
  for (let i = 0, n = ihdr.w * ihdr.h; i < n; i++) {
    let r, g, b, a = 255;
    const o = i * channels;
    if (ihdr.colorType === 0) { r = g = b = out[o]; }
    else if (ihdr.colorType === 4) { r = g = b = out[o]; a = out[o + 1]; }
    else if (ihdr.colorType === 2) { r = out[o]; g = out[o + 1]; b = out[o + 2]; }
    else if (ihdr.colorType === 6) { r = out[o]; g = out[o + 1]; b = out[o + 2]; a = out[o + 3]; }
    else { const k = out[o] * 3; r = plte[k]; g = plte[k + 1]; b = plte[k + 2]; }
    px[i * 4] = r; px[i * 4 + 1] = g; px[i * 4 + 2] = b; px[i * 4 + 3] = a;
  }
  return { w: ihdr.w, h: ihdr.h, data: px };
}

/**
 * 判「这张贴图里有没有内容」。
 *   内部区域 = 四周各裁掉 shortSide*12%（躲开圆角弧线与描边，它们不是内容）；
 *   主色占比 ≥99.5% 且杂色像素 <40 → plate（纯色底板）；否则 content。
 * 返回 {kind, purity, topShare, colors, w, h}
 */
function analyseImage(buf) {
  const img = decodePng(buf);
  if (!img) return { kind: 'unknown', reason: '解不动 PNG（非 PNG / 隔行 / 16bit）' };
  const { w, h, data } = img;

  const total = w * h;
  const margin = Math.max(2, Math.round(Math.min(w, h) * 0.12));
  const x0 = margin;
  const y0 = margin;
  const x1 = w - margin;
  const y1 = h - margin;

  const counts = new Map();       // 颜色 → 内部出现次数（仅不透明像素）
  const allCounts = new Map();    // 整图主色（判底色用）
  let opaque = 0;
  let innerOpaque = 0;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * w + x) * 4;
      const a = data[o + 3];
      if (a <= 8) continue;              // 透明像素（圆角切掉的角）不算颜色
      const key = (a << 24) | (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
      counts.set(key, (counts.get(key) || 0) + 1);
      innerOpaque++;
    }
  }
  // 整图也扫一遍，取真正的底色（内部万一全透明，还得靠整图判断）
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const a = data[o + 3];
    if (a <= 8) continue;
    const key = (a << 24) | (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
    allCounts.set(key, (allCounts.get(key) || 0) + 1);
    opaque++;
  }

  if (!opaque) return { kind: 'plate', purity: 1, topShare: 1, colors: 0, w, h, reason: '整图透明' };
  if (!innerOpaque) return { kind: 'plate', purity: 1, topShare: 1, colors: allCounts.size, w, h, reason: '内部全透明' };

  let topKey = 0;
  let topInner = 0;
  for (const [k, n] of counts) if (n > topInner) { topInner = n; topKey = k; }
  let topAll = 0;
  for (const n of allCounts.values()) if (n > topAll) topAll = n;

  const purity = innerOpaque ? topInner / innerOpaque : 1;
  const noisy = innerOpaque - topInner;
  const plate = purity >= 0.995 && noisy < 40;
  return {
    kind: plate ? 'plate' : 'content',
    purity: +purity.toFixed(4),
    topShare: +(topAll / opaque).toFixed(4),
    colors: allCounts.size,
    w, h,
  };
}

// ───────────────────────────────────────────────────────────────
// 二、矩形并集面积（M3 的核心：重叠只算一次）
// ───────────────────────────────────────────────────────────────

function clipTo(rect, clip) {
  const x = Math.max(rect.x, clip.x);
  const y = Math.max(rect.y, clip.y);
  const x2 = Math.min(rect.x + rect.w, clip.x + clip.w);
  const y2 = Math.min(rect.y + rect.h, clip.y + clip.h);
  return { x, y, w: x2 - x, h: y2 - y };
}

/** 扫描线并集：按 y 切带，每条带内把 x 区间合并后累加 */
function unionArea(rects, clip) {
  const list = rects.map(r => clipTo(r, clip)).filter(r => r.w > 0 && r.h > 0);
  if (!list.length) return 0;
  const ys = [...new Set(list.flatMap(r => [r.y, r.y + r.h]))].sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i < ys.length - 1; i++) {
    const yTop = ys[i];
    const yBot = ys[i + 1];
    if (yBot <= yTop) continue;
    const spans = list
      .filter(r => r.y <= yTop && r.y + r.h >= yBot)
      .map(r => [r.x, r.x + r.w])
      .sort((a, b) => a[0] - b[0]);
    if (!spans.length) continue;
    let width = 0;
    let curStart = spans[0][0];
    let curEnd = spans[0][1];
    for (let k = 1; k < spans.length; k++) {
      const [s, e] = spans[k];
      if (s <= curEnd) curEnd = Math.max(curEnd, e);
      else { width += curEnd - curStart; curStart = s; curEnd = e; }
    }
    width += curEnd - curStart;
    area += width * (yBot - yTop);
  }
  return area;
}

// ───────────────────────────────────────────────────────────────
// 三、文本归一化与 2-gram 模糊匹配（M4 的核心）
// ───────────────────────────────────────────────────────────────

/** NFKC（全半角统一）+ 去空白 + 去标点符号（emoji 也在这里被去掉）+ 小写 */
function normalizeText(s) {
  return String(s == null ? '' : s)
    .normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u2028\u2029]/g, '')
    // 日期/时间先归一成占位符：页面上常有实时时钟（如 powergrid 的「2026-12-08 22:44:14」），
    // 源页渲染和产物转换差几秒，不归一的话同一行字会被判成没还原（数字每跑一次抖一次）。
    .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, 'dt')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, 'tm')
    .replace(/[\s\u00a0\u3000]+/g, '')
    .replace(/[\p{P}\p{S}]/gu, '')
    .toLowerCase();
}

function bigramsOf(s) {
  const chars = Array.from(s);
  const out = new Set();
  for (let i = 0; i < chars.length - 1; i++) out.add(chars[i] + chars[i + 1]);
  return out;
}

/** 产物侧索引：所有元件 text 的 2-gram 并集 + 拼好的全文（给 1 字词用） */
function buildProductIndex(texts) {
  const grams = new Set();
  const normed = texts.map(normalizeText).filter(Boolean);
  for (const t of normed) for (const g of bigramsOf(t)) grams.add(g);
  return { grams, joined: normed.join('\n') };
}

/** 一条源文本被还原了多少（0~1） */
function coverageOf(unitNorm, index) {
  const chars = Array.from(unitNorm);
  if (chars.length < 2) return index.joined.includes(unitNorm) ? 1 : 0;
  const gs = bigramsOf(unitNorm);
  let hit = 0;
  for (const g of gs) if (index.grams.has(g)) hit++;
  return gs.size ? hit / gs.size : 1;
}

// ───────────────────────────────────────────────────────────────
// 四、源页「渲染后可见」文本（M4 的分母）
// ───────────────────────────────────────────────────────────────

/** 在页面里跑的探针：收集可见文本单元 + 自动数导航项/视图容器 */
const DOM_PROBE_JS = `(() => {
  const units = [];
  const skip = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','HEAD','OPTION','IFRAME','CANVAS','META','LINK']);
  const push = (t) => {
    const s = String(t == null ? '' : t).replace(/\\s+/g, ' ').trim();
    if (s) units.push(s);
  };
  const visible = (el) => {
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    for (let p = el; p && p.nodeType === 1; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    }
    return true;
  };
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        const p = child.parentElement;
        if (p && skip.has(p.tagName)) continue;
        push(child.nodeValue);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName;
      if (skip.has(tag)) continue;
      if (!visible(child)) continue;
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        const ph = child.getAttribute('placeholder');
        if (ph) push(ph);
        const type = String(child.type || '').toLowerCase();
        if (tag === 'TEXTAREA') { if (child.value) push(child.value); }
        else if (child.value && (type === 'submit' || type === 'button' || type === 'reset')) push(child.value);
        continue;
      }
      if (tag === 'SELECT') {
        const sel = child.selectedOptions && child.selectedOptions[0];
        if (sel) push(sel.textContent);
        continue;
      }
      walk(child);
    }
  };
  walk(document.body);
  return {
    units,
    // 自动数一遍视图：多页页面通常这么写导航
    navItems: document.querySelectorAll('[data-page],[data-view],[data-tab]').length,
    views: document.querySelectorAll('section.page,[id^="page-"],.page').length,
    navLinks: document.querySelectorAll('nav a,.menu a,.sidebar a,[role="navigation"] a').length,
    title: document.title,
  };
})()`;

let browserHandle = null;

/** 惰性起一个 headless Chrome；失败返回 null（转静态口径） */
async function getBrowser() {
  if (STATIC_TEXT) return null;
  if (browserHandle) return browserHandle;
  const bundled = '/Applications/裁页入画.app/Contents/Resources/chrome/chrome-headless-shell-mac-arm64/chrome-headless-shell';
  if (!process.env.CHROME_BIN && existsSync(bundled)) process.env.CHROME_BIN = bundled;
  try {
    const mod = await import(pathToFileURL(join(ROOT, 'vendor', 'zee-rp', 'studio', 'cdp.mjs')).href);
    browserHandle = await mod.launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
    return browserHandle;
  } catch (e) {
    warn(`起不了无头 Chrome（${e.message}），M4 降级为静态口径，数字不可与 dom 口径混比`);
    return null;
  }
}

async function domVisibleText(absFile) {
  const browser = await getBrowser();
  if (!browser) return null;
  const page = await browser.openPage('about:blank');
  try {
    await page.navigate(pathToFileURL(absFile).href);
    await page.waitForFunction('document.readyState === "complete"', 8000).catch(() => {});
    await new Promise(r => setTimeout(r, 300));       // 让脚本把默认选中项/隐藏层摆好
    return await page.evaluate(DOM_PROBE_JS);
  } finally {
    await page.close().catch(() => {});
  }
}

/** 降级：从 HTML 源码里抽「大概率可见」的文字（无法识别 display:none，只是兜底） */
function staticTextUnits(html) {
  let s = html
    .replace(/<!doctype[^>]*>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')          // 标题/元信息不是正文
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<template[\s\S]*?<\/template>/gi, ' ');
  // select 只保留选中项
  s = s.replace(/<select[\s\S]*?<\/select>/gi, block => {
    const sel = block.match(/<option[^>]*\bselected[^>]*>([\s\S]*?)<\/option>/i);
    return sel ? sel[1] : ' ';
  });
  const units = [];
  for (const m of s.matchAll(/>([^<>]+)</g)) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (t) units.push(t);
  }
  for (const m of html.matchAll(/placeholder\s*=\s*"([^"]*)"/gi)) if (m[1].trim()) units.push(m[1]);
  return { units, navItems: (html.match(/data-page|data-view|data-tab/g) || []).length, views: (html.match(/class="[^"]*\bpage\b/g) || []).length, navLinks: 0, title: '' };
}

// ───────────────────────────────────────────────────────────────
// 五、标注文件（M5 的分母）
// ───────────────────────────────────────────────────────────────

function loadExpect(absFile) {
  const p = absFile.replace(/\.html?$/i, '') + '.expect.json';
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (!Number.isFinite(Number(j.pages)) || Number(j.pages) < 1) {
      warn(`标注 ${basename(p)} 的 pages 不是正整数，忽略`);
      return null;
    }
    return j;
  } catch (e) {
    warn(`标注 ${basename(p)} 解析失败（${e.message}），忽略`);
    return null;
  }
}

// ───────────────────────────────────────────────────────────────
// 五之二、产物全部页面（不是 /api/tree 的首页预览）
// ───────────────────────────────────────────────────────────────

/**
 * 读产物目录下所有 page_*.spec.json，拼成统一的 frames 形状。
 * 每个 spec 是 {frames:[{name,w,h,bg,children:[...]}], images:{...}}。
 * 读不到任何一页时返回 []，调用方退回 /api/tree。
 */
function readProductPages(dir) {
  if (!dir || !existsSync(dir)) return [];
  const specs = readdirSync(dir)
    .filter(f => /^page_\d+\.spec\.json$/.test(f))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  const frames = [];
  for (const f of specs) {
    try {
      const spec = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      for (const fr of spec.frames || []) {
        frames.push({
          name: fr.name || f.replace(/\.spec\.json$/, ''),
          w: fr.w,
          h: fr.h,
          els: fr.children || fr.els || [],
          pageFile: f,
        });
      }
    } catch (e) {
      warn(`产物页 ${f} 解析失败（${e.message}），该页不计入`);
    }
  }
  return frames;
}

// ───────────────────────────────────────────────────────────────
// 六、单次度量
// ───────────────────────────────────────────────────────────────

const imageCache = new Map();   // 同一张图（同 imageKey / 同 b64 前缀）只解一次

async function fetchImageBytes(e) {
  // 产物 spec 里图片带绝对路径 pngPath（assets 下去重后的原图），直接读最省
  if (e.pngPath) {
    try {
      const buf = readFileSync(e.pngPath);
      if (buf.length) return buf;
    } catch { /* 落到下面的兜底 */ }
  }
  if (e.b64) {
    const s = String(e.b64);
    const comma = s.indexOf(',');
    const raw = s.startsWith('data:') && comma > 0 ? s.slice(comma + 1) : s;
    return Buffer.from(raw, 'base64');
  }
  if (e.imageKey) {
    const res = await apiFetch(`${BASE}/api/asset?k=${encodeURIComponent(e.imageKey)}`);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  }
  return null;
}

async function imageInfoOf(e) {
  const key = e.imageKey
    ? `k:${e.imageKey}`
    : (e.pngPath ? `p:${e.pngPath}` : `b:${String(e.b64 || '').length}:${String(e.b64 || '').slice(0, 48)}`);
  if (imageCache.has(key)) return imageCache.get(key);
  let info;
  try {
    const buf = await fetchImageBytes(e);
    info = buf ? analyseImage(buf) : { kind: 'unknown', reason: '取不到图片字节' };
  } catch (err) {
    info = { kind: 'unknown', reason: String(err.message || err) };
  }
  imageCache.set(key, info);
  return info;
}

const isBgShot = (rect, frW, frH) => rect.w >= frW * 0.9 && rect.h >= frH * 0.9;
const rectOf = e => ({
  x: Number(e.x) || 0,
  y: Number(e.y) || 0,
  w: Math.max(0, Number(e.w) || 0),
  h: Math.max(0, Number(e.h) || 0),
});

// ───────────────────────────────────────────────────────────────
// 六之二、M7 视觉差异（源网页 vs Axure 渲染）
//   源页：server 导入时把收到的 HTML 落在 <OUT>/import-<stamp>.html，
//         产物目录是 <OUT>/html-<stamp>（server.mjs:1095 / 1184）——同一个 stamp，
//         所以从产物目录能精确找回源页，不用猜文件名。
//   截图：visual-metrics.py 用无头 Chromium 截 1440×900 视口，再跟 01-preview.png 比 3×3 分块。
//   算不出就写 null 并 warn，绝不填假数字。
// ───────────────────────────────────────────────────────────────

const VISUAL_PY_SITE = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
const VISUAL_PY_CANDIDATES = [
  process.env.VISUAL_PYTHON,
  '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12',
];
let visualPy;   // undefined=未探测；null=没找到；{bin,env}=可用

/** 找一个能 import PIL 的 python（系统 python3 常常没有，内置 pyenv 里有） */
function pickVisualPython() {
  if (visualPy !== undefined) return visualPy;
  for (const bin of [...VISUAL_PY_CANDIDATES, 'python3']) {
    if (!bin) continue;
    const env = { ...process.env };
    if (bin.includes('/pyenv/python/') && existsSync(VISUAL_PY_SITE)) {
      env.PYTHONPATH = [VISUAL_PY_SITE, env.PYTHONPATH].filter(Boolean).join(':');
    }
    const r = spawnSync(bin, ['-c', 'import PIL, PIL.Image'], { env, timeout: 10000 });
    if (r.status === 0) { visualPy = { bin, env }; return visualPy; }
  }
  visualPy = null;
  return null;
}

/** 调 visual-metrics.py，返回它那一行 JSON；失败返回 {ok:false,error} */
function runVisualMetrics(srcHtml, previewPng, outShot) {
  return new Promise(done => {
    const py = pickVisualPython();
    if (!py) {
      return done({ ok: false, error: '找不到能 import PIL 的 python（试过 VISUAL_PYTHON / 裁页入画内置 pyenv / python3）' });
    }
    const args = [
      join(ROOT, 'scripts', 'visual-metrics.py'),
      '--source-html', srcHtml,
      '--preview', previewPng,
      '--shot-out', outShot,
      '--viewport', '1440x900',
    ];
    const p = spawn(py.bin, args, { env: py.env, cwd: ROOT });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => done({ ok: false, error: `起不来 python：${e.message}` }));
    p.on('close', code => {
      const line = out.trim().split('\n').filter(Boolean).pop() || '';
      let j = null;
      try { j = JSON.parse(line); } catch { /* 落到下面的报错 */ }
      if (!j || typeof j !== 'object') {
        return done({ ok: false, error: `visual-metrics 输出无法解析（exit ${code}）：${(err || out).trim().slice(-300) || '无输出'}` });
      }
      done(j);
    });
  });
}

/** 从产物目录找回源页：优先用响应里的 htmlName，其次按 html-<stamp> ↔ import-<stamp> 推导 */
function locateSourceHtml(productDir, htmlName) {
  if (!productDir) return null;
  const outRoot = dirname(productDir);
  if (htmlName && existsSync(join(outRoot, htmlName))) return join(outRoot, htmlName);
  const m = /^html-([a-z0-9]+)$/i.exec(basename(productDir));
  if (m && existsSync(join(outRoot, `import-${m[1]}.html`))) return join(outRoot, `import-${m[1]}.html`);
  return null;
}

async function measure(file) {
  const abs = resolve(file);
  const expect = loadExpect(abs);
  const conv = await convert(abs);
  if (!conv.ok) return { file: basename(file), ok: false, error: conv.error };

  const d = conv.data;
  // 产物全部页面：优先直接读产物目录下的 page_*.spec.json（一页一个文件）。
  // /api/tree 只给第一页的结构预览，拿它当「产物全部页面」会把多页产物量成单页。
  const productDir = d.previewPath ? dirname(String(d.previewPath)) : null;
  let frames = readProductPages(productDir);
  let pageSource = 'spec';
  if (!frames.length) {
    // 兜底：产物目录读不到 spec（老产物 / 目录结构变了）时退回结构接口
    const dirName = String(d.previewPath || '').split('/').slice(-2)[0];
    try {
      const treeRes = await apiFetch(`${BASE}/api/tree?name=${dirName}`);
      const tree = await treeRes.json();
      if (!tree.ok) return { file: basename(file), ok: false, error: '结构接口失败' };
      frames = (tree.frames || []).map(fr => ({ ...fr, els: fr.els || [] }));
      pageSource = 'tree';
      warn(`${basename(file)}：产物目录里没有 page_*.spec.json，退回 /api/tree 只能量到第 1 页`);
    } catch (e) {
      return { file: basename(file), ok: false, error: `结构接口失败：${e.message}` };
    }
  }

  // 跳转数以 compile-plan.json 的 interactions 为准：spec 不带 on/link 字段，
  // 按元件数统计永远是 0（实测 6 页看板 36 条跳转被漏报成 0）。
  let linksFromPlan = 0;
  try {
    const planPath = join(productDir, 'compile-plan.json');
    if (existsSync(planPath)) {
      const plan = JSON.parse(readFileSync(planPath, 'utf8'));
      if (Array.isArray(plan.interactions)) linksFromPlan = plan.interactions.length;
    }
  } catch {}

  let total = 0;
  let imgEls = 0;         // 贴图元件（含底板）
  let bgShotEls = 0;      // 整页背景截图
  let textEls = 0;
  let links = 0;
  let rotated = 0;
  let pageArea = 0;
  let contentArea = 0;
  let plateArea = 0;
  let allRasterArea = 0;
  let bgShotArea = 0;
  const texts = [];        // 全部产物页的文字（M4 不直接用，留着做诊断）
  const textsFirst = [];   // 第 1 页的文字（M4 拿源页首屏可见文本跟它对）
  const breakdown = [];
  const perPage = [];   // 每页各自的贴图占比，避免多页平均把某一页的问题摊平

  for (let fi = 0; fi < frames.length; fi++) {
    const fr = frames[fi];
    const frW = Number(fr.w) || 1440;
    const frH = Number(fr.h) || 900;
    pageArea += frW * frH;
    const clip = { x: 0, y: 0, w: frW, h: frH };
    const contentRects = [];
    const plateRects = [];
    const allRects = [];
    const bgRects = [];

    for (const e of fr.els || []) {
      total++;
      // links 由 compile-plan 统计，这里不再按元件数累加
      if (e.rotation) rotated++;
      if (e.text) {
        const t = String(e.text);
        texts.push(t);
        if (fi === 0) textsFirst.push(t);   // rect 上的按钮字也算文字，不止 kind=text
      }
      if (e.kind === 'text' && e.text) textEls++;

      const isImg = Boolean(e.b64 || e.imageKey || e.pngPath);
      if (!isImg) continue;
      const rect = rectOf(e);
      if (isBgShot(rect, frW, frH)) {
        bgShotEls++;
        bgRects.push(rect);
        continue;
      }
      imgEls++;
      const info = await imageInfoOf(e);
      allRects.push(rect);
      if (info.kind === 'plate') plateRects.push(rect);
      else contentRects.push(rect);
      breakdown.push({
        name: e.name || '',
        w: rect.w, h: rect.h,
        kind: info.kind,
        purity: info.purity == null ? null : info.purity,
        colors: info.colors == null ? null : info.colors,
        reason: info.reason || '',
        inCanvas: rect.y + rect.h > 0 && rect.y < frH && rect.x + rect.w > 0 && rect.x < frW,
      });
    }

    const pgContent = unionArea(contentRects, clip);
    const pgPlate = unionArea(plateRects, clip);
    const pgArea = frW * frH;
    perPage.push({
      page: fi + 1, w: frW, h: frH, els: (fr.els || []).length,
      contentPx: pgContent, platePx: pgPlate,
      contentRatio: pgArea ? +(pgContent / pgArea).toFixed(4) : 0,
      plateRatio: pgArea ? +(pgPlate / pgArea).toFixed(4) : 0,
    });
    contentArea += pgContent;
    plateArea += pgPlate;
    allRasterArea += unionArea(allRects, clip);
    bgShotArea += unionArea(bgRects, clip);
  }

  // ── M4：文字还原率 ──
  let probe = null;
  let textBasis = 'dom';
  if (!STATIC_TEXT) probe = await domVisibleText(abs).catch(() => null);
  if (!probe) {
    probe = staticTextUnits(conv.html);
    textBasis = 'static';
  }
  // M4 按页对齐：源页首屏可见文本 ↔ 产物第 1 页文字。
  // 不拿全部 6 页一起去匹配 —— 那样多页产物会白捡别的页的字，把丢字掩盖掉。
  const index = buildProductIndex(textsFirst);
  let weight = 0;
  let score = 0;
  let unitsTotal = 0;
  let unitsHit = 0;
  const misses = [];
  for (const raw of probe.units) {
    const n = normalizeText(raw);
    if (!n) continue;                                  // 纯符号 / emoji 不是文字
    if (!/[\p{L}\p{N}]/u.test(n)) continue;
    const len = Array.from(n).length;
    const cov = coverageOf(n, index);
    weight += len;
    score += len * cov;
    unitsTotal++;
    if (cov >= 0.8) unitsHit++;
    else misses.push({ text: raw, coverage: +cov.toFixed(2) });
  }
  const textCoverage = weight ? score / weight : 1;

  // ── M5：多页识别率（分子是产物页数，分母是标注） ──
  const pages = frames.length;
  const pagesExpected = expect && Number(expect.pages) ? Number(expect.pages) : null;
  const navItemsExpected = expect && Number(expect.navItems) ? Number(expect.navItems) : null;
  const navAuto = Number(probe.navItems) || 0;
  const viewsAuto = Number(probe.views) || 0;
  const multiPageRate = pagesExpected ? pages / pagesExpected : null;
  let expectStale = '';
  if (pagesExpected) {
    if (navItemsExpected && navAuto && navAuto !== navItemsExpected) {
      expectStale = `标注 ${basename(abs).replace(/\.html?$/i, '')}.expect.json 写 navItems=${navItemsExpected}，但源页 DOM 数出 ${navAuto} 个导航项 —— 标注可能过期`;
    } else if (viewsAuto && viewsAuto !== pagesExpected) {
      expectStale = `标注写 pages=${pagesExpected}，但源页 DOM 数出 ${viewsAuto} 个视图容器 —— 标注可能过期`;
    }
  } else {
    warn(`${basename(file)} 没有 tests/fixtures/*.expect.json 标注，M5 分母缺失，识别率无法计算`);
  }
  if (expectStale) warn(expectStale);
  if (pagesExpected && pages !== pagesExpected) {
    warn(`${basename(file)}：标注 ${pagesExpected} 个视图，产物只有 ${pages} 页（缺 ${pagesExpected - pages} 页）`);
  }

  const rate = (num, den) => (den ? +(num / den).toFixed(4) : 0);

  // ── M7：视觉差异（源页截图 vs Axure 渲染图）──
  // 同一张 01-preview.png 既是「预览图」也是被比对的产物侧；源页一边必须现截。
  let visual = null;
  {
    const previewPng = productDir ? join(productDir, '01-preview.png') : null;
    const srcHtml = locateSourceHtml(productDir, d.htmlName);
    if (!previewPng || !existsSync(previewPng)) {
      warn(`${basename(file)}：产物目录里没有 01-preview.png，M7 视觉差异记为 null`);
    } else if (!srcHtml) {
      warn(`${basename(file)}：产物目录 ${productDir ? basename(productDir) : '?'} 找不到对应源页 import-*.html，M7 记为 null`);
    } else {
      const shotDir = join(tmpdir(), 'proto-studio-vis-shots');
      if (!existsSync(shotDir)) mkdirSync(shotDir, { recursive: true });
      const shotOut = join(shotDir, `${basename(productDir)}-src.png`);
      const vr = await runVisualMetrics(srcHtml, previewPng, shotOut);
      if (vr.ok && vr.visual) {
        visual = {
          mean: vr.visual.mean,
          blocks: vr.visual.blocks,
          blockOrder: vr.visual.blockOrder,
          srcShot: vr.srcShot,
          preview: vr.preview,
          srcSize: vr.srcSize,
          previewSize: vr.previewSize,
          alignSize: vr.align && vr.align.size,
          sizeMismatch: !!vr.sizeMismatch,
          note: vr.note || '',
        };
        if (vr.sizeMismatch) warn(`${basename(file)}：预览图 ${vr.previewSize.join('×')} 不是视口整数倍，M7 含版面范围偏差`);
      } else {
        warn(`${basename(file)}：M7 视觉差异算不出（${vr.error || '未知原因'}）`);
      }
    }
  }

  // ── M7b：真实 Axure 官方渲染（仅 --m7b）──
  //   .rp → axure-official-preview（Axure 官方 HTML + Chrome 1280×900 首屏）→ 与 capture-ref 的源页首屏对比。
  //   拿不到 Axure / 导出失败 → not-run / failed（带原因），绝不当 pass。
  let m7b = null;
  if (M7B) {
    const srcHtmlForM7b = locateSourceHtml(productDir, d.htmlName);
    m7b = await measureM7b({
      rpPath: d.rpPath,
      srcHtml: srcHtmlForM7b,
      workRoot: join(tmpdir(), 'cyrh-m7b-audit'),
    });
    if (m7b.status === 'not-run') {
      warn(`${basename(file)}：M7b not-run（${m7b.reason || '未知原因'}），不能算 pass`);
    } else if (m7b.status === 'failed') {
      warn(`${basename(file)}：M7b failed（${(m7b.error && m7b.error.code) || '?'}: ${(m7b.error && m7b.error.message) || '未知原因'}），不能算 pass`);
    }
  }

  return {
    file: basename(file),
    ok: true,
    // 规模
    pages,
    pagesExpected,
    multiPageRate,
    navItemsExpected,
    navItemsAuto: navAuto,
    viewsAuto,
    totalEls: total,
    textEls,
    rotatedEls: rotated,
    // 可编辑性
    imageEls: imgEls,
    bgShotEls,
    nativeRatio: total ? +(1 - (imgEls + bgShotEls) / total).toFixed(4) : 0,
    // M3 / M3b
    contentRasterRatio: pageArea ? +(contentArea / pageArea).toFixed(4) : 0,
    plateRasterRatio: pageArea ? +(plateArea / pageArea).toFixed(4) : 0,
    rasterUnionRatio: pageArea ? +(allRasterArea / pageArea).toFixed(4) : 0,
    imageAreaRatio: pageArea ? +(contentArea / pageArea).toFixed(4) : 0,   // 旧键名，同 M3，别再用它当「相加」
    bgAreaRatio: pageArea ? +(bgShotArea / pageArea).toFixed(4) : 0,
    pageAreaPx: Math.round(pageArea),
    contentAreaPx: Math.round(contentArea),
    plateAreaPx: Math.round(plateArea),
    // 还原度
    textCoverage: +textCoverage.toFixed(4),
    textBasis,
    textUnits: unitsTotal,
    textUnitsHit: unitsHit,
    textMisses: misses.slice(0, 12),
    sourceTextCount: unitsTotal,
    matchedTextCount: unitsHit,
    // 交互
    links: linksFromPlan || links,
    navMarkers: (conv.html.match(/data-zi-nav/g) || []).length,
    // 性能
    elapsedMs: d.elapsedMs,
    wallMs: conv.wallMs,
    rpBytes: d.rpBytes,
    dir: productDir ? basename(String(productDir)) : null,
    pageSource,                                   // spec=读了产物全部页；tree=只量到第 1 页（降级）
    perPage,
    imageBreakdown: breakdown,
    // M7 视觉差异（源页 vs Axure 渲染）：算不出时为 null，原因见 warnings
    visual,
    // M7b 真实 Axure 官方渲染（仅 --m7b 时有此键；不带时连键都没有，保持旧 baseline 形状）
    ...(M7B ? { m7b } : {}),
    // 便于人读的比例
    rates: {
      pages: pagesExpected ? `${pages}/${pagesExpected}=${(multiPageRate * 100).toFixed(1)}%` : `${pages}/?`,
      visual: visual ? `${visual.mean}%` : '—',
      ...(M7B ? { m7b: m7b && m7b.status === 'completed' && Number.isFinite(m7b.mean) ? `${m7b.mean}%` : (m7b ? m7b.status : '—') } : {}),
    },
  };
}

// ───────────────────────────────────────────────────────────────
// 七、主流程
// ───────────────────────────────────────────────────────────────

if (SHOW_HELP) { console.log(USAGE); process.exit(0); }

// 位置参数（旧用法）：跳过带值的 flag 及其值
const files = [];
for (let i = 0; i < ARGS.length; i++) {
  const a = ARGS[i];
  if (VALUE_FLAGS.has(a)) { i++; continue; }
  if (a.startsWith('-')) continue;
  files.push(a);
}

let manifestInfo = null;
if (MANIFEST_ARG) {
  try { manifestInfo = loadManifest(resolve(MANIFEST_ARG), ROOT); }
  catch (e) { console.error('manifest 读取失败：' + (e.message || e)); process.exit(1); }
}
let prevInfo = null;
if (PREV_ARG) {
  const prevAbs = resolve(PREV_ARG);
  if (!existsSync(prevAbs)) { console.error('--prev 文件不存在：' + prevAbs); process.exit(1); }
  try { prevInfo = loadPrev(prevAbs); }
  catch (e) { console.error('--prev 读取失败：' + (e.message || e)); process.exit(1); }
}
if (prevInfo && !manifestInfo) {
  console.error('--prev 需要与 --manifest 一起用（没有 manifest 无法判定样本集/指纹是否一致）');
  process.exit(1);
}

const targets = manifestInfo
  ? manifestInfo.fixtures.map(f => f.abs)
  : (ARGS.includes('--all') || !files.length ? listFixtures() : files);

const results = [];
console.log(`  端口 ${PORT}${STATIC_TEXT ? '（--static：M4 走降级口径）' : ''}`);
if (manifestInfo) console.log(`  manifest ${manifestInfo.rel}（${manifestInfo.fixtures.length} 样本，指纹 ${manifestInfo.fingerprint.slice(0, 12)}…）`);
for (const f of targets) {
  process.stdout.write(`  ${basename(f).padEnd(22)} `);
  try {
    const r = await measure(f);
    results.push(r);
    if (!r.ok) { console.log('失败: ' + r.error); continue; }
    const pagesCell = r.pagesExpected ? `${r.pages}/${r.pagesExpected}=${(r.multiPageRate * 100).toFixed(1)}%` : `${r.pages}/?`;
    console.log(
      `页${pagesCell.padEnd(13)} 元件${String(r.totalEls).padStart(4)} ` +
      `原生${(r.nativeRatio * 100).toFixed(1)}% ` +
      `内容贴图${(r.contentRasterRatio * 100).toFixed(1)}% ` +
      `底板${(r.plateRasterRatio * 100).toFixed(1)}% ` +
      `文字${(r.textCoverage * 100).toFixed(1)}%(${r.textUnitsHit}/${r.textUnits}) ` +
      `跳转${r.links} M7 视觉差异${r.visual ? r.visual.mean.toFixed(1) + '%' : ' —（见 warn）'} ` +
      (M7B ? `M7b 官方渲染${r.m7b ? (r.m7b.status === 'completed' && Number.isFinite(r.m7b.mean) ? r.m7b.mean.toFixed(2) + '%' : r.m7b.status) : '—'} ` : '') +
      `耗时${(r.elapsedMs / 1000).toFixed(1)}s`
    );
  } catch (e) {
    results.push({ file: basename(f), ok: false, error: String(e.message || e) });
    console.log('异常: ' + (e.message || e));
  }
}

if (browserHandle) await browserHandle.close().catch(() => {});

// 汇总
const ok = results.filter(r => r.ok);
const m7bSummary = M7B ? summarizeM7b(results) : null;
const m7bGate = M7B ? evaluateM7bGate(results, m7bSummary.thresholdPct) : null;
if (ok.length) {
  const avg = k => +(ok.reduce((s, r) => s + (r[k] || 0), 0) / ok.length).toFixed(4);
  const sumPages = ok.reduce((s, r) => s + r.pages, 0);
  const sumPagesExpected = ok.reduce((s, r) => s + (r.pagesExpected || 0), 0);
  // M7 只对算出来的样本求均值；算不出的（null）不参与，也不当 0 摊平
  const withVisual = ok.filter(r => r.visual && Number.isFinite(r.visual.mean));
  const avgVisualDiff = withVisual.length
    ? +(withVisual.reduce((s, r) => s + r.visual.mean, 0) / withVisual.length).toFixed(1)
    : null;
  const total = {
    files: ok.length,
    failed: results.length - ok.length,
    avgNativeRatio: avg('nativeRatio'),
    avgContentRasterRatio: avg('contentRasterRatio'),
    avgPlateRasterRatio: avg('plateRasterRatio'),
    avgImageAreaRatio: avg('imageAreaRatio'),
    avgTextCoverage: avg('textCoverage'),
    multiPageRate: sumPagesExpected ? `${sumPages}/${sumPagesExpected}=${(sumPages / sumPagesExpected * 100).toFixed(1)}%` : `${sumPages}/?`,
    avgVisualDiff,                       // M7 均值，null=一个都没算出来
    visualCount: withVisual.length,
    // M7b（仅 --m7b）：均值只统计 completed 的样本，not-run/failed 不参与、不填 0；
    // 备注：这些字段只在 --m7b 时加入 total；旧 baseline 没有它们，gates 的 m7b 行只在任一侧有 m7b 时启用。
    ...(M7B ? {
      avgM7bMean: m7bSummary.avgMean,
      m7bCompleted: m7bSummary.completed,
      m7bNotRun: m7bSummary.notRun,
      m7bFailed: m7bSummary.failed,
    } : {}),
    totalLinks: ok.reduce((s, r) => s + r.links, 0),
    totalPages: sumPages,
    textBasis: ok.every(r => r.textBasis === 'dom') ? 'dom' : 'static',
    maxElapsedMs: Math.max(...ok.map(r => r.elapsedMs || 0)),
  };
  console.log('\n  汇总  ' + JSON.stringify(total));
  console.log(`  M7 视觉差异 ${avgVisualDiff == null ? '无可用样本' : avgVisualDiff + '%（' + withVisual.length + '/' + ok.length + ' 个样本算出）'}`);
  if (M7B) {
    console.log(`  M7b 官方渲染 ${m7bSummary.avgMean == null
      ? '无 completed 样本'
      : m7bSummary.avgMean + '%（' + m7bSummary.completed + '/' + m7bSummary.total + ' 个样本 completed；not-run ' + m7bSummary.notRun + '，failed ' + m7bSummary.failed + '）'}`);
  }
  if (warnings.length) {
    console.log('\n  注意：');
    for (const w of warnings) console.log('  ! ' + w);
  }

  // 存基线，供下一轮对比
  // 默认 4 键（stamp/total/warnings/results）与原脚本完全一致；
  // 带 --manifest 时补 manifest 指纹；带 --prev 时补 prev 指针与 gates（退化门禁逐指标明细）。
  const outDir = join(ROOT, 'tests', 'baseline');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const payload = { stamp, total, warnings, results };
  if (manifestInfo) {
    payload.manifest = {
      path: manifestInfo.rel, schema: manifestInfo.schema, version: manifestInfo.version,
      fingerprint: manifestInfo.fingerprint,
      fixtures: manifestInfo.fixtures.map(f => ({
        id: f.id, file: f.file, hasExpect: f.hasExpect, expectJson: f.expectJson,
        sizeMismatchHistory: f.sizeMismatchHistory, sha256: f.sha256,
      })),
    };
  }
  let gates = null;
  if (prevInfo) {
    gates = computeGates(manifestInfo, prevInfo, results, total);
    payload.prev = {
      path: prevInfo.path, stamp: prevInfo.stamp,
      files: prevInfo.total.files ?? prevInfo.results.length,
      manifestFingerprint: prevInfo.manifestFingerprint,
    };
    payload.gates = gates;
  }
  if (M7B) {
    payload.m7b = {
      thresholdPct: m7bSummary.thresholdPct,
      prevTolerancePp: M7B_PREV_TOL_PCT,
      summary: m7bSummary,
      gate: m7bGate,
    };
  }
  const outFile = OUT_ARG ? resolve(OUT_ARG) : join(outDir, `${stamp}.json`);
  const outParent = dirname(outFile);
  if (!existsSync(outParent)) mkdirSync(outParent, { recursive: true });
  writeFileSync(outFile, JSON.stringify(payload, null, 2), 'utf8');
  console.log('  已存 ' + (outFile.startsWith(ROOT + '/') ? outFile.replace(ROOT + '/', '') : outFile));
  if (gates) {
    printGates(gates, VERBOSE);
    if (!gates.ok) process.exitCode = 1;
  }
}
if (!ok.length && prevInfo) {
  console.error('  没有可用样本，退化门禁无法判定（未验证，不算通过）');
  process.exitCode = 1;
}

// ── R8 视觉门禁：M7 超过阈值就 fail，并把逐样本结果写到 /tmp 便于发布判据留档 ──
{
  const VISUAL_GATE_PCT = Number(process.env.VISUAL_GATE_PCT || 3);
  const samples = results
    .filter(r => r.ok)
    .map(r => ({
      file: r.file,
      visualDiff: r.visual && Number.isFinite(r.visual.mean) ? r.visual.mean : null,
      thresholdPct: VISUAL_GATE_PCT,
      over: r.visual && Number.isFinite(r.visual.mean) ? r.visual.mean > VISUAL_GATE_PCT : null,
    }));
  const over = samples.filter(s => s.over === true);
  const unknown = samples.filter(s => s.visualDiff == null);
  const gate = {
    generatedAt: new Date().toISOString(),
    metric: 'M7a 离线代理视觉差异（源页截图 vs Pillow 01-preview.png，非 Axure 渲染；mean %，越低越好）',
    thresholdPct: VISUAL_GATE_PCT,
    ok: over.length === 0,
    total: samples.length,
    failedCount: over.length,
    unknownCount: unknown.length,
    samples,
    failed: over.map(s => s.file),
    unknown: unknown.map(s => s.file),
  };
  const gatePath = '/tmp/p2-visual-gate.json';
  try { writeFileSync(gatePath, JSON.stringify(gate, null, 2), 'utf8'); } catch (e) { warn(`视觉门禁结果写不到 ${gatePath}：${e.message}`); }
  const detail = over.length
    ? `超阈值：${over.map(s => `${s.file} ${s.visualDiff}%>${VISUAL_GATE_PCT}%`).join('、')}`
    : (unknown.length ? `无可用样本：${unknown.map(s => s.file).join('、')}` : '全部样本在阈值内');
  console.log(`  M7a 离线代理门禁 ${gate.ok ? 'PASS' : 'FAIL'}（阈值 ${VISUAL_GATE_PCT}%）：${detail}`);
  console.log(`  门禁结果已写 ${gatePath}`);
  if (!gate.ok) process.exitCode = 1;
}

// ── M7b 官方渲染门禁（仅 --m7b）：completed 且 mean ≤ 阈值才算通过；not-run / failed / 缺测都不算 pass ──
if (M7B) {
  const gate = m7bGate || evaluateM7bGate(results, m7bThresholdPct());
  const gatePath = '/tmp/p2-m7b-gate.json';
  try { writeFileSync(gatePath, JSON.stringify(gate, null, 2), 'utf8'); } catch (e) { warn(`M7b 门禁结果写不到 ${gatePath}：${e.message}`); }
  const mark = gate.conclusion === 'PASS' ? 'PASS' : gate.conclusion === 'FAIL' ? 'FAIL' : '未验证（不能算通过）';
  console.log(`  M7b 官方渲染门禁 ${mark}（阈值 ${gate.thresholdPct}%）：${m7bGateDetail(gate)}`);
  console.log(`  M7b 门禁结果已写 ${gatePath}`);
  if (!gate.ok) process.exitCode = 1;
}

if (results.some(r => !r.ok)) process.exitCode = 1;

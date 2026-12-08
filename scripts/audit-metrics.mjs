#!/usr/bin/env node
/**
 * 度量探针：把一个 HTML 转出来，然后按固定口径算出可比较的数字。
 *
 * 存在的意义：没有数字就没有「优化」，只有「感觉好点了」。
 * 每轮迭代前后都跑这个，把结果存到 tests/baseline/<版本>.json，就能看出是进还是退。
 *
 * 用法：
 *   node scripts/audit-metrics.mjs tests/fixtures/powergrid.html [端口]
 *   node scripts/audit-metrics.mjs tests/fixtures/*.html     # 批量
 *   node scripts/audit-metrics.mjs --all                     # 跑 fixtures 下全部
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const PORT = process.env.PORT || 7788;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = resolve(import.meta.dirname, '..');

function listFixtures() {
  const dir = join(ROOT, 'tests', 'fixtures');
  return readdirSync(dir).filter(f => f.endsWith('.html')).map(f => join(dir, f));
}

/** 从源码里抽出「应该被还原」的可见文字，用来判断漏没漏 */
function sourceTexts(html) {
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  const out = new Set();
  for (const m of stripped.matchAll(/>([^<>]{2,40})</g)) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (!t) continue;
    if (/^[\s\d.,:%+\-*/()¥$]*$/.test(t)) continue;   // 纯数字标点不算
    out.add(t);
  }
  return out;
}

function areaOf(e) {
  const w = Math.max(0, Number(e.w) || 0);
  const h = Math.max(0, Number(e.h) || 0);
  return w * h;
}

async function convert(file) {
  const html = readFileSync(file, 'utf8');
  const t0 = Date.now();
  const res = await fetch(BASE + '/api/import-html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ html, name: basename(file) }),
  });
  const d = await res.json();
  if (!d.ok) return { ok: false, error: d.error || '转换失败' };
  return { ok: true, data: d, wallMs: Date.now() - t0, html };
}

async function measure(file) {
  const conv = await convert(file);
  if (!conv.ok) return { file: basename(file), ok: false, error: conv.error };
  const d = conv.data;

  const dirName = String(d.previewPath || '').split('/').slice(-2)[0];
  const treeRes = await fetch(`${BASE}/api/tree?name=${dirName}`);
  const tree = await treeRes.json();
  if (!tree.ok) return { file: basename(file), ok: false, error: '结构接口失败' };

  let total = 0;
  let img = 0;         // 内容被栅格化成的贴图（不可编辑，这是要压下去的）
  let bgShot = 0;      // 整页背景截图（保底手段，不算损失）
  let text = 0;
  let links = 0;       // 带页面跳转的元件
  let pageArea = 0;
  let imgArea = 0;
  let bgArea = 0;
  let rotated = 0;     // 旋转矩形（图表折线拆出来的）
  const texts = [];

  for (const fr of tree.frames || []) {
    pageArea += (Number(fr.w) || 1440) * (Number(fr.h) || 900);
    for (const e of fr.els || []) {
      total++;
      const isImg = Boolean(e.b64 || e.imageKey);
      const frW = Number(fr.w) || 1440;
      const frH = Number(fr.h) || 900;
      // 覆盖整页的图是页面背景截图（渲染器拿它垫底），不是内容损失
      const isBg = isImg && (Number(e.w) >= frW * 0.9) && (Number(e.h) >= frH * 0.9);
      if (isBg) { bgShot++; bgArea += areaOf(e); }
      else if (isImg) { img++; imgArea += areaOf(e); }
      if (e.kind === 'text' && e.text) { text++; texts.push(String(e.text).trim()); }
      if (e.link) links++;
      if (e.rotation) rotated++;
    }
  }

  // 文字漏没漏：源码里的文本，有多少能在产物里找到
  const src = sourceTexts(conv.html);
  const joined = texts.join('\n');
  let hit = 0;
  for (const t of src) {
    const probe = t.length > 12 ? t.slice(0, 12) : t;
    if (joined.includes(probe)) hit++;
  }
  const textCoverage = src.size ? hit / src.size : 1;

  return {
    file: basename(file),
    ok: true,
    // 规模
    pages: (tree.frames || []).length,
    totalEls: total,
    textEls: text,
    rotatedEls: rotated,
    // 可编辑性
    imageEls: img,
    bgShotEls: bgShot,
    nativeRatio: total ? +(1 - (img + bgShot) / total).toFixed(4) : 0,
    imageAreaRatio: pageArea ? +((imgArea) / pageArea).toFixed(4) : 0,
    bgAreaRatio: pageArea ? +((bgArea) / pageArea).toFixed(4) : 0,
    // 还原度
    textCoverage: +textCoverage.toFixed(4),
    sourceTextCount: src.size,
    matchedTextCount: hit,
    // 交互
    links,
    navMarkers: (conv.html.match(/data-zi-nav/g) || []).length,
    // 性能
    elapsedMs: d.elapsedMs,
    wallMs: conv.wallMs,
    rpBytes: d.rpBytes,
    dir: dirName,
  };
}

const args = process.argv.slice(2);
let files = args.filter(a => !a.startsWith('--'));
if (args.includes('--all') || files.length === 0) files = listFixtures();

const results = [];
for (const f of files) {
  process.stdout.write(`  ${basename(f).padEnd(20)} `);
  try {
    const r = await measure(f);
    results.push(r);
    if (!r.ok) { console.log('失败: ' + r.error); continue; }
    console.log(
      `页${r.pages} 元件${r.totalEls} 原生${(r.nativeRatio * 100).toFixed(1)}% ` +
      `贴图面积${(r.imageAreaRatio * 100).toFixed(1)}% 文字${(r.textCoverage * 100).toFixed(1)}% ` +
      `跳转${r.links} 耗时${(r.elapsedMs / 1000).toFixed(1)}s`
    );
  } catch (e) {
    results.push({ file: basename(f), ok: false, error: String(e.message || e) });
    console.log('异常: ' + (e.message || e));
  }
}

// 汇总
const ok = results.filter(r => r.ok);
if (ok.length) {
  const avg = k => +(ok.reduce((s, r) => s + (r[k] || 0), 0) / ok.length).toFixed(4);
  const total = {
    files: ok.length,
    failed: results.length - ok.length,
    avgNativeRatio: avg('nativeRatio'),
    avgImageAreaRatio: avg('imageAreaRatio'),
    avgTextCoverage: avg('textCoverage'),
    totalLinks: ok.reduce((s, r) => s + r.links, 0),
    totalPages: ok.reduce((s, r) => s + r.pages, 0),
    maxElapsedMs: Math.max(...ok.map(r => r.elapsedMs || 0)),
  };
  console.log('\n  汇总  ' + JSON.stringify(total));

  // 存基线，供下一轮对比
  const outDir = join(ROOT, 'tests', 'baseline');
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outFile = join(outDir, `${stamp}.json`);
  writeFileSync(outFile, JSON.stringify({ stamp, total, results }, null, 2), 'utf8');
  console.log('  已存 ' + outFile.replace(ROOT + '/', ''));
}

if (results.some(r => !r.ok)) process.exitCode = 1;

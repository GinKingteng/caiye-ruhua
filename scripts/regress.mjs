#!/usr/bin/env node
// 回归基线：跑固定样本，输出可对比的指标。
// 用法：node scripts/regress.mjs [--json]
// 指标不追求"完美"，只追求"能比较"——每次发版跑一遍，数字掉了就是退化。
import { readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';

const BASE = 'http://127.0.0.1:7788';
const HOME = `${homedir()}/Documents/青藤原型`;
const SAMPLES = [
  ['电力调度平台（3 页/复杂）', `${HOME}/page-00c3d90d.html`],
  ['智慧电力运维（6 页/深色侧栏）', `${HOME}/import-mxeekawn.html`],
];

const asJson = process.argv.includes('--json');
const rows = [];

for (const [label, file] of SAMPLES) {
  if (!existsSync(file)) { rows.push({ label, error: '样本不存在' }); continue; }
  const html = readFileSync(file, 'utf8');
  const t0 = Date.now();
  let r;
  try {
    const res = await fetch(`${BASE}/api/import-html`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ html, name: basename(file) }),
    });
    r = await res.json();
  } catch (e) {
    rows.push({ label, error: e.message });
    continue;
  }
  if (!r.ok) { rows.push({ label, error: r.error || '转换失败' }); continue; }

  // 读产物 spec，统计结构指标
  const dir = r.previewPath ? r.previewPath.split('/').slice(-2)[0] : null;
  let pages = 0, topNodes = 0, texts = 0, images = 0, charts = 0;
  try {
    const fs = await import('node:fs');
    const d = `${HOME}/${dir}`;
    for (const f of fs.readdirSync(d)) {
      if (!/^page_\d+\.axvg\.json$/.test(f)) continue;
      pages++;
      const doc = JSON.parse(fs.readFileSync(`${d}/${f}`, 'utf8'));
      const items = (doc.scene || doc).items || [];
      topNodes += items.length;
      const walk = xs => xs.forEach(x => {
        const n = String(x.name || '');
        if (/^txt-/.test(n)) texts++;
        if (/^img-/.test(n)) images++;
        if (/^shape-|seg|bar/i.test(n)) charts++;
        const k = (x.scene || {}).items || [];
        if (k.length) walk(k);
      });
      walk(items);
    }
  } catch { /* 指标是附加信息，读不到不算失败 */ }

  rows.push({
    label, pages, topNodes: pages ? Math.round(topNodes / pages) : 0,
    texts, images,
    seconds: +(r.elapsedMs / 1000).toFixed(1),
    rp: r.rpName, dir,
  });
}

if (asJson) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  console.log('| 样本 | 页数 | 顶层元件/页 | 文字块 | 图片块 | 耗时 |');
  console.log('|---|---|---|---|---|---|');
  for (const r of rows) {
    if (r.error) { console.log(`| ${r.label} | — | — | — | — | ERR: ${r.error} |`); continue; }
    console.log(`| ${r.label} | ${r.pages} | ${r.topNodes} | ${r.texts} | ${r.images} | ${r.seconds}s |`);
  }
  console.log('\n把这张表贴进 能力台账 v1 的「回归基线」一节。数字掉了就是退化。');
}

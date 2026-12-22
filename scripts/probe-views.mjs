#!/usr/bin/env node
// 探针：确认多页采集可行 —— 点侧边栏菜单后，内容是否真的换了一屏。
// 用法：node scripts/probe-views.mjs tests/fixtures/powergrid.html
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';

const file = resolve(process.argv[2] || 'tests/fixtures/powergrid.html');
if (!existsSync(file)) { console.error('文件不存在：' + file); process.exit(1); }

const browser = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
const page = await browser.openPage('about:blank');
await page.navigate(pathToFileURL(file).href, 15000);
await page.evaluate('document.fonts ? document.fonts.ready.catch(() => {}) : Promise.resolve()');
await new Promise(r => setTimeout(r, 400));

// 1. 找导航项：同一父级下，带着相同 data-* 属性、且点下去会让某个兄弟区块显示/隐藏的元素
const found = await page.evaluate(`
(() => {
  const groups = new Map();
  document.querySelectorAll('[data-page],[data-view],[data-tab],[role="tab"]').forEach(el => {
    const p = el.parentElement; if (!p) return;
    (groups.get(p) || groups.set(p, []).get(p)).push(el);
  });
  const out = [];
  groups.forEach((arr, p) => {
    if (arr.length < 2) return;
    out.push({
      parent: p.tagName + '.' + (p.className || ''),
      count: arr.length,
      items: arr.slice(0, 8).map(el => ({
        text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 20),
        attr: [...el.attributes].filter(a => a.name.startsWith('data-')).map(a => a.name + '=' + a.value).join(' '),
      })),
    });
  });
  return out;
})()
`);

console.log('=== 找到的导航组 ===');
console.log(JSON.stringify(found, null, 2));

// 2. 逐个点，看内容区首屏文字变不变
const results = await page.evaluate(`
(async () => {
  const items = [...document.querySelectorAll('.menu-item[data-page]')];
  const out = [];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  for (const el of items) {
    el.click();
    await sleep(360);
    const active = document.querySelector('.page.active');
    out.push({
      clicked: (el.innerText || '').replace(/\\s+/g, ' ').trim(),
      activePage: active ? active.id : null,
      visibleText: active ? (active.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60) : null,
      visibleEls: active ? active.querySelectorAll('*').length : 0,
      canvases: active ? active.querySelectorAll('canvas').length : 0,
    });
  }
  return out;
})()
`);

console.log('\n=== 逐个点击后的结果 ===');
for (const r of results) {
  console.log(`  ${r.clicked.padEnd(10)} → ${String(r.activePage).padEnd(18)} 元素${String(r.visibleEls).padStart(4)} canvas${r.canvases}  「${r.visibleText}」`);
}

await browser.close();
process.exit(0);

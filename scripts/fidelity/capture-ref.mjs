#!/usr/bin/env node
/**
 * fidelity 源页采集（参考侧）：
 *   用无头 Chrome（CDP，vendor/zee-rp/studio/cdp.mjs）打开源 HTML，截 1280×800 首屏，
 *   同时采集首屏可见关键元素的 getBoundingClientRect + computed 文本样式 → JSON。
 *
 * 用法：
 *   node scripts/fidelity/capture-ref.mjs --html tests/fixtures/table-basic.html \
 *        --out /tmp/caiye-fidelity/table-basic [--width 1280] [--height 800] [--dpr 1]
 * 输出：<out>/ref.json + <out>/ref.png
 *
 * 说明：
 *   · 参考侧是真实 Chrome 渲染，不是引擎；字体/换行以这台机器的浏览器为准。
 *   · 只采集首屏内（与视口相交）的元素；rect 为视口坐标系（getBoundingClientRect）。
 *   · 文本属性等值率/几何误差用到的关键样式：fontFamily/fontSize/fontWeight/lineHeight/
 *     letterSpacing/textAlign/textDecorationLine/color/backgroundColor（另带 fontStyle/textTransform/
 *     whiteSpace/overflow/textOverflow/display/position/visibility/opacity 作诊断）。
 */
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, opt, numOpt, ensureDir, pngSize, basename } from './lib.mjs';
import { launchChrome } from '../../vendor/zee-rp/studio/cdp.mjs';

const args = parseArgs(process.argv.slice(2));
if (args.help || !opt(args, 'html') || !opt(args, 'out')) {
  console.error('用法: node scripts/fidelity/capture-ref.mjs --html <源HTML> --out <输出目录> [--width 1280] [--height 800] [--dpr 1]');
  process.exit(2);
}
const html = resolve(process.cwd(), opt(args, 'html'));
const outDir = resolve(process.cwd(), opt(args, 'out'));
const width = numOpt(args, 'width', 1280), height = numOpt(args, 'height', 800), dpr = numOpt(args, 'dpr', 1);
ensureDir(outDir);
const jsonPath = join(outDir, 'ref.json');
const pngPath = join(outDir, 'ref.png');

const COLLECT_JS = `(() => {
  const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','META','LINK','HEAD','TITLE','BASE','BR']);
  const STYLE_KEYS = ['fontFamily','fontSize','fontWeight','lineHeight','letterSpacing','textAlign','textDecorationLine','color','backgroundColor','fontStyle','textTransform','whiteSpace','overflow','textOverflow','display','position','visibility','opacity'];
  const visible = (el) => {
    try { if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); } catch (e) {}
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const directText = (el) => {
    let t = '';
    for (const c of el.childNodes) if (c.nodeType === 3) t += c.nodeValue;
    return t.replace(/\\s+/g, ' ').trim();
  };
  const all = document.body ? [document.body, ...document.body.querySelectorAll('*')] : [];
  const out = [];
  for (const el of all) {
    if (out.length >= 800) break;
    if (SKIP.has(el.tagName)) continue;
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    if (r.bottom <= 0 || r.top >= window.innerHeight) continue;
    const tag = el.tagName;
    let text = directText(el);
    if (!text && (tag === 'INPUT' || tag === 'TEXTAREA')) text = el.getAttribute('placeholder') || el.value || '';
    if (!text && tag === 'IMG') text = el.getAttribute('alt') || '';
    const isKeyTag = ['IMG','INPUT','TEXTAREA','SELECT','BUTTON','A','LABEL','SVG'].includes(tag) || /^H[1-6]$/.test(tag);
    if (!text && !isKeyTag) continue;
    const cs = getComputedStyle(el);
    const style = {};
    for (const k of STYLE_KEYS) style[k] = cs[k];
    out.push({ idx: out.length, tag, id: el.id || '', classes: (typeof el.className === 'string' ? el.className : '').slice(0, 160), text: String(text).slice(0, 400), rect: { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }, style });
  }
  return out;
})()`;

const browser = await launchChrome({ headless: true, width, height, dpr });
let elements = [];
try {
  const page = await browser.openPage('about:blank');
  await page.navigate(pathToFileURL(html).href, 20000);
  await page.waitForFunction('document.readyState === "complete"', 10000).catch(() => {});
  await page.evaluate('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true').catch(() => {});
  await new Promise(r => setTimeout(r, 350));
  elements = await page.evaluate(COLLECT_JS);
  const shot = await page.screenshot({ format: 'png' });
  writeFileSync(pngPath, shot);
  await page.close().catch(() => {});
} finally {
  await browser.close().catch(() => {});
}

const meta = {
  schema: 'caiye-fidelity-capture/1',
  kind: 'reference',
  label: 'Chrome 源页渲染（首屏）',
  fixture: basename(html),
  htmlPath: html,
  url: pathToFileURL(html).href,
  viewport: { width, height, dpr },
  capturedAt: new Date().toISOString(),
  screenshot: pngPath,
  screenshotSize: pngSize(pngPath),
  elementCount: elements.length,
  elements,
  notes: '参考侧：真实 Chrome（chrome-headless-shell，CDP）渲染的源 HTML 首屏；rect 为视口坐标系（getBoundingClientRect）；style 为 getComputedStyle 当前值。',
};
writeFileSync(jsonPath, JSON.stringify(meta, null, 2), 'utf8');
console.log(JSON.stringify({ ok: true, json: jsonPath, png: pngPath, elementCount: elements.length, screenshotSize: meta.screenshotSize }));

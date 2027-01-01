#!/usr/bin/env node
// 真实命中遮挡门禁：从 rp1 取「带事件的元件 name」→ 在官方导出 HTML 里找到对应 [data-label] 元件 →
// 取可见元件中心点 document.elementFromPoint → 必须命中自身或其后代/祖先；命中到别的元素（典型：panel_state 空壳面板盖住菜单）
// 就记 blocked 并 exit 1。教训：用 JS element.click() 会绕过遮挡（1.1.4 菜单被两层动态面板盖住时误判「能跳」）。
// 用法：node scripts/ui-occlusion-scan.mjs --rp1 <spec.rp1> --html-dir <official/html> [--json out.json]
//       退出码：0 = 无 blocked；1 = 有 blocked；2 = 参数/环境错误
import fs from 'node:fs';
import path from 'node:path';
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';

const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : ''; };
const rp1 = arg('--rp1'); const htmlDir = arg('--html-dir'); const jsonOut = arg('--json');
if (!rp1 || !htmlDir) { console.error('用法: node scripts/ui-occlusion-scan.mjs --rp1 <spec.rp1> --html-dir <official/html> [--json out.json]'); process.exit(2); }
if (!fs.existsSync(rp1) || !fs.existsSync(htmlDir)) { console.error('rp1 或 html-dir 不存在'); process.exit(2); }

// 1) 事件元件 name（行内 +click= / 块级 +on.xxx:）
const lines = fs.readFileSync(rp1, 'utf8').replace(/\r\n?/g, '\n').split('\n');
const names = new Set();
for (let i = 0; i < lines.length; i++) {
  const l = lines[i];
  if (!/(\+click=|\+on\.(click|mouseover|mouseout|change|focus|blur))/i.test(l)) continue;
  let name = '';
  if (/^\s*\+/.test(l)) {
    const ind = ((/^\s*/).exec(l) || [''])[0].length;
    for (let j = i - 1; j >= 0; j--) {
      const ll = lines[j]; if (!ll.trim()) continue;
      const ii = ((/^\s*/).exec(ll) || [''])[0].length;
      if (ii < ind && /^\s*[@a-z][a-z0-9_-]*\s+#/.test(ll)) { const m = /name="([^"]*)"/.exec(ll); if (m) name = m[1]; break; }
    }
  } else { const m = /name="([^"]*)"/.exec(l); if (m) name = m[1]; }
  if (name) names.add(name);
}
const pages = fs.readdirSync(htmlDir).filter((f) => f.endsWith('.html') && !/^start/.test(f)).sort();
if (!pages.length) { console.error('html-dir 下没有页面 HTML'); process.exit(2); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
const out = [];
let totalBlocked = 0;
try {
  const page = await browser.openPage('about:blank');
  for (const f of pages) {
    try {
      await page.navigate('file://' + encodeURI(path.join(htmlDir, f)), 20000);
      await sleep(2200);
      const r = await page.evaluate(`(() => {
        const NL = new Set(${JSON.stringify([...names])});
        const vis = (e) => { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const tgt = [...document.querySelectorAll('[data-label]')].filter((e) => NL.has(e.getAttribute('data-label')) && vis(e));
        const blocked = []; let checked = 0;
        for (const e of tgt) {
          const r = e.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2;
          if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
          checked++;
          const hit = document.elementFromPoint(x, y); if (!hit) continue;
          if (e.contains(hit) || hit.contains(e)) continue;
          blocked.push({ label: e.getAttribute('data-label'), id: e.id, x: Math.round(x), y: Math.round(y), hitId: hit.id || '', hitCls: String(hit.className || '').slice(0, 30), hitText: (hit.textContent || '').trim().slice(0, 12) });
        }
        return { targets: tgt.length, checked, blocked: blocked.length, samples: blocked.slice(0, 8) };
      })()`);
      out.push({ page: f, ...r });
      totalBlocked += r.blocked || 0;
    } catch (e) { out.push({ page: f, err: String(e && e.message || e).slice(0, 140) }); }
  }
} finally { try { await browser.close(); } catch {} }
const result = { htmlDir, rp1, eventNames: names.size, totalBlocked, pages: out };
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(result, null, 1));
console.log(`event names=${names.size} pages=${pages.length} totalBlocked=${totalBlocked}`);
for (const p of out) {
  if (p.err) console.log(`  ERR  ${p.page}: ${p.err}`);
  else console.log(`${p.blocked ? ' FAIL ' : '  ok  '} ${p.page}  targets=${p.targets} checked=${p.checked} blocked=${p.blocked}${p.blocked ? '  e.g. ' + JSON.stringify(p.samples[0]).slice(0, 160) : ''}`);
}
process.exit(totalBlocked > 0 ? 1 : 0);

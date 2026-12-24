#!/usr/bin/env node
/**
 * M0 本地转换端到端回归（仅在隔离实例运行，不要对正式实例/真实数据跑）：
 *   PORT=7811 ZEE_PYTHON=/usr/bin/python3 node scripts/ui-m0-local-e2e.mjs
 * 验证：选文件 -> 本地转换（新任务 API + worker）-> 自动打开「原生产物」对照工作区
 *      -> 网页/结果图/对照 三视图切换 -> 重置弹层确认。退出码 0 全绿，1 失败。
 */
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';

const PORT = Number(process.env.PORT || 7811);
const BASE = `http://127.0.0.1:${PORT}`;
if (PORT === 7788) { console.error('拒绝在正式实例 7788 上运行（会写入测试任务）。请使用隔离 PORT。'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const title = 'M0本地转换自检-' + Date.now();
const html = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="background:#f4f6fa;font-family:-apple-system,PingFang SC,sans-serif"><div style="padding:24px"><h1 style="color:#1b3a6b">M0 本地转换自检页</h1><p style="color:#334">验证 /api/tasks/convert 新任务链路。</p><button style="padding:8px 16px;background:#2d6cdf;color:#fff;border:0;border-radius:8px">开始</button></div></body></html>`;

let browser;
let failed = false;
try {
  browser = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
  const page = await browser.openPage('about:blank');
  await page.navigate(BASE + '/?m0e2e=' + Date.now(), 20000);
  await sleep(1500);
  const res = await page.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const log = {}; const html = ${JSON.stringify(html)};
    const inp = document.getElementById('m0FileIn');
    if (!inp) return JSON.stringify({ error: '缺少 #m0FileIn' });
    const dt = new DataTransfer(); dt.items.add(new File([html], 'M0本地转换自检.html', { type: 'text/html' }));
    inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(500); const go = document.getElementById('m0Go'); if (!go) return JSON.stringify({ error: '缺少 #m0Go' });
    go.click();
    for (let i = 0; i < 80; i++) {
      await sleep(400);
      const name = (document.getElementById('m0ResName') || {}).textContent || '';
      if (name && name !== '—' && name !== '正在打开任务…' && name !== '无法打开任务') { log.done = true; log.name = name; break; }
    }
    if (!log.done) return JSON.stringify({ ...log, error: '等待结果页超时', tail: (document.getElementById('m0Stage')?.innerText || '').slice(-200) });
    await sleep(500);
    log.views = [];
    for (const v of ['web', 'shot', 'cmp']) { const b = document.querySelector('#m0Vt [data-v="' + v + '"]'); if (!b) { log.views.push(v + '=missing'); continue; } b.click(); await sleep(450); const st = document.getElementById('m0Res'); log.views.push(v + '=' + (st && st.dataset.view) + '/' + b.classList.contains('on')); }
    log.artChip = (document.querySelector('#m0ArtBar .m0-art') || {}).innerText ? (document.querySelector('#m0ArtBar .m0-art').innerText.replace(/\\n/g,' ').slice(0,80)) : '';
    log.shotImgLoaded = Array.from(document.querySelectorAll('#m0Res img')).filter(i => i.complete && i.naturalWidth > 0).length;
    const fr = document.querySelector('iframe.m0-frame'); log.hasSourceFrame = !!(fr && fr.src.indexOf('/source') >= 0);
    document.getElementById('m0ResetBtn1').click(); await sleep(300);
    const pop = document.getElementById('m0ResetPop');
    log.resetPop = !!(pop && !pop.hidden && /重置网页到初始页面/.test(pop.innerText));
    if (pop && !pop.hidden) { const ok = document.getElementById('m0ResetOk'); if (ok) { ok.click(); await sleep(700); } }
    log.popClosed = !pop || pop.hidden;
    return JSON.stringify(log);
  })()`, { timeoutMs: 60000 });
  const r = typeof res === 'string' ? JSON.parse(res) : res;
  console.log(JSON.stringify(r));
  const checks = [['转换成功并自动打开结果', !!r.done && r.name === 'M0本地转换自检'], ['三视图切换正常', Array.isArray(r.views) && r.views.join(',') === 'web=web/true,shot=shot/true,cmp=cmp/true'], ['有原生产物标记', /整页版|标准|原生产物/.test(r.artChip || '')], ['结果图已加载', r.shotImgLoaded >= 1], ['原网页 iframe 存在', !!r.hasSourceFrame], ['重置弹层出现', !!r.resetPop], ['确认重置后弹层关闭', !!r.popClosed]];
  for (const [name, ok] of checks) { console.log((ok ? '  ok   ' : '  FAIL ') + name); if (!ok) failed = true; }
} catch (e) { console.error('E2E 异常：' + e.message); failed = true; }
finally { try { await browser?.close?.(); } catch {} }
console.log(failed ? 'FAILED' : 'ALL PASS');
process.exit(failed ? 1 : 0);

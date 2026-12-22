// 体检页面渲染与整页截图：独立 Chrome 或桌面外壳检查窗口（经 launchChrome）。
// 输出 assets/pages/page-<id>.jpg，回填 IR page.evidence；失败只记 warning，不中断体检。
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { join, resolve, sep, dirname, basename, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchChrome } from '../../vendor/zee-rp/studio/cdp.mjs';
import { readZipEntries, stripSingleRoot } from '../safety/zip-read.mjs';
import { pageAssetRel, safeStem } from '../report/crop.mjs';
import { shellControlConfig, capturePageViaShell } from '../report/shell-bridge.mjs';

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function synthPageHtml(page) {
  const w = Math.max(1, Number(page.width) || 1440);
  const h = Math.max(1, Number(page.height) || 900);
  const parts = [];
  const nodes = Array.isArray(page.nodes) ? page.nodes : [];
  for (const n of nodes) {
    if (n.visible === false || n.state === 'hidden') continue;
    const st = n.style || {};
    const x = Number(n.x) || 0, y = Number(n.y) || 0, nw = Math.max(0, Number(n.w) || 0), nh = Math.max(0, Number(n.h) || 0);
    if (nw <= 0 || nh <= 0) continue;
    const bg = st.fill && st.fill !== 'transparent' ? st.fill : (st.backgroundColor && st.backgroundColor !== 'transparent' ? st.backgroundColor : 'transparent');
    const color = st.color || '#333333';
    const fs = Number(st.fontSize) || 14;
    const br = Number(st.borderRadius) || 0;
    const border = st.borderWidth ? `${st.borderWidth}px solid ${st.borderColor || '#d0d0d0'}` : 'none';
    const text = n.type === 'image' ? '' : (n.text || (n.type === 'input' ? (n.meta?.placeholder || n.meta?.value || '') : (n.name || '')));
    if (!text && bg === 'transparent' && border === 'none' && n.type !== 'image') continue;
    const content = n.type === 'image'
      ? `<div style="width:100%;height:100%;background:#e8ecf2;display:flex;align-items:center;justify-content:center;color:#9aa3b2;font:12px sans-serif">图</div>`
      : escHtml(text);
    parts.push(`<div style="position:absolute;left:${x}px;top:${y}px;width:${nw}px;height:${nh}px;box-sizing:border-box;background:${escHtml(bg)};color:${escHtml(color)};font-size:${fs}px;line-height:${st.lineHeight ? escHtml(st.lineHeight) : '1.3'};border-radius:${br}px;border:${escHtml(border)};overflow:hidden;padding:${Number(st.paddingTop) || 0}px ${Number(st.paddingRight) || 0}px ${Number(st.paddingBottom) || 0}px ${Number(st.paddingLeft) || 0}px;white-space:${st.whiteSpace === 'nowrap' ? 'nowrap' : 'normal'}">${content}</div>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escHtml(page.name || '页面')}</title><style>html,body{margin:0;padding:0;background:#fff}body{width:${w}px;height:${h}px;position:relative;font-family:Arial,"PingFang SC",sans-serif}</style></head><body>${parts.join('')}</body></html>`;
}

function insideDir(root, p) {
  const r = resolve(root), t = resolve(p);
  return t === r || t.startsWith(r + sep);
}

function prepareZipHtml(sourcePath, renderDir) {
  const entries = stripSingleRoot(readZipEntries(readFileSync(sourcePath)));
  mkdirSync(renderDir, { recursive: true });
  const names = [];
  for (const [name, data] of entries) {
    const out = resolve(renderDir, name);
    if (!insideDir(renderDir, out)) continue;
    mkdirSync(resolve(out, '..'), { recursive: true });
    writeFileSync(out, data);
    names.push(name);
  }
  return names;
}

function findPageFile(names, page, renderDir) {
  const raw = String(page?.meta?.fileName || page?.meta?.path || page?.source?.fileName || '').replace(/\\/g, '/');
  if (raw && existsSync(resolve(renderDir, raw))) return resolve(renderDir, raw);
  const base = raw.split('/').pop() || '';
  if (base) {
    const hit = names.find(n => n === raw || n.endsWith('/' + raw) || n.split('/').pop() === base);
    if (hit) return resolve(renderDir, hit);
  }
  const html = names.filter(n => /\.html?$/i.test(n));
  return html.length === 1 ? resolve(renderDir, html[0]) : null;
}

export async function renderIrPages(ir, opts = {}) {
  const {
    sourcePath, kind, renderDir, outputDir, log = () => {}, isCanceled = () => false,
  } = opts;
  const pages = Array.isArray(ir.pages) ? ir.pages : [];
  const warnings = [];
  if (!pages.length) return { warnings, rendered: 0 };
  const pagesDir = join(outputDir, 'assets', 'pages');
  mkdirSync(pagesDir, { recursive: true });
  let zipNames = [];
  if (kind === 'html-zip') {
    try { zipNames = prepareZipHtml(sourcePath, renderDir); }
    catch (e) { warnings.push({ code: 'RENDER_PREPARE_FAILED', detail: String(e?.message || e).slice(0, 200) }); }
  }
  let chrome = null;
  let session = null;
  let rendered = 0;
  // 外部 Electron 窗口不能可靠导航到 file://：走本地回环静态服务（同转换链路的 HTTP 方式）。
  let httpServer = null;
  let assetRoot = '';
  let baseUrl = '';
  const token = randomBytes(12).toString('hex');
  try {
    if (kind === 'html-single') assetRoot = dirname(resolve(sourcePath));
    else if (kind === 'html-zip') assetRoot = renderDir;
    else assetRoot = join(renderDir, 'synthetic');
    const mime = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.ico': 'image/x-icon' };
    httpServer = createServer((req, res) => {
      try {
        const rawPath = decodeURIComponent(String(req.url || '').split('?')[0]);
        const prefix = `/s/${token}/`;
        if (!rawPath.startsWith(prefix)) { res.writeHead(404); res.end(); return; }
        const rel = rawPath.slice(prefix.length);
        const file = resolve(assetRoot, rel);
        if (!insideDir(assetRoot, file) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
        const ext = (file.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
        res.writeHead(200, { 'content-type': mime[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
        res.end(readFileSync(file));
      } catch { try { res.writeHead(500); res.end(); } catch {} }
    });
    await new Promise((ok, bad) => { httpServer.once('error', bad); httpServer.listen(0, '127.0.0.1', ok); });
    baseUrl = `http://127.0.0.1:${httpServer.address().port}/s/${token}`;
    chrome = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1, workerTitle: 'caiye-checkup-worker' });
    session = await chrome.openPage('about:blank');
    for (let i = 0; i < pages.length; i++) {
      if (isCanceled()) break;
      const page = pages[i];
      const rel = pageAssetRel(page.id);
      const outPath = join(outputDir, rel);
      page.evidence = page.evidence || { screenshot: null, screenshotError: null, scale: 1, imageW: 0, imageH: 0 };
      let url = null;
      let tmpHtml = null;
      try {
        if (kind === 'html-single') {
          url = `${baseUrl}/${encodeURIComponent(basename(sourcePath))}`;
        } else if (kind === 'html-zip') {
          const file = findPageFile(zipNames, page, renderDir);
          if (!file) throw new Error('找不到对应 HTML 页面文件');
          const relUrl = relative(assetRoot, file).split(sep).map(encodeURIComponent).join('/');
          url = `${baseUrl}/${relUrl}`;
        } else {
          // .rp：按 IR 几何合成静态预览用于证据标注
          mkdirSync(join(renderDir, 'synthetic'), { recursive: true });
          tmpHtml = join(renderDir, 'synthetic', `page-${safeStem(page.id)}.html`);
          writeFileSync(tmpHtml, synthPageHtml(page), 'utf8');
          url = `${baseUrl}/${encodeURIComponent(basename(tmpHtml))}`;
        }
        await session.navigate(url, 20000);
        await new Promise(r => setTimeout(r, 250));
        const dims = await session.evaluate(`(() => { const d = document.documentElement, b = document.body; return { w: Math.max(d ? d.scrollWidth : 0, b ? b.scrollWidth : 0, ${Math.max(1, Number(page.width) || 1)}), h: Math.max(d ? d.scrollHeight : 0, b ? b.scrollHeight : 0, ${Math.max(1, Number(page.height) || 1)}) }; })()`);
        let w = Math.max(1, Number(dims && dims.w) || Number(page.width) || 1440);
        let h = Math.max(1, Number(dims && dims.h) || Number(page.height) || 900);
        h = Math.min(h, 8000);
        const scale = w > 2000 ? 2000 / w : 1;
        // Windows 外壳的体检窗口是隐藏 Electron 窗口，CDP captureScreenshot 可能不出图；
        // 优先让外壳用 capturePage 截当前页，失败再退回 CDP（独立 Chrome / Mac 用后者）。
        let shot = null;
        if (shellControlConfig()) {
          const r = await capturePageViaShell(outPath, { width: w, height: h, scale, quality: 85 });
          if (r && r.ok) shot = { mode: 'shell' };
          else if (r && r.error) log('shell screenshot failed', r.error);
        }
        if (!shot) {
          try { await session.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); } catch {}
          const buf = await session.screenshot({ clip: { x: 0, y: 0, w, h, scale }, format: 'jpeg', captureBeyondViewport: true });
          writeFileSync(outPath, buf);
          shot = { mode: 'cdp' };
        }
        page.evidence = {
          screenshot: rel, screenshotError: h >= 8000 ? 'truncated' : null,
          scale, imageW: Math.round(w * scale), imageH: Math.round(h * scale),
        };
        rendered++;
      } catch (e) {
        if (isCanceled()) break;
        page.evidence = { ...(page.evidence || {}), screenshot: null, screenshotError: 'failed' };
        warnings.push({ code: 'SCREENSHOT_FAILED', detail: `页面「${page.name || page.id}」截图失败：${String(e?.message || e).slice(0, 160)}` });
        log('render page failed', page.id, e && e.message);
      }
    }
  } catch (e) {
    warnings.push({ code: 'RENDER_UNAVAILABLE', detail: `浏览器截图不可用：${String(e?.message || e).slice(0, 160)}` });
    for (const page of pages) {
      if (!page.evidence || !page.evidence.screenshot) page.evidence = { ...(page.evidence || {}), screenshot: null, screenshotError: 'failed' };
    }
  } finally {
    try { if (chrome) await chrome.close(); } catch {}
    try { if (session) await session.close(); } catch {}
    try { if (httpServer) await new Promise(r => httpServer.close(r)); } catch {}
  }
  return { warnings, rendered };
}

export default { renderIrPages };

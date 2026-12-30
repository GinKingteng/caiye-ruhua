#!/usr/bin/env node
// M7b 最小实现：.rp → Axure 官方 HTML（无头导出）→ Chrome 截图（首屏 + 整页）。
//
// 用法：
//   node scripts/fidelity/axure-official-preview.mjs --rp <file.rp> --out <dir>
//        [--version 9|11] [--viewport 1440x900] [--dpr 1] [--pages 页1,页2]
//   --out 目录可不存在（会创建）；其下 html/ 子目录必须尚不存在（避免与旧产物混淆）。
//   成功后写 <out>/report.json（同时打印到 stdout），截图在 <out>/ 下：
//     <页名>-first.png  视口首屏（默认 1440x900，dpr 1，与源页采集视口一致）
//     <页名>-full.png   整页（宽 = max(视口宽, 页面 scrollWidth)）；若高度 > 16000 则分片
//                       <页名>-full-0.png、-full-1.png …（report 里 segmented:true）
//
// 退出码（not-run 绝不能当 pass）：
//   0 = completed：官方 HTML 导出成功且所有页面首屏/整页截图成功
//   1 = failed：输入错误、输出目录冲突、导出失败、截图失败（report.error 有 code/message）
//   2 = not-run：本机运行时/组件不满足（缺 Axure 9/11、dotnet SDK、mono/运行时、Chrome 等）
//       report.status="not-run"、report.reason、report.requirements 说明缺什么；
//       上层（audit-metrics 等）必须把 exit 2 记为 not-run，不得计为 pass。
//
// 为什么不用 vendor 的 exportPrototype()：
//   authoring-workflow.mjs:137 在模块加载时就计算全部实现文件指纹，仓库裁剪掉
//   vendor/zee-rp/examples 后会在 import 时直接 ENOENT（examples/rp-language/native-adaptive-switch.rp1）。
//   exportPrototype:555-560 的核心就是 runAssemblyBridgeAsync({command:'export', version, args:[rp, target]})
//   （tools/native-assembly/bridge.mjs:436-494：定位 Axure 程序集→编译 Worker.cs→调用官方 HTML 生成管线→校验
//   start.html 与 data/document.js）。本脚本直接调用同一 bridge，不重复实现导出逻辑。
//
// 截图口径参考 vendor/zee-rp/scripts/preview-runtime.mjs:938-976 captureOfficialHtmlScreenshot
// （静态 HTTP 服务 + launchChrome + 等 $axure 就绪 + 截视口），但用独立实现以免依赖 authoring-workflow 链。

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectAxureRuntime } from './detect-axure-runtime.mjs';

const EXIT_OK = 0, EXIT_FAILED = 1, EXIT_NOT_RUN = 2;

const USAGE = `用法: node scripts/fidelity/axure-official-preview.mjs --rp <file.rp> --out <dir>
  [--version 9|11] [--viewport 1440x900] [--dpr 1] [--pages 页1,页2]

退出码: 0=completed  1=failed  2=not-run（环境不满足，不得当 pass）`;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon',
  '.eot': 'application/vnd.ms-fontobject', '.map': 'application/json',
};

const READY_EXPR = `(() => { try { const ax = window.$axure && window.$axure.internal ? window.$axure.internal(api => api) : null; return !!(ax && ax.pageData && ax.pageData.page && ax.globalVariableProvider); } catch (e) { return false; } })()`;
const INFO_EXPR = `(() => { const de = document.documentElement; const b = document.getElementById('base'); let base = null; if (b) { const r = b.getBoundingClientRect(); base = { x: r.x, y: r.y, width: r.width, height: r.height }; } return { title: document.title, scrollWidth: de.scrollWidth, scrollHeight: de.scrollHeight, bodyScrollHeight: document.body ? document.body.scrollHeight : 0, fonts: document.fonts ? document.fonts.status : null, base }; })()`;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function parseArgs(argv) {
  const a = { version: null, viewport: { width: 1440, height: 900 }, dpr: 1, pages: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--help' || k === '-h') { a.help = true; continue; }
    const next = () => { if (i + 1 >= argv.length) throw codedError('E_ARGS', `缺参数值：${k}`); return argv[++i]; };
    if (k === '--rp') a.rp = next();
    else if (k === '--out') a.out = next();
    else if (k === '--version') a.version = Number(next());
    else if (k === '--viewport') {
      const m = /^(\d+)x(\d+)$/.exec(next());
      if (!m) throw codedError('E_ARGS', '--viewport 需要 WxH，如 1440x900');
      a.viewport = { width: Number(m[1]), height: Number(m[2]) };
    } else if (k === '--dpr') a.dpr = Number(next());
    else if (k === '--pages') a.pages = next().split(',').map(s => s.trim()).filter(Boolean);
    else throw codedError('E_ARGS', `未知参数：${k}`);
  }
  if (!Number.isFinite(a.dpr) || a.dpr <= 0) throw codedError('E_ARGS', '--dpr 必须是正数');
  return a;
}

function fileSha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function startStaticServer(rootDir) {
  const realRoot = realpathSync(rootDir);
  const server = createServer((req, res) => {
    try {
      const reqPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      const rel = reqPath === '/' ? 'start.html' : reqPath.replace(/^\/+/, '');
      const full = realpathSync(resolve(realRoot, rel));
      if (!full.startsWith(realRoot + sep) || !statSync(full).isFile()) { res.writeHead(404).end(); return; }
      res.setHeader('Content-Type', MIME[extname(full).toLowerCase()] ?? 'application/octet-stream');
      createReadStream(full).on('error', () => res.destroy()).pipe(res);
    } catch { res.writeHead(404).end(); }
  });
  return server;
}

function listPages(htmlDir, filter) {
  const raw = readFileSync(join(htmlDir, 'data', 'document.js'), 'utf8');
  // 与 preview-runtime.mjs:891 officialPageTarget 同源：decodeAxureData 解析 sitemap.rootNodes
  return import('../../vendor/zee-rp/scripts/official-interactions.mjs').then(({ decodeAxureData }) => {
    const doc = decodeAxureData(raw);
    const stack = [...(doc.sitemap?.rootNodes || [])];
    const seen = new Set();
    const pages = [];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node?.children)) stack.push(...node.children);
      if (node?.pageName && /^[^/\\?#]+\.html$/i.test(node.url ?? '') && !seen.has(node.url)) {
        seen.add(node.url);
        pages.push({ name: node.pageName, url: node.url });
      }
    }
    if (!pages.length) throw codedError('E_PAGES', '官方 HTML 的 data/document.js 未解析出页面');
    if (filter && filter.length) {
      const sel = pages.filter(p => filter.includes(p.name) || filter.includes(p.url));
      if (!sel.length) throw codedError('E_PAGES', `--pages 未匹配到任何页面（可选：${pages.map(p => p.name).join('、')}）`);
      return sel;
    }
    return pages;
  });
}

async function captureOfficialHtmlShots({ htmlDir, outDir, viewport, dpr, filter, timeoutMs = 15000 }) {
  const { launchChrome } = await import('../../vendor/zee-rp/studio/cdp.mjs');
  const pages = await listPages(htmlDir, filter);
  const server = startStaticServer(htmlDir);
  const browser = await launchChrome({ headless: true, width: viewport.width, height: viewport.height, dpr });
  const results = [];
  try {
    await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
    const port = server.address().port;
    for (const p of pages) {
      const rec = { name: p.name, url: p.url, ok: false };
      const safe = String(p.name).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'page';
      try {
        const page = await browser.openPage(`http://127.0.0.1:${port}/${encodeURIComponent(p.url)}`);
        await page.waitForFunction(READY_EXPR, { timeoutMs, pollMs: 50 });
        await page.evaluate('document.fonts ? document.fonts.ready.catch(() => {}) : Promise.resolve()');
        await sleep(300);
        const info = await page.evaluate(INFO_EXPR);
        rec.info = info;
        const firstPng = join(outDir, `${safe}-first.png`);
        writeFileSync(firstPng, await page.screenshot({ format: 'png' }));
        rec.first = { path: firstPng, width: viewport.width, height: viewport.height };

        const metrics = await page.send('Page.getLayoutMetrics');
        const cs = metrics.cssContentSize || metrics.contentSize || {};
        const fullW = Math.max(viewport.width, Math.ceil(info.scrollWidth || 0), Math.ceil(cs.width || 0));
        const fullH = Math.max(viewport.height, Math.ceil(info.scrollHeight || 0), Math.ceil(info.bodyScrollHeight || 0), Math.ceil(cs.height || 0));
        const MAX_SINGLE = 16000, SEG = 8000;
        const pngs = [];
        let segmented = false;
        if (fullH <= MAX_SINGLE) {
          const fullPng = join(outDir, `${safe}-full.png`);
          writeFileSync(fullPng, await page.screenshot({ format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, w: fullW, h: fullH, scale: 1 } }));
          pngs.push(fullPng);
        } else {
          segmented = true;
          for (let y = 0, i = 0; y < fullH; y += SEG, i++) {
            const h = Math.min(SEG, fullH - y);
            const seg = join(outDir, `${safe}-full-${i}.png`);
            writeFileSync(seg, await page.screenshot({ format: 'png', captureBeyondViewport: true, clip: { x: 0, y, w: fullW, h, scale: 1 } }));
            pngs.push(seg);
          }
        }
        rec.full = { width: fullW, height: fullH, segmented, pngs };
        rec.ok = true;
        try { await page.close?.(); } catch {}
      } catch (e) {
        rec.error = { code: e && e.code || 'E_SHOT', message: String(e && e.message || e) };
      }
      results.push(rec);
    }
  } finally {
    try { await browser.close(); } catch {}
    try { server.close(); server.closeAllConnections?.(); } catch {}
  }
  return results;
}

function summarizeRuntime(runtime) {
  return {
    platform: runtime.platform,
    dotnet: {
      path: runtime.dotnet?.path, source: runtime.dotnet?.source, exists: runtime.dotnet?.exists,
      version: runtime.dotnet?.version, sdks: runtime.dotnet?.sdks, sdksOk: runtime.dotnet?.sdksOk, cscOk: runtime.dotnet?.cscOk,
      aspNetCoreOk: runtime.dotnet?.aspNetCoreOk, aspNetCoreApp: runtime.dotnet?.aspNetCoreApp,
    },
    chrome: runtime.chrome,
    axure: {
      9: runtime.axure?.['9'] && { appPath: runtime.axure['9'].appPath, entryExists: runtime.axure['9'].entryExists, shaMatch: runtime.axure['9'].shaMatch, ready: runtime.axure['9'].ready, missing: runtime.axure['9'].missing },
      11: runtime.axure?.['11'] && { appPath: runtime.axure['11'].appPath, entryExists: runtime.axure['11'].entryExists, shaMatch: runtime.axure['11'].shaMatch, ready: runtime.axure['11'].ready, missing: runtime.axure['11'].missing },
    },
    usable: runtime.usable,
  };
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(String(e.message || e)); console.error(USAGE); process.exit(EXIT_FAILED); }
  if (args.help) { console.log(USAGE); process.exit(EXIT_OK); }
  if (!args.rp || !args.out) { console.error(USAGE); process.exit(EXIT_FAILED); }

  const rpPath = resolve(args.rp);
  const outDir = resolve(args.out);
  const report = {
    tool: 'axure-official-preview', status: 'failed', startedAt: new Date().toISOString(),
    rp: { path: rpPath }, viewport: args.viewport, dpr: args.dpr, pages: [],
  };
  const emit = (status, exitCode) => {
    report.status = status;
    report.exitCode = exitCode;
    report.finishedAt = new Date().toISOString();
    try { mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n'); } catch {}
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exit(exitCode);
  };

  // 1) 输入
  try {
    if (!existsSync(rpPath) || !statSync(rpPath).isFile()) throw codedError('E_INPUT_RP', `找不到 .rp 文件：${rpPath}`);
    const head = readFileSync(rpPath).subarray(0, 8);
    const magic = head.subarray(0, 4).toString('hex');
    const fileVersion = magic === 'acef0900' ? 9 : magic === 'acef0b00' ? 11 : null;
    if (!fileVersion) throw codedError('E_INPUT_RP', `不是可识别的 Axure .rp（magic ${magic}）`);
    if (args.version && args.version !== fileVersion) throw codedError('E_INPUT_VERSION', `--version ${args.version} 与文件头 RP${fileVersion} 不一致（.rp 版本以文件头为准）`);
    report.version = fileVersion;
    report.rp = { path: rpPath, bytes: statSync(rpPath).size, sha256: fileSha256(rpPath), magic };
  } catch (e) {
    report.stage = 'input';
    report.error = { code: e.code || 'E_INPUT', message: String(e.message || e) };
    emit('failed', EXIT_FAILED);
    return;
  }

  // 2) 探测环境（不可用 → not-run，退出码 2）
  let runtime;
  try { runtime = await detectAxureRuntime(); }
  catch (e) {
    report.stage = 'detect';
    report.error = { code: 'E_DETECT', message: String(e && e.message || e) };
    emit('failed', EXIT_FAILED);
    return;
  }
  report.runtime = summarizeRuntime(runtime);
  if (!runtime.usable[report.version]) {
    const missing = runtime.axure[report.version]?.missing ?? [];
    report.reason = missing.join('；') || '本机不满足官方预览导出的运行条件';
    report.requirements = {
      version: report.version,
      missing,
      shouldExistInHost: report.version === 9
        ? ['/Applications/Axure RP 9.app（或 AXURE_APP_RP9）', 'Contents/Resources/Client.Mac.exe 命中 bridge SHA-256 白名单', 'App 自带 mono-6.8.0.105-s1/bin/mono-sgen', 'App Resources/Fonts/NunitoSans-*.ttf', '本机 dotnet SDK（编译 Worker.cs）', 'Chrome/Chromium（截图）']
        : ['/Applications/Axure RP 11.app（或 AXURE_APP_RP11）', 'Contents/MacOS/Client.Mac.dll 命中 bridge SHA-256 白名单', '本机 dotnet SDK 8+（编译 Worker.cs）与 Microsoft.AspNetCore.App 8+ 运行时', 'App Resources/Fonts/Inter-*.ttf', 'Chrome/Chromium（截图）'],
      note: 'not-run 不是 pass；补齐后重跑本脚本，成功会得到 status:"completed" 与 report.pages[].first/full 截图。',
    };
    emit('not-run', EXIT_NOT_RUN);
    return;
  }

  // 3) 输出目录：out 可创建；out/html 必须不存在
  const htmlDir = join(outDir, 'html');
  try {
    mkdirSync(outDir, { recursive: true });
    if (existsSync(htmlDir)) throw codedError('E_OUTPUT_EXISTS', `输出目录已存在：${htmlDir}（取一个新 --out，避免与旧官方 HTML 混淆）`);
  } catch (e) {
    report.stage = 'output';
    report.error = { code: e.code || 'E_OUTPUT', message: String(e.message || e) };
    emit('failed', EXIT_FAILED);
    return;
  }

  // 4) 官方 HTML 导出（bridge export：exportPrototype 内部同一调用）
  const tExport = Date.now();
  let exp;
  try {
    const { runAssemblyBridgeAsync } = await import('../../vendor/zee-rp/tools/native-assembly/bridge.mjs');
    exp = await runAssemblyBridgeAsync({ version: report.version, command: 'export', args: [rpPath, htmlDir] });
  } catch (e) {
    report.stage = 'export';
    report.error = { code: e.code || 'E_EXPORT', message: String(e && e.message || e) };
    try { const { closeAssemblyDaemons } = await import('../../vendor/zee-rp/tools/native-assembly/bridge.mjs'); await closeAssemblyDaemons(); } catch {}
    emit('failed', EXIT_FAILED);
    return;
  }
  report.export = { htmlDir: exp.output, entry: exp.entry, generatorSettings: exp.generatorSettings, elapsedMs: Date.now() - tExport, identity: exp.identity };

  // 5) Chrome 截图
  const tShots = Date.now();
  let shots = [];
  try {
    shots = await captureOfficialHtmlShots({ htmlDir: exp.output, outDir, viewport: args.viewport, dpr: args.dpr, filter: args.pages });
  } catch (e) {
    report.stage = 'shots';
    report.error = { code: e.code || 'E_SHOT', message: String(e && e.message || e) };
    try { const { closeAssemblyDaemons } = await import('../../vendor/zee-rp/tools/native-assembly/bridge.mjs'); await closeAssemblyDaemons(); } catch {}
    emit('failed', EXIT_FAILED);
    return;
  }
  report.shotsElapsedMs = Date.now() - tShots;
  report.pages = shots;
  try { const { closeAssemblyDaemons } = await import('../../vendor/zee-rp/tools/native-assembly/bridge.mjs'); await closeAssemblyDaemons(); } catch {}
  const bad = shots.filter(s => !s.ok);
  if (bad.length || !shots.length) {
    report.stage = 'shots';
    report.error = { code: 'E_SHOT', message: `${bad.length}/${shots.length} 页截图失败：` + bad.map(b => `${b.name}: ${b.error?.message || 'unknown'}`).join('；') };
    emit('failed', EXIT_FAILED);
    return;
  }
  report.source = 'axure-official-html';
  emit('completed', EXIT_OK);
}

main().catch(e => {
  process.stdout.write(JSON.stringify({ tool: 'axure-official-preview', status: 'failed', error: { code: e && e.code || 'E_UNEXPECTED', message: String(e && e.stack || e) } }, null, 2) + '\n');
  process.exit(EXIT_FAILED);
});

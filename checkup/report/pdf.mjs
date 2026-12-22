/**
 * 裁页入画 · 原型体检 —— PDF 打印与导出格式落盘
 *
 * renderPdf(htmlPath, outPdfPath, opts)：
 *   1) 优先调用外部 Chrome / Chromium（无头模式，不走网络）：
 *        <chrome> --headless=new --disable-gpu --no-pdf-header-footer --print-to-pdf=<out> file://<html>
 *      浏览器路径：opts.chromePath → 环境变量 → 各平台常见路径；超时默认 60s。
 *   2) 无 Chrome / 打印失败时，若外壳打印控制口可用（opts.shellBridge 或 CAIYE_SHELL_CONTROL）：
 *        syncShellOutDir(报告目录) + printPdfViaShell(htmlPath, outPdfPath)（Windows/Electron 外壳主进程打印）。
 *   3) 全部不可用/失败：返回 { ok:false, error, code:'PDF_FAILED', bridgeUnavailable }，绝不抛出。
 *
 * exportFormats(dir, { formats, model, html, docxBuffer, opts })：把 html/docx/pdf 原子写入 dir，
 * 返回 { ok, files:{html?,docx?,pdf?}, failed:[{format,code,detail}], warnings:[{code,detail}] }。
 * 不依赖第三方 npm 包。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { renderReportHtml } from './html.mjs';
import { buildDocx } from './docx.mjs';
import { shellBridgeAvailable, syncShellOutDir, printPdfViaShell } from './shell-bridge.mjs';

const PDF_TIMEOUT_MS = 60000;
const MIN_PDF_BYTES = 100;

function isFile(p) {
  try { return !!p && fs.statSync(p).isFile(); } catch { return false; }
}

/** 候选 Chrome/Chromium/Edge 可执行文件路径（按优先级，存在性由 findChrome 校验） */
export function chromeCandidates(opts = {}) {
  const list = [];
  const push = p => { if (typeof p === 'string' && p.trim()) list.push(p.trim()); };
  push(opts.chromePath);
  push(opts.chrome);
  for (const envName of ['CAIYE_CHROME_PATH', 'CHROME_PATH', 'PUPPETEER_EXECUTABLE_PATH', 'CHROME_BIN']) {
    push(process.env[envName]);
  }
  const platform = opts.platform || process.platform;
  if (platform === 'darwin') {
    push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    push('/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary');
    push('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
    push(path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  } else if (platform === 'win32') {
    const roots = [
      process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA,
      process.env.PROGRAMW6432, 'C:\\Program Files', 'C:\\Program Files (x86)',
    ].filter(Boolean);
    for (const r of roots) {
      push(path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      push(path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      push(path.join(r, 'Chromium', 'Application', 'chrome.exe'));
      push(path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
    }
  } else {
    push('/usr/bin/google-chrome');
    push('/usr/bin/google-chrome-stable');
    push('/usr/bin/chromium');
    push('/usr/bin/chromium-browser');
    push('/snap/bin/chromium');
    push('/usr/bin/microsoft-edge');
    push('/usr/bin/microsoft-edge-stable');
  }
  const seen = new Set();
  return list.filter(p => { if (seen.has(p)) return false; seen.add(p); return true; });
}

/** 找到第一个存在的 Chrome/Chromium；没有返回 null */
export function findChrome(opts = {}) {
  for (const p of chromeCandidates(opts)) {
    if (isFile(p)) return p;
  }
  return null;
}

function isPdfFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size < MIN_PDF_BYTES) return false;
    const fd = fs.openSync(p, 'r');
    try {
      const head = Buffer.alloc(5);
      const n = fs.readSync(fd, head, 0, 5, 0);
      return n === 5 && head.toString('latin1') === '%PDF-';
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function cleanupTarget(tmpPath, tmpProfile) {
  try { if (tmpPath) fs.rmSync(tmpPath, { force: true }); } catch {}
  try { if (tmpProfile) fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
}

function spawnChromePrint(chromePath, htmlPath, outPath, opts = {}) {
  return new Promise(resolve => {
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PDF_TIMEOUT_MS;
    let tmpProfile = null;
    let tmpOut = null;
    let done = false;
    let timedOut = false;
    let stderr = '';
    let child = null;
    const finish = r => {
      if (done) return;
      done = true;
      try { clearTimeout(timer); } catch {}
      if (!r.ok) cleanupTarget(tmpOut, tmpProfile);
      else cleanupTarget(tmpProfile, null);
      resolve(r);
    };
    let timer;
    try {
      tmpProfile = path.join(os.tmpdir(), `caiye-chrome-${randomBytes(6).toString('hex')}`);
      fs.mkdirSync(tmpProfile, { recursive: true });
      tmpOut = `${outPath}.tmp-${randomBytes(4).toString('hex')}.pdf`;
      try { fs.rmSync(tmpOut, { force: true }); } catch {}
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const fileUrl = pathToFileURL(path.resolve(htmlPath)).href;
      const args = [
        '--headless=new',
        '--disable-gpu',
        '--no-pdf-header-footer',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--disable-default-apps',
        '--mute-audio',
        `--user-data-dir=${tmpProfile}`,
        `--print-to-pdf=${tmpOut}`,
        fileUrl,
      ];
      child = spawn(chromePath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.on('data', d => {
        stderr += d.toString('utf8');
        if (stderr.length > 16 * 1024) stderr = stderr.slice(-8 * 1024);
      });
      child.on('error', e => finish({ ok: false, error: `Chrome 启动失败：${String(e?.message || e)}` }));
      child.on('close', code => {
        if (timedOut) return finish({ ok: false, error: `Chrome 打印超时（${timeoutMs}ms）` });
        if (!isPdfFile(tmpOut)) {
          const tail = stderr.trim().split('\n').filter(Boolean).pop() || `退出码 ${code}`;
          return finish({ ok: false, error: `Chrome 未生成有效 PDF（${String(tail).slice(0, 300)}）` });
        }
        try {
          fs.renameSync(tmpOut, outPath);
          return finish({ ok: true, via: 'chrome' });
        } catch (e) {
          return finish({ ok: false, error: `PDF 写入失败：${String(e?.message || e)}` });
        }
      });
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch {}
        finish({ ok: false, error: `Chrome 打印超时（${timeoutMs}ms）` });
      }, timeoutMs);
    } catch (e) {
      finish({ ok: false, error: `Chrome 打印准备失败：${String(e?.message || e)}` });
    }
  });
}

/**
 * 把 HTML 打印为 PDF。
 * @param {string} htmlPath 报告 HTML 绝对路径（必须已存在）
 * @param {string} outPdfPath 目标 PDF 绝对路径
 * @param {object} [opts] { chromePath, timeoutMs, shellBridge (false 禁用 / object {controlUrl,token} / true 自动), pdfOptions }
 * @returns {Promise<{ok:true, via:'chrome'|'shell'} | {ok:false, error:string, code:'PDF_FAILED', bridgeUnavailable:boolean}>}
 */
export async function renderPdf(htmlPath, outPdfPath, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : PDF_TIMEOUT_MS;
  let htmlErr = '';
  try {
    if (typeof htmlPath !== 'string' || !htmlPath) htmlErr = '缺少 HTML 路径';
    else if (!isFile(path.resolve(htmlPath))) htmlErr = `HTML 文件不存在：${htmlPath}`;
  } catch (e) { htmlErr = String(e?.message || e); }
  if (htmlErr) {
    return { ok: false, error: htmlErr, code: 'PDF_FAILED', bridgeUnavailable: !shellBridgeAvailable() };
  }
  const absHtml = path.resolve(htmlPath);
  const absOut = path.resolve(String(outPdfPath || ''));
  if (!outPdfPath) return { ok: false, error: '缺少 PDF 输出路径', code: 'PDF_FAILED', bridgeUnavailable: false };

  // 1) 外部 Chrome/Chromium
  let chromeError = '';
  const chrome = findChrome(options);
  if (!chrome) chromeError = '未找到可用的 Chrome / Chromium / Edge 浏览器';
  else {
    const r = await spawnChromePrint(chrome, absHtml, absOut, options);
    if (r.ok) return { ok: true, via: 'chrome' };
    chromeError = r.error || 'Chrome 打印失败';
  }

  // 2) 外壳打印控制口（Windows/Electron 外壳主进程）
  const sb = options.shellBridge;
  const shellOverride = sb && typeof sb === 'object' ? sb : null;
  const shellReady = sb !== false && shellBridgeAvailable(shellOverride);
  let shellError = '';
  if (shellReady) {
    try {
      const outDir = path.dirname(absOut);
      await syncShellOutDir(outDir, shellOverride);
      const ok = await printPdfViaShell(absHtml, absOut, {
        ...(shellOverride || {}),
        timeoutMs,
        pdfOptions: options.pdfOptions,
      });
      if (ok && isFile(absOut) && fs.statSync(absOut).size > 0) {
        // 外壳写入的 PDF 应含 %PDF- 头；若外壳返回成功但内容异常则以失败处理
        if (isPdfFile(absOut)) return { ok: true, via: 'shell' };
        shellError = '外壳返回成功但生成的文件不是有效 PDF';
      } else {
        shellError = '外壳打印失败或超时';
      }
    } catch (e) {
      shellError = `外壳打印失败：${String(e?.message || e)}`;
    }
  } else {
    shellError = sb === false ? '已禁用外壳打印' : '未检测到外壳打印控制口（CAIYE_SHELL_CONTROL）';
  }

  try { fs.rmSync(absOut, { force: true }); } catch {}
  const bridgeUnavailable = !shellReady;
  const parts = [chromeError, shellError].filter(Boolean);
  return {
    ok: false,
    error: parts.join('；') || 'PDF 生成失败',
    code: 'PDF_FAILED',
    bridgeUnavailable,
  };
}

/** 原子写：同目录 .tmp-<hex> + rename */
export function writeFileAtomic(target, data) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
  return target;
}

/**
 * 把报告（或规范文档）按 formats 写入目录。
 * @param {string} dir 报告目录（含 assets/）
 * @param {{formats?: string[], model?: object, html?: string, docxBuffer?: Buffer, opts?: object}} args
 *   - html 未传时，若给 model 则用 renderReportHtml(model)（spec 模式自动识别 model.kind）
 *   - docxBuffer 未传时，若给 model 则用 buildDocx(model,{assetsDir})
 *   - PDF 总是打印目录内的 report.html（调用前须先写 html）
 * @returns {Promise<{ok:boolean, files:object, failed:Array, warnings:Array}>}
 */
export async function exportFormats(dir, { formats = ['html', 'docx', 'pdf'], model = null, html = null, docxBuffer = null, opts = {} } = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const files = { html: null, docx: null, pdf: null };
  const failed = [];
  const warnings = [];
  const baseDir = path.resolve(String(dir || '.'));
  let want;
  if (Array.isArray(formats)) want = formats.map(f => String(f).toLowerCase());
  else want = ['html', 'docx', 'pdf'];
  const wantSet = new Set(want);
  try { fs.mkdirSync(baseDir, { recursive: true }); } catch {}
  const assetsDir = options.assetsDir || (typeof options.assets === 'string' ? options.assets : options.assets?.dir) || path.join(baseDir, 'assets');
  const names = {
    html: options.names?.html || 'report.html',
    docx: options.names?.docx || 'report.docx',
    pdf: options.names?.pdf || 'report.pdf',
  };

  if (wantSet.has('html')) {
    try {
      const content = html != null ? String(html) : renderReportHtml(model || {}, { ...(options.htmlOpts || {}) });
      writeFileAtomic(path.join(baseDir, names.html), Buffer.from(content, 'utf8'));
      files.html = names.html;
    } catch (e) {
      failed.push({ format: 'html', code: 'EXPORT_FAILED', detail: String(e?.message || e) });
    }
  }

  if (wantSet.has('docx')) {
    try {
      const buf = docxBuffer != null
        ? Buffer.from(docxBuffer)
        : buildDocx(model || {}, { assetsDir, ...(options.docxOpts || {}) });
      writeFileAtomic(path.join(baseDir, names.docx), buf);
      files.docx = names.docx;
    } catch (e) {
      failed.push({ format: 'docx', code: 'EXPORT_FAILED', detail: String(e?.message || e) });
    }
  }

  if (wantSet.has('pdf')) {
    const htmlPath = path.join(baseDir, names.html);
    const pdfPath = path.join(baseDir, names.pdf);
    if (!isFile(htmlPath)) {
      const detail = `缺少 ${names.html}，无法打印 PDF`;
      failed.push({ format: 'pdf', code: 'PDF_FAILED', detail });
      warnings.push({ code: 'PDF_FAILED', detail });
      if (!shellBridgeAvailable(options.shellBridge && typeof options.shellBridge === 'object' ? options.shellBridge : undefined)) {
        warnings.push({ code: 'NO_PRINT_BRIDGE', detail: '未检测到可用的 Chrome/Chromium，且外壳打印控制口不可用' });
      }
    } else {
      const r = await renderPdf(htmlPath, pdfPath, options);
      if (r.ok) {
        files.pdf = names.pdf;
      } else {
        const detail = r.error || 'PDF 生成失败';
        failed.push({ format: 'pdf', code: 'PDF_FAILED', detail });
        warnings.push({ code: 'PDF_FAILED', detail });
        if (r.bridgeUnavailable) {
          warnings.push({ code: 'NO_PRINT_BRIDGE', detail: '未检测到可用的 Chrome/Chromium，且外壳打印控制口不可用' });
        }
      }
    }
  }

  return { ok: failed.length === 0, files, failed, warnings };
}

export default { renderPdf, findChrome, chromeCandidates, exportFormats, writeFileAtomic };

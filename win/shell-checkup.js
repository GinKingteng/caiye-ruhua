'use strict';
/**
 * win/shell-checkup.js —— 裁页入画 Windows 外壳「原型体检」共享逻辑。
 *
 * 由 win/main.js（正式外壳）与 scripts/ci-electron-host.js（CI 替身宿主）共同 require，
 * 负责：
 *   1. 第二隐藏窗口 `caiye-checkup-worker`（独立 session partition `caiye-checkup`，
 *      阻断外联请求 / 拒绝权限申请 / 拒绝新窗口）；
 *   2. 本地控制口 HTTP 服务（127.0.0.1 随机端口 + 随机 token），只有四条路由：
 *        GET  /health                     → { ok:true }
 *        POST /set-out   { dir }          → 校验绝对路径后设为 allowedOut（{ dir } 也接受）
 *        POST /print-pdf { htmlPath, outPath, ... } → 用隐藏窗口 loadFile + printToPDF 写 PDF
 *      （/print-pdf 的字段同时接受 html / out 别名；headerTemplate/footerTemplate 等原样透传）
 *      POST 需带 token（见 TOKEN_HEADERS：x-caiye-token / caiye-shell-token /
 *      x-caiye-shell-token / authorization: Bearer <token>）。
 *   3. out 目录归属校验：/print-pdf 的 html 与 out 必须严格位于 allowedOut 内
 *      （insidePath）；allowedOut 为空 → 403 E_OUT_UNSET；越界 → 403 E_OUT_NOT_ALLOWED。
 *      这是异步 JS 渲染无法取得页面 bbox 时的第二道防线（见技术方案 §2.11 / §7.6）。
 *
 * 约定：
 *   - 本模块不向 stdout 打印任何内容；`CAIYE_SHELL_READY {"controlUrl":"…","token":"…"}`
 *     约定行只由 scripts/ci-electron-host.js 在 ready() 之后打印。
 *   - `allowedOut` 初始值 = 构造参数 outDir（通常是外部传入的 PROTO_OUT，须为绝对路径），
 *     之后由服务端 `syncShellOutDir` 通过 POST /set-out 同步（/api/outdir 切换后再次同步）。
 *   - 打印完成后把隐藏窗口导航回 MARK_URL 标记页：保证后续任务与 CI 再次通过
 *     /json/list 的 title/url 找到同一个 target（targetId 缓存复用，见 §10.7）。
 *
 * 用法：
 *   const { createCheckupShell } = require('./shell-checkup.js');
 *   const shell = createCheckupShell({ BrowserWindow, app, ipcMain, fs, path, outDir });
 *   const { controlUrl, token } = await shell.ready();
 *   // 把 controlUrl / token 以环境变量 CAIYE_SHELL_CONTROL / CAIYE_SHELL_TOKEN 传给 server.mjs
 *   // 退出时：await shell.stop()
 *
 * 依赖缺失时（没有传 BrowserWindow 等）抛中文可读错误，由调用方 try/catch 决定降级或退出。
 */

const cryptoMod = require('node:crypto');
const fsMod = require('node:fs');
const pathMod = require('node:path');
const httpMod = require('node:http');

const MARK_TITLE = 'caiye-checkup-worker';
const MARK_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  `<!doctype html><title>${MARK_TITLE}</title><body></body>`,
);

/** /print-pdf 与 /set-out 的鉴权头（兼容 shell-bridge 的 `CAIYE_SHELL_TOKEN` 约定）。 */
const TOKEN_HEADERS = Object.freeze([
  'x-caiye-token',
  'caiye-shell-token',
  'x-caiye-shell-token',
  'x-caiye-shell-token-value',
]);

const BODY_LIMIT = 64 * 1024;
const PRINT_TIMEOUT_MS = 60000;
const RESTORE_TIMEOUT_MS = 10000;

/** 路径 target 是否严格位于 root 内（root 自身不算）；Windows 下按小写比较盘符与目录名。 */
function insidePath(root, target, pathImpl = pathMod, caseInsensitive = process.platform === 'win32') {
  if (typeof root !== 'string' || typeof target !== 'string' || !root || !target) return false;
  if (!pathImpl.isAbsolute(root) || !pathImpl.isAbsolute(target)) return false;
  let r = pathImpl.resolve(root);
  let t = pathImpl.resolve(target);
  if (caseInsensitive) {
    r = r.toLowerCase();
    t = t.toLowerCase();
  }
  const rel = pathImpl.relative(r, t);
  if (!rel) return false;
  if (rel === '..' || rel.startsWith('..' + pathImpl.sep) || pathImpl.isAbsolute(rel)) return false;
  return true;
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function sendJson(res, status, obj) {
  try {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch { /* 连接已断开 */ }
}

function readJsonBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (status, message) => {
      if (done) return;
      done = true;
      const e = new Error(message);
      e.status = status;
      reject(e);
    };
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        fail(413, '请求体过大');
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        const v = JSON.parse(text);
        if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 }));
        resolve(v);
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

function hasValidToken(req, token) {
  if (!token) return false;
  const headers = req.headers || {};
  const given = [];
  for (const name of TOKEN_HEADERS) {
    const v = headers[name];
    if (typeof v === 'string' && v) given.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x) given.push(x);
  }
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) given.push(m[1]);
  }
  let ok = false;
  for (const v of given) {
    if (v.length === token.length) {
      try {
        if (cryptoMod.timingSafeEqual(Buffer.from(v, 'utf8'), Buffer.from(token, 'utf8'))) ok = true;
      } catch { /* 长度不同（多字节）按不等处理 */ }
    }
  }
  return ok;
}

/**
 * 创建体检外壳控制器。
 * @param {object} opts
 * @param {Function} opts.BrowserWindow Electron BrowserWindow 构造器（必填）
 * @param {object} [opts.app] Electron app（保留接口对称，当前未直接使用）
 * @param {object} [opts.ipcMain] 保留
 * @param {object} [opts.fs] node:fs 兼容对象（默认 require('node:fs')；用于写 PDF 文件）
 * @param {object} [opts.path] node:path 兼容对象
 * @param {string} [opts.outDir] 初始允许根（通常是 PROTO_OUT；非绝对路径则忽略，保持未设置）
 * @param {Function} [opts.log] 日志函数（只记录非敏感信息：端口、outDir 等；不会打印 token）
 * @param {object} [opts.http] node:http 兼容对象（测试注入）
 * @param {object} [opts.crypto] node:crypto 兼容对象（测试注入）
 * @returns {{workerWindow:object|null, controlUrl:string|null, token:string,
 *   allowedOut:string|null, ready:Function, setOutDir:Function, stop:Function}}
 */
function createCheckupShell(opts = {}) {
  const {
    BrowserWindow,
    app: _app,
    ipcMain: _ipcMain,
    fs: fsImpl,
    path: pathImpl,
    outDir,
    log: logFn,
    http: httpImpl,
    crypto: cryptoImpl,
  } = opts;

  if (typeof BrowserWindow !== 'function') {
    throw new Error('缺少 Electron BrowserWindow：无法创建体检专用隐藏窗口（win/shell-checkup.js 需要主进程传入 BrowserWindow）');
  }
  void _app; void _ipcMain;

  const fs = fsImpl || fsMod;
  const p = pathImpl || pathMod;
  const http = httpImpl || httpMod;
  const crypto = cryptoImpl || cryptoMod;
  const log = typeof logFn === 'function' ? logFn : () => {};

  const token = crypto.randomBytes(16).toString('hex');
  let workerWindow = null;
  let server = null;
  let controlUrl = null;
  let listeningPort = 0;
  let allowedOut = (typeof outDir === 'string' && outDir.trim() && p.isAbsolute(outDir)) ? p.resolve(outDir) : null;
  let stopping = false;
  let printChain = Promise.resolve();

  function setOutDir(dir) {
    if (typeof dir !== 'string' || !dir.trim() || !p.isAbsolute(dir)) {
      return { ok: false, status: 400, code: 'E_PATH', error: '输出目录需要绝对路径', hint: '只接受绝对路径目录' };
    }
    allowedOut = p.resolve(dir);
    log('[checkup-shell] 输出目录已同步', allowedOut);
    return { ok: true, outDir: allowedOut };
  }

  function isolateSession(win) {
    try {
      const wc = win && win.webContents;
      const ses = wc && wc.session;
      if (wc && typeof wc.setWindowOpenHandler === 'function') {
        wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      }
      if (!ses) return;
      if (typeof ses.setProxy === 'function') {
        try {
          const r = ses.setProxy({ proxyRules: 'http=127.0.0.1:1;https=127.0.0.1:1' });
          if (r && typeof r.catch === 'function') r.catch(() => {});
        } catch { /* 旧版本 Electron 可能不支持，忽略 */ }
      }
      if (ses.webRequest && typeof ses.webRequest.onBeforeRequest === 'function') {
        ses.webRequest.onBeforeRequest((details, callback) => {
          const u = String((details && details.url) || '');
          const isNetwork = /^(https?|wss?):/i.test(u);
          const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(u)
            || /^wss?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(u);
          callback({ cancel: isNetwork && !isLoopback });
        });
      }
      if (typeof ses.setPermissionRequestHandler === 'function') {
        ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      }
      if (typeof ses.setPermissionCheckHandler === 'function') {
        ses.setPermissionCheckHandler(() => false);
      }
    } catch (e) {
      log('[checkup-shell] 会话隔离设置失败（继续，但外联防护可能不完整）', String(e && e.message || e));
    }
  }

  async function doPrint({ htmlAbs, outAbs, pdfOptions }) {
    const w = workerWindow;
    if (!w || !w.webContents) throw new Error('体检窗口不可用');
    if (typeof w.isDestroyed === 'function' && w.isDestroyed()) throw new Error('体检窗口已被销毁');
    try {
      await withTimeout(w.webContents.loadFile(htmlAbs), PRINT_TIMEOUT_MS, '加载报告页面超时');
      if (typeof w.webContents.printToPDF !== 'function') throw new Error('当前 Electron 不支持 printToPDF');
      const buf = await withTimeout(w.webContents.printToPDF(pdfOptions), PRINT_TIMEOUT_MS, '打印 PDF 超时');
      if (!buf || !buf.length) throw new Error('printToPDF 返回空数据');
      const dir = p.dirname(outAbs);
      if (fs.mkdirSync) fs.mkdirSync(dir, { recursive: true });
      const tmp = outAbs + '.tmp';
      fs.writeFileSync(tmp, buf);
      try {
        fs.renameSync(tmp, outAbs);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw e;
      }
      return buf.length;
    } finally {
      // 还原标记页：target 仍存活，下次 /json/list 还能按 title/url 找到（targetId 复用）。
      try {
        await withTimeout(w.webContents.loadURL(MARK_URL), RESTORE_TIMEOUT_MS, '还原体检标记页超时');
      } catch { /* 还原失败不覆盖主结果 */ }
    }
  }

  function enqueuePrint(task) {
    const run = printChain.then(() => task());
    printChain = run.then(() => {}, () => {});
    return run;
  }

  async function handlePrintPdf(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, code: 'E_PATH', error: String(e.message || '请求体不合法'), hint: '请检查控制口请求' });
    }
    const htmlRaw = body.htmlPath !== undefined ? body.htmlPath : body.html;
    const outRaw = body.outPath !== undefined ? body.outPath : body.out;
    if (typeof htmlRaw !== 'string' || !htmlRaw || typeof outRaw !== 'string' || !outRaw) {
      return sendJson(res, 400, { ok: false, code: 'E_PATH', error: '缺少 html/out 路径', hint: '需要 htmlPath 与 outPath（绝对路径）' });
    }
    if (!p.isAbsolute(htmlRaw) || !p.isAbsolute(outRaw)) {
      return sendJson(res, 400, { ok: false, code: 'E_PATH', error: '文件路径不合法：必须是绝对路径', hint: '只接受绝对路径' });
    }
    const htmlAbs = p.resolve(htmlRaw);
    const outAbs = p.resolve(outRaw);
    if (!allowedOut) {
      return sendJson(res, 403, { ok: false, code: 'E_OUT_UNSET', error: '输出目录尚未同步', hint: '外壳尚未同步输出目录（请先由服务端 POST /set-out）' });
    }
    if (!insidePath(allowedOut, htmlAbs, p) || !insidePath(allowedOut, outAbs, p)) {
      return sendJson(res, 403, { ok: false, code: 'E_OUT_NOT_ALLOWED', error: '路径不在允许的输出目录内', hint: '只允许操作已同步输出目录内的文件' });
    }
    const pdfOptions = { printBackground: true, pageSize: 'A4', preferCSSPageSize: false, displayHeaderFooter: true };
    for (const k of ['headerTemplate', 'footerTemplate', 'landscape', 'scale', 'margins', 'preferCSSPageSize', 'displayHeaderFooter', 'pageSize', 'printBackground']) {
      if (body[k] !== undefined) pdfOptions[k] = body[k];
    }
    try {
      const bytes = await enqueuePrint(() => doPrint({ htmlAbs, outAbs, pdfOptions }));
      return sendJson(res, 200, { ok: true, bytes, outPath: outAbs });
    } catch (e) {
      const msg = String(e && e.message || e);
      log('[checkup-shell] print-pdf 失败', msg);
      return sendJson(res, 500, { ok: false, code: 'E_PDF_FAILED', error: `PDF 生成失败：${msg}`, hint: '可改用仅 HTML/Word 导出，或查看外壳日志' });
    }
  }

  function handleRequest(req, res) {
    let u;
    try {
      u = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, code: 'E_PATH', error: '请求地址不合法', hint: '只支持 /health、/set-out、/print-pdf、/capture-page' });
    }
    const pathname = u.pathname;
    if (pathname === '/health') {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, hasOut: !!allowedOut });
      res.setHeader('allow', 'GET');
      return sendJson(res, 405, { ok: false, error: '方法不允许', hint: 'GET /health' });
    }
    if (pathname !== '/set-out' && pathname !== '/print-pdf' && pathname !== '/capture-page') {
      return sendJson(res, 404, { ok: false, error: '没有这个控制口路由', hint: '只支持 /health、/set-out、/print-pdf、/capture-page' });
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return sendJson(res, 405, { ok: false, error: '方法不允许', hint: `POST ${pathname}` });
    }
    if (!hasValidToken(req, token)) {
      return sendJson(res, 401, { ok: false, code: 'E_AUTH', error: '控制口令牌无效', hint: '检查 CAIYE_SHELL_TOKEN 请求头' });
    }
    if (pathname === '/set-out') {
      readJsonBody(req).then((body) => {
        const dir = body.outDir !== undefined ? body.outDir : body.dir;
        const r = setOutDir(dir);
        if (!r.ok) return sendJson(res, r.status, r);
        return sendJson(res, 200, { ok: true, outDir: r.outDir });
      }).catch((e) => {
        sendJson(res, e.status || 400, { ok: false, code: 'E_PATH', error: String(e.message || '请求体不合法'), hint: '请求体为 {"dir":"<绝对路径>"}' });
      });
      return;
    }
    if (pathname === '/capture-page') {
      handleCapturePage(req, res);
      return;
    }
    handlePrintPdf(req, res);
  }

  async function handleCapturePage(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, code: 'E_PATH', error: String(e.message || '请求体不合法'), hint: '请检查控制口请求' });
    }
    const outRaw = body.outPath !== undefined ? body.outPath : body.out;
    if (typeof outRaw !== 'string' || !outRaw) {
      return sendJson(res, 400, { ok: false, code: 'E_PATH', error: '缺少 out 路径', hint: '需要 outPath（绝对路径）' });
    }
    if (!p.isAbsolute(outRaw)) {
      return sendJson(res, 400, { ok: false, code: 'E_PATH', error: '文件路径不合法：必须是绝对路径', hint: '只接受绝对路径' });
    }
    const outAbs = p.resolve(outRaw);
    if (!allowedOut) {
      return sendJson(res, 403, { ok: false, code: 'E_OUT_UNSET', error: '输出目录尚未同步', hint: '外壳尚未同步输出目录（请先由服务端 POST /set-out）' });
    }
    if (!insidePath(allowedOut, outAbs, p)) {
      return sendJson(res, 403, { ok: false, code: 'E_OUT_NOT_ALLOWED', error: '路径不在允许的输出目录内', hint: '只允许写入已同步输出目录内的文件' });
    }
    const w = workerWindow;
    if (!w || !w.webContents || (typeof w.isDestroyed === 'function' && w.isDestroyed())) {
      return sendJson(res, 500, { ok: false, code: 'E_CAPTURE_FAILED', error: '体检窗口不可用', hint: '请重试或只看 HTML/Word 导出' });
    }
    const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
    const width = Math.max(1, Math.min(8000, Math.round(num(body.width, 1440))));
    const height = Math.max(1, Math.min(8000, Math.round(num(body.height, 900))));
    const scale = Math.max(0.05, Math.min(1, num(body.scale, 1)));
    const quality = Math.max(30, Math.min(95, Math.round(num(body.quality, 85))));
    let orig = null;
    try {
      try {
        const b = w.getContentBounds();
        if (b && b.width > 0 && b.height > 0) orig = { width: b.width, height: b.height };
      } catch {}
      try { w.setContentSize(width, height); } catch {}
      await new Promise(r => setTimeout(r, 150));
      const img = await withTimeout(w.webContents.capturePage(), 20000, '页面截图超时');
      if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) {
        throw new Error('capturePage 返回空图');
      }
      const outImg = scale < 0.999 ? img.resize({ width: Math.max(1, Math.round(width * scale)) }) : img;
      const buf = outImg.toJPEG(quality);
      if (!buf || !buf.length) throw new Error('截图数据为空');
      const dir = p.dirname(outAbs);
      if (fs.mkdirSync) fs.mkdirSync(dir, { recursive: true });
      const tmp = outAbs + '.tmp';
      fs.writeFileSync(tmp, buf);
      try { fs.renameSync(tmp, outAbs); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
      return sendJson(res, 200, { ok: true, bytes: buf.length, outPath: outAbs, width: Math.round(width * scale), height: Math.round(height * scale) });
    } catch (e) {
      const msg = String(e && e.message || e);
      log('[checkup-shell] capture-page 失败', msg);
      return sendJson(res, 500, { ok: false, code: 'E_CAPTURE_FAILED', error: `页面截图失败：${msg}`, hint: '可重试或仅用 HTML/Word 导出' });
    } finally {
      if (orig) { try { w.setContentSize(orig.width, orig.height); } catch {} }
    }
  }

  async function ready() {
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      if (stopping) throw new Error('体检外壳已停止');
      workerWindow = new BrowserWindow({
        show: false,
        paintWhenInitiallyHidden: true,
        width: 1440,
        height: 900,
        title: MARK_TITLE,
        webPreferences: {
          paintWhenInitiallyHidden: true,
          backgroundThrottling: false,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: false,
          spellcheck: false,
          partition: 'caiye-checkup',
        },
      });
      isolateSession(workerWindow);
      await withTimeout(workerWindow.loadURL(MARK_URL), 15000, '体检窗口初始化超时');

      server = http.createServer(handleRequest);
      await new Promise((resolve, reject) => {
        const onErr = (e) => reject(e);
        server.once('error', onErr);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', onErr);
          resolve();
        });
      });
      try {
        const addr = server.address();
        listeningPort = addr && typeof addr === 'object' ? addr.port : 0;
      } catch { listeningPort = 0; }
      if (!listeningPort) throw new Error('控制口未能监听随机端口');
      controlUrl = `http://127.0.0.1:${listeningPort}`;
      log('[checkup-shell] 控制口就绪', controlUrl, allowedOut ? `out=${allowedOut}` : 'out=<未设置>');
      return { controlUrl, token };
    })();
    return readyPromise;
  }

  async function stop() {
    stopping = true;
    if (server) {
      const s = server;
      server = null;
      await new Promise((resolve) => {
        try { s.close(() => resolve()); } catch { resolve(); }
        // 防止有 keep-alive 连接时 close 回调不触发
        const t = setTimeout(resolve, 500);
        if (t && typeof t.unref === 'function') t.unref();
      });
    }
    if (workerWindow) {
      try {
        if (typeof workerWindow.isDestroyed !== 'function' || !workerWindow.isDestroyed()) {
          if (typeof workerWindow.destroy === 'function') workerWindow.destroy();
        }
      } catch { /* ignore */ }
    }
  }

  let readyPromise = null;

  return {
    get workerWindow() { return workerWindow; },
    get controlUrl() { return controlUrl; },
    get token() { return token; },
    get allowedOut() { return allowedOut; },
    get port() { return listeningPort; },
    ready,
    setOutDir,
    stop,
  };
}

module.exports = { createCheckupShell, insidePath, MARK_URL, MARK_TITLE, TOKEN_HEADERS };

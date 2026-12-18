/**
 * 裁页入画 · 原型体检 —— 外壳打印控制口桥接（Windows / Electron 外壳）
 *
 * 控制口协议（win/shell-checkup.js）：
 *   POST /set-out    { dir | outDir }              -> 200 { ok:true, outDir }
 *   POST /print-pdf  { htmlPath, outPath, pdfOptions? } -> 200 { ok:true, bytes, outPath }
 *   POST /capture-page { outPath, width?, height?, scale?, quality? } -> 200 { ok:true, bytes, outPath }
 *
 * 环境变量：CAIYE_SHELL_CONTROL（http://127.0.0.1:<port>）、CAIYE_SHELL_TOKEN。
 * 约定：缺失环境变量、非回环地址、超时、HTTP 非 200、响应非 JSON/ok!==true 一律返回 false，绝不抛出。
 */
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';

const SET_OUT_TIMEOUT_MS = 10000;
const PRINT_TIMEOUT_MS = 60000;
const CAPTURE_TIMEOUT_MS = 30000;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function pickOverride(override) {
  if (override && typeof override === 'object') {
    const controlUrl = override.controlUrl || override.control || override.url || '';
    const token = override.token || '';
    return { controlUrl: typeof controlUrl === 'string' ? controlUrl : '', token: typeof token === 'string' ? token : '' };
  }
  return { controlUrl: '', token: '' };
}

/**
 * 解析控制口配置；不可用（缺失/非 http/非回环/非法 URL）返回 null。
 * @param {object|undefined} override 可选 {controlUrl, token}
 */
export function shellControlConfig(override) {
  const ov = pickOverride(override);
  const raw = String(ov.controlUrl || process.env.CAIYE_SHELL_CONTROL || '').trim();
  const token = String(ov.token || process.env.CAIYE_SHELL_TOKEN || '');
  if (!raw) return null;
  let base = raw;
  if (!/^https?:\/\//i.test(base)) base = 'http://' + base;
  let u;
  try { u = new URL(base); } catch { return null; }
  if (u.protocol !== 'http:') return null;
  const host = String(u.hostname || '').toLowerCase();
  if (!LOOPBACK.has(host)) return null;
  if (!u.port) return null;
  const basePath = u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '';
  return { base, host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port), basePath, token };
}

export function shellBridgeAvailable(override) {
  return !!shellControlConfig(override);
}

function postJson(cfg, route, payload, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let req;
    try {
      const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'content-length': body.length,
        accept: 'application/json',
      };
      if (cfg.token) {
        // 外壳兼容多种鉴权头（TOKEN_HEADERS）：x-caiye-token / caiye-shell-token / x-caiye-shell-token / Bearer
        headers['x-caiye-token'] = cfg.token;
        headers['caiye-shell-token'] = cfg.token;
        headers['x-caiye-shell-token'] = cfg.token;
        headers.authorization = `Bearer ${cfg.token}`;
      }
      req = http.request({
        host: cfg.host,
        port: cfg.port,
        path: cfg.basePath + route,
        method: 'POST',
        headers,
        timeout: timeoutMs,
      }, res => {
        const chunks = [];
        let size = 0;
        res.on('data', d => {
          size += d.length;
          if (size > 256 * 1024) return; // 控制口响应很小，忽略异常大包
          chunks.push(d);
        });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = null; }
          if (res.statusCode === 200 && json && json.ok === true) finish({ ok: true, json, status: 200 });
          else {
            const code = json && json.code ? String(json.code) : '';
            const err = json && json.error ? String(json.error) : '';
            finish({ ok: false, status: res.statusCode || 0, code, error: err || `HTTP ${res.statusCode || 0}` });
          }
        });
        res.on('error', e => finish({ ok: false, error: String(e?.message || e) }));
      });
      req.on('timeout', () => {
        const r = { ok: false, timeout: true, error: `控制口请求超时（${timeoutMs}ms）` };
        try { req.destroy(); } catch {}
        finish(r);
      });
      req.on('error', e => finish({ ok: false, error: String(e?.message || e) }));
      req.end(body);
    } catch (e) {
      try { if (req) req.destroy(); } catch {}
      finish({ ok: false, error: String(e?.message || e) });
    }
  });
}

/**
 * 同步输出目录归属到外壳（POST /set-out）。
 * 缺环境变量/目录非法/请求失败 → false，不抛出。
 * @param {string} outDir 绝对路径
 * @param {object} [override] {controlUrl, token}
 * @returns {Promise<boolean>}
 */
export async function syncShellOutDir(outDir, override) {
  try {
    if (typeof outDir !== 'string' || !outDir || !path.isAbsolute(outDir)) return false;
    const cfg = shellControlConfig(override);
    if (!cfg) return false;
    const r = await postJson(cfg, '/set-out', { outDir, dir: outDir }, SET_OUT_TIMEOUT_MS);
    return r.ok === true;
  } catch {
    return false;
  }
}

/**
 * 通过外壳主进程把 HTML 打印为 PDF（POST /print-pdf）。
 * 缺环境变量/路径非绝对/请求失败/超时 → false，不抛出。
 * @param {string} htmlPath 绝对路径
 * @param {string} outPdfPath 绝对路径
 * @param {object} [opts] {controlUrl, token, timeoutMs, pdfOptions}
 * @returns {Promise<boolean>}
 */
export async function printPdfViaShell(htmlPath, outPdfPath, opts = {}) {
  try {
    if (typeof htmlPath !== 'string' || !htmlPath || !path.isAbsolute(htmlPath)) return false;
    if (typeof outPdfPath !== 'string' || !outPdfPath || !path.isAbsolute(outPdfPath)) return false;
    const override = opts && (opts.control || opts);
    const cfg = shellControlConfig(override);
    if (!cfg) return false;
    const payload = { htmlPath, outPath: outPdfPath, html: htmlPath, out: outPdfPath };
    if (opts && opts.pdfOptions && typeof opts.pdfOptions === 'object') payload.pdfOptions = opts.pdfOptions;
    const timeoutMs = Number(opts && opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PRINT_TIMEOUT_MS;
    const r = await postJson(cfg, '/print-pdf', payload, timeoutMs);
    return r.ok === true;
  } catch {
    return false;
  }
}

/**
 * 通过外壳隐藏体检窗口捕获当前页面为 JPEG（POST /capture-page）。
 * 缺环境变量/路径非法/超时/失败 → { ok:false }，不抛出。
 */
export async function capturePageViaShell(outJpgPath, opts = {}) {
  try {
    if (typeof outJpgPath !== 'string' || !outJpgPath || !path.isAbsolute(outJpgPath)) return { ok: false, error: 'out 路径非法' };
    const override = opts && (opts.control || opts);
    const cfg = shellControlConfig(override);
    if (!cfg) return { ok: false, error: '未检测到外壳控制口' };
    const payload = { outPath: outJpgPath, out: outJpgPath };
    for (const k of ['width', 'height', 'scale', 'quality']) {
      if (opts && opts[k] !== undefined) payload[k] = opts[k];
    }
    const timeoutMs = Number(opts && opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : CAPTURE_TIMEOUT_MS;
    const r = await postJson(cfg, '/capture-page', payload, timeoutMs);
    return r.ok ? { ok: true, json: r.json } : { ok: false, error: r.error || r.code || `HTTP ${r.status || 0}` };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/**
 * 供调用方诊断：返回最近一次失败原因（仅当次调用内有效时可读）。
 * 简化版：不再额外发起请求；sync/print 返回 false 时调用方据环境变量与文件存在性给降级原因。
 */
export default { syncShellOutDir, printPdfViaShell, capturePageViaShell, shellBridgeAvailable, shellControlConfig };

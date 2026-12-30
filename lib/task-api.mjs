/**
 * task-api.mjs — 产品/技术共识 v3.1「唯一事实源」任务 API 路由层。
 *
 * 只做 HTTP 适配：参数校验、幂等包装、OUT 源文件/预览图定位、错误 → HTTP status 映射。
 * 持久化与状态机全部在 task-store.mjs（不改它）；旧路由（/api/import-html、/api/progress…）保持原样。
 *
 * 用法（server.mjs 内，鉴权之后挂载）：
 *   const taskApi = createTaskApi({ store, getOutDir: () => OUT });
 *   const handled = await taskApi.handle(req, res, { path, url, send, readBody });
 *   if (handled !== false) return;
 *
 * 设计边界（本轮未实现，代码里显式返回 E_NOT_IMPLEMENTED / E_NO_STRUCTURE，不伪造）：
 *   - /api/tasks/:id/ai-drafts*（AI 草稿）、ai-enhance*（AI 增强）
 *   - /api/artifacts/:aid/structure（可绘制结构）、/report
 *   - /api/tasks/:id/versions/:vid/snapshot-groups
 */
import {
  existsSync, readFileSync, statSync, mkdirSync, writeFileSync, renameSync, unlinkSync, rmSync,
} from 'node:fs';
import { join, resolve, sep, basename, dirname, isAbsolute } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import { TaskStoreError, sha256Hex, canonicalJson, IDEMPOTENCY_TTL_MS, METHODS } from './task-store.mjs';
import {
  buildSnapshotGroups, applySnapshotLabelOverrides, resolveSnapshotSelection, normalizeVolumePolicy, planSnapshotVolumes, snapshotOptionsHash,
  SNAPSHOT_SCHEMA_VERSION, SNAPSHOT_ENGINE_VERSION, SNAPSHOT_POLICY_VERSION,
} from './snapshot-groups.mjs';
import { openPath, revealPath } from '../platform.mjs';
import * as folderSite from './folder-site.mjs';

const HTML_MAX_BYTES = 8 * 1024 * 1024;
const ACTIVE_JOB = new Set(['queued', 'running']);
const TASK_STATUSES = new Set(['idle', 'queued', 'running', 'done', 'failed', 'canceled', 'interrupted', 'deleted']);

function apiErr(code, error, status = 400, hint = null) {
  return new TaskStoreError(code, error, { status, hint });
}
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function safeIdLike(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v) && !v.includes('..') && !v.endsWith('.');
}

export function createTaskApi({ store, getOutDir, getSnapshotService, getOrigin } = {}) {
  if (!store) throw new Error('createTaskApi 需要 store');
  const originOf = () => {
    const v = typeof getOrigin === 'function' ? getOrigin() : (getOrigin || '');
    return String(v || '').replace(/\/+$/, '');
  };
  const rethrowFolderErr = (e) => {
    if (e && e.code && e.status) throw apiErr(e.code, e.message, e.status);
    throw e;
  };
  const outRoot = () => {
    let v = typeof getOutDir === 'function' ? getOutDir() : (getOutDir || store.outDir);
    if (!v) throw apiErr('E_INVALID_ARG', '未配置产物目录 OUT', 500);
    return resolve(String(v));
  };
  const dataRoot = () => resolve(String(store.dataDir));

  /* ---------------- 文件定位（全部限制在 OUT / DATA_DIR 内） ---------------- */
  function resolveInside(root, rel) {
    if (!root || !rel) return null;
    const abs = isAbsolute(rel) ? resolve(rel) : resolve(root, rel);
    return abs === root || abs.startsWith(root + sep) ? abs : null;
  }
  function isFile(p) { try { return !!p && statSync(p).isFile(); } catch { return false; } }
  function insideAnyRoot(abs) {
    if (!abs) return false;
    for (const r of [outRoot(), dataRoot()]) if (abs === r || abs.startsWith(r + sep)) return true;
    return false;
  }
  function firstExistingFile(cands) {
    for (const c of cands) { if (isFile(c)) return c; }
    return null;
  }

  function findSourceFile(task, version) {
    const out = outRoot();
    const src = (version && version.source) || {};
    const cands = [];
    const pk = src.previewKey;
    if (pk && safeIdLike(String(pk))) {
      cands.push(resolveInside(out, join(pk, 'derived', 'runnable.html')));
      cands.push(resolveInside(out, join(pk, 'source.html')));
      cands.push(resolveInside(out, join(pk, 'index.html')));
      cands.push(resolveInside(out, join(pk, 'runnable.html')));
      if (src.htmlName) cands.push(resolveInside(out, join(pk, basename(String(src.htmlName)))));
      cands.push(resolveInside(out, join('html-' + pk, 'index.html')));
      cands.push(resolveInside(out, join('html-' + pk, 'source.html')));
    }
    if (src.htmlPath) {
      const abs = isAbsolute(String(src.htmlPath)) ? resolve(String(src.htmlPath)) : resolveInside(out, String(src.htmlPath));
      if (abs && insideAnyRoot(abs)) cands.push(abs);
      const b = basename(String(src.htmlPath));
      if (b && b !== src.htmlPath) cands.push(resolveInside(out, b));
    }
    if (src.htmlName) {
      const b = basename(String(src.htmlName));
      cands.push(resolveInside(out, b));
      const m = /^(?:import-|page-)?([a-z0-9]+)\.html?$/i.exec(b);
      if (m) {
        cands.push(resolveInside(out, join('html-' + m[1], b)));
        cands.push(resolveInside(out, join('html-' + m[1], 'index.html')));
      }
    }
    // D14 布局：OUT/<task>/<version>/source.html（或旧版可能用 OUT/<task>/v1/…）
    if (task && version) {
      cands.push(resolveInside(out, join(String(task.id), String(version.id), 'derived', 'runnable.html')));
      cands.push(resolveInside(out, join(String(task.id), String(version.id), 'source.html')));
      cands.push(resolveInside(out, join(String(task.id), String(version.id), 'index.html')));
    }
    // 旧 history 可能把源 HTML 放在 html-<hash>/ 但没写 htmlName
    return firstExistingFile(cands.filter(Boolean));
  }

  function previewCandidates(task, version, artifact, pageNo) {
    const out = outRoot();
    const dirs = [];
    const addDir = (d) => { if (d && (isFile(d) === false) && existsSync(d)) dirs.push(d); };
    const addUnder = (root, p) => { const a = resolveInside(root, p); if (a) addDir(a); };
    if (artifact.internalDir) {
      addUnder(out, artifact.internalDir);
      addUnder(dataRoot(), artifact.internalDir);
    }
    if (artifact.relPath) {
      const rel = String(artifact.relPath);
      const abs = resolveInside(out, rel);
      if (abs) dirs.push(dirname(abs));
      addUnder(out, join(dirname(rel), artifact.id));
      addUnder(dataRoot(), join(dirname(rel), artifact.id));
    }
    const pk = version && version.source && version.source.previewKey;
    if (pk && safeIdLike(String(pk))) {
      addUnder(out, pk);
      addUnder(out, join(pk, 'shots'));
      addUnder(out, join(pk, 'preview'));
      addUnder(out, join('html-' + pk));
    }
    if (artifact.rpName) addUnder(out, String(artifact.rpName).replace(/\.rp$/i, ''));
    if (artifact.legacy) {
      const lg = artifact.legacy;
      if (lg.legacyId) addUnder(out, String(lg.legacyId));
      if (lg.preview) {
        const s = String(lg.preview);
        const m = /[?&]name=([^&]+)/.exec(s);
        let nm = m ? decodeURIComponent(m[1]) : '';
        if (!nm && /\.(png|jpe?g|webp)$/i.test(s) && !s.startsWith('/api/')) nm = basename(s).replace(/\.(png|jpe?g|webp)$/i, '');
        if (nm && !nm.includes('/') && !nm.includes('\\')) {
          addUnder(out, nm);
          addUnder(out, join(nm, 'shots'));
        }
      }
    }
    if (task && version && artifact) {
      addUnder(out, join(String(task.id), String(version.id), String(artifact.id)));
      addUnder(out, join(String(task.id), String(version.id)));
    }
    // 同名页优先：pages[].shotUrl 可能是相对 OUT 的路径
    const pageObj = Array.isArray(artifact.pages) ? artifact.pages[pageNo - 1] : null;
    const names = [];
    if (pageObj && typeof pageObj.shotUrl === 'string' && pageObj.shotUrl && !pageObj.shotUrl.startsWith('/api/')) {
      const rel = pageObj.shotUrl.split('?')[0];
      names.push(basename(rel));
      const a = resolveInside(out, rel);
      if (a && isFile(a)) return [a];
    }
    if (artifact.rpName) {
      const base = String(artifact.rpName).replace(/\.rp$/i, '');
      names.push(base + '.png');
    }
    const pad = String(pageNo).padStart(2, '0');
    names.push(
      `page-${pageNo}.png`, `page_${pageNo}.png`, `page${pageNo}.png`,
      `page-${pad}.png`, `page_${pad}.png`,
      `shot-${pageNo}.png`, `shot_${pageNo}.png`, `shot_${pad}.png`,
      `${pageNo}.png`, `${pad}.png`, `${pad}-preview.png`, `preview-${pageNo}.png`,
    );
    if (pageNo === 1) names.push('01-preview.png', 'preview.png', 'pages-sheet.png', 'fullpage.png');
    names.push(`${pageNo}.jpg`);
    if (pageNo === 1) names.push('01-preview.jpg');
    // 预置的 legacy preview 文件（OUT/name.png / OUT/name/01-preview.png）
    if (artifact.legacy && artifact.legacy.preview) {
      const s = String(artifact.legacy.preview);
      const m = /[?&]name=([^&]+)/.exec(s);
      if (m) {
        const nm = decodeURIComponent(m[1]);
        for (const c of [resolveInside(out, nm + '.png'), resolveInside(out, join(nm, '01-preview.png')), resolveInside(out, join(nm, 'pages-sheet.png'))]) {
          if (isFile(c)) return [c];
        }
      }
    }
    const cands = [];
    for (const d of dirs) for (const n of names) cands.push(join(d, n));
    return cands;
  }

  /* ---------------- 幂等（与 store 同目录同格式；用于路由层自己有副作用的写操作） ---------------- */
  function idemFile(scope, key) {
    return join(dataRoot(), 'idempotency', sha256Hex(`${scope}\u0000${key}`).slice(0, 32) + '.json');
  }
  function readIdemRec(scope, key) {
    const p = idemFile(scope, key);
    let rec = null;
    try { rec = JSON.parse(readFileSync(p, 'utf8')); } catch { rec = null; }
    if (!rec) return null;
    const exp = Number.isFinite(rec.expiresAtMs) ? rec.expiresAtMs : Date.parse(rec.expiresAt || '');
    if (!Number.isFinite(exp) || exp <= Date.now()) { try { unlinkSync(p); } catch { /* ignore */ } return null; }
    return rec;
  }
  function writeIdemRec(scope, key, taskId, payloadHash, response) {
    const dir = join(dataRoot(), 'idempotency');
    mkdirSync(dir, { recursive: true });
    const p = idemFile(scope, key);
    const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const ms = Date.now();
    const rec = {
      schemaVersion: 1, scope, key, taskId: taskId ?? null, payloadHash, response,
      createdAt: new Date(ms).toISOString(), expiresAt: new Date(ms + IDEMPOTENCY_TTL_MS).toISOString(), expiresAtMs: ms + IDEMPOTENCY_TTL_MS,
    };
    try {
      writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, p);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
  }
  function withApiIdempotency(scope, clientRequestId, payload, fn) {
    if (!clientRequestId) return fn();
    const key = String(clientRequestId);
    if (key.length > 200) throw apiErr('E_INVALID_ARG', 'clientRequestId 过长（最长 200）', 400);
    const payloadHash = sha256Hex(canonicalJson(payload));
    const rec = readIdemRec(scope, key);
    if (rec) {
      if (rec.payloadHash !== payloadHash) {
        throw apiErr('E_IDEMPOTENCY_CONFLICT', '同一个 clientRequestId 对应了不同的请求内容', 409, '换一个 clientRequestId，或保持请求内容一致后重试。');
      }
      return JSON.parse(JSON.stringify(rec.response));
    }
    const response = fn();
    writeIdemRec(scope, key, response && (response.taskId || (response.task && response.task.id) || null), payloadHash, response);
    return response;
  }

  async function withApiIdempotencyAsync(scope, clientRequestId, payload, fn) {
    if (!clientRequestId) return await fn();
    const key = String(clientRequestId);
    if (key.length > 200) throw apiErr('E_INVALID_ARG', 'clientRequestId 过长（最长 200）', 400);
    const payloadHash = sha256Hex(canonicalJson(payload));
    const rec = readIdemRec(scope, key);
    if (rec) {
      if (rec.payloadHash !== payloadHash) {
        throw apiErr('E_IDEMPOTENCY_CONFLICT', '同一个 clientRequestId 对应了不同的请求内容', 409, '换一个 clientRequestId，或保持请求内容一致后重试。');
      }
      return JSON.parse(JSON.stringify(rec.response));
    }
    const response = await fn();
    writeIdemRec(scope, key, response && (response.taskId || (response.task && response.task.id) || null), payloadHash, response);
    return response;
  }

  /* ---------------- 请求体 ---------------- */
  async function readJson(req, readBody) {
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      if (e && (e instanceof SyntaxError || e.name === 'SyntaxError')) {
        throw apiErr('E_BAD_JSON', '请求体不是合法 JSON', 400, '请检查 Content-Type 与 JSON 语法。');
      }
      if (e && e.status === 413) throw apiErr('E_PAYLOAD_TOO_LARGE', '请求体过大（上限 8 MB）', 413);
      throw apiErr('E_INVALID_ARG', `请求体读取失败：${(e && e.message) || e}`, 400);
    }
    if (body === undefined || body === null || body === '') body = {};
    if (!isObj(body)) throw apiErr('E_INVALID_ARG', '请求体必须是 JSON 对象', 400);
    return body;
  }

  function decodeHtml(body) {
    const assertWebPage = (buf) => {
      const text = buf.toString('utf8');
      if (!/<(?:!doctype|html|head|body|div|section|article|main|header|footer|nav|table|h[1-6]|p|span|a|ul|ol|li|button|form|input|select|img|svg)\b/i.test(text)) {
        throw apiErr('E_INVALID_ARG', '这看起来不是网页文件（没有 HTML 结构）。请上传完整的 .html 页面。', 400);
      }
    };
    if (typeof body.htmlBase64 === 'string' && body.htmlBase64.length) {
      const raw = body.htmlBase64.replace(/^data:[^;]+;base64,/, '');
      const compact = raw.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
        throw apiErr('E_INVALID_ARG', 'htmlBase64 不是合法的 base64', 400);
      }
      const buf = Buffer.from(compact, 'base64');
      if (!buf.length) throw apiErr('E_INVALID_ARG', 'htmlBase64 解码后为空', 400);
      if (buf.length > HTML_MAX_BYTES) throw apiErr('E_PAYLOAD_TOO_LARGE', `网页超过 ${HTML_MAX_BYTES / 1024 / 1024} MB 上限`, 413);
      assertWebPage(buf);
      return buf;
    }
    if (typeof body.html === 'string' && body.html.length) {
      const buf = Buffer.from(body.html, 'utf8');
      if (buf.length > HTML_MAX_BYTES) throw apiErr('E_PAYLOAD_TOO_LARGE', `网页超过 ${HTML_MAX_BYTES / 1024 / 1024} MB 上限`, 413);
      assertWebPage(buf);
      return buf;
    }
    return null;
  }
  function safeHtmlName(name) {
    let n = basename(String(name || 'source.html')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    if (!/\.html?$/i.test(n)) n += '.html';
    return n || 'source.html';
  }
  function titleFromHtml(buf, fallback) {
    try {
      const m = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(buf.toString('utf8'));
      const t = m && m[1].trim();
      if (t) return t;
    } catch { /* ignore */ }
    return fallback;
  }

  /**
   * 写入一个 Version 的网页源：OUT/<task>/<version>/source.html + derived/runnable.html，
   * 以及预览源目录 OUT/<previewKey>/{source.html,index.html,derived/runnable.html,<htmlName>}。
   */
  function writeVersionSource({ taskId, versionId, previewKey, htmlBuf, htmlName }) {
    const out = outRoot();
    const name = safeHtmlName(htmlName);
    const vdir = resolveInside(out, join(taskId, versionId));
    const pdir = resolveInside(out, previewKey);
    if (!vdir || !pdir) throw apiErr('E_INVALID_ARG', '非法的任务/版本/previewKey', 400);
    mkdirSync(join(vdir, 'derived'), { recursive: true });
    mkdirSync(join(pdir, 'derived'), { recursive: true });
    const files = [
      [join(vdir, 'source.html'), htmlBuf],
      [join(vdir, 'derived', 'runnable.html'), htmlBuf],
      [join(pdir, 'source.html'), htmlBuf],
      [join(pdir, name), htmlBuf],
      [join(pdir, 'index.html'), htmlBuf],
      [join(pdir, 'derived', 'runnable.html'), htmlBuf],
    ];
    for (const [p, buf] of files) writeFileSync(p, buf);
    const sha256 = createHash('sha256').update(htmlBuf).digest('hex');
    return {
      htmlName: name, htmlPath: join(vdir, 'source.html'), previewKey,
      sha256, bytes: htmlBuf.length, dirs: [vdir, pdir],
    };
  }

  /* ---------------- 响应工具 ---------------- */
  function sendFailure(res, send, e) {
    if (e && typeof e.toPayload === 'function') {
      const p = e.toPayload() || {};
      const payload = { ok: false, code: p.code || 'E_UNKNOWN', error: p.error || String(e.message || e) };
      if (p.hint) payload.hint = p.hint;
      const status = Number.isFinite(e.status) ? e.status : 400;
      return send(res, status, payload);
    }
    console.error('[task-api] unhandled:', (e && e.stack) || e);
    return send(res, (e && Number.isFinite(e.status)) ? e.status : 500, {
      ok: false, code: (e && e.code) || 'E_INTERNAL', error: (e && e.message) || '服务内部错误',
    });
  }
  function methodNotAllowed(res, send, allow) {
    res.setHeader('Allow', allow);
    return send(res, 405, { ok: false, code: 'E_METHOD_NOT_ALLOWED', error: '该接口不支持这个 HTTP 方法', hint: `可用方法：${allow}` });
  }
  function mimeFor(file) {
    const ext = String(file).toLowerCase().split('.').pop();
    if (ext === 'png') return 'image/png';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'svg') return 'image/svg+xml';
    if (ext === 'html' || ext === 'htm') return 'text/html; charset=utf-8';
    if (ext === 'json') return 'application/json; charset=utf-8';
    return 'application/octet-stream';
  }
  /** 源 HTML 走沙箱响应头（不带 allow-same-origin → 不透明源，读不到本机 token/cookie）。 */
  function sendHtmlBuffer(req, res, bufOrHtml, { download = false, name = 'source.html' } = {}) {
    const buf = Buffer.isBuffer(bufOrHtml) ? bufOrHtml : Buffer.from(String(bufOrHtml || ''), 'utf8');
    let disp = '';
    if (download) disp = `attachment; filename="${encodeURIComponent(name)}"`;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
      ...(disp ? { 'Content-Disposition': disp } : {}),
    });
    if (download) { res.end(buf); return true; }
    // 预览用：注入一段只上报内容尺寸的小脚本（sandbox 下父页面无法直接读取内容高度）。
    // 只在文档末尾追加，不改页面自身内容；父页面只接受来自当前 iframe 的 {__caiyeFrame:1,w,h} 消息。
    let html = buf.toString('utf8');
    const probe = '<script>(function(){var last=-1;function send(){try{var d=document.documentElement,b=document.body;var w=Math.max(d.scrollWidth||0,b?b.scrollWidth||0:0),h=Math.max(d.scrollHeight||0,b?b.scrollHeight||0:0);var key=w*100000+h;if(key!==last){last=key;try{window.parent.postMessage({__caiyeFrame:1,w:w,h:h},"*");}catch(e){}}}catch(e){}}window.addEventListener("load",function(){setTimeout(send,30)});window.addEventListener("resize",send);setTimeout(send,50);setTimeout(send,400);setTimeout(send,1200);if(window.ResizeObserver&&document.body){try{new ResizeObserver(send).observe(document.body)}catch(e){}}})();<\/script>';
    const idx = html.toLowerCase().lastIndexOf('</body>');
    html = idx >= 0 ? html.slice(0, idx) + probe + html.slice(idx) : html + probe;
    res.end(html);
    return true;
  }
  function sendHtmlSource(req, res, send, file, opts = {}) {
    return sendHtmlBuffer(req, res, readFileSync(file), opts);
  }
  function sendImage(req, res, send, file) {
    const st = statSync(file);
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const inm = String(req.headers['if-none-match'] || '');
    if (inm && inm.split(',').map((s) => s.trim()).includes(etag)) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, no-cache' });
      res.end();
      return true;
    }
    res.writeHead(200, {
      'Content-Type': mimeFor(file),
      'Cache-Control': 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      ETag: etag,
    });
    res.end(readFileSync(file));
    return true;
  }

  /* ---------------- Task 形状 ---------------- */
  function taskView(full) {
    const t = full || {};
    const task = {
      id: t.id, name: t.name ?? t.title ?? '', kind: t.kind, subkind: t.subkind ?? null,
      experimental: !!t.experimental, status: t.status, createdAt: t.createdAt ?? null,
      updatedAt: t.updatedAt ?? null, currentVersionId: t.currentVersionId ?? null,
      viewedVersionId: t.viewedVersionId ?? null, deletedAt: t.deletedAt ?? null,
      legacy: t.legacy ?? null, origin: t.origin ?? null,
    };
    const jobs = Array.isArray(t.jobs) ? t.jobs : [];
    const activeJobs = jobs.filter((j) => ACTIVE_JOB.has(j.status));
    const artifacts = Array.isArray(t.artifacts) ? t.artifacts : [];
    // 交互摘要：任务详情顶层给最近一个已生成产物的摘要（产物列表里每条 artifact 自己也带）。
    const withIx = artifacts.find((a) => a && a.status === 'done' && a.interactionSummary) || artifacts.find((a) => a && a.interactionSummary) || null;
    return {
      ok: true,
      task,
      versions: Array.isArray(t.versions) ? t.versions : [],
      artifacts,
      interactionSummary: withIx ? withIx.interactionSummary : null,
      activeJobIds: activeJobs.map((j) => j.id),
      activeJobs,
      drafts: [],
    };
  }

  /* ---------------- 源文件输出 ---------------- */
  function handleSource(req, res, send, taskId, versionId) {
    const full = store.getTask(taskId);
    const version = (full.versions || []).find((v) => v.id === versionId);
    if (!version) throw apiErr('E_NOT_FOUND', `版本不存在：${versionId}`, 404);
    const src = version.source || {};
    // 文件夹版本：按当前服务地址现算一份「资源走绝对 URL」的入口 HTML（重启换端口也不会失效）。
    if (src.siteDir && src.entry) {
      let buf;
      try { buf = folderSite.buildConvertHtml({ outRoot: outRoot(), source: src, origin: originOf() }); }
      catch (e) { rethrowFolderErr(e); }
      return sendHtmlBuffer(req, res, buf, { download: false, name: src.htmlName || basename(String(src.entry)) });
    }
    const file = findSourceFile(full, version);
    if (!file) {
      throw apiErr('E_SOURCE_MISSING', '这个版本的网页源文件不在了', 404, '可以重新上传/重转生成新版本，旧产物不受影响。');
    }
    return sendHtmlSource(req, res, send, file, {
      download: false, name: (version.source && version.source.htmlName) || 'source.html',
    });
  }

  function handlePreview(req, res, send, url, task, version, artifact) {
    const rawPage = url.searchParams.get('page');
    let pageNo = 1;
    if (rawPage != null && rawPage !== '') {
      pageNo = Number(rawPage);
      if (!Number.isInteger(pageNo) || pageNo < 1) throw apiErr('E_INVALID_ARG', 'page 必须是从 1 开始的整数', 400);
    }
    const pageCount = Number.isFinite(artifact.pageCount) ? artifact.pageCount : (Array.isArray(artifact.pages) ? artifact.pages.length : 0);
    if (pageCount > 0 && pageNo > pageCount) {
      throw apiErr('E_PAGE_NOT_FOUND', `产物只有 ${pageCount} 页，第 ${pageNo} 页不存在`, 404);
    }
    if (artifact.legacy && artifact.legacy.isLegacy && pageNo !== 1 && pageCount <= 1) {
      throw apiErr('E_NO_PAGE_PREVIEW', '旧产物只有整份结果图，没有分页预览', 404, '旧任务可切回旧结果图查看。');
    }
    const file = firstExistingFile(previewCandidates(task, version, artifact, pageNo));
    if (!file) {
      throw apiErr('E_NO_PAGE_PREVIEW', '这个产物的预览图还没有生成', 404, '转换完成后会生成结果图；旧产物可能没有预览图。');
    }
    return sendImage(req, res, send, file);
  }

  function findArtifactIn(taskId, aid) {
    const full = store.getTask(taskId);
    const artifact = (full.artifacts || []).find((a) => a.id === aid);
    if (!artifact) throw apiErr('E_NOT_FOUND', `产物不存在：${aid}`, 404);
    const version = (full.versions || []).find((v) => v.id === artifact.versionId) || null;
    return { full, artifact, version };
  }

  /* ---------------- 场景快照（snapshot）：候选归类 / 代表选择 / 分卷计划 ---------------- */
  function snapshotService() {
    const svc = typeof getSnapshotService === 'function' ? getSnapshotService() : null;
    if (!svc || typeof svc.scanSnapshotForTask !== 'function') {
      throw apiErr('E_NOT_READY', '按操作还原服务还没有就绪，请稍后重试', 503, '按操作还原需要在本机读取网页里的可点击项；如果持续失败请重启应用。');
    }
    return svc;
  }
  function normalizeRpVersion(v) {
    if (v === null || v === undefined || v === '') return 11;
    const n = Number(v);
    if (n !== 9 && n !== 11) throw apiErr('E_INVALID_ARG', 'rpVersion 只支持 9 或 11', 400);
    return n;
  }
  function readVersionSource(full, version) {
    const src = (version && version.source) || {};
    // 文件夹版本：按当前服务地址重新生成（资源绝对 URL + base），不直接读磁盘上保存时的 source.html。
    if (src.siteDir && src.entry) {
      let buf;
      try { buf = folderSite.buildConvertHtml({ outRoot: outRoot(), source: src, origin: originOf() }); }
      catch (e) { rethrowFolderErr(e); }
      let file = findSourceFile(full, version);
      return { file, buf, name: src.htmlName || `${(full && full.title) || '页面'}.html`, sha256: src.sha256 || '' };
    }
    let file = null;
    if (src.htmlPath) {
      const abs = isAbsolute(String(src.htmlPath)) ? resolve(String(src.htmlPath)) : resolveInside(outRoot(), String(src.htmlPath));
      if (abs && isFile(abs)) file = abs;
    }
    if (!file) file = findSourceFile(full, version);
    if (!file) throw apiErr('E_SOURCE_MISSING', '这个版本的网页源文件已经缺失，请重新上传网页', 409);
    return { file, buf: readFileSync(file), name: src.htmlName || `${(full && full.title) || '页面'}.html`, sha256: src.sha256 || '' };
  }
  /**
   * 扫描源页面并组织成可选择的场景分组。扫描结果按源哈希缓存在场景服务里，重复调用很快。
   * 返回的 sourceSha256/rpVersion 是 optionsHash 的输入，保证 GET groups 与 POST artifacts 算出同一个 groupId。
   */
  async function buildSnapshotInfo(full, version, { rpVersionIn = null, volumePolicyIn = null } = {}) {
    const svc = snapshotService();
    const src = readVersionSource(full, version);
    let scan;
    try {
      scan = await svc.scanSnapshotForTask({ htmlBuf: src.buf, name: src.name });
    } catch (e) {
      if (e && typeof e.toPayload === 'function') throw e;
      throw apiErr((e && e.code) || 'E_SCAN_FAILED', `读取网页里可保留的画面失败：${(e && e.message) || e || '未知错误'}`, 500, '请确认网页是本地 HTML 文件且不超过 8MB；也可以先试试「按页面还原」。');
    }
    const sourceSha256 = String((scan && scan.sourceSha256) || src.sha256 || '');
    const rpVersion = normalizeRpVersion(rpVersionIn ?? version.rpVersionRequested ?? null);
    const volumePolicy = normalizeVolumePolicy(volumePolicyIn || {});
    const built = buildSnapshotGroups(Array.isArray(scan && scan.candidates) ? scan.candidates : []);
    const defaultSel = resolveSnapshotSelection(built.groups, undefined);
    const defaultPlan = planSnapshotVolumes({ groups: built.groups, selectedStateIds: defaultSel.stateIds, volumePolicy });
    const defaultHash = snapshotOptionsHash({
      sourceSha256, rpVersion, rpVersionUsed: null, selectionMode: defaultSel.mode,
      stateIds: defaultSel.stateIds, onlyTabs: false, volumePolicy,
    });
    return {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION, engineVersion: SNAPSHOT_ENGINE_VERSION, policyVersion: SNAPSHOT_POLICY_VERSION,
      taskId: full.id, versionId: version.id, sourceName: src.name, sourceSha256,
      title: (scan && scan.title) || full.title || '页面', rpVersion,
      candidateCount: built.candidateCount, countsByKind: built.countsByKind,
      groups: built.groups, defaultSelection: built.defaultSelection, volumePolicy,
      defaultPlan: {
        selectionMode: defaultSel.mode, selectedStateIds: defaultSel.stateIds,
        optionsHash: defaultHash, snapshotGroupId: defaultHash.slice(0, 16), plan: defaultPlan,
        warnings: defaultPlan.warnings,
      },
    };
  }
  function findExactActive(pred) {
    return store.listJobs({ taskId: pred.taskId, artifactId: pred.artifactId });
  }

  /* ---------------- 路由 ---------------- */
  async function handle(req, res, ctx = {}) {
    const { path, url } = ctx;
    const send = ctx.send;
    const readBody = ctx.readBody;
    if (typeof path !== 'string') return false;
    const isTasks = path === '/api/tasks' || path.startsWith('/api/tasks/');
    const isJobs = path === '/api/jobs' || path.startsWith('/api/jobs/');
    const isArtifacts = path === '/api/artifacts' || path.startsWith('/api/artifacts/');
    const isFolders = path === '/api/folders' || path.startsWith('/api/folders/');
    if (!isTasks && !isJobs && !isArtifacts && !isFolders) return false;
    const method = String(req.method || 'GET').toUpperCase();
    try {
      let seg;
      try { seg = path.split('/').filter(Boolean).map((s) => decodeURIComponent(s)); }
      catch { throw apiErr('E_INVALID_ARG', 'URL 路径编码不合法', 400); }
      const group = seg[1];

      /* ============ /api/folders ============ */
      if (group === 'folders') {
        if (!originOf()) throw apiErr('E_NOT_READY', '服务地址未就绪，暂时不能上传文件夹', 503);
        const limits = folderSite.folderLimits();
        const limitsView = { maxFiles: limits.maxFiles, maxFileBytes: limits.maxFileBytes, maxTotalBytes: limits.maxTotalBytes, maxDepth: limits.maxDepth, sessionTtlMs: limits.sessionTtlMs };
        if (seg.length === 2) {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          const body = await readJson(req, readBody);
          let meta;
          try {
            meta = folderSite.createFolderSession(outRoot(), { name: body.name, entries: body.files, entry: body.entry, limits });
          } catch (e) { rethrowFolderErr(e); }
          return send(res, 200, {
            ok: true, folderId: meta.folderId, entry: meta.entry, files: meta.files, skipped: meta.skipped,
            fileCount: meta.fileCount, totalBytes: meta.totalBytes, limits: limitsView,
          });
        }
        const folderId = seg[2];
        if (!folderSite.isFolderId(folderId)) throw apiErr('E_FOLDER_NOT_FOUND', '上传会话不存在或已过期，请重新选择文件夹', 404);
        if (seg.length === 3) {
          if (method === 'GET') {
            const meta = folderSite.readFolderMeta(outRoot(), folderId);
            if (!meta) throw apiErr('E_FOLDER_NOT_FOUND', '上传会话不存在或已过期，请重新选择文件夹', 404);
            const up = new Set(meta.uploaded || []);
            const missing = (meta.files || []).map((f) => f.path).filter((p) => !up.has(p));
            return send(res, 200, {
              ok: true, folderId: meta.folderId, name: meta.name, entry: meta.entry, files: meta.files, skipped: meta.skipped,
              uploaded: meta.uploaded || [], missing, complete: missing.length === 0,
              fileCount: meta.fileCount, totalBytes: meta.totalBytes, limits: limitsView,
            });
          }
          if (method === 'DELETE') {
            folderSite.removeFolderSession(outRoot(), folderId);
            return send(res, 200, { ok: true, removed: true });
          }
          return methodNotAllowed(res, send, 'GET, DELETE');
        }
        if (seg.length === 4 && seg[3] === 'files') {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          const body = await readJson(req, readBody);
          const raw = typeof body.base64 === 'string' ? body.base64 : '';
          if (!raw) throw apiErr('E_FOLDER_BAD_ARG', '缺少文件内容（base64）', 400);
          const compact = raw.replace(/\s+/g, '');
          if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
            throw apiErr('E_FOLDER_BAD_ARG', '文件内容不是合法的 base64', 400);
          }
          const buf = Buffer.from(compact, 'base64');
          let r;
          try { r = folderSite.storeFolderFile(outRoot(), folderId, body.path, buf, limits); }
          catch (e) { rethrowFolderErr(e); }
          return send(res, 200, { ok: true, ...r });
        }
        throw apiErr('E_NOT_FOUND', 'not found', 404);
      }

      /* ============ /api/tasks ============ */
      if (group === 'tasks') {
        // GET /api/tasks（列表，含 legacy）
        if (seg.length === 2) {
          if (method === 'GET') {
            const p = url.searchParams;
            const filter = {};
            const deleted = String(p.get('deleted') || '').toLowerCase();
            if (deleted === '1' || deleted === 'true' || deleted === 'include' || deleted === 'all') filter.includeDeleted = true;
            const kindRaw = String(p.get('kind') || '').trim();
            if (kindRaw) filter.kind = kindRaw.split(',').map((s) => s.trim()).filter(Boolean);
            if (p.get('filter')) filter.filter = p.get('filter');
            if (p.get('subkind')) filter.subkind = p.get('subkind');
            if (p.get('legacyOnly') === '1' || p.get('legacyOnly') === 'true') filter.legacyOnly = true;
            if (p.get('includeLegacy') === '0' || p.get('includeLegacy') === 'false') filter.includeLegacy = false;
            const limit = Number(p.get('limit'));
            if (Number.isFinite(limit) && limit > 0) filter.limit = limit;
            const statusFilter = p.get('status') ? String(p.get('status')) : '';
            const methodFilter = p.get('method') ? String(p.get('method')) : '';
            let rows = store.listTasks(filter);
            if (deleted === 'only' || deleted === 'trash') rows = rows.filter((t) => !!t.deletedAt);
            if (statusFilter) rows = rows.filter((t) => t.status === statusFilter);
            if (methodFilter) {
              // 同时给了 method 与 status 时，status 也约束产物状态；只给 method 时任务状态或任一产物状态命中即可
              rows = rows.filter((t) => {
                try {
                  const full = store.getTask(t.id);
                  return (full.artifacts || []).some((a) => a.method === methodFilter
                    && (!statusFilter || a.status === statusFilter || t.status === statusFilter));
                } catch { return false; }
              });
            }
            return send(res, 200, { ok: true, tasks: rows, total: rows.length });
          }
          if (method === 'POST') {
            const body = await readJson(req, readBody);
            if (body.id && !safeIdLike(String(body.id))) throw apiErr('E_INVALID_ARG', 'taskId 不合法：只允许字母数字开头、字母数字 _ . -，最长 64，禁止 / 与 ..', 400);
            const payload = { ...body };
            delete payload.clientRequestId;
            // 若调用方带了 htmlBase64/html，先落盘源文件再建任务（POST /api/tasks 也支持这种便捷写法）
            if (payload.htmlBase64 || payload.html) {
              if (payload.folderId != null) throw apiErr('E_FOLDER_CONFLICT', 'folderId 与 htmlBase64 只能二选一', 400);
              const htmlBuf = decodeHtml(payload);
              delete payload.htmlBase64; delete payload.html;
              const taskId = payload.id || ('t_' + randomBytes(8).toString('hex'));
              const previewKey = (payload.source && payload.source.previewKey) || randomBytes(16).toString('hex');
              if (!safeIdLike(previewKey)) throw apiErr('E_INVALID_ARG', 'previewKey 不合法', 400);
              const written = writeVersionSource({ taskId, versionId: 'v1', previewKey, htmlBuf, htmlName: payload.source && payload.source.htmlName });
              const created = store.createTask({
                ...payload, id: taskId,
                title: payload.title ?? payload.name ?? titleFromHtml(htmlBuf, '未命名任务'),
                source: {
                  ...(payload.source || {}), htmlName: written.htmlName, htmlPath: written.htmlPath,
                  sha256: written.sha256, bytes: written.bytes, encoding: 'utf-8', previewKey,
                  origin: (payload.source && payload.source.origin) || 'upload', sourceMissing: false,
                },
              });
              return send(res, 200, created);
            }
            // 文件夹整包上传：先校验上传会话完整，再把资源树落进任务版本目录并生成入口 HTML。
            if (payload.folderId != null) {
              const folderId = String(payload.folderId);
              const response = withApiIdempotency('api:folderTask', body.clientRequestId ?? null, payload, () => {
                const limits = folderSite.folderLimits();
                let done;
                try { done = folderSite.completeFolderSession(outRoot(), folderId, limits); }
                catch (e) { rethrowFolderErr(e); }
                const taskId = payload.id || ('t_' + randomBytes(8).toString('hex'));
                if (!safeIdLike(String(taskId))) throw apiErr('E_INVALID_ARG', 'taskId 不合法', 400);
                if (existsSync(join(outRoot(), String(taskId)))) throw apiErr('E_DUPLICATE_ID', `任务 id 已存在：${taskId}`, 409);
                const previewKey = (payload.source && payload.source.previewKey) || randomBytes(16).toString('hex');
                if (!safeIdLike(previewKey)) throw apiErr('E_INVALID_ARG', 'previewKey 不合法', 400);
                let written;
                try {
                  written = folderSite.materializeFolderVersion(outRoot(), {
                    taskId, versionId: 'v1', previewKey, meta: done.meta, entry: done.meta.entry, origin: originOf(),
                  });
                } catch (e) { rethrowFolderErr(e); }
                try {
                  const { folderId: _fid, ...rest } = payload;
                  return store.createTask({
                    ...rest, id: taskId,
                    title: rest.title ?? rest.name ?? done.meta.name,
                    source: {
                      ...(isObj(rest.source) ? rest.source : {}), ...written,
                      encoding: 'utf-8', origin: (rest.source && rest.source.origin) || 'upload', sourceMissing: false,
                    },
                  });
                } catch (e) {
                  for (const d of written.dirs || []) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
                  throw e;
                }
              });
              return send(res, 200, response);
            }
            const created = store.createTask(body);
            return send(res, 200, created);
          }
          return methodNotAllowed(res, send, 'GET, POST');
        }

        // POST /api/tasks/convert —— 上传网页直接建 Task+v1+Artifact+Job
        if (seg.length === 3 && seg[2] === 'convert') {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          const body = await readJson(req, readBody);
          const clientRequestId = body.clientRequestId ?? null;
          const { clientRequestId: _c, ...rest } = body;
          const response = withApiIdempotency('api:convert', clientRequestId, rest, () => {
            const folderId = rest.folderId != null && String(rest.folderId) ? String(rest.folderId) : '';
            if (folderId && (rest.htmlBase64 || rest.html)) {
              throw apiErr('E_FOLDER_CONFLICT', 'folderId 与 htmlBase64 只能二选一', 400);
            }
            const htmlBuf = folderId ? null : decodeHtml(rest);
            if (!htmlBuf && !folderId) throw apiErr('E_INVALID_ARG', '缺少 htmlBase64（或 html）', 400, '请把网页内容以 base64 放进 htmlBase64 字段。');
            const methodV = rest.method ?? 'full';
            if (!METHODS.includes(methodV)) throw apiErr('E_INVALID_ARG', `不支持的 method：${methodV}`, 400);
            const taskId = rest.taskId || rest.id || ('t_' + randomBytes(8).toString('hex'));
            if (!safeIdLike(String(taskId)) || String(taskId).startsWith('legacy-')) throw apiErr('E_INVALID_ARG', 'taskId 不合法', 400);
            if (folderId && existsSync(join(outRoot(), String(taskId)))) throw apiErr('E_DUPLICATE_ID', `任务 id 已存在：${taskId}`, 409);
            const previewKey = (rest.source && rest.source.previewKey) || randomBytes(16).toString('hex');
            if (!safeIdLike(String(previewKey))) throw apiErr('E_INVALID_ARG', 'previewKey 不合法', 400);
            let written = null;
            try {
              let folderMeta = null;
              if (folderId) {
                let done;
                try { done = folderSite.completeFolderSession(outRoot(), folderId, folderSite.folderLimits()); }
                catch (e) { rethrowFolderErr(e); }
                folderMeta = done.meta;
                try {
                  written = folderSite.materializeFolderVersion(outRoot(), {
                    taskId, versionId: 'v1', previewKey, meta: done.meta, entry: done.meta.entry, origin: originOf(),
                  });
                } catch (e) { rethrowFolderErr(e); }
              } else {
                written = writeVersionSource({ taskId, versionId: 'v1', previewKey, htmlBuf, htmlName: rest.source && rest.source.htmlName });
              }
              const rpV = rest.rpVersionRequested ?? rest.rpVersion ?? null;
              const artIn = isObj(rest.artifact) ? { ...rest.artifact } : {};
              const source = {
                ...(isObj(rest.source) ? rest.source : {}),
                htmlName: written.htmlName, htmlPath: written.htmlPath,
                sha256: written.sha256, bytes: written.bytes, encoding: 'utf-8',
                previewKey, origin: (rest.source && rest.source.origin) || 'upload', sourceMissing: false,
                folder: written.folder === true, entry: written.entry ?? null, siteDir: written.siteDir ?? null,
                fileCount: written.fileCount ?? null, totalBytes: written.totalBytes ?? null,
              };
              const jobIn = isObj(rest.job) ? { ...rest.job } : {};
              if (rest.createJob === false) delete jobIn.kind;
              const created = store.createTask({
                id: taskId,
                title: rest.title ?? rest.name ?? (folderMeta ? folderMeta.name : titleFromHtml(htmlBuf, '未命名任务')),
                kind: rest.kind ?? 'web',
                subkind: rest.subkind ?? null,
                method: methodV,
                source,
                rpVersion: rpV,
                optionsHash: rest.optionsHash ?? artIn.optionsHash ?? null,
                experimental: rest.experimental === true,
                versionOrigin: rest.versionOrigin ?? 'upload',
                artifact: {
                  ...artIn, method: artIn.method || methodV,
                  rpVersionRequested: rpV,
                  options: rest.options ?? artIn.options ?? null,
                  optionsHash: rest.optionsHash ?? artIn.optionsHash ?? null,
                  status: 'queued',
                  ...(rest.snapshot ? { snapshot: rest.snapshot } : {}),
                },
                job: { ...jobIn, kind: jobIn.kind || rest.jobKind || 'convert', request: jobIn.request ?? null },
                createJob: rest.createJob !== false,
              });
              return {
                ok: true, reused: !!created.reused,
                taskId: created.taskId, versionId: created.versionId,
                artifactIds: created.artifactIds || [], jobIds: created.jobIds || [],
                artifacts: created.artifact ? [created.artifact] : [],
                task: created.task, version: created.version, job: created.job || null,
              };
            } catch (e) {
              if (written) for (const d of written.dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
              throw e;
            }
          });
          return send(res, 200, response);
        }

        if (seg.length === 3 && (seg[2] === 'ai-drafts')) {
          throw apiErr('E_NOT_IMPLEMENTED', 'AI 草稿接口尚未在本版本实现', 501, '可先用 POST /api/tasks 建任务，按需走本地转换引擎。');
        }

        const taskId = seg[2];
        // GET/PATCH/DELETE /api/tasks/:id
        if (seg.length === 3) {
          if (method === 'GET') {
            const full = store.getTask(taskId);
            return send(res, 200, taskView(full));
          }
          if (method === 'PATCH') {
            const body = await readJson(req, readBody);
            if (!isObj(body)) throw apiErr('E_INVALID_ARG', 'patch 必须是对象', 400);
            const updated = store.updateTask(taskId, body);
            return send(res, 200, { ok: true, task: updated });
          }
          if (method === 'DELETE') {
            const deleted = store.deleteTask(taskId);
            return send(res, 200, { ok: true, task: deleted, deleted: true });
          }
          return methodNotAllowed(res, send, 'GET, PATCH, DELETE');
        }

        // /api/tasks/:id/restore
        if (seg.length === 4 && seg[3] === 'restore') {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          const restored = store.restoreTask(taskId);
          return send(res, 200, { ok: true, task: restored });
        }

        // /api/tasks/:id/jobs
        if (seg.length === 4 && seg[3] === 'jobs') {
          if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
          store.getTask(taskId); // 不存在/非法 id 统一 404/400
          const jobs = store.listJobs({ taskId });
          return send(res, 200, { ok: true, jobs });
        }

        // /api/tasks/:id/artifacts（列表）
        if (seg.length === 4 && seg[3] === 'artifacts') {
          if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
          const full = store.getTask(taskId);
          const p = url.searchParams;
          let artifacts = full.artifacts || [];
          for (const k of ['versionId', 'method', 'group', 'status']) if (p.get(k)) artifacts = artifacts.filter((a) => a[k] === p.get(k));
          return send(res, 200, { ok: true, artifacts });
        }

        // /api/tasks/:id/versions
        if (seg.length === 4 && seg[3] === 'versions') {
          if (method === 'GET') {
            const full = store.getTask(taskId);
            return send(res, 200, { ok: true, versions: full.versions || [] });
          }
          if (method === 'POST') {
            const body = await readJson(req, readBody);
            const clientRequestId = body.clientRequestId ?? null;
            const { clientRequestId: _c, ...rest } = body;
            const response = withApiIdempotency(`api:addVersion:${taskId}`, clientRequestId, rest, () => {
              const full = store.getTask(taskId);
              if (full.legacy && full.legacy.isLegacy) throw apiErr('E_LEGACY_READONLY', '旧任务是只读的，如需新能力请先重转/换文件生成新版本', 409);
              if (full.deletedAt) throw apiErr('E_TASK_DELETED', '任务已软删（在回收站），不能修改', 409);
              // 源文件路径由服务端维护：客户端不能借版本接口塞入绝对路径或 ../ 穿越路径
              if (isObj(rest.source) && rest.source.htmlPath !== undefined && rest.source.htmlPath !== null) {
                const hp = String(rest.source.htmlPath);
                if (isAbsolute(hp) || /(^|[\\/])\.\.([\\/]|$)/.test(hp) || hp.includes('\0')) {
                  throw apiErr('E_INVALID_ARG', 'source.htmlPath 不合法', 400);
                }
              }
              const op = String(rest.op || rest.operation || 'reconvert');
              if (!['reconvert', 'replace-file', 'ai-draft-convert'].includes(op)) throw apiErr('E_INVALID_ARG', `不支持的 op：${op}`, 400);
              if (op === 'ai-draft-convert') throw apiErr('E_NOT_IMPLEMENTED', 'AI 草稿转版本尚未在本版本实现', 501);
              const versions = full.versions || [];
              const maxN = versions.reduce((m, v) => Math.max(m, Number(v.n) || 0), 0);
              const nextId = `v${maxN + 1}`;
              let htmlBuf = decodeHtml(rest);
              let htmlName = (rest.source && rest.source.htmlName) || rest.htmlName || null;
              let previewKey = (rest.source && rest.source.previewKey) || randomBytes(16).toString('hex');
              if (!safeIdLike(String(previewKey))) throw apiErr('E_INVALID_ARG', 'previewKey 不合法', 400);
              // 没带新网页 → 从 fromVersionId / 当前查看版本复制同一份源（重转场景）
              let fromFolderSource = null;
              if (!htmlBuf) {
                const fromId = rest.fromVersionId || full.viewedVersionId || full.currentVersionId;
                const fromV = versions.find((v) => v.id === fromId);
                const file = fromV ? findSourceFile(full, fromV) : null;
                if (file) {
                  htmlBuf = readFileSync(file);
                  if (!htmlName && fromV && fromV.source) htmlName = fromV.source.htmlName;
                }
                // 文件夹版本重转/切换 Axure 版本：把整棵资源树一起复制到新版本，并生成新的预览树。
                if (fromV && fromV.source && fromV.source.siteDir && fromV.source.entry) fromFolderSource = fromV.source;
              }
              let written = null;
              if (fromFolderSource) {
                try {
                  written = folderSite.cloneFolderVersion(outRoot(), {
                    taskId, versionId: nextId, previewKey, fromSource: fromFolderSource, origin: originOf(),
                  });
                } catch (e) { rethrowFolderErr(e); }
              } else if (htmlBuf) written = writeVersionSource({ taskId, versionId: nextId, previewKey, htmlBuf, htmlName });
              const source = {
                ...(isObj(rest.source) ? rest.source : {}),
                htmlName: written ? written.htmlName : ((rest.source && rest.source.htmlName) ?? null),
                htmlPath: written ? written.htmlPath : ((rest.source && rest.source.htmlPath) ?? null),
                sha256: written ? written.sha256 : ((rest.source && rest.source.sha256) ?? null),
                bytes: written ? written.bytes : ((rest.source && rest.source.bytes) ?? null),
                encoding: 'utf-8',
                previewKey,
                previewUrl: (rest.source && rest.source.previewUrl) ?? null,
                initialPageName: (rest.source && rest.source.initialPageName) ?? null,
                origin: rest.origin ?? rest.versionOrigin ?? (op === 'replace-file' ? 'replace' : 'reconvert'),
                sourceMissing: written ? false : ((rest.source && rest.source.sourceMissing !== undefined) ? !!rest.source.sourceMissing : true),
                folder: written ? written.folder === true : false,
                entry: written && written.folder ? (written.entry ?? null) : null,
                siteDir: written && written.folder ? (written.siteDir ?? null) : null,
                fileCount: written && written.folder ? (written.fileCount ?? null) : null,
                totalBytes: written && written.folder ? (written.totalBytes ?? null) : null,
              };
              const version = store.addVersion(taskId, {
                label: rest.label ?? `v${maxN + 1}`,
                source,
                optionsHash: rest.optionsHash ?? null,
                origin: rest.origin ?? rest.versionOrigin ?? (op === 'replace-file' ? 'replace' : 'reconvert'),
                rpVersionRequested: rest.rpVersionRequested ?? rest.rpVersion ?? null,
                makeCurrent: rest.makeCurrent !== false,
              });
              const artifactIds = [];
              const jobIds = [];
              const artifacts = [];
              const jobs = [];
              if (rest.method || rest.artifact || rest.createArtifact === true) {
                const methodV = rest.method || (isObj(rest.artifact) && rest.artifact.method) || 'full';
                const artIn = isObj(rest.artifact) ? { ...rest.artifact } : {};
                const a = store.addArtifact(taskId, version.id, {
                  ...artIn, method: methodV, status: 'queued',
                  rpVersionRequested: rest.rpVersionRequested ?? rest.rpVersion ?? null,
                  optionsHash: rest.optionsHash ?? artIn.optionsHash ?? null,
                  options: rest.options ?? artIn.options ?? null,
                  ...(rest.snapshot ? { snapshot: rest.snapshot } : {}),
                });
                artifactIds.push(a.id); artifacts.push(a);
                if (rest.createJob !== false) {
                  const j = store.createJob({
                    taskId, versionId: version.id, artifactId: a.id,
                    kind: rest.jobKind || 'convert', method: methodV,
                    request: (isObj(rest.job) && rest.job.request) || rest.request || null,
                  });
                  jobIds.push(j.id); jobs.push(j);
                }
              }
              return { ok: true, reused: false, versionId: version.id, version, artifactIds, jobIds, artifacts, jobs };
            });
            return send(res, 200, response);
          }
          return methodNotAllowed(res, send, 'GET, POST');
        }

        // /api/tasks/:id/versions/:vid …
        if (seg.length >= 5 && seg[3] === 'versions') {
          const versionId = seg[4];
          // GET /api/tasks/:id/versions/:vid/snapshot-groups —— 场景快照候选分组（按类别归好，给出每类默认代表与分卷计划）
          if (seg.length === 6 && seg[5] === 'snapshot-groups') {
            if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
            const full = store.getTask(taskId);
            if (full.legacy && full.legacy.isLegacy) throw apiErr('E_LEGACY_READONLY', '旧任务是只读的，如需按操作还原请重新拖入网页生成新任务', 409);
            const version = (full.versions || []).find((v) => v.id === versionId);
            if (!version) throw apiErr('E_NOT_FOUND', `版本不存在：${versionId}`, 404);
            const p = url.searchParams;
            const policyIn = {};
            for (const k of ['maxStatePagesPerVolume', 'estNodesPerState', 'maxEstNodesPerVolume']) {
              if (p.get(k) !== null && p.get(k) !== '') policyIn[k] = Number(p.get(k));
            }
            const info = await buildSnapshotInfo(full, version, { rpVersionIn: p.get('rpVersion') ?? version.rpVersionRequested ?? null, volumePolicyIn: policyIn });
            return send(res, 200, { ok: true, ...info });
          }
          // GET /api/tasks/:id/versions/:vid/snapshot-previews?ids=s01,s02 —— 选择列表里的操作后画面缩略预览（本地按需截图 + 缓存）
          if (seg.length === 6 && seg[5] === 'snapshot-previews') {
            if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
            const full = store.getTask(taskId);
            if (full.legacy && full.legacy.isLegacy) throw apiErr('E_LEGACY_READONLY', '旧任务是只读的，如需按操作还原请重新拖入网页生成新任务', 409);
            const version = (full.versions || []).find((v) => v.id === versionId);
            if (!version) throw apiErr('E_NOT_FOUND', `版本不存在：${versionId}`, 404);
            const rawIds = String(url.searchParams.get('ids') || '').split(',').map((x) => x.trim()).filter(Boolean);
            if (!rawIds.length) throw apiErr('E_INVALID_ARG', '缺少要预览的画面', 400);
            if (rawIds.length > 12) throw apiErr('E_INVALID_ARG', '一次最多预览 12 个画面', 400);
            if (rawIds.some((id) => !/^[A-Za-z0-9_-]{1,32}$/.test(id))) throw apiErr('E_INVALID_ARG', '画面编号不合法', 400);
            const ids = [...new Set(rawIds)];
            const svc = snapshotService();
            if (typeof svc.snapshotPreviewsForTask !== 'function') {
              throw apiErr('E_NOT_READY', '按操作还原预览服务还没有就绪', 503, '预览暂不可用不影响勾选和生成；请稍后重试或重启应用。');
            }
            const src = readVersionSource(full, version);
            let previewRes;
            try {
              previewRes = await svc.snapshotPreviewsForTask({ htmlBuf: src.buf, name: src.name, stateIds: ids });
            } catch (e) {
              if (e && typeof e.toPayload === 'function') throw e;
              throw apiErr((e && e.code) || 'E_PREVIEW_FAILED', `生成画面预览失败：${(e && e.message) || e || '未知错误'}`, 500, '预览失败不影响勾选与生成，可以继续操作。');
            }
            return send(res, 200, { ok: true, ...(previewRes || {}) });
          }
          // GET /api/tasks/:id/versions/:vid
          if (seg.length === 5) {
            if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
            const full = store.getTask(taskId);
            const version = (full.versions || []).find((v) => v.id === versionId);
            if (!version) throw apiErr('E_NOT_FOUND', `版本不存在：${versionId}`, 404);
            return send(res, 200, { ok: true, version });
          }
          // GET /api/tasks/:id/versions/:vid/source
          if (seg.length === 6 && seg[5] === 'source') {
            if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, send, 'GET');
            return handleSource(req, res, send, taskId, versionId);
          }
          // POST /api/tasks/:id/versions/:vid/artifacts
          if (seg.length === 6 && seg[5] === 'artifacts') {
            if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
            const body = await readJson(req, readBody);
            const clientRequestId = body.clientRequestId ?? null;
            const { clientRequestId: _c, ...rest } = body;
            const methodV = rest.method ?? 'full';
            if (!METHODS.includes(methodV)) throw apiErr('E_INVALID_ARG', `不支持的 method：${methodV}`, 400);

            // ---- 场景快照：按类别选代表 → 自动分卷 → 每卷一个 artifact/job ----
            if (methodV === 'snapshot') {
              const response = await withApiIdempotencyAsync(`api:addArtifact:${taskId}:${versionId}`, clientRequestId, rest, async () => {
                const full = store.getTask(taskId);
                if (full.legacy && full.legacy.isLegacy) throw apiErr('E_LEGACY_READONLY', '旧任务是只读的，如需按操作还原请重新拖入网页生成新任务', 409);
                if (full.deletedAt) throw apiErr('E_TASK_DELETED', '任务已软删（在回收站），不能修改', 409);
                const version = (full.versions || []).find((v) => v.id === versionId);
                if (!version) throw apiErr('E_NOT_FOUND', `版本不存在：${versionId}`, 404);
                const reqRp = rest.rpVersionRequested ?? rest.rpVersion ?? null;
                const artIn = isObj(rest.artifact) ? { ...rest.artifact } : {};
                const selOpts = isObj(rest.options) ? rest.options : (isObj(artIn.options) ? { ...artIn.options } : {});
                const policyIn = isObj(selOpts.volumePolicy) ? selOpts.volumePolicy : (isObj(rest.volumePolicy) ? rest.volumePolicy : {});
                const info = await buildSnapshotInfo(full, version, { rpVersionIn: reqRp, volumePolicyIn: policyIn });
                const rpVersion = info.rpVersion;
                const policy = info.volumePolicy;
                // 用户自定义画面名称：只接受当前网页里真实存在的 stateId，去掉空名与非法字符；不改 stateId。
                const rawLabels = isObj(selOpts.stateLabels) ? selOpts.stateLabels : {};
                const originalLabel = new Map();
                for (const g of (info.groups || [])) for (const s of (g.states || [])) originalLabel.set(String(s.stateId), String(s.label || s.stateId));
                const labelOverrides = {};
                for (const [id, name] of Object.entries(rawLabels)) {
                  if (!originalLabel.has(String(id)) || typeof name !== 'string') continue;
                  const t = name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
                  if (t && t !== originalLabel.get(String(id))) labelOverrides[String(id)] = t;
                }
                const infoGroups = applySnapshotLabelOverrides(info.groups, labelOverrides);
                const explicitSel = selOpts.onlyTabs === true || Array.isArray(selOpts.selectedStateIds) || Array.isArray(selOpts.selectedGroupIds);
                const sel = resolveSnapshotSelection(infoGroups, explicitSel ? selOpts : undefined);
                if ((sel.unknownIds && sel.unknownIds.length) || (sel.unknownGroupIds && sel.unknownGroupIds.length)) {
                  const bad = [...(sel.unknownIds || []), ...(sel.unknownGroupIds || [])];
                  throw apiErr('E_STATE_UNKNOWN', `选择的画面在当前网页里找不到：${bad.join('、')}`, 400, '源文件可能已更新，请重新拖入网页读取一遍后再选。');
                }
                // 没有可点选内部状态的页面（例如全是外链的导航门户，或脚本动态交互未识别）：
                // 仍允许只保留「初始画面」生成一份单页原型，不能让用户卡在 0/0 无法生成。
                const initialOnly = !sel.stateIds.length && (selOpts.initialOnly === true || !info.groups.length);
                if (!sel.stateIds.length && !initialOnly) {
                  throw apiErr('E_EMPTY_SELECTION',
                    infoGroups.length ? '还没有勾选任何想保留的画面' : '这个网页没有找到点按后会变化的画面，可以改用「按页面还原」生成',
                    400, infoGroups.length ? '至少勾选一个画面，或点「按类别选代表」选择每类代表。' : null);
                }
                const wantFlat = initialOnly ? false : String(selOpts.layout || rest.layout || artIn.layout || '') === 'flat';
                // M1 交互版开关：默认关（不传 / 非 true 都不开启）；开了才参与 optionsHash 与产物组（旧任务幂等复用不受影响）。
                const ixOn = selOpts.ix === true;
                let plan;
                if (initialOnly) {
                  plan = {
                    flat: false, initialOnly: true, volumeCount: 1, totalPages: 1, totalStatePages: 1,
                    selectedStateIds: [], warnings: [],
                    volumes: [{ part: 1, stateCount: 0, pageCount: 1, groups: [], stateIds: [], stateLabels: [], warnings: [] }],
                  };
                } else if (wantFlat) {
                  const labelById = new Map();
                  for (const g of (infoGroups || [])) for (const s of (g.states || [])) labelById.set(s.stateId, s.label || s.title || s.stateId);
                  const flatLabels = sel.stateIds.map((id) => labelById.get(id) || id);
                  plan = {
                    flat: true, volumeCount: 1, totalPages: 1, totalStatePages: 1 + sel.stateIds.length,
                    selectedStateIds: sel.stateIds.slice(), warnings: [],
                    volumes: [{ part: 1, stateCount: sel.stateIds.length, pageCount: 1, groups: [], stateIds: sel.stateIds.slice(), stateLabels: flatLabels, warnings: [] }],
                  };
                } else {
                  plan = planSnapshotVolumes({ groups: infoGroups, selectedStateIds: sel.stateIds, volumePolicy: policy });
                }
                if (!plan.volumeCount) throw apiErr('E_EMPTY_SELECTION', '没有可生成的画面', 400);
                const optionsHash = snapshotOptionsHash({
                  sourceSha256: info.sourceSha256, rpVersion, rpVersionUsed: null, selectionMode: sel.mode,
                  stateIds: sel.stateIds, onlyTabs: sel.mode === 'onlyTabs', volumePolicy: policy,
                  layout: wantFlat ? 'flat' : 'collection', initialOnly: !!initialOnly,
                  stateLabels: labelOverrides, ix: ixOn,
                });
                const gid = optionsHash.slice(0, 16);
                const fullNow = store.getTask(taskId);
                const existingAll = (fullNow.artifacts || []).filter((a) => a.versionId === versionId && a.method === 'snapshot'
                  && a.snapshot && a.snapshot.snapshotGroupId === gid && !a.supersededAt && !a.retiredAt);
                const byPart = new Map();
                for (const a of existingAll) byPart.set(Number(a.snapshot.part), a);
                const partResults = [];
                const artifacts = [];
                const jobs = [];
                const artifactIds = [];
                const jobIds = [];
                let retriedAny = false;
                let allReused = true;
                const selectedGroupIds = [...new Set(plan.volumes.flatMap((v) => v.groups.map((g) => g.groupId)))];
                for (const vol of plan.volumes) {
                  const part = vol.part;
                  const partsCount = plan.volumeCount;
                  const existing = byPart.get(part);
                  let artifact = null;
                  let job = null;
                  let reused = false;
                  let retried = false;
                  if (existing) {
                    if (existing.status === 'done') {
                      artifact = existing; reused = true;
                    } else if (ACTIVE_JOB.has(existing.status)) {
                      artifact = existing; reused = true;
                      const activeJobs = store.listJobs({ taskId, artifactId: existing.id, activeOnly: true });
                      job = activeJobs[0] || null;
                    } else if (['failed', 'canceled', 'interrupted'].includes(existing.status)) {
                      const oldJobs = store.listJobs({ taskId, artifactId: existing.id });
                      const old = oldJobs.slice().reverse().find((j) => ['failed', 'canceled', 'interrupted'].includes(j.status));
                      if (old) {
                        job = store.retryJob(old.id, { request: rest.request ?? (isObj(rest.job) ? rest.job.request : null) ?? null });
                        artifact = store.getArtifact(existing.id); retried = true; retriedAny = true; allReused = false;
                      }
                    }
                  }
                  if (!artifact) {
                    allReused = false;
                    const snapInput = {
                      snapshotGroupId: gid, part, parts: partsCount,
                      totalPages: plan.totalPages, totalStatePages: plan.totalStatePages,
                      partStateIds: vol.stateIds, stateLabels: vol.stateLabels, stateCount: vol.stateCount,
                      groups: vol.groups,
                      selectedCandidateGroupIds: selectedGroupIds,
                      selectedGroupIds: Array.isArray(selOpts.selectedGroupIds) ? selOpts.selectedGroupIds.slice() : selectedGroupIds,
                      selectedStateIds: sel.stateIds,
                      selectionMode: sel.mode, onlyTabs: sel.mode === 'onlyTabs',
                      stateLabelOverrides: labelOverrides,
                      layout: wantFlat ? 'flat' : 'collection',
                      initialOnly: !!initialOnly,
                      ix: ixOn,
                      volumePolicy: policy, volumeWarnings: vol.warnings || [], warnings: plan.warnings || [],
                      rpVersionRequested: rpVersion,
                      optionsHash,
                    };
                    artifact = store.addArtifact(taskId, versionId, {
                      ...artIn, method: 'snapshot', status: 'queued',
                      rpVersionRequested: rpVersion, optionsHash, options: selOpts, snapshot: snapInput,
                      label: initialOnly ? '按操作还原 · 初始画面' : (wantFlat ? '按操作还原 · 平铺一页' : (partsCount > 1 ? `按操作还原 · 第 ${part}/${partsCount} 份` : '按操作还原 · 多页跳转')),
                    });
                    job = store.createJob({
                      taskId, versionId, artifactId: artifact.id, kind: rest.jobKind || 'derive', method: 'snapshot',
                      request: rest.request ?? (isObj(rest.job) ? rest.job.request : null) ?? null,
                    });
                  }
                  artifacts.push(artifact);
                  artifactIds.push(artifact.id);
                  if (job) { jobs.push(job); jobIds.push(job.id); }
                  partResults.push({ part, parts: partsCount, artifactId: artifact.id, jobId: job ? job.id : null, status: artifact.status, reused, retried });
                }
                return {
                  ok: true, reused: allReused, retried: retriedAny,
                  groupId: gid, snapshotGroupId: gid, optionsHash,
                  selection: { mode: sel.mode, selectedStateIds: plan.selectedStateIds, selectedGroupIds },
                  volumePolicy: policy, plan,
                  parts: partResults, artifactIds, jobIds, artifacts, jobs,
                  warnings: plan.warnings || [],
                };
              });
              return send(res, 200, response);
            }

            const response = withApiIdempotency(`api:addArtifact:${taskId}:${versionId}`, clientRequestId, rest, () => {
              const full = store.getTask(taskId);
              if (full.legacy && full.legacy.isLegacy) throw apiErr('E_LEGACY_READONLY', '旧任务是只读的，如需新能力请先重转/换文件生成新版本', 409);
              if (full.deletedAt) throw apiErr('E_TASK_DELETED', '任务已软删（在回收站），不能修改', 409);
              const version = (full.versions || []).find((v) => v.id === versionId);
              if (!version) throw apiErr('E_NOT_FOUND', `版本不存在：${versionId}`, 404);
              const reqRp = rest.rpVersionRequested ?? rest.rpVersion ?? null;
              const reqOptions = rest.options ?? (isObj(rest.artifact) && rest.artifact.options) ?? null;
              const same = (full.artifacts || []).filter((a) => a.versionId === versionId && a.method === methodV && !a.aiEnhanced && !(a.legacy && a.legacy.isLegacy));
              const active = same.find((a) => a.status === 'done' && !a.retiredAt && !a.supersededAt);
              if (active) {
                const out = { ok: true, reused: true, existingArtifactIds: [active.id], jobIds: [] };
                const curRp = active.rpVersionRequested ?? null;
                const curOpts = active.options ?? null;
                const rpChanged = reqRp != null && curRp != null && Number(reqRp) !== Number(curRp);
                const optChanged = reqOptions != null && canonicalJson(reqOptions) !== canonicalJson(curOpts);
                if (rpChanged || optChanged) {
                  out.ignoredRequest = { rpVersionRequested: reqRp, optionsRequested: reqOptions };
                  out.hint = '该方式已生成；改 Axure 版本/选项请用重转生成新版本';
                }
                return out;
              }
              const pending = same.find((a) => ACTIVE_JOB.has(a.status));
              if (pending) {
                const jobs = store.listJobs({ artifactId: pending.id, activeOnly: true });
                return { ok: true, reused: true, artifactIds: [pending.id], jobIds: jobs.map((j) => j.id) };
              }
              const failed = same.filter((a) => ['failed', 'canceled', 'interrupted'].includes(a.status));
              if (failed.length) {
                const a = failed[failed.length - 1];
                const jobs = store.listJobs({ artifactId: a.id });
                const old = jobs.slice().reverse().find((j) => ['failed', 'canceled', 'interrupted'].includes(j.status));
                if (old) {
                  const j = store.retryJob(old.id, { request: rest.request });
                  return { ok: true, reused: false, retried: true, artifactIds: [a.id], jobIds: [j.id] };
                }
              }
              const artIn = isObj(rest.artifact) ? { ...rest.artifact } : {};
              const a = store.addArtifact(taskId, versionId, {
                ...artIn, method: methodV, status: 'queued',
                rpVersionRequested: reqRp,
                optionsHash: rest.optionsHash ?? artIn.optionsHash ?? null,
                options: reqOptions,
              });
              const j = store.createJob({
                taskId, versionId, artifactId: a.id,
                kind: rest.jobKind || 'derive', method: methodV,
                request: rest.request ?? (isObj(rest.job) && rest.job.request) ?? null,
              });
              return { ok: true, reused: false, retried: false, artifactIds: [a.id], jobIds: [j.id], artifacts: [a], jobs: [j] };
            });
            return send(res, 200, response);
          }
          // GET /api/tasks/:id/versions/:vid/artifacts/:aid/preview
          if (seg.length === 8 && seg[5] === 'artifacts' && seg[7] === 'preview') {
            if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, send, 'GET');
            const aid = seg[6];
            const found = findArtifactIn(taskId, aid);
            return handlePreview(req, res, send, url, found.full, found.version, found.artifact);
          }
          // GET /api/tasks/:id/versions/:vid/artifacts/:aid
          if (seg.length === 7 && seg[5] === 'artifacts') {
            if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
            const found = findArtifactIn(taskId, seg[6]);
            return send(res, 200, { ok: true, artifact: found.artifact });
          }
          throw apiErr('E_NOT_FOUND', 'not found', 404);
        }

        // GET /api/tasks/:id/artifacts/:aid/preview
        if (seg.length === 6 && seg[3] === 'artifacts' && seg[5] === 'preview') {
          if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, send, 'GET');
          const found = findArtifactIn(taskId, seg[4]);
          return handlePreview(req, res, send, url, found.full, found.version, found.artifact);
        }
        // GET /api/tasks/:id/artifacts/:aid
        if (seg.length === 5 && seg[3] === 'artifacts') {
          if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
          const found = findArtifactIn(taskId, seg[4]);
          return send(res, 200, { ok: true, artifact: found.artifact });
        }
        // POST /api/tasks/:id/artifacts/:aid/retire
        if (seg.length === 6 && seg[3] === 'artifacts' && seg[5] === 'retire') {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          const found = findArtifactIn(taskId, seg[4]);
          const artifact = store.retireArtifact(found.artifact.id);
          return send(res, 200, { ok: true, artifact });
        }
        throw apiErr('E_NOT_FOUND', 'not found', 404);
      }

      /* ============ /api/jobs ============ */
      if (group === 'jobs') {
        if (seg.length === 3) {
          if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
          const job = store.getJob(seg[2]);
          return send(res, 200, { ok: true, job });
        }
        if (seg.length === 4 && seg[3] === 'cancel') {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          await readJson(req, readBody); // 允许空体
          const job = store.cancelJob(seg[2]);
          return send(res, 200, { ok: true, job });
        }
        if (seg.length === 4 && seg[3] === 'retry') {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          const body = await readJson(req, readBody);
          const opts = {};
          if (body.clientRequestId != null) opts.clientRequestId = String(body.clientRequestId);
          if (body.request !== undefined) opts.request = body.request;
          if (body.id != null) opts.id = String(body.id);
          const job = store.retryJob(seg[2], opts);
          return send(res, 200, { ok: true, job, jobId: job.id, reused: false, retried: true });
        }
        throw apiErr('E_NOT_FOUND', 'not found', 404);
      }

      /* ============ /api/artifacts ============ */
      if (group === 'artifacts') {
        if (seg.length === 2) return methodNotAllowed(res, send, 'GET /api/artifacts/:id');
        const aid = seg[2];
        if (seg.length === 3) {
          if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
          const artifact = store.getArtifact(aid);
          return send(res, 200, { ok: true, artifact });
        }
        if (seg.length === 4 && seg[3] === 'preview') {
          if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, send, 'GET');
          const artifact = store.getArtifact(aid);
          let task = null; let version = null;
          try { task = store.getTask(artifact.taskId); } catch { task = null; }
          if (task) version = (task.versions || []).find((v) => v.id === artifact.versionId) || null;
          return handlePreview(req, res, send, url, task, version, artifact);
        }
        if (seg.length === 4 && seg[3] === 'pages') {
          if (method !== 'GET') return methodNotAllowed(res, send, 'GET');
          const artifact = store.getArtifact(aid);
          return send(res, 200, {
            ok: true, artifactId: aid,
            pageCount: Number.isFinite(artifact.pageCount) ? artifact.pageCount : (artifact.pages || []).length,
            pages: artifact.pages || [],
          });
        }
        if (seg.length === 4 && seg[3] === 'structure') {
          // 可绘制结构尚未生产：与「旧产物无结构」同一契约码，不伪造
          const artifact = store.getArtifact(aid);
          if (artifact.legacy && artifact.legacy.isLegacy) throw apiErr('E_NO_STRUCTURE', '旧产物没有可绘制结构（只读）', 404);
          throw apiErr('E_NO_STRUCTURE', '该产物暂未生成可绘制结构', 404, '结构生产由引擎侧后续接入；当前可看结果图并用 Axure 打开。');
        }
        if (seg.length === 4 && seg[3] === 'report') {
          const artifact = store.getArtifact(aid);
          if (!artifact.reportUrl) throw apiErr('E_NOT_FOUND', '该产物还没有报告', 404);
          return send(res, 200, { ok: true, artifactId: aid, reportUrl: artifact.reportUrl });
        }
        if (seg.length === 4 && seg[3] === 'retire') {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          await readJson(req, readBody);
          const artifact = store.getArtifact(aid);
          const retired = store.retireArtifact(artifact.id);
          return send(res, 200, { ok: true, artifact: retired });
        }
        if (seg.length === 4 && (seg[3] === 'open-axure' || seg[3] === 'reveal')) {
          if (method !== 'POST') return methodNotAllowed(res, send, 'POST');
          await readJson(req, readBody);
          const artifact = store.getArtifact(aid);
          const file = artifactFile(artifact);
          if (!file) throw apiErr('E_FILE_MISSING', '产物文件已经不在了', 404);
          const okOpen = seg[3] === 'open-axure' ? openPath(file) : revealPath(file);
          if (!okOpen) throw apiErr('E_OPEN_FAILED', seg[3] === 'open-axure' ? '没能用 Axure 打开，请确认已安装 Axure RP' : '没能在访达/资源管理器中显示该文件', 500);
          return send(res, 200, { ok: true, file: basename(file) });
        }
        throw apiErr('E_NOT_FOUND', 'not found', 404);
      }
      return false;
    } catch (e) {
      return sendFailure(res, send, e);
    }
  }

  function artifactFile(artifact) {
    const out = outRoot();
    const cands = [];
    const rel = artifact.relPath ? String(artifact.relPath) : '';
    if (rel) {
      cands.push(resolveInside(out, rel));
      cands.push(resolveInside(out, basename(rel)));
    }
    if (artifact.rpName) {
      cands.push(resolveInside(out, basename(String(artifact.rpName))));
      if (rel) cands.push(resolveInside(out, join(dirname(rel), basename(String(artifact.rpName)))));
    }
    if (artifact.internalDir) {
      const base = basename(rel || String(artifact.rpName || ''));
      if (base) cands.push(resolveInside(out, join(String(artifact.internalDir), base)));
      if (base) cands.push(resolveInside(dataRoot(), join(String(artifact.internalDir), base)));
    }
    return firstExistingFile(cands.filter(Boolean));
  }

  return { handle, outRoot };
}

export default createTaskApi;

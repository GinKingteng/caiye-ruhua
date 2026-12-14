#!/usr/bin/env node
/**
 * Proto Studio — 最小可行的「一句话 → 可编辑 Axure 原型」客户端
 *
 * 流程：自然语言需求 → AI 生成 RP/1 JSON → 语法校验（失败自动重试）→
 *       compile（出预览图）→ buildInteractiveRp（出原生 .rp）
 *
 * 跨平台：路径全部走 path.join，Python 解释器可配置（Windows 填 python.exe 即可）。
 */
import http from 'node:http';
import { homedir } from 'node:os';
import { readFileSync, writeFileSync, existsSync, mkdirSync, createReadStream, statSync, readdirSync, unlinkSync, copyFileSync, renameSync, rmSync, openSync, readSync, closeSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseName, isAbsPath, listProcesses, killTree, descendantPids, openPath, openUrl, revealPath, IS_WIN, IS_MAC } from './platform.mjs';
import { parseRp1 } from './rp1parse.mjs';
import { dirname, join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(HERE, 'vendor', 'zee-rp');
let OUT = process.env.PROTO_OUT || join(homedir(), 'Documents', '青藤原型');

// 给用户在 Finder 里看得懂的文件名：<标题>.rp，重名自动 -2
function humanRpName(title) {
  const clean = String(title || '')
    .replace(/[\\/:*?"<>|\n\r\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[，,。；;：:、]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16) || '未命名原型';
  let p = join(OUT, clean + '.rp');
  let i = 2;
  while (existsSync(p)) { p = join(OUT, `${clean}-${i}.rp`); i += 1; }
  return basename(p);
}

// AI 生成的 spec 里带一个短名字（如「客户列表」），优先用它
function specName(rpPath) {
  try {
    const j = String(rpPath).replace(/\.rp$/i, '.json');
    if (existsSync(j)) {
      const d = JSON.parse(readFileSync(j, 'utf8'));
      if (d && d.name) return String(d.name);
    }
  } catch { /* ignore */ }
  return '';
}

// 把机器名产物复制一份成可读名（原文件保留，作为中间产物）
function publishReadable(srcPath, title) {
  try {
    if (!srcPath || !existsSync(srcPath)) return null;
    const name = humanRpName(specName(srcPath) || title);
    copyFileSync(srcPath, join(OUT, name));
    // 预览图也复制一份同名，历史里点开才有图
    const idDir = join(OUT, baseName(String(srcPath).replace(/\.rp$/i, '')));
    const pv = join(idDir, '01-preview.png');
    if (existsSync(pv)) {
      try { copyFileSync(pv, join(OUT, name.replace(/\.rp$/i, '') + '.png')); } catch {}
    }
    return name;
  } catch { return null; }
}
/* ---------- 任务进度 / 取消 ----------
   前端提交转换时带一个 jobId（就是它自己的任务 id），服务端在这条流水线的
   关键节点上打点；前端轮询 /api/progress 拿「现在真的在哪一步」，不再按秒数猜。
   报不出进度的路径（比如 AI 生成）前端走不确定态，不编造百分比。 */
const JOBS = new Map(); // jobId → { step, label, total, startedAt, canceled, children }
const STAGES = [
  { key: 'read', label: '读页面结构', step: 0 },
  { key: 'extract', label: '拆成元件', step: 1 },
  { key: 'compile', label: '写成 Axure', step: 2 },
  { key: 'pack', label: '打包 .rp', step: 3 },
];

// 当前 node 进程的所有后代 pid（实现见 platform.mjs，Windows 走 CIM）

function beginJob(id) {
  const job = {
    id, step: 0, label: STAGES[0].label, total: STAGES.length,
    startedAt: Date.now(), canceled: false,
    children: descendantPids(), // 开工前就存在的，不能碰
  };
  JOBS.set(id, job);
  // 顺手清掉太久之前、没人再问的记录
  for (const [k, v] of JOBS) {
    if (Date.now() - v.startedAt > 10 * 60 * 1000) JOBS.delete(k);
  }
  return job;
}
function stageOf(id, key) {
  const j = JOBS.get(id);
  if (!j) return;
  const s = STAGES.find(x => x.key === key);
  if (!s) return;
  j.step = s.step; j.label = s.label;
}
function throwIfCanceled(id) {
  const j = JOBS.get(id);
  if (j && j.canceled) {
    const e = new Error('已取消');
    e.canceled = true;
    throw e;
  }
}
// 杀掉本次转换新拉起的子进程（Chrome 是独立进程组，先杀组再杀进程）
function killJobChildren(job) {
  const now = descendantPids();
  // 并行任务都在同一个 node 下：另一个任务开工后新起的进程也会出现在差集里。
  // 先把「其它仍在跑的任务开工后新起的进程」排除，避免取消 A 把 B 的 Chrome/解释器杀掉。
  const ownedByOthers = new Set();
  for (const [jid, j] of JOBS) {
    if (jid === job.id || j.canceled || j.doneMs) continue;
    for (const p of now) if (!j.children.has(p)) ownedByOthers.add(p);
  }
  const fresh = [...now].filter(p => !job.children.has(p) && !ownedByOthers.has(p));
  for (const p of fresh) killTree(p);

  // Chrome 的真身会从 detached 启动器里 fork 出来、被 launchd 收养（ppid=1），
  // 之后就查不到在 node 的进程树里了。按「本次任务开始之后启动的 zee-studio 临时
  // profile」把它补收一遍，否则取消完用户机器上会留一堆后台 Chrome。
  let stray = 0;
  try {
    for (const p of listProcesses()) {
      // 只认「Chrome 的临时 profile 目录」这一条，不要只匹配目录名前缀：
      // 命令行里恰好提到这个字符串的进程（日志、grep、编辑器）不是我们要动的对象。
      if (!/--user-data-dir=\S*zee-studio-chrome-/.test(p.command)) continue;
      if (!p.pid || p.pid === process.pid || job.children.has(p.pid)) continue;
      if (Number.isFinite(p.started) && p.started + 2000 < job.startedAt) continue; // 早于本次任务，不动
      if (killTree(p.pid)) stray++;
    }
  } catch { /* 拿不到进程表就算了 */ }

  return fresh.length + stray;
}

// 配置与历史放哪：mac 一直写在安装目录（用户目录下的 .app 可写）；
// Windows 装到 Program Files 时安装目录只读，所以改到 %LOCALAPPDATA%\裁页入画。
// PROTO_DATA 可强制指定，测试与绿色版都靠它隔离。
const DATA_DIR = (() => {
  const forced = process.env.PROTO_DATA;
  if (forced) { try { mkdirSync(forced, { recursive: true }); return forced; } catch {} }
  if (IS_WIN) {
    // 用 Local 而不是 Roaming：配置和历史是这台机器的本地状态，
    // 域环境里 Roaming 会被同步到别的机器，反而把别人的历史带过来。
    const base = process.env.LOCALAPPDATA
      || join(process.env.USERPROFILE || homedir(), 'AppData', 'Local');
    const d = join(base, '裁页入画');
    try { mkdirSync(d, { recursive: true }); return d; } catch {}
  }
  return HERE;
})();
const CONFIG_PATH = join(DATA_DIR, 'config.json');
const PROMPT_PATH = join(HERE, 'prompt', 'system.md');
const PORT = Number(process.env.PORT || 7788);
const APP_VERSION = '0.9.0-beta.14';

mkdirSync(OUT, { recursive: true });
const HISTORY = join(DATA_DIR, 'history.json');

/* ---------- 配置 ---------- */
const DEFAULT_CONFIG = {
  apiBase: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  // 多套模型：用户想配几个就配几个，AI 生成那边选一个用。
  // 老版本的 apiBase/apiKey/model 保留，第一次读配置时迁移成一条。
  models: [],
  activeModelId: '',
  python: process.platform === 'win32' ? 'python' : 'python3',
  maxRetry: 2,
  // 生成哪个版本的 .rp：11 = Axure RP 11（当前主流），9 = Axure RP 9（老项目）。
  // 默认 11——生成 9 的包在 Axure 11 里打开后一编辑就报错（用户实测）。
  rpVersion: 11,
  // Axure 11 原生高级元件开关（默认全关：关着时产物与旧版完全一致）。
  // 只对 11 生效；9 格式没有这些元件，转换时自动走原来的组/显示隐藏方案。
  nativeWidgets: { tables: true, panels: true, repeaters: true, iconVector: false },
};
function loadConfig() {
  let c;
  if (!existsSync(CONFIG_PATH)) c = { ...DEFAULT_CONFIG };
  else {
    try { c = { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) }; }
    catch { c = { ...DEFAULT_CONFIG }; }
  }
  if (!Array.isArray(c.models)) c.models = [];
  // 老配置迁移：只有 apiBase/apiKey 没有 models 时，把那一套搬进数组
  if (!c.models.length && (c.apiKey || c.apiBase)) {
    c.models.push({
      id: 'm-default',
      name: '默认',
      provider: 'custom',
      base: c.apiBase || DEFAULT_CONFIG.apiBase,
      key: c.apiKey || '',
      model: c.model || DEFAULT_CONFIG.model,
    });
  }
  if (!c.activeModelId || !c.models.some(m => m.id === c.activeModelId)) {
    c.activeModelId = c.models[0]?.id || '';
  }
  return c;
}

// 应用版本：安装包读 Info.plist，源码运行读 package.json（检查更新用）
function appVersion() {
  // Windows 壳没有 Info.plist：由宿主在启动 server 时通过环境变量传真实版本。
  if (process.env.CAIYE_VERSION) return String(process.env.CAIYE_VERSION).trim();
  try {
    const p = join(HERE, '..', '..', 'Info.plist');
    const m = String(readFileSync(p, 'utf8')).match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    if (m && m[1]) return m[1].trim();
  } catch {}
  try {
    const pkg = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'));
    return String(pkg.version || '');
  } catch {}
  return '';
}

// 取当前要用的那套模型配置；老字段仍然兜底，保证任何情况下都能调通
function activeModel(cfg) {
  const list = Array.isArray(cfg.models) ? cfg.models : [];
  const one = list.find(m => m.id === cfg.activeModelId) || list[0] || null;
  if (one && one.base && one.key) {
    return { base: one.base, key: one.key, model: one.model || DEFAULT_CONFIG.model, name: one.name || '' };
  }
  return { base: cfg.apiBase, key: cfg.apiKey, model: cfg.model, name: '' };
}

// 产物目录：配置文件里的 outDir 生效（必须在 loadConfig 定义之后调用）
try {
  const _cfg = loadConfig();
  // 显式环境变量优先：隔离验证/临时实例不写用户正式产物目录
  if (process.env.PROTO_OUT) OUT = process.env.PROTO_OUT;
  else if (_cfg && typeof _cfg.outDir === 'string' && isAbsPath(_cfg.outDir)) OUT = _cfg.outDir;
} catch { /* 首次运行没有配置文件 */ }
/* 打包进 app 的 Python 运行时：Resources/pyenv/python + Resources/pyenv/site
   有这个就不依赖系统 Python，也不依赖用户填的解释器路径。 */
const PY_HOME = join(dirname(HERE), 'pyenv', 'python');
// mac 包是 python-build-standalone 布局（bin/python3.12），
// Windows 包是完整 CPython 发行版（python.exe + Lib\site-packages）。
const BUNDLED_PY_BIN = IS_WIN ? join(PY_HOME, 'python.exe') : join(PY_HOME, 'bin', 'python3.12');
const BUNDLED_PY_SITE = IS_WIN ? join(PY_HOME, 'Lib', 'site-packages') : join(dirname(HERE), 'pyenv', 'site');
function bundledPython() {
  try { return existsSync(BUNDLED_PY_BIN) ? BUNDLED_PY_BIN : ''; } catch { return ''; }
}

function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}


// Node 的 ESM 动态 import 只吃 file:// URL。mac/Linux 传绝对路径能过，
// Windows 传 "d:\a\..." 会报 "Only URLs with a scheme in: file, data, and node are supported"。
// 统一走 pathToFileURL，别在调用处各写各的。
const importPath = p => import(pathToFileURL(p).href);

/* ---------- 工具 ---------- */
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 8 * 1024 * 1024) { const e = new Error('请求太大（上限 8 MB）'); e.status = 413; reject(e); } });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function run(cmd, args, opts = {}) {
  return new Promise(resolve => {
    // windowsHide：Windows 上不加这个，每调一次 python 都闪一个黑色控制台
    const p = spawn(cmd, args, { cwd: opts.cwd || HERE, env: { ...process.env, ...opts.env }, windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code, out, err }));
    p.on('error', e => resolve({ code: -1, out, err: String(e.message || e) }));
  });
}
function pythonEnv(cfg) {
  const env = { ZEE_PYTHON: process.env.ZEE_PYTHON || effectivePython(cfg) };
  if (!IS_WIN && existsSync(BUNDLED_PY_SITE)) env.PYTHONPATH = BUNDLED_PY_SITE;
  return env;
}
function effectivePython(cfg) {
  // 内置解释器优先；config 里配的路径必须真实存在才算数（换机器后旧路径会失效）
  const b = bundledPython();
  if (b) return b;
  try {
    if (cfg && cfg.python && existsSync(cfg.python)) return cfg.python;
  } catch {}
  return IS_WIN ? 'python' : 'python3';
}

/* ---------- 调 AI ---------- */
async function callAI(cfg, messages, opts) {
  const am = activeModel(cfg);
  if (!am.key) throw new Error('还没配置 API Key，点右上角「设置」填入。');
  const url = String(am.base || '').replace(/\/+$/, '') + '/chat/completions';
  const o = opts || {};
  const body = {
    model: am.model,
    messages,
    temperature: o.temperature == null ? 0.3 : o.temperature,
    max_tokens: o.maxTokens || 8000,
  };
  if (!o.noJson) body.response_format = { type: 'json_object' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + am.key },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`AI 接口返回 ${r.status}：${text.slice(0, 400)}`);
    const json = JSON.parse(text);
    const choice = json?.choices?.[0];
    const content = choice?.message?.content;
    if (!content) {
      // 推理模型（如 deepseek-v4-pro）偶发只回 reasoning_content、content 为空：
      // 先自动重试一次，仍空就给一句能看懂的话，别把原始 JSON 甩给用户
      const reasoning = String(choice?.message?.reasoning_content || '').trim();
      if (!o._retriedEmpty) {
        // 推理模型偶发把额度全花在思考上，content 为空：加长重试一次
        return callAI(cfg, messages, { ...o, _retriedEmpty: true, maxTokens: 32768 });
      }
      if (reasoning) {
        throw new Error('模型这次只返回了思考过程，没有输出页面内容。请点重试；如果反复这样，去设置里换一个模型（推荐 DeepSeek V4.1 Flash）。');
      }
      throw new Error('AI 没有返回内容。请点重试；如果反复这样，检查 Key 与模型名是否可用。');
    }
    if (choice.finish_reason === 'length') {
      if (!o._retriedLong) {
        // 这个需求不一定太大，可能只是这次把额度花在了思考上：加长重试一次再下结论
        return callAI(cfg, messages, { ...o, _retriedLong: true, maxTokens: 32768 });
      }
      const e = new Error('生成的页面太长，超出了模型一次能写完的量。');
      e.truncated = true;
      e.partial = content;
      throw e;
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}


/* 括号不匹配时做最小修复：定位第一个多余的闭合符并删除，最多试 20 次 */
function repairJson(text) {
  let s = text.trim();
  if (s.startsWith('```')) s = s.replace(/^```[a-z]*\n?/i, '').replace(/```$/, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a > 0) s = s.slice(a);
  if (b >= 0 && b < s.length - 1) s = s.slice(0, b + 1);

  for (let round = 0; round < 20; round++) {
    try { return JSON.parse(s); } catch (e) {
      const m = /position (\d+)/.exec(e.message);
      if (!m) break;
      const pos = +m[1];
      // 在错误位置附近找多余闭合符：从 pos 往前找最近的 } 或 ]
      let cut = -1;
      for (let i = Math.min(pos, s.length - 1); i >= Math.max(0, pos - 40); i--) {
        if (s[i] === ']' || s[i] === '}') { cut = i; break; }
      }
      if (cut < 0) break;
      s = s.slice(0, cut) + s.slice(cut + 1);
    }
  }
  return null;
}

/* 从模型输出里抠出 JSON（容忍 ```json 包裹） */

// HTML 导入会把 CSS 渐变原样写进 fill，而 RP/1 的 fill 只接受纯色。
// 这里把非法的渐变/函数值退化成渐变里的第一个颜色，保证能编译。
function rgbToHex(str) {
  const m = String(str).match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (!m) return null;
  const to = (n) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0').toUpperCase();
  return '#' + to(m[1]) + to(m[2]) + to(m[3]);
}

function sanitizeRp1(text) {
  let fixed = 0;
  const out = text.replace(/\b(fill|color|stroke)="([^"]*)"/g, (whole, prop, val) => {
    const v = val.trim();
    if (!v) return whole;
    // 合法：$token、#RGB/#RRGGBB/#RRGGBBAA、rgb()/rgba()、none、transparent
    if (/^\$[\w-]+$/.test(v)) return whole;
    if (/^#[0-9A-Fa-f]{3,8}$/.test(v)) return whole;
    if (/^rgba?\(/i.test(v)) return whole;
    if (/^(none|transparent|inherit|currentColor)$/i.test(v)) return whole;
    // 非法：渐变等多色值，取第一个颜色
    fixed++;
    const hex = rgbToHex(v);
    if (hex) return `${prop}="${hex}"`;
    const h = v.match(/#[0-9A-Fa-f]{6}\b/);
    if (h) return `${prop}="${h[0]}"`;
    return prop === 'fill' ? `${prop}="none"` : whole;
  });
  // borderSides 允许字符串，但原生层按位掩码（top=1 right=2 bottom=4 left=8）解析，
  // html-import 会写成 "bottom" 这种文本，必须转成数字
  const withSides = out.replace(/\bborderSides=(?:"([^"]*)"|([a-z ]+?)(?=\s|$))/g, (whole, q, bare) => {
    const val = (q !== undefined ? q : bare) || '';
    const v = val.trim();
    if (/^\d+$/.test(v)) return whole;
    const map = { top: 1, right: 2, bottom: 4, left: 8 };
    let mask = 0;
    if (/all/i.test(v)) mask = 15;
    else v.split(/[\s,]+/).forEach(k => { if (map[k.toLowerCase()]) mask |= map[k.toLowerCase()]; });
    fixed++;
    return mask ? `borderSides=${mask}` : '';
  });
  return { text: withSides, fixed };
}

function extractJson(text) {
  try { return __extractJsonStrict(text); }
  catch (e) {
    const fixed = repairJson(text);
    if (fixed) { console.log('[repair] JSON 括号异常，已自动修复'); return fixed; }
    throw e;
  }
}
function __extractJsonStrict(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fence ? fence[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI 输出里找不到 JSON');
  return JSON.parse(raw.slice(start, end + 1));
}

/* ---------- 编译流水线 ---------- */
async function checkSpec(cfg, specPath) {
  const r = await run(effectivePython(cfg), [join(VENDOR, 'scripts', 'proto.py'), 'check', '--spec', specPath], {
    env: pythonEnv(cfg),
  });
  // check 会返回结构化 JSON：structural_ok 才是「能不能编译」的判据；
  // aesthetic_ok 只是审美建议（例如留白过多），不该拦下生成。
  let parsed = null;
  const lastLine = r.out.trim().split('\n').filter(Boolean).pop() || '';
  try { parsed = JSON.parse(lastLine); } catch { /* 非 JSON 输出 */ }

  if (parsed) {
    const ok = parsed.structural_ok !== false && parsed.ok !== false;
    const diags = (parsed.diagnostics || []).concat(parsed.errors || []);
    const detail = ok ? '' : JSON.stringify(diags.length ? diags : parsed).slice(0, 1500);
    return { ok, detail, warnings: parsed.warnings || [] };
  }
  const detail = (r.err || r.out).slice(0, 1500);
  return { ok: r.code === 0, detail, warnings: [] };
}

// 编译产物里常出现「frame-grp-root 套一层 frame-xxx」的壳，Axure 里打开整页是一个大组合，
// 要改任何东西都得先取消组合。这里把只有一层、且覆盖整页的壳拆掉，让元件直接挂在页面上。

// 把连续的「表格行」组包进一个「表格 N」父组：Axure 图层面板里能一眼看出这是表格，
// 整块移动/复制也方便。组几何取行组的并集。
function nestTableRows(items) {
  const isRow = it => it && it.itemType !== 1 && /^表格行\s*\d+$/.test(String(it.name || ''));
  const out = [];
  let tableSeq = 0;
  let i = 0;
  while (i < items.length) {
    if (isRow(items[i])) {
      const kids = [];
      let j = i;
      while (j < items.length && isRow(items[j])) { kids.push(items[j]); j++; }
      if (kids.length >= 2) {
        tableSeq++;
        const xs = kids.map(k => (k.rect && k.rect.location && k.rect.location.x) || 0);
        const ys = kids.map(k => (k.rect && k.rect.location && k.rect.location.y) || 0);
        const rs = kids.map(k => (k.rect && k.rect.location && k.rect.location.x || 0) + ((k.rect && k.rect.size && k.rect.size.width) || 0));
        const bs = kids.map(k => (k.rect && k.rect.location && k.rect.location.y || 0) + ((k.rect && k.rect.size && k.rect.size.height) || 0));
        const x = Math.min(...xs), y = Math.min(...ys);
        out.push({
          flippedHorizontal: false, flippedVertical: false,
          id: 'w-table-' + tableSeq, name: '表格 ' + tableSeq,
          visible: true, isLocked: false, isNameDynamic: false, rotation: 0,
          rect: { location: { x, y }, size: { width: Math.max(...rs) - x, height: Math.max(...bs) - y } },
          resizingConstraints: { hasFixedLeft: true, hasFixedRight: false, hasFixedTop: true, hasFixedBottom: false, hasFixedWidth: true, hasFixedHeight: true },
          itemType: 0, effects: [], scene: { items: kids },
        });
      } else {
        out.push(...kids);
      }
      i = j;
    } else {
      out.push(items[i]); i++;
    }
  }
  return out;
}

function flattenRootGroups(outDir) {
  // 只拆「页面壳」：root 层、body 容器层。业务分组（卡片、表格行）不叫这些名字。
  // 多页时同名会加 -2 / -3 后缀，后缀要一起认
  const isRootShell = name => /(grp-root|frame-root|grp-html_box|frame-html_box)[-_]?\d*$/i.test(String(name || ''));
  try {
    const files = readdirSync(outDir).filter(f => /\.axvg\.json$/.test(f));
    for (const f of files) {
      const p = join(outDir, f);
      const doc = JSON.parse(readFileSync(p, 'utf8'));
      const scene = doc.scene || doc;
      let items = scene.items || [];
      let changed = false;
      let rowSeq = 0;
      let listSeq = 0;
      // itemType: 1 = 普通元件，0/2 = 组合（见 native-scene.mjs 的 group 判定）
      for (let guard = 0; guard < 8; guard++) {
        let hit = false;
        const next = [];
        for (const it of items) {
          const isGroup = it.itemType !== 1;
          const kids = (it.scene && it.scene.items) || [];
          // 行组保护：一个页面壳里若已有多个子组（表格行/卡片行），说明壳下面
          // 是业务分组而不是更多的页面壳——给它们改成行组名，拆壳后保留，
          // 避免被后面的 isRootShell 循环当成页面壳一起拆掉。
          if (isGroup && kids.length) {
            const childGroups = kids.filter(k => k.itemType !== 1);
            if (childGroups.length >= 2) {
              // 只保护「叶子行组」（组里不再套组）；外层容器继续当壳拆掉，
              // 让真正的行组浮上来。序号跨容器递增，避免同名。
              childGroups.forEach(k => {
                const sub = (k.scene && k.scene.items) || [];
                const isLeafGroup = !sub.some(c => c.itemType !== 1);
                if (isLeafGroup && isRootShell(k.name)) {
                  // 真正的表格行：≥3 个元件、基本同一水平线、x 各不相同（多列）。
                  // 卡片这种「背景 + 标题 + 描述」是竖排，归为列表行，别被表格父组收走。
                  const cells = sub.filter(c => c.itemType === 1 && c.rect && c.rect.location);
                  const ys = cells.map(c => c.rect.location.y || 0);
                  const xs = cells.map(c => c.rect.location.x || 0);
                  const sameRow = cells.length >= 3
                    && (Math.max(...ys) - Math.min(...ys)) <= 8
                    && new Set(xs.map(x => Math.round(x / 4))).size >= 3;
                  k.name = sameRow ? '表格行 ' + (++rowSeq) : '列表行 ' + (++listSeq);
                }
              });
            }
          }
          if (isGroup && isRootShell(it.name) && kids.length) { next.push(...kids); hit = true; continue; }
          next.push(it);
        }
        if (!hit) break;
        items = next;
        changed = true;
      }
      items = nestTableRows(items);
      changed = true;
      if (changed) {
        scene.items = items;
        writeFileSync(p, JSON.stringify(doc, null, 2));
        console.log('[flatten]', f, '→', items.length, '个顶层元件');
      }
    }
  } catch (e) {
    console.warn('[flatten] skipped:', e.message);
  }
}

async function compileAndBuild(cfg, specPath, jobId, onStage, rpVersionOverride, nativeModels = null) {
  const tCompile0 = Date.now();
  const outDir = join(OUT, jobId);
  mkdirSync(outDir, { recursive: true });
  if (onStage) onStage('compile');
  const comp = await run(effectivePython(cfg), [join(VENDOR, 'scripts', 'proto.py'), 'compile', '--spec', specPath, '--out-dir', outDir], {
    env: pythonEnv(cfg),
  });
  const planPath = join(outDir, 'compile-plan.json');
  // proto.py 在「结构性审计不过」时也会返回非 0，但 plan 已经产出了。
  // 这种情况要继续，把审计结论如实告诉用户，不要当成编译失败。
  if (comp.code !== 0 && !existsSync(planPath)) {
    throw new Error('编译失败：' + (comp.err || comp.out).slice(-800));
  }
  if (!existsSync(planPath)) throw new Error('编译没有产出 compile-plan.json');
  flattenRootGroups(outDir);
  const msCompile = Date.now() - tCompile0;

  const tPack0 = Date.now();
  if (onStage) onStage('pack');
  const { buildInteractiveRp } = await importPath(join(VENDOR, 'scripts', 'proto.mjs'));
  const rpPath = join(OUT, jobId + '.rp');
  // 重新转换（再转一次 / 重新选文件 / 重试）会落到同一任务目录：先清掉旧 .rp，
  // 否则 proto.mjs 会以 "Output .rp already exists" 拒绝覆盖（用户 2026-12-09 实测发现）
  try { if (existsSync(rpPath)) unlinkSync(rpPath); } catch {}
  const rpVersion = Number(rpVersionOverride) === 11 ? 11 : Number(rpVersionOverride) === 9 ? 9 : (Number(cfg.rpVersion) === 9 ? 9 : 11);
  console.log('[build] rpVersion =', rpVersion, '| cfg.rpVersion =', cfg.rpVersion);
  // 原生高级元件模型（仅 11 且该页面有模型时才有文件）：表格等元件的克隆/替换交给 proto.mjs
  let nativeWidgetsPath = null;
  if (nativeModels && Array.isArray(nativeModels) && nativeModels.some(p => p && Array.isArray(p.tables) && p.tables.length)) {
    nativeWidgetsPath = join(outDir, 'native-models.json');
    writeFileSync(nativeWidgetsPath, JSON.stringify(nativeModels), 'utf8');
  }
  const _nwBuild = cfg.nativeWidgets || DEFAULT_CONFIG.nativeWidgets;
  let r, rpVersionUsed = rpVersion, rpWarning = '';
  try {
    r = buildInteractiveRp(planPath, rpPath, { sourcePath: specPath, rpVersion, nativeWidgetsPath: rpVersion === 11 ? nativeWidgetsPath : null, nativeRepeaters: rpVersion === 11 && !!_nwBuild.repeaters });
  } catch (e) {
    // Axure 11 格式不支持原生表单控件（input/select/textarea）；遇到就自动降级到 9，
    // 并把原因带回前端提示，别让用户对着一个失败的任务猜
    if (rpVersion === 11 && /Native form controls/.test(String(e && e.message || e))) {
      console.log('[build] native form controls need RP9, fallback 9');
      r = buildInteractiveRp(planPath, rpPath, { sourcePath: specPath, rpVersion: 9 });
      rpVersionUsed = 9;
      rpWarning = '这个页面含原生表单控件（输入框/下拉/多行文本），Axure 11 格式不支持，已自动按 Axure 9 格式生成。';
    } else throw e;
  }

  const previewPath = join(outDir, '01-preview.png');
  return {
    rpPath,
    previewPath: existsSync(previewPath) ? previewPath : null,
    auditPath: existsSync(join(outDir, 'audit-report.json')) ? join(outDir, 'audit-report.json') : null,
    rpBytes: existsSync(rpPath) ? statSync(rpPath).size : 0,
    sha: r?.rpSha256 || '',
    rpVersionUsed,
    rpWarning,
    // R8 性能分段：compile（proto.py 编排 + 计划生成）与 pack（proto.mjs 打 .rp）各自耗时
    timings: { compile: msCompile, pack: Date.now() - tPack0 },
  };
}

/* ---------- 最近记录 ---------- */
function loadHistory() {
  try { return JSON.parse(readFileSync(HISTORY, 'utf8')); } catch { return []; }
}
function pushHistory(rec) {
  let list = loadHistory();
  list.unshift({ id: rec.id || rec.jobId || randomUUID().slice(0, 8), ...rec });
  list = list.slice(0, 500);
  try { writeFileSync(HISTORY, JSON.stringify(list, null, 2), 'utf8'); } catch {}
}
function queryHistory({ page = 1, size = 20, kind = '', q = '', id = '' } = {}) {
  if (id) {
    const hit = loadHistory().filter(x => x.id === id || x.jobId === id);
    return { items: hit, total: hit.length, page: 1, pages: 1, size: hit.length || 1 };
  }
  let list = loadHistory().map(x => ({
    kind: (x.prompt || x.source) ? 'prompt' : 'html',
    title: x.title || (x.prompt ? String(x.prompt).slice(0, 42) : 'HTML 导入'),
    ...x,
  }));
  if (kind) list = list.filter(x => x.kind === kind);
  const kw = String(q || '').trim().toLowerCase();
  if (kw) {
    // 只搜用户看得见的三类字段：名称 / 需求原文 / 源文件名（不能拿整个 JSON 匹配，会命中 id 和 base64）
    list = list.filter(x => {
      const hay = [x.title, x.prompt, x.rpName, x.sourceName, x.fileName]
        .filter(Boolean).join(' ').toLowerCase();
      return hay.includes(kw);
    });
  }
  const total = list.length;
  const sizeN = Math.max(1, Math.min(100, Number(size) || 20));
  const pageN = Math.max(1, Number(page) || 1);
  const pages = Math.max(1, Math.ceil(total / sizeN));
  const start = (pageN - 1) * sizeN;
  return { items: list.slice(start, start + sizeN), total, page: pageN, pages, size: sizeN };
}
function deleteHistory(id) {
  const list = loadHistory();
  const hit = list.find(x => x.id === id || x.jobId === id);
  if (!hit) return false;
  const rest = list.filter(x => x !== hit);
  try { writeFileSync(HISTORY, JSON.stringify(rest, null, 2), 'utf8'); } catch {}
  // 一并清掉产物：.rp / 预览图 / rp1 / 导入的 html
  const base = String(hit.rpName || '').replace(/\.rp$/i, '');
  const wipe = [];
  if (hit.rpName) wipe.push(join(OUT, basename(hit.rpName)));
  if (base) {
    wipe.push(join(OUT, base + '.rp1'), join(OUT, base + '.html'));
    try {
      for (const f of readdirSync(OUT)) {
        if (f.startsWith(base + '@') || f.startsWith(base + '.')) wipe.push(join(OUT, f));
      }
    } catch {}
  }
  for (const f of wipe) { try { if (existsSync(f)) unlinkSync(f); } catch {} }
  return true;
}

/* ---------- 生成主流程 ---------- */
async function generate(cfg, userPrompt) {
  const jobId = randomUUID().slice(0, 8);
  const specPath = join(OUT, jobId + '.json');
  const system = readFileSync(PROMPT_PATH, 'utf8');
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: userPrompt },
  ];

  let lastError = '';
  for (let attempt = 0; attempt <= cfg.maxRetry; attempt++) {
    let spec;
    let raw;
    try {
      raw = await callAI(cfg, messages);
    } catch (e) {
      if (e.truncated) {
        lastError = e.message;
        messages.push({ role: 'assistant', content: e.partial || '' });
        messages.push({
          role: 'user',
          content: '你上次的输出太长了，被接口截断。请压缩内容：合并重复区块、减少示例数据条目（每列表不超过 4 条）、去掉不必要的文案，保持结构完整后重新输出完整 JSON。',
        });
        continue;
      }
      throw e;
    }
    try {
      spec = extractJson(raw);
    } catch (e) {
      lastError = 'AI 输出不是合法 JSON：' + e.message;
      messages.push({ role: 'assistant', content: raw });
      messages.push({ role: 'user', content: `你上次输出的不是合法 JSON。请只输出一个 JSON 对象，不要任何解释文字。\n错误：${e.message}` });
      continue;
    }
    writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');

    const chk = await checkSpec(cfg, specPath);
    if (!chk.ok) {
      lastError = 'RP/1 语法校验失败：' + chk.detail;
      messages.push({ role: 'assistant', content: raw });
      messages.push({
        role: 'user',
        content: `这份 RP/1 没通过语法校验。请修正后重新输出完整 JSON。\n错误信息：\n${chk.detail.slice(0, 1500)}`,
      });
      continue;
    }

    const built = await compileAndBuild(cfg, specPath, jobId);
    return { jobId, specPath, ...built, attempts: attempt + 1 };
  }
  throw new Error(lastError || '这次没生成出来。');
}

/* ---------- 先生成 HTML，再由 HTML 转 Axure ---------- */
const HTML_PROMPT = join(HERE, 'prompt', 'html.md');

async function generateHtml(cfg, userPrompt) {
  const jobId = randomUUID().slice(0, 8);
  const system = readFileSync(HTML_PROMPT, 'utf8');
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: userPrompt },
  ];
  let lastError = '';
  for (let attempt = 0; attempt <= cfg.maxRetry; attempt++) {
    let raw;
    try {
      raw = await callAI(cfg, messages, { noJson: true, maxTokens: 8192, temperature: 0.4 });
    } catch (e) {
      if (e.truncated) {
        lastError = e.message;
        messages.push({ role: 'assistant', content: e.partial || '' });
        const tips = [
          '你的输出被截断了。请压缩到 250 行以内：表格最多 4 行、列表最多 4 条、去掉所有动画和多余装饰，只保留用户明确要求的区块，重新输出完整 HTML。',
          '还是太长。请只保留最核心的两个区块（用户点名的主区块 + 顶部标题栏），其余全部删掉，控制在 150 行以内，重新输出完整 HTML。',
          '最后一次：只输出一个最小可用的完整页面（标题 + 一个表格或卡片），80 行以内。'
        ];
        messages.push({ role: 'user', content: tips[Math.min(attempt, tips.length - 1)] });
        continue;
      }
      throw e;
    }
    let html = String(raw || '').trim();
    html = html.replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const i = html.search(/<!doctype\s+html|<html[\s>]/i);
    if (i > 0) html = html.slice(i);
    if (!/<html[\s>]/i.test(html) || html.length < 300) {
      lastError = '输出里没找到完整的 HTML 页面';
      messages.push({ role: 'assistant', content: raw });
      messages.push({ role: 'user', content: '你输出的不是完整 HTML。请只输出从 <!doctype html> 开始的完整页面源码，不要解释、不要代码块围栏。' });
      continue;
    }
    const htmlPath = join(OUT, `page-${jobId}.html`);
    writeFileSync(htmlPath, html, 'utf8');
    return { jobId, htmlPath, html, attempts: attempt + 1 };
  }
  throw new Error(lastError || '这次没生成出来。');
}

/* 用内部 HTTP 复用 /api/import-html 的整条流水线，避免逻辑重复 */
async function buildRpFromHtmlPage(html, titleHint, jobId, rpVersion) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/import-html`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ html, name: titleHint || 'page.html', jobId: jobId || undefined, rpVersion: rpVersion || undefined }),
  });
  const data = await r.json().catch(() => ({ ok: false, error: '转换服务返回了无法解析的内容' }));
  if (!r.ok || !data.ok) throw new Error(data.error || ('转换失败 HTTP ' + r.status));
  return data;
}

/* ---------- 路由 ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  try {
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      return send(res, 200, readFileSync(join(HERE, 'public', 'index.html')), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && path.startsWith('/static/')) {
      const f = join(HERE, 'public', path.slice(8));
      if (!existsSync(f)) return send(res, 404, { error: 'not found' });
      const ext = f.split('.').pop();
      const type = ext === 'css' ? 'text/css' : ext === 'js' ? 'text/javascript' : 'application/octet-stream';
      res.setHeader('Cache-Control', 'no-store');
      return send(res, 200, readFileSync(f), type + '; charset=utf-8');
    }
    if (req.method === 'GET' && path === '/api/check') {
    const _u = new URL(req.url, 'http://x');
    const name = String(_u.searchParams.get('name') || '').replace(/[\/\\]/g, '');
    const out = { ok: true, html: false, spec: false, rp: false, preview: false, name };
    if (name) {
      // 产物目录 html-<hash>：name 可能已经是目录名，也可能是 import-xxx.html / page-xxx.html
      const dirs = [];
      if (/^html-/.test(name)) dirs.push(join(OUT, name));
      const m = name.match(/^(?:import-|page-|deepseek_html_[\d_]+)?([a-z0-9]+)\.html?$/i);
      if (m) dirs.push(join(OUT, 'html-' + m[1]));
      for (const d of dirs) {
        if (existsSync(join(d, 'page_1.spec.json'))) { out.spec = true; out.dir = d; break; }
      }
      if (out.dir) {
        try {
          const files = readdirSync(out.dir);
          out.preview = files.some(f => /-preview\.png$/.test(f));
          out.html = files.length > 0;
        } catch (e) { /* ignore */ }
      }
      const base = (out.dir ? basename(out.dir) : '') || name.replace(/\.html?$/i, '');
      try {
        out.rp = readdirSync(OUT).some(f => f.endsWith('.rp') && f.includes(base.replace(/^html-/, '')));
      } catch (e) { /* ignore */ }
      if (!out.spec && !out.preview && !out.rp) out.ok = false;
    }
    return send(res, 200, JSON.stringify(out), 'application/json; charset=utf-8');
  }

  if (req.method === 'GET' && path === '/api/tree') {
      const name = url.searchParams.get('name') || '';
      if (!name) return send(res, 400, { error: '缺少 name' });
      let safe = name.replace(/[\\/:*?"<>|]/g, '_');
      // 产物目录名可能是：
      //   html-xxxx            （预览目录名，前端直接在传）
      //   html-xxxx.html       （带后缀）
      //   import-xxxx.html / page-xxxx.html / deepseek_html_xxx.html
      // 统一折成 html-xxxx 去试
      const base = safe.replace(/\.html?$/i, '');
      let dirCand = null;
      if (/^html-[a-z0-9_]+$/i.test(base)) dirCand = base;
      else {
        const mDir = base.match(/^(?:[a-z_]+-)?([a-z0-9]{4,})$/i);
        if (mDir) dirCand = 'html-' + mDir[1].toLowerCase();
      }
      // 候选清单（都试一遍，别只试一个）
      const dirList = [];
      if (dirCand) dirList.push(dirCand);
      if (base) dirList.push(base);
      // 1) 直接找 <safe>.spec.json / page_1.spec.json
      let specFile = null;
      for (const d of dirList) {
        const p1 = join(OUT, d, 'page_1.spec.json');
        if (existsSync(p1)) { specFile = p1; break; }
      }
      if (!specFile) {
        const direct = [join(OUT, `${safe}.spec.json`)];
        for (const d of direct) if (existsSync(d)) { specFile = d; break; }
      }
      // 2) 找同名产物目录
      if (!specFile) {
        try {
          for (const dir of [...dirList, ...readdirSync(OUT)]) {
            const p1 = join(OUT, dir, 'page_1.spec.json');
            if (existsSync(p1) && readFileSync(join(OUT, dir, 'compile-plan.json'), 'utf8').includes(safe)) { specFile = p1; break; }
          }
        } catch (e) { /* 忽略 */ }
      }
      if (!specFile) return send(res, 404, { error: '找不到这个页面的结构文件' });
      try {
        const spec = JSON.parse(readFileSync(specFile, 'utf8'));
        // 跳转信息在产物目录的 compile-plan.json 里（interactions[].trigger → events[].cases[].actions[].page），
        // spec 本身不带 on/link 字段，所以从 plan 建一张 widgetName（去类型前缀）→ 目标页 的表。
        const planFile = join(dirname(specFile), 'compile-plan.json');
        const linkByWidget = new Map();
        try {
          if (existsSync(planFile)) {
            const plan = JSON.parse(readFileSync(planFile, 'utf8'));
            for (const ix of plan.interactions || []) {
              // spec 里的元件名本身就带类型前缀（txt-html_label_9），trigger 同名，直接对应
              const trig = String(ix.trigger || '');
              const acts = (ix.events || []).flatMap(e => (e.cases || []).flatMap(c => c.actions || []));
              const go = acts.find(a => a.type === 'link' && a.page);
              if (go && trig) linkByWidget.set(trig, go.page);
            }
          }
        } catch {}
        // 分组信息：spec 是扁平的（组结构只在 axvg 的 itemType 0/2 里）。
        // 预览只报「组总数 + 顶层组 + 每个元件最近的祖组」，不在画布上画框：
        // powergrid 这类页面深层组有几十个，全画出来会糊成一片。
        let groupInfo = { count: 0, top: [], owner: {} };
        try {
          const axvgFile = join(dirname(specFile), 'page_1.axvg.json');
          if (existsSync(axvgFile)) {
            const axvg = JSON.parse(readFileSync(axvgFile, 'utf8'));
            const walkGroups = (items, depth, path) => {
              for (const it of items || []) {
                const isGroup = it.itemType === 0 || it.itemType === 2;
                const name = String(it.name || '');
                const sub = (it.scene || {}).items || [];
                if (isGroup) {
                  groupInfo.count++;
                  const loc = (it.rect || {}).location || {};
                  const sz = (it.rect || {}).size || {};
                  const node = { name, x: loc.x || 0, y: loc.y || 0, w: sz.width || 0, h: sz.height || 0, depth, children: sub.length };
                  if (depth === 0) groupInfo.top.push(node);
                  walkGroups(sub, depth + 1, path.concat(name));
                } else if (name) {
                  groupInfo.owner[name] = path.length ? path[path.length - 1] : '';
                }
              }
            };
            walkGroups(((axvg.scene || {}).items) || [], 0, []);
          }
        } catch { /* 组信息拿不到就不报，不影响预览本身 */ }
        const frames = (spec.frames || []).map(f => ({
          name: f.name, w: f.w, h: f.h, bg: f.bg,
          els: (f.children || []).map(el => ({
            kind: el.kind, name: el.name,
            x: el.x, y: el.y, w: el.w, h: el.h,
            fill: el.fill, stroke: el.stroke, radius: el.radius,
            text: el.text || el.previewText || null,
            size: el.size, weight: el.weight, color: el.color, align: el.align,
            rotation: el.rotation || 0,
            b64: el.kind === 'image' ? el.b64 : undefined,
            // 图片常常只有 imageKey（实体文件在 OUT/assets 下），走 /api/asset 取
            imageKey: (el.kind === 'image' && !el.b64) ? (el.imageKey || null) : undefined,
            // 渐变：右栏结构重绘要能画出来
            gradient: (el.gradient && Array.isArray(el.gradient.colors) && el.gradient.colors.length >= 2) ? el.gradient : undefined,
            // 跳转：多页时导航项会带上 link=page_N，度量与右栏都要能看见
            link: el.link || el.href || el.target || linkByWidget.get(el.name) || undefined,
            // 这个元件最近的 Axure 祖组名（预览 hover 时告诉用户它在哪个组里）
            group: groupInfo.owner[el.name] || undefined,
            inModal: !!el.inModal
          }))
        }));
        return send(res, 200, { ok: true, file: basename(specFile), frames, groups: { count: groupInfo.count, top: groupInfo.top } });
      } catch (e) {
        return send(res, e.status || 500, { error: '解析结构失败：' + e.message });
      }
    }
    if (req.method === 'GET' && path === '/api/asset') {
    const key = String(url.searchParams.get('k') || '').replace(/[^a-f0-9]/gi, '');
    if (!key) return send(res, 400, { error: '缺少 k' });
    // 文件名叫 html-img-<key 前 12 位>.png（pngPath 就是这么生成的）
    const cands = [join(OUT, 'assets', `html-img-${key.slice(0, 12)}.png`), join(OUT, 'assets', `html-img-${key}.png`)];
    let p = null;
    for (const c of cands) if (existsSync(c)) { p = c; break; }
    if (!p) {
      try {
        const hit = readdirSync(join(OUT, 'assets')).find(f => f.startsWith(`html-img-${key.slice(0, 12)}`));
        if (hit) p = join(OUT, 'assets', hit);
      } catch (e) { /* 目录不存在 */ }
    }
    if (!p) return send(res, 404, { error: '图片不在' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    res.end(readFileSync(p));
    return;
  }

  if (req.method === 'GET' && path === '/api/preview') {
      const u = new URL(req.url, 'http://x');
      const nm = String(u.searchParams.get('name') || '').replace(/[\/\\]/g, '');
      if (!nm) return send(res, 404, { error: 'no preview' });
      let f = join(OUT, nm + '.png');
      if (!existsSync(f)) {
        // 预览图也可能只放在产物目录里（01-preview.png / pages-sheet.png），别让结果图空白
        const cands = [join(OUT, nm, '01-preview.png'), join(OUT, nm, 'pages-sheet.png')];
        f = cands.find(x => existsSync(x)) || f;
      }
      if (!existsSync(f)) return send(res, 404, { error: 'no preview' });
      return send(res, 200, readFileSync(f), 'image/png');
    }
    if (req.method === 'GET' && path === '/api/history') {
      const u = new URL(req.url, 'http://x');
      return send(res, 200, queryHistory({
        page: u.searchParams.get('page'), size: u.searchParams.get('size'),
        kind: u.searchParams.get('kind') || '', q: u.searchParams.get('q') || '',
        id: u.searchParams.get('id') || '',
      }));
    }
    if (req.method === 'POST' && path === '/api/history/delete') {
      const body = await readBody(req);
      const ok = deleteHistory(String(body.id || ''));
      return send(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: '这条记录已经不存在了' });
    }
    if (req.method === 'POST' && path === '/api/reveal') {
      const body = await readBody(req);
      const f = join(OUT, basename(body.file || ''));
      if (!existsSync(f)) return send(res, 404, { error: '文件不存在' });
      revealPath(f);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/open-rp') {
      const body = await readBody(req);
      const f = join(OUT, basename(body.file || ''));
      if (!existsSync(f)) return send(res, 404, { ok: false, error: '这个文件已经不在了，可能被移动或删除' });
      openPath(f);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/open-url') {
      const body = await readBody(req);
      // 渠道统计要分开 mac / Windows 来源：把前端传的 ch=caiye 补成 ch=caiye-mac / caiye-win
      const ch = IS_WIN ? 'caiye-win' : (IS_MAC ? 'caiye-mac' : 'caiye-linux');
      const url = String(body.url || '').replace(/([?&]ch=)[^&]*/, `$1${ch}`);
      const ok = openUrl(url);
      return send(res, ok ? 200 : 400, { ok });
    }
    if (req.method === 'GET' && path === '/api/health') {
      const body = JSON.stringify({ ok: true, app: '裁页入画', pid: process.pid, uptime: Math.round(process.uptime()) });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && path === '/api/update-check') {
      // 检查更新：读官网版本清单，比较本地版本（只读，不影响转换）
      try {
        // 官网 API 对 Node 原生 fetch 返回 502（WAF 拦截未知客户端），改用系统 curl 拉起，失败再回退 fetch
        const { spawnSync } = await import('node:child_process');
        let apps = null;
        const cr = spawnSync('curl', ['-sS', '--max-time', '8', 'http://www.jianqingteng.com/qingtengfang/api/apps'], { encoding: 'utf8' });
        if (cr.status === 0 && cr.stdout) { try { apps = JSON.parse(cr.stdout); } catch {} }
        if (!apps) {
          apps = await (await fetch('http://www.jianqingteng.com/qingtengfang/api/apps', { signal: AbortSignal.timeout(8000) })).json();
        }
        const app = (apps && apps.apps ? apps.apps : []).find(a => a && a.slug === 'caiye');
        const groups = (app && app.versions && typeof app.versions === 'object') ? app.versions : {};
        const vers = Array.isArray(groups.macos) ? groups.macos : [];
        const latest = vers.length ? String((vers[0] && vers[0].version) || '') : String((app && app.version) || '');
        const current = appVersion();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, current, latest, newer: !!latest && latest !== current, url: 'http://www.jianqingteng.com/qingtengfang/app/caiye?ch=caiye' }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
      }
    }

    if (req.method === 'GET' && path === '/api/config') {
      const c = loadConfig();
      const mask = k => (k ? '••••' + String(k).slice(-4) : '');
      return send(res, 200, {
        ...c,
        version: appVersion() || c.version || '',
        // 前端拿到的 models 里 Key 一律打码，明文永不出本机
        models: (c.models || []).map(m => ({ ...m, key: mask(m.key), hasKey: !!m.key })),
        base: c.apiBase || c.base || '',
        apiKey: mask(c.apiKey),
        hasKey: !!c.apiKey,
        outDir: OUT,
      });
    }
    if (req.method === 'POST' && path === '/api/config') {
      const body = await readBody(req);
      const cfg = loadConfig();
      const merge = {}

      // 多套模型：整表替换，但遇到打码的 Key 要沿用原值，不能把真 Key 覆盖成 ••••
      if (Array.isArray(body.models)) {
        const before = new Map((cfg.models || []).map(m => [m.id, m]));
        const next = [];
        for (const raw of body.models) {
          const m = raw || {};
          const id = String(m.id || '').trim() || ('m-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
          const old = before.get(id);
          // key 完全没给（undefined）= 「这行没动过」，沿用旧的；
          // 给了打码串也一样沿用；只有明文才覆盖。
          let key = typeof m.key === 'string' ? m.key : (old?.key || '');
          if (key.startsWith('••••')) key = old?.key || '';
          next.push({
            id,
            name: String(m.name || '').trim() || '未命名',
            provider: String(m.provider || 'custom'),
            base: String(m.base || '').trim(),
            model: String(m.model || '').trim(),
            key,
          });
        }
        merge.models = next;
        const act = String(body.activeModelId || '');
        merge.activeModelId = next.some(m => m.id === act) ? act : (next[0]?.id || '');
        // 同步回老字段，保证老代码路径也能读到
        const a = next.find(m => m.id === merge.activeModelId);
        if (a) { merge.apiBase = a.base; merge.apiKey = a.key; merge.model = a.model; }
      } else {
        if (body.apiKey && String(body.apiKey).startsWith('••••')) delete body.apiKey;
        if (typeof body.apiBase === 'string') merge.apiBase = body.apiBase;
        if (typeof body.apiKey === 'string') merge.apiKey = body.apiKey;
        if (typeof body.model === 'string') merge.model = body.model;
        // 只切换「正在用哪个模型」时前端只传 activeModelId（不带整表）：
        // 这里也要真的应用，否则用户以为换了、实际还在用旧的
        const act = String(body.activeModelId || '');
        const hit = (cfg.models || []).find(m => m.id === act);
        if (hit) {
          merge.activeModelId = act;
          merge.apiBase = hit.base; merge.apiKey = hit.key; merge.model = hit.model;
        }
      }
      for (const k of ['maxRetry', 'python', 'rpVersion']) {
        if (body[k] !== undefined) merge[k] = body[k];
      }
      if (body.nativeWidgets && typeof body.nativeWidgets === 'object') {
        const cur = cfg.nativeWidgets || DEFAULT_CONFIG.nativeWidgets;
        merge.nativeWidgets = {
          tables: body.nativeWidgets.tables === undefined ? !!(cur.tables) : !!body.nativeWidgets.tables,
          panels: body.nativeWidgets.panels === undefined ? !!(cur.panels) : !!body.nativeWidgets.panels,
          repeaters: body.nativeWidgets.repeaters === undefined ? !!(cur.repeaters) : !!body.nativeWidgets.repeaters,
        };
      }
      const c = saveConfig({ ...cfg, ...merge });
      const am = activeModel(c);
      return send(res, 200, { ok: true, model: am.model, apiBase: am.base, hasKey: !!am.key, rpVersion: c.rpVersion || 9 });
    }
    // 用户要能「显示」自己填过的 Key（本地客户端，明文只走回环口）
    if (req.method === 'POST' && path === '/api/model-key') {
      const body = await readBody(req);
      const id = String(body.id || '');
      const m = (loadConfig().models || []).find(x => x.id === id);
      return send(res, 200, { ok: true, key: m?.key || '' });
    }
    if (req.method === 'POST' && path === '/api/test-model') {
      const body = await readBody(req);
      const cfg = loadConfig();
      const want = String(body.id || '');
      const one = (cfg.models || []).find(m => m.id === want);
      if (!one) return send(res, 404, { ok: false, error: '找不到这套模型配置' });
      if (!one.key) return send(res, 400, { ok: false, error: '这套还没填 Key' });
      const t0 = Date.now();
      try {
        const r = await fetch(String(one.base || '').replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + one.key },
          body: JSON.stringify({ model: one.model, messages: [{ role: 'user', content: '只说两个字：通了' }], max_tokens: 8, stream: false }),
        });
        const txt = await r.text();
        if (!r.ok) return send(res, 200, { ok: false, status: r.status, error: '服务商返回 ' + r.status + '：' + txt.slice(0, 160) });
        return send(res, 200, { ok: true, model: one.model, ms: Date.now() - t0 });
      } catch (e) {
        return send(res, 200, { ok: false, error: '连不上：' + (e && e.message ? e.message : e) });
      }
    }
    if (req.method === 'GET' && path === '/api/progress') {
      const id = String(url.searchParams.get('id') || '');
      const j = JOBS.get(id);
      if (!j) return send(res, 404, { ok: false, error: '这个任务没有进度可报' });
      return send(res, 200, {
        ok: true, step: j.step, label: j.label, total: j.total,
        elapsedMs: Date.now() - j.startedAt, canceled: j.canceled,
      });
    }
    if (req.method === 'POST' && path === '/api/cancel') {
      const body = await readBody(req);
      const id = String(body.id || '');
      const j = JOBS.get(id);
      if (!j) return send(res, 404, { ok: false, error: '这个任务已经结束了' });
      if (j.canceled) return send(res, 200, { ok: true, already: true, killed: 0 });
      j.canceled = true;
      // 只标记取消，由 throwIfCanceled 在下一个打点中止。
      // 不在这里杀子进程：并行任务同在一个 node 下，按「差集 + Chrome profile」杀会误伤
      // 另一个任务刚拉起的 Chrome（实测取消 A 会让并行的 B 转换失败）。残留的 Chrome 由
      // 下次任务启动前的清理负责，稳定优先。
      return send(res, 200, { ok: true, killed: 0, deferred: true });
    }
    if (req.method === 'POST' && path === '/api/import-html') {
      const body = await readBody(req);
      const html = (body.html || '').trim();
      if (!html || !String(html).trim()) return send(res, 400, { ok: false, error: '没有收到网页内容' });
      // 纯文本/日志/代码片段不是网页：浏览器会把它渲染成一段文字，转出来就是 1 个元件的空白原型。
      // 在入口拒绝，给出能照做的提示，而不是产出一个假成功。
      if (!/<(?:!doctype|html|head|body|div|section|article|main|header|footer|nav|table|h[1-6]|p|span|a|ul|ol|li|button|form|input|select|img|svg)\b/i.test(String(html))) {
        return send(res, 400, { ok: false, error: '这看起来不是网页文件（没有 HTML 结构）。如果只有几行文字，请先用任意 HTML 模板包起来再上传。' });
      }
      // 前端把自己的任务 id 传上来，就能在 /api/progress 里查到真进度、也能被取消
      const jobId = String(body.jobId || url.searchParams.get('id') || '').slice(0, 64);
      const job = jobId ? beginJob(jobId) : null;
      const stage = k => { if (jobId) stageOf(jobId, k); };
      const guard = () => { if (jobId) throwIfCanceled(jobId); };
      const t0 = Date.now();
      // R8 性能分段：read / first / detectViews / views（多视图采集）/ compile / pack。
      // 每段单独计时，报告与 /api/import-html 响应里都能看到真实构成，不用猜。
      // parallel = 首屏采集 + 视图探测并行段的实际耗时（first/detectViews 是各自完成时间）
      const timings = { read: 0, first: 0, detectViews: 0, views: 0, merge: 0, compile: 0, pack: 0, total: 0 };
      try {
        const { writeFileSync, mkdirSync } = await import('node:fs');
        // 有 jobId 就用它做目录名：任务 id 与产物目录一致，前端才能按 html-<id> 找回来
        const stamp = body.jobId && /^[a-z0-9]{4,}$/i.test(String(body.jobId)) ? String(body.jobId) : Date.now().toString(36);
        const htmlPath = join(OUT, `import-${stamp}.html`);
        writeFileSync(htmlPath, html, 'utf8');
        stage('read');
        timings.read = Date.now() - t0;
        guard();

        const { importHtmlToRp1Spec } = await importPath(join(VENDOR, 'scripts', 'html-import.mjs'));
        const assetsDir = join(OUT, 'assets');
        mkdirSync(assetsDir, { recursive: true });

        // 只有目标版本是 11 且用户打开了原生元件开关才采集；9 永远走旧方案，行为不变
        const _cfgForNative = loadConfig();
        const _targetRpVersion = Number(body.rpVersion) === 9 ? 9 : Number(body.rpVersion) === 11 ? 11 : (Number(_cfgForNative.rpVersion) === 9 ? 9 : 11);
        const _nw = _cfgForNative.nativeWidgets || DEFAULT_CONFIG.nativeWidgets;
        // nativeWidgets.panels：把标签页的互斥 show/hide 折叠成动态面板状态（仅 11 产物）。
        // 默认 off，9 产物永远走旧方案，行为不变。
        // nativeWidgets.repeaters：把表格物化成原生 Repeater（11 的中继器，行模板 + DataSet 可批量编辑）。
        // 默认 off，9 产物永远走旧方案，行为不变。
        const nativeWidgetsOpt = _targetRpVersion === 11
          ? { tables: !!_nw.tables, panels: !!_nw.panels, repeaters: !!_nw.repeaters }
          : null;
        const baseOpts = {
          viewport: { width: 1440, height: 900, dpr: 1 },
          nativeWidgets: nativeWidgetsOpt,
          runScript: true,
          // 1200ms 对多数页面是白等：首屏 DOM 就绪后 900ms 已足够，复杂页仍由 beforeExtract 的 900ms 兜底。
          settleMs: 900,
          assetsDir,
          timeoutMs: 90000,
        };

        // 先把所有 [data-view] 按钮的标签抓出来，决定要采几个视图
        const _tFirst = Date.now();
        const first = await importHtmlToRp1Spec(htmlPath, baseOpts);
        timings.first = Date.now() - _tFirst;
        guard();
        // 页面里一个元件都提不出来 —— 这是输入的问题，不是服务器的问题，返 400 让前端说人话
        {
          // 用转换器自己数的元件数，别去猜 spec 的形状（spec.frames 不是稳定契约）
          const n0 = Number(first.summary?.nodeCount || 0);
          if (!n0) {
            return send(res, 400, {
              ok: false,
              error: '这个页面里没有可以转换的内容（body 是空的，或者内容全在脚本里动态生成）。换一个已经渲染出内容的页面再试。',
            });
          }
        }
        stage('extract');
        const _tDetect = Date.now();
        const views = await detectViews(htmlPath, baseOpts);
        timings.detectViews = Date.now() - _tDetect;
        guard();

        const pages = [];
        if (views.length <= 1) {
          pages.push({ name: safePageName(first.summary?.title || '页面'), rp1: first.rp1Text, spec: first.spec, nativeModels: first.nativeModels && nativeWidgetsOpt ? first.nativeModels : null });
        } else {
          const _viewResults = [];
          let _viewNext = 0;
          const _importOneView = async () => {
          while (_viewNext < views.length) {
            const i = _viewNext++;
            const v = views[i];
            const opts = { ...baseOpts };
            // 整页基准只截第一视图：同一页面 6 张整页图占内存又不增加信息量
            opts.captureFullPageShot = i === 0;
            if (i > 0) {
              const vpath = String(v.path || '').replace(/'/g, "\\'");
              opts.beforeExtract = `(() => {
                let el = null;
                try { el = document.querySelector('${vpath}'); } catch (e) { el = null; }
                if (!el) {
                  // 路径失效时退化为按文案找可点击元素
                  const t = ${JSON.stringify(String(v.name || ''))};
                  const cands = [...document.querySelectorAll('button,a,[role=tab],li,div')]
                    .filter(x => (x.innerText || '').trim() === t && x.children.length === 0);
                  el = cands[0] || null;
                }
                if (el) { el.setAttribute('data-zi-nav', '${v.key}'); el.click(); }
                // 不再固定白等 900ms：紧随其后的 R7 滚动预热会自适应等到网络/DOM 稳定
                return new Promise(r => setTimeout(r, 260));
              })()`;
            }
            if (i === 0) {
              const vpath = String(v.path || '').replace(/'/g, "\\'");
              opts.beforeExtract = `(() => {
                let el = null;
                try { el = document.querySelector('${vpath}'); } catch (e) { el = null; }
                if (el) { el.setAttribute('data-zi-nav', 'v0'); el.click(); }
                // 同上：内容稳定由后面的滚动预热兜底
                return new Promise(r => setTimeout(r, 240));
              })()`;
            }
            const r = await importHtmlToRp1Spec(htmlPath, opts);
            _viewResults[i] = { name: safePageName(v.name || `第 ${i + 1} 页`), rp1: r.rp1Text, spec: r.spec, nativeModels: r.nativeModels && nativeWidgetsOpt ? r.nativeModels : null };
            guard();
          }};
          // 视图之间互不依赖：按视图数并发（上限 6），powergrid 这类 6 视图页一轮就能采完
          const _tViews = Date.now();
          const _lanes = Math.min(6, Math.max(1, views.length));
          await Promise.all(Array.from({ length: _lanes }, () => _importOneView()));
          timings.views = Date.now() - _tViews;
          for (const it of _viewResults) if (it) pages.push(it);
        }

        // 收集每个视图里的导航标记 → 页面映射
        const navById = new Map();
        pages.forEach((p, i) => {
          if (!p.spec) return;
          collectNav(p.spec, i + 1).forEach(x => { if (x.id) navById.set(x.id, x.nav); });
        });
        const navToPage = new Map(views.map((v, i) => [v.key, 'page_' + (i + 1)]));
        if (process.env.PROTO_DEBUG) {
          console.error(`[import] views=${views.length} navById=${navById.size} navToPage=${JSON.stringify([...navToPage])}`);
        }

        let rp1 = mergePages(pages, { navById, navToPage });
        guard();
        if (!rp1) return send(res, 422, { ok: false, error: '这个 HTML 里没提取到可见内容' });
        rp1 = sanitizeRp1(rp1).text;
        timings.merge = Date.now() - t0 - timings.read - timings.first - timings.detectViews - timings.views;

        const specPath = join(OUT, `import-${stamp}.rp1`);
        writeFileSync(specPath, rp1, 'utf8');
        // 多视图拼页后页序与 pages 一致；没采到模型的页面补空表，保证下标对齐
        const _nativeModels = pages.map(p => p.nativeModels || { tables: [] });
        const built = await compileAndBuild(loadConfig(), specPath, `html-${stamp}`, stage, body.rpVersion, _nativeModels);
        timings.compile = built.timings?.compile || 0;
        timings.pack = built.timings?.pack || 0;
        // 可读名只发布一次：以前这里算了两遍，同一次转换会落「名字.rp」和「名字-2.rp」两份
        const sm = first.summary || {};
        const readableName = built.rpPath
          ? (publishReadable(built.rpPath, sm.title || 'HTML 导入') || basename(built.rpPath))
          : null;
        const previewB64 = built.previewPath && existsSync(built.previewPath)
          ? 'data:image/png;base64,' + readFileSync(built.previewPath).toString('base64')
          : null;
        // R7：整页视觉基准留档到产物目录（html-<stamp>/fullpage.png），与 01-preview.png 并排
        let fullPageName = null;
        try {
          const fps = first.summary?.fullPageShot;
          if (fps?.path && existsSync(fps.path)) {
            const destDir = join(OUT, `html-${stamp}`);
            mkdirSync(destDir, { recursive: true });
            copyFileSync(fps.path, join(destDir, 'fullpage.png'));
            fullPageName = 'fullpage.png';
          }
        } catch { /* 基准截图不是转换必需，失败不阻断 */ }
        pushHistory({
          id: stamp,
          kind: 'html',
          title: sm.title || 'HTML 导入',
          source: sm.title || 'HTML 导入',
          rpName: readableName,
          htmlName: basename(htmlPath),
          preview: built.rpPath
            ? ('/api/preview?name=' + encodeURIComponent(String(sm.title || 'HTML 导入').slice(0, 16)))
            : null,
          rpBytes: built.rpBytes || 0,
          pages: pages.length,
          nodes: sm.nodeCount || 0,
          images: sm.imageCount || 0,
          fullPage: fullPageName,
          scroll: sm.dynamic ? { steps: sm.dynamic.steps, h: sm.dynamic.scrollHeight, atBottom: sm.dynamic.atBottom } : null,
          seconds: Math.round((Date.now() - t0) / 100) / 10,
          time: new Date().toISOString(),
        });
        timings.total = Date.now() - t0;
        console.log(`[timing] ${basename(htmlPath)} total=${timings.total}ms ` +
          `read=${timings.read} first=${timings.first} detectViews=${timings.detectViews} ` +
          `views=${timings.views} merge=${timings.merge} compile=${timings.compile} pack=${timings.pack}`);
        send(res, 200, {
          ok: true,
          auditOk: built.ok,
          ...built,
          rpName: readableName,
          htmlName: basename(htmlPath),
          preview: previewB64,
          source: {
            name: sm.title || 'HTML 导入',
            nodes: sm.nodeCount || 0,
            forms: sm.formControlCount || 0,
            w: sm.pageW, h: sm.pageH,
            pages: pages.length,
            images: sm.imageCount || 0,
            // R7：整页基准与滚动统计（长页面/懒加载是否完整采到可以直接看这两个）
            fullPage: fullPageName,
            scroll: sm.dynamic ? {
              steps: sm.dynamic.steps, scrollHeight: sm.dynamic.scrollHeight,
              atBottom: sm.dynamic.atBottom, atTop: sm.dynamic.atTop,
            } : null,
          },
          elapsedMs: Date.now() - t0,
          timings,
          fullPageShot: first.summary?.fullPageShot || null,
        });
        // 留几秒让前端把「已完成」读走，再清掉这条进度记录
        if (jobId) setTimeout(() => JOBS.delete(jobId), 5000);
      } catch (e) {
        if ((e && e.canceled) || (job && job.canceled)) {
          // 用户主动取消：不是错误，也不要写进历史
          try { if (job) killJobChildren(job); } catch { /* 已经清干净了 */ }
          if (jobId) JOBS.delete(jobId);
          return send(res, 200, { ok: false, canceled: true, error: '已取消' });
        }
        send(res, e && e.status || 500, { ok: false, error: 'HTML 转换失败：' + (e && e.message || String(e)) });
      }
      return;
    }

    if (req.method === 'POST' && path === '/api/build-rp') {
      const body = await readBody(req);
      const nm = String(body.file || '').replace(/[\/\\]/g, '');
      if (!nm) return send(res, 400, { ok: false, error: '没有指定 HTML 文件' });
      const f = join(OUT, nm);
      if (!existsSync(f)) return send(res, 404, { ok: false, error: '这个 HTML 已经不在了' });
      const t0 = Date.now();
      try {
        const html = readFileSync(f, 'utf8');
        const data = await buildRpFromHtmlPage(html, nm.replace(/\.html?$/i, ''), String(body.jobId || ''), body.rpVersion);
        return send(res, 200, { ...data, fromHtml: nm, elapsedMs: Date.now() - t0 });
      } catch (e) {
        return send(res, e.status || 500, { ok: false, error: e.message });
      }
    }
    if (req.method === 'GET' && path === '/api/html') {
      const u = new URL(req.url, 'http://x');
      const raw = String(u.searchParams.get('name') || '').replace(/[\/\\]/g, '');
      if (!raw) return send(res, 404, { error: '没有这个页面' });
      // 源 HTML 可能落在 OUT 根，也可能被收进 html-<hash>/ 目录里，两处都要找
      const cands = [join(OUT, raw)];
      const dirName = /^(?:import-|page-)?([a-z0-9]+)\.html?$/i.exec(raw);
      if (dirName) cands.push(join(OUT, `html-${dirName[1]}`, raw));
      const base = raw.replace(/\.html?$/i, '');
      if (/^html-[a-z0-9]+$/i.test(base)) cands.push(join(OUT, base, raw));
      let f = cands.find(x => existsSync(x));
      if (!f) {
        // 最后兜底：在 html-<hash>/ 里找任意 .html
        const key = dirName ? dirName[1] : (/^html-([a-z0-9]+)$/i.exec(base) || [])[1];
        const dirs = key ? [`html-${key}`] : [];
        for (const d of dirs) {
          const full = join(OUT, d);
          if (!existsSync(full)) continue;
          const hit = readdirSync(full).find(x => /\.html?$/i.test(x));
          if (hit) { f = join(full, hit); break; }
        }
      }
      if (!f) return send(res, 404, { error: '没有这个页面' });
      return send(res, 200, readFileSync(f), 'text/html; charset=utf-8');
    }
    if (req.method === 'POST' && path === '/api/open-html') {
      const body = await readBody(req);
      const f = join(OUT, basename(body.file || ''));
      if (!existsSync(f)) return send(res, 404, { error: '文件不在了' });
      openPath(f);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/generate') {
      const body = await readBody(req);
      if (!body.prompt || !body.prompt.trim()) return send(res, 400, { error: '请先写需求' });
      const cfg = loadConfig();
      const t0 = Date.now();

      /* 只出 HTML（第一步） */
      if (body.stage === 'html') {
        const hJob = String(body.jobId || '').slice(0, 64);
        if (hJob) { beginJob(hJob); stageOf(hJob, 'read'); } // 真实阶段：模型正在写网页
        const h = await generateHtml(cfg, body.prompt.trim());
        if (hJob) stageOf(hJob, 'extract'); // 网页写完
        const title = (h.html.match(/<title[^>]*>([^<]{1,40})<\/title>/i) || [])[1] || body.prompt.trim().slice(0, 20);
        const relName = basename(h.htmlPath);
        pushHistory({
          id: h.jobId, kind: 'prompt', stage: 'html',
          title: title.trim(), source: body.prompt.trim(),
          htmlName: relName,
          seconds: Math.round((Date.now() - t0) / 100) / 10,
          time: new Date().toISOString(),
        });
        return send(res, 200, { ok: true, stage: 'html', jobId: h.jobId, htmlName: relName, title: title.trim(), elapsedMs: Date.now() - t0 });
      }

      let result;
      if (body.useHtml) {
        /* 从已有 HTML 继续转 */
        const f = join(OUT, String(body.useHtml).replace(/[\/\\]/g, ''));
        if (!existsSync(f)) return send(res, 404, { ok: false, error: '这个 HTML 已经不在了' });
        const data = await buildRpFromHtmlPage(readFileSync(f, 'utf8'), String(body.useHtml).replace(/\.html?$/i, ''), String(body.jobId || ''), body.rpVersion);
        return send(res, 200, data);
      }

      /* 先生成 HTML，再转 Axure（第二步，用户能看到中间产物） */
      const aiJobId = String(body.jobId || '').slice(0, 64);
      if (aiJobId) { beginJob(aiJobId); stageOf(aiJobId, 'read'); } // 真实阶段：模型正在理解/写网页
      const h = await generateHtml(cfg, body.prompt.trim());
      if (aiJobId) stageOf(aiJobId, 'extract'); // 网页已生成，开始拆成元件
      const relName = basename(h.htmlPath);
      if (body.htmlOnly) {
        return send(res, 200, { ok: true, stage: 'html', jobId: h.jobId, htmlName: relName, elapsedMs: Date.now() - t0 });
      }
      const built = await buildRpFromHtmlPage(h.html, body.prompt.trim().slice(0, 30), String(body.jobId || ''), body.rpVersion);
      const pretty = built.rpName || '';
      pushHistory({
        id: built.jobId || h.jobId, kind: 'prompt', stage: 'axure',
        title: (built.source && built.source.name) || h.jobId, source: body.prompt.trim(),
        rpName: pretty, htmlName: relName,
        preview: pretty ? '/api/preview?name=' + encodeURIComponent(pretty.replace(/\.rp$/i, '')) : null,
        rpBytes: built.rpBytes || 0, pages: (built.source && built.source.pages) || 1,
        nodes: (built.source && built.source.nodes) || 0,
        seconds: Math.round((Date.now() - t0) / 100) / 10,
        time: new Date().toISOString(),
      });
      return send(res, 200, { ...built, htmlName: relName, elapsedMs: Date.now() - t0 });
    }
    if (req.method === 'GET' && path.startsWith('/download/')) {
      const name = basename(path.slice(10));
      const f = join(OUT, name);
      if (!existsSync(f)) return send(res, 404, { error: '文件不存在' });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Content-Length': statSync(f).size,
      });
      return createReadStream(f).pipe(res);
    }
    // 更改产物目录：把旧目录里属于本应用的东西搬过去
    if (req.method === 'POST' && path === '/api/outdir') {
      try {
        const body = await readBody(req);
        const next = String(body.dir || '').trim();
        if (!next || !isAbsPath(next)) return send(res, 400, { ok: false, error: '要一个绝对路径' });
        if (next === OUT) return send(res, 200, { ok: true, moved: 0, skipped: 0, same: true });
        mkdirSync(next, { recursive: true });
        // 试写一个文件，确认有权限（~/Documents 下的新目录第一次会被 TCC 拦）
        const probe = join(next, '.write-test');
        try { writeFileSync(probe, 'ok'); unlinkSync(probe); }
        catch (e) { return send(res, 403, { ok: false, error: '这个位置不能写：' + e.message }); }

        const from = OUT;
        let moved = 0, skipped = 0;
        const moveOne = (name) => {
          const src = join(from, name), dst = join(next, name);
          if (!existsSync(src)) return;
          if (existsSync(dst)) { skipped++; return; }
          try { renameSync(src, dst); moved++; }
          catch { try { copyFileSync(src, dst); unlinkSync(src); moved++; } catch { skipped++; } }
        };
        // 全异步 + 分批让出事件循环：产物目录攒到上千项、几个 G 时，
        // 同步 readdir/stat 会把主线程钉死，所有接口一起超时（实测 1237 项时卡死）。
        const entries = await readdir(from, { withFileTypes: true }).catch(() => []);
        const dirs = [], files = [];
        for (const e of entries) {
          if (e.isDirectory()) { if (/^html-[a-z0-9]+$/i.test(e.name)) dirs.push(e.name); }
          else if (e.isFile() && /\.(rp|html?|json)$/i.test(e.name)) files.push(e.name);
        }
        for (const name of [...dirs, ...files]) {
          moveOne(name);
          if ((moved + skipped) % 40 === 0) await new Promise(r => setImmediate(r));
        }

        OUT = next;
        const cfg = loadConfig();
        cfg.outDir = next;
        saveConfig(cfg);
        return send(res, 200, { ok: true, dir: next, moved, skipped });
      } catch (e) {
        return send(res, e.status || 500, { ok: false, error: e.message });
      }
    }
    if (req.method === 'GET' && path === '/api/about') {
      // 全量统计，不能用 queryHistory（它会夹到 100 条，导致「累计」永远只有 100）
      const all = loadHistory();
      const seen = new Set();
      const rows = [];
      for (const x of all) {
        const k = String(x.id || x.jobId || '');
        if (!k || seen.has(k)) continue;
        seen.add(k); rows.push(x);
      }
      const failed = rows.filter(r => r.state === 'fail').length;
      return send(res, 200, {
        version: appVersion() || APP_VERSION,
        electron: false,
        outDir: OUT,
        total: rows.length,
        done: rows.length - failed,
        failed,
        since: rows.length ? rows[rows.length - 1].time : null,
      });
    }
    if (req.method === 'GET' && path === '/api/logs') {
      const u = new URL(req.url, 'http://x');
      const limit = Math.min(200, Number(u.searchParams.get('limit') || 80) || 80);
      const h = queryHistory({ page: 1, size: 100000 });
      const rows = (h.items || []).slice(0, limit).map(r => ({
        time: r.time, kind: r.kind, title: r.title || r.rpName || '',
        seconds: r.seconds, state: r.state || 'done',
        pages: r.pages, rpBytes: r.rpBytes, error: r.error || null,
      }));
      return send(res, 200, { version: APP_VERSION, items: rows });
    }
    if (req.method === 'GET' && path === '/api/doctor') {
      const cfg = loadConfig();
      const r = await run(effectivePython(cfg), [join(VENDOR, 'scripts', 'proto.py'), 'doctor'], { env: pythonEnv(cfg) });
      return send(res, 200, { ok: r.code === 0, out: (r.out + r.err).slice(0, 4000) });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, e && e.status || 500, { error: String(e.message || e) });
  }
});

// html-import 等内部模块靠 ZEE_PYTHON 找解释器，这里统一注入
try {
  process.env.ZEE_PYTHON = effectivePython(loadConfig());
  if (!IS_WIN && existsSync(BUNDLED_PY_SITE)) process.env.PYTHONPATH = BUNDLED_PY_SITE;
} catch {}
// 让线性渐变走 Axure 原生渐变填充（否则整块栅格化成位图，在 Axure 里改不了颜色）
process.env.AXURE_VECTOR_GRADIENT = '1';
server.on('error', err => {
  // 端口被占时以前会静默崩掉：界面照样能开，但右边永远是空白，
  // 看起来像「功能坏了」。这里把原因写清楚，前端 poll 失败时也能拿到。
  if (err && err.code === 'EADDRINUSE') {
    console.error(`\n  [启动失败] 端口 ${PORT} 被占用 —— 多半是上一个实例还没退干净。`);
    console.error(`  处理：lsof -ti :${PORT} -sTCP:LISTEN | xargs kill -9 然后再打开一次。\n`);
  } else {
    console.error('\n  [启动失败]', err && err.message ? err.message : err, '\n');
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Proto Studio 已启动 → http://127.0.0.1:${PORT}\n`);
});

async function detectViews(htmlPath, baseOpts, sharedBrowser = null) {
  // 通用探测：找同构可点击兄弟组 → 点它 → 看它自己是否变成「选中态」→ 内容是否跟着换。
  // 选中态用 active/selected/aria-selected 等通用标记判断，不依赖任何具体属性名。
  // 多个组都像导航时，取最靠上的那一个（主视图导航通常在页面顶部）。
  const { launchChrome } = await importPath(join(VENDOR, 'studio', 'cdp.mjs'));
  const { pathToFileURL } = await import('node:url');
  const ownsBrowser = !sharedBrowser;
  const browser = sharedBrowser || await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let page = null;
  try {
    page = await browser.openPage('about:blank');
    await page.navigate(pathToFileURL(htmlPath).href, 60000);
    // 等 DOM 就绪（最多 1.2s 兜底），再给 200ms 让脚本把导航组渲染出来
    await sleep(200);
    await page.waitForFunction('document.readyState === "complete"', { timeoutMs: 1200 }).catch(() => {});
    await sleep(150);

    const raw = await page.evaluate(`(() => {
      const groups = [];
      for (const el of document.querySelectorAll('*')) {
        const kids = [...el.children];
        if (kids.length < 2 || kids.length > 12) continue;
        const clicky = kids.filter(k => {
          const r = k.getBoundingClientRect();
          if (r.width < 24 || r.height < 14) return false;
          const cs = getComputedStyle(k);
          return cs.cursor === 'pointer' || k.tagName === 'BUTTON' || k.tagName === 'A' || k.getAttribute('role') === 'tab';
        });
        // 允许组里有标题之类的非点击元素，只要可点击的占多数且至少 2 个
        if (clicky.length >= 2 && clicky.length >= Math.ceil(kids.length * 0.6)) {
          el.__ziClicky = clicky;
          groups.push(el);
        }
      }
      const inner = groups.filter(el => !groups.some(o => o !== el && el.contains(o)));
      return JSON.stringify(inner.slice(0, 10).map((el, gi) => {
        const r = el.getBoundingClientRect();
        const ks = el.__ziClicky || [...el.children];
        ks.forEach((k, i) => { k.setAttribute('data-zi-g', String(gi)); k.setAttribute('data-zi-k', String(i)); });
        return { g: gi, n: ks.length, y: Math.round(r.top), cls: String(el.className || '').slice(0, 40) };
      }));
    })()`, { timeoutMs: 30000 });

    const ACTIVE = `(sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const cls = ((el.className || '') + ' ' + ((el.parentElement && el.parentElement.className) || '')).toLowerCase();
      if (/(^|\\s)(active|selected|current|is-active|is-selected|chosen|on)(\\s|$)/.test(cls)) return true;
      if (el.getAttribute('aria-selected') === 'true') return true;
      if (el.getAttribute('aria-current') != null) return true;
      return false;
    }`;
    const clickSel = sel => page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el) { el.click(); return true; } return false; })()`, { timeoutMs: 8000 });
    const isActive = sel => page.evaluate(`(${ACTIVE})(${JSON.stringify(sel)})`, { timeoutMs: 6000 }).catch(() => false);

    let best = null;
    for (const grp of JSON.parse(raw || '[]')) {
      const hits = [];
      for (let i = 0; i < grp.n; i++) {
        const sel = `[data-zi-g="${grp.g}"][data-zi-k="${i}"]`;
        await clickSel(sel).catch(() => {});
        await sleep(150);
        const active = await isActive(sel);
        const info = await page.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          if (!el) return { name: '', path: '' };
          const name = (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 24);
          const parts = [];
          let cur = el;
          while (cur && cur !== document.body && parts.length < 8) {
            if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
            const parent = cur.parentElement;
            if (!parent) break;
            const idx = [...parent.children].indexOf(cur) + 1;
            parts.unshift(cur.tagName.toLowerCase() + ':nth-child(' + idx + ')');
            cur = parent;
          }
          return { name, path: parts.join(' > ') };
        })()`, { timeoutMs: 6000 }).catch(() => ({ name: '', path: '' }));
        hits.push({ i, active, name: info.name, path: info.path });
      }
      await clickSel(`[data-zi-g="${grp.g}"][data-zi-k="0"]`).catch(() => {});
      const nActive = hits.filter(h => h.active).length;
      if (nActive >= 2 && nActive >= Math.ceil(grp.n * 0.5)) {
        // 越靠上的组越像主导航，同分时取 y 更小的
        const cand = { ...grp, hits, nActive };
        if (!best || cand.y < best.y) best = cand;
      }
    }
    if (!best) return [];
    const views = [];
    for (const h of best.hits) {
      const key = 'v' + views.length;
      await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(`[data-zi-g="${best.g}"][data-zi-k="${h.i}"]`)}); if (el) el.setAttribute('data-zi-nav', ${JSON.stringify(key)}); })()`, { timeoutMs: 6000 }).catch(() => {});
      views.push({ key, name: h.name || ('视图 ' + (views.length + 1)), path: h.path || '' });
    }
    return views;
  } catch { return []; }
  finally {
    try { if (page && !ownsBrowser) await page.close(); } catch {}
    if (ownsBrowser) await browser.close().catch(() => {});
  }
}

// 页面名净化：emoji/零宽/控制字符会让 Axure 保存时报「Exception has been thrown by the target of an invocation」
const EMOJI_RE = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;
function safePageName(s, max = 60) {
  const t = String(s == null ? '' : s)
    .replace(EMOJI_RE, '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.slice(0, max) || '页面';
}
function collectNav(spec, pageNo) {
  const out = [];
  const walk = n => {
    if (!n || typeof n !== 'object') return;
    if (n.nav) out.push({ id: n.id, nav: String(n.nav), page: pageNo });
    if (Array.isArray(n.children)) n.children.forEach(walk);
  };
  walk(spec?.pages?.[0]?.root);
  return out;
}

function mergePages(pages, navs = {}) {
  if (!pages.length) return '';
  const first = pages[0].rp1 || '';
  const hi = first.indexOf('\npage ');
  if (hi < 0) return first;
  const header = first.slice(0, hi);
  let out = header + '\n';
  pages.forEach((p, idx) => {
    const src = p.rp1 || '';
    const pos = src.indexOf('\npage ');
    if (pos < 0) return;
    let body = src.slice(pos + 1);
    const safeName = String(p.name || '页面')
      .replace(/[\\"]/g, '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 40) || '页面';
    body = body.replace(/^page #page_\d+ (\[\d+x\d+\]) name="[^"]*"/m, `page #page_${idx + 1} $1 name="${safeName}"`);
    // 导航绑定跳页：靠采集时打的 data-zi-nav 标记（通用），不靠文字匹配
    const navToPage = navs.navToPage || new Map();
    const navById = navs.navById || new Map();
    if (process.env.PROTO_DEBUG) {
      const ids = [...navById.keys()].slice(0, 6).join(',');
      console.error(`[merge] page${idx + 1} navById=${navById.size} navToPage=${navToPage.size} ids=${ids}`);
    }
    if (navById.size) {
      // DSL 里的元件类型不止 button/badge/label/box/image —— 侧边栏菜单项多数是 text，
      // 只匹配前五种会让「页与页之间的跳转」全部丢失（实测跳转数 0）。
      body = body.replace(/^(\s*)(?!page\b)([a-z]+) #([A-Za-z0-9_-]+) (\[\d+x\d+\]) (.*)$/gm,
        (m0, indent, kind, wid, dims, rest) => {
          if (/\blink=/.test(rest)) return m0;
          const nk = navById.get(wid);
          if (!nk) return m0;
          const target = navToPage.get(nk);
          if (!target) return m0;
          // DSL 里事件要带 + 前缀（+click=...），link= 不是合法属性，会被忽略
          return `${indent}${kind} #${wid} ${dims} ${rest} +click="goto ${target}"`;
        });
    }
    if (process.env.PROTO_DEBUG) {
      const withLink = (body.match(/\+click="goto page_\d+"/g) || []).length;
      console.error(`[merge] page${idx + 1} 注入后 link 数=${withLink}`);
    }
    // nav= 是我自己的采集标记，不是 rp1 合法属性，必须剥掉
    body = body.replace(/\s+nav=v\d+/g, '');
    if (idx > 0) {
      body = body.replace(/#html_([A-Za-z0-9_]+)/g, `#p${idx + 1}_html_$1`);
    }
    out += body.trimEnd() + '\n';
  });
  return out;
}

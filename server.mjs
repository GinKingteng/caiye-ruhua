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
import { readFileSync, writeFileSync, existsSync, mkdirSync, createReadStream, statSync, readdirSync, unlinkSync, copyFileSync, renameSync, rmSync, openSync, readSync, closeSync, chmodSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseName, isAbsPath, listProcesses, killTree, descendantPids, openPath, openUrl, revealPath, IS_WIN, IS_MAC } from './platform.mjs';
import { parseRp1 } from './rp1parse.mjs';
import { dirname, join, basename, resolve, sep } from 'node:path';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { mountCheckup } from './checkup/http.mjs';
import { createTaskStore } from './lib/task-store.mjs';
import { createTaskApi } from './lib/task-api.mjs';
import { createTaskWorker } from './lib/task-worker.mjs';
import { createAiEnhancer } from './lib/ai-enhance.mjs';
import { serveFolderPreview, buildConvertHtml as buildFolderConvertHtml } from './lib/folder-site.mjs';
import { mountScene, buildInteractionSummary } from './scene-snapshot.mjs';
import { switchOutDir } from './checkup/outdir.mjs';
import { syncShellOutDir } from './checkup/report/shell-bridge.mjs';
import { createUsage } from './usage.mjs';
import { localizeApiBody, normalizeLang, UI_LANGS } from './i18n-server.mjs';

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

function beginJob(id, opts = {}) {
  const stages = Array.isArray(opts.stages) && opts.stages.length ? opts.stages : STAGES;
  const kind = opts.kind || 'convert';
  const job = {
    id, step: 0, label: STAGES[0].label, total: STAGES.length,
    kind, stages, stageStatus: stages.map(() => 'pending'),
    startedAt: Date.now(), canceled: false,
    children: descendantPids(), // 开工前就存在的，不能碰
  };
  if (stages !== STAGES) { job.total = stages.length; job.label = stages[0].label; }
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
  const stages = j.stages || STAGES;
  const idx = stages.findIndex(x => x.key === key);
  if (idx < 0) return;
  if (j.kind === 'checkup') {
    j.stageStatus = stages.map((_, i) => i < idx ? 'done' : i === idx ? 'current' : 'pending');
    j.step = idx + 1; j.total = stages.length; j.label = stages[idx].label || key;
    j.stageKey = key;
    return;
  }
  j.step = stages[idx].step == null ? idx : stages[idx].step;
  j.label = stages[idx].label;
  j.total = stages.length;
}
// 分块生成比单次生成慢得多，「第几步」解释不了「现在在画哪一块」：
// 这里挂一句人话细节（如「生成 3/7：订单表格」），前端有就显示，没有就不显示。
function jobDetail(id, text) {
  const j = JOBS.get(id);
  if (!j) return;
  j.detail = String(text || '').slice(0, 60);
}
/* AI 生成是两级进度：外层五步流水线（pipe.step/pipe.total）+ 当前步内的细节（detail） */
function jobPipe(id, step, total, detail) {
  const j = JOBS.get(id);
  if (!j) return;
  j.pipe = { step, total: total || 5 };
  if (detail) j.detail = String(detail).slice(0, 80);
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

// 配置与历史放哪：
// - mac：~/Library/Application Support/裁页入画（不能写进 .app 包内——升级/重装会覆盖，
//   还会破坏代码签名与公证）；
// - Windows：%LOCALAPPDATA%\裁页入画（装到 Program Files 时安装目录只读）；
// - 其他（Linux）：$XDG_DATA_HOME 或 ~/.local/share/裁页入画。
// 老版本把 config.json/history.json 写在安装目录（HERE），首次启动时一次性复制迁移过来。
// PROTO_DATA 可强制指定，测试与绿色版都靠它隔离（此时不做迁移，避免把真实配置带进测试目录）。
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
  const base = IS_MAC
    ? join(homedir(), 'Library', 'Application Support')
    : (process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'));
  const d = join(base, '裁页入画');
  try { mkdirSync(d, { recursive: true }); return d; } catch {}
  return HERE;
})();
const CONFIG_PATH = join(DATA_DIR, 'config.json');
// 老位置（mac 安装包内）到用户数据目录的一次性兼容迁移：只复制、不删除旧文件，
// 这样回退到旧版本仍能读到配置；新目录已有同名文件则不动（绝不覆盖新数据）。
if (!process.env.PROTO_DATA && DATA_DIR !== HERE) {
  for (const f of ['config.json', 'history.json']) {
    try {
      const src = join(HERE, f);
      const dest = join(DATA_DIR, f);
      if (existsSync(src) && !existsSync(dest)) {
        copyFileSync(src, dest);
        try { chmodSync(dest, 0o600); } catch {}
        console.log(`[data] 已迁移旧数据 ${f} → ${DATA_DIR}`);
      }
    } catch (e) { console.error(`[data] 迁移 ${f} 失败：`, (e && e.message) || e); }
  }
}
const PROMPT_PATH = join(HERE, 'prompt', 'system.md');
const PORT = Number(process.env.PORT || 7788);
const APP_VERSION = '1.1.4';
// 构建时间：打包时用环境变量注入；源码运行回退到 server.mjs 的修改时间
const BUILD_TIME = (() => {
  if (process.env.CAIYE_BUILD_TIME) return String(process.env.CAIYE_BUILD_TIME);
  try { return statSync(fileURLToPath(import.meta.url)).mtime.toISOString(); } catch { return ''; }
})();
// 本地接口令牌：每次启动随机生成，只在首页 HTML 注入（以及同源 HttpOnly cookie），
// 防止本机其他网页/DNS rebinding 直接读写配置与 Key。只监听 127.0.0.1 也不够。
const API_TOKEN = process.env.PROTO_API_TOKEN || randomBytes(24).toString('hex');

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
  // 分块生成（默认开）：先出「页面/语义区块」规划，再逐块画 HTML，最后组装。
  // 关掉就回到原来的「一次写完整页」路径，行为与旧版完全一致。
  aiChunked: true,
  // 生成策略：spec = 模型只写规格 JSON、本地组件库渲染（行数不再受单次输出限制）；
  // chunked = 规划后逐块画 HTML；single = 旧的一次写完整页；
  // auto = 先 spec，规格失败或组件缺失再自动回退 chunked → single（默认）。
  aiMode: 'auto',
  // 规格模式的开关（默认开）。关掉等价于「不做规格渲染」，直接走分块 → 单次。
  // 保留这个布尔是为了让老用户能一眼关掉：aiMode 是更细的三选一，aiSpecMode=false 优先。
  aiSpecMode: true,
  // 规格渲染没通过校验时，回炉修规格的轮数上限（只重生成失败组件，0 = 不修）。
  aiSpecRepairRounds: 2,
  // 单块保险上限：只用来防「模型一次吐太满被截断」，不是分块依据。
  // 分块按语义区块切，块大小由规划决定；超过这个行数才要求模型精简。
  aiBlockMaxLines: 600,
  // 同时生成几块。模型没有并发限制时 2 最稳：总时长减半，又不至于被限流打回。
  aiChunkConcurrency: 2,
  // 需求优先（默认开）：先把用户原话抽成结构化需求清单（页面/区块/字段/数据/风格/布局/
  // 交互/文案逐条），规划必须逐条消费，渲染后逐条核验覆盖率；未覆盖只回炉对应部分。
  // 关掉等价于旧行为（模型自己理解需求），复杂需求容易漏项。
  aiReqFirst: true,
  // 覆盖率不达标时回炉修规格的轮数（0 = 只报告不修）。
  aiReqRepairRounds: 3,
  // 覆盖率核验是否再用模型自评一次（规则判定的补充；关掉只按规则判定）。
  aiReqVerifyModel: true,
  // 生成哪个版本的 .rp：11 = Axure RP 11（当前主流），9 = Axure RP 9（老项目）。
  // 默认 11——生成 9 的包在 Axure 11 里打开后一编辑就报错（用户实测）。
  rpVersion: 11,
  // Axure 11 原生高级元件开关（tables/panels/repeaters 默认开启；关掉时产物与旧版一致）。
  // 只对 11 生效；9 格式没有这些元件，转换时自动走原来的组/显示隐藏方案。
  nativeWidgets: { tables: true, panels: true, repeaters: true, modals: true, forms: true, iconVector: false },
  // 界面语言：auto = 跟随系统（系统英文默认英文，否则中文）；zh-CN / en-US 由用户在设置里指定
  language: 'auto',
  // 匿名使用统计开关（默认开；关闭后清空本地队列并停止采集/上报）
  usageStats: true,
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
  // 老配置里的 nativeWidgets 可能缺新开关（如 modals）：逐键与默认值合并，缺的按默认 on
  c.nativeWidgets = { ...DEFAULT_CONFIG.nativeWidgets, ...(c.nativeWidgets || {}) };
  // 匿名使用统计开关：老配置没有这个字段时按默认开启；只接受布尔值
  if (typeof c.usageStats !== 'boolean') c.usageStats = true;
  return c;
}
// 开关取值宽松归一：true/1/'1'/'true'/'on' 为开，false/0/'0'/'false'/'off' 为关，其余忽略。
function parseUsageFlag(v) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'on') return true;
    if (s === '0' || s === 'false' || s === 'off') return false;
  }
  return null;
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

// semver 比较（含预发布：0.9.0-beta.16 > 0.9.0-beta.15；正式版 > 同版本预发布）
function parseSemver(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return { nums: [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)], pre: m[4] ? m[4].split('.') : [] };
}
function compareSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) {
    const sa = String(a || ''), sb = String(b || '');
    return sa === sb ? 0 : (sa > sb ? 1 : -1);
  }
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const n = Math.min(pa.pre.length, pb.pre.length);
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i], y = pb.pre[i];
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) { if (Number(x) !== Number(y)) return Number(x) > Number(y) ? 1 : -1; }
    else if (xn !== yn) return xn ? -1 : 1; // 数字标识符 < 字母标识符（semver 规则）
    else if (x !== y) return x > y ? 1 : -1;
  }
  return pa.pre.length === pb.pre.length ? 0 : (pa.pre.length > pb.pre.length ? 1 : -1);
}

// 取当前要用的那套模型配置；老字段仍然兜底，保证任何情况下都能调通
function activeModel(cfg, preferredId) {
  const list = Array.isArray(cfg.models) ? cfg.models : [];
  const one = (preferredId && list.find(m => m.id === preferredId)) || list.find(m => m.id === cfg.activeModelId) || list[0] || null;
  if (one && one.base && one.key) {
    return { base: one.base, key: one.key, model: one.model || DEFAULT_CONFIG.model, name: one.name || '' };
  }
  return { base: cfg.apiBase, key: cfg.apiKey, model: cfg.model, name: '' };
}

// 产物目录：配置文件里的 outDir 生效（必须在 loadConfig 定义之后调用）
try {
  const _cfg = loadConfig();
  // 显式环境变量优先：隔离验证/临时实例不写用户正式产物目录
  const _looksTemp = (v) => {
    const t = String(v || '');
    if (!t) return false;
    if (process.env.TMPDIR && t.startsWith(process.env.TMPDIR)) return true;
    return /^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/private\/var\/folders\/)/.test(t) || /Temp\\|tmp/i.test(t) && process.platform === 'win32';
  };
  if (process.env.PROTO_OUT) OUT = process.env.PROTO_OUT;
  else if (_cfg && typeof _cfg.outDir === 'string' && isAbsPath(_cfg.outDir) && !(!process.env.PROTO_DATA && _looksTemp(_cfg.outDir))) OUT = _cfg.outDir;
  else if (_cfg && typeof _cfg.outDir === 'string' && isAbsPath(_cfg.outDir) && !process.env.PROTO_DATA) {
    console.warn('[config] outDir 指向临时目录，已忽略并回退默认产物目录：', _cfg.outDir);
  }
} catch { /* 首次运行没有配置文件 */ }

/* ---------- 共识 v3.1 任务库（唯一事实源）：<DATA_DIR>/tasks|artifacts|jobs|index.json|idempotency ---------- */
try { mkdirSync(OUT, { recursive: true }); } catch { /* 目录由后续写入再建 */ }
const taskStore = createTaskStore({ dataDir: DATA_DIR, outDir: OUT });
try { taskStore.recoverJobs(); } catch (e) { console.error('[tasks] recoverJobs 失败：', (e && e.stack) || e); }
const taskApi = createTaskApi({
  store: taskStore, getOutDir: () => OUT, getSnapshotService: () => scene,
  // 文件夹整包上传：入口 HTML 里的资源引用按当前服务实例的地址重写（/src/<previewKey>/…）。
  getOrigin: () => `http://127.0.0.1:${PORT}`,
});
// 新任务 API 的后台执行器（M0 接续）：只消费 queued 的 convert/derive(standard) Job；
// 内部走回环 /api/import-html 复用旧流水线，不写旧 history（internalTask=true），也不会出现在旧任务列表里。
const internalConvert = async ({ htmlBuf, name, rpVersion }) => {
    const resp = await fetch(`http://127.0.0.1:${PORT}/api/import-html`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': API_TOKEN },
      body: JSON.stringify({ html: htmlBuf.toString('utf8'), name, rpVersion: rpVersion || undefined, internalTask: true }),
    });
    let j = null;
    try { j = await resp.json(); } catch { throw Object.assign(new Error('内部转换接口返回非 JSON'), { code: 'E_INTERNAL_RESPONSE' }); }
    if (!resp.ok || !j || j.ok !== true) {
      const e = new Error((j && (j.error || j.message)) || `内部转换接口失败 HTTP ${resp.status}`);
      e.code = (j && j.code) || 'E_CONVERT_FAILED';
      if (j && j.hint) e.hint = j.hint;
      throw e;
    }
    return j;
  };
const taskWorker = createTaskWorker({
  store: taskStore,
  outDir: OUT,
  pollMs: 400,
  convert: internalConvert,
  // 文件夹版本：source.html 是保存时的快照；执行前按当前端口重新生成入口 HTML（资源绝对 URL + base）。
  // 单文件版本 source.siteDir 不存在，原样返回，不改变旧链路。
  prepareHtml: ({ htmlBuf, version }) => {
    const src = version && version.source;
    if (!src || !src.siteDir || !src.entry) return htmlBuf;
    return buildFolderConvertHtml({ outRoot: OUT, source: src, origin: `http://127.0.0.1:${PORT}` });
  },
  // 场景快照（M0 场景快照走新任务 API）：复用同一套扫描/采集/编译，由本 worker 驱动并把进度写回任务库
  snapshot: async (args) => scene.runTaskSnapshot(args),
  // AI 增强：外部第二意见（ARH 重写 → 本地转换 → 确定性门禁；失败/未通过回退基线）
  ai: createAiEnhancer({
    convert: internalConvert,
    callAI,
    loadConfig,
    hasModel: (cfg, modelId) => !!(activeModel(cfg, modelId) || {}).key,
    logger: (msg) => { try { console.error(msg); } catch { /* ignore */ } },
  }),
});
try { globalThis.__CAIYE_TASK_WORKER__ = taskWorker; } catch { /* ignore */ }
// 可测试/调试入口（只读访问；不改变持久化位置）
globalThis.__CAIYE_TASK_STORE__ = taskStore;
globalThis.__CAIYE_TASK_API__ = taskApi;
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
  // 防止隔离测试的临时产物目录被写进正式配置（真机实测踩过：outDir 被改成 /tmp/check-iso-*/out1，历史任务全看不到源网页）
  if (!process.env.PROTO_DATA && typeof next.outDir === 'string') {
    const t = next.outDir;
    const isTemp = /^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/private\/var\/folders\/)/.test(t) || (process.env.TMPDIR && t.startsWith(process.env.TMPDIR));
    if (isTemp) { next.outDir = loadConfig().outDir || ''; console.warn('[config] 拒绝把临时目录保存为产物目录：', t); }
  }
  writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  // 含 API Key，只让当前用户可读写
  try { chmodSync(CONFIG_PATH, 0o600); } catch {}
  return next;
}

/* ---------- 界面语言 ---------- */
// 系统默认语言：英文系统 → en-US，其余 → zh-CN。
// macOS 以 AppleLanguages 为准：从 Finder 启动时没有 LANG，而开发 shell 里常见的 LANG=C.UTF-8
// 会让 Node Intl 误判成 en-US（系统实际是中文）。
function systemLang() {
  if (process.platform === 'darwin') {
    try {
      const out = String(execFileSync('defaults', ['read', '-g', 'AppleLanguages'], { encoding: 'utf8', timeout: 1000 }) || '');
      const m = out.match(/[A-Za-z][A-Za-z0-9_-]*/);
      if (m && m[0]) return /^en(?:[-_]|$)/i.test(m[0]) ? 'en-US' : 'zh-CN';
    } catch {}
  }
  let loc = '';
  const envLoc = String(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '');
  if (envLoc && !/^(?:C|POSIX)(?:\.|$)/i.test(envLoc)) loc = envLoc;
  if (!loc) { try { loc = String(Intl.DateTimeFormat().resolvedOptions().locale || ''); } catch {} }
  return /^en(?:[-_]|$)/i.test(loc) ? 'en-US' : 'zh-CN';
}
function resolveUiLang(setting, acceptLanguage) {
  const s = normalizeLang(setting);
  if (s !== 'auto') return s;
  // 跟随系统：系统语言为英文时用英文，否则简体中文（测试可用 PROTO_UI_LANG 显式覆盖）
  const forced = String(process.env.PROTO_UI_LANG || '').trim();
  if (forced === 'en-US' || forced === 'zh-CN') return forced;
  // 浏览器/WebView 的 Accept-Language（系统语言的真实反映；auto 时优先采用）
  const al = String(acceptLanguage || '').split(',')[0].trim();
  if (al) {
    if (/^en(?:[-_]|$)/i.test(al)) return 'en-US';
    if (/^zh(?:[-_]|$)/i.test(al)) return 'zh-CN';
  }
  return systemLang();
}
function currentUiLang(acceptLanguage) {
  let setting = 'auto';
  try { setting = loadConfig().language || 'auto'; } catch {}
  return resolveUiLang(setting, acceptLanguage);
}

/* ---------- 匿名使用统计 ---------- */
// 模块初始化在配置函数之后；start/installHooks 在 server.listen 就绪后再调用。
// 测试模式（PROTO_USAGE_TEST=1）缺 PROTO_DATA 时整个实例禁用，绝不碰正式数据目录。
const USAGE_TEST_WITHOUT_DATA = process.env.PROTO_USAGE_TEST === '1' && !process.env.PROTO_DATA;
let usage = null;
if (!USAGE_TEST_WITHOUT_DATA) {
  try {
    usage = createUsage({
      dataDir: DATA_DIR,
      version: APP_VERSION,
      channel: IS_WIN ? 'caiye-win' : (IS_MAC ? 'caiye-mac' : 'caiye-linux'),
      getLocale: () => currentUiLang(),
      enabled: loadConfig().usageStats !== false,
    });
    usage.installHooks();
  } catch (e) {
    usage = null;
    try { console.error('[usage] init failed:', e && e.message); } catch {}
  }
}
function usageAction(name, props) {
  try { if (usage && usage.isEnabled && usage.isEnabled()) usage.action(name, props); } catch {}
}


// Node 的 ESM 动态 import 只吃 file:// URL。mac/Linux 传绝对路径能过，
// Windows 传 "d:\a\..." 会报 "Only URLs with a scheme in: file, data, and node are supported"。
// 统一走 pathToFileURL，别在调用处各写各的。
const importPath = p => import(pathToFileURL(p).href);

/* ---------- 工具 ---------- */
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  // 英文界面下，接口错误/提示按词典翻成英文；只动 error/message/hint 字段，不改字段结构
  if (res && res.caiyeLang === 'en-US' && body && typeof body === 'object' && !Buffer.isBuffer(body)) {
    body = localizeApiBody(body, 'en-US');
  }
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    // 必须收集 Buffer 再一次 toString：逐分片 c.toString() 会在分片边界把多字节中文截成 U+FFFD，
    // 高负载时源码请求被切得较碎，正文原有的极少量替换符会被放大到编码校验阈值而被误拒（真实样本回归踩过）。
    const chunks = [];
    let len = 0;
    // 长度上限 16M（字节）：8MB HTML 以 base64 放进 JSON（约 10.7M 字符）也要能进来，
    // 真正的 8MB 上限由各入口按原始字节单独校验（见 /api/import-html），保证「8MB 文件能传、超 8MB 才拒」。
    req.on('data', c => { chunks.push(c); len += c.length; if (len > 16 * 1024 * 1024) { const e = new Error('请求太大（上限 8 MB）'); e.status = 413; reject(e); req.destroy(); } });
    req.on('end', () => { try { const buf = Buffer.concat(chunks).toString('utf8'); resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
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
// token 账本：按 jobId 累加接口返回的 usage（DeepSeek/OpenAI 兼容字段）。
// 极限测试要「这次需求花掉多少 token」，所以每次调用都记，失败重试也记（花掉就是花掉了）。
const AI_USAGE = new Map();
function addUsage(jobId, u) {
  if (!jobId || !u) return;
  const k = String(jobId);
  const cur = AI_USAGE.get(k) || { calls: 0, prompt: 0, completion: 0, cached: 0, total: 0 };
  cur.calls += 1;
  cur.prompt += Number(u.prompt_tokens) || 0;
  cur.completion += Number(u.completion_tokens) || 0;
  const cached = Number((u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || u.cached_tokens) || 0;
  cur.cached += cached;
  cur.total = cur.prompt + cur.completion;
  AI_USAGE.set(k, cur);
}
function usageOf(jobId) {
  if (!jobId) return null;
  const u = AI_USAGE.get(String(jobId));
  return u ? { ...u } : null;
}
async function callAI(cfg, messages, opts) {
  const o = opts || {};
  const am = activeModel(cfg, o.modelId || '');
  if (!am.key) throw new Error('还没配置 API Key，点右上角「设置」填入。');
  const url = String(am.base || '').replace(/\/+$/, '') + '/chat/completions';
  const body = {
    model: am.model,
    messages,
    temperature: o.temperature == null ? 0.3 : o.temperature,
    max_tokens: o.maxTokens || 8000,
  };
  if (!o.noJson) body.response_format = { type: 'json_object' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 120000);
  try {
    let r;
    try {
      r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + am.key },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      // fetch 失败原来只报一句 "fetch failed"，用户看不出是断网、DNS 还是代理；
      // undici 把真正的原因放在 cause 里，这里摊开写清楚。
      const c = e && (e.cause || e);
      const code = (c && (c.code || c.errno || c.name)) || '';
      const extra = code && String(code) !== 'Error' ? '（' + code + '）' : '';
      throw new Error('连不上 AI 接口：' + ((e && e.message) || 'fetch failed') + extra + '。检查网络、代理或接口地址。');
    }
    const text = await r.text();
    if (!r.ok) {
      const tail = text.slice(0, 300);
      if (r.status === 401 || r.status === 403) {
        throw new Error('AI 接口拒绝了这把 Key（401/403）。请到右上角「设置」更新 API Key，或换一个模型后再试。原始响应：' + tail);
      }
      if (r.status === 429) {
        throw new Error('AI 接口限流了（429）。稍等片刻再点生成，或换一个模型。原始响应：' + tail);
      }
      if (r.status === 400 && /model/i.test(tail)) {
        throw new Error('模型名不被接口接受（400）。请在设置里确认模型名与接口地址是否匹配。原始响应：' + tail);
      }
      throw new Error(`AI 接口返回 ${r.status}：${tail}`);
    }
    const json = JSON.parse(text);
    if (json && json.usage) addUsage(o.jobId, json.usage);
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
      // 分块生成里「截断」是预期内的检查点：续写由上层自己控制节奏，
      // 这里不要偷偷再翻倍重试一次，否则每块失败要多花一倍时间。
      if (o.noStretch) {
        const e0 = new Error('输出被截断，超出了模型一次能写完的量。');
        e0.truncated = true;
        e0.partial = content;
        throw e0;
      }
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

/* ---------- 后端通用：错误人话化 / 输入探测 ---------- */
// 把 Node/系统/Python 的原始英文错误转成用户能照做的中文提示；不要把路径/堆栈抛给用户。
function humanizeError(e, fallback) {
  const code = e && e.code ? String(e.code) : '';
  const raw = String((e && e.message) || e || '');
  const mk = (c, error, hint) => ({ code: c, error, hint: hint || '' });
  // AI 接口错误：先按语义归类，避免「原始响应」里的英文 error 字段让下面的通用回退吞掉人话。
  if (code === 'E_AI_NO_KEY' || /还没(?:配置|填) ?API Key|没有配置 ?API Key/.test(raw)) {
    return mk('E_AI_NO_KEY', '还没配置 AI 密钥。请到右上角「设置」里填写 API Key 后再点一次。', '也可以先在设置里关闭 AI，用离线规则模式转换。');
  }
  if (code === 'E_AI_AUTH' || /\b401\b|\b403\b|拒绝了这把 Key|密钥不对|没有权限/.test(raw)) {
    return mk('E_AI_AUTH', 'AI 服务连上了，但密钥不对或没有权限。请到右上角「设置」里重新填写 API Key（或换一个模型）后再试。', '原始响应已省略；如果密钥刚更新，请确认没有多复制空格。');
  }
  if (code === 'E_AI_QUOTA' || /\b402\b|余额不足|额度用完|quota|insufficient/i.test(raw)) {
    return mk('E_AI_QUOTA', 'AI 账户余额不足或额度已用完。请到 AI 服务商后台充值或换一个可用的 API Key。', '');
  }
  if (code === 'E_AI_CONN' || /连接 ?AI ?服务失败|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|socket hang up/i.test(raw)) {
    return mk('E_AI_CONN', '连接 AI 服务失败。请检查网络，或到「设置」里确认 AI 服务地址与密钥是否填写正确。', '');
  }
  if (code === 'E_HTML_EXTRACT_EMPTY') {
    return mk('E_NO_CONTENT', '页面没有可提取内容：页面可能是空的，或内容全在脚本里动态生成、整页套在 iframe 里。换一个已经渲染出内容的页面再试。', '');
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || /\b(EACCES|EPERM|EROFS)\b|permission denied/i.test(raw)) {
    return mk('E_OUT_READONLY', '产物目录没有写入权限，写不了文件。请到「设置 → 产物」换一个有写入权限的目录，或在系统设置里给本应用开启「文件与文件夹」访问权限后重试。', '也可点「打开系统设置」直接跳到权限页。');
  }
  if (code === 'ENOSPC' || /\bENOSPC\b|no space left/i.test(raw)) {
    return mk('E_DISK_FULL', '磁盘空间不足，产物写不进去。请清理磁盘空间，或到「设置 → 产物」换一个磁盘后重试。', '清理磁盘后点「重转一次」即可。');
  }
  // 编译/渲染阶段的内部异常（proto.py 归为 E_COMPILE）：保留真实原因，不能套用「读源文件」文案。
  if (code === 'E_COMPILE' || /\bE_COMPILE\b/.test(raw)) {
    let detail = '';
    try {
      const line = raw.split('\n').map((s) => s.trim()).filter((s) => s.startsWith('{')).pop();
      const parsed = JSON.parse(line);
      const d0 = (parsed && Array.isArray(parsed.diagnostics) && parsed.diagnostics[0]) || {};
      detail = String(d0.message || '').trim();
    } catch {}
    if (!detail) {
      const m = raw.match(/E_COMPILE[\s\S]*?"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (m) { try { detail = JSON.parse('"' + m[1] + '"'); } catch {} }
    }
    return mk('E_COMPILE', `转换器在编译/渲染页面时出错了：${detail || '内部渲染异常'}。这是转换器内部错误，不是你的文件有问题；请点「重转一次」再试，仍失败请把这张网页反馈给我们。`, detail ? `原始原因：${detail}` : '');
  }
  if (code === 'E_SOURCE_IO' || /\bE_SOURCE_IO\b/i.test(raw)) {
    return mk('E_SOURCE_IO', '读源文件时出错了（文件可能被占用、已删除或没有读权限）。确认文件还能正常打开后重新拖一次。', '可先把文件复制到本地磁盘再试。');
  }
  if (code === 'ENOENT' || /\bENOENT\b|no such file/i.test(raw)) {
    return mk('E_NOT_FOUND', '需要的文件不在了（可能被移动或删除）。重新拖一次文件，或点「重转一次」重试。', '');
  }
  if (code === 'EISDIR') return mk('E_IS_DIR', '给的是个文件夹，不是网页文件。请拖单个 HTML 文件，或把整个文件夹打包成 zip 上来。', '');
  if (code === 'EMFILE' || code === 'ENFILE') return mk('E_TOO_MANY_FILES', '系统同时打开的文件太多，稍等几秒再点「重转一次」。', '');
  // 已经是中文人话（且没有英文技术痕迹）就原样保留
  // 中文人话保留：技术痕迹只匹配首字母大写的错误类名与明确错误码，避免 JSON 里的 "error" 字段误判。
  if (/[\u4e00-\u9fff]/.test(raw) && !/(?:\b(?:TypeError|SyntaxError|ReferenceError|RangeError|Error:|Traceback|EACCES|ENOSPC|ENOENT|E_SOURCE_IO|E_ZIP)\b|at\s+\S+\s*\(|\/Users\/|\/tmp\/)/.test(raw)) {
    // 去掉附带的原始响应（可能含英文 JSON），保留人话主体
    const clean = raw.replace(/\s*原始响应：[\s\S]*$/, '');
    return mk(code || 'E_FAILED', clean.replace(/^HTML 转换失败：/, ''), (e && e.hint) || '');
  }
  return mk(code || 'E_FAILED', fallback || '转换没成功。点「重转一次」再试一次；还不行就换一个网页，或重启应用后再试。', '');
}
function errorPayload(e, fallback) {
  const h = humanizeError(e, fallback);
  return { ok: false, code: h.code, error: h.error, ...(h.hint ? { hint: h.hint } : {}) };
}

// 原生表单控件（input/combobox/checkbox/radio）在 Axure 11 格式里不支持，必须走 9。
const NATIVE_FORM_NODE_TYPES = new Set(['input', 'combobox', 'checkbox', 'radio']);
function specHasNativeFormControls(specPath) {
  try {
    const raw = readFileSync(specPath, 'utf8');
    let found = false;
    const walk = (o) => {
      if (found || !o || typeof o !== 'object') return;
      if (Array.isArray(o)) { for (const x of o) walk(x); return; }
      // proto spec 里的节点字段是 kind（不同版本也有 type），两处都要认，否则表单页永远检测不到降级
      if ((typeof o.type === 'string' && NATIVE_FORM_NODE_TYPES.has(o.type)) ||
          (typeof o.kind === 'string' && NATIVE_FORM_NODE_TYPES.has(o.kind))) { found = true; return; }
      for (const v of Object.values(o)) walk(v);
    };
    try {
      // .rp1 是行式 DSL：节点类型在行首（可带缩进），不是 JSON。
      if (/^\s*(?:input|combobox|checkbox|radio)\b/m.test(raw)) return true;
      walk(JSON.parse(raw));
    } catch { found = /"(?:type|kind)"\s*:\s*"(?:input|combobox|checkbox|radio)"|^\s*(?:input|combobox|checkbox|radio)\b/m.test(raw); }
    return found;
  } catch { return false; }
}

// 页面标题是否有意义：纯标点/符号/空白/纯数字不算，回退到 h1 或默认名。
function isMeaningfulTitle(t) {
  const s = String(t || '').trim();
  if (!s || s.length > 80) return false;
  const core = s.replace(/[\s!-\/:-@\[-`{-~！-～、。，；：？…—·「」『』（）【】《》〈〉“”‘’]/g, '');
  return /\p{L}/u.test(core);
}
function sanitizeTitle(title, html) {
  if (isMeaningfulTitle(title)) return String(title).trim();
  const h1 = String(html || '').match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) {
    const txt = h1[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
    if (isMeaningfulTitle(txt)) return txt.slice(0, 40);
  }
  return '导入的页面';
}

// 移动端页面探测：meta viewport 设备宽 / 页面主体固定窄宽（≤480px，如 375×812 手机稿）。
// 手机稿常写成 `.app{width:100%;max-width:430px}` + `width=device-width`：只认 width=Npx 会拿到
// 桌面默认 1440（u10 报告里 source.w=935、画布 1440）。这里同时识别主体容器的 max-width，
// 但仅 meta=device-width 不足以判移动——桌面页（u3）同样带 device-width，必须有窄宽证据。
function detectMobileViewport(html) {
  const s = String(html || '');
  const mobile = (width) => ({ width, height: 812, dpr: 2, mobile: true });
  const meta = s.match(/<meta[^>]+name\s*=\s*["']?viewport["']?[^>]*>/i);
  if (meta) {
    const wm = meta[0].match(/width\s*=\s*(\d+)/i);
    if (wm && Number(wm[1]) >= 240 && Number(wm[1]) <= 600) return mobile(Number(wm[1]));
  }
  // 页面主体容器规则（body/html 与常见页面外壳类名；允许跨行、逗号选择器）
  const ruleRe = /(?:^|[;{}\s])((?:body|html|\.page|\.app|\.mobile|\.container|\.shell|\.wrapper|\.wrap|\.phone|\.frame|#app|#root)(?:\s*,[^{}]*)?)\s*\{([^}]*)\}/gi;
  let fixedNarrow = 0;
  const maxNarrows = [];
  let rm;
  while ((rm = ruleRe.exec(s))) {
    const decl = rm[2];
    const fw = decl.match(/(?<!max-)width\s*:\s*(\d{2,3})px/i);
    if (fw) { const n = Number(fw[1]); if (n >= 240 && n <= 480 && !fixedNarrow) fixedNarrow = n; }
    for (const x of decl.matchAll(/\bmax-width\s*:\s*(\d{2,3})px/gi)) {
      const n = Number(x[1]);
      if (n >= 300 && n <= 480 && !maxNarrows.includes(n)) maxNarrows.push(n);
    }
  }
  if (meta && /width\s*=\s*device-width/i.test(meta[0])) {
    if (fixedNarrow) return mobile(fixedNarrow);
    // 设计稿实际宽度优先取 390–430 区间；否则取主体容器里最宽的窄宽
    const inRange = maxNarrows.filter((n) => n >= 390 && n <= 430);
    if (inRange.length) return mobile(Math.max(...inRange));
    if (maxNarrows.length) return mobile(Math.max(...maxNarrows));
    // 不再用“任意规则 / 任意媒体查询的 max-width”兜底：桌面营销页常有 .section{max-width:420px}、
    // 响应式 @media (max-width:…) 等窄宽声明，按它们判移动会把桌面页误判成手机稿（u1 教训）。
    // 只有主体容器（上面的白名单）窄宽或 meta width=N 才判移动。
  }
  if (fixedNarrow) return mobile(fixedNarrow);
  const inline = s.match(/<body[^>]*style\s*=\s*["'][^"']*(?<!max-)width\s*:\s*(\d{2,3})px/i);
  if (inline && Number(inline[1]) <= 480) return mobile(Number(inline[1]));
  return { width: 1440, height: 900, dpr: 1, mobile: false };
}

// 结构残缺的 HTML（标签大量没闭合、明显是半截/坏文件）：在入口拒绝，别产出空原型。
// 只数常见结构标签，且要求「未闭合占比很高 + 数量够多」，避免误伤合法省略 </p>/</li> 的页面。
function looksLikeBrokenSkeleton(html) {
  const s = String(html || '');
  const tags = ['html', 'head', 'body', 'div', 'table', 'tr', 'td', 'span', 'section', 'main', 'article', 'p'];
  let opens = 0, closes = 0;
  for (const t of tags) {
    const re = new RegExp(`<${t}(?=[\\s>/])`, 'gi');
    const reClose = new RegExp(`</${t}\\s*>`, 'gi');
    opens += (s.match(re) || []).length;
    closes += (s.match(reClose) || []).length;
  }
  if (opens < 5) return false;
  const unclosed = Math.max(0, opens - closes);
  return unclosed >= 4 && unclosed / opens >= 0.75;
}

// 把 <iframe srcdoc="..."> 的内容内联进 DOM，让内容提取能拿到；返回 {html, count}
function inlineSrcdocIframes(html) {
  let count = 0;
  const out = String(html || '').replace(/<iframe\b[^>]*?\bsrcdoc\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>[\s\S]*?<\/iframe\s*>/gi, (m, d, s) => {
    const raw = d !== undefined ? d : s;
    const decoded = String(raw || '')
      .replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
    if (!decoded.trim()) return m;
    count += 1;
    return `<div data-caiye-srcdoc="1" style="display:block">${decoded}</div>`;
  });
  return { html: out, count };
}

// 按原始字节解码 HTML（BOM → meta charset → 严格 UTF-8 → GB18030），避免 GBK 页面乱码。
function decodeHtmlBytes(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return { html: b.slice(3).toString('utf8'), encoding: 'utf-8' };
  if (b[0] === 0xFF && b[1] === 0xFE) { try { return { html: new TextDecoder('utf-16le').decode(b), encoding: 'utf-16le' }; } catch {} }
  if (b[0] === 0xFE && b[1] === 0xFF) { try { return { html: new TextDecoder('utf-16be').decode(b), encoding: 'utf-16be' }; } catch {} }
  const head = b.slice(0, 4096).toString('latin1');
  const m = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i);
  const declared = m ? m[1].toLowerCase() : '';
  if (declared && !/^utf-?8$/.test(declared)) {
    try { return { html: new TextDecoder(declared).decode(b), encoding: declared }; } catch {}
  }
  try { return { html: new TextDecoder('utf-8', { fatal: true }).decode(b), encoding: 'utf-8' }; } catch {}
  try { return { html: new TextDecoder('gb18030', { fatal: true }).decode(b), encoding: 'gb18030' }; } catch {}
  try { return { html: new TextDecoder('gb18030').decode(b), encoding: 'gb18030' }; } catch {}
  return { html: b.toString('utf8'), encoding: 'utf-8' };
}

async function compileAndBuild(cfg, specPath, jobId, onStage, rpVersionOverride, nativeModels = null) {
  const tCompile0 = Date.now();
  const outDir = join(OUT, jobId);
  mkdirSync(outDir, { recursive: true });
  if (onStage) onStage('compile');
  let comp = await run(effectivePython(cfg), [join(VENDOR, 'scripts', 'proto.py'), 'compile', '--spec', specPath, '--out-dir', outDir], {
    env: pythonEnv(cfg),
  });
  const planPath = join(outDir, 'compile-plan.json');
  // 嵌套 scope 引用自动修复：多页合并/弹窗面板等场景，page 2+ 里可能残留裸引用
  // （show target=modalMask，而 modalMask 在 panel_modalMask 的嵌套 scope 里）。
  // 编译器的 E_REFERENCE 诊断会给出全路径建议（use 'panel_modalMask/s1/modalMask'）；
  // 只修「引用 scope 已知」的这一类（只改目标页段里的 target），最多 4 轮，其他错误照旧抛出。
  // 诊断每次只报一个未知引用：一页里可能连环出现多个（中继器/弹窗内元素），把上限放宽到 80 轮
  for (let fxRound = 0; fxRound < 80 && comp.code !== 0 && !existsSync(planPath); fxRound++) {
    const diagText = (comp.err || '') + '\n' + (comp.out || '');
    const fixes = [];
    const reFx = /Unknown reference '([^']+)' in scope '(page_\d+)'; [^"]*?use '([^']+)'/g;
    let fm;
    while ((fm = reFx.exec(diagText))) fixes.push({ ref: fm[1], page: fm[2], fix: fm[3] });
    if (!fixes.length) break;
    let text = readFileSync(specPath, 'utf8');
    let changed = 0;
    for (const fx of fixes) {
      const escRef = fx.ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const lines = text.split('\n');
      let inPage = false; const outLines = [];
      for (let line of lines) {
        if (/^page #page_\d+/.test(line)) inPage = new RegExp('^page #' + fx.page + '(\\s|$)').test(line);
        if (inPage) {
          const before = line;
          line = line.replace(new RegExp('\\btarget=@?' + escRef + '(?=\\s|,|\\}|\\]|$)', 'g'), 'target=' + fx.fix);
          line = line.replace(new RegExp('"target"\\s*:\\s*"' + escRef + '"', 'g'), '"target":"' + fx.fix + '"');
          if (line !== before) changed++;
        }
        outLines.push(line);
      }
      text = outLines.join('\n');
    }
    if (!changed) break;
    writeFileSync(specPath, text, 'utf8');
    console.warn(`[compile] 已自动修正 ${changed} 处嵌套 scope 引用，重试编译（第 ${fxRound + 1} 轮）`);
    comp = await run(effectivePython(cfg), [join(VENDOR, 'scripts', 'proto.py'), 'compile', '--spec', specPath, '--out-dir', outDir], {
      env: pythonEnv(cfg),
    });
  }
  // proto.py 在「结构性审计不过」时也会返回非 0，但 plan 已经产出了。
  // 这种情况要继续，把审计结论如实告诉用户，不要当成编译失败。
  if (comp.code !== 0 && !existsSync(planPath)) {
    console.error('[compile] failed:', (comp.err || comp.out || '').slice(-1200));
    const he = humanizeError(new Error((comp.err || '') + '\n' + (comp.out || '')));
    throw Object.assign(new Error(he.code === 'E_FAILED' ? '页面结构生成出错了。点「重转一次」再试一次；还不行就换一个网页。' : he.error), { code: he.code, status: 500, hint: he.hint });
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
  let rpVersion = Number(rpVersionOverride) === 11 ? 11 : Number(rpVersionOverride) === 9 ? 9 : (Number(cfg.rpVersion) === 9 ? 9 : 11);
  let rpWarning = '';
  console.log('[build] rpVersion =', rpVersion, '| cfg.rpVersion =', cfg.rpVersion);
  // 原生高级元件模型（仅 11 且该页面有模型时才有文件）：表格等元件的克隆/替换交给 proto.mjs
  let nativeWidgetsPath = null;
  if (nativeModels && Array.isArray(nativeModels) && nativeModels.some(p => p && Array.isArray(p.tables) && p.tables.length)) {
    nativeWidgetsPath = join(outDir, 'native-models.json');
    writeFileSync(nativeWidgetsPath, JSON.stringify(nativeModels), 'utf8');
  }
  const _nwBuild = cfg.nativeWidgets || DEFAULT_CONFIG.nativeWidgets;
  let r, rpVersionUsed = rpVersion;
  try {
    r = buildInteractiveRp(planPath, rpPath, { sourcePath: specPath, rpVersion, nativeWidgetsPath: rpVersion === 11 ? nativeWidgetsPath : null, nativeRepeaters: rpVersion === 11 && !!_nwBuild.repeaters, nativeTables: rpVersion === 11 && !!_nwBuild.tables });
  } catch (e) {
    // Axure 11 格式不支持原生表单控件（input/select/textarea）；遇到就自动降级到 9，
    // 并把原因带回前端提示，别让用户对着一个失败的任务猜
    if (rpVersion === 11 && /Native form controls/.test(String(e && e.message || e))) {
      console.log('[build] native form controls incompatible with RP11, fallback 9');
      let kinds = [];
      try {
        const raw = readFileSync(specPath, 'utf8');
        const re = /^\s*(input|textarea|combobox|listbox|checkbox|radio)\b/gm;
        let m;
        while ((m = re.exec(raw))) if (!kinds.includes(m[1])) kinds.push(m[1]);
      } catch {}
      r = buildInteractiveRp(planPath, rpPath, { sourcePath: specPath, rpVersion: 9 });
      rpVersionUsed = 9;
      rpWarning = '不兼容，已按 Axure 9 生成（11 无法写入原生表单控件' + (kinds.length ? '：' + kinds.join('、') : '') + '）';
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
    // 原生表格/中继器的物化报告：含回退原因（如 merged-cells 回退原生 Table 或原组）
    nativeRepeaters: r?.nativeRepeaters ?? [],
    nativeTables: r?.nativeTables ?? [],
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
  const rid = rec.id || rec.jobId || randomUUID().slice(0, 8);
  // 同一任务的「运行中」记录只保留一条：新记录写入前清掉同 jobId 的旧 running/queued；
  // 已完成/失败的历史版本必须保留（同一 jobId 重转会追加版本记录，历史总数要增长）。
  const keys = new Set([rid, rec.jobId].filter(Boolean));
  list = list.filter(x => {
    if (!x) return false;
    const sameJob = keys.has(x.id) || keys.has(x.jobId);
    if (!sameJob) return true;
    const st = String(x.status || x.state || '').toLowerCase();
    return !(st === 'running' || st === 'queued' || st === 'pending');
  });
  list.unshift({ id: rid, ...rec });
  list = list.slice(0, 500);
  try { writeFileSync(HISTORY, JSON.stringify(list, null, 2), 'utf8'); try { chmodSync(HISTORY, 0o600); } catch {} } catch {}
}
function removeHistoryById(rid) {
  try {
    // 只删除该任务的运行中/排队记录；同 jobId 的历史已完成版本保留
    const list = loadHistory().filter(x => {
      if (!x) return false;
      const sameJob = x.id === rid || x.jobId === rid;
      if (!sameJob) return true;
      const st = String(x.status || x.state || '').toLowerCase();
      return !(st === 'running' || st === 'queued' || st === 'pending');
    });
    writeFileSync(HISTORY, JSON.stringify(list, null, 2), 'utf8');
    try { chmodSync(HISTORY, 0o600); } catch {}
  } catch {}
}
// 服务重启后，把上次残留的 running/queued 任务统一标为失败，避免任务列表/历史一直显示「在跑」。
const INTERRUPTED_TASK_MSG = '上次没跑完（窗口被关了）。重新拖一次文件就行。';
function recoverInterruptedHistory() {
  let changed = 0;
  let list;
  try { list = JSON.parse(readFileSync(HISTORY, 'utf8')); } catch { return 0; }
  if (!Array.isArray(list)) return 0;
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const st = String(it.status || it.state || '').toLowerCase();
    if (st === 'running' || st === 'queued' || st === 'pending') {
      it.status = 'failed'; it.state = 'failed';
      it.err = INTERRUPTED_TASK_MSG; it.error = INTERRUPTED_TASK_MSG;
      changed++;
    }
  }
  if (changed) { try { writeFileSync(HISTORY, JSON.stringify(list, null, 2), 'utf8'); } catch {} }
  return changed;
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
  try { writeFileSync(HISTORY, JSON.stringify(rest, null, 2), 'utf8'); try { chmodSync(HISTORY, 0o600); } catch {} } catch {}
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

/* ============================================================
 * 生成规模自检 / 规格语义校验（AI 生成是主力场景，复杂需求不能被静默压扁）
 * ============================================================ */
function zhNumToInt(s) {
  const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const str = String(s == null ? '' : s).trim();
  if (/^\d+$/.test(str)) return Number(str);
  if (!str) return NaN;
  if (str === '十') return 10;
  const m = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(str);
  if (m) return (m[1] ? map[m[1]] : 1) * 10 + (m[2] ? map[m[2]] : 0);
  if (str.length === 1 && map[str] != null) return map[str];
  return NaN;
}
/* 从用户原话里估计规模：几张页面、每页几个内容区块、表格多少行、几个图表。
 * 只依赖文本，不调模型；单次 HTML 模式与规格语义校验共用同一份判断。 */
function parsePromptScale(userPrompt) {
  const s = String(userPrompt || '');
  const pages = [];
  const rePage = /(\d+|[一二两三四五六七八九十]+)\s*(?:个|张)?\s*页(?:面)?/g;
  let m;
  while ((m = rePage.exec(s))) {
    const before = s.slice(Math.max(0, m.index - 2), m.index);
    if (/每\s*$/.test(before) || /第\s*$/.test(before)) continue;
    const n = zhNumToInt(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 50) pages.push(n);
  }
  if (/多页|多页面|多个页面|页面之间|页面切换|每个页面|各页面/.test(s)) {
    pages.push(Math.max(2, ...(pages.length ? pages : [2])));
  }
  const expectedPages = pages.length ? Math.max(...pages) : 1;
  let sectionsPerPage = 0;
  const mSec = /每\s*页\s*(\d+|[一二两三四五六七八九十]+)\s*个?\s*(?:内容)?\s*区块/.exec(s);
  if (mSec) { const n = zhNumToInt(mSec[1]); if (Number.isFinite(n) && n > 0) sectionsPerPage = n; }
  let tableRows = 0;
  const mRows = /(?:表格|列表|数据)[^，。；\n]{0,12}?(\d+)\s*行/.exec(s) || /(\d+)\s*行的?(?:表格|列表)/.exec(s);
  if (mRows) { const n = Number(mRows[1]); if (Number.isFinite(n) && n > 0) tableRows = n; }
  let charts = 0;
  const mCh = /(\d+|[一二两三四五六七八九十]+)\s*个?\s*(?:图表|折线图|柱状图|饼图)/.exec(s);
  if (mCh) { const n = zhNumToInt(mCh[1]); if (Number.isFinite(n)) charts = n; }
  return { expectedPages, sectionsPerPage, tableRows, charts };
}
/* 单次生成的自由 HTML 没有统一 proto-block 类名时，按语义容器粗估区块数 */
function countSingleBlocks(html) {
  const s = String(html || '');
  const marked = (s.match(/class="[^"]*\b(?:proto-block|block)\b[^"]*"/gi) || []).length;
  if (marked) return marked;
  return (s.match(/<(?:section|table|form|aside)\b/gi) || []).length
    + (s.match(/class="[^"]*\b(?:card|panel|widget)\b[^"]*"/gi) || []).length
    + (s.match(/id="chart[\w-]*"/gi) || []).length;
}
/* 单次 HTML 生成后的规模自检：页数 / 区块数 / 体积，不达标就明说，不能静默 ok。 */
function singleSelfCheck(userPrompt, html, opts = {}) {
  const scale = parsePromptScale(userPrompt);
  const req = opts.req || null;
  const reqPageMin = req && req.pageCount && Number.isFinite(Number(req.pageCount.min)) ? Number(req.pageCount.min) : 0;
  let reqSectionMin = 0;
  if (req && Array.isArray(req.items)) {
    for (const it of req.items) {
      const c = it && it.check;
      if (c && c.type === 'count' && c.metric === 'sectionCount') reqSectionMin = Math.max(reqSectionMin, Number(c.min) || 0);
    }
  }
  const expectedPages = Math.max(1, scale.expectedPages || 1, reqPageMin);
  const perPage = Math.max(scale.sectionsPerPage || 0, reqSectionMin || 0);
  const htmlStr = String(html || '');
  const actualPages = Math.max(1,
    (htmlStr.match(/data-proto-page\s*=/gi) || []).length,
    (htmlStr.match(/<section\b[^>]*class="[^"]*\bpage\b[^"]*"/gi) || []).length);
  const actualBlocks = countSingleBlocks(htmlStr);
  const expectedBlocks = perPage > 0 ? expectedPages * perPage : 0;
  const chars = htmlStr.length;
  const heavy = expectedPages > 1 || perPage >= 4 || scale.tableRows >= 8 || (scale.charts || 0) >= 2;
  const minChars = heavy
    ? Math.max(6000, expectedPages * 2500 + Math.max(0, perPage - 2) * 800
      + (scale.tableRows >= 8 ? 1200 : 0) + ((scale.charts || 0) >= 2 ? 800 : 0))
    : 2000;
  const shortfalls = [];
  if (expectedPages > actualPages) {
    shortfalls.push({ type: 'pages', message: '页数不足：需求至少 ' + expectedPages + ' 页，单次生成只有 ' + actualPages + ' 页' });
  }
  if (expectedBlocks > 0 && actualBlocks < expectedBlocks) {
    shortfalls.push({ type: 'blocks', message: '区块不足：需求约 ' + expectedBlocks + ' 个内容区块（每页 ' + perPage + ' 个 × ' + expectedPages + ' 页），实际识别 ' + actualBlocks + ' 个' });
  }
  if (heavy && chars < minChars) {
    shortfalls.push({ type: 'size', message: '体积偏小：需求规模对应内容约需 ≥ ' + minChars + ' 字符，实际只有 ' + chars + ' 字符（单次上限约 350 行 / 70 元素）' });
  }
  return {
    ok: shortfalls.length === 0,
    expectedPages, actualPages, expectedBlocks, actualBlocks,
    minChars, chars, scale, shortfalls,
  };
}
/* 需求里的「每页 N 个内容区块」（用户原话或需求清单计数项） */
function expectedSectionsPerPage(userPrompt, req) {
  let n = 0;
  const mSec = /每\s*页\s*(\d+|[一二两三四五六七八九十]+)\s*个?\s*(?:内容)?\s*区块/.exec(String(userPrompt || ''));
  if (mSec) { const v = zhNumToInt(mSec[1]); if (Number.isFinite(v) && v > 0) n = Math.max(n, v); }
  if (req && Array.isArray(req.items)) {
    for (const it of req.items) {
      const c = it && it.check;
      if (c && c.type === 'count' && c.metric === 'sectionCount') n = Math.max(n, Number(c.min) || 0);
    }
  }
  return n;
}
/* 内容区块计数：与 measureSpec.sectionCount 同口径（不算侧栏/顶栏/导航/标签页） */
function specSectionCounts(spec) {
  const isChrome = s => /^(sidebar|topbar|nav|tabs)$/.test(String(s && s.kind));
  return (spec.pages || []).map(p => ({
    id: p.id, title: p.title,
    count: (p.sections || []).filter(s => !isChrome(s)).length,
  }));
}
/* 规格区块语义校验/修复：模型不按「每页 N 个内容区块」出规格时，缺区块重试一次补全并记 warn。 */
async function enforceSpecSectionSemantics(cfg, spec, userPrompt, req, jobId, warnings) {
  const perPage = expectedSectionsPerPage(userPrompt, req);
  if (!perPage) return { spec, attempted: false };
  const check = s => {
    const counts = specSectionCounts(s);
    const off = counts.filter(c => c.count < perPage);
    const extra = counts.filter(c => c.count > perPage);
    return { ok: off.length === 0, counts, off, extra };
  };
  const before = check(spec);
  if (before.ok) {
    if (before.extra.length) {
      warnings.push('区块语义：需求每页 ' + perPage + ' 个内容区块，' + before.extra.map(c => '「' + c.title + '」有 ' + c.count + ' 个').join('、') + '（已保留，不删内容）');
    }
    return { spec, attempted: false };
  }
  const detail = before.off.map(c => '「' + c.title + '」只有 ' + c.count + ' 个').join('、');
  const askText = [
    '原始需求：' + userPrompt,
    ...(req ? [reqBriefText(req)] : []),
    '当前规格：' + JSON.stringify(spec),
    '问题：需求要求每页至少 ' + perPage + ' 个内容区块（不含侧栏/顶栏/导航/标签页），但这些页面区块不足：' + detail + '。',
    '请补齐这些页面的内容区块（新增的区块要有组件与数据，不能删已有区块、不能改已有区块的 id），只补偿缺失的区块；每页最终至少 ' + perPage + ' 个内容区块。',
    '只输出修正后的完整规格 JSON（proto/spec/1），不要解释。',
  ].join('\n\n');
  try {
    const raw = await askModelJson(cfg, SPEC_MD(), askText, { maxTokens: 8192, temperature: 0.2, label: 'section-fix', jobId });
    let fixed = normalizeSpec(raw, userPrompt);
    const after = check(fixed);
    if (!after.ok) {
      warnings.push('区块语义：需求要求每页 ' + perPage + ' 个内容区块，' + detail + '；补全重试一次后仍不足：' + after.off.map(c => '「' + c.title + '」' + c.count + ' 个').join('、'));
    } else {
      warnings.push('区块语义：需求要求每页 ' + perPage + ' 个内容区块，' + detail + ' → 已自动补全（原区块保留）');
    }
    return { spec: fixed, attempted: true, expected: perPage, counts: after.counts, shortfalls: after.off };
  } catch (e) {
    warnings.push('区块语义：需求要求每页 ' + perPage + ' 个内容区块，' + detail + '；补全重试失败（' + ((e && e.message) || e) + '）');
    return { spec, attempted: true, expected: perPage, counts: before.counts, shortfalls: before.off };
  }
}
/* 合并页面时标题去重：同源拆页（数据报表 + 数据报表（2））并回去只留「数据报表」；
 * 真正不同的页才用「＋」拼接，且不重复拼同一标题。 */
function stripSplitSuffix(t) {
  return String(t || '').trim().replace(/\s*[（(]\s*\d+\s*[）)]\s*$/, '');
}
function mergePageTitles(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sb) return sa;
  if (!sa) return sb;
  const ba = stripSplitSuffix(sa);
  const bb = stripSplitSuffix(sb);
  if (ba && ba === bb) return ba;
  if (sa === sb || sa.includes(sb)) return sa;
  if (sb.includes(sa)) return sb;
  return sa + '＋' + sb;
}

async function generateHtmlSingle(cfg, userPrompt, hooks = {}) {
  const jobId = hooks.jobId || randomUUID().slice(0, 8);
  const t0 = Date.now();
  const system = readFileSync(HTML_PROMPT, 'utf8');
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: userPrompt },
  ];
  let lastError = '';
  for (let attempt = 0; attempt <= cfg.maxRetry; attempt++) {
    let raw;
    try {
      raw = await callAI(cfg, messages, { noJson: true, maxTokens: 8192, temperature: 0.4, jobId });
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
    // 结构校验：单次生成最容易被截断，缺 </html> 就是没画完，不能悄悄当成功
    const warnings = [];
    const structural = checkPrototypeHtml(html);
    if (!structural.ok) {
      warnings.push('单次生成的结构不完整（' + structural.problems.join('；') + '）：这不是完整页面，复杂需求请改用规格/分块模式');
    }
    // 覆盖率核验：单次模式只有 HTML 文本，只核文案/区块类需求，数量与设计类明说「未核验」
    let coverage = null;
    const req = hooks.req || loadReq(jobId);
    if (req) {
      try {
        coverage = await checkCoverage(cfg, req, { name: '', pages: [] }, html, jobId, { htmlOnly: true });
        if (!coverage.ok) {
          warnings.push('需求覆盖率 ' + coverage.ratio + '%（' + coverage.covered + '/' + coverage.total + '）：未覆盖 ' + coverage.missing.map(x => x.id + ' ' + x.text).slice(0, 5).join('；'));
        }
        if (coverage.skipped) {
          warnings.push('单次模式只核验文案/区块类需求：另有 ' + coverage.skipped + ' 条数量/设计/交互类需求未核验，页数与数据量无法保证');
        }
      } catch (e) {
        warnings.push('覆盖率核验失败（' + ((e && e.message) || e) + '）');
      }
    }
    // 规模自检：单次 HTML 没有页数/区块数概念，用户要的多页/多区块常被压成一页一小段。
    // 不达标必须显式说明（前端能看到 warning），不能返回一个静默的 ok。
    const selfCheck = singleSelfCheck(userPrompt, html, { req });
    if (!selfCheck.ok) {
      for (const sf of selfCheck.shortfalls) warnings.push('单次生成自检未通过：' + sf.message);
      warnings.push('需求规模超出单次生成上限（约 350 行 / 70 元素 / 表格 5 行）：建议改用规格渲染模式（aiMode=spec），或把需求拆成多页分次生成。');
    }
    return {
      jobId, htmlPath, html, attempts: attempt + 1, warnings, coverage, req, selfCheck,
      stats: { pages: selfCheck.actualPages, blocks: selfCheck.actualBlocks, lines: html.split('\n').length, chars: html.length, usage: usageOf(jobId), ms: Date.now() - t0 },
    };
  }
  throw new Error(lastError || '这次没生成出来。');
}

/* ============================================================
 * AI 生成流水线
 *
 * 主路径「规格渲染」：模型只输出页面规格 JSON（页面/区块/组件+数据），
 * 本地渲染器把规格渲染成单文件 HTML。表格 30 行只是数据长度，图表只是
 * 数据点数组，尺寸/图标/配色全部由渲染器固化，不再消耗模型输出 token。
 * 规格随任务落盘，改数据/改列后本地重渲染即可，不必重跑模型。
 *
 * 回退路径「分块 HTML」：规格生成失败或组件不在库里时，退回规划 + 逐块
 * 生成 HTML 片段 + 程序组装（每块单独一次调用，可续写）。
 *
 * 兜底：两者都失败时走原来的单次 HTML 生成，行为与旧版一致。
 * ============================================================ */

const ECHARTS_CDN = 'https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js';
const SPEC_MD = () => join(HERE, 'prompt', 'spec.md');
const CHUNK_PLAN_MD = () => join(HERE, 'prompt', 'chunk-plan.md');
const CHUNK_BLOCK_MD = () => join(HERE, 'prompt', 'chunk-block.md');

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function safeId(v, fallback) {
  const s = String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return (s || fallback || 'x').slice(0, 40);
}
function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/* ---------- 规格（proto/spec/1）归一化 ---------- */
const SPEC_KINDS = ['sidebar', 'topbar', 'nav', 'tabs', 'filter', 'metrics', 'chart', 'table', 'form', 'list', 'text', 'banner', 'modal', 'footer'];
const SPEC_COMPONENTS = ['sidebar', 'topbar', 'nav', 'tabs', 'form', 'metrics', 'card', 'chart', 'table', 'list', 'text', 'banner', 'button', 'modal'];
// 规范里没写高度时按种类兜底，保证 1440×900 里放得下
const SPEC_DEFAULT_H = {
  sidebar: 900, topbar: 56, nav: 44, tabs: 44, filter: 88, metrics: 112,
  chart: 280, table: 360, form: 320, list: 300, text: 80, banner: 120, modal: 460, footer: 48,
};

function normalizeComponent(c, kind) {
  if (!c || typeof c !== 'object') return null;
  const type = SPEC_COMPONENTS.includes(String(c.type)) ? String(c.type) : (kind === 'modal' ? 'modal' : 'text');
  const base = { type, id: safeId(c.id || (type + '-' + Math.random().toString(36).slice(2, 6)), type) };
  if (type === 'table') {
    if (!Array.isArray(c.columns) || !c.columns.length) return null;
    return {
      ...base,
      title: String(c.title || '').slice(0, 24),
      columns: c.columns.slice(0, 10).map(col => ({
        label: String(col && col.label || '').slice(0, 20),
        width: String(col && col.width || ''),
        align: ['left', 'center', 'right'].includes(col && col.align) ? col.align : 'left',
      })),
      rows: (Array.isArray(c.rows) ? c.rows : []).slice(0, 12).map(r => (Array.isArray(r) ? r.slice(0, 10) : [r])),
      minRows: Math.max(0, Math.min(120, num(c.minRows, 0))),
      statusMap: c.statusMap && typeof c.statusMap === 'object' ? c.statusMap : null,
    };
  }
  if (type === 'chart') {
    const cats = (Array.isArray(c.categories) ? c.categories : []).map(x => String(x)).slice(0, 16);
    const series = (Array.isArray(c.series) ? c.series : []).slice(0, 4).map(s => ({
      name: String(s && s.name || '').slice(0, 16),
      data: (Array.isArray(s && s.data) ? s.data : []).map(x => num(x, 0)).slice(0, 16),
    }));
    if (!cats.length || !series.length) return null;
    return { ...base, title: String(c.title || '').slice(0, 24), chart: ['line', 'bar', 'pie'].includes(c.chart) ? c.chart : 'line', categories: cats, series, colors: (Array.isArray(c.colors) ? c.colors : []).map(String).slice(0, 6) };
  }
  if (type === 'form' || type === 'modal') {
    const fields = (Array.isArray(c.fields) ? c.fields : []).slice(0, 8).map(f => ({
      label: String(f && f.label || '').slice(0, 16),
      type: ['input', 'select', 'date', 'textarea'].includes(f && f.type) ? f.type : 'input',
      placeholder: String(f && f.placeholder || '').slice(0, 24),
      options: (Array.isArray(f && f.options) ? f.options : []).map(x => String(x)).slice(0, 10),
    })).filter(f => f.label);
    if (!fields.length) return null;
    return { ...base, title: String(c.title || '').slice(0, 24), fields, buttons: (Array.isArray(c.buttons) ? c.buttons : ['确定']).map(x => String(x)).slice(0, 4) };
  }
  if (type === 'metrics') {
    const items = (Array.isArray(c.items) ? c.items : []).slice(0, 6).map(it => ({
      label: String(it && it.label || '').slice(0, 16),
      value: String(it && it.value || '').slice(0, 16),
      delta: String(it && it.delta || '').slice(0, 12),
    })).filter(x => x.label);
    if (!items.length) return null;
    return { ...base, items };
  }
  if (type === 'card') {
    // 卡片字段：需求常写「客户卡片含 姓名/等级/最近活跃」，模型可能放 fields；渲染成标签-值行
    const fields = (Array.isArray(c.fields) ? c.fields : []).slice(0, 8).map(f => ({
      label: String(f && f.label || '').slice(0, 16),
      value: String(f && f.value || '').slice(0, 24),
    })).filter(f => f.label);
    return { ...base, title: String(c.title || '').slice(0, 24), value: String(c.value || '').slice(0, 20), delta: String(c.delta || '').slice(0, 12), desc: String(c.desc || '').slice(0, 40), fields };
  }
  if (type === 'list') {
    return { ...base, title: String(c.title || '').slice(0, 20), items: (Array.isArray(c.items) ? c.items : []).slice(0, 60).map(it => ({ title: String(it && it.title || '').slice(0, 24), desc: String(it && it.desc || '').slice(0, 40), tag: String(it && it.tag || '').slice(0, 8) })), minItems: Math.max(0, Math.min(200, num(c.minItems, 0))) };
  }
  if (type === 'nav' || type === 'tabs') {
    const items = (Array.isArray(c.items) ? c.items : []).slice(0, 8).map(it => ({ label: String(it && it.label || '').slice(0, 12), active: !!(it && it.active) }));
    if (!items.length) return null;
    return { ...base, items };
  }
  if (type === 'sidebar') {
    const items = (Array.isArray(c.items) ? c.items : []).slice(0, 10).map(it => ({ label: String(it && it.label || '').slice(0, 12), active: !!(it && it.active) }));
    if (!items.length) return null;
    return { ...base, brand: String(c.brand || '').slice(0, 16), items };
  }
  if (type === 'topbar') return { ...base, title: String(c.title || '').slice(0, 20), user: String(c.user || '').slice(0, 12) };
  if (type === 'banner') return { ...base, title: String(c.title || '').slice(0, 24), text: String(c.text || '').slice(0, 60) };
  if (type === 'button') return { ...base, label: String(c.label || '按钮').slice(0, 10), kind: c.kind === 'primary' ? 'primary' : 'default' };
  return { ...base, text: String(c.text || c.title || '').slice(0, 200) };
}

// 设计令牌：只收白名单字段；颜色必须 #RRGGBB，数字夹在合理区间，枚举只留白名单值。
// 坏值丢弃而不是报错：模型偶尔把 240 写成 "240px"，丢了还有本地风格兜底。
const DESIGN_TOKEN_ENUM = {
  theme: ['light', 'dark'], density: ['compact', 'normal', 'loose'], nav: ['left', 'top'],
};
const DESIGN_TOKEN_NUM = { radius: [2, 24], fontSize: [11, 20], sidebarWidth: [160, 400], cardCols: [1, 6] };
function normalizeDesignTokens(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [k, allowed] of Object.entries(DESIGN_TOKEN_ENUM)) {
    if (allowed.includes(String(src[k]))) out[k] = String(src[k]);
  }
  for (const [k, [min, max]] of Object.entries(DESIGN_TOKEN_NUM)) {
    const v = num(src[k], 0);
    if (v >= min && v <= max) out[k] = Math.round(v);
  }
  for (const k of ['primary', 'bg', 'surface', 'text', 'muted', 'line', 'sidebarBg']) {
    if (isHex(src[k])) out[k] = String(src[k]).trim().toUpperCase();
  }
  return out;
}
function normalizeLayout(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  if (src.nav === 'left' || src.nav === 'top') out.nav = src.nav;
  const w = num(src.sidebarWidth, 0);
  if (w >= 160 && w <= 400) out.sidebarWidth = Math.round(w);
  const cols = num(src.cardCols, 0);
  if (cols >= 1 && cols <= 6) out.cardCols = Math.round(cols);
  if (typeof src.topbar === 'boolean') out.topbar = src.topbar;
  return out;
}
const INTERACTION_TYPES = ['modal', 'collapse', 'tab', 'switch', 'filter', 'other'];
function normalizeInteractions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter(x => x && typeof x === 'object').slice(0, 24).map((x, i) => ({
    type: INTERACTION_TYPES.includes(String(x.type)) ? String(x.type) : 'other',
    target: String(x.target || '').slice(0, 40),
    desc: String(x.desc || '').slice(0, 120),
    id: 'ix-' + (i + 1),
  }));
}
function normalizeCopy(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter(x => x && typeof x === 'object' && String(x.text || '').trim()).slice(0, 40).map((x, i) => ({
    where: String(x.where || '').slice(0, 40),
    text: String(x.text).trim().slice(0, 200),
    id: 'cp-' + (i + 1),
  }));
}

// 规格最多收几页：极限测试要 8 页，拆页后还要留余量；再多说明需求该拆成两个项目。
const SPEC_MAX_PAGES = 10;
function normalizeSpec(raw, userPrompt) {
  const spec = raw && typeof raw === 'object' ? raw : {};
  const pagesIn = Array.isArray(spec.pages) ? spec.pages : [];
  const pages = [];
  const usedPages = new Set();
  // 区块 id 必须跨页唯一：HTML 是单文件、多页放在同一个 DOM 里，
  // 两页各有一个「sidebar」时 id 会撞车（转换后脚本/跳转也会串页）。
  const usedSecsAll = new Set();
  for (let i = 0; i < pagesIn.length && pages.length < SPEC_MAX_PAGES; i++) {
    const p = pagesIn[i];
    if (!p || typeof p !== 'object') continue;
    let pid = safeId(p.id, 'page-' + (i + 1));
    while (usedPages.has(pid)) pid += '-2';
    usedPages.add(pid);
    const sections = [];
    const secsIn = Array.isArray(p.sections) ? p.sections : [];
    for (let j = 0; j < secsIn.length && sections.length < 16; j++) {
      const s = secsIn[j];
      if (!s || typeof s !== 'object') continue;
      let sid = safeId(s.id, 'sec-' + (j + 1));
      while (usedSecsAll.has(sid)) sid += '-2';
      usedSecsAll.add(sid);
      const kind = SPEC_KINDS.includes(String(s.kind)) ? String(s.kind) : 'form';
      const comps = (Array.isArray(s.components) ? s.components : []).slice(0, 6).map(c => normalizeComponent(c, kind)).filter(Boolean);
      if (!comps.length) continue;
      sections.push({
        id: sid, kind, title: String(s.title || kind).slice(0, 24),
        span: s.span === 'half' ? 'half' : 'full',
        h: num(s.h, 0),
        components: comps,
      });
    }
    if (!sections.length) continue;
    pages.push({
      id: pid, title: String(p.title || pid).slice(0, 30),
      layout: ['admin', 'dashboard', 'plain'].includes(p.layout) ? p.layout : (sections.some(x => x.kind === 'sidebar') ? 'admin' : 'plain'),
      sections,
    });
  }
  if (!pages.length) throw new Error('规格里没有可用页面');
  return {
    language: 'proto/spec/1',
    name: String(spec.name || userPrompt || '原型').slice(0, 20),
    // 需求三件套原样留着：渲染用 designTokens/layout，核验用 interactions/copy/styleRequest。
    styleRequest: String(spec.styleRequest || '').slice(0, 400),
    designTokens: normalizeDesignTokens(spec.designTokens),
    layout: normalizeLayout(spec.layout),
    interactions: normalizeInteractions(spec.interactions),
    copy: normalizeCopy(spec.copy),
    pages,
  };
}

/* 规格区块 → 布局块（高度：表格按行数撑开，图表/表单用规范高度） */
function specToBlocks(page, tk) {
  const T = tk || defaultTokens();
  const rowH = T.density === 'compact' ? 32 : T.density === 'loose' ? 42 : 38;
  return page.sections.map(s => {
    const h0 = s.h > 0 ? s.h : (SPEC_DEFAULT_H[s.kind] || 240);
    let h = h0;
    if (s.kind === 'table') {
      const t = s.components.find(c => c.type === 'table');
      if (t) {
        const rows = Math.max(t.rows.length, t.minRows);
        // 行数直接决定 DOM 行（30 行就是 30 个 tr），但块高不能跟着无限长：
        // 60 行若按 40px/行撑到 2476，整页会被迫拆成三页、每页一个表格残片。
        // 所以按行数长高、封顶 640（一页能放下的最大表格，约 14 行可见，其余滚动裁切）。
        h = s.h > 0 ? s.h : Math.min(76 + rows * rowH, 640);
      }
    }
    if (s.kind === 'metrics') {
      const m = s.components.find(c => c.type === 'metrics');
      if (m && !(s.h > 0)) {
        // 指标卡一行放几个由 designTokens.cardCols 决定，卡数多于此就换行、块跟着变高。
        const cols = Math.min(6, Math.max(1, Number(T.cardCols) || 3));
        const rowsN = Math.ceil(m.items.length / cols);
        h = Math.min(240, 24 + rowsN * 64);
      }
    }
    return { id: s.id, role: s.kind, title: s.title, span: s.span, h };
  });
}

/* 通用几何布局：sidebar 贴左、topbar 贴顶、其余按行流式排布，half 两块一行。
 * 总高超出内容区时等比压缩（宁可略挤，也不让区块跑出画布）。 */
function layoutPage(page, hasNav, tk) {
  const W = 1440, BASE_H = 900, PAD = 24, GAP = 16;
  const T = tk || defaultTokens();
  const navH = hasNav ? 44 : 0;
  const blocks = page.blocks || [];
  const pick = role => blocks.find(b => b.role === role) || null;
  const sidebar = pick('sidebar');
  const topbar = pick('topbar');
  const navTop = T.nav === 'top';
  const sbW = sidebar && !navTop ? Math.min(400, Math.max(160, Number(T.sidebarWidth) || 220)) : 0;
  const navBarH = sidebar && navTop ? 52 : 0;
  const topH = topbar ? 56 : 0;
  const contentY = navH + navBarH + topH;
  const contentX = sbW;
  const availW = W - contentX - PAD * 2;

  const modal = blocks.find(b => b.role === 'modal') || null;
  const flow = blocks.filter(b => b.role !== 'sidebar' && b.role !== 'topbar' && b.role !== 'modal');
  const rows = [];
  let cur = null;
  for (const b of flow) {
    if (b.span === 'half') {
      if (cur) { cur.push(b); rows.push(cur); cur = null; }
      else cur = [b];
    } else {
      if (cur) { rows.push(cur); cur = null; }
      rows.push([b]);
    }
  }
  if (cur) rows.push(cur);
  const rowH = rows.map(r => Math.max(...r.map(b => b.h || 0)));
  const total = rowH.reduce((a, b) => a + b, 0) + GAP * Math.max(0, rows.length - 1);
  // 长页画布：内容超出 900 时向下延展，而不是等比压缩或强行拆页。
  const H = Math.max(BASE_H, contentY + PAD * 2 + total);
  const geos = [];
  if (sidebar) {
    if (navTop) geos.push({ block: sidebar, x: 0, y: navH, w: W, h: navBarH });
    else geos.push({ block: sidebar, x: 0, y: navH, w: sbW, h: H - navH });
  }
  if (topbar) geos.push({ block: topbar, x: sbW, y: navH + navBarH, w: W - sbW, h: 56 });
  let y = contentY + PAD;
  rows.forEach((r, ri) => {
    const h = rowH[ri];
    const w = r.length === 2 ? Math.floor((availW - GAP) / 2) : availW;
    r.forEach((b, k) => {
      geos.push({
        block: b,
        x: contentX + PAD + (k === 1 ? w + GAP : 0),
        y,
        w: k === 1 ? availW - w - GAP : w,
        h,
        overlay: b.role === 'modal',
      });
    });
    y += h + GAP;
  });
  if (modal) {
    const modalH = Math.max(200, BASE_H - contentY - PAD * 2);
    geos.push({ block: modal, x: contentX + PAD, y: contentY + PAD, w: availW, h: modalH, overlay: true });
  }
  return geos;
}

/* 内容区可用高度：900 - 页导航 44 - 顶部栏 56 - 上下留白 48 = 752。
 * 留 32 给行间距，超过 720 就在规划后拆成多页（而不是压缩成看不清）。 */
const PAGE_CONTENT_MAX = 720;

/* 只量「流式区块」的原始高度（不套 layoutPage 的等比压缩，压缩后就看不出溢出） */
function measureFlowHeight(page) {
  const blocks = specToBlocks(page).filter(b => b.role !== 'sidebar' && b.role !== 'topbar' && b.role !== 'modal');
  const rows = [];
  let cur = null;
  for (const b of blocks) {
    if (b.span === 'half') {
      if (cur) { cur.push(b); rows.push(cur); cur = null; } else cur = [b];
    } else {
      if (cur) { rows.push(cur); cur = null; }
      rows.push([b]);
    }
  }
  if (cur) rows.push(cur);
  const total = rows.reduce((a, r) => a + Math.max(...r.map(b => b.h || 0)), 0) + 16 * Math.max(0, rows.length - 1);
  return total;
}

/* 规划后兜底拆页：一个页面装不下时按区块顺序切成「（2）（3）…」几张页面，
 * 侧栏/顶栏每页都保留；被移到新页的区块 id 加页后缀，避免整份 HTML 里 DOM id 重复。 */
function splitOversizedPages(spec, maxH = PAGE_CONTENT_MAX, maxPages = 16) {
  // 不再因为高度超过 720px 就强行拆页：生成的页面保持模型原定页数，内容高由长页画布承载。
  return spec;
  const out = [];
  const isChrome = s => /^(sidebar|topbar|nav|tabs)$/.test(String(s.kind));
  for (const page of spec.pages) {
    if (out.length >= maxPages) { out.push(page); continue; }
    const shell = page.sections.filter(isChrome);
    const modals = page.sections.filter(s => s.kind === 'modal');
    const body = page.sections.filter(s => !isChrome(s) && s.kind !== 'modal');
    if (measureFlowHeight({ ...page, sections: shell.concat(body) }) <= maxH) { out.push(page); continue; }
    const groups = [];
    let cur = [];
    for (const sec of body) {
      const probe = { ...page, sections: shell.concat(cur.concat([sec])) };
      if (cur.length && measureFlowHeight(probe) > maxH) { groups.push(cur); cur = [sec]; }
      else cur.push(sec);
    }
    if (cur.length) groups.push(cur);
    // 回炉后可能对「已经拆过的页」再拆一次：标题里的序号要递增而不是叠加（避免「（2）（2）」）
    const titleNum = (Number((String(page.title || '').match(/（(\d+)）$/) || [])[1]) || 1);
    groups.forEach((secs, gi) => {
      const n = titleNum + gi;
      const suffix = gi === 0 ? '' : '-p' + n;
      out.push({
        ...page,
        id: gi === 0 ? page.id : page.id + '-p' + n,
        title: gi === 0 ? page.title : String(page.title || '').replace(/（\d+）$/, '') + '（' + n + '）',
        sections: shell.concat(gi === 0 ? secs.concat(modals) : secs).map(s => (gi === 0 ? s : { ...s, id: s.id + suffix })),
      });
    });
  }
  // 超过页数上限时把多出来的页并入最后一页：只带内容区块，不重复侧栏/顶栏（否则一页三套菜单）。
  while (out.length > maxPages) {
    const last = out.pop();
    const prev = out[out.length - 1];
    const extra = last.sections.filter(s => !isChrome(s)).map(s => ({ ...s, id: last.id + '-' + s.id }));
    prev.sections.push(...extra);
    if (extra.length) prev.title = mergePageTitles(prev.title, last.title);
  }
  return { ...spec, pages: out };
}

/* ---------- 设计令牌：styleRequest → designTokens → 颜色/字号/圆角/密度 ----------
 * 用户说「深色科技风、主色绿色、左侧菜单 240px、紧凑」，这些话不能只留在提示词里：
 * 生成阶段把它翻成 designTokens（或用本地兜底），渲染时逐项落到 HTML 上。
 * 这样「不丢风格要求」在渲染层也能核验：designTokens 与页面颜色可以对账。 */
const DESIGN_PALETTES = {
  green: { light: '#1C6B52', dark: '#2BAE84' },
  blue: { light: '#2F6FEB', dark: '#5B9BFF' },
  purple: { light: '#7A5AF8', dark: '#A48BFF' },
  orange: { light: '#D97706', dark: '#F5A623' },
  red: { light: '#D92D20', dark: '#FF6B5E' },
  cyan: { light: '#0E7490', dark: '#3DD6E8' },
};
const DARK_BASE = { theme: 'dark', bg: '#0F1720', surface: '#17222D', text: '#E6EDF3', muted: '#8FA3B0', line: '#25313D', sidebarBg: '#0B1219' };
const LIGHT_BASE = { theme: 'light', bg: '#F7F8FA', surface: '#FFFFFF', text: '#1F2937', muted: '#5F6B7A', line: '#EAECF0', sidebarBg: '#16222B' };
const DEFAULT_TOKENS = {
  theme: 'light', primary: '#1C6B52', bg: '#F7F8FA', surface: '#FFFFFF',
  text: '#1F2937', muted: '#5F6B7A', line: '#EAECF0', sidebarBg: '#16222B',
  radius: 12, fontSize: 14, density: 'normal', nav: 'left', sidebarWidth: 220, cardCols: 3,
};
function defaultTokens() { return Object.assign({}, DEFAULT_TOKENS); }
function isHex(v) { return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim()); }
function mixHex(a, b, ratio) {
  const pa = [1, 3, 5].map(i => parseInt(String(a).slice(i, i + 2), 16));
  const pb = [1, 3, 5].map(i => parseInt(String(b).slice(i, i + 2), 16));
  return '#' + pa.map((v, i) => Math.round(v + (pb[i] - v) * ratio).toString(16).padStart(2, '0')).join('').toUpperCase();
}
function hexLum(hex) {
  const p = [1, 3, 5].map(i => parseInt(String(hex).slice(i, i + 2), 16) / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
}
function contrastText(hex) { return hexLum(hex) > 0.55 ? '#0B1219' : '#FFFFFF'; }
// 主色色相（需求核验用）：把 #RRGGBB 换到 HSL，判断落在哪个色系
function hueFamily(hex) {
  if (!isHex(hex)) return null;
  const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (d < 0.06) return 'gray';
  let h = 0;
  if (mx === r) h = ((g - b) / d) % 6;
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h >= 75 && h < 170) return 'green';
  if (h >= 170 && h < 200) return 'cyan';
  if (h >= 200 && h < 255) return 'blue';
  if (h >= 255 && h < 310) return 'purple';
  if (h >= 310 || h < 20) return 'red';
  if (h >= 20 && h < 50) return 'orange';
  return 'orange';
}
/* 需求里只有语义（深色/绿色/紧凑/240px）时，本地先翻一版：
 * 模型没给 designTokens 或给的字段缺失时兜底，保证风格要求不丢。 */
function designTokensFromText(text, base) {
  const t = Object.assign(defaultTokens(), base || {});
  const s = String(text || '');
  if (/深色|暗色|暗黑|黑夜|夜间|深黑|black\s*theme|dark\s*theme|黑色背景|暗色系|暗黑风/i.test(s) && !/浅色|亮色|白天/.test(s)) {
    Object.assign(t, DARK_BASE);
  }
  const hue = /绿|青柠|翡翠/.test(s) ? 'green'
    : /紫|星空/.test(s) ? 'purple'
      : /橙|琥珀/.test(s) ? 'orange'
        : /青|蓝绿|湖/.test(s) ? 'cyan'
          : /红|朱/.test(s) ? 'red'
            : /蓝|科技|商务/.test(s) ? 'blue' : null;
  if (hue) t.primary = DESIGN_PALETTES[hue][t.theme === 'dark' ? 'dark' : 'light'];
  if (/紧凑|密集|compact|信息密度高/.test(s)) t.density = 'compact';
  else if (/宽松|留白多|疏朗|loose/.test(s)) t.density = 'loose';
  const sb = /(?:侧边栏|侧栏|左侧|菜单|导航)[^\d]{0,12}(\d{2,3})\s*(?:px|像素)/i.exec(s) || /(\d{2,3})\s*(?:px|像素)[^\d]{0,8}(?:侧边|侧栏|菜单)/i.exec(s);
  if (sb) t.sidebarWidth = Math.min(400, Math.max(160, Number(sb[1])));
  const cols = /(\d)\s*列/.exec(s);
  if (cols) t.cardCols = Math.min(6, Math.max(1, Number(cols[1])));
  if (/顶部导航|顶部菜单|顶栏|横向导航/.test(s)) t.nav = 'top';
  else if (/左侧|侧边栏|侧栏|竖向导航/.test(s)) t.nav = 'left';
  const rd = /圆角[^\d]{0,4}(\d{1,2})\s*(?:px|像素)/.exec(s);
  if (rd) t.radius = Math.min(24, Math.max(2, Number(rd[1])));
  const fs = /(?:字号|字体)[^\d]{0,4}(\d{1,2})\s*(?:px|像素)/.exec(s);
  if (fs) t.fontSize = Math.min(20, Math.max(11, Number(fs[1])));
  return t;
}
/* 派生值：主色上的文字色、浅底、表格/表单/弹窗的中性色，全部由令牌算出来 */
function deriveTokens(raw) {
  const t = Object.assign(defaultTokens(), raw || {});
  if (!isHex(t.primary)) t.primary = DEFAULT_TOKENS.primary;
  if (!isHex(t.bg)) t.bg = t.theme === 'dark' ? DARK_BASE.bg : LIGHT_BASE.bg;
  if (!isHex(t.surface)) t.surface = t.theme === 'dark' ? DARK_BASE.surface : LIGHT_BASE.surface;
  if (!isHex(t.text)) t.text = t.theme === 'dark' ? DARK_BASE.text : LIGHT_BASE.text;
  if (!isHex(t.muted)) t.muted = t.theme === 'dark' ? DARK_BASE.muted : LIGHT_BASE.muted;
  if (!isHex(t.line)) t.line = t.theme === 'dark' ? DARK_BASE.line : LIGHT_BASE.line;
  if (!isHex(t.sidebarBg)) t.sidebarBg = t.theme === 'dark' ? DARK_BASE.sidebarBg : LIGHT_BASE.sidebarBg;
  if (t.theme !== 'dark' && t.theme !== 'light') t.theme = hexLum(t.bg) < 0.35 ? 'dark' : 'light';
  t.primaryText = contrastText(t.primary);
  t.primarySoft = t.theme === 'dark' ? mixHex(t.surface, t.primary, 0.82) : mixHex('#FFFFFF', t.primary, 0.90);
  t.sidebarText = t.theme === 'dark' ? '#B7C4CC' : '#D6E0E6';
  t.sidebarActiveText = t.primaryText;
  t.thBg = t.theme === 'dark' ? mixHex(t.surface, '#0A1118', 0.45) : '#F7F8FA';
  t.rowAlt = t.theme === 'dark' ? mixHex(t.surface, '#0A1118', 0.32) : '#FBFCFD';
  t.pillBg = t.theme === 'dark' ? mixHex(t.surface, t.bg, 0.55) : '#F4F5F7';
  t.metricsBg = t.theme === 'dark' ? mixHex(t.surface, t.bg, 0.40) : '#F7F9FA';
  t.inputBg = t.theme === 'dark' ? mixHex(t.surface, '#0A1118', 0.30) : '#FFFFFF';
  t.inputBorder = t.theme === 'dark' ? t.line : '#D9DEE5';
  t.modalBackdrop = t.theme === 'dark' ? '#0A1118' : '#EEF1F4';
  t.deltaNeg = t.theme === 'dark' ? '#FF6B5E' : '#B42318';
  t.bannerBg = t.theme === 'dark' ? mixHex(t.surface, t.primary, 0.88) : '#F0F6F3';
  t.fontSize = Math.min(20, Math.max(11, Number(t.fontSize) || 14));
  t.radius = Math.min(24, Math.max(2, Number(t.radius) || 12));
  t.sidebarWidth = Math.min(400, Math.max(160, Number(t.sidebarWidth) || 220));
  t.cardCols = Math.min(6, Math.max(1, Number(t.cardCols) || 3));
  if (!['compact', 'normal', 'loose'].includes(t.density)) t.density = 'normal';
  if (t.nav !== 'top') t.nav = 'left';
  return t;
}
/* 规格 → 令牌：designTokens 优先；没有就用 styleRequest 本地翻译；layout 再覆盖布局项 */
function tokensForSpec(spec) {
  let t = defaultTokens();
  // 顺序很关键：先用 styleRequest 做本地推断填底，再用模型明确给的 designTokens 覆盖。
  // 反过来会让「深色科技风」把模型明确写的绿色主色推断成蓝色（覆盖率 r6 绿色主色曾因此不达标）。
  if (spec && spec.styleRequest) t = designTokensFromText(spec.styleRequest, t);
  if (spec && spec.designTokens && typeof spec.designTokens === 'object') {
    t = Object.assign(t, spec.designTokens);
  }
  if (spec && spec.layout && typeof spec.layout === 'object') {
    if (spec.layout.nav === 'top' || spec.layout.nav === 'left') t.nav = spec.layout.nav;
    if (Number(spec.layout.sidebarWidth) > 0) t.sidebarWidth = Number(spec.layout.sidebarWidth);
    if (Number(spec.layout.cardCols) > 0) t.cardCols = Number(spec.layout.cardCols);
    if (isHex(spec.layout.sidebarBg)) t.sidebarBg = spec.layout.sidebarBg;
  }
  return deriveTokens(t);
}
// 分块模式（plan）也走同一套令牌：plan.design 是扁平 tokens
function tokensForPlan(plan) {
  const d = plan && plan.design && typeof plan.design === 'object' ? plan.design : {};
  const styleRequest = d.styleRequest || (plan && plan.styleRequest) || '';
  return tokensForSpec({ designTokens: Object.keys(d).some(k => k !== 'styleRequest') ? d : null, styleRequest, layout: plan && plan.layout });
}
let RENDER_TK = null;
function TK() { return RENDER_TK || deriveTokens(defaultTokens()); }
// 给前端展示的「设计设定」一行：只出用户能看懂、能改的字段
function designRow(spec) {
  const tk = tokensForSpec(spec);
  return {
    theme: tk.theme, primary: tk.primary, bg: tk.bg, surface: tk.surface, text: tk.text,
    radius: tk.radius, fontSize: tk.fontSize, density: tk.density,
    nav: tk.nav, sidebarWidth: tk.sidebarWidth, cardCols: tk.cardCols,
    styleRequest: (spec && spec.styleRequest) || '',
  };
}
// 密度缩放：紧凑/宽松只影响留白，不改字号；有下限，避免压成一条线
function sp(n) {
  const d = TK().density;
  const k = d === 'compact' ? 0.8 : d === 'loose' ? 1.15 : 1;
  return Math.max(2, Math.round(n * k));
}
// 字号相对令牌：14→0，12→-2，24→+10
function fsz(d) { return Math.max(10, Math.min(40, Math.round((TK().fontSize || 14) + d))); }
// 内部控件圆角：块圆角 12 → 按钮 6；用户给 4px 时按钮 3，给 24 时按钮 8（不超过块圆角的一半）
function rk(base) { return Math.max(2, Math.min(Math.round(TK().radius * 0.6), Math.round(TK().radius - (12 - base)))); }

function buildBaseCss(tk) {
  const t = tk || TK();
  const r = t.radius;
  const navActiveFg = hexLum(t.primary || '#2563EB') > 0.55 ? '#0B1220' : '#FFFFFF';
  return [
    'html,body{margin:0;padding:0}',
    'body{width:1440px;min-height:900px;height:auto;overflow-x:hidden;overflow-y:visible;position:relative;background:' + t.bg + ';color:' + t.text + ';font-size:' + t.fontSize + 'px;line-height:1.5;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}',
    '.proto-page{position:absolute;left:0;top:44px;width:1440px;height:900px;background:' + t.bg + '}',
    '.proto-page.single{position:relative;top:0;height:auto}',
    '.proto-page[hidden]{display:none}',
    '.proto-block{position:absolute;overflow:hidden;border-radius:' + r + 'px;background:' + t.surface + ';border:1px solid ' + t.line + '}',
    '.proto-nav{position:relative;left:0;top:0;width:1440px;height:44px;box-sizing:border-box;background:' + t.surface + ';border-bottom:1px solid ' + t.line + ';display:flex;align-items:center;gap:4px;padding:0 18px;z-index:90}',
    '.proto-nav-btn{height:30px;padding:0 14px;border:0;border-radius:' + rk(8) + 'px;background:' + t.surface + ';color:' + t.muted + ';font-size:' + fsz(-1) + 'px;cursor:pointer;font-family:inherit}',
    '.proto-nav-btn.active{background:' + t.primary + ';color:' + navActiveFg + ';font-weight:600}',
  ].join('\n');
}

function wrapSpecBlock(geo, inner) {
  const b = geo.block;
  const t = TK();
  const extra = b.role === 'modal' ? ';background:' + t.modalBackdrop : '';
  return '<div id="' + b.id + '-root" class="proto-block" data-proto-block="' + b.id + '" style="position:absolute;left:' + geo.x + 'px;top:' + geo.y + 'px;width:' + geo.w + 'px;height:' + geo.h + 'px' + extra + '">' + inner + '</div>';
}
function renderFallbackBlock(geo, err) {
  return '<div style="width:100%;height:100%;padding:14px 16px;color:#8A5A44;background:#FEF6F3;font-size:13px;line-height:1.7">' +
    '<div style="font-weight:600;color:#B42318;margin-bottom:4px">「' + escapeHtml(geo.block.title) + '」没有渲染出来</div>' +
    '<div>这个区块的规格不完整，已用占位块顶替，其余区块不受影响。</div>' +
    '<div style="color:#9AA3AD;margin-top:4px">' + escapeHtml(String((err && err.message) || err).slice(0, 100)) + '</div></div>';
}
function renderPageNav(spec, tkOverride) {
  const t = tkOverride || TK();
  return '<div class="proto-nav" style="background:' + t.surface + ';border-bottom:1px solid ' + t.line + '">' + spec.pages.map((p, i) =>
    '<button type="button" class="proto-nav-btn' + (i === 0 ? ' active' : '') + '" data-proto-target="' + p.id + '">' + escapeHtml(p.title) + '</button>'
  ).join('') + '</div>';
}
// 页切换：类名 active 变化正是 import-html 识别「同构可点击视图」的信号，
// 所以多页会自动变成 Axure 多页；识别不到也只是退回单页，不阻断转换。
function renderPageSwitchScript() {
  return '(function(){\n' +
    '  var navs=document.querySelectorAll(".proto-nav-btn");\n' +
    '  var pages=document.querySelectorAll(".proto-page");\n' +
    '  function show(i){\n' +
    '    for(var k=0;k<pages.length;k++){pages[k].hidden=(k!==i);}\n' +
    '    for(var k=0;k<navs.length;k++){navs[k].classList.toggle("active",k===i);}\n' +
    '    for(var k=0;k<pages.length;k++){if(pages[k].hidden)continue;var ds=pages[k].getElementsByTagName("div");\n' +
    '      for(var d=0;d<ds.length;d++){try{var ins=window.echarts&&echarts.getInstanceByDom(ds[d]);if(ins)ins.resize();}catch(e){}}}\n' +
    '  }\n' +
    '  for(var k=0;k<navs.length;k++){(function(k){navs[k].addEventListener("click",function(){show(k);});})(k);}\n' +
    '  show(0);\n' +
    '})();';
}

/* 表格数据补足：模型只给 5–8 行示例，minRows 要多少由程序循环补，首列编号顺延 */
function bumpSerial(v, k) {
  const s = String(v == null ? '' : v);
  const m = /^(.*?)(\d+)$/.exec(s);
  if (!m) return s;
  const width = m[2].length;
  const n = (Number(m[2]) + k) % Math.pow(10, width);
  return m[1] + String(n).padStart(width, '0');
}
function buildTableRows(c) {
  const rows = (c.rows || []).map(r => (Array.isArray(r) ? r.slice() : [r]));
  if (!rows.length) return [];
  const src = rows.slice();
  const need = Math.max(c.minRows || 0, rows.length);
  let i = 0;
  while (rows.length < need) {
    const row = src[i % src.length].slice();
    if (row.length) row[0] = bumpSerial(row[0], rows.length);
    rows.push(row);
    i++;
  }
  return rows;
}
function cellHtml(v, c) {
  const t = TK();
  const text = v == null ? '' : String(v);
  const st = c.statusMap && c.statusMap[text];
  if (st && st.bg) {
    return '<span style="display:inline-block;padding:2px 8px;border-radius:' + rk(4) + 'px;background:' + String(st.bg) + ';color:' + String(st.fg || t.text) + ';font-size:' + fsz(-2) + 'px;line-height:18px">' + escapeHtml(text) + '</span>';
  }
  if (/^(查看|详情|编辑|删除|处理|审核)$/.test(text)) {
    return '<span style="color:' + t.primary + ';font-size:' + fsz(-1) + 'px">' + escapeHtml(text) + '</span>';
  }
  return escapeHtml(text);
}
// 区块标签里这些是布局通用名，不是内容标题，不能当表格/列表标题用
const GENERIC_SECTION_TITLES = new Set(['左侧菜单', '顶部栏', '顶部导航', '页面导航', '导航', '侧栏', '侧栏菜单', '页脚', '底部', '标题栏', '区块', '内容']);
function sectionTitleFor(sec) {
  const t = String((sec && sec.title) || '').trim();
  if (!t || GENERIC_SECTION_TITLES.has(t)) return '';
  if (/^(左侧|顶部|页面|侧边|底部).{0,6}(菜单|栏|导航|区域)$/.test(t)) return '';
  return t;
}
function compTable(c, sec) {
  const t = TK();
  const cols = c.columns;
  const widths = cols.every(col => /%$/.test(String(col.width || '').trim()))
    ? cols.map(col => String(col.width).trim())
    : cols.map(() => (100 / cols.length).toFixed(2) + '%');
  const rows = buildTableRows(c);
  const colgroup = '<colgroup>' + widths.map(w => '<col style="width:' + w + '">').join('') + '</colgroup>';
  const head = '<thead><tr>' + cols.map(col =>
    '<th style="padding:' + sp(11) + 'px 12px;background:' + t.thBg + ';color:' + t.muted + ';font-size:' + fsz(-1) + 'px;font-weight:600;text-align:' + col.align + ';border-bottom:1px solid ' + t.line + '">' + escapeHtml(col.label) + '</th>'
  ).join('') + '</tr></thead>';
  const body = '<tbody>' + rows.map((r, ri) =>
    '<tr style="background:' + (ri % 2 ? t.rowAlt : t.surface) + '">' + r.map((v, ci) => {
      const col = cols[ci] || {};
      return '<td style="padding:' + sp(10) + 'px 12px;font-size:' + fsz(-1) + 'px;color:' + t.text + ';text-align:' + (col.align || 'left') + ';border-bottom:1px solid ' + t.line + ';overflow:hidden;white-space:nowrap;text-overflow:ellipsis">' + cellHtml(v, c) + '</td>';
    }).join('') + '</tr>'
  ).join('') + '</tbody>';
  return '<div style="width:100%;height:100%;padding:' + sp(12) + 'px 16px 0;display:flex;flex-direction:column">' +
    ((c.title || sectionTitleFor(sec)) ? '<div style="font-size:' + fsz(0) + 'px;font-weight:600;color:' + t.text + ';margin-bottom:' + sp(8) + 'px">' + escapeHtml(c.title || sectionTitleFor(sec)) + '</div>' : '') +
    '<div style="flex:1;min-height:0;overflow:hidden"><table style="width:100%;table-layout:fixed;border-collapse:collapse">' + colgroup + head + body + '</table></div>' +
  '</div>';
}

function fieldBox(f, w) {
  const t = TK();
  const width = w ? 'width:' + w + 'px;' : 'flex:1;';
  const base = 'height:32px;' + width + 'border:1px solid ' + t.inputBorder + ';border-radius:' + rk(6) + 'px;background:' + t.inputBg + ';display:flex;align-items:center;padding:0 10px;font-size:' + fsz(-1) + 'px;color:' + t.muted + ';overflow:hidden;white-space:nowrap';
  const arrow = t.theme === 'dark' ? '#8FA3B0' : '#8A8F98';
  if (f.type === 'select') {
    return '<div style="' + base + ';justify-content:space-between">' + escapeHtml(f.options[0] || f.placeholder || '请选择') +
      '<svg width="10" height="6" viewBox="0 0 10 6" style="flex-shrink:0"><path d="M1 1l4 4 4-4" stroke="' + arrow + '" stroke-width="1.5" fill="none"/></svg></div>';
  }
  if (f.type === 'date') {
    return '<div style="' + base + ';justify-content:space-between">' + escapeHtml(f.placeholder || '选择日期') +
      '<svg width="14" height="14" viewBox="0 0 14 14" style="flex-shrink:0"><rect x="1.5" y="2.5" width="11" height="10" rx="1.5" stroke="' + arrow + '" stroke-width="1.2" fill="none"/><path d="M1.5 5.5h11M4.5 1v3M9.5 1v3" stroke="' + arrow + '" stroke-width="1.2"/></svg></div>';
  }
  if (f.type === 'textarea') {
    return '<div style="' + base + ';height:64px;align-items:flex-start;padding-top:8px;white-space:normal">' + escapeHtml(f.placeholder || '') + '</div>';
  }
  return '<div style="' + base + '">' + escapeHtml(f.placeholder || '') + '</div>';
}
function btnHtml(label, kind, extraAttrs) {
  const t = TK();
  const s = kind === 'primary'
    ? 'background:' + t.primary + ';color:' + t.primaryText + ';border:1px solid ' + t.primary
    : 'background:' + t.inputBg + ';color:' + t.muted + ';border:1px solid ' + t.inputBorder;
  return '<div' + (extraAttrs || '') + ' style="height:32px;padding:0 16px;border-radius:' + rk(6) + 'px;font-size:' + fsz(-1) + 'px;display:flex;align-items:center;' + s + '">' + escapeHtml(label) + '</div>';
}
/* ---------- 弹窗交互：把规格里的 modal 区块变成 Axure 可识别的「点击显示 / 关闭隐藏」 ----------
 * 导入器（html-import.mjs:885）只认 DOM 里静态可判定的弹窗：trigger 需 aria-haspopup="dialog"
 * （或 data-modal-open）+ aria-controls 指向弹窗 id，弹窗本体需 role="dialog"/aria-modal 且初始隐藏，
 * 关闭入口需是 button/a/[role=button] 且带 data-close 或文本为 取消/关闭/返回/×。 */
const MODAL_ACTION_RE = /^(新建|新增|添加|创建|发起|编辑|修改|删除|查看|详情|查看详情|打开|导出|导入|设置|配置|发布|审核|处理|提交|保存|登录|注册|邀请|分配|调整|更多|下载|上传)/;
function pageModalTriggers(spec, page) {
  const out = [];
  for (const sec of page.sections || []) {
    if (sec.kind !== 'modal') continue;
    const comp = (sec.components || []).find(c => c.type === 'modal');
    const title = String((comp && comp.title) || sec.title || '弹窗').trim();
    const labels = new Set();
    if (title) labels.add(title);
    for (const ix of spec.interactions || []) {
      if (ix.type !== 'modal') continue;
      const tgts = String(ix.target || '').split(/[\s,，;；]+/).filter(Boolean);
      const hit = !tgts.length || tgts.includes(sec.id) || (comp && comp.id && tgts.includes(comp.id))
        || tgts.some(t => String(sec.id).startsWith(t) || t.startsWith(String(sec.id)));
      if (!hit) continue;
      const desc = String(ix.desc || '');
      let mm; const re = /[「“"'『]([^」”"'』]{1,16})[」”"'』]/g;
      while ((mm = re.exec(desc))) { const v = mm[1].trim(); if (v) labels.add(v); }
    }
    const labelArr = [...labels];
    out.push({
      modalId: sec.id,
      dialogDomId: sec.id + '-root',
      title,
      triggerText: labelArr.find(l => l !== title && MODAL_ACTION_RE.test(l)) || labelArr.find(l => l !== title) || title,
      labels: labelArr,
    });
  }
  return out;
}
function modalLabelScore(label, ml) {
  const s = String(label || '').trim();
  if (!s || s.length < 2) return 0;
  let best = 0;
  for (const l of ml.labels) {
    const x = String(l || '').trim();
    if (!x || x.length < 2) continue;
    if (s === x) best = Math.max(best, 100 + x.length);
    else if (MODAL_ACTION_RE.test(s) && (s.includes(x) || x.includes(s))) best = Math.max(best, 40 + Math.min(s.length, x.length));
    else if (MODAL_ACTION_RE.test(x) && (s.includes(x) || x.includes(s))) best = Math.max(best, 30 + Math.min(s.length, x.length));
  }
  return best;
}
function modalTriggerAttrs(label, ctx) {
  if (!ctx || !Array.isArray(ctx.modalTriggers) || !ctx.modalTriggers.length) return '';
  let best = null, bestScore = 0;
  for (const m of ctx.modalTriggers) {
    const sc = modalLabelScore(label, m);
    if (sc > bestScore) { bestScore = sc; best = m; }
  }
  if (!best) return '';
  return ' role="button" aria-haspopup="dialog" aria-controls="' + escapeHtml(best.dialogDomId) + '"';
}
function collectPageActionLabels(page) {
  const labels = [];
  const push = v => { const s = String(v || '').trim(); if (s) labels.push(s); };
  for (const sec of page.sections || []) {
    if (sec.kind === 'modal') continue;
    for (const c of sec.components || []) {
      if (c.type === 'form') (c.buttons || []).forEach(push);
      else if (c.type === 'button') push(c.label);
    }
  }
  return labels;
}
function compForm(c, ctx, sec) {
  const t = TK();
  const horizontal = sec && sec.kind === 'filter';
  if (horizontal) {
    return '<div style="width:100%;height:100%;display:flex;align-items:center;gap:' + sp(14) + 'px;padding:0 16px">' +
      c.fields.map(f => '<div style="display:flex;align-items:center;gap:8px">' +
        '<div style="font-size:' + fsz(-1) + 'px;color:' + t.muted + ';white-space:nowrap">' + escapeHtml(f.label) + '</div>' +
        fieldBox(f, 160) + '</div>').join('') +
      (c.buttons.length ? '<div style="display:flex;gap:8px;margin-left:auto">' + c.buttons.map((b, i) => btnHtml(b, i === 0 ? 'primary' : 'default', modalTriggerAttrs(b, ctx))).join('') + '</div>' : '') +
    '</div>';
  }
  return '<div style="width:100%;height:100%;padding:' + sp(14) + 'px 18px;display:flex;flex-direction:column;gap:' + sp(10) + 'px;overflow:hidden">' +
    c.fields.map(f => '<div style="display:flex;align-items:center;gap:12px">' +
      '<div style="width:76px;font-size:' + fsz(-1) + 'px;color:' + t.muted + ';text-align:right;flex-shrink:0">' + escapeHtml(f.label) + '</div>' +
      fieldBox(f, 0) + '</div>').join('') +
    (c.buttons.length ? '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:auto">' + c.buttons.map((b, i) => btnHtml(b, i === c.buttons.length - 1 ? 'primary' : 'default', modalTriggerAttrs(b, ctx))).join('') + '</div>' : '') +
  '</div>';
}

function compMetrics(c) {
  const t = TK();
  // 卡片列数来自 designTokens.cardCols：用户说「3 列」就 3 列，不再固定一行塞满
  const cols = Math.min(6, Math.max(1, Number(t.cardCols) || 3));
  const gap = 12;
  return '<div style="width:100%;height:100%;display:flex;flex-wrap:wrap;gap:' + gap + 'px;padding:' + sp(14) + 'px 16px">' + c.items.map(it => {
    const neg = String(it.delta).trim().startsWith('-');
    const w = 'calc((100% - ' + (gap * (cols - 1)) + 'px) / ' + cols + ')';
    return '<div style="width:' + w + ';height:calc(50% - ' + gap / 2 + 'px);min-height:56px;background:' + t.metricsBg + ';border:1px solid ' + t.line + ';border-radius:' + rk(10) + 'px;padding:' + sp(12) + 'px 14px;display:flex;flex-direction:column;justify-content:center">' +
      '<div style="font-size:' + fsz(-2) + 'px;color:' + t.muted + '">' + escapeHtml(it.label) + '</div>' +
      '<div style="font-size:' + fsz(8) + 'px;font-weight:600;color:' + t.text + ';margin-top:4px">' + escapeHtml(it.value) + '</div>' +
      (it.delta ? '<div style="font-size:' + fsz(-2) + 'px;margin-top:2px;color:' + (neg ? t.deltaNeg : t.primary) + '">' + escapeHtml(it.delta) + '</div>' : '') +
    '</div>';
  }).join('') + '</div>';
}
function compCard(c) {
  const t = TK();
  return '<div style="width:100%;height:100%;padding:' + sp(12) + 'px 16px;display:flex;flex-direction:column;justify-content:center">' +
    '<div style="font-size:' + fsz(-1) + 'px;color:' + t.muted + '">' + escapeHtml(c.title) + '</div>' +
    '<div style="font-size:' + fsz(10) + 'px;font-weight:600;color:' + t.text + ';margin-top:4px">' + escapeHtml(c.value) + '</div>' +
    (c.delta ? '<div style="font-size:' + fsz(-2) + 'px;color:' + t.primary + ';margin-top:2px">' + escapeHtml(c.delta) + '</div>' : '') +
    (c.desc ? '<div style="font-size:' + fsz(-2) + 'px;color:' + t.muted + ';margin-top:6px">' + escapeHtml(c.desc) + '</div>' : '') +
    (Array.isArray(c.fields) && c.fields.length ? '<div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">' +
      c.fields.map(f => '<div style="display:flex;align-items:center;gap:8px;font-size:' + fsz(-2) + 'px;color:' + t.text + '">' +
        '<span style="color:' + t.muted + ';flex-shrink:0">' + escapeHtml(f.label) + '</span>' +
        '<span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">' + escapeHtml(f.value || '—') + '</span></div>').join('') +
      '</div>' : '') +
  '</div>';
}
function compChart(c, ctx) {
  const t = TK();
  const id = 'chart-' + ctx.uid();
  ctx.cdn.add(ECHARTS_CDN);
  const color = c.colors.length ? c.colors : [t.primary];
  let option;
  if (c.chart === 'pie') {
    option = {
      animation: false,
      color,
      series: [{
        type: 'pie', radius: '62%', center: ['50%', '54%'],
        label: { fontSize: fsz(-3), color: t.muted },
        data: c.categories.map((name, i) => ({ name, value: (c.series[0] && c.series[0].data[i]) || 0 })),
      }],
    };
  } else {
    option = {
      animation: false,
      color,
      grid: { left: 46, right: 16, top: 18, bottom: 28 },
      xAxis: { type: 'category', data: c.categories, axisLabel: { fontSize: fsz(-3), color: t.muted }, axisLine: { lineStyle: { color: t.inputBorder } }, axisTick: { show: false } },
      yAxis: { type: 'value', axisLabel: { fontSize: fsz(-3), color: t.muted }, splitLine: { lineStyle: { color: t.line } } },
      series: c.series.map(s => ({
        name: s.name, type: c.chart === 'bar' ? 'bar' : 'line', data: s.data,
        smooth: true, symbolSize: 5, barWidth: c.chart === 'bar' ? 18 : undefined,
      })),
    };
  }
  ctx.scripts.push('echarts.init(document.getElementById(' + JSON.stringify(id) + ')).setOption(' + JSON.stringify(option) + ');');
  const legend = c.series.length > 1 ? '<div style="display:flex;gap:14px;margin-top:2px">' + c.series.map((s, i) =>
    '<div style="display:flex;align-items:center;gap:6px;font-size:' + fsz(-2) + 'px;color:' + t.muted + '"><div style="width:8px;height:8px;border-radius:2px;background:' + (c.colors[i] || t.primary) + '"></div>' + escapeHtml(s.name) + '</div>'
  ).join('') + '</div>' : '';
  return '<div style="width:100%;height:100%;padding:' + sp(12) + 'px 16px;display:flex;flex-direction:column">' +
    '<div style="font-size:' + fsz(0) + 'px;font-weight:600;color:' + t.text + '">' + escapeHtml(c.title || '') + '</div>' +
    legend +
    '<div id="' + id + '" style="flex:1;min-height:0;margin-top:4px"></div>' +
  '</div>';
}
function compSidebar(c, ctx) {
  const t = TK();
  const items = c.items;
  // nav=top：侧栏变成一条横向菜单（放在页导航下面），品牌在左、菜单往右排
  if (t.nav === 'top') {
    return '<div style="width:100%;height:100%;background:' + t.sidebarBg + ';display:flex;align-items:center;gap:6px;padding:0 18px">' +
      '<div style="width:22px;height:22px;background:' + t.primary + ';border-radius:' + rk(6) + 'px;margin-right:6px;flex-shrink:0"></div>' +
      '<div style="color:' + t.primaryText + ';font-size:' + fsz(1) + 'px;font-weight:600;margin-right:14px;white-space:nowrap">' + escapeHtml(c.brand || ctx.spec.name || '工作台') + '</div>' +
      items.map(it => '<div style="height:34px;padding:0 14px;display:flex;align-items:center;border-radius:' + rk(6) + 'px;background:' + (it.active ? t.primary : 'transparent') + ';color:' + (it.active ? t.primaryText : t.sidebarText) + ';font-size:' + fsz(-1) + 'px;white-space:nowrap">' + escapeHtml(it.label) + '</div>').join('') +
    '</div>';
  }
  const itemHtml = items.map(it =>
    '<div style="height:' + (t.density === 'compact' ? 36 : 40) + 'px;display:flex;align-items:center;padding:0 18px;margin:2px 10px;border-radius:' + rk(8) + 'px;color:' + (it.active ? t.sidebarActiveText : t.sidebarText) + ';background:' + (it.active ? t.primary : 'transparent') + ';font-size:' + fsz(0) + 'px">' +
      '<div style="width:14px;height:14px;border-radius:4px;background:' + (it.active ? t.primaryText : mixHex(t.sidebarBg, '#FFFFFF', 0.28)) + ';opacity:' + (it.active ? '0.9' : '0.8') + ';margin-right:10px"></div>' +
      escapeHtml(it.label) + '</div>'
  ).join('');
  return '<div style="width:100%;height:100%;background:' + t.sidebarBg + ';display:flex;flex-direction:column;padding:18px 0">' +
    '<div style="height:44px;display:flex;align-items:center;gap:10px;padding:0 18px;margin-bottom:8px">' +
      '<div style="width:28px;height:28px;background:' + t.primary + ';border-radius:' + rk(8) + 'px"></div>' +
      '<div style="color:' + t.primaryText + ';font-size:' + fsz(2) + 'px;font-weight:600">' + escapeHtml(c.brand || ctx.spec.name || '工作台') + '</div>' +
    '</div>' + itemHtml + '</div>';
}
function compTopbar(c, ctx) {
  const t = TK();
  // 模型没给弹窗入口按钮时，在顶栏自动补一个真正可点的入口（导入后是 show 交互的 trigger）
  const extra = (ctx && Array.isArray(ctx.extraTriggers) ? ctx.extraTriggers : []).map(m =>
    '<button type="button" class="proto-modal-trigger" aria-haspopup="dialog" aria-controls="' + escapeHtml(m.dialogDomId) +
    '" style="height:28px;padding:0 12px;border:0;border-radius:' + rk(6) + 'px;background:' + t.primary + ';color:' + t.primaryText +
    ';font-size:' + fsz(-1) + 'px;cursor:pointer;font-family:inherit;white-space:nowrap">' + escapeHtml(m.triggerText) + '</button>'
  ).join('');
  return '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:space-between;padding:0 24px">' +
    '<div style="font-size:' + fsz(4) + 'px;font-weight:600;color:' + t.text + '">' + escapeHtml(c.title || '') + '</div>' +
    '<div style="display:flex;align-items:center;gap:16px;color:' + t.muted + ';font-size:' + fsz(-1) + 'px">' +
      (extra ? '<div style="display:flex;align-items:center;gap:8px">' + extra + '</div>' : '') +
      '<div>消息</div><div>帮助</div>' +
      '<div style="width:1px;height:18px;background:' + t.line + '"></div>' +
      '<div style="display:flex;align-items:center;gap:8px">' +
        '<div style="width:28px;height:28px;background:' + t.primarySoft + ';border-radius:50%;color:' + t.primary + ';display:flex;align-items:center;justify-content:center;font-size:' + fsz(-2) + 'px">' + escapeHtml(String(c.user || '用').slice(0, 1)) + '</div>' +
        '<div>' + escapeHtml(c.user || '') + '</div>' +
      '</div>' +
    '</div></div>';
}
function compNav(c) {
  const t = TK();
  return '<div style="width:100%;height:100%;display:flex;align-items:center;gap:8px;padding:0 16px">' +
    c.items.map(it => '<div style="height:32px;padding:0 16px;display:flex;align-items:center;border-radius:' + rk(8) + 'px;background:' + (it.active ? t.primarySoft : t.pillBg) + ';color:' + (it.active ? t.primary : t.muted) + ';font-size:' + fsz(-1) + 'px">' + escapeHtml(it.label) + '</div>').join('') +
  '</div>';
}
function compTabs(c) {
  const t = TK();
  return '<div style="width:100%;height:100%;display:flex;align-items:flex-end;gap:20px;padding:0 16px">' +
    c.items.map(it => '<div style="height:100%;display:flex;align-items:center;font-size:' + fsz(0) + 'px;color:' + (it.active ? t.primary : t.muted) + ';border-bottom:2px solid ' + (it.active ? t.primary : 'transparent') + '">' + escapeHtml(it.label) + '</div>').join('') +
  '</div>';
}
function compModal(c, ctx) {
  const t = TK();
  return '<div style="width:100%;height:100%;background:' + t.modalBackdrop + ';display:flex;align-items:center;justify-content:center">' +
    '<div data-modal-backdrop="1" style="width:100%;height:100%;position:absolute;left:0;top:0"></div>' +
    '<div style="position:relative;width:520px;background:' + t.surface + ';border:1px solid ' + t.line + ';border-radius:' + rk(10) + 'px;overflow:hidden;box-shadow:0 12px 32px rgba(0,0,0,0.14)">' +
      '<div style="height:52px;display:flex;align-items:center;justify-content:space-between;padding:0 20px;border-bottom:1px solid ' + t.line + '">' +
        '<div style="font-size:' + fsz(2) + 'px;font-weight:600;color:' + t.text + '">' + escapeHtml(c.title || '弹窗') + '</div>' +
        '<button type="button" role="button" data-close="1" aria-label="关闭弹窗" style="width:24px;height:24px;border:0;background:transparent;padding:0;display:flex;align-items:center;justify-content:center;cursor:pointer">' +
        '<svg width="14" height="14" viewBox="0 0 14 14"><path d="M2 2l10 10M12 2L2 12" stroke="' + t.muted + '" stroke-width="1.4"/></svg></button>' +
      '</div>' +
      '<div style="padding:16px 20px;display:flex;flex-direction:column;gap:10px">' + c.fields.map(f =>
        '<div style="display:flex;align-items:center;gap:12px"><div style="width:76px;font-size:' + fsz(-1) + 'px;color:' + t.muted + ';text-align:right;flex-shrink:0">' + escapeHtml(f.label) + '</div>' + fieldBox(f, 0) + '</div>'
      ).join('') + '</div>' +
      '<div style="height:60px;display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:0 20px;border-top:1px solid ' + t.line + '">' +
        c.buttons.map((b, i) => btnHtml(b, i === c.buttons.length - 1 ? 'primary' : 'default',
          /^(取消|关闭|返回)/.test(String(b || '').trim()) ? ' role="button" data-close="1"' : '')).join('') +
      '</div>' +
    '</div></div>';
}
// 列表条目补足：需求写「通知 20 条」时模型常只给 8–12 条示例，按 minItems 循环补，标题带序号
function buildListItems(c) {
  const src = (c.items || []).slice();
  const need = Math.max(c.minItems || 0, src.length);
  const out = src.slice();
  let i = 0;
  while (src.length && out.length < need) {
    const it = { ...src[i % src.length] };
    it.title = (it.title || '') + ' ' + String(out.length + 1);
    out.push(it);
    i++;
  }
  return out;
}
function compList(c, sec) {
  const t = TK();
  const listItems = buildListItems(c);
  return '<div style="width:100%;height:100%;padding:' + sp(12) + 'px 16px;display:flex;flex-direction:column;gap:' + sp(8) + 'px;overflow:hidden">' +
    ((c.title || sectionTitleFor(sec)) ? '<div style="font-size:' + fsz(0) + 'px;font-weight:600;color:' + t.text + '">' + escapeHtml(c.title || sectionTitleFor(sec)) + '</div>' : '') +
    listItems.map(it => '<div style="display:flex;align-items:center;gap:10px;padding:' + sp(8) + 'px 10px;background:' + t.metricsBg + ';border-radius:' + rk(8) + 'px">' +
      '<div style="width:6px;height:6px;border-radius:50%;background:' + t.primary + ';flex-shrink:0"></div>' +
      '<div style="flex:1;min-width:0"><div style="font-size:' + fsz(-1) + 'px;color:' + t.text + ';overflow:hidden;white-space:nowrap;text-overflow:ellipsis">' + escapeHtml(it.title) + '</div>' +
      (it.desc ? '<div style="font-size:' + fsz(-2) + 'px;color:' + t.muted + ';overflow:hidden;white-space:nowrap;text-overflow:ellipsis">' + escapeHtml(it.desc) + '</div>' : '') + '</div>' +
      (it.tag ? '<div style="font-size:' + fsz(-2) + 'px;color:' + t.primary + ';background:' + t.primarySoft + ';border-radius:4px;padding:2px 8px;flex-shrink:0">' + escapeHtml(it.tag) + '</div>' : '') +
    '</div>').join('') + '</div>';
}
function compBanner(c) {
  const t = TK();
  return '<div style="width:100%;height:100%;display:flex;align-items:center;gap:14px;padding:0 20px;background:' + t.bannerBg + '">' +
    '<div style="width:36px;height:36px;border-radius:18px;background:' + t.primary + ';flex-shrink:0"></div>' +
    '<div><div style="font-size:' + fsz(1) + 'px;font-weight:600;color:' + t.text + '">' + escapeHtml(c.title) + '</div>' +
    '<div style="font-size:' + fsz(-1) + 'px;color:' + t.muted + ';margin-top:2px">' + escapeHtml(c.text) + '</div></div></div>';
}
function renderComponent(c, ctx, sec) {
  switch (c.type) {
    case 'sidebar': return compSidebar(c, ctx);
    case 'topbar': return compTopbar(c, ctx);
    case 'nav': return compNav(c);
    case 'tabs': return compTabs(c);
    case 'form': return compForm(c, ctx, sec);
    case 'metrics': return compMetrics(c);
    case 'card': return compCard(c);
    case 'chart': return compChart(c, ctx);
    case 'table': return compTable(c, sec);
    case 'list': return compList(c, sec);
    case 'banner': return compBanner(c);
    case 'button': return '<div style="padding:14px 16px">' + btnHtml(c.label, c.kind, modalTriggerAttrs(c.label, ctx)) + '</div>';
    case 'modal': return compModal(c, ctx);
    default: return '<div style="padding:14px 16px;font-size:13px;color:#1F2937;line-height:1.7">' + escapeHtml(c.text || '') + '</div>';
  }
}

function renderSpecHtml(spec) {
  const tk = tokensForSpec(spec);
  const prevTk = RENDER_TK;
  RENDER_TK = tk;
  try {
    const warnings = [];
    const scripts = [];
    const cdn = new Set();
    // 需求文案先落地再渲染：模型把文案单独列在 copy 里时，必须写进组件才看得见
    const copyRes = applySpecCopy(spec);
    spec = copyRes.spec;
    for (const w of copyRes.warnings) if (!warnings.includes(w)) warnings.push(w);
    const multi = spec.pages.length > 1;
    const pagesHtml = [];
    const modalPages = [];
    let n = 0; // uid 跨页递增：图表/表单控件的 DOM id 不能页内从 1 重来
    for (const page of spec.pages) {
      const blocks = specToBlocks(page, tk);
      // 弹窗不参与流布局：它固定覆盖在页面上、默认隐藏，否则会常显盖住整页
      const modalBlocks = blocks.filter(b => b.role === 'modal');
      const geos = layoutPage({ ...page, blocks: blocks.filter(b => b.role !== 'modal') }, multi, tk);
      // 弹窗入口：优先挂到已有的同名按钮上（btnHtml 渲染时加 aria-haspopup/aria-controls）；
      // 规格里没有入口按钮时，在顶栏（或页首悬浮条）自动补一个可点按钮，保证弹窗真的能打开。
      const modalEntries = modalBlocks.length ? pageModalTriggers(spec, page) : [];
      const pageLabels = collectPageActionLabels(page);
      const extraTriggers = modalEntries.filter(m => !pageLabels.some(l => modalLabelScore(l, m) > 0));
      const hasTopbarComp = page.sections.some(s => (s.components || []).some(c => c.type === 'topbar'));
      const ctx = {
        spec, page, scripts, cdn, warnings, uid: () => (++n), tk,
        modalTriggers: modalEntries,
        extraTriggers: hasTopbarComp ? extraTriggers : [],
      };
      const renderInner = (blockId, title) => {
        const sec = page.sections.find(s => s.id === blockId);
        let inner = '';
        try {
          inner = (sec ? sec.components : []).map(c => renderComponent(c, ctx, sec)).join('\n');
        } catch (e) {
          warnings.push('区块「' + (title || blockId) + '」渲染失败：' + ((e && e.message) || e));
        }
        if (!inner) inner = renderFallbackBlock({ block: { title: title || blockId } }, new Error('规格里没有可渲染的组件'));
        return inner;
      };
      const chunks = geos.map(geo => wrapSpecBlock(geo, renderInner(geo.block.id, geo.block.title)));
      const pageH = Math.max(900, ...geos.map(g => Math.ceil((Number(g.y) || 0) + (Number(g.h) || 0) + 24)));
      const floatingTriggers = !hasTopbarComp && extraTriggers.length
        ? '<div class="proto-modal-trigger-bar" style="position:absolute;right:24px;top:12px;z-index:85;display:flex;gap:8px">' +
          extraTriggers.map(m =>
            '<button type="button" class="proto-modal-trigger" aria-haspopup="dialog" aria-controls="' + escapeHtml(m.dialogDomId) +
            '" style="height:30px;padding:0 12px;border:0;border-radius:' + rk(6) + 'px;background:' + tk.primary + ';color:' + tk.primaryText +
            ';font-size:' + fsz(-1) + 'px;cursor:pointer;font-family:inherit;white-space:nowrap">' + escapeHtml(m.triggerText) + '</button>'
          ).join('') + '</div>'
        : '';
      const modals = modalBlocks.map(b => '<div id="' + b.id + '-root" class="proto-block proto-modal" data-proto-block="' + b.id + '" data-proto-modal="' + b.id +
        '" data-proto-title="' + escapeHtml(b.title) + '" role="dialog" aria-modal="true" aria-label="' + escapeHtml(b.title) +
        '" style="position:fixed;left:0;top:0;width:100%;height:100%;z-index:900;display:none">' + renderInner(b.id, b.title) + '</div>');
      if (modals.length) modalPages.push(modals.length);
      pagesHtml.push({ id: page.id, html: '<section class="proto-page' + (multi ? '' : ' single') + '"' + (pagesHtml.length === 0 ? '' : ' hidden') + ' data-proto-page="' + page.id + '" style="height:' + pageH + 'px">\n' + chunks.concat(floatingTriggers ? [floatingTriggers] : []).concat(modals).join('\n') + '\n</section>' });
    }
    if (modalPages.length) scripts.push(renderModalScript());
    if (multi) scripts.push(renderPageSwitchScript());
    const cdnTags = [...cdn].map(u => '<script src="' + u + '"></script>').join('\n');
    const html = [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head>',
      '<meta charset="utf-8">',
      '<title>' + escapeHtml(spec.name) + '</title>',
      '<style>',
      buildBaseCss(tk),
      '</style>',
      '</head>',
      '<body>',
      multi ? renderPageNav(spec, tk) : '',
      pagesHtml.map(p => p.html).join('\n'),
      cdnTags,
      scripts.length ? '<script>\n' + scripts.join('\n') + '\n</script>' : '',
      '</body>',
      '</html>',
    ].filter(x => x !== '').join('\n');
    const blockCount = pagesHtml.reduce((a, p) => a + (p.html.match(/class="proto-block"/g) || []).length, 0);
    // 极限测试要的数字：最大表格行数、总元件估算（区块 + 块内元素）
    let maxTableRows = 0;
    for (const page of spec.pages) for (const sec of page.sections) for (const c of sec.components) {
      if (c.type === 'table') maxTableRows = Math.max(maxTableRows, Math.max(c.rows.length, c.minRows));
    }
    return { html, warnings, pagesHtml, pageChunks: pagesHtml, tokens: tk, stats: { pages: spec.pages.length, blocks: blockCount, maxTableRows } };
  } finally {
    RENDER_TK = prevTk;
  }
}

/* ============================================================
 * 五步流水线：规划 → 生成内容 → 组装 → 校验 → 修复
 * 每步产物落盘到 OUT/page-<jobId>/，失败只重跑那一步；同一 jobId 可续跑。
 * ============================================================ */
const PIPELINE_TOTAL = 6;

function parseLastJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}
function tryParseJson(text) {
  const s = String(text || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : s;
  try { return JSON.parse(body); } catch (e) { return null; }
}

/* 截断自动续写：把已输出内容作为前缀，让模型「从断点继续」，最多续 3 次 */
async function callAIWithContinuation(cfg, messages, opts, check, label) {
  let acc = '';
  let rounds = 0;
  let msgs = messages;
  for (let round = 0; round <= 3; round++) {
    rounds = round + 1;
    let chunk = '';
    try {
      chunk = await callAI(cfg, msgs, { ...opts, noStretch: true });
    } catch (e) {
      if (!e || !e.truncated) throw e;
      chunk = e.partial || '';
    }
    acc += chunk;
    if (check(acc)) return { text: acc, rounds };
    if (round === 3) break;
    msgs = messages.concat([
      { role: 'assistant', content: acc.slice(-8000) },
      { role: 'user', content: '上面的输出被截断了。请从断点继续输出剩余内容：不要重复已经输出的部分，不要开场白，直接接着写。' },
    ]);
  }
  return { text: acc, rounds, incomplete: true };
}

async function askModelJson(cfg, promptFile, userText, opts = {}) {
  const system = readFileSync(promptFile, 'utf8');
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: userText },
  ];
  let lastErr = '';
  const tries = Math.max(2, num(cfg.maxRetry, 2) + 1);
  for (let attempt = 0; attempt < tries; attempt++) {
    const r = await callAIWithContinuation(cfg, messages, {
      noJson: false, maxTokens: opts.maxTokens || 8192, temperature: opts.temperature == null ? 0.2 : opts.temperature,
      jobId: opts.jobId,
    }, s => !!tryParseJson(s), opts.label || 'json');
    const obj = tryParseJson(r.text);
    if (obj) return obj;
    lastErr = r.incomplete ? '输出被反复截断' : '输出不是合法 JSON';
    messages.push({ role: 'assistant', content: r.text.slice(0, 4000) });
    messages.push({ role: 'user', content: '上次输出不是合法 JSON（' + lastErr + '）。请只输出一个 JSON 对象，不要解释、不要代码块围栏。' });
  }
  throw new Error('模型没有返回可用的 JSON：' + lastErr);
}

/* ============================================================
 * 需求优先：抽取 → 逐条消费 → 覆盖率核验 → 未覆盖回炉
 * 用户原话先变成可逐条验收的清单（proto/req/1）：页面/区块/字段/数据量/风格/
 * 布局/交互/文案各一条。规划必须逐条消费，渲染完再逐条对账；漏了的只回炉
 * 对应部分（修规格），不整页推倒重画。
 * ============================================================ */
const EXTRACT_REQ_MD = () => join(HERE, 'prompt', 'extract-req.md');
const VERIFY_REQ_MD = () => join(HERE, 'prompt', 'verify-req.md');
const REQ_KINDS = ['page', 'section', 'component', 'field', 'data', 'count', 'style', 'layout', 'interaction', 'copy'];
const REQ_METRICS = ['pageCount', 'tableRows', 'tableCount', 'chartCount', 'modalCount', 'sidebarItems', 'tabsCount', 'fieldCount', 'metricsCount', 'listCount', 'listItems', 'navItems', 'formCount', 'buttonCount', 'sectionCount'];
const REQ_DESIGN_PATHS = ['theme', 'primaryHue', 'density', 'radius', 'fontSize', 'nav', 'sidebarWidth', 'cardCols', 'topbar'];
const REQ_STORE = new Map();

function reqFilePath(jobId) { return join(OUT, 'page-' + jobId, '0-requirements.json'); }
function saveReq(jobId, req) {
  REQ_STORE.set(jobId, req);
  try {
    mkdirSync(join(OUT, 'page-' + jobId), { recursive: true });
    writeFileSync(reqFilePath(jobId), JSON.stringify(req, null, 2), 'utf8');
  } catch (e) { /* 落盘失败不影响本次生成，内存里还有 */ }
}
function loadReq(jobId) {
  if (!jobId) return null;
  if (REQ_STORE.has(jobId)) return REQ_STORE.get(jobId);
  try {
    const p = reqFilePath(jobId);
    if (existsSync(p)) {
      const r = parseLastJson(readFileSync(p, 'utf8'));
      if (r && Array.isArray(r.items)) { REQ_STORE.set(jobId, r); return r; }
    }
  } catch (e) { /* 读不到就当没有 */ }
  return null;
}

// 单条验收方式归一化：只收五种可判定类型，判不了的条目直接丢弃（宁少不假）
function normalizeReqCheck(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const type = ['text', 'copy', 'count', 'design', 'interaction'].includes(String(c.type)) ? String(c.type) : '';
  if (!type) return null;
  if (type === 'text' || type === 'copy') {
    const atoms = (Array.isArray(c.atoms) ? c.atoms : [c.atoms])
      .filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()).slice(0, 4);
    if (!atoms.length) return null;
    return { type, atoms };
  }
  if (type === 'count') {
    const metric = REQ_METRICS.includes(String(c.metric)) ? String(c.metric) : '';
    const min = Math.round(num(c.min, 0));
    if (!metric || min < 1) return null;
    return { type, metric, min: Math.min(500, min) };
  }
  if (type === 'design') {
    const path = REQ_DESIGN_PATHS.includes(String(c.path)) ? String(c.path) : '';
    if (!path || c.value == null || c.value === '') return null;
    const out = { type, path, value: c.value };
    const tol = num(c.tol, 0);
    if (tol > 0) out.tol = tol;
    return out;
  }
  const value = ['modal', 'collapse', 'tab', 'switch', 'filter'].includes(String(c.value)) ? String(c.value) : '';
  if (!value) return null;
  return { type, value };
}

function normalizeReqDesign(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const out = {
    styleRequest: String(d.styleRequest || '').slice(0, 400),
    theme: ['light', 'dark'].includes(String(d.theme)) ? String(d.theme) : 'light',
    primaryHue: ['green', 'blue', 'purple', 'orange', 'red', 'cyan', 'gray'].includes(String(d.primaryHue)) ? String(d.primaryHue) : 'green',
    density: ['compact', 'normal', 'loose'].includes(String(d.density)) ? String(d.density) : 'normal',
    radius: ['small', 'normal', 'large'].includes(String(d.radius)) ? String(d.radius) : 'normal',
    fontSize: Math.min(20, Math.max(11, Math.round(num(d.fontSize, 14)))),
    nav: d.nav === 'top' ? 'top' : 'left',
    sidebarWidth: Math.min(400, Math.max(160, Math.round(num(d.sidebarWidth, 220)))),
    cardCols: Math.min(6, Math.max(1, Math.round(num(d.cardCols, 3)))),
    topbar: d.topbar === true,
  };
  return out;
}

// 需求清单归一化：id 重编（r1…）、kind/check 白名单、pageCount 夹区间；
// 抽取模型偶尔多给字段/坏字段，坏条目丢弃而不是让整份清单失败。
function normalizeReq(raw, userPrompt) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const seen = new Set();
  const items = [];
  for (const it of (Array.isArray(r.items) ? r.items : [])) {
    if (!it || typeof it !== 'object') continue;
    const kind = REQ_KINDS.includes(String(it.kind)) ? String(it.kind) : 'component';
    const text = String(it.text || '').trim().slice(0, 60);
    // 「通知列表 20 条」说的是条目数不是列表个数：listCount 大数一律改判 listItems，避免覆盖率算错
    if (it.check && String(it.check.type) === 'count' && String(it.check.metric) === 'listCount' && num(it.check.min, 0) > 3) {
      it.check = { ...it.check, metric: 'listItems' };
    }
    if (!text) continue;
    const check = normalizeReqCheck(it.check);
    if (!check) continue;
    let id = 'r' + (items.length + 1);
    while (seen.has(id)) id += 'x';
    seen.add(id);
    items.push({ id, kind, text, check });
  }
  const pc = r.pageCount && typeof r.pageCount === 'object' ? r.pageCount : {};
  return {
    language: 'proto/req/1',
    goal: String(r.goal || userPrompt || '').slice(0, 80),
    name: String(r.name || '').slice(0, 20),
    pageCount: { min: Math.min(12, Math.max(1, Math.round(num(pc.min, 1)))), exact: pc.exact === true },
    design: normalizeReqDesign(r.design),
    items,
  };
}

async function extractRequirements(cfg, userPrompt, jobId) {
  const t0 = Date.now();
  const raw = await askModelJson(cfg, EXTRACT_REQ_MD(), userPrompt, { maxTokens: 4096, temperature: 0.1, label: 'req', jobId });
  const req = normalizeReq(raw, userPrompt);
  req.jobId = jobId;
  req.ms = Date.now() - t0;
  if (!req.items.length) throw new Error('需求清单是空的（抽取模型没拆出可验收条目）');
  saveReq(jobId, req);
  return req;
}

// 需求清单注入规划：一行设计设定 + 逐条带判定方式，模型照着填，不靠猜
function reqBriefText(req) {
  if (!req) return '';
  const lines = ['【需求清单（proto/req/1）——逐条消费，一条都不能丢】'];
  lines.push('总目标：' + (req.goal || ''));
  lines.push('页数下限：' + req.pageCount.min + (req.pageCount.exact ? '（要精确）' : '（只许多不许少）'));
  if (req.design.styleRequest) lines.push('风格原话：' + req.design.styleRequest);
  lines.push('设计设定：' + JSON.stringify(req.design));
  for (const it of req.items) lines.push('- ' + it.id + ' [' + it.kind + '] ' + it.text + ' → ' + JSON.stringify(it.check));
  lines.push('生成前先对照本清单：每个 page 条目单独成页；每个 count 的 min 写进对应组件（tableRows→表格 minRows，listItems→列表 minItems，chartCount→图表个数，metricsCount→指标卡个数，fieldCount→表单字段数）；风格/布局落到 designTokens/layout；交互落到 interactions；文案落到 copy 与组件；页面数 ≥ ' + req.pageCount.min + '。');
  return lines.join('\n\n');
}

function normText(s) { return String(s == null ? '' : s).replace(/\s+/g, '').toLowerCase(); }

function htmlTextOf(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}
/* 需求文案落地：spec.copy 是模型单独列出的「指定文案」，渲染器必须把它写进目标组件，
 * 否则文案只活在规格里、页面看不见——覆盖率会误判成 100%。落点按 where 的头部匹配
 * section.id / component.id / page.id；匹配不到记 warning，交给覆盖率核验暴露。 */
function applySpecCopy(spec) {
  const warnings = [];
  const copy = Array.isArray(spec.copy) ? spec.copy : [];
  if (!copy.length) return { spec, warnings };
  let out;
  try { out = JSON.parse(JSON.stringify(spec)); } catch (e) { return { spec, warnings: ['规格拷贝失败，文案未应用'] }; }
  const byId = (id) => {
    for (const p of out.pages) {
      if (p.id === id) return { obj: p, kind: 'page' };
      for (const sec of p.sections) {
        if (sec.id === id) return { obj: sec, kind: 'section', page: p };
        for (const c of sec.components) if (c.id === id) return { obj: c, kind: 'comp', sec };
      }
    }
    return null;
  };
  for (const cp of copy) {
    const where = String(cp.where || '').trim();
    const text = String(cp.text || '');
    if (!where || !text) continue;
    const mm = /^([^.]+)(?:\.(.+))?$/.exec(where);
    if (!mm) { warnings.push('文案「' + text + '」落点「' + where + '」无法解析，已跳过'); continue; }
    let hit = byId(mm[1]);
    if (!hit) { warnings.push('文案「' + text + '」落点「' + where + '」在规格里找不到，已跳过'); continue; }
    const slot = String(mm[2] || '').toLowerCase();
    // 若命中的是 section 且该 section 只有一个组件，视同命中那个组件
    const targetSec = hit.kind === 'section' ? hit.obj : (hit.kind === 'comp' ? null : null);
    const comp = hit.kind === 'comp' ? hit.obj : (targetSec && targetSec.components && targetSec.components.length === 1 ? targetSec.components[0] : null);
    const isButtonSlot = /button|按钮/.test(slot);
    if (isButtonSlot) {
      const buttons = comp && Array.isArray(comp.buttons) ? comp.buttons : (targetSec && Array.isArray(targetSec.buttons) ? targetSec.buttons : null);
      if (buttons && buttons.length) {
        const idx = Math.min(Number((slot.match(/\d+/) || [0])[0]) || 0, buttons.length - 1);
        if (typeof buttons[idx] === 'string') buttons[idx] = text;
        else if (buttons[idx] && typeof buttons[idx] === 'object') buttons[idx].label = text;
        continue;
      }
      warnings.push('文案「' + text + '」要落到「' + where + '」的按钮，但该处没有按钮');
      continue;
    }
    if (hit.kind === 'page') { hit.obj.title = text; continue; }
    if (!slot || slot === 'title' || slot.includes('title') || slot.includes('标题')) {
      // 页面渲染用的是「组件」title，section.title 只是布局标签；两边都写才不会出现
      // 「规格里有标题、页面上没有」的空标题块
      if (hit.kind === 'section') {
        hit.obj.title = text;
        for (const c of (hit.obj.components || [])) if (c && typeof c.title === 'string') c.title = text;
        continue;
      }
      if (comp) { comp.title = text; continue; }
    }
    if (slot.includes('label') || slot.includes('字段') || slot.includes('placeholder')) {
      const fields = comp && Array.isArray(comp.fields) ? comp.fields : null;
      if (fields && fields.length) {
        const idx = Math.min(Number((slot.match(/\d+/) || [0])[0]) || 0, fields.length - 1);
        fields[idx].label = text;
        continue;
      }
    }
    if (typeof hit.obj.text === 'string') { hit.obj.text = text; continue; }
    if (comp && typeof comp.text === 'string') { comp.text = text; continue; }
    warnings.push('文案「' + text + '」落点「' + where + '」不是可写文本槽，已跳过');
  }
  return { spec: out, warnings };
}
// 弹窗交互（预览态）：触发器同时带 aria-haspopup="dialog" + aria-controls，和 html-import.mjs
// 的静态识别口径一致，所以预览能点、导入 Axure 后也会变成真正的 show/hide 交互（不是静态覆盖层）。
function renderModalScript() {
  return '(function(){\n' +
    '  var modals=document.querySelectorAll("[data-proto-modal]");\n' +
    '  function hide(m){if(m){m.style.display="none";}}\n' +
    '  function openTarget(id){\n' +
    '    var m=id?document.getElementById(id):null;\n' +
    '    if(m&&m.getAttribute("data-proto-modal")!==null){m.style.display="flex";return true;}\n' +
    '    return false;\n' +
    '  }\n' +
    '  document.addEventListener("click",function(e){\n' +
    '    var t=e.target;if(!t||!t.closest)return;\n' +
    '    var inModal=t.closest("[data-proto-modal]");\n' +
    '    if(inModal){\n' +
    '      var txt=(t.textContent||"").trim();var tag=t.tagName?t.tagName.toLowerCase():"";\n' +
    '      if(t.closest("[data-close]")||t.closest("[data-modal-backdrop]")||txt==="取消"||txt==="关闭"||txt==="关闭弹窗"||txt==="返回"||tag==="svg"||t.closest("svg")||t===inModal)hide(inModal);\n' +
    '      return;\n' +
    '    }\n' +
    '    var trg=t.closest("[aria-haspopup=dialog],[data-modal-open]");\n' +
    '    if(trg){\n' +
    '      var ctl=trg.getAttribute("aria-controls")||trg.getAttribute("data-modal-open")||"";\n' +
    '      var ids=ctl.split(/\\s+/).filter(Boolean);\n' +
    '      for(var k=0;k<ids.length;k++){if(openTarget(ids[k]))return;}\n' +
    '      if(modals.length===1){modals[0].style.display="flex";return;}\n' +
    '    }\n' +
    '    var btn=t.closest("button,a,[role=button]")||t;\n' +
    '    var s=(btn.textContent||"").trim();if(!s)return;\n' +
    '    for(var i=0;i<modals.length;i++){\n' +
    '      var ti=(modals[i].getAttribute("data-proto-title")||"").trim();\n' +
    '      if(ti&&(s===ti||s.indexOf(ti)>=0||(s.length>=2&&ti.indexOf(s)>=0))){modals[i].style.display="flex";return;}\n' +
    '    }\n' +
    '  });\n' +
    '})();';
}
// 规格里所有字符串值都算「页面上应该能看见」：标题/标签/文案/表格数据/图表分类都在里面
function specTextOf(spec) {
  const parts = [];
  const walk = v => {
    if (typeof v === 'string') { if (v.trim()) parts.push(v); }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(spec && spec.pages);
  return parts.join(' ');
}

/* 覆盖率指标：能数、能比对的全部由代码算，模型只补判「文字/位置」这种规则判不了的 */
function measureSpec(spec, html) {
  const tk = tokensForSpec(spec);
  const metrics = {
    pageCount: spec.pages.length, sectionCount: 0, tableRows: 0, tableCount: 0, chartCount: 0,
    modalCount: 0, tabsCount: 0, listCount: 0, sidebarItems: 0, navItems: 0, fieldCount: 0,
    metricsCount: 0, formCount: 0, buttonCount: 0, listItems: 0,
  };
  for (const page of spec.pages) {
    let secN = 0;
    for (const sec of page.sections) {
      if (!/^(sidebar|topbar|nav|tabs)$/.test(sec.kind)) secN++;
      for (const c of sec.components) {
        switch (c.type) {
          case 'table': metrics.tableCount++; metrics.tableRows = Math.max(metrics.tableRows, Math.max(c.rows.length, c.minRows)); break;
          case 'chart': metrics.chartCount++; break;
          case 'modal': metrics.modalCount++; break;
          case 'tabs': metrics.tabsCount += c.items.length; break;
          case 'list': metrics.listCount++; metrics.listItems = Math.max(metrics.listItems, Math.max(c.items.length, c.minItems || 0)); break;
          case 'sidebar': metrics.sidebarItems = Math.max(metrics.sidebarItems, c.items.length); break;
          case 'nav': metrics.navItems = Math.max(metrics.navItems, c.items.length); break;
          case 'metrics': metrics.metricsCount = Math.max(metrics.metricsCount, c.items.length); break;
          case 'form': metrics.formCount++; metrics.fieldCount = Math.max(metrics.fieldCount, c.fields.length); metrics.buttonCount += c.buttons.length; break;
          default: break;
        }
      }
    }
    metrics.sectionCount = Math.max(metrics.sectionCount, secN);
  }
  const ixs = new Set((spec.interactions || []).map(x => x.type));
  if (metrics.modalCount > 0) ixs.add('modal');
  if (metrics.tabsCount > 0) ixs.add('tab');
  if (spec.pages.length > 1) ixs.add('switch');
  if (spec.pages.some(p => p.sections.some(s => s.kind === 'filter'))) ixs.add('filter');
  const hasTopbar = !!(spec.layout && spec.layout.topbar === true) || spec.pages.some(p => p.sections.some(s => s.kind === 'topbar'));
  // 文本类需求只能用「页面实际文字」判定：混入规格字段会让没落地的文案也判成覆盖（覆盖率虚高）
  const htmlText = htmlTextOf(html);
  const text = htmlText || specTextOf(spec);
  const hasModalMarkup = /data-proto-modal/.test(String(html || ''));
  return { metrics, tokens: tk, ixs, hasTopbar, hasModalMarkup, pages: spec.pages.length, text, norm: normText(text) };
}

function designCovered(c, m) {
  const tk = m.tokens;
  const radiusMap = { small: 8, normal: 12, large: 18 };
  switch (c.path) {
    case 'theme': {
      const ok = tk.theme === String(c.value);
      return { covered: ok, where: 'theme=' + tk.theme, reason: ok ? '' : '主题是 ' + tk.theme + '，要求 ' + c.value };
    }
    case 'primaryHue': {
      const fam = hueFamily(tk.primary);
      const ok = fam === String(c.value);
      return { covered: ok, where: '主色 ' + tk.primary + '（' + fam + '）', reason: ok ? '' : '主色是 ' + fam + ' 系，要求 ' + c.value };
    }
    case 'density': {
      const ok = tk.density === String(c.value);
      return { covered: ok, where: 'density=' + tk.density, reason: ok ? '' : '密度是 ' + tk.density + '，要求 ' + c.value };
    }
    case 'radius': {
      const named = radiusMap[String(c.value)];
      const want = named != null ? named : Number(c.value);
      const tol = num(c.tol, 0) || (named != null ? 6 : 2);
      const ok = Number.isFinite(want) && Math.abs(tk.radius - want) <= tol;
      return { covered: ok, where: 'radius=' + tk.radius, reason: ok ? '' : '圆角 ' + tk.radius + 'px，要求 ' + c.value };
    }
    case 'fontSize': {
      const tol = num(c.tol, 0) || 2;
      const ok = Math.abs(tk.fontSize - Number(c.value)) <= tol;
      return { covered: ok, where: 'fontSize=' + tk.fontSize, reason: ok ? '' : '字号 ' + tk.fontSize + 'px，要求 ' + c.value };
    }
    case 'nav': {
      const ok = tk.nav === String(c.value);
      return { covered: ok, where: 'nav=' + tk.nav, reason: ok ? '' : '导航位置是 ' + tk.nav + '，要求 ' + c.value };
    }
    case 'sidebarWidth': {
      const tol = num(c.tol, 0) || 12;
      const ok = Math.abs(tk.sidebarWidth - Number(c.value)) <= tol;
      return { covered: ok, where: 'sidebarWidth=' + tk.sidebarWidth, reason: ok ? '' : '侧栏宽 ' + tk.sidebarWidth + 'px，要求 ' + c.value };
    }
    case 'cardCols': {
      const ok = tk.cardCols === Number(c.value);
      return { covered: ok, where: 'cardCols=' + tk.cardCols, reason: ok ? '' : '卡片 ' + tk.cardCols + ' 列，要求 ' + c.value };
    }
    case 'topbar': {
      const ok = m.hasTopbar === !!c.value;
      return { covered: ok, where: 'topbar=' + m.hasTopbar, reason: ok ? '' : (m.hasTopbar ? '有顶栏，要求没有' : '没有顶栏，要求有') };
    }
    default:
      return { covered: false, reason: '未知设计项 ' + c.path };
  }
}

function evalCheck(item, m) {
  const c = item.check || {};
  if (c.type === 'text' || c.type === 'copy') {
    const hit = c.atoms.filter(a => m.norm.includes(normText(a)));
    const ok = c.type === 'text' ? hit.length > 0 : hit.length === c.atoms.length;
    const lost = c.atoms.filter(a => !hit.includes(a));
    return { covered: ok, where: hit.join(' / '), reason: ok ? '' : '页面文字里找不到「' + lost.join('」「') + '」' };
  }
  if (c.type === 'count') {
    const got = Number(m.metrics[c.metric] || 0);
    const ok = got >= c.min;
    return { covered: ok, where: c.metric + '=' + got, reason: ok ? '' : (c.metric + ' 只有 ' + got + '，要求 ≥ ' + c.min) };
  }
  if (c.type === 'design') return designCovered(c, m);
  if (c.type === 'interaction') {
    // 弹窗这类交互不能只看规格里写了：页面上要有真正的弹窗结构（隐藏层也算），否则不算落地
    const ok = m.ixs.has(c.value) && (c.value !== 'modal' || m.hasModalMarkup === true);
    return { covered: ok, where: 'interactions=' + [...m.ixs].join(','), reason: ok ? '' : '没有对应交互（' + c.value + '）' };
  }
  return { covered: false, reason: '未知判定方式' };
}

// 采信模型自评的条件：where 必须能在页面文字里找到具体中文位置，
// 否则「我觉得有」会虚高覆盖率——宁可不采信。
function evidenceOk(where, norm) {
  const w = String(where || '');
  const frags = w.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  if (!frags.length) return false;
  const n = normText(norm);
  return frags.some(f => n.includes(normText(f)));
}

async function verifyCoverageByModel(cfg, req, missing, spec, m, jobId) {
  const system = readFileSync(VERIFY_REQ_MD(), 'utf8');
  const specBrief = JSON.stringify({
    pages: spec.pages.map(p => ({
      title: p.title,
      sections: p.sections.map(s => ({
        kind: s.kind, title: s.title,
        components: s.components.map(c => ({
          type: c.type, title: c.title || '', label: c.label || '',
          items: (c.items || []).length, fields: (c.fields || []).length, buttons: c.buttons || [],
          rows: (c.rows || []).length, columns: (c.columns || []).map(x => x.label).slice(0, 8),
        })),
      })),
    })),
    designTokens: m.tokens,
    interactions: [...m.ixs],
    metrics: m.metrics,
  });
  const content = [
    '需求清单里这些条目规则没找到，请核对：',
    JSON.stringify(missing.map(x => ({ id: x.id, text: x.text, check: x.check }))),
    '页面规格摘要：' + specBrief,
    '页面可见文字（可能截断）：' + m.text.slice(0, 6000),
    '逐条输出 covered 与 where（where 写页面上具体的中文位置，找不到就写空并判 false）。',
  ].join('\n\n');
  const r = await callAIWithContinuation(cfg, [
    { role: 'system', content: system },
    { role: 'user', content },
  ], { maxTokens: 2048, temperature: 0.1, jobId }, s => !!tryParseJson(s), 'verify');
  const obj = tryParseJson(r.text) || {};
  const out = {};
  for (const x of (Array.isArray(obj.results) ? obj.results : [])) {
    if (x && x.id) out[String(x.id)] = { covered: !!x.covered, where: String(x.where || '') };
  }
  return out;
}

async function checkCoverage(cfg, req, spec, html, jobId, opts = {}) {
  const m = measureSpec(spec, html);
  // htmlOnly：单次生成模式只有 HTML 文本，数量/设计/交互类需求在该模式下无法核验，
  // 标记 skipped 而不是报缺失（否则单次模式覆盖率永远是错的，反而掩盖真正的文案丢失）。
  const rows = (req.items || []).map(it => {
    if (opts.htmlOnly && (it.check.type === 'design' || it.check.type === 'count' || it.check.type === 'interaction')) {
      return { id: it.id, kind: it.kind, text: it.text, check: it.check, covered: null, skipped: true, where: '单次模式不核验', reason: '单次模式无法核验数量/设计/交互', by: 'rule' };
    }
    const r = evalCheck(it, m);
    return { id: it.id, kind: it.kind, text: it.text, check: it.check, covered: !!r.covered, where: r.where || '', reason: r.reason || '', by: 'rule' };
  });
  const miss = rows.filter(r => r.covered === false);
  if (miss.length && opts.model !== false && cfg.aiReqVerifyModel !== false) {
    try {
      const mr = await verifyCoverageByModel(cfg, req, miss, spec, m, jobId);
      for (const row of miss) {
        const x = mr[row.id];
        // 模型说「有」不算数：文案类还要 atoms 全部能在页面文字里找到；
        // 否则「规格摘要里有、页面上没有」会被自评放过（实测表格标题就是这么漏的）
        const atoms = (row.check && row.check.atoms) || [];
        const atomsOk = !atoms.length || atoms.every(a => m.text.includes(a));
        if (x && x.covered && evidenceOk(x.where, m.norm) && atomsOk) {
          row.covered = true;
          row.by = 'model';
          row.where = x.where;
          row.reason = '';
        }
      }
    } catch (e) { /* 自评失败不阻断：规则判定为准，缺的照样报出来 */ }
  }
  const judged = rows.filter(r => r.covered !== null);
  const covered = judged.filter(r => r.covered).length;
  const expectedPages = (req.pageCount && req.pageCount.min) || 1;
  // 页数下限单独置顶：抽到 page items 的清单不一定有 pageCount，req.pageCount 是总闸门；
  // 有 page items 时缺页也会表现为「页面条目未覆盖」，但页数闸门更直接，所以两条都留。
  if (!opts.htmlOnly && spec.pages.length < expectedPages && !rows.some(r => r.id === 'r-pagecount')) {
    rows.push({ id: 'r-pagecount', kind: 'count', text: '页面数 ≥ ' + expectedPages, check: { type: 'count', metric: 'pageCount', min: expectedPages }, covered: false, where: 'pages=' + spec.pages.length, reason: '页数只有 ' + spec.pages.length + '，要求 ≥ ' + expectedPages, by: 'rule' });
  }
  const allJudged = rows.filter(r => r.covered !== null);
  const ok = allJudged.every(r => r.covered);
  const report = {
    ok,
    total: allJudged.length,
    covered: allJudged.filter(r => r.covered).length,
    ratio: allJudged.length ? Math.round((allJudged.filter(r => r.covered).length / allJudged.length) * 1000) / 10 : 100,
    missing: rows.filter(r => r.covered === false),
    skipped: rows.filter(r => r.covered === null).length,
    rows,
    design: req.design || null,
    tokens: m.tokens,
    pages: spec.pages.length,
    expectedPages,
  };
  if (jobId) {
    try { writeFileSync(join(OUT, 'page-' + jobId, '4-coverage.json'), JSON.stringify(report, null, 2), 'utf8'); } catch (e) { /* 落盘失败不影响结果 */ }
  }
  return report;
}

async function repairCoverage(cfg, spec, coverage, req, userPrompt, jobId) {
  const system = readFileSync(SPEC_MD(), 'utf8');
  const content = [
    '原始需求：' + userPrompt,
    reqBriefText(req),
    '当前规格（完整 JSON）：' + JSON.stringify(spec),
    '渲染后逐条核验，下面这些需求没有覆盖（必须补上，一条都不能丢）：',
    (coverage.missing || []).map(x => '- ' + x.id + ' [' + x.kind + '] ' + x.text + '（判定：' + JSON.stringify(x.check) + '；' + (x.reason || '') + '）').join('\n'),
    '落点要求（文案/字段类缺失必须写进组件文字，否则渲染后照样判缺失）：',
    '- 文案/字段：写进对应组件的 title、label、desc 或 fields[].label（卡片字段用 fields），表格列名用 columns[].label；',
    '- 指定文案：同时加到 copy[]（where 写组件 id 或 section id，如 "card-customer.fields"）；',
    '- 数量类：写进组件的 minRows/minItems/items 个数；',
    coverage.pages < coverage.expectedPages ? '页面数 ' + coverage.pages + ' 少于要求的 ' + coverage.expectedPages + ' 页，必须补页。' : '',
    '只输出修正后的完整规格 JSON（proto/spec/1）：保留已覆盖的内容，补齐缺失项；designTokens/layout/interactions/copy 同步补齐，不许为了省事删页面或删区块。不要解释。',
  ].filter(Boolean).join('\n\n');
  const r = await callAIWithContinuation(cfg, [
    { role: 'system', content: system },
    { role: 'user', content },
  ], { maxTokens: 8192, temperature: 0.2, jobId }, s => !!tryParseJson(s), 'repair-req');
  const obj = tryParseJson(r.text);
  if (!obj) throw new Error('需求回炉没有返回合法规格 JSON');
  return normalizeSpec(obj, userPrompt);
}

/* 兜底补入：回炉 3 轮仍没落位的文案/字段，不能就这么丢。
 * 优先落到目标页的卡片字段/列表条目（最接近原意的位置），实在没有落点才加一个文字块；
 * 每条都记进 warnings，报告里能查到「哪几条是兜底补的」。 */
function applyReqFallback(spec, coverage) {
  const missing = (coverage.missing || []).filter(x => x.check && (x.check.type === 'text' || x.check.type === 'copy'));
  if (!missing.length) return { spec, added: 0 };
  let out;
  try { out = JSON.parse(JSON.stringify(spec)); } catch (e) { return { spec, added: 0 }; }
  const atomsOf = (x) => (x.check.atoms || []).slice();
  let added = 0;
  for (const x of missing) {
    const atoms = atomsOf(x);
    if (!atoms.length) continue;
    const joined = atoms.join(' / ');
    // 目标页：用二字片段（bigram）重合度挑最像的页；都比不上才落第一页
    // （只按完整词匹配会把「订单状态筛选标签」当整体，永远匹配不到「订单管理」页）
    const text = String(x.text || '');
    const grams = [];
    for (let i = 0; i < text.length - 1; i++) { const g = text.slice(i, i + 2); if (/[\u4e00-\u9fa5]{2}/.test(g)) grams.push(g); }
    let page = out.pages[0], best = 0;
    for (const p of out.pages) {
      const hay = p.title + ' ' + p.sections.map(s => (s.title || '') + ' ' + (s.components || []).map(c => (c.title || '') + (c.label || '')).join(' ')).join(' ');
      const score = grams.reduce((a, g) => a + (hay.includes(g) ? 1 : 0), 0);
      if (score > best) { best = score; page = p; }
    }
    // 页签类缺失（状态筛选标签等）：优先补成该页 tabs 的页签，比在页面底部加一行文字更像原设计
    const tabs = page.sections.flatMap(s => (s.components || [])).find(c => c && c.type === 'tabs');
    if (tabs && /标签|页签|Tab|筛选/.test(text)) {
      if (!Array.isArray(tabs.items)) tabs.items = [];
      for (const a of atoms) {
        if (!tabs.items.some(it => it && it.label === a) && tabs.items.length < 8) tabs.items.push({ label: a, active: false });
      }
      added++;
      continue;
    }
    const card = page.sections.flatMap(s => (s.components || [])).find(c => c && c.type === 'card');
    const list = page.sections.flatMap(s => (s.components || [])).find(c => c && c.type === 'list');
    const isField = /字段|卡片/.test(String(x.text || ''));
    if (card && isField) {
      if (!Array.isArray(card.fields)) card.fields = [];
      for (const a of atoms) {
        if (!card.fields.some(f => f && f.label === a)) card.fields.push({ label: a, value: '' });
      }
      added++;
      continue;
    }
    if (list && /列表|通知|记录|条目/.test(String(x.text || ''))) {
      if (!Array.isArray(list.items)) list.items = [];
      for (const a of atoms) {
        if (!list.items.some(it => it && it.title === a)) list.items.push({ title: a, desc: '', tag: '' });
      }
      added++;
      continue;
    }
    // 最后落点：该页加一个文字块（同一页只加一块，多条文案合并）
    let slot = page.sections.find(s => s.id === 'req-fallback-text');
    if (!slot) {
      slot = { id: 'req-fallback-text', kind: 'text', title: '需求补充', span: 'full', h: 72, components: [{ type: 'text', id: 'req-fallback-text-c', text: joined }] };
      page.sections.push(slot);
    } else {
      slot.components[0].text = (slot.components[0].text ? slot.components[0].text + ' / ' : '') + joined;
    }
    added++;
  }
  return { spec: out, added };
}

/* 结构校验：收尾、块数、必要标签 */
function checkPrototypeHtml(html, expectedBlocks) {
  const problems = [];
  const s = String(html || '');
  if (!/<\/html>\s*$/i.test(s.trim())) problems.push('HTML 没有以 </html> 收尾');
  if (!/<body[\s>]/i.test(s)) problems.push('缺少 <body>');
  if (!/<head[\s>]/i.test(s)) problems.push('缺少 <head>');
  const blocks = (s.match(/class="proto-block"/g) || []).length;
  if (expectedBlocks != null && blocks !== expectedBlocks) problems.push('区块数不对：规划 ' + expectedBlocks + ' 块，实际 ' + blocks + ' 块');
  const nodes = (s.match(/<(?:div|span|td|th|p|h[1-6]|input|select|button)\b/gi) || []).length;
  return { ok: problems.length === 0, problems, blocks, nodes };
}

/* 视觉指标：用 scripts/visual-metrics.py 把源 HTML 按 1440×900 截图，与 Axure 渲染图逐块比。
 * 没装 python/PIL/Chrome 时返回 { ok:false, error }，上层只记 soft 提示，不阻断生成。 */
// Windows 上没有随包 headless chrome（转换用外壳 Chromium），视觉指标脚本自己找浏览器时
// 只认 CHROME_BIN 和 PATH；这里按常见安装位置找系统 Chrome / 自带 Edge，用 CHROME_BIN 喂给它。
function winVisualChrome() {
  if (!IS_WIN) return '';
  const pf = process.env.PROGRAMFILES || '';
  const pf86 = process.env['PROGRAMFILES(X86)'] || '';
  const local = process.env.LOCALAPPDATA || '';
  const cands = [
    process.env.CHROME_PATH,
    process.env.CHROME_BIN,
    pf && join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    pf86 && join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    pf86 && join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    pf && join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  return cands.find((p) => p && existsSync(p)) || '';
}
async function measureVisualDiff(cfg, htmlPath, previewPath) {
  try {
    if (!htmlPath || !previewPath || !existsSync(htmlPath) || !existsSync(previewPath)) {
      return { ok: false, error: '缺少源页或预览图' };
    }
    const py = effectivePython(cfg);
    const winChrome = winVisualChrome();
    const r = await run(py, [
      join(HERE, 'scripts', 'visual-metrics.py'),
      '--source-html', htmlPath,
      '--preview', previewPath,
      '--viewport', '1440x900',
    ], { env: { ...pythonEnv(cfg), ...(winChrome ? { CHROME_BIN: winChrome } : {}) }, timeout: 180000 });
    const j = parseLastJson(r.out);
    if (!j || !j.ok) return { ok: false, error: (j && j.error) || (r.err || r.out || '').slice(-200) || '脚本没有输出' };
    return { ok: true, mean: j.visual && j.visual.mean, blocks: j.visual && j.visual.blocks, blockOrder: j.visual && j.visual.blockOrder, align: j.align };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/* 视觉定位（不改评分口径：总分仍由 measureVisualDiff 算）：
 * 逐页拿同一把尺子量，找出差异最高页，并在页内按 3×3 分区定位到差异最高的分区，
 * 再按 spec 的排版几何把该分区映射到最接近的区块（标题/角色），报告里就能说清楚「哪页哪块」。 */
const VIS_GRID_NAMES = ['左上', '中上', '右上', '左中', '中中', '右中', '左下', '中下', '右下'];
function locateWorstVisualBlock(spec, page, pageIndex, mean, blocks, blockOrder, multi, tk) {
  if (!Array.isArray(blocks) || !blocks.length) return null;
  let bi = 0;
  for (let k = 1; k < blocks.length; k++) if (Number(blocks[k]) > Number(blocks[bi])) bi = k;
  const value = Number(blocks[bi]);
  if (!Number.isFinite(value)) return null;
  const order = Array.isArray(blockOrder) && blockOrder.length === blocks.length ? blockOrder : VIS_GRID_NAMES;
  let section = null;
  try {
    const pbs = specToBlocks(page).filter(b => b.role !== 'modal');
    const geos = layoutPage({ ...page, blocks: pbs }, multi, tk);
    const gx = bi % 3, gy = Math.floor(bi / 3);
    const cx = gx * (1440 / 3), cy = gy * (900 / 3), cw = 1440 / 3, ch = 900 / 3;
    let best = null, bestArea = 0;
    for (const g of geos) {
      const ox = Math.max(0, Math.min(cx + cw, g.x + g.w) - Math.max(cx, g.x));
      const oy = Math.max(0, Math.min(cy + ch, g.y + g.h) - Math.max(cy, g.y));
      const area = ox * oy;
      if (area > bestArea) { bestArea = area; best = g; }
    }
    if (best) section = { id: best.block.id, title: best.block.title || best.block.id, role: best.block.role || '' };
  } catch (e) { /* 映射失败只给分区，不影响主流程 */ }
  return {
    page: pageIndex + 1, pageId: page.id, pageTitle: page.title,
    pageMean: Number.isFinite(mean) ? mean : null,
    gridIndex: bi + 1, grid: order[bi] || VIS_GRID_NAMES[bi] || ('分区 ' + (bi + 1)),
    value: Math.round(value * 10) / 10,
    section,
  };
}
async function measureVisualLocalization(cfg, spec, rendered, pubPath, previewPath, overallVis, multi) {
  try {
    if (!previewPath || !existsSync(previewPath)) return { ok: false, error: '没有预览图，无法定位' };
    const previewDir = dirname(previewPath);
    const tk = rendered.tokens;
    const pages = [];
    for (let i = 0; i < spec.pages.length; i++) {
      const page = spec.pages[i];
      let vis = overallVis;
      if (multi) {
        const png = join(previewDir, 'page_' + (i + 1) + '.png');
        if (!existsSync(png)) {
          pages.push({ page: i + 1, id: page.id, title: page.title, ok: false, error: '缺少 page_' + (i + 1) + '.png' });
          continue;
        }
        // 源页截图：把整页 HTML 的初始页切到第 i 页（只改预览态初始页，不改页面内容）
        let htmlForPage = rendered.html;
        if (htmlForPage.includes('  show(0);')) htmlForPage = htmlForPage.split('  show(0);').join('  show(' + i + ');');
        else htmlForPage = htmlForPage.replace(/show\(0\)\s*;/, 'show(' + i + ');');
        const p = join(previewDir, 'visual-page-' + (i + 1) + '.html');
        writeFileSync(p, htmlForPage, 'utf8');
        vis = await measureVisualDiff(cfg, p, png);
      }
      const ok = !!(vis && vis.ok && Number.isFinite(vis.mean));
      const row = { page: i + 1, id: page.id, title: page.title, ok, mean: ok ? vis.mean : null };
      if (!ok) row.error = (vis && vis.error) || '视觉指标没算出来';
      if (ok) row.worstBlock = locateWorstVisualBlock(spec, page, i, vis.mean, vis.blocks, vis.blockOrder, multi, tk);
      pages.push(row);
    }
    const okPages = pages.filter(p => p.ok);
    if (!okPages.length) return { ok: false, error: '逐页视觉指标都没算出来', pages };
    const worstPageRow = okPages.reduce((a, b) => (b.mean > a.mean ? b : a));
    let worstBlock = null;
    for (const p of okPages) {
      if (!p.worstBlock) continue;
      if (!worstBlock || p.worstBlock.value > worstBlock.value) worstBlock = p.worstBlock;
    }
    return {
      ok: true,
      pages,
      worstPage: { page: worstPageRow.page, id: worstPageRow.id, title: worstPageRow.title, mean: worstPageRow.mean, worstBlock: worstPageRow.worstBlock || null },
      worstBlock,
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/* 产物校验：Axure 官方程序集加载 + 官方 HTML 编译 + 结构零问题 */
async function verifyRpFile(rpPath, opts = {}) {
  if (!rpPath || !existsSync(rpPath)) return { ok: false, accepted: false, problems: ['没有生成 .rp 文件'], blocking: ['没有生成 .rp 文件'], soft: [] };
  const blocking = [];
  const soft = [];
  const nc = await run(process.execPath, [join(VENDOR, 'scripts', 'native-check.mjs'), rpPath, '--compile', '--json'], { timeout: 180000 });
  const native = parseLastJson(nc.out);
  const nst = native && native.status;
  let accepted = nst === 'accepted';
  if (nst === 'unavailable' || nst === 'unsupported' || nst === 'skipped') {
    // 目标版本是 Axure 9（或本机没装对应程序集）时编译桥不可用：
    // 退回「加载级」校验，这不算失败，但要在响应里说清楚——别让用户以为编译级过了。
    const nc2 = await run(process.execPath, [join(VENDOR, 'scripts', 'native-check.mjs'), rpPath, '--json'], { timeout: 120000 });
    const n2 = parseLastJson(nc2.out);
    accepted = !!(n2 && n2.status === 'accepted');
    if (accepted) {
      soft.push('编译级跳过：本机没有 RP' + (native && native.version ? native.version : '？') + ' 的编译桥（' + nst + '），已通过加载级校验');
    } else if (n2 && (n2.status === 'unavailable' || n2.status === 'unsupported' || n2.status === 'skipped')) {
      // 本机连对应版本的 Axure 都没装：原生加载级也跑不了，这时只做结构校验，
      // 但必须明说「没做原生校验」，不能假装通过——报告与前端都会看到这条软提示。
      soft.push('原生校验跳过：本机没有 RP' + (native && native.version ? native.version : '？') + ' 程序集（' + nst + '/' + n2.status + '），只做了结构校验');
    } else {
      blocking.push('加载级校验：' + (n2 ? n2.status : ('校验脚本无输出：' + (nc2.err || nc2.out || '').slice(-200))));
    }
  } else if (!accepted) {
    blocking.push('v11 编译：' + (native ? nst : ('校验脚本失败：' + (nc.err || nc.out || '').slice(-200))));
  }
  const rr = await run(process.execPath, [join(VENDOR, 'scripts', 'rp-read.mjs'), rpPath, '--json'], { timeout: 120000 });
  const read = parseLastJson(rr.out);
  const rpProblems = (read && Array.isArray(read.problems)) ? read.problems : [];
  for (const p of rpProblems.slice(0, 10)) blocking.push('结构：' + (p && p.message ? p.message : JSON.stringify(p)));
  // 第四道关：视觉指标（源页截图 vs Axure 渲染，mean 越低越好）。算不出来只记 soft，不判失败。
  const visual = opts.visual || null;
  if (visual && visual.ok && Number.isFinite(visual.mean)) {
    if (visual.mean > 12) soft.push('视觉差异 ' + visual.mean + '%（阈值 12%）：源页与 Axure 渲染差距偏大，建议减少渐变/阴影/自定义字体');
  } else if (visual && visual.error) {
    soft.push('视觉指标没算出来：' + String(visual.error).slice(0, 120));
  }
  return { ok: blocking.length === 0, accepted, problems: [...blocking, ...soft], blocking, soft, native, read, visual };
}

function locateFailedComponents(spec, problems) {
  const text = (problems || []).join('\n');
  const hits = [];
  for (const page of spec.pages) {
    for (const sec of page.sections) {
      if (text.includes(sec.id)) hits.push({ page: page.id, section: sec.id });
      for (const c of sec.components) {
        if (text.includes(c.id)) hits.push({ page: page.id, section: sec.id, component: c.id });
      }
    }
  }
  return hits;
}

async function repairSpec(cfg, spec, problems, targets, userPrompt, jobId, req) {
  const system = readFileSync(SPEC_MD(), 'utf8');
  const content = [
    '原始需求：' + userPrompt,
    ...(req ? [reqBriefText(req), '修转换问题时不许删需求清单里的任何条目；确实要删数据请保留区块与字段，只改导致转换失败的属性。'] : []),
    '当前规格：' + JSON.stringify(spec),
    '渲染后转换/编译没通过，问题：\n' + problems.slice(0, 6).join('\n'),
    targets.length ? '优先检查这些区块/组件：' + JSON.stringify(targets) : '请整体检查规格，修掉会导致转换失败的地方。',
    '只输出修正后的完整规格 JSON（proto/spec/1），其它内容保持不变，不要解释。',
  ].join('\n\n');
  const r = await callAIWithContinuation(cfg, [
    { role: 'system', content: system },
    { role: 'user', content },
  ], { maxTokens: 8192, temperature: 0.2, jobId }, s => !!tryParseJson(s), 'repair');
  const obj = tryParseJson(r.text);
  if (!obj) throw new Error('修复轮没有返回合法规格 JSON');
  return normalizeSpec(obj, userPrompt);
}

/* 主路径：需求优先 → 规格渲染 → 覆盖率核验 → 校验闭环（含断点续跑）
 * 步骤 1 抽取需求、2 规划、3 渲染、4 组装、5 覆盖率核验（含回炉）、6 转换校验与修复。 */
async function generateBySpec(cfg, userPrompt, hooks = {}) {
  // 测试钩子：强制规格失败，验证「回退到分块时需求清单与覆盖率不丢」
  if (process.env.PROTO_FORCE_SPEC_FAIL === '1') throw new Error('强制规格渲染失败（PROTO_FORCE_SPEC_FAIL=1）');
  const jobId = hooks.jobId || randomUUID().slice(0, 8);
  const dir = join(OUT, 'page-' + jobId);
  mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const warnings = [];
  const repairs = [];
  const reqRepairs = [];
  const timings = {};
  const prog = (step, detail) => { if (hooks.jobId) jobPipe(hooks.jobId, step, PIPELINE_TOTAL, detail); };
  const maxRepair = Math.max(0, Math.min(3, num(cfg.aiSpecRepairRounds, 2)));
  const maxReqRepair = Math.max(0, Math.min(4, num(cfg.aiReqRepairRounds, 3)));

  /* ── 1. 需求清单：用户原话 → 可逐条验收的清单（生成前就有验收依据） ── */
  let req = hooks.req || loadReq(jobId);
  if (!req && cfg.aiReqFirst !== false) {
    prog(1, '抽取需求清单');
    try {
      req = await extractRequirements(cfg, userPrompt, jobId);
      const stat = Object.entries(req.items.reduce((a, x) => { a[x.kind] = (a[x.kind] || 0) + 1; return a; }, {})).map(([k, v]) => k + '×' + v).join(' ');
      warnings.push('需求清单 ' + req.items.length + ' 条（' + stat + '），页数下限 ' + req.pageCount.min);
    } catch (e) {
      warnings.push('需求抽取失败（' + ((e && e.message) || e) + '）：本次按原始需求直接规划，无法逐条核验覆盖率');
    }
  } else if (req) {
    prog(1, '复用需求清单（' + req.items.length + ' 条）');
  } else {
    prog(1, '跳过需求清单（aiReqFirst 关闭）');
  }
  const planUserText = req ? userPrompt + '\n\n' + reqBriefText(req) : userPrompt;

  /* ── 2. 规划：只出规格 JSON，逐条消费需求清单 ── */
  prog(2, '规划页面、区块与组件');
  const planFile = join(dir, '1-plan.json');
  const promptFile = join(dir, '1-prompt.txt');
  const promptKey = userPrompt.slice(0, 500);
  // 续跑只认同一份需求：需求改了还套用旧规格，会生成与用户当前输入不符的页面。
  const samePrompt = existsSync(promptFile) && readFileSync(promptFile, 'utf8') === promptKey;
  if (!existsSync(promptFile)) writeFileSync(promptFile, promptKey, 'utf8');
  let spec = null;
  if (hooks.resume && samePrompt && existsSync(planFile)) {
    const j = parseLastJson(readFileSync(planFile, 'utf8'));
    spec = j && Array.isArray(j.pages) ? j : null;
    if (spec) warnings.push('已复用上次的规格（中断续跑），跳过规划调用');
  }
  if (!spec) {
    const raw = await askModelJson(cfg, SPEC_MD(), planUserText, { maxTokens: 8192, temperature: 0.2, label: 'plan', jobId });
    spec = normalizeSpec(raw, userPrompt);
  }
  // 用户在前端改过设计设定：只覆盖令牌与布局，不动页面/区块/数据
  if (hooks.designOverrides && typeof hooks.designOverrides === 'object') {
    const ov = hooks.designOverrides;
    spec = normalizeSpec({
      ...spec,
      designTokens: { ...(spec.designTokens || {}), ...(ov.designTokens || {}) },
      layout: { ...(spec.layout || {}), ...(ov.layout || {}) },
    }, userPrompt);
  }
  // 区块语义：用户明确「每页 N 个内容区块」时，模型常少给；缺就重试一次补齐，并记录 warn。
  // 这一步放在拆页之前，否则一页拆成两页后每页区块数变少会被误判。
  const sem = await enforceSpecSectionSemantics(cfg, spec, userPrompt, req, jobId, warnings);
  spec = sem.spec;
  const sectionSemantics = {
    expected: sem.expected || expectedSectionsPerPage(userPrompt, req) || 0,
    attempted: !!sem.attempted,
    counts: sem.counts || specSectionCounts(spec),
    shortfalls: sem.shortfalls || [],
  };
  const pagesBefore = spec.pages.length;
  spec = splitOversizedPages(spec);
  if (spec.pages.length > pagesBefore) {
    warnings.push('一页装不下，已自动拆成 ' + spec.pages.length + ' 页（' + spec.pages.map(p => p.title).join(' / ') + '）');
  }
  if (req && spec.pages.length < req.pageCount.min) {
    warnings.push('页数 ' + spec.pages.length + ' 少于要求 ' + req.pageCount.min + '，覆盖率核验后会回炉补页');
  }
  writeFileSync(planFile, JSON.stringify(spec, null, 2), 'utf8');

  /* ── 3. 生成内容：本地渲染，逐页落盘 ── */
  const tRender = Date.now();
  prog(3, '渲染 ' + spec.pages.length + ' 个页面的区块');
  let rendered = renderSpecHtml(spec);
  const persistRender = () => {
    for (const pg of rendered.pageChunks) writeFileSync(join(dir, '2-' + pg.id + '.html'), pg.html, 'utf8');
    writeFileSync(join(dir, '2-render.html'), rendered.html, 'utf8');
  };
  persistRender();
  // 分段计时：模型规划 vs 本地渲染 vs 校验转换（详情里要让人看懂「这几十秒花在哪」）
  const msPlan = tRender - t0;
  const msRender = Date.now() - tRender;

  /* ── 4. 组装 ── */
  prog(4, '组装整页 HTML');
  const htmlPath = join(dir, '3-assemble.html');
  writeFileSync(htmlPath, rendered.html, 'utf8');
  // 同时在 OUT 根放一份：前端「原网页」预览与历史记录按 basename 在根目录找文件，
  // 只写子目录会让预览 404（任务列表能点开、左栏却是 {"error":"没有这个页面"}）。
  const pubPath = join(OUT, 'spec-' + jobId + '.html');
  writeFileSync(pubPath, rendered.html, 'utf8');
  let structural = checkPrototypeHtml(rendered.html, rendered.stats.blocks);
  if (!structural.ok) warnings.push('结构校验：' + structural.problems.join('；'));

  /* ── 5. 覆盖率核验：逐条对账，缺失只回炉对应部分 ── */
  let coverage = null;
  let msCoverage = 0;
  if (req) {
    const tCov = Date.now();
    prog(5, '逐条核验需求覆盖率（' + req.items.length + ' 条）');
    coverage = await checkCoverage(cfg, req, spec, rendered.html, jobId);
    let rounds = 0;
    while (!coverage.ok && rounds < maxReqRepair) {
      rounds++;
      const first = coverage.missing[0] || { text: '页数不足' };
      prog(5, '补齐缺失需求（' + rounds + '/' + maxReqRepair + '）：' + first.text);
      try {
        const pagesBeforeRepair = spec.pages.length;
        spec = await repairCoverage(cfg, spec, coverage, req, userPrompt, jobId);
        spec = splitOversizedPages(spec);
        if (spec.pages.length > pagesBeforeRepair) {
          const tip = '补齐后一页装不下，已再拆成 ' + spec.pages.length + ' 页（' + spec.pages.map(p => p.title).join(' / ') + '）';
          if (!warnings.includes(tip)) warnings.push(tip);
        }
        rendered = renderSpecHtml(spec);
        writeFileSync(planFile, JSON.stringify(spec, null, 2), 'utf8');
        persistRender();
        writeFileSync(htmlPath, rendered.html, 'utf8');
        writeFileSync(pubPath, rendered.html, 'utf8');
        structural = checkPrototypeHtml(rendered.html, rendered.stats.blocks);
        coverage = await checkCoverage(cfg, req, spec, rendered.html, jobId);
        reqRepairs.push({ round: rounds, missing: coverage.missing.length, ok: coverage.ok, missingText: coverage.missing.map(x => x.id + ' ' + x.text).slice(0, 6) });
        writeFileSync(join(dir, '5-req-repair-' + rounds + '.json'), JSON.stringify({ round: rounds, coverage }, null, 2), 'utf8');
      } catch (e) {
        reqRepairs.push({ round: rounds, error: (e && e.message) || String(e) });
        break;
      }
    }
    // 回炉仍没落位的文案/字段：兜底补进页面（不静默丢），补完再核验一次
    if (!coverage.ok) {
      const fb = applyReqFallback(spec, coverage);
      if (fb.added > 0) {
        spec = splitOversizedPages(fb.spec);
        rendered = renderSpecHtml(spec);
        writeFileSync(planFile, JSON.stringify(spec, null, 2), 'utf8');
        persistRender();
        writeFileSync(htmlPath, rendered.html, 'utf8');
        writeFileSync(pubPath, rendered.html, 'utf8');
        structural = checkPrototypeHtml(rendered.html, rendered.stats.blocks);
        coverage = await checkCoverage(cfg, req, spec, rendered.html, jobId, { model: false });
        warnings.push('回炉后仍有 ' + fb.added + ' 条文案没落到组件，已兜底补入页面（优先卡片字段/列表条目，其次页面底部文字块）');
      }
    }
    msCoverage = Date.now() - tCov;
    if (!coverage.ok) {
      warnings.push('需求覆盖率 ' + coverage.ratio + '%（' + coverage.covered + '/' + coverage.total + '），未覆盖：' + coverage.missing.map(x => x.id + ' ' + x.text).slice(0, 6).join('；'));
    }
    if (spec.pages.length < coverage.expectedPages) {
      warnings.push('页数 ' + spec.pages.length + ' 少于要求 ' + coverage.expectedPages + '（已回炉 ' + reqRepairs.length + ' 次仍未补齐）');
    }
  } else {
    prog(5, '跳过覆盖率核验（没有需求清单）');
  }

  /* ── 6. 校验：结构 → 转换 → 编译 ── */
  let built = null;
  let verify = null;
  if (!hooks.noConvert) {
    prog(6, '校验结构与 Axure 转换');
    const attemptBuild = async () => {
      const b = await buildRpFromHtmlPage(rendered.html, spec.name, hooks.jobId, hooks.rpVersion);
      // 视觉指标是第四道关：拿源 HTML 截图与 Axure 渲染图比，差异过大记 soft 提示（不阻断，
      // 因为 AI 生成的页面本来就允许有差异；阻断会让「差一点但能用」的产物直接丢失）。
      const vis = await measureVisualDiff(cfg, pubPath, b.previewPath);
      const v = await verifyRpFile(b.rpPath, { visual: vis });
      return { built: b, verify: v };
    };
    try {
      const r = await attemptBuild();
      built = r.built; verify = r.verify;
    } catch (e) {
      verify = { ok: false, accepted: false, problems: ['转换失败：' + ((e && e.message) || e)] };
    }

    /* 修复：只回炉失败的区块/组件，最多 2 轮；修的时候不许丢需求清单 */
    let round = 0;
    while (!verify.ok && round < maxRepair) {
      round++;
      prog(6, '校验没通过，修正规格（' + round + '/' + maxRepair + ' 轮）');
      const targets = locateFailedComponents(spec, verify.blocking || verify.problems);
      try {
        spec = await repairSpec(cfg, spec, verify.blocking || verify.problems, targets, userPrompt, jobId, req);
        rendered = renderSpecHtml(spec);
        writeFileSync(planFile, JSON.stringify(spec, null, 2), 'utf8');
        persistRender();
        writeFileSync(htmlPath, rendered.html, 'utf8');
        writeFileSync(pubPath, rendered.html, 'utf8');
        const r = await attemptBuild();
        built = r.built; verify = r.verify;
        repairs.push({ round, targets, problems: (verify.blocking || verify.problems).slice(0, 6), soft: verify.soft || [] });
        writeFileSync(join(dir, '5-repair-' + round + '.json'), JSON.stringify({ round, targets, problems: verify.problems, ok: verify.ok }, null, 2), 'utf8');
      } catch (e) {
        repairs.push({ round, error: (e && e.message) || String(e) });
        break;
      }
    }
    if (!verify.ok) {
      throw new Error('规格渲染的页面没通过校验：' + (verify.blocking || verify.problems).slice(0, 3).join('；'));
    }
    // 视觉定位：总分口径不变，额外在报告里定位「差异最高页 / 分区」，并按排版几何映射到区块
    if (verify.visual && verify.visual.ok && built && built.previewPath) {
      try {
        const loc = await measureVisualLocalization(cfg, spec, rendered, pubPath, built.previewPath, verify.visual, spec.pages.length > 1);
        if (loc && loc.ok) {
          verify.visual.localization = loc;
          writeFileSync(join(dir, '6-visual.json'), JSON.stringify({
            overall: { ok: true, mean: verify.visual.mean, blocks: verify.visual.blocks, blockOrder: verify.visual.blockOrder || VIS_GRID_NAMES },
            localization: loc,
          }, null, 2), 'utf8');
          if (Number(verify.visual.mean) > 12) {
            const wp = loc.worstPage, wb = loc.worstBlock;
            warnings.push('视觉差异定位：最高第 ' + wp.page + ' 页「' + wp.title + '」' + (wp.mean != null ? ' ' + wp.mean + '%' : '') +
              (wb ? '；区块差异最高在第 ' + wb.page + ' 页' + (wb.section ? '「' + wb.section.title + '」' : '') + '（' + wb.grid + '，' + wb.value + '%）' : ''));
          }
        } else if (loc) {
          verify.visual.localization = loc;
        }
      } catch (e) {
        verify.visual.localization = { ok: false, error: (e && e.message) || String(e) };
      }
    }
    if (verify.soft && verify.soft.length) warnings.push(...verify.soft);
    // 转换修复可能删区块/改文案：再按规则量一次覆盖率，掉了就明说（不再回炉，避免来回拉锯）
    if (req && repairs.length) {
      const after = await checkCoverage(cfg, req, spec, rendered.html, jobId, { model: false });
      if (!after.ok) {
        warnings.push('转换修复后需求覆盖率降到 ' + after.ratio + '%：' + after.missing.map(x => x.id + ' ' + x.text).slice(0, 4).join('；'));
        coverage = after;
      }
    }
    timings.build = Date.now() - t0;
  }

  const usage = usageOf(jobId);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    jobId, prompt: userPrompt.slice(0, 200), mode: 'spec', ok: !verify ? null : verify.ok,
    pages: spec.pages.length, blocks: rendered.stats.blocks, repairs: repairs.length,
    reqRepairs: reqRepairs.length, coverage: coverage ? { ok: coverage.ok, ratio: coverage.ratio, covered: coverage.covered, total: coverage.total } : null,
    visual: verify && verify.visual ? verify.visual : null,
    usage, ms: Date.now() - t0, at: new Date().toISOString(),
  }, null, 2), 'utf8');

  return {
    jobId, htmlPath: pubPath, specPath: planFile, html: rendered.html, spec,
    built, verify, repairs, reqRepairs, req, coverage, warnings, chunked: false, mode: 'spec',
    visual: verify && verify.visual ? verify.visual : null,
    sectionSemantics,
    stats: {
      ...rendered.stats, lines: rendered.html.split('\n').length, chars: rendered.html.length, usage,
      ms: Date.now() - t0, msPlan, msRender, msCoverage, msVerify: Math.max(0, Date.now() - t0 - msPlan - msRender - msCoverage),
    },
  };
}

/* ============================================================
 * 回退路径：分块 HTML（规划 → 逐块画 → 组装）
 * 规格生成失败、或组件库覆盖不到时使用；每块独立调用，截断可续写。
 * ============================================================ */
const ROLE_DEFAULTS = {
  sidebar: { h: 900, span: 'full' }, topbar: { h: 56, span: 'full' },
  nav: { h: 44, span: 'full' }, tabs: { h: 44, span: 'full' },
  filter: { h: 88, span: 'full' }, metrics: { h: 112, span: 'full' },
  chart: { h: 260, span: 'half' }, table: { h: 340, span: 'full' },
  form: { h: 320, span: 'half' }, list: { h: 300, span: 'full' },
  text: { h: 80, span: 'full' }, banner: { h: 120, span: 'full' },
  modal: { h: 420, span: 'full' }, footer: { h: 48, span: 'full' },
  other: { h: 200, span: 'full' },
};
function normalizePlan(raw, userPrompt) {
  const plan = raw && typeof raw === 'object' ? raw : {};
  const pagesIn = Array.isArray(plan.pages) ? plan.pages : [];
  const pages = [];
  const usedPages = new Set();
  for (let i = 0; i < pagesIn.length && pages.length < 6; i++) {
    const p = pagesIn[i];
    if (!p || typeof p !== 'object') continue;
    let pid = safeId(p.id, 'page-' + (i + 1));
    while (usedPages.has(pid)) pid += '-2';
    usedPages.add(pid);
    const usedBlocks = new Set();
    const blocks = [];
    const bs = Array.isArray(p.blocks) ? p.blocks : [];
    for (let j = 0; j < bs.length && blocks.length < 16; j++) {
      const b = bs[j];
      if (!b || typeof b !== 'object') continue;
      const role = ROLE_DEFAULTS[String(b.role)] ? String(b.role) : 'other';
      let bid = safeId(b.id, role + '-' + (j + 1));
      while (usedBlocks.has(bid)) bid += '-2';
      usedBlocks.add(bid);
      blocks.push({
        id: bid, role, title: String(b.title || role).slice(0, 20),
        trigger: role === 'modal' ? String(b.trigger || '').trim().slice(0, 40) : '',
        elements: (Array.isArray(b.elements) ? b.elements : []).map(x => String(x)).slice(0, 20),
        span: b.span === 'half' ? 'half' : ROLE_DEFAULTS[role].span,
        h: Math.max(60, Math.min(2400, num(b.h, ROLE_DEFAULTS[role].h))),
      });
    }
    if (!blocks.length) continue;
    pages.push({
      id: pid, title: String(p.title || pid).slice(0, 30),
      nav: (Array.isArray(p.nav) ? p.nav : []).map(x => String(x)).slice(0, 6),
      blocks,
    });
  }
  if (!pages.length) throw new Error('规划里没有可用页面');
  return {
    language: 'proto/plan/1',
    name: String(plan.name || userPrompt || '原型').slice(0, 20),
    // 分块路径也要把风格/布局落到页面上：design 是扁平令牌，layout 只收布局项。
    design: Object.assign(normalizeDesignTokens(plan.design), {
      styleRequest: String((plan.design && plan.design.styleRequest) || '').slice(0, 400),
    }),
    layout: normalizeLayout(plan.layout),
    pages,
  };
}

/* 分块路径的拆页：规划里的 blocks 直接按高度切，避免压缩成密不透风的一页 */
function splitPlanPages(plan, maxH = PAGE_CONTENT_MAX, maxPages = 12) {
  // 不再按高度强制拆页：AI 规划了几页就是几页，单页内容过高由长页画布承载。
  return plan;
  const flowH = blocks => {
    const rows = [];
    let cur = null;
    for (const b of blocks) {
      if (b.span === 'half') {
        if (cur) { rows.push(cur.concat([b])); cur = null; } else cur = [b];
      } else {
        if (cur) { rows.push(cur); cur = null; }
        rows.push([b]);
      }
    }
    if (cur) rows.push(cur);
    return rows.reduce((a, r) => a + Math.max(...r.map(b => b.h || 200)), 0) + 16 * Math.max(0, rows.length - 1);
  };
  const out = [];
  for (const page of plan.pages) {
    if (out.length >= maxPages) { out.push(page); continue; }
    if (flowH(page.blocks) <= maxH) { out.push(page); continue; }
    const groups = [];
    let cur = [];
    for (const b of page.blocks) {
      if (cur.length && flowH(cur.concat([b])) > maxH) { groups.push(cur); cur = [b]; }
      else cur.push(b);
    }
    if (cur.length) groups.push(cur);
    const titleNum = (Number((String(page.title || '').match(/（(\d+)）$/) || [])[1]) || 1);
    groups.forEach((bs, gi) => {
      const n = titleNum + gi;
      out.push({
        ...page,
        id: gi === 0 ? page.id : page.id + '-p' + n,
        title: gi === 0 ? page.title : String(page.title || '').replace(/（\d+）$/, '') + '（' + n + '）',
        blocks: gi === 0 ? bs : bs.map(b => ({ ...b, id: b.id + '-p' + n })),
      });
    });
  }
  while (out.length > maxPages) {
    const last = out.pop();
    const prev = out[out.length - 1];
    const chrome = /^(sidebar|topbar|nav|tabs)$/;
    const extra = last.blocks.filter(b => !chrome.test(String(b.role))).map(b => ({ ...b, id: last.id + '-' + b.id }));
    prev.blocks.push(...extra);
    if (extra.length) prev.title = mergePageTitles(prev.title, last.title);
  }
  return { ...plan, pages: out };
}

async function runPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const one = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, one));
  return out;
}

/* 引号内选择器置换：块内 CSS 只认 #<block>-root 前缀，脚本只改 getElementById/#id 两种明确写法 */
function scopeCss(css, scope) {
  let out = '';
  let i = 0;
  const n = css.length;
  while (i < n) {
    const c = css[i];
    if (/\s/.test(c)) { out += c; i++; continue; }
    if (c === '@') {
      const start = i;
      let j = i;
      while (j < n && css[j] !== ';' && css[j] !== '{') j++;
      if (j < n && css[j] === ';') { out += css.slice(start, j + 1); i = j + 1; continue; }
      if (j < n && css[j] === '{') {
        let depth = 0, k = j;
        for (; k < n; k++) {
          if (css[k] === '{') depth++;
          else if (css[k] === '}') { depth--; if (depth === 0) break; }
        }
        const head = css.slice(start, j + 1);
        const body = css.slice(j + 1, k);
        if (/^@(media|supports|container|layer)\b/i.test(head)) out += head + scopeCss(body, scope) + '}';
        else out += head + body + '}';
        i = k + 1;
        continue;
      }
      out += css[start]; i = start + 1; continue;
    }
    if (c === '}') { out += '}'; i++; continue; }
    let j = i;
    while (j < n && css[j] !== '{' && css[j] !== '}') j++;
    if (j >= n || css[j] === '}') { out += css.slice(i, j); i = j; continue; }
    const selector = css.slice(i, j).trim();
    let depth = 0, k = j;
    for (; k < n; k++) {
      if (css[k] === '{') depth++;
      else if (css[k] === '}') { depth--; if (depth === 0) break; }
    }
    const body = css.slice(j + 1, k);
    const scoped = selector.split(',').map(s => {
      s = s.trim();
      if (!s) return '';
      if (s.startsWith('#' + scope)) return s;
      if (/^\d+%$|^from$|^to$/i.test(s)) return s;
      return '#' + scope + ' ' + s;
    }).filter(Boolean).join(',');
    if (scoped) out += scoped + '{' + body + '}';
    i = k + 1;
  }
  return out;
}

/* 一块模型输出的清洗：抓片段、去围栏、抽 style/script、作用域化、去重 id */
function extractFragment(raw) {
  let s = String(raw || '').trim();
  const fence = s.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const i = s.search(/<div[\s>]/i);
  if (i < 0) return { ok: false, reason: '没有 <div> 片段' };
  s = s.slice(i);
  const last = s.lastIndexOf('>');
  if (last >= 0) s = s.slice(0, last + 1);
  if (/<(?:!doctype|html|head|body)[\s>]/i.test(s)) return { ok: false, reason: '片段里夹了整页标签 html/head/body' };
  if (!/<\/div>\s*$/i.test(s)) return { ok: false, reason: '最外层 div 没有闭合' };
  if (s.length < 40) return { ok: false, reason: '片段太短' };
  return { ok: true, html: s, lines: s.split('\n').length };
}
function rewriteIds(html, styleBlocks, scripts, blockId) {
  const ids = new Set();
  String(html).replace(/\bid\s*=\s*"([^"]+)"/gi, (m, id) => { ids.add(id); return m; });
  String(html).replace(/\bid\s*=\s*'([^']+)'/gi, (m, id) => { ids.add(id); return m; });
  if (!ids.size) return { html, styleBlocks, scripts };
  const map = new Map();
  for (const id of ids) {
    if (id.startsWith(blockId + '-')) continue;
    map.set(id, (blockId + '-' + id).replace(/[^A-Za-z0-9_-]/g, '-'));
  }
  if (!map.size) return { html, styleBlocks, scripts };
  const esc = v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  html = html.replace(/\bid\s*=\s*"([^"]+)"/gi, (m, id) => (map.has(id) ? 'id="' + map.get(id) + '"' : m));
  html = html.replace(/\bid\s*=\s*'([^']+)'/gi, (m, id) => (map.has(id) ? "id='" + map.get(id) + "'" : m));
  const fixRefs = t => {
    for (const [oldId, newId] of map) {
      t = t.replace(new RegExp('getElementById\\(\\s*(["\'])' + esc(oldId) + '\\1\\s*\\)', 'g'), 'getElementById($1' + newId + '$1)');
      t = t.replace(new RegExp('(["\'])#' + esc(oldId) + '(["\'])', 'g'), '$1#' + newId + '$2');
    }
    return t;
  };
  const fixCss = t => {
    for (const [oldId, newId] of map) {
      t = fixRefs(t);
      t = t.replace(new RegExp('(^|[\\s,{;])(#)' + esc(oldId) + '(?![\\w-])', 'g'), '$1$2' + newId);
    }
    return t;
  };
  return {
    html,
    styleBlocks: styleBlocks.map(fixCss),
    scripts: scripts.map(fixRefs),
  };
}
function scopeFragment(raw, blockId) {
  let s = String(raw || '').trim();
  const scripts = [];
  const styleBlocks = [];
  const cdn = new Set();
  s = s.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (m, attrs, body) => {
    const typeM = /type\s*=\s*["']([^"']+)["']/i.exec(attrs || '');
    const srcM = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs || '');
    if (srcM) { if (/echarts|chart\.js|chartjs/i.test(srcM[1])) cdn.add(srcM[1]); return ''; }
    if ((typeM ? typeM[1] : '').toLowerCase() === 'application/json') return m;
    if (String(body).trim()) scripts.push(body);
    return '';
  });
  s = s.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (m, css) => { styleBlocks.push(css); return ''; });
  s = s.replace(/<\/?(?:html|head|body)\b[^>]*>/gi, '');
  s = s.replace(/<link\b[^>]*>/gi, '').replace(/<meta\b[^>]*>/gi, '');
  s = s.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '');
  const fixed = rewriteIds(s, styleBlocks, scripts, blockId);
  const css = fixed.styleBlocks.map(c => scopeCss(c, blockId + '-root')).join('\n');
  return { html: fixed.html, css, scripts: fixed.scripts, cdn };
}

function buildBlockPrompt(plan, page, geo) {
  const b = geo.block;
  return [
    '【整体】' + plan.name + (plan.pages.length > 1 ? '（共 ' + plan.pages.length + ' 页）' : ''),
    '【设计令牌（必须严格遵守：背景/卡片/文字/边框/主色必须用这些值，深色主题不要用白底卡片）】' + JSON.stringify(plan.design || { theme: plan.theme || 'light', primary: plan.primary || '#2563EB' }),
    '【当前页】' + page.title + (page.nav.length ? '｜页导航：' + page.nav.join(' / ') : ''),
    '【本块】' + b.title + '（role=' + b.role + '）',
    '【画布】' + geo.w + ' × ' + geo.h + ' px —— 根 div 的 width/height 必须写死这两个数',
    '【必须包含】\n' + (b.elements.length ? b.elements.map((e, i) => (i + 1) + '. ' + e).join('\n') : '（按块名补齐合理要素）'),
    '【块 id 前缀】' + b.id,
    '【页面其它区块（不要重复画）】' + page.blocks.filter(x => x.id !== b.id).map(x => x.title).join('、'),
    '只输出这一个区块的 HTML 片段。',
  ].join('\n');
}
async function genBlockFragment(cfg, plan, page, geo, meta) {
  const b = geo.block;
  const messages = [
    { role: 'system', content: readFileSync(CHUNK_BLOCK_MD(), 'utf8') },
    { role: 'user', content: buildBlockPrompt(plan, page, geo) },
  ];
  let lastErr = '';
  for (let attempt = 0; attempt <= 2; attempt++) {
    const r = await callAIWithContinuation(cfg, messages, { noJson: true, maxTokens: 8192, temperature: 0.4, jobId: meta.jobId }, s => /<\/div>\s*$/i.test(String(s).trim()), 'block');
    const got = extractFragment(r.text);
    if (!got.ok) {
      lastErr = got.reason;
      messages.push({ role: 'assistant', content: r.text.slice(0, 6000) });
      messages.push({ role: 'user', content: '上次输出不是可用的 HTML 片段（' + got.reason + '）。请只输出一个片段：最外层 <div id="' + b.id + '-root" style="width:' + geo.w + 'px;height:' + geo.h + 'px">…</div>，不要解释、不要代码块围栏、不要 <html>/<body>。' });
      continue;
    }
    if (got.lines > meta.maxLines && attempt < 2) {
      lastErr = '超过单块上限 ' + meta.maxLines + ' 行';
      messages.push({ role: 'assistant', content: r.text.slice(0, 6000) });
      messages.push({ role: 'user', content: '这块 ' + got.lines + ' 行，超过单块上限 ' + meta.maxLines + ' 行。请精简到 ' + meta.maxLines + ' 行以内：表格行数可用 JSON 数据交给程序渲染，不要逐行写 <tr>；减少装饰性文案，必需要素不能删。' });
      continue;
    }
    const part = scopeFragment(got.html, b.id);
    // 防模型把脚本残片漏在 HTML 里（例如 <script> 被截断只剩 JS 尾巴）：交给重试而不是带病组装
    if (/<\/?script\b|<\/?style\b/i.test(part.html)) {
      lastErr = '片段里有未清理的脚本/样式残片';
      messages.push({ role: 'assistant', content: r.text.slice(0, 6000) });
      messages.push({ role: 'user', content: '上次片段里夹了脚本残片（例如只有 JS 尾巴没有完整 <script>…</script>）。请重新只输出这一个区块的合法 HTML 片段：脚本必须完整包在 <script>…</script> 里，或只输出静态 HTML；不要出现裸 JS/裸 CSS。' });
      continue;
    }
    part.lines = got.lines;
    part.attempts = attempt + 1;
    return part;
  }
  throw new Error(lastErr || '模型没有返回可用的 HTML 片段');
}

function stripOuterDiv(html) {
  const m = /^(\s*)<div\b([^>]*)>/i.exec(html);
  if (!m) return { inner: html, style: '' };
  const sm = /\bstyle\s*=\s*"([^"]*)"/i.exec(m[2]) || /\bstyle\s*=\s*'([^']*)'/i.exec(m[2]);
  let inner = html.slice(m[0].length);
  const k = inner.lastIndexOf('</div>');
  if (k >= 0) inner = inner.slice(0, k) + inner.slice(k + '</div>'.length);
  return { inner, style: sm ? sm[1] : '' };
}
function bindChunkModalTriggers(html, modalId, trigger) {
  // 把页面上原文等于 trigger（或包含它）的第一个真实 button/a 接到弹窗：
  // html-import 的弹窗识别读 aria-haspopup=dialog + aria-controls，预览端 renderModalScript 也认这组属性。
  let bound = false;
  const label = String(trigger || '').replace(/\s+/g, ' ').trim();
  let out = String(html || '');
  if (label) {
    out = out.replace(/<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (m, tag, attrs, inner) => {
      if (bound) return m;
      if (/\baria-haspopup\s*=\s*["']?dialog/i.test(attrs)) return m;
      const txt = inner.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
      if (!txt) return m;
      if (txt === label || (label.length >= 2 && txt.includes(label))) {
        bound = true;
        return '<' + tag + attrs + ' aria-haspopup="dialog" aria-controls="' + modalId + '" data-modal-open="' + modalId + '">' + inner + '</' + tag + '>';
      }
      return m;
    });
  }
  return { html: out, bound };
}
function markChunkModalCloseButtons(inner) {
  return String(inner || '').replace(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi, (m, attrs, body) => {
    const txt = body.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    if (/^(取消|关闭|关闭弹窗|确定|确认|保存|完成|应用|提交|执行|执行调整|确认执行|开始调整|应用调整|生成|创建|新建订单)$/.test(txt) && !/\bdata-close\b/i.test(attrs)) {
      return '<button' + attrs + ' data-close="1">' + body + '</button>';
    }
    return m;
  });
}
function assemblePrototype(plan, pagesData, warnings = []) {
  const multi = plan.pages.length > 1;
  const scripts = [];
  const cdn = new Set();
  // 分块模式的区块 HTML 由模型写，但页面底色/导航样式仍由 design 令牌统一给，
  // 否则模型画深色卡片、页面底色还是浅色。
  const tk = tokensForPlan(plan);
  let css = buildBaseCss(tk);
  const pageStr = pagesData.map((pd, pi) => {
    const normalHtml = [];
    const modals = [];
    for (const { geo, part } of pd.blocks) {
      const b = geo.block;
      let inner = '', extra = '';
      if (part) {
        const s = stripOuterDiv(part.html);
        inner = s.inner;
        extra = s.style ? (s.style.replace(/\s*$/, '') + ';') : '';
        if (part.css) css += '\n' + part.css;
        for (const sc of part.scripts || []) scripts.push(sc);
        for (const u of part.cdn || []) cdn.add(u);
      } else {
        inner = '<div style="width:100%;height:100%;padding:14px 16px;color:#8A5A44;background:#FEF6F3;font-size:13px;line-height:1.7">' +
          '<div style="font-weight:600;color:#B42318;margin-bottom:4px">「' + escapeHtml(b.title) + '」没有生成出来</div>' +
          '<div>模型连续几次没有返回可用片段，已用占位块顶替，其余区块不受影响。</div></div>';
      }
      // 弹窗块不再当作页面内容块摆：组装成隐藏的居中模态层，稍后由触发按钮打开。
      if (geo.overlay || b.role === 'modal') {
        modals.push({ b, inner, extra, geo });
        continue;
      }
      normalHtml.push('<div id="' + b.id + '-root" class="proto-block" style="' + extra + 'position:absolute;left:' + geo.x + 'px;top:' + geo.y + 'px;width:' + geo.w + 'px;height:' + geo.h + 'px">' + inner + '</div>');
    }
    let blocksHtml = normalHtml.join('\n');
    const fallbackTriggers = [];
    const modalHtml = [];
    for (const m of modals) {
      const modalId = m.b.id + '-root';
      const title = escapeHtml(m.b.title || '弹窗');
      const boundRes = bindChunkModalTriggers(blocksHtml, modalId, m.b.trigger);
      blocksHtml = boundRes.html;
      if (!boundRes.bound) {
        const lbl = m.b.trigger || ('打开「' + (m.b.title || '弹窗') + '」');
        warnings.push('弹窗「' + (m.b.title || '弹窗') + '」没有在页面里找到入口按钮「' + lbl + '」，已自动在右下角补一个触发入口');
        fallbackTriggers.push('<button type="button" class="proto-modal-trigger" aria-haspopup="dialog" aria-controls="' + modalId + '" data-modal-open="' + modalId + '" style="position:fixed;right:24px;bottom:60px;z-index:950;padding:9px 16px;border-radius:8px;border:1px solid ' + tk.primary + ';background:' + tk.primary + ';color:' + contrastText(tk.primary) + ';font-size:13px;font-weight:600;cursor:pointer">' + escapeHtml(lbl) + '</button>');
      }
      modalHtml.push(
        '<div id="' + modalId + '" class="proto-modal" data-proto-modal data-proto-title="' + title + '" role="dialog" aria-modal="true" aria-label="' + title + '" style="position:fixed;inset:0;z-index:900;background:rgba(15,23,42,0.45);display:none;align-items:center;justify-content:center;padding:24px;box-sizing:border-box">' +
          '<div class="proto-modal-card" data-close-backdrop="1" style="' + m.extra + 'position:relative;width:640px;max-width:100%;height:' + m.geo.h + 'px;max-height:calc(100vh - 48px);overflow:auto;background:' + tk.surface + ';border-radius:' + (Number(tk.radius) || 12) + 'px;box-shadow:0 20px 50px rgba(15,23,42,0.28);box-sizing:border-box">' +
            markChunkModalCloseButtons(m.inner) +
          '</div>' +
        '</div>'
      );
    }
    if (modals.length) scripts.push(renderModalScript());
    // 页面高度随区块最大底边延展：AI 规划不再强制拆页后，超过 900 的内容必须让页面容器真实变高，
    // 否则绝对定位区块超出 body 高度、浏览器滚动不到底，后续导入还会按 900 截断。
    const pageH = Math.max(900, ...pd.blocks.filter(({ geo }) => !(geo.overlay || geo.block.role === 'modal')).map(({ geo }) => geo.y + geo.h + 24));
    return '<section class="proto-page" style="height:' + pageH + 'px"' + (pi === 0 ? '' : ' hidden') + ' data-proto-page="' + pd.page.id + '">\n' + blocksHtml + '\n' + fallbackTriggers.join('\n') + (modals.length ? '\n' + modalHtml.join('\n') : '') + '\n</section>';
  }).join('\n');
  if (multi) scripts.push(renderPageSwitchScript());
  return [
    '<!doctype html>', '<html lang="zh-CN">', '<head>', '<meta charset="utf-8">',
    '<title>' + escapeHtml(plan.name) + '</title>', '<style>', css, '</style>', '</head>', '<body>',
    multi ? renderPageNav(plan, tk) : '', pageStr,
    [...cdn].map(u => '<script src="' + u + '"></script>').join('\n'),
    scripts.length ? '<script>\n' + scripts.join('\n') + '\n</script>' : '',
    '</body>', '</html>',
  ].filter(x => x !== '').join('\n');
}

async function generateHtmlChunked(cfg, userPrompt, hooks = {}) {
  const jobId = hooks.jobId || randomUUID().slice(0, 8);
  const dir = join(OUT, 'page-' + jobId);
  mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const warnings = [];
  const prog = (step, detail) => { if (hooks.jobId) jobPipe(hooks.jobId, step, PIPELINE_TOTAL, detail); };

  /* 1. 需求清单：回退路径同样先有验收依据，规划/整块生成/覆盖率核验都对着它做 */
  let req = hooks.req || loadReq(jobId);
  if (!req && cfg.aiReqFirst !== false) {
    prog(1, '抽取需求清单');
    try {
      req = await extractRequirements(cfg, userPrompt, jobId);
      warnings.push('需求清单 ' + req.items.length + ' 条，页数下限 ' + req.pageCount.min);
    } catch (e) {
      warnings.push('需求抽取失败（' + ((e && e.message) || e) + '）：本次按原始需求直接规划');
    }
  } else {
    prog(1, req ? '复用需求清单（' + req.items.length + ' 条）' : '跳过需求清单（aiReqFirst 关闭）');
  }
  if (req && req.pageCount && req.pageCount.min > SPEC_MAX_PAGES) req.pageCount.min = SPEC_MAX_PAGES;

  /* 2. 规划：只出页面/区块/组件，规格里带 styleRequest 与 layout 意图 */
  prog(2, '规划页面与区块');
  const planFile = join(dir, '1-plan.json');
  const promptFile = join(dir, '1-prompt.txt');
  const promptKey = userPrompt.slice(0, 500);
  const samePrompt = existsSync(promptFile) && readFileSync(promptFile, 'utf8') === promptKey;
  if (!existsSync(promptFile)) writeFileSync(promptFile, promptKey, 'utf8');
  let plan = null;
  if (hooks.resume && samePrompt && existsSync(planFile)) {
    plan = parseLastJson(readFileSync(planFile, 'utf8'));
    if (plan && Array.isArray(plan.pages) && plan.pages.length) warnings.push('已复用上次的分块规划（中断续跑）');
  }
  if (!plan || !Array.isArray(plan.pages)) {
    const planText = req ? userPrompt + '\n\n' + reqBriefText(req) : userPrompt;
    plan = normalizePlan(await askModelJson(cfg, CHUNK_PLAN_MD(), planText, { maxTokens: 4096, temperature: 0.2, label: 'plan', jobId }), userPrompt);
  }
  // 规划只出页面/区块时，把用户描述里的风格意图带进设计令牌：深色/科技风页面不能被配成浅色外框
  try {
    if (!plan || typeof plan !== 'object') plan = {};
    if (!plan.design || !plan.design.styleRequest) plan.design = Object.assign({}, plan.design || {}, { styleRequest: String(userPrompt || '').slice(0, 260) });
  } catch (e) {}
  if (hooks.designOverrides && typeof hooks.designOverrides === 'object') {
    const ov = hooks.designOverrides;
    plan = normalizePlan({ ...plan, design: { ...(plan.design || {}), ...(ov.designTokens || {}), ...(ov.layout || {}) } }, userPrompt);
  }
  const pagesBefore = plan.pages.length;
  plan = splitPlanPages(plan);
  if (plan.pages.length > pagesBefore) {
    warnings.push('一页装不下，已自动拆成 ' + plan.pages.length + ' 页（' + plan.pages.map(p => p.title).join(' / ') + '）');
  }
  if (req && plan.pages.length < req.pageCount.min) {
    // 分块模式的页数完全由规划决定，补页需要重规划；先如实记下来，覆盖率段落里还会再核一次
    warnings.push('页数 ' + plan.pages.length + ' 少于要求 ' + req.pageCount.min + '，分块模式不会自动缩水，但这次规划没拆够页');
  }
  writeFileSync(planFile, JSON.stringify(plan, null, 2), 'utf8');

  const multi = plan.pages.length > 1;
  const conc = Math.max(1, Math.min(4, num(cfg.aiChunkConcurrency, 3)));
  const maxLines = Math.max(120, Math.min(2000, num(cfg.aiBlockMaxLines, 600)));
  const planTk = tokensForPlan(plan);
  const chunkGeos = p => layoutPage({ ...p, blocks: p.blocks }, multi, planTk).map(g =>
    g.block && g.block.role === 'modal'
      ? { ...g, w: 640, h: Math.max(320, Math.min(1000, g.block.h || ROLE_DEFAULTS.modal.h)) }
      : g
  );
  const totalBlocks = plan.pages.reduce((a, p) => a + chunkGeos(p).length, 0);
  let done = 0;
  const pagesData = [];
  for (const page of plan.pages) {
    const geos = chunkGeos(page);
    const items = geos.map((g, i) => ({ geo: g, no: i + 1 }));
    const results = await runPool(items, conc, async it => {
      done++;
      prog(3, '画第 ' + done + '/' + totalBlocks + ' 块：' + it.geo.block.title);
      // 断点续跑：上一轮已经落盘的块直接复用，不用再花一次模型调用
      const blockFile = join(dir, '2-block-' + it.geo.block.id + '.json');
      if (hooks.resume && existsSync(blockFile)) {
        const saved = parseLastJson(readFileSync(blockFile, 'utf8'));
        if (saved && saved.html) {
          prog(3, '复用第 ' + done + '/' + totalBlocks + ' 块：' + it.geo.block.title);
          return { geo: it.geo, part: { html: saved.html, css: saved.css || '', scripts: saved.scripts || [], lines: saved.lines || 0, attempts: 0, reused: true } };
        }
      }
      try {
        const part = await genBlockFragment(cfg, plan, page, it.geo, { no: it.no, maxLines, jobId });
        writeFileSync(join(dir, '2-block-' + it.geo.block.id + '.json'), JSON.stringify({ html: part.html, css: part.css, scripts: part.scripts, lines: part.lines }, null, 2), 'utf8');
        return { geo: it.geo, part };
      } catch (e) {
        warnings.push('「' + it.geo.block.title + '」区块没画出来：' + ((e && e.message) || e));
        return { geo: it.geo, part: null, error: (e && e.message) || String(e) };
      }
    });
    pagesData.push({ page, blocks: results });
  }

  /* 4. 组装 */
  prog(4, '组装整页 HTML');
  const html = assemblePrototype(plan, pagesData, warnings);
  const htmlPath = join(dir, '3-assemble.html');
  writeFileSync(htmlPath, html, 'utf8');
  // OUT 根也放一份，前端「原网页」与历史记录按 basename 找文件（只写子目录会 404）
  const pubPath = join(OUT, 'assemble-' + jobId + '.html');
  writeFileSync(pubPath, html, 'utf8');

  /* 5. 覆盖率核验：分块模式只有 HTML 文本，只核文案/区块类需求，数量与设计类如实标「不核验」 */
  let coverage = null;
  if (req) {
    prog(5, '核验需求覆盖率（' + req.items.length + ' 条）');
    const pseudoSpec = { name: plan.name || '', pages: [] };
    try {
      coverage = await checkCoverage(cfg, req, pseudoSpec, html, jobId, { htmlOnly: true });
      if (!coverage.ok) {
        warnings.push('需求覆盖率 ' + coverage.ratio + '%（' + coverage.covered + '/' + coverage.total + '）：未覆盖 ' + coverage.missing.map(x => x.id + ' ' + x.text).slice(0, 5).join('；'));
      }
      if (plan.pages.length < coverage.expectedPages) {
        warnings.push('页数 ' + plan.pages.length + ' 少于要求 ' + coverage.expectedPages + '（分块模式没有自动补页，请改用规格模式或重试）');
      }
    } catch (e) {
      warnings.push('覆盖率核验失败（' + ((e && e.message) || e) + '）');
    }
  } else {
    prog(5, '跳过覆盖率核验（没有需求清单）');
  }

  const usage = usageOf(jobId);
  prog(6, '完成');
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    jobId, prompt: userPrompt.slice(0, 200), mode: 'chunked', pages: plan.pages.length,
    blocks: totalBlocks, warnings: warnings.length, coverage: coverage ? { ok: coverage.ok, ratio: coverage.ratio } : null,
    usage, ms: Date.now() - t0, at: new Date().toISOString(),
  }, null, 2), 'utf8');
  return {
    jobId, htmlPath: pubPath, specPath: planFile, html, plan, warnings, chunked: true, mode: 'chunked', req, coverage,
    stats: { pages: plan.pages.length, blocks: totalBlocks, lines: html.split('\n').length, chars: html.length, usage, ms: Date.now() - t0 },
  };
}

/* ---------- 生成入口：规格 → 分块 → 单次，逐级回退 ---------- */
// 「用户想要的东西优先」：需求里出现多页/弹窗/丰富交互/明显视觉风格/图表/看板时，
// 先用自由 HTML 的分块模式（每块自己写 HTML/CSS/脚本，最接近真实网页），规格渲染只做兜底；
// 简单列表页仍走更稳的规格模式。分块失败会自动回退规格 → 单次，不会把半成品当结果。
function preferRichDraft(userPrompt, req) {
  const s = String(userPrompt || '');
  if (req) {
    if (req.pageCount && num(req.pageCount.min, 1) > 1) return true;
    const items = Array.isArray(req.items) ? req.items : [];
    if (items.some(it => it && (it.kind === 'interaction' || it.kind === 'style'))) return true;
    if (items.some(it => it && it.check && it.check.type === 'count' && ['modalCount', 'chartCount', 'tabsCount', 'metricsCount'].includes(it.check.metric) && num(it.check.min, 0) > 0)) return true;
  }
  if (/(多页|多个页面|页面.{0,10}切换|切换.{0,8}页面|弹窗|弹框|模态|对话框|标签页|页签|折叠|展开|收起|抽屉|滑块|拖拽|图表|可视化|大屏|仪表盘|看板|拓扑|趋势图|柱状图|折线图|饼图|箱线图|暗黑|深色|浅色|科技风|设计感|参考图|设计规范|卡片|树形|筛选|下拉|勾选|日历|曲线|时间轴|步骤条|左右分栏|三栏|顶部导航|左侧菜单|配色|风格)/.test(s)) return true;
  if (s.length >= 160 && /(页面|后台|系统|面板|平台|工作台)/.test(s)) return true;
  return false;
}
async function generateHtml(cfg, userPrompt, hooks = {}) {
  // 需求优先：先抽一份清单，三个模式共用同一个 jobId 和同一份清单，回退也不丢。
  if (!hooks.jobId) hooks = { ...hooks, jobId: randomUUID().slice(0, 8) };
  if (!hooks.req && cfg.aiReqFirst !== false) {
    try {
      hooks = { ...hooks, req: await extractRequirements(cfg, userPrompt, hooks.jobId) };
    } catch (e) {
      hooks = { ...hooks, reqError: (e && e.message) || String(e) };
      console.error('[ai] 需求抽取失败，按原始需求继续：', (e && e.message) || e);
    }
  }
  // 兼容老开关：文档里写的是 config.aiChunked（默认 true），关掉它就是「老的单次生成」；
  // 新配置用 aiMode 三分（spec / chunked / single），aiChunked=false 优先于 aiMode。
  const legacyOff = cfg.aiChunked === false;
  // 规格开关（aiSpecMode）关掉 → 跳过规格，直接分块；老开关 aiChunked=false → 单次。
  const mode = legacyOff || cfg.aiMode === 'single' ? 'single'
    : cfg.aiSpecMode === false ? 'chunked'
    : String(cfg.aiMode || 'spec');
  const tried = [];
  // auto：复杂、重交互、视觉要求高的需求优先生成自由 HTML（分块），失败再回退规格/单次。
  if (mode === 'auto' && preferRichDraft(userPrompt, hooks.req)) {
    try {
      const r = await generateHtmlChunked(cfg, userPrompt, hooks);
      r.tried = ['按需求复杂度优先走自由 HTML 分块生成'];
      return r;
    } catch (e) {
      if (e && e.canceled) throw e;
      tried.push('自由 HTML 分块生成：' + ((e && e.message) || e));
      console.error('[ai] 自由分块生成失败，回退规格渲染：', (e && e.message) || e);
    }
  }
  if (mode === 'spec' || mode === 'auto') {
    try {
      return await generateBySpec(cfg, userPrompt, hooks);
    } catch (e) {
      if (e && e.canceled) throw e;
      tried.push('规格渲染：' + ((e && e.message) || e));
      console.error('[ai] 规格渲染失败，回退分块生成：', (e && e.message) || e);
    }
  }
  if (mode !== 'single') {
    try {
      const r = await generateHtmlChunked(cfg, userPrompt, hooks);
      r.tried = tried;
      return r;
    } catch (e) {
      if (e && e.canceled) throw e;
      tried.push('分块生成：' + ((e && e.message) || e));
      console.error('[ai] 分块生成失败，回退单次生成：', (e && e.message) || e);
    }
  }
  const r = await generateHtmlSingle(cfg, userPrompt, hooks);
  // 显式 single 且生成后自检不达标（漏页/缺区块/体积明显不够）时，自动升级到规格渲染；
  // 老开关 aiChunked=false 保持旧行为，只给 warning 不升级；升级失败则保留单次结果并带上原 warning。
  if (mode === 'single' && !legacyOff && cfg.aiSpecMode !== false
      && r.selfCheck && !r.selfCheck.ok) {
    try {
      const up = await generateBySpec(cfg, userPrompt, hooks);
      up.warnings = [
        ...(up.warnings || []),
        '单次生成自检未通过（' + r.selfCheck.shortfalls.map(x => x.message).join('；') + '），已自动升级为规格渲染模式',
      ];
      up.autoUpgradedFrom = 'single';
      up.tried = ['单次生成自检未通过 → 自动升级规格渲染'];
      return up;
    } catch (e) {
      if (e && e.canceled) throw e;
      r.warnings.push('单次生成自检未通过后尝试自动升级规格渲染失败（' + ((e && e.message) || e) + '），保留单次生成结果');
    }
  }
  r.tried = tried;
  r.chunked = false;
  r.mode = 'single';
  r.stats = r.stats || {
    pages: 1, blocks: (r.html.match(/class="[^"]*block[^"]*"/g) || []).length,
    lines: r.html.split('\n').length, chars: r.html.length, usage: usageOf(r.jobId),
  };
  if (!r.stats.usage) r.stats.usage = usageOf(r.jobId);
  const prefixWarnings = legacyOff
    ? ['已关闭分块生成（config.aiChunked=false）：使用单次生成，复杂页面可能被压缩。']
    : tried.length
    ? ['规格渲染与分块生成都没成功（' + tried.join('；') + '），已回退为单次生成，复杂页面可能被压缩。']
    : ['按设置使用单次生成（aiMode=single）：复杂页面可能被单次输出长度压缩，建议改回 spec。'];
  // 不能覆盖单次生成自带的 warning（结构不完整 / 覆盖率不足 / 规模自检未通过）
  r.warnings = [...prefixWarnings, ...(r.warnings || [])];
  return r;
}


/* ---------- 可交互原页层：把原始 HTML/CSS/JS 离线打包，作为独立页面入口写入同一项目 ---------- */
async function replaceAsync(str, re, replacer) {
  const jobs = [];
  str.replace(re, (...args) => { jobs.push(replacer(...args)); return ''; });
  const out = await Promise.all(jobs);
  let i = 0;
  return str.replace(re, () => out[i++]);
}

async function buildOfflineLiveBundle(html, sourcePath, outRoot, title) {
  const safe = (safePageName(title || '可交互原页') || '页面').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 36) || '页面';
  let dir = join(outRoot, safe + '-可交互原页');
  let n = 2;
  while (existsSync(dir)) dir = join(outRoot, safe + '-可交互原页-' + (n++));
  const assetsDir = join(dir, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  const cache = new Map();
  const missing = [];
  const saved = [];
  const fetchBuf = async (u) => {
    if (u.startsWith('file:')) {
      const fp = fileURLToPath(u);
      if (!existsSync(fp)) throw new Error('missing');
      return readFileSync(fp);
    }
    const res = await fetch(u, { signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error('http ' + res.status);
    return Buffer.from(await res.arrayBuffer());
  };
  const saveBuffer = (buf, ext) => {
    const name = createHash('sha1').update(buf).digest('hex').slice(0, 12) + (ext || '.bin');
    if (!existsSync(join(assetsDir, name))) writeFileSync(join(assetsDir, name), buf);
    if (!saved.some(x => x.file === 'assets/' + name)) saved.push({ file: 'assets/' + name, size: buf.length });
    return 'assets/' + name;
  };
  const saveUrl = async (raw) => {
    const u = String(raw || '').trim();
    if (!u || /^(data:|blob:|#|javascript:|mailto:|tel:|%23)/i.test(u)) return null;
    let abs;
    try { abs = new URL(u, pathToFileURL(sourcePath).href).href; } catch { return null; }
    // 同页片段（#g、%23g 解出来的 ...page.html#g）不是外部资源：不获取也不记缺失。
    try {
      const au = new URL(abs), su = new URL(pathToFileURL(sourcePath).href);
      if (au.hash && au.origin === su.origin && au.pathname === su.pathname) return null;
    } catch {}
    if (cache.has(abs)) return cache.get(abs);
    try {
      const buf = await fetchBuf(abs);
      let ext = '.bin';
      try { const m = new URL(abs).pathname.match(/\.([A-Za-z0-9]{2,5})$/); if (m) ext = '.' + m[1].toLowerCase(); } catch {}
      if (ext === '.css') {
        let css = buf.toString('utf8');
        css = await replaceAsync(css, /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, async (m0, q, ru) => {
          if (/^(data:|#|%23)/i.test(ru)) return m0;
          const r = await saveUrl(new URL(ru, abs).href);
          return r ? `url("${r}")` : m0;
        });
        const rel = saveBuffer(Buffer.from(css, 'utf8'), '.css');
        cache.set(abs, rel);
        return rel;
      }
      const rel = saveBuffer(buf, ext);
      cache.set(abs, rel);
      return rel;
    } catch { if (/^(https?|file):/i.test(abs)) missing.push(u); return null; }
  };
  let outHtml = String(html);
  outHtml = await replaceAsync(outHtml, /(<script\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi, async (m0, pre, q, u) => {
    const r = await saveUrl(u); return r ? pre + q + r + q : m0;
  });
  outHtml = await replaceAsync(outHtml, /<link\b[^>]*>/gi, async (tag) => {
    if (!/\brel\s*=\s*["']?stylesheet\b/i.test(tag)) return tag;
    const m = tag.match(/\bhref\s*=\s*(["'])([^"']+)\1/i);
    if (!m) return tag;
    const r = await saveUrl(m[2]);
    return r ? tag.replace(m[0], 'href="' + r + '"') : tag;
  });
  outHtml = await replaceAsync(outHtml, /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi, async (m0, pre, q, u) => {
    const r = await saveUrl(u); return r ? pre + q + r + q : m0;
  });
  // url(...) 只在 CSS 上下文里处理：<style> 块和 style="" 属性。
  // 不能扫整份 HTML —— 内联 <script> 里的 URL.createObjectURL(blob) 会被当成 url(blob) 误报缺失，
  // data:image/svg+xml,...fill='url(%23g)' 里的 svg 内部片段引用也会被误当外部资源（u9/u10 误报）。
  const replaceCssUrls = async (css) => replaceAsync(css, /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, async (m0, q, u) => {
    if (/^(data:|blob:|#|%23)/i.test(u)) return m0;
    const r = await saveUrl(u); return r ? `url("${r}")` : m0;
  });
  outHtml = await replaceAsync(outHtml, /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, async (m0, a, body, c) => a + (await replaceCssUrls(body)) + c);
  outHtml = await replaceAsync(outHtml, /(\bstyle\s*=\s*)(["'])([\s\S]*?)\2/gi, async (m0, pre, q, css) => pre + q + (await replaceCssUrls(css)) + q);
  const indexPath = join(dir, 'index.html');
  writeFileSync(indexPath, outHtml, 'utf8');
  return { dir, indexPath, url: pathToFileURL(indexPath).href, assets: saved.length, missing, bytes: Buffer.byteLength(outHtml) };
}

function buildLivePageRp1(info, title) {
  const esc = (x) => String(x || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const t = esc(title || '页面');
  const miss = info.missing && info.missing.length ? '少量外部资源离线打包时获取失败，可能影响离线显示。' : '外部脚本与图片已尽量下载到随包目录，离线也能运行。';
  const desc = '这里是原始 HTML/CSS/JS 的离线副本，用于体验完整动态交互（右键菜单、筛选、图表重绘等）。可编辑版本在上一页。';
  const lines = [
    'rp/1 target=9 name="可交互原页" domain=web theme=enterprise-light',
    'palette:',
    '  $bg = #F5F8FC',
    '  $surface = #FFFFFF',
    '  $text = #0F172A',
    '  $muted = #475569',
    '  $brand = #1677FF',
    'page #page_1 [1100x620] name="可交互原页"',
    '  box #root [1100x620] x=0 y=0 layout=stack name="可交互原页" fill=#F5F8FC',
    `    label #live_title [1020x48] "${esc('可交互原页 · ' + t)}" x=40 y=32 name="可交互原页" color=#0F172A fontSize=28 fontWeight=700 textPaddingX=0`,
    `    label #live_desc [1020x70] "${esc(desc)}" x=40 y=92 name="说明" color=#475569 fontSize=15 fontWeight=400 textPaddingX=0`,
    `    label #live_note [1020x40] "${esc(miss)}" x=40 y=150 name="离线说明" color=#64748B fontSize=13 fontWeight=400 textPaddingX=0`,
    `    button #live_open [240x46] "打开可交互原页" x=40 y=210 name="打开可交互原页" fill=#1677FF radius=8 color=#FFFFFF fontSize=15 fontWeight=600`,
    '      +on.click:',
    `        open-link url=${JSON.stringify(info.url)} window=new`,
  ];
  if (info.missing && info.missing.length) {
    const list = info.missing.slice(0, 6).join('  |  ').slice(0, 300);
    lines.push(`    label #live_missing [1020x46] "${esc('未离线：' + list)}" x=40 y=280 name="未离线资源" color=#B45309 fontSize=12 fontWeight=400 textPaddingX=0`);
  }
  return lines.join('\n');
}

/* 用内部 HTTP 复用 /api/import-html 的整条流水线，避免逻辑重复 */
async function buildRpFromHtmlPage(html, titleHint, jobId, rpVersion) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/import-html`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': API_TOKEN },
    body: JSON.stringify({ html, name: titleHint || 'page.html', jobId: jobId || undefined, rpVersion: rpVersion || undefined }),
  });
  const data = await r.json().catch(() => ({ ok: false, error: '转换服务返回了无法解析的内容' }));
  if (!r.ok || !data.ok) throw Object.assign(new Error(data.error || ('转换失败 HTTP ' + r.status)), { status: r.status || 500, code: data.code, hint: data.hint });
  return data;
}

/* ---------- 原型体检 ---------- */
const checkup = mountCheckup({
  send,
  readBody,
  getOut: () => OUT,
  dataDir: () => DATA_DIR,
  JOBS,
  beginJob,
  stageOf,
  jobDetail,
  throwIfCanceled,
  askModelJson,
  cfg: () => loadConfig(),
  loadConfig,
  saveConfig,
  effectivePython,
  pythonEnv,
  apiToken: API_TOKEN,
  appVersion: () => appVersion() || APP_VERSION,
  openPath,
  revealPath,
  usageAction,
});

/* ---------- 场景快照 / AI 辅助（新标签页，本地） ---------- */
const scene = mountScene({
  send,
  readBody,
  JOBS,
  beginJob,
  stageOf,
  jobDetail,
  throwIfCanceled,
  compileAndBuild,
  publishReadable,
  sanitizeRp1,
  loadConfig,
  activeModel,
  askModelJson,
  dataDir: () => DATA_DIR,
  here: () => HERE,
});

/* ---------- 路由 ---------- */
try { const n = recoverInterruptedHistory(); if (n) console.log('[history] 恢复了', n, '条中断任务记录'); } catch {}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  // 当前请求对应的界面语言（用于把错误/提示返回英文）；配置里的显式语言优先，auto 按 Accept-Language
  res.caiyeLang = currentUiLang(req.headers['accept-language']);

  try {
    // 本地接口安全：只监听 127.0.0.1 仍会被本机其他网页/DNS rebinding 访问，
    // 所以再校验 Host、Origin，并要求除 /api/health 外的接口带启动时生成的令牌。
    // 令牌在首页 HTML 里注入并写入同源 HttpOnly cookie，前端 api()/post() 带 header，
    // <img>/<iframe> 请求自动带 cookie。命令行/脚本调用需先 GET / 拿 cookie 或带 X-Caiye-Token。
    const host = String(req.headers.host || '').toLowerCase();
    const okHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
    if (!okHosts.has(host)) return send(res, 403, { ok: false, error: '请求来源不被允许（Host）' });
    const origin = req.headers.origin ? String(req.headers.origin).toLowerCase() : '';
    const okOrigins = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, `http://[::1]:${PORT}`]);
    if (origin && !okOrigins.has(origin)) return send(res, 403, { ok: false, error: '请求来源不被允许（Origin）' });
    // 浏览器默认会请求 favicon.ico：返回 204，避免控制台一直报 404
    if (req.method === 'GET' && (path === '/favicon.ico' || path === '/apple-touch-icon.png')) {
      res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
      res.end();
      return;
    }
    const isPublicApi = path === '/api/health' || (req.method === 'POST' && path === '/api/usage-exit');
    if ((path.startsWith('/api/') && !isPublicApi) || path.startsWith('/download/')) {
      const hdr = String(req.headers['x-caiye-token'] || '');
      let cookieTok = '';
      const cm = /(?:^|;\s*)caiye_token=([^;]*)/.exec(String(req.headers.cookie || ''));
      if (cm) { try { cookieTok = decodeURIComponent(cm[1]); } catch { cookieTok = cm[1]; } }
      const tok = hdr || cookieTok;
      if (tok !== API_TOKEN) return send(res, 401, { ok: false, error: '本地接口校验失败，请刷新页面后重试' });
    }
    if (req.method === 'POST' && path === '/api/usage-exit') {
      // 原生壳退出前的最后通知：入队 exit 并尽力 flush（限时，不阻塞退出过久）。
      try { if (usage) await usage.stop({ reason: 'quit', timeoutMs: 700 }); } catch {}
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/usage-active') {
      // 页面可见性/隐藏/退出通知：开始时记 active_start，结束时记 active_end（不产生 exit）。
      let body = {};
      try { body = await readBody(req); } catch {}
      if (!usage || !usage.isEnabled()) return send(res, 200, { ok: true, changed: false, enabled: false });
      const act = String(body.action || body.event || body.kind || '');
      const reason = String(body.reason || '');
      let changed = false;
      try {
        if (act === 'start' || act === 'active_start') changed = usage.activeStart(reason || 'visible');
        else if (act === 'end' || act === 'active_end') changed = usage.activeEnd(reason || 'other');
        else return send(res, 400, { ok: false, error: 'action 只能是 start 或 end' });
      } catch (e) {
        return send(res, 200, { ok: false, error: String(e && e.message ? e.message : e) });
      }
      return send(res, 200, { ok: true, changed, enabled: usage.isEnabled() });
    }
    // 共识 v3.1 新 API（/api/tasks、/api/jobs、/api/artifacts）：沿用上面的鉴权（X-Caiye-Token 或本机 cookie），旧接口此前均已处理，不受影响
    if (path === '/api/tasks' || path.startsWith('/api/tasks/') || path.startsWith('/api/jobs/') || path.startsWith('/api/artifacts/') || path === '/api/folders' || path.startsWith('/api/folders/')) {
      const handled = await taskApi.handle(req, res, { path, url, send, readBody });
      if (handled !== false) return;
    }
    if (path.startsWith('/api/checkup/')) {
      const handled = await checkup.handle(req, res, { pathname: path, url });
      if (handled !== false) return;
    }
    if (path.startsWith('/api/scene/')) {
      const handled = await scene.handle(req, res, { pathname: path, url });
      if (handled !== false) return;
    }
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Set-Cookie', `caiye_token=${API_TOKEN}; Path=/; SameSite=Strict; HttpOnly`);
      let html = readFileSync(join(HERE, 'public', 'index.html'), 'utf8');
      const jsTok = JSON.stringify(API_TOKEN).replace(/</g, '\\u003c');
      // 注入当前界面语言与英汉词典（切换语言时前端可直接用同一份词典，无需刷新）
      const uiLang = res.caiyeLang || 'zh-CN';
      let enDict = { strings: {}, patterns: [], meta: { lang: 'en-US', name: 'English' } };
      try { enDict = JSON.parse(readFileSync(join(HERE, 'public', 'i18n', 'en-US.json'), 'utf8')); } catch {}
      html = html.replace(/<html([^>]*?)\slang="[^"]*"/i, `<html$1 lang="${uiLang}"`);
      const jsI18n = JSON.stringify({ lang: 'en-US', strings: enDict.strings || {}, patterns: enDict.patterns || [], meta: enDict.meta || {} }).replace(/</g, '\\u003c');
      html = html.replace(/<\/head>/i, `<script>window.__CAIYE_TOKEN=${jsTok};window.__UI_LANG__=${JSON.stringify(uiLang)};window.__I18N__=${jsI18n};</script>\n<script src="/static/i18n.js"></script>\n</head>`);
      return send(res, 200, html, 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && path.startsWith('/static/')) {
      const f = join(HERE, 'public', path.slice(8));
      if (!existsSync(f)) return send(res, 404, { error: 'not found' });
      const ext = f.split('.').pop();
      const type = ext === 'css' ? 'text/css' : (ext === 'js' || ext === 'mjs') ? 'text/javascript' : ext === 'json' ? 'application/json' : 'application/octet-stream';
      res.setHeader('Cache-Control', 'no-store');
      return send(res, 200, readFileSync(f), type + '; charset=utf-8');
    }
    // 文件夹来源的源网页预览：/src/<previewKey>/<相对路径> → OUT/<previewKey>/web/<相对路径>。
    // previewKey 是 128bit 随机值，URL 内相对地址（./css/style.css 等）天然解析到同一路由；
    // 不依赖 cookie（沙箱 iframe 是不透明源，子资源请求带不上 cookie）。HTML 仍走 sandbox CSP，不加 allow-same-origin。
    if ((req.method === 'GET' || req.method === 'HEAD') && path.startsWith('/src/')) {
      serveFolderPreview(req, res, { outRoot: OUT, pathname: path });
      return;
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
      if (!existsSync(f)) return send(res, 404, { ok: false, error: '这个文件已经不在了，可能被移动或删除' });
      if (!revealPath(f)) return send(res, 500, { ok: false, error: '没能在访达/资源管理器里显示这个文件。请手动打开输出文件夹查看。' });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/open-rp') {
      const body = await readBody(req);
      const f = join(OUT, basename(body.file || ''));
      if (!existsSync(f)) return send(res, 404, { ok: false, error: '这个文件已经不在了，可能被移动或删除' });
      if (!openPath(f)) return send(res, 500, { ok: false, error: '没能用 Axure 打开这个文件。请确认电脑上已安装 Axure RP，或手动从输出文件夹打开。' });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/open-system-settings') {
      // 权限类错误（EACCES / 只读目录）时给用户一个「打开系统设置」的落点
      let ok = false;
      try {
        if (IS_MAC) {
          ok = openUrl('x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders');
          if (!ok) {
            const { execFileSync } = await import('node:child_process');
            execFileSync('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders'], { stdio: 'ignore', timeout: 5000 });
            ok = true;
          }
        } else if (IS_WIN) {
          const { execFileSync } = await import('node:child_process');
          execFileSync('cmd', ['/c', 'start', '', 'ms-settings:privacy'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
          ok = true;
        } else {
          ok = openUrl('https://support.apple.com/guide/mac-help/change-privacy-security-settings-on-mac-mh11844/mac');
        }
      } catch { ok = false; }
      if (!ok) return send(res, 500, { ok: false, error: '没能打开系统设置。请手动打开系统设置 → 隐私与安全性 → 文件与文件夹，给裁页入画授予权限。' });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/open-url') {
      const body = await readBody(req);
      // 只允许打开青藤坊站内页面（http/https），并把渠道参数统一改写为 c=caiye-mac|win
      let target;
      try { target = new URL(String(body.url || '')); } catch { return send(res, 400, { ok: false, error: '链接格式不对' }); }
      if (target.protocol !== 'https:' && target.protocol !== 'http:') return send(res, 400, { ok: false, error: '只允许打开 http/https 链接' });
      const host = target.hostname.toLowerCase();
      const allowHosts = new Set(['jianqingteng.com', 'www.jianqingteng.com', 'github.com', 'www.github.com']);
      if (!allowHosts.has(host)) return send(res, 400, { ok: false, error: '只允许打开青藤坊官网或 GitHub 页面' });
      target.protocol = 'https:';
      const isQTF = host === 'jianqingteng.com' || host === 'www.jianqingteng.com';
      if (isQTF) {
        const ch = 'caiye';
        // 渠道参数：统一写 c=；兼容旧页面/旧契约里的 ch=，一并移除避免歧义
        const isCaiye = target.pathname.includes('/app/caiye') || target.pathname.includes('/download/caiye')
          || /^caiye/.test(target.searchParams.get('c') || '') || /^caiye/.test(target.searchParams.get('ch') || '');
        target.searchParams.delete('ch');
        if (isCaiye) target.searchParams.set('c', ch);
        else if (target.searchParams.has('c')) target.searchParams.set('c', ch);
      }
      const ok = openUrl(target.href);
      return send(res, ok ? 200 : 400, ok ? { ok: true, url: target.href } : { ok: false, url: target.href, error: '没能用默认浏览器打开这个链接。请检查系统默认浏览器设置，或复制链接手动打开。' });
    }
    if (req.method === 'GET' && path === '/api/health') {
      const body = JSON.stringify({ ok: true, app: '裁页入画', pid: process.pid, uptime: Math.round(process.uptime()) });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && path === '/api/update-check') {
      // 检查更新：https 读官网版本清单，按平台取版本并做 semver 比较（只读，不影响转换）
      const platform = IS_WIN ? 'windows' : 'macos';
      const current = String(appVersion() || APP_VERSION || '').trim();
      const base = 'https://www.jianqingteng.com/qingtengfang';
      const ch = 'caiye';
      const uiLang = res.caiyeLang === 'en-US' ? 'en-US' : 'zh-CN';
      const changelog = `${base}/${uiLang === 'en-US' ? 'en/changelog' : 'changelog'}?c=${ch}`;
      const page = `${base}/app/caiye?c=${ch}`;
      if (!current || !parseSemver(current)) {
        // 当前版本无法确定时不拿字符串硬比，明确报错让用户去官网
        return send(res, 200, {
          ok: false, current, latest: '', newer: false, platform, changelog, page,
          error: '无法确定当前版本，无法检查更新，请前往官网查看最新版本',
          checkedAt: new Date().toISOString(),
        });
      }
      try {
        const apiUrl = `${base}/api/apps?slug=caiye&platform=${encodeURIComponent(platform)}`;
        // 先走 Node 原生 fetch（跟随 3xx，8 秒超时）；若被 WAF 拦（非 2xx/非 JSON）再退回 curl 重试一次
        const fetchJson = async (fn) => {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 8000);
          try { return await fn(ctrl.signal); } finally { clearTimeout(timer); }
        };
        const parse = (txt) => { try { return JSON.parse(txt); } catch { return null; } };
        let apps = null;
        try {
          apps = await fetchJson(async (signal) => {
            const r = await fetch(apiUrl, {
              redirect: 'follow',
              signal,
              headers: { Accept: 'application/json', 'User-Agent': `caiye/${current} (${process.platform})` },
            });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return parse(await r.text());
          });
        } catch { apps = null; }
        if (!apps) {
          const { spawnSync } = await import('node:child_process');
          const cr = spawnSync('curl', ['-sSL', '--max-time', '8', '-H', 'Accept: application/json', apiUrl], { encoding: 'utf8' });
          if (cr.status === 0 && cr.stdout) apps = parse(cr.stdout);
        }
        if (!apps) throw new Error('版本服务器返回了无法解析的内容');
        const app = (Array.isArray(apps.apps) ? apps.apps : []).find(a => a && a.slug === 'caiye');
        if (!app) throw new Error('版本清单里没有裁页入画');
        const versions = app.versions;
        let cand = null;
        if (versions && !Array.isArray(versions) && typeof versions === 'object') {
          const g = versions[platform];
          if (Array.isArray(g)) {
            // 同一平台多个版本时按 semver 取最大，不能默认取第一个
            for (const v of g) {
              if (v && v.version && (!cand || compareSemver(v.version, cand.version) > 0)) cand = v;
            }
          }
          else if (g && typeof g === 'object') cand = g;
        }
        // 兼容 versions 是数组（多平台混合）的结构：按 platform 过滤后取 semver 最大
        if (!cand && Array.isArray(versions)) {
          const list = versions.filter(v => v && (!v.platform || String(v.platform) === platform));
          for (const v of list) if (!cand || compareSemver(v.version, cand.version) > 0) cand = v;
        }
        if (!cand) cand = { version: app.version || '' };
        const latest = String(cand.version || '');
        if (!latest) throw new Error('版本清单里没有当前平台的版本号');
        const newer = compareSemver(latest, current) > 0;
        let url = String(cand.url || '');
        if (url[0] === '/') url = 'https://www.jianqingteng.com' + url;
        if (!url) url = `${base}/app/caiye?c=caiye`;
        // 兼容旧版清单（url 不带平台参数）：下载路由要求 platform，缺省时按当前平台补上；
        // 青藤坊域名下的链接统一带上渠道 c=caiye-mac|win（覆盖旧 c/ch）。
        try {
          const u = new URL(url);
          const hn = u.hostname.toLowerCase();
          if (hn === 'jianqingteng.com' || hn === 'www.jianqingteng.com' || hn.endsWith('.jianqingteng.com')) {
            u.searchParams.delete('ch');
            u.searchParams.set('c', ch);
          }
          if (u.pathname.includes('/download/') && !u.searchParams.has('platform')) {
            u.searchParams.set('platform', platform);
          }
          url = u.href;
        } catch { /* 非法 URL 按原样返回，打开时再校验 */ }
        return send(res, 200, {
          ok: true, current, latest, newer, platform, url, changelog, page,
          date: cand.date || null,
          size: cand.size ?? null,
          sha256: cand.sha256 || null,
          notes: cand.notes || cand.changelog || '',
          minSystem: cand.minSystem || cand.min_os || '',
          checkedAt: new Date().toISOString(),
        });
      } catch (e) {
        const msg = (e && e.name === 'AbortError') ? '检查更新超时' : String((e && e.message) || e);
        return send(res, 200, {
          ok: false, current, latest: '', newer: false, platform, changelog, page,
          error: msg, checkedAt: new Date().toISOString(),
        });
      }
    }

    if (req.method === 'GET' && path === '/api/config') {
      const c = loadConfig();
      const mask = k => (k ? '••••' + String(k).slice(-4) : '');
      const am = activeModel(c);
      const { apiKey: _rawKey, ...rest } = c; // 明文 apiKey 绝不展开
      const usageOn = usage ? usage.isEnabled() : (c.usageStats !== false);
      return send(res, 200, {
        ...rest,
        version: appVersion() || c.version || '',
        // 前端拿到的 models 里 Key 一律打码，明文永不出本机
        models: (c.models || []).map(m => ({ ...m, key: mask(m.key), hasKey: !!m.key })),
        base: am.base || c.apiBase || c.base || '',
        apiKey: mask(c.apiKey),
        hasKey: !!am.key,
        outDir: OUT,
        usageStats: usageOn,
        usageEnabled: usageOn,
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
          const newBase = String(m.base || '').trim();
          if (newBase && !/^https?:\/\//i.test(newBase)) {
            return send(res, 400, { ok: false, error: '接口地址必须以 http:// 或 https:// 开头' });
          }
          const givenNewKey = typeof m.key === 'string' && m.key && !m.key.startsWith('••••');
          // 改了 base 但没重新填 Key：拒绝保存，避免把旧 Key 静默带给新接口地址
          if (old && old.base && newBase !== old.base && !givenNewKey) {
            return send(res, 400, { ok: false, error: '更换了接口地址，需要重新填写这套模型的 Key' });
          }
          // key 完全没给（undefined）= 「这行没动过」，沿用旧的；
          // 给了打码串也一样沿用；只有明文才覆盖。
          let key = typeof m.key === 'string' ? m.key : (old?.key || '');
          if (key.startsWith('••••')) key = old?.key || '';
          next.push({
            id,
            name: String(m.name || '').trim() || '未命名',
            provider: String(m.provider || 'custom'),
            base: newBase,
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
        if (typeof body.apiBase === 'string') {
          if (!body.apiBase.trim() && body.apiBase !== cfg.apiBase) {
            // 允许清空？不允许：空地址会让所有请求失败，明确提示
            return send(res, 400, { ok: false, error: '接口地址不能为空' });
          }
          if (!/^https?:\/\//i.test(body.apiBase.trim()) && body.apiBase.trim()) {
            return send(res, 400, { ok: false, error: '接口地址必须以 http:// 或 https:// 开头' });
          }
          if (body.apiBase.trim() !== String(cfg.apiBase || '').trim() && !(typeof body.apiKey === 'string' && body.apiKey && !body.apiKey.startsWith('••••'))) {
            return send(res, 400, { ok: false, error: '更换了接口地址，需要重新填写 Key' });
          }
          merge.apiBase = body.apiBase.trim();
        }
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
      // 界面语言：auto（跟随系统）/ zh-CN / en-US
      if (body.language !== undefined) {
        const lg = normalizeLang(body.language);
        if (UI_LANGS.includes(lg)) merge.language = lg;
      }
      // 匿名使用统计：真实开关，持久化到 config.json（与检查更新无关）
      if (body.usageStats !== undefined || body.usageEnabled !== undefined) {
        const parsed = parseUsageFlag(body.usageStats !== undefined ? body.usageStats : body.usageEnabled);
        if (parsed !== null) merge.usageStats = parsed;
      }
      // 分块生成开关/上限：前端设置页可直接改，测试也用同一个接口关掉它做对照
      if (body.aiChunked !== undefined) merge.aiChunked = !!body.aiChunked;
      // 生成策略：spec = 规格渲染（默认）/ chunked = 分块 HTML / single = 单次 HTML
      if (body.aiMode !== undefined) {
        const m = String(body.aiMode);
        if (['spec', 'chunked', 'single', 'auto'].includes(m)) merge.aiMode = m;
      }
      if (body.aiSpecRepairRounds !== undefined) {
        const n = Number(body.aiSpecRepairRounds);
        if (Number.isFinite(n)) merge.aiSpecRepairRounds = Math.max(0, Math.min(3, Math.round(n)));
      }
      if (body.aiBlockMaxLines !== undefined) {
        const n = Number(body.aiBlockMaxLines);
        if (Number.isFinite(n)) merge.aiBlockMaxLines = Math.max(120, Math.min(2000, Math.round(n)));
      }
      let concWarning = '';
      if (body.aiChunkConcurrency !== undefined) {
        const n = Number(body.aiChunkConcurrency);
        if (!Number.isFinite(n) || n < 1) {
          return send(res, 400, { ok: false, code: 'E_BAD_VALUE', error: '并发数必须是 1 到 4 之间的整数（例如 2）。请改成合理的数字再保存。' });
        }
        merge.aiChunkConcurrency = Math.max(1, Math.min(4, Math.round(n)));
        if (n > 4) concWarning = '并发数最多 4，已按 4 保存。';
      }
      if (body.nativeWidgets && typeof body.nativeWidgets === 'object') {
        const cur = cfg.nativeWidgets || DEFAULT_CONFIG.nativeWidgets;
        merge.nativeWidgets = {
          tables: body.nativeWidgets.tables === undefined ? !!(cur.tables) : !!body.nativeWidgets.tables,
          panels: body.nativeWidgets.panels === undefined ? !!(cur.panels) : !!body.nativeWidgets.panels,
          repeaters: body.nativeWidgets.repeaters === undefined ? !!(cur.repeaters) : !!body.nativeWidgets.repeaters,
          modals: body.nativeWidgets.modals === undefined ? !!(cur.modals) : !!body.nativeWidgets.modals,
          // M4b：表单校验/弹窗复位开关（默认 on）；保存其它开关时不能把它丢掉
          forms: body.nativeWidgets.forms === undefined ? !!(cur.forms ?? true) : !!body.nativeWidgets.forms,
        };
      }
      const c = saveConfig({ ...cfg, ...merge });
      if (usage) {
        try {
          const want = c.usageStats !== false;
          if (usage.isEnabled() !== want) {
            usage.setEnabled(want);
            if (want && usage.isEnabled()) {
              // start() 幂等：首次启动被关闭时 startRequested 已记下，这里补上 launch。
              try { usage.start(); } catch {}
            }
          }
        } catch (e) { try { console.error('[usage] toggle failed:', e && e.message); } catch {} }
      }
      const am = activeModel(c);
      const usageOn = usage ? usage.isEnabled() : (c.usageStats !== false);
      return send(res, 200, {
        ok: true, model: am.model, apiBase: am.base, hasKey: !!am.key, rpVersion: c.rpVersion || 9,
        language: c.language || 'auto', usageStats: usageOn, usageEnabled: usageOn,
        aiChunkConcurrency: c.aiChunkConcurrency,
        warning: concWarning || undefined,
        uiLang: resolveUiLang(c.language || 'auto'),
      });
    }
    // 本地接口不再回显明文 Key（防止本机其他页面/脚本读取）。只告诉前端是否已配置与掩码。
    if (req.method === 'POST' && path === '/api/model-key') {
      const body = await readBody(req);
      const id = String(body.id || '');
      const m = (loadConfig().models || []).find(x => x.id === id);
      const k = m && m.key ? String(m.key) : '';
      return send(res, 200, {
        ok: true, hasKey: !!k, key: k ? '••••' + k.slice(-4) : '',
        message: '出于安全考虑不回显明文 Key；直接输入新 Key 即可覆盖。',
      });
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
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        const r = await fetch(String(one.base || '').replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          signal: ctrl.signal,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + one.key },
          body: JSON.stringify({ model: one.model, messages: [{ role: 'user', content: '只说两个字：通了' }], max_tokens: 8, stream: false }),
        }).finally(() => clearTimeout(timer));
        const txt = await r.text();
        if (!r.ok) return send(res, 200, { ok: false, status: r.status, error: '服务商返回 ' + r.status + '：' + txt.slice(0, 160) });
        return send(res, 200, { ok: true, model: one.model, ms: Date.now() - t0 });
      } catch (e) {
        const code = e && (e.code || (e.cause && e.cause.code));
        const msg = e && e.name === 'AbortError' ? '连接超过 15 秒没响应，请检查网络或服务地址'
          : (code === 'ENOTFOUND' || code === 'EAI_AGAIN') ? '找不到这个 AI 服务地址，请检查地址是否填写正确'
          : (code === 'ECONNREFUSED' || code === 'ECONNRESET') ? '连不上 AI 服务（连接被拒绝），请确认服务已启动、地址端口正确'
          : '连不上 AI 服务，请检查网络或到设置里确认地址与密钥';
        return send(res, 200, { ok: false, error: msg });
      }
    }
    if (req.method === 'GET' && path === '/api/progress') {
      const id = String(url.searchParams.get('id') || '');
      const j = JOBS.get(id);
      if (!j) return send(res, 404, { ok: false, error: '这个任务没有进度可报' });
      return send(res, 200, {
        ok: true, step: j.step, label: j.label, total: j.total,
        elapsedMs: Date.now() - j.startedAt, canceled: j.canceled,
        detail: j.detail || '', pipe: j.pipe || null,
        status: j.status || (j.done ? 'done' : 'running'), done: !!j.done,
        error: j.error || '', rpName: j.rpName || null,
        rpVersionUsed: j.rpVersionUsed ?? null, rpWarning: j.rpWarning || '',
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
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        if (e && (e instanceof SyntaxError || e.name === 'SyntaxError')) {
          return send(res, 400, { ok: false, code: 'E_BAD_JSON', error: '请求体不是合法 JSON', hint: '请检查 Content-Type 与 JSON 语法。' });
        }
        if (e && e.status === 413) {
          return send(res, 413, { ok: false, code: 'E_PAYLOAD_TOO_LARGE', error: '请求体过大（上限 8 MB）', hint: '请把网页内容控制在 8 MB 以内。' });
        }
        throw e;
      }
      const internalTask = body.internalTask === true;
      const pushHistoryMaybe = (rec) => { if (!internalTask) pushHistory(rec); };
      let html = '';
      let sourceEncoding = 'utf-8';
      if (typeof body.htmlBase64 === 'string' && body.htmlBase64) {
        // 前端按原始字节上传：服务端按 BOM / meta charset / UTF-8 / GB18030 兜底解码，
        // 避免 GBK 页面在浏览器 File.text() 阶段就被当成 UTF-8 解成乱码。
        try {
          const rawBytes = Buffer.from(body.htmlBase64, 'base64');
          if (rawBytes.length > 8 * 1024 * 1024) {
            return send(res, 413, { ok: false, code: 'E_TOO_LARGE', error: '文件超过 8 MB，先精简一下。把网页里的大图片/内联脚本删掉，或拆成几个页面再上传。', hint: '上限 8 MB。' });
          }
          const decoded = decodeHtmlBytes(rawBytes);
          html = String(decoded.html || '').trim();
          sourceEncoding = decoded.encoding || 'utf-8';
        } catch {
          return send(res, 400, { ok: false, error: '网页内容解码失败。请确认上传的是完整的 HTML 文件（不是图片或压缩包改后缀）。' });
        }
      } else {
        html = String(body.html || '').trim();
        if (Buffer.byteLength(html, 'utf8') > 8 * 1024 * 1024) {
          return send(res, 413, { ok: false, code: 'E_TOO_LARGE', error: '文件超过 8 MB，先精简一下。把网页里的大图片/内联脚本删掉，或拆成几个页面再上传。', hint: '上限 8 MB。' });
        }
      }
      if (!html) return send(res, 400, { ok: false, error: '文件是空的（0 字节），没有可以转换的网页内容。请确认导出的是完整 HTML 文件后再上传。' });
      // 前端若仍按 UTF-8 读 GBK 文件，会在这里出现替换符；明确拒绝并给可操作的编码提示，不让乱码静默成稿。
      if ((html.match(/\uFFFD/g) || []).length >= 6) {
        return send(res, 400, { ok: false, error: '页面文字编码识别不了（可能是 GBK/GB18030 编码的网页）。请把 HTML 另存为 UTF-8 后再上传，或升级到最新客户端/按原始字节上传。' });
      }
      // 纯文本/日志/代码片段不是网页：浏览器会把它渲染成一段文字，转出来就是 1 个元件的空白原型。
      // 在入口拒绝，给出能照做的提示，而不是产出一个假成功。
      if (!/<(?:!doctype|html|head|body|div|section|article|main|header|footer|nav|table|h[1-6]|p|span|a|ul|ol|li|button|form|input|select|img|svg)\b/i.test(String(html))) {
        return send(res, 400, { ok: false, error: '这看起来不是网页文件（没有 HTML 结构）。如果只有几行文字，请先用任意 HTML 模板包起来再上传。' });
      }
      // 前端把自己的任务 id 传上来，就能在 /api/progress 里查到真进度、也能被取消
      const jobId = String(body.jobId || url.searchParams.get('id') || '').slice(0, 64);
      if (looksLikeBrokenSkeleton(html)) {
        const msg = '页面没有可提取内容：网页标签大部分没有闭合、结构残缺，转不出可用的原型。请重新导出完整的 HTML 页面后再试。';
        const hint = '如果页面内容是由脚本运行时生成的，请先在浏览器里打开并保存成完整网页再上传。';
        if (jobId) {
          try {
            const j = beginJob(jobId);
            j.status = 'failed'; j.done = true; j.error = msg;
            pushHistoryMaybe({
              id: jobId, kind: 'html', status: 'failed', state: 'failed', error: msg,
              title: String(body.name || 'HTML 导入').replace(/^import-|\.[a-z0-9]+$/gi, '') || 'HTML 导入',
              source: String(body.name || 'HTML 导入'), time: new Date().toISOString(),
            });
          } catch {}
        }
        return send(res, 400, { ok: false, code: 'E_NO_CONTENT', error: msg, hint });
      }
      const job = jobId ? beginJob(jobId) : null;
      if (job) { job.status = 'running'; job.done = false; }
      if (jobId) pushHistoryMaybe({
        id: jobId, kind: 'html', status: 'running', state: 'running',
        title: String(body.name || 'HTML 导入').replace(/^import-|\.[a-z0-9]+$/gi, '') || 'HTML 导入',
        source: String(body.name || 'HTML 导入'), time: new Date().toISOString(),
      });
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
        const stamp = body.jobId && /^[a-z0-9]{4,}$/i.test(String(body.jobId)) ? String(body.jobId) : (() => {
          const m = String(body.name || '').match(/^import-([a-z0-9]+)\.html?$/i);
          return m ? m[1] : Date.now().toString(36);
        })();
        const htmlPath = join(OUT, `import-${stamp}.html`);
        // srcdoc iframe 内容内联进 DOM，否则采集器拿不到 iframe 内部文字
        const srcdoc = inlineSrcdocIframes(html);
        if (srcdoc.count) html = srcdoc.html;
        const mobileVp = detectMobileViewport(html);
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
        // 默认 on（仅 11），9 产物永远走旧方案，行为不变。
        // nativeWidgets.repeaters：把表格物化成原生 Repeater（11 的中继器，行模板 + DataSet 可批量编辑）。
        // 默认 on（仅 11），9 产物永远走旧方案，行为不变。
        // nativeWidgets.modals：弹窗交互增强（隐藏容器识别 / 遮罩点击 / data-dismiss 关闭）。
        // 默认 on（仅 11），9 产物永远走旧方案，行为不变。
        const nativeWidgetsOpt = _targetRpVersion === 11
          ? { tables: !!_nw.tables, panels: !!_nw.panels, repeaters: !!_nw.repeaters, modals: !!_nw.modals, forms: !!_nw.forms }
          : null;
        // Axure 9 永远走旧方案；额外做一次只读表格采集，仅用于把「9 不支持中继器行交互」如实写进 warning，
        // 不改 9 的任何产物（nativeModels 在 nativeWidgetsOpt 为 null 时会被丢弃）。
        const extractionNativeWidgets = nativeWidgetsOpt || (_targetRpVersion === 9 ? { detectOnly: true } : null);
        const baseOpts = {
          viewport: { width: mobileVp.width, height: mobileVp.height, dpr: mobileVp.dpr },
          nativeWidgets: extractionNativeWidgets,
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
            const msg = '页面没有可提取内容（body 是空的，或者内容全在脚本里动态生成）。换一个已经渲染出内容的页面再试。';
            if (jobId) {
              try {
                if (job) { job.status = 'failed'; job.done = true; job.error = msg; }
                pushHistoryMaybe({
                  id: jobId, kind: 'html', status: 'failed', state: 'failed', error: msg,
                  title: String(body.name || 'HTML 导入').replace(/^import-|\.[a-z0-9]+$/gi, '') || 'HTML 导入',
                  source: String(body.name || 'HTML 导入'), time: new Date().toISOString(),
                });
              } catch {}
            }
            return send(res, 400, { ok: false, code: 'E_NO_CONTENT', error: msg });
          }
        }
        stage('extract');
        const _tDetect = Date.now();
        const views = await detectViews(htmlPath, baseOpts);
        timings.detectViews = Date.now() - _tDetect;
        guard();

        const pages = [];
        if (views.length <= 1) {
          pages.push({ name: safePageName(sanitizeTitle(first.summary?.title, html) || '页面'), rp1: first.rp1Text, spec: first.spec, nativeModels: first.nativeModels && nativeWidgetsOpt ? first.nativeModels : null, summary: first.summary });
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
            {
              // 视图导航：按已保存的稳定路径/文案定位标签并点击；点击后页面可能整个重渲染
              // （SPA 如 innerHTML 重建工具栏），原来打在旧节点上的 data-zi-nav 会随之消失，
              // 所以等待渲染后再按同一路径/文案找回新节点补打标记，保证合并页面时能绑上 goto 跳页。
              const vpath = String(v.path || '').replace(/'/g, "\\'");
              const vkey = String(v.key || ('v' + i)).replace(/'/g, "\\'");
              const vname = String(v.name || '').replace(/'/g, "\\'");
              opts.beforeExtract = `(() => {
                const locate = () => {
                  let el = null;
                  try { el = document.querySelector('${vpath}'); } catch (e) { el = null; }
                  if (!el) {
                    const t = ${JSON.stringify(String(v.name || ''))};
                    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 24);
                    const cands = [...document.querySelectorAll('button,a,[role=tab],[onclick]')]
                      .filter(x => norm(x.innerText || x.getAttribute('aria-label') || '') === norm(t));
                    el = cands[0] || null;
                  }
                  return el;
                };
                const first = locate();
                if (first) { first.setAttribute('data-zi-nav', '${vkey}'); try { first.click(); } catch (e) {} }
                return new Promise(r => setTimeout(r, 260)).then(() => {
                  const cur = locate();
                  if (cur) cur.setAttribute('data-zi-nav', '${vkey}');
                  return true;
                });
              })()`;
            }
            const r = await importHtmlToRp1Spec(htmlPath, opts);
            _viewResults[i] = { name: safePageName(v.name || `第 ${i + 1} 页`), rp1: r.rp1Text, spec: r.spec, nativeModels: r.nativeModels && nativeWidgetsOpt ? r.nativeModels : null, summary: r.summary };
            guard();
          }};
          // 视图之间互不依赖：按视图数并发（上限 6），powergrid 这类 6 视图页一轮就能采完
          const _tViews = Date.now();
          const _lanes = Math.min(6, Math.max(1, views.length));
          await Promise.all(Array.from({ length: _lanes }, () => _importOneView()));
          timings.views = Date.now() - _tViews;
          for (const it of _viewResults) if (it) pages.push(it);
        }

        // 可交互原页层：额外把原始 HTML/CSS/JS 离线打包并加一页入口（在原生页之后）
        let livePage = null;
        try {
          const _liveTitle = safePageName(sanitizeTitle(first.summary?.title, html) || '页面');
          livePage = await buildOfflineLiveBundle(html, htmlPath, OUT, _liveTitle);
        } catch (e) {
          console.warn('[live-page] bundle failed:', e && e.message || e);
          livePage = { failed: String(e && e.message || e) };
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

        // 多视图切换链接（detectViews 采集时给导航按钮注入的跨页 goto）不来自源页面交互报告，
        // 单独计数披露，避免「converted 0 / 未转换 38」与 rp 里实际存在的 goto 看起来互相矛盾（u8 复测 N1）。
        const navState = { navById, navToPage, viewNavLinks: 0 };
        let rp1 = mergePages(pages, navState);
        const viewNavLinks = navState.viewNavLinks || 0;
        guard();
        if (!rp1) return send(res, 422, { ok: false, error: '这个 HTML 里没提取到可见内容' });
        rp1 = sanitizeRp1(rp1).text;
        // 交互摘要：rp1 文本统计 + 各视图的导入报告（detected/converted/dropped/skipped）
        const interactionSummary = buildInteractionSummary({
          rp1Text: rp1,
          importSummaries: pages.map((p) => p.summary).filter(Boolean),
          viewNavLinks,
        });
        // 移动端 375 页面：画板按视口 375×812 出稿，而不是被内容边界裁成 343×228
        if (mobileVp.mobile) {
          rp1 = rp1.replace(/^page (#page_1) \[(\d+)x(\d+)\]/m, `page $1 [${mobileVp.width}x${mobileVp.height}]`);
          rp1 = rp1.replace(/^(\s*)box #root \[(\d+)x(\d+)\]/m, `$1box #root [${mobileVp.width}x${mobileVp.height}]`);
        }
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
        const pageTitle = sanitizeTitle(sm.title, html);
        if (sm.pageW && mobileVp.mobile) { sm.pageW = mobileVp.width; sm.pageH = mobileVp.height; }
        const srcWarnings = [];
        // 交互丢失必须进用户可见 warnings（run2-disclose）：只对 detected>0 且 dropped>0 发一条；
        // 多视图已在 interactionSummary 汇总/去重；中继器自动生成的列绑定按现有口径不计入 detected/converted。
        {
          const ix = interactionSummary || {};
          const ixDetected = Number(ix.detected) || 0;
          const ixConverted = Number(ix.converted) || 0;
          const ixDropped = Number(ix.dropped) || 0;
          const ixSkipped = Number(ix.skipped) || 0;
          const fmtKinds = (obj) => {
            const kinds = Object.entries(obj || {})
              .filter(([, n]) => Number(n) > 0)
              .sort((a, b) => Number(b[1]) - Number(a[1]))
              .map(([k, n]) => `${k} ${Number(n)}`);
            return kinds.length ? `（${kinds.slice(0, 6).join('、')}${kinds.length > 6 ? ' 等' : ''}）` : '';
          };
          if (ixDetected > 0 && (ixDropped > 0 || ixSkipped > 0)) {
            const dropText = fmtKinds(ix.droppedByKind || ix.skippedByKind);
            const skipText = ixSkipped > 0 ? `，另有 ${ixSkipped} 个已跳过自动识别${fmtKinds(ix.skippedOnlyByKind)}` : '';
            const navNote = Number(ix.viewNavLinks) > 0 ? `；另有 ${ix.viewNavLinks} 个多视图切换跳转由工具按视图检测自动生成（不计入以上源页面交互数）` : '';
            srcWarnings.push(`交互还原提示：检测到 ${ixDetected} 个交互，已转换为 ${ixConverted} 个，${ixDropped} 个未转换${dropText}${skipText}${navNote}。未转换的交互不会出现在 Axure 原生稿中，需要手动补；完整交互请用「可交互原页」查看。`);
          }
          const ixListeners = Number(ix.listenerDetected) || 0;
          if (ixListeners > 0) {
            srcWarnings.push(`JS 事件监听未转换：页面有 ${ixListeners} 个由 addEventListener 绑定的脚本事件${fmtKinds(ix.listenersByEvent)}，静态采集无法还原其脚本逻辑，请在 Axure 里手动补交互，或用「可交互原页」演示。`);
          }
        }
        if (sourceEncoding !== 'utf-8') srcWarnings.push(`页面是 ${sourceEncoding} 编码，已自动识别并转换，中文不会乱码。`);
        if (livePage && livePage.missing && livePage.missing.length) srcWarnings.push(`${livePage.missing.length} 个外部资源未能离线打包（可交互原页可能显示不完整）：` + livePage.missing.slice(0, 3).join('、'));
        if (livePage && livePage.failed) srcWarnings.push('可交互原页打包失败：' + livePage.failed);
        if (srcdoc.count) srcWarnings.push(`页面里的 ${srcdoc.count} 个内嵌 iframe（srcdoc）内容已一起提取。`);
        const hiddenBlocks = Array.isArray(sm.hiddenBlocks) ? sm.hiddenBlocks : [];
        if (hiddenBlocks.length) {
          const names = hiddenBlocks.slice(0, 3).map(h => '「' + String(h.text || h.id || h.cls || h.tag || '').slice(0, 12) + '」').join('、');
          srcWarnings.push(`页面有 ${hiddenBlocks.length} 处初始隐藏的内容未纳入原生稿（${names}${hiddenBlocks.length > 3 ? ' 等' : ''}）：需要勾选/切换后才出现的区块不会自动还原，完整行为请用「可交互原页」查看。`);
        }
        const hiddenPlaceholders = Array.isArray(sm.hiddenPlaceholders) ? sm.hiddenPlaceholders : [];
        if (hiddenPlaceholders.length) {
          srcWarnings.push(`页面有 ${hiddenPlaceholders.length} 处初始隐藏的空占位（如校验提示，文案由页面脚本动态写入）未纳入原生稿：静态采集拿不到脚本运行后的文字，完整状态请用「可交互原页」查看。`);
        }
        const fixedBlocks = Array.isArray(sm.fixedBlocks) ? sm.fixedBlocks : [];
        if (fixedBlocks.length) {
          const names = fixedBlocks.slice(0, 3).map(h => '「' + String(h.text || h.id || h.cls || h.type || '').slice(0, 12) + '」').join('、');
          const kinds = [...new Set(fixedBlocks.map(h => h.type))].map(t => t === 'fixed' ? 'fixed' : 'sticky').join('/');
          srcWarnings.push(`页面有 ${fixedBlocks.length} 处 ${kinds} 定位元素（${names}${fixedBlocks.length > 3 ? ' 等' : ''}）：原生稿按初始位置静态还原，滚动时不会固定在视口；需要完整滚动行为请用「可交互原页」。`);
        }
        const expandedScrolls = Array.isArray(sm.expandedScrolls) ? sm.expandedScrolls : [];
        if (expandedScrolls.length) {
          const names = expandedScrolls.slice(0, 3).map(h => '「' + String(h.text || h.id || h.cls || '').slice(0, 12) + '」').join('、');
          srcWarnings.push(`页面有 ${expandedScrolls.length} 处滚动区域已按完整内容展开（${names}${expandedScrolls.length > 3 ? ' 等' : ''}）：Axure 原生稿不保留滚动条，后续内容已随流下移；需要滚动交互请用「可交互原页」查看。`);
        }
        const clippedBlocks = Array.isArray(sm.clippedBlocks) ? sm.clippedBlocks : [];
        if (clippedBlocks.length) {
          const names = clippedBlocks.slice(0, 3).map(h => '「' + String(h.text || h.id || h.cls || '').slice(0, 12) + '」').join('、');
          srcWarnings.push(`页面有 ${clippedBlocks.length} 处滚动/裁剪容器含超出可视区的内容（${names}${clippedBlocks.length > 3 ? ' 等' : ''}）：Axure 原生稿不保留滚动裁剪，内容可能外溢；滚动区域请用「可交互原页」查看。`);
        }
        // 样式兜底（不静默降级）：Axure 原生表达不了的 CSS → 栅格化或纯色兜底，把数量和范围说清楚。
        {
          const fbCounts = (sm.styleFallbackCounts && typeof sm.styleFallbackCounts === 'object') ? sm.styleFallbackCounts : {};
          const fbn = k => Number(fbCounts[k]) || 0;
          const conic = fbn('conic-gradient'), rep = fbn('repeating-gradient'), gun = fbn('gradient-unsupported');
          if (conic) srcWarnings.push(`页面有 ${conic} 处锥形渐变（conic-gradient）：Axure 原生只支持线性/径向渐变，已按首个颜色纯色兜底（不是原生锥形）；完整效果请用「可交互原页」查看。`);
          if (rep) srcWarnings.push(`页面有 ${rep} 处重复渐变（repeating-*-gradient）：Axure 原生渐变不支持重复平铺，已按首个颜色纯色兜底；完整效果请用「可交互原页」查看。`);
          if (gun) srcWarnings.push(`页面有 ${gun} 处渐变无法解析成原生渐变，已按首个颜色纯色兜底；完整效果请用「可交互原页」查看。`);
          const bstyle = fbn('border-style'), bside = fbn('border-sides');
          if (bstyle) srcWarnings.push(`页面有 ${bstyle} 处虚线/点线边框：Axure 原生描边没有虚实样式，已按实线近似还原；完整效果请用「可交互原页」查看。`);
          if (bside) srcWarnings.push(`页面有 ${bside} 处逐边颜色或线宽不同的边框：Axure 原生描边只有一个颜色/线宽槽位，已按首边颜色/线宽近似还原。`);
          const crc = fbn('corner-radii');
          if (crc) srcWarnings.push(`页面有 ${crc} 处四角圆角半径不一致：Axure 原生圆角只有一个槽位，已按最大圆角近似还原。`);
          const ms = fbn('multi-shadow');
          if (ms) srcWarnings.push(`页面有 ${ms} 处多重阴影：Axure 外阴影/内阴影各只有一个槽位，多层阴影已按位图还原（阴影不可再在 Axure 里逐层调整）。`);
          const ts = fbn('transform-scale');
          if (ts) srcWarnings.push(`页面有 ${ts} 处 CSS 缩放/斜切变换：Axure 原生只有旋转，缩放/斜切已按变换后的外接框近似还原。`);
          const bi = fbn('background-image');
          if (bi) srcWarnings.push(`页面有 ${bi} 处元素级背景图未能提取（跨域或资源不可读），已按底色兜底；完整效果请用「可交互原页」查看。`);
        }
        if (mobileVp.mobile) srcWarnings.push(`按移动端视口 ${mobileVp.width}×${mobileVp.height} 出稿。`);
        // 中继器自动生成的交互（表头排序/分页/筛选/数据行绑定）已写入产物；复评里 u8「38 detected → 0 converted」
        // 被误读为「没有可用交互」——把自动生成数单列 repeaterAuto 并在 warnings 说明，不改 converted 口径（诚实统计）。
        const repeaterAuto = (built.nativeRepeaters || []).reduce((n, r) => n + (Array.isArray(r.planInteractions) ? r.planInteractions.length : 0), 0);
        if (interactionSummary && typeof interactionSummary === 'object') interactionSummary.repeaterAuto = repeaterAuto;
        if (repeaterAuto > 0) srcWarnings.push(`另有 ${repeaterAuto} 个中继器交互（表头排序/分页/筛选/数据行绑定）由「表格→中继器」自动生成并已写入产物，不计入以上源页面交互数（converted）。`);
        const tableSkips = Array.isArray(sm.nativeTableSkipped) ? sm.nativeTableSkipped : [];
        if (tableSkips.length) {
          const uniq = Array.from(new Set(tableSkips.map(x => x.name).filter(Boolean)));
          srcWarnings.push(`页面有 ${uniq.length || tableSkips.length} 个表格内含按钮/链接/表单控件（${uniq.slice(0, 3).map(n => '「' + n + '」').join('、')}${uniq.length > 3 ? ' 等' : ''}）：为保住这些交互控件已按形状组还原，不作为 Axure 原生表格；文字内容与控件都在，但不能像原生表格一样整体增删行列。`);
        }
        // M2：中继器行交互/行内控件未还原项逐条透出（不静默降级）。
        const repeaterWarnings = [];
        for (const r of (built.nativeRepeaters || [])) {
          for (const w of (Array.isArray(r.warnings) ? r.warnings : [])) {
            const text = typeof w === 'string' ? w : (w?.message || JSON.stringify(w));
            if (text && !repeaterWarnings.includes(text)) repeaterWarnings.push(text);
          }
        }
        if (repeaterWarnings.length) {
          srcWarnings.push(...repeaterWarnings.slice(0, 12));
          if (repeaterWarnings.length > 12) srcWarnings.push(`另有 ${repeaterWarnings.length - 12} 条中继器未还原提示，见 nativeRepeaters 报告。`);
        }
        if (built.rpVersionUsed === 9 && (Number(sm.nativeTableInteractive) || 0) > 0) {
          srcWarnings.push(`已按 Axure 9 生成：Axure 9 不支持原生中继器的行内控件绑定、行展开、表头排序、筛选与分页（涉及 ${sm.nativeTableInteractive} 个交互表格），这些表格按形状组静态还原；需要原生行交互请选择 Axure 11。`);
        }
        // M4a 语义布局：未覆盖区域（仍为绝对定位/未语义化）必须明示，不静默。
        // 多视图时收集每页 summary 里的 layoutUncovered（按名称+文本去重）。
        {
          const layoutUncovered = [];
          const seenUncovered = new Set();
          for (const pg of pages) {
            const list = pg && pg.summary && Array.isArray(pg.summary.layoutUncovered) ? pg.summary.layoutUncovered : [];
            for (const u of list) {
              const key = String((u && (u.name || u.text)) || '') + '|' + String((u && u.cls) || '');
              if (seenUncovered.has(key)) continue;
              seenUncovered.add(key);
              layoutUncovered.push(u);
            }
          }
          if (layoutUncovered.length) {
            const shown = layoutUncovered.slice(0, 4).map(u => '「' + String((u && (u.name || u.text)) || (u && u.tag) || '未命名区域').slice(0, 16) + '」').join('、');
            const reasons = [...new Set(layoutUncovered.map(u => u && u.reason === 'absolute' ? 'absolute/fixed 绝对定位' : '带边界但未识别为卡片'))].join('、');
            srcWarnings.push(`页面有 ${layoutUncovered.length} 处未覆盖区域仍为绝对定位/未语义化（${shown}${layoutUncovered.length > 4 ? ' 等' : ''}）：${reasons}；这些区域只按绝对坐标还原，改宽/改文案后不会自动重排。`);
          }
        }
        // M4b：表单校验/弹窗行为降级项（谓词/控件类型做不到的）如实展示，不静默失败
        for (const w of (Array.isArray(sm.formModalWarnings) ? sm.formModalWarnings : [])) {
          if (w && !srcWarnings.includes(String(w))) srcWarnings.push(String(w));
        }

        const readableName = built.rpPath
          ? (publishReadable(built.rpPath, pageTitle || 'HTML 导入') || basename(built.rpPath))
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
        if (job) { job.status = 'done'; job.done = true; job.rpName = readableName; job.rpVersionUsed = built.rpVersionUsed ?? null; job.rpWarning = built.rpWarning || ''; }
        pushHistoryMaybe({
          id: jobId || stamp,
          kind: 'html',
          status: 'done', state: 'done',
          title: pageTitle || 'HTML 导入',
          source: pageTitle || 'HTML 导入',
          rpName: readableName,
          htmlName: basename(htmlPath),
          preview: built.rpPath
            ? ('/api/preview?name=' + encodeURIComponent(String(pageTitle || 'HTML 导入').slice(0, 16)))
            : null,
          rpBytes: built.rpBytes || 0,
          rpVersionUsed: built.rpVersionUsed,
          rpWarning: built.rpWarning || '',
          // M4a：转换告警（含语义布局未覆盖区域）随历史保存，回看历史时仍能看到，不静默丢提示
          warnings: srcWarnings,
          pages: pages.length,
          nodes: sm.nodeCount || 0,
          images: sm.imageCount || 0,
          fullPage: fullPageName,
          interactionSummary,
          livePage: livePage ? { url: livePage.url || null, dir: livePage.dir || null, assets: livePage.assets || 0, missing: livePage.missing || [] } : null,
          scroll: sm.dynamic ? { steps: sm.dynamic.steps, h: sm.dynamic.scrollHeight, atBottom: sm.dynamic.atBottom } : null,
          seconds: Math.round((Date.now() - t0) / 100) / 10,
          time: new Date().toISOString(),
        });
        timings.total = Date.now() - t0;
        usageAction('run_tool', { tool: 'html-to-axure', ok: true });
        usageAction('save_result', { tool: 'html-to-axure', ok: true });
        console.log(`[timing] ${basename(htmlPath)} total=${timings.total}ms ` +
          `read=${timings.read} first=${timings.first} detectViews=${timings.detectViews} ` +
          `views=${timings.views} merge=${timings.merge} compile=${timings.compile} pack=${timings.pack}`);
        send(res, 200, {
          ok: true,
          auditOk: built.ok,
          ...built,
          rpName: readableName,
          title: pageTitle,
          htmlName: basename(htmlPath),
          preview: internalTask ? null : previewB64,
          warnings: srcWarnings,
          interactionSummary,
          livePage: livePage ? { url: livePage.url || null, dir: livePage.dir || null, indexPath: livePage.indexPath || null, assets: livePage.assets || 0, missing: livePage.missing || [], failed: livePage.failed || '' } : null,
          encoding: sourceEncoding,
          source: {
            name: pageTitle || 'HTML 导入',
            encoding: sourceEncoding,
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
        if (jobId) setTimeout(() => JOBS.delete(jobId), 120000);
      } catch (e) {
        if ((e && e.canceled) || (job && job.canceled)) {
          // 用户主动取消：不是错误，也不要写进历史
          try { if (job) killJobChildren(job); } catch { /* 已经清干净了 */ }
          if (jobId) { JOBS.delete(jobId); removeHistoryById(jobId); }
          return send(res, 200, { ok: false, canceled: true, error: '已取消' });
        }
        console.error('[import-html] failed:', (e && e.stack) || e);
        usageAction('run_tool', { tool: 'html-to-axure', ok: false });
        const ep = errorPayload(e, '网页转换没成功。点「重转一次」再试一次；还不行就换一个网页。');
        if (job) { job.status = 'failed'; job.done = true; job.error = ep.error || '网页转换没成功'; }
        if (jobId) pushHistoryMaybe({
          id: jobId, kind: 'html', status: 'failed', state: 'failed',
          title: String(body.name || 'HTML 导入').replace(/^import-|\.[a-z0-9]+$/gi, '') || 'HTML 导入',
          source: String(body.name || 'HTML 导入'), err: ep.error || '网页转换没成功',
          error: ep.error || '网页转换没成功', time: new Date().toISOString(),
        });
        send(res, (e && e.status) || (ep.code === 'E_NO_CONTENT' ? 400 : 500), ep);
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
        // 没传 jobId 时按 import-<stamp>.html 推出同一个产物目录 html-<stamp>，重转才能重建 page_1.spec.json
        const derived = (nm.match(/^import-([a-z0-9]+)\.html?$/i) || [])[1] || '';
        const jobId = String(body.jobId || derived || '');
        const data = await buildRpFromHtmlPage(html, nm.replace(/\.html?$/i, ''), jobId, body.rpVersion);
        // 重转成功后刷新历史（同 id 覆盖），确保 rpVersionUsed/rpWarning 与任务一致
        if (jobId) pushHistory({
          id: jobId, kind: 'html', title: data.title || data.source?.name || nm.replace(/\.html?$/i, ''),
          source: data.title || data.source?.name || nm.replace(/\.html?$/i, ''),
          rpName: data.rpName || null, htmlName: nm, rpBytes: data.rpBytes || 0,
          preview: data.rpName ? '/api/preview?name=' + encodeURIComponent(String(data.rpName).replace(/\.rp$/i, '')) : null,
          pages: data.source?.pages || 1, nodes: data.source?.nodes || 0,
          rpVersionUsed: data.rpVersionUsed, rpWarning: data.rpWarning || '',
          seconds: Math.round((Date.now() - t0) / 100) / 10, time: new Date().toISOString(),
        });
        return send(res, 200, { ...data, fromHtml: nm, elapsedMs: Date.now() - t0 });
      } catch (e) {
        return send(res, e.status || 500, errorPayload(e, '重新生成原型没成功。点「重转一次」再试一次；还不行就换一个网页。'));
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
    if (req.method === 'POST' && path === '/api/open-live') {
      const body = await readBody(req);
      const idx = resolve(String(body.index || ''));
      const root = resolve(OUT);
      if (!(idx === root || idx.startsWith(root + sep)) || basename(idx) !== 'index.html' || !existsSync(idx)) {
        return send(res, 404, { ok: false, error: '可交互原页不在了，请重新转换一次。' });
      }
      const ok = openPath(idx);
      if (!ok) return send(res, 500, { ok: false, error: '没能打开系统默认浏览器。请手动打开这个文件。' });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/open-html') {
      const body = await readBody(req);
      // 文件夹来源任务：按当前服务地址生成一份入口 HTML（资源指向 /src/<previewKey>/…）再打开，
      // 重启后/换端口也能在系统浏览器里看到完整资源（需要本服务在运行）。
      if (body.taskId && body.versionId) {
        let task = null;
        try { task = taskStore.getTask(String(body.taskId)); } catch { task = null; }
        const ver = task && (task.versions || []).find((v) => v.id === String(body.versionId));
        const src = ver && ver.source;
        if (src && src.siteDir && src.entry) {
          try {
            const buf = buildFolderConvertHtml({ outRoot: OUT, source: src, origin: `http://127.0.0.1:${PORT}` });
            const name = 'import-folder-' + randomBytes(6).toString('hex') + '.html';
            const f = join(OUT, name);
            writeFileSync(f, buf);
            if (process.env.PROTO_OPEN_NOOP === '1') return send(res, 200, { ok: true, file: name, path: f, noop: true });
            const ok = openPath(f);
            if (!ok) return send(res, 500, { ok: false, error: '没能打开系统默认浏览器。请手动打开这个文件，或在系统设置里检查默认浏览器。' });
            return send(res, 200, { ok: true, file: name, path: f });
          } catch (e) {
            return send(res, Number.isFinite(e && e.status) ? e.status : 500, { ok: false, code: (e && e.code) || 'E_OPEN_FAILED', error: (e && e.message) || '生成可打开的原网页失败' });
          }
        }
        // 非文件夹任务（新任务 API / legacy）：源 html 在版本目录或预览目录里，不在 OUT 根（旧代码按 OUT/<basename> 找 → 404 文件不在了）。
        if (src) {
          const cands = [];
          if (src.htmlPath) cands.push(String(src.htmlPath));
          if (src.previewKey) {
            cands.push(join(OUT, String(src.previewKey), basename(String(src.htmlName || 'source.html'))));
            cands.push(join(OUT, String(src.previewKey), 'source.html'));
          }
          cands.push(join(OUT, String(body.taskId), String(body.versionId), 'source.html'));
          const hit = cands.find((x) => x && existsSync(x));
          if (hit) {
            if (process.env.PROTO_OPEN_NOOP === '1') return send(res, 200, { ok: true, file: basename(hit), path: hit, noop: true });
            const ok = openPath(hit);
            if (!ok) return send(res, 500, { ok: false, error: '没能打开系统默认浏览器。请手动打开这个文件，或在系统设置里检查默认浏览器。' });
            return send(res, 200, { ok: true, file: basename(hit) });
          }
        }
      }
      const f = join(OUT, basename(body.file || ''));
      if (!existsSync(f)) return send(res, 404, { error: '文件不在了' });
      if (process.env.PROTO_OPEN_NOOP === '1') return send(res, 200, { ok: true, file: basename(f), path: f, noop: true });
      const ok = openPath(f);
      if (!ok) return send(res, 500, { ok: false, error: '没能打开系统默认浏览器。请手动打开这个文件，或在系统设置里检查默认浏览器。' });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/generate') {
      const body = await readBody(req);
      if (!body.prompt || !body.prompt.trim()) return send(res, 400, { error: '请先写需求' });
      let cfg = loadConfig();
      // 本次请求临时指定生成策略（不改磁盘配置）：设置面板与「生成方式」对照测试都靠它。
      if (body.aiMode && ['auto', 'spec', 'chunked', 'single'].includes(String(body.aiMode))) {
        cfg = { ...cfg, aiMode: String(body.aiMode) };
      }
      if (body.aiSpecMode === false) cfg = { ...cfg, aiSpecMode: false };
      if (body.aiSpecMode === true) cfg = { ...cfg, aiSpecMode: true };
      // 对照：关掉需求优先（不谈清单），用来量「有清单 vs 没清单」的差距
      if (body.aiReqFirst === false) cfg = { ...cfg, aiReqFirst: false };
      if (body.aiReqFirst === true) cfg = { ...cfg, aiReqFirst: true };
      const t0 = Date.now();

      /* 只出 HTML（第一步） */
      if (body.stage === 'html') {
        const hJob = String(body.jobId || '').slice(0, 64);
        if (hJob) { beginJob(hJob); stageOf(hJob, 'read'); } // 真实阶段：模型正在写网页
        const h = await generateHtml(cfg, body.prompt.trim(), { jobId: hJob || undefined, rpVersion: body.rpVersion, noConvert: true, resume: !!body.resume, designOverrides: body.designOverrides });
        if (hJob) stageOf(hJob, 'extract'); // 网页写完
        const title = (h.html.match(/<title[^>]*>([^<]{1,40})<\/title>/i) || [])[1] || body.prompt.trim().slice(0, 20);
        const relName = basename(h.htmlPath);
        pushHistory({
          id: h.jobId, kind: 'prompt', stage: 'html',
          title: title.trim(), source: body.prompt.trim(),
          htmlName: relName,
          mode: h.mode, strategy: h.mode === 'spec' ? '规格渲染' : h.mode === 'chunked' ? '分块生成' : '单次生成',
          stats: h.stats,
          seconds: Math.round((Date.now() - t0) / 100) / 10,
          time: new Date().toISOString(),
        });
        usageAction('run_tool', { tool: 'ai-draft', ok: true });
        return send(res, 200, {
          ok: true, stage: 'html', jobId: h.jobId, htmlName: relName, title: title.trim(), elapsedMs: Date.now() - t0,
          mode: h.mode, chunked: !!h.chunked, warnings: h.warnings || [], stats: h.stats, specPath: h.specPath,
          repaired: (h.repairs || []).length, tried: h.tried || [], verify: h.verify || null, repairs: h.repairs || [],
          coverage: h.coverage || null, req: h.req ? { items: h.req.items, pageCount: h.req.pageCount } : null, reqRepairs: h.reqRepairs || [],
          design: h.spec ? designRow(h.spec) : null, visual: h.visual || null,
        });
      }

      let result;
      if (body.useHtml) {
        /* 从已有 HTML 继续转 */
        const f = join(OUT, String(body.useHtml).replace(/[\/\\]/g, ''));
        if (!existsSync(f)) return send(res, 404, { ok: false, error: '这个 HTML 已经不在了' });
        const useName = String(body.useHtml).replace(/[\/\\]/g, '');
        const derived = (useName.match(/^import-([a-z0-9]+)\.html?$/i) || [])[1] || '';
        const jobId = String(body.jobId || derived || '');
        const data = await buildRpFromHtmlPage(readFileSync(f, 'utf8'), useName.replace(/\.html?$/i, ''), jobId, body.rpVersion);
        if (jobId) pushHistory({
          id: jobId, kind: 'html', title: data.title || data.source?.name || useName.replace(/\.html?$/i, ''),
          source: data.title || data.source?.name || useName.replace(/\.html?$/i, ''),
          rpName: data.rpName || null, htmlName: useName, rpBytes: data.rpBytes || 0,
          preview: data.rpName ? '/api/preview?name=' + encodeURIComponent(String(data.rpName).replace(/\.rp$/i, '')) : null,
          pages: data.source?.pages || 1, nodes: data.source?.nodes || 0,
          rpVersionUsed: data.rpVersionUsed, rpWarning: data.rpWarning || '',
          seconds: Math.round((Date.now() - t0) / 100) / 10, time: new Date().toISOString(),
        });
        return send(res, 200, data);
      }

      /* 先生成 HTML，再转 Axure（第二步，用户能看到中间产物） */
      const aiJobId = String(body.jobId || '').slice(0, 64);
      if (aiJobId) { beginJob(aiJobId); stageOf(aiJobId, 'read'); } // 真实阶段：模型正在理解/写网页
      const h = await generateHtml(cfg, body.prompt.trim(), {
        jobId: aiJobId || undefined, rpVersion: body.rpVersion, noConvert: !!body.htmlOnly, resume: !!body.resume,
        designOverrides: body.designOverrides,
      });
      if (aiJobId) stageOf(aiJobId, 'extract'); // 网页已生成，开始拆成元件
      const relName = basename(h.htmlPath);
      if (body.htmlOnly) {
        usageAction('run_tool', { tool: 'ai-draft', ok: true });
        return send(res, 200, {
          ok: true, stage: 'html', jobId: h.jobId, htmlName: relName, elapsedMs: Date.now() - t0,
          mode: h.mode, chunked: !!h.chunked, warnings: h.warnings || [], stats: h.stats, specPath: h.specPath,
          repaired: (h.repairs || []).length, tried: h.tried || [],
          coverage: h.coverage || null, req: h.req ? { items: h.req.items, pageCount: h.req.pageCount } : null, reqRepairs: h.reqRepairs || [],
          design: h.spec ? designRow(h.spec) : null, visual: h.visual || null,
        });
      }
      const built = h.built || await buildRpFromHtmlPage(h.html, body.prompt.trim().slice(0, 30), String(body.jobId || ''), body.rpVersion);
      const pretty = built.rpName || '';
      pushHistory({
        id: built.jobId || h.jobId, kind: 'prompt', stage: 'axure',
        title: (built.source && built.source.name) || h.jobId, source: body.prompt.trim(),
        rpName: pretty, htmlName: relName,
        mode: h.mode, strategy: h.mode === 'spec' ? '规格渲染' : h.mode === 'chunked' ? '分块生成' : '单次生成',
        stats: h.stats, seconds: Math.round((Date.now() - t0) / 100) / 10,
        preview: pretty ? '/api/preview?name=' + encodeURIComponent(pretty.replace(/\.rp$/i, '')) : null,
        rpBytes: built.rpBytes || 0, pages: (built.source && built.source.pages) || 1,
        nodes: (built.source && built.source.nodes) || 0,
        rpVersionUsed: built.rpVersionUsed, rpWarning: built.rpWarning || '',
        time: new Date().toISOString(),
      });
      usageAction('run_tool', { tool: 'ai-draft', ok: true });
      return send(res, 200, {
        ...built, htmlName: relName, elapsedMs: Date.now() - t0,
        mode: h.mode, chunked: !!h.chunked, warnings: h.warnings || [], stats: h.stats, specPath: h.specPath,
        repaired: (h.repairs || []).length, tried: h.tried || [],
        verify: h.verify ? { ok: h.verify.ok, accepted: h.verify.accepted, soft: h.verify.soft || [], visual: h.verify.visual || null } : null,
        coverage: h.coverage || null, req: h.req ? { items: h.req.items, pageCount: h.req.pageCount } : null, reqRepairs: h.reqRepairs || [],
        design: h.spec ? designRow(h.spec) : null, visual: h.visual || null,
      });
    }
    /* 生成前预览设计设定：抽需求 + 规划，只回清单与规格/令牌，不渲染、不转换 */
    if (req.method === 'POST' && path === '/api/preview-design') {
      try {
        const body = await readBody(req);
        const prompt = String(body.prompt || '').trim();
        if (!prompt) return send(res, 400, { ok: false, error: '请先写需求' });
        const cfg = loadConfig();
        const jobId = String(body.jobId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || randomUUID().slice(0, 8);
        let reqObj = null;
        let reqError = '';
        try { reqObj = await extractRequirements(cfg, prompt, jobId); } catch (e) { reqError = (e && e.message) || String(e); }
        const planText = reqObj ? prompt + '\n\n' + reqBriefText(reqObj) : prompt;
        const raw = await askModelJson(cfg, SPEC_MD(), planText, { maxTokens: 8192, temperature: 0.2, label: 'plan', jobId });
        let spec = normalizeSpec(raw, prompt);
        spec = splitOversizedPages(spec);
        const dir = join(OUT, 'page-' + jobId);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, '1-plan.json'), JSON.stringify(spec, null, 2), 'utf8');
        if (reqObj) writeFileSync(join(dir, '0-requirements.json'), JSON.stringify(reqObj, null, 2), 'utf8');
        return send(res, 200, {
          ok: true, jobId, req: reqObj, reqError, spec, pages: spec.pages.length,
          design: designRow(spec),
          warnings: reqObj ? [] : ['需求抽取失败：' + (reqError || '未知原因') + '，渲染时无法逐条核验覆盖率'],
        });
      } catch (e) {
        return send(res, 500, { ok: false, error: (e && e.message) || String(e) });
      }
    }
    /* 改规格本地重渲染：不重跑模型，只重新渲染（规格文件随任务保存，可反复调） */
    if (req.method === 'POST' && path === '/api/rerender-spec') {
      try {
        const body = await readBody(req);
        const cfg = loadConfig();
        // 规格不合法（pages 全被过滤掉、字段全缺）属于输入问题，返 400 让前端说人话，不落到 500
        let spec = null;
        let specErr = '';
        try {
          spec = body.spec && Array.isArray(body.spec.pages) ? normalizeSpec(body.spec, '重渲染') : null;
        } catch (e) { specErr = (e && e.message) || String(e); }
        const wantJob = String(body.jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!spec && wantJob) {
          const f = join(OUT, 'page-' + wantJob, '1-plan.json');
          if (existsSync(f)) {
            const j = parseLastJson(readFileSync(f, 'utf8'));
            try {
              if (j && Array.isArray(j.pages)) spec = normalizeSpec(j, '重渲染');
            } catch (e) { specErr = (e && e.message) || String(e); }
          }
        }
        if (!spec) return send(res, 400, { ok: false, error: specErr || '没有可用的规格：body.spec 或已存在的 jobId 二者给一个' });
        // 设计设定改了（用户在前端直接改主色/侧栏宽/卡片列数）：只合并令牌重渲染，不重跑模型
        const ov = body.overrides && typeof body.overrides === 'object' ? body.overrides : {};
        if ((ov.designTokens && typeof ov.designTokens === 'object') || (ov.layout && typeof ov.layout === 'object')) {
          spec = {
            ...spec,
            designTokens: { ...(spec.designTokens || {}), ...(ov.designTokens || {}) },
            layout: { ...(spec.layout || {}), ...(ov.layout || {}) },
          };
          try { spec = normalizeSpec(spec, '重渲染'); } catch (e) { specErr = (e && e.message) || String(e); }
          if (!spec) return send(res, 400, { ok: false, error: '改后的设计设定不合法：' + specErr });
        }
        const jobId = wantJob || randomUUID().slice(0, 8);
        const dir = join(OUT, 'page-' + jobId);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, '1-plan.json'), JSON.stringify(spec, null, 2), 'utf8');
        const rendered = renderSpecHtml(spec);
        writeFileSync(join(dir, '3-assemble.html'), rendered.html, 'utf8');
        const htmlName = 'spec-' + jobId + '.html';
        writeFileSync(join(OUT, htmlName), rendered.html, 'utf8');
        const structural = checkPrototypeHtml(rendered.html, rendered.stats.blocks);
        // 重渲染后对着同一份需求清单再核一次；默认只用规则判定（不额外调模型），要模型复核就传 verifyModel
        const reqObj = loadReq(jobId);
        let coverage = null;
        if (reqObj) {
          try { coverage = await checkCoverage(cfg, reqObj, spec, rendered.html, jobId, { model: !!body.verifyModel }); } catch (e) { /* 核验失败不影响重渲染本身 */ }
        }
        return send(res, 200, {
          ok: true, jobId, htmlName, stats: rendered.stats,
          warnings: rendered.warnings, structural, coverage, design: designRow(spec),
          req: reqObj ? { items: reqObj.items, pageCount: reqObj.pageCount } : null,
          elapsedMs: 0,
        });
      } catch (e) {
        return send(res, 500, { ok: false, error: (e && e.message) || String(e) });
      }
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
      const ch = 'caiye';
      const site = `https://www.jianqingteng.com/qingtengfang/app/caiye?c=${ch}`;
      const uiLang = res.caiyeLang === 'en-US' ? 'en-US' : 'zh-CN';
      const changelog = `https://www.jianqingteng.com/qingtengfang/${uiLang === 'en-US' ? 'en/changelog' : 'changelog'}?c=${ch}`;
      return send(res, 200, {
        app: '裁页入画',
        version: appVersion() || APP_VERSION,
        buildTime: BUILD_TIME,
        platform: process.platform,
        platformLabel: IS_WIN ? 'Windows' : (IS_MAC ? 'macOS' : 'Linux'),
        arch: process.arch,
        node: process.version,
        electron: false,
        outDir: OUT,
        dataDir: DATA_DIR,
        total: rows.length,
        done: rows.length - failed,
        failed,
        since: rows.length ? rows[rows.length - 1].time : null,
        site,
        changelog,
        releases: 'https://github.com/GinKingteng/caiye-ruhua/releases',
        feedback: 'https://github.com/GinKingteng/caiye-ruhua/issues',
        // 匿名使用统计当前是否启用（只读状态，供设置页显示）
        usageEnabled: !!(usage && usage.isEnabled()),
        usageStats: !!(usage && usage.isEnabled()),
        language: res.caiyeLang,
      });
    }
    if (req.method === 'GET' && path === '/api/logs') {
      const u = new URL(req.url, 'http://x');
      const limit = Math.min(200, Number(u.searchParams.get('limit') || 80) || 80);
      const h = queryHistory({ page: 1, size: 100000 });
      const rows = (h.items || []).slice(0, limit).map(r => {
        const st = String(r.state || (r.error ? 'fail' : 'done'));
        return {
          time: r.time, kind: r.kind, title: r.title || r.rpName || '',
          seconds: r.seconds, state: st, status: st,
          pages: r.pages, rpBytes: r.rpBytes, error: r.error || null,
        };
      });
      return send(res, 200, { version: appVersion() || APP_VERSION, items: rows });
    }
    if (req.method === 'GET' && path === '/api/doctor') {
      const cfg = loadConfig();
      const r = await run(effectivePython(cfg), [join(VENDOR, 'scripts', 'proto.py'), 'doctor'], { env: pythonEnv(cfg) });
      const out = (r.out + r.err).slice(0, 4000);
      // 真正探一次 AI 接口是否可达：不可达时测试连接必须给出 ok:false + 人话原因
      let aiOk = false, aiError = '', model = '';
      try {
        const ai = activeModel(cfg) || {};
        const base = String(ai.base || cfg.apiBase || 'https://api.deepseek.com').trim();
        const key = String(ai.key || cfg.apiKey || '').trim();
        model = String(ai.model || cfg.model || '').trim();
        if (!key) throw Object.assign(new Error('no key'), { code: 'NO_KEY' });
        const u = new URL(base || 'https://api.deepseek.com');
        const probeUrl = u.pathname && u.pathname !== '/' ? base.replace(/\/+$/, '') + '/models' : base.replace(/\/+$/, '') + '/v1/models';
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        try {
          const resp = await fetch(probeUrl, {
            method: 'GET', signal: ctrl.signal,
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
          });
          // 401/403 说明网络通了但 key 不对；其余非 2xx 视为不可达
          if (resp.status === 401 || resp.status === 403) { aiOk = false; aiError = 'AI 服务连上了，但密钥不对或没有权限。请到设置里重新填写 API Key。'; }
          else if (resp.ok) aiOk = true;
          else { aiOk = false; aiError = `AI 服务返回异常（HTTP ${resp.status}）。请稍后再试，或到设置里检查服务地址。`; }
        } finally { clearTimeout(timer); }
      } catch (e) {
        aiOk = false;
        const code = e && (e.code || e.cause && e.cause.code);
        if (code === 'NO_KEY') aiError = '还没填 AI 密钥。请到设置里填写 API Key 后再测试连接。';
        else if (e && e.name === 'AbortError') aiError = '连接 AI 服务超时（5 秒没响应）。请检查网络或到设置里确认服务地址。';
        else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') aiError = '找不到 AI 服务地址。请检查网络，或到设置里确认服务地址是否填写正确。';
        else if (code === 'ECONNREFUSED' || code === 'ECONNRESET') aiError = '连不上 AI 服务（连接被拒绝）。请确认服务已启动、地址端口正确。';
        else aiError = '连接 AI 服务失败。请检查网络或到设置里确认 AI 服务地址与密钥。';
      }
      const baseOk = r.code === 0;
      const ok = baseOk && aiOk;
      const error = !baseOk ? '本地体检没通过：转换环境缺少组件，请查看下方输出或重新安装。' : (aiOk ? '' : aiError);
      return send(res, 200, { ok, baseOk, aiOk, aiError: aiError || '', model, error, out });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[route] unhandled:', (e && e.stack) || e);
    return send(res, (e && e.status) || 500, errorPayload(e, '操作没成功，请稍后再试一次。'));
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
  try { if (process.env.PROTO_DISABLE_TASK_WORKER !== '1') taskWorker.start(); } catch (e) { console.error('[task-worker] start failed:', e && e.message); }
  // 匿名使用统计：start() 入队 launch 并异步上报；active_start(open) 标记本次进程的首次活跃区间
  try {
    if (usage) { usage.start(); usage.activeStart('open'); }
  } catch (e) { try { console.error('[usage] start failed:', e && e.message); } catch {} }
});

async function detectViews(htmlPath, baseOpts, sharedBrowser = null) {
  // 通用探测：找同构可点击兄弟组 → 点它 → 看它自己是否变成「选中态」→ 内容是否跟着换。
  // 选中态用 active/selected/aria-selected 等通用标记判断，不依赖任何具体属性名。
  // 多个组都像导航时，取最靠上的那一个（主视图导航通常在页面顶部）。
  // 注意：不少页面（如纯 JS 渲染的 SPA）点击 tab 后会重建整个工具条节点——不能再靠
  // 点击前打在旧节点上的 data-zi-* 标记，必须用「稳定路径 + 文案」在每次渲染后重新定位。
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
      const pathOf = (el) => {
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
        return parts.join(' > ');
      };
      const groups = [];
      // 分页器 / 筛选控件不是「视图导航」：点它们只是翻页或过滤同一份内容。
      // 以前把 data-page 分页按钮、城市筛选芯片当成视图，整页被克隆成多份
      //（u4 分页 3 页、u7 城市筛选 6 页、u2 月付/年付 2 页等）。真正的多视图
      //（tab/tablist、spa-tabs、baseline-full、seg 切换）不命中下面这些语义标记。
      const normTx = (x) => String(x && (x.innerText || x.getAttribute('aria-label') || '') || '').replace(/\\s+/g, ' ').trim();
      const clsIdOf = (n) => String((n && n.className) || '') + ' ' + String((n && n.id) || '');
      const pagerFilterOf = (el, clicky) => {
        for (let cur = el, depth = 0; cur && cur !== document.body && depth < 4; cur = cur.parentElement, depth++) {
          const c = clsIdOf(cur);
          const al = String(cur.getAttribute('aria-label') || '');
          if (cur.hasAttribute('data-pagination') || /(^|[-_\\s])(pager|pagination|paging|pager-ctrl|pagination-ctrl)([-_\\s]|$)/i.test(c)) return 'pagination';
          if (/分页|页码|上一页|下一页/.test(al)) return 'pagination';
          if (cur.hasAttribute('data-filter') || cur.hasAttribute('data-filters') || cur.hasAttribute('data-facet') ||
              /(^|[-_\\s])(filters?|filter-row|filter-bar|filter-chips|filter-list|chips?|chip-tabs|chip-list|chip-row|facets?|tag-list)([-_\\s]|$)/i.test(c)) return 'filter';
          if (/筛选|过滤/.test(al) && /group|tablist|list/i.test(String(cur.getAttribute('role') || ''))) return 'filter';
        }
        let pagerAttr = 0, filterAttr = 0, numeric = 0, navWord = 0;
        for (const k of clicky) {
          const t = normTx(k);
          if (k.hasAttribute('data-page')) pagerAttr++;
          if (['data-filter','data-city','data-type','data-tag','data-category','data-facet','data-sort'].some((a) => k.hasAttribute(a))) filterAttr++;
          if (/(^|[-_\\s])(pg|page-btn|pager-btn)([-_\\s]|$)/i.test(String(k.className || ''))) pagerAttr++;
          if (/^\\d+$/.test(t)) numeric++;
          if (/上一页|下一页|上页|下页|首页|末页/.test(t) || /^(?:‹|«|<|prev|next)(?:\\s|$)/i.test(t)) navWord++;
        }
        if (pagerAttr >= 1 && (numeric >= 1 || navWord >= 1)) return 'pagination';
        if (numeric >= 2 && navWord >= 1) return 'pagination';
        if (filterAttr >= Math.max(2, Math.ceil(clicky.length * 0.6))) return 'filter';
        // 状态切换组（aria-pressed 按钮组 / 共用同一状态 data-* 的按钮组，如 u2 的月付/年付）不是页面级视图：
        // 它切的是同一页里的状态（价格/文案/面板），应留在单页里由探针采集文本/显隐变化。
        try {
          if (clicky.every(k => k.hasAttribute('aria-pressed'))) return 'toggle';
          const stateAttr = /^data-(billing|period|plan|cycle|pricing|mode|option|toggle|switch|theme)(-|$)/i;
          if (clicky.every(k => Array.from(k.attributes || []).some(a => stateAttr.test(a.name)))) return 'toggle';
        } catch (e) {}
        return '';
      };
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
          if (pagerFilterOf(el, clicky)) continue;
          el.__ziClicky = clicky;
          groups.push(el);
        }
      }
      const inner = groups.filter(el => !groups.some(o => o !== el && el.contains(o)));
      return JSON.stringify(inner.slice(0, 10).map((el, gi) => {
        const r = el.getBoundingClientRect();
        const ks = el.__ziClicky || [...el.children];
        return { g: gi, n: ks.length, y: Math.round(r.top), cls: String(el.className || '').slice(0, 40),
          items: ks.map((k, i) => ({ i, path: pathOf(k), name: String(k.innerText || k.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 24) })) };
      }));
    })()`, { timeoutMs: 30000 });

    const ACTIVE = `(el) => {
      if (!el) return false;
      const cls = ((el.className || '') + ' ' + ((el.parentElement && el.parentElement.className) || '')).toLowerCase();
      if (/(^|\\s)(active|selected|current|is-active|is-selected|chosen|on)(\\s|$)/.test(cls)) return true;
      if (el.getAttribute('aria-selected') === 'true') return true;
      if (el.getAttribute('aria-pressed') === 'true') return true;
      if (el.hasAttribute('aria-current') && el.getAttribute('aria-current') !== 'false') return true;
      return false;
    }`;
    const findExpr = `(info) => {
      let el = null;
      try { el = document.querySelector(info.path); } catch (e) { el = null; }
      if (!el || !el.isConnected) {
        const norm = s => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 24);
        const cands = [...document.querySelectorAll('button,[role="tab"],a,[onclick]')].filter(x => {
          const r = x.getBoundingClientRect();
          if (r.width < 24 || r.height < 14) return false;
          const cs = getComputedStyle(x);
          const clickable = cs.cursor === 'pointer' || x.tagName === 'BUTTON' || x.tagName === 'A' || x.getAttribute('role') === 'tab';
          if (!clickable) return false;
          return norm(x.innerText || x.getAttribute('aria-label') || '') === info.name;
        });
        el = cands[0] || null;
      }
      return el;
    }`;
    const clickItem = info => page.evaluate(`(() => {
      const find = ${findExpr};
      const el = find(${JSON.stringify(info)});
      if (!el) return false;
      try { el.click(); } catch (e) { return false; }
      return true;
    })()`, { timeoutMs: 8000 }).catch(() => false);
    const inspectItem = info => page.evaluate(`(() => {
      const find = ${findExpr};
      const isActive = ${ACTIVE};
      const el = find(${JSON.stringify(info)});
      const sig = String(document.body ? (document.body.innerText || '') : '').replace(/\\s+/g, ' ').trim().slice(0, 20000);
      const norm = s => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 24);
      return { found: !!el, active: isActive(el), name: el ? norm(el.innerText || el.getAttribute('aria-label') || '') : '', sig };
    })()`, { timeoutMs: 6000 }).catch(() => ({ found: false, active: false, name: '', sig: '' }));

    let best = null;
    for (const grp of JSON.parse(raw || '[]')) {
      const hits = [];
      for (const item of grp.items) {
        const clicked = await clickItem(item);
        await sleep(160);
        const info = await inspectItem(item);
        hits.push({ ...item, clicked, active: !!info.active, name: info.name || item.name, sig: info.sig || '' });
      }
      // 恢复初始状态：优先首项，找不到按路径/文案重新定位
      if (grp.items[0]) { await clickItem(grp.items[0]); await sleep(120); }
      const nActive = hits.filter(h => h.active).length;
      const uniqueSigs = new Map();
      hits.forEach(h => { if (h.sig && !uniqueSigs.has(h.sig)) uniqueSigs.set(h.sig, h.i); });
      if (nActive >= 2 && nActive >= Math.ceil(grp.n * 0.5) && uniqueSigs.size >= 2) {
        // 越靠上的组越像主导航，同分时取 y 更小的；只保留内容签名不同的条目
        const uniqHits = hits.filter(h => h.sig ? uniqueSigs.get(h.sig) === h.i : true);
        const cand = { ...grp, hits: uniqHits, nActive };
        if (!best || cand.y < best.y) best = cand;
      }
    }
    if (!best) return [];
    const views = [];
    for (const h of best.hits) {
      const key = 'v' + views.length;
      views.push({ key, name: h.name || ('视图 ' + (views.length + 1)), path: h.path || '', text: h.name || '' });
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
    .replace(/[\u25A0-\u25FF\u2600-\u27BF\u2190-\u21FF]/g, '')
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
          // 只把「跳到别的页面」算作多视图切换；目标就是当前页的是自链（u2 月付/年付各页按钮自跳），不算导航转换。
          if (target !== `page_${idx + 1}`) navs.viewNavLinks = (Number(navs.viewNavLinks) || 0) + 1;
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
      // 动作里的目标引用不带 #（如 show target=html_box_12），定义改名后引用也要跟着改；
      // 否则第 2 页起由弹窗/右键菜单/标签页生成的显隐动作会指向不存在的节点（E_REFERENCE）。
      body = body.replace(/(^|[\s"'])target=[@#]?html_([A-Za-z0-9_]+)/g,
        (m0, pre, id) => `${pre}target=p${idx + 1}_html_${id}`);
      // 动作也可能是 JSON 写法（{"type":"show","target":"html_label_5"}，筛选生成的 show/hide/条件动作）：
      // 上面的 target= 文本形态替换不到它，单独补一次
      body = body.replace(/"target"\s*:\s*"html_([A-Za-z0-9_]+)"/g,
        (m0, id) => `"target":"p${idx + 1}_html_${id}"`);
      // 兜底：page 2 起任何仍以 html_ 开头且未被前缀的引用/定义（条件、widget ref、state 动作等任意写法）
      // 统一补 pN_ 前缀。已带 pN_ 的不会被匹配（前面是数字，非边界）。
      body = body.replace(/(^|[^A-Za-z0-9_])html_([A-Za-z0-9_]+)/g,
        (m0, pre, id) => `${pre}p${idx + 1}_html_${id}`);
    }
    out += body.trimEnd() + '\n';
  });
  return out;
}

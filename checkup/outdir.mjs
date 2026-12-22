/**
 * 切换输出目录（/api/outdir 的搬移逻辑，server.mjs 只 import 调用）。
 *
 * 约定（与 server.mjs 集成）：
 *   const r = await switchOutDir({ currentOut: OUT, nextOut: next, dataDir: DATA_DIR, hasActiveJob: checkupCtl.hasActiveJob });
 *   if (!r.ok) return send(res, r.status, { ok: false, error: r.error, code: r.code, hint: r.hint });
 *   OUT = r.dir; await syncShellOutDir(OUT);   // 成功响应 { ok:true, moved, skipped, dir }（同目录时 same:true）
 *
 * 校验顺序（必须）：同目录短路（不动文件、不报忙）→ hasActiveJob → 409 E_OUT_BUSY →
 * 目标已有「体检/」→ 409 E_OUT_CONFLICT → 才 mkdir / 写探针 / 搬移。
 * 本模块不调 sync、不改任何全局状态；`checkup-history.json` 固定在 DATA_DIR，永远不搬。
 *
 * 失败结果一律是 `{ ok:false, status, code, error, hint }`（不抛异常），错误文案为中文可读。
 */

import { promises as fsp } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

/** 错误码（与 checkup/errors.mjs 的 CODES 保持同值；这里只放 outdir 用到的字符串常量，不另建错误码表）。 */
export const OUTDIR_CODES = Object.freeze({
  BUSY: 'E_OUT_BUSY',
  CONFLICT: 'E_OUT_CONFLICT',
  NOT_WRITABLE: 'E_OUT_NOT_WRITABLE',
  PATH: 'E_PATH',
});

const CHECKUP_DIR = '体检';
const HISTORY_FILE = 'checkup-history.json';
const HTML_DIR_RE = /^html-[a-z0-9]+$/i;
const MOVABLE_FILE_RE = /\.(rp|html?|json)$/i;
const PROBE_NAME = '.caiye-write-test';
const YIELD_EVERY = 40;

const MSG = Object.freeze({
  E_OUT_BUSY: { error: '体检任务运行中', hint: '体检任务运行中，完成或取消后再切换输出目录' },
  E_OUT_CONFLICT: { error: '目标目录已有体检数据', hint: '目标目录已有体检数据，请换一个目录' },
  E_OUT_NOT_WRITABLE: { error: '这个位置不能写', hint: '换一个有写入权限的目录再试' },
  E_PATH: { error: '文件路径不合法', hint: '请选择一个绝对路径目录' },
});

/** 失败结果（带 HTTP 状态码，供 server 直接 send）。 */
function failRes(code, status, error, hint) {
  const m = MSG[code] || { error: '操作失败', hint: '请稍后重试' };
  return {
    ok: false,
    status: status || 409,
    code,
    error: error || m.error,
    hint: hint || m.hint,
  };
}

function errMsg(e) {
  if (!e) return '未知错误';
  return e.code ? `${e.code}: ${e.message || e}` : String(e.message || e);
}

/** 默认 fs 适配器（node:fs/promises）；测试可注入同形状的内存/包装 fs（方法可同步可异步）。 */
function defaultFs() {
  return {
    async exists(p) {
      try { await fsp.access(p); return true; } catch { return false; }
    },
    mkdir: (p, o) => fsp.mkdir(p, o),
    writeFile: (p, d) => fsp.writeFile(p, d),
    unlink: (p) => fsp.unlink(p),
    readdir: (p, o) => fsp.readdir(p, o),
    rename: (a, b) => fsp.rename(a, b),
    copyFile: (a, b) => fsp.copyFile(a, b),
    cp: (a, b, o) => fsp.cp(a, b, o),
    rm: (p, o) => fsp.rm(p, o),
  };
}

async function pathExists(fs, p) {
  try {
    if (typeof fs.exists === 'function') return !!(await fs.exists(p));
    if (typeof fs.stat === 'function') {
      await fs.stat(p);
      return true;
    }
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return false;
    return false;
  }
  return false;
}

/** 路径是否同一个目录；Windows 上大小写不敏感。 */
function samePath(a, b) {
  const x = resolve(a);
  const y = resolve(b);
  if (process.platform === 'win32') return x.toLowerCase() === y.toLowerCase();
  return x === y;
}

/**
 * @param {object} opts
 * @param {string} opts.currentOut 当前输出目录（绝对路径）
 * @param {string} opts.nextOut    目标输出目录（绝对路径）
 * @param {string} [opts.dataDir]  数据目录（checkup-history.json 所在处；仅用于说明/排除，不搬）
 * @param {boolean|Function} [opts.hasActiveJob] 是否有体检任务运行中（可为 async 函数）
 * @param {object} [opts.fsImpl]   可注入 fs（exists/mkdir/writeFile/unlink/readdir/rename/copyFile[/cp/rm]）
 * @returns {Promise<{ok:true,same?:boolean,moved:number,skipped:number,dir:string}
 *   | {ok:false,status:number,code:string,error:string,hint:string}>}
 */
export async function switchOutDir({ currentOut, nextOut, dataDir, hasActiveJob, fsImpl } = {}) {
  const fs = fsImpl || defaultFs();
  void dataDir; // history 固定在 DATA_DIR；搬移列表中按文件名排除，不需要读 dataDir

  if (typeof nextOut !== 'string' || !nextOut.trim() || !isAbsolute(nextOut)) {
    return failRes(OUTDIR_CODES.PATH, 400, '文件路径不合法：输出目录需要绝对路径', '请选择一个绝对路径目录');
  }
  const target = resolve(nextOut);
  const current = (typeof currentOut === 'string' && currentOut.trim() && isAbsolute(currentOut))
    ? resolve(currentOut)
    : '';

  // ① 同目录：纯 no-op，不检查任务忙不忙、不动文件。
  if (current && samePath(current, target)) {
    return { ok: true, same: true, moved: 0, skipped: 0, dir: target };
  }

  // ② 运行中的体检任务：先于一切文件系统动作判定。
  let busy = false;
  try {
    busy = typeof hasActiveJob === 'function' ? !!(await hasActiveJob()) : !!hasActiveJob;
  } catch {
    busy = false;
  }
  if (busy) return failRes(OUTDIR_CODES.BUSY, 409);

  // ③ 目标已有「体检/」：不合并，判定也在 mkdir/探针之前。
  const targetCheckup = join(target, CHECKUP_DIR);
  if (await pathExists(fs, targetCheckup)) return failRes(OUTDIR_CODES.CONFLICT, 409);

  // ④ 目标目录：先 mkdir，再写探针确认真的可写。
  try {
    await fs.mkdir(target, { recursive: true });
  } catch (e) {
    return failRes(OUTDIR_CODES.NOT_WRITABLE, 403, `这个位置不能写：${errMsg(e)}`);
  }
  const probe = join(target, PROBE_NAME);
  try {
    await fs.writeFile(probe, 'caiye-outdir-probe');
  } catch (e) {
    try { await fs.unlink(probe); } catch { /* 探针没写成，清理失败可忽略 */ }
    return failRes(OUTDIR_CODES.NOT_WRITABLE, 403, `这个位置不能写：${errMsg(e)}`);
  }
  try { await fs.unlink(probe); } catch { /* 探针已写入，清理失败不阻塞搬移 */ }

  // ⑤ 搬移清单：目录 `html-*` 与 `体检`；文件 `.rp/.html/.htm/.json`（排除 checkup-history.json）。
  let entries = [];
  if (current) {
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      entries = []; // 当前目录不存在/不可读：没有可搬的东西
    }
  }
  const dirs = [];
  const files = [];
  for (const e of entries) {
    if (e == null) continue;
    const name = typeof e === 'string' ? e : e.name;
    if (!name) continue;
    const isDir = typeof e === 'string'
      ? false
      : (typeof e.isDirectory === 'function' ? e.isDirectory() : !!e.isDir);
    const isFile = typeof e === 'string'
      ? true
      : (typeof e.isFile === 'function' ? e.isFile() : !isDir);
    if (isDir) {
      if (name === CHECKUP_DIR || HTML_DIR_RE.test(name)) dirs.push(name);
    } else if (isFile) {
      if (name === HISTORY_FILE) continue; // 固定在 DATA_DIR，绝不搬
      if (MOVABLE_FILE_RE.test(name)) files.push(name);
    }
  }
  dirs.sort();
  files.sort();

  let moved = 0;
  let skipped = 0;
  let processed = 0;
  for (const name of [...dirs, ...files]) {
    const src = join(current, name);
    const dst = join(target, name);
    if (await pathExists(fs, dst)) {
      skipped++; // 目标同名项已存在：不覆盖、不合并
    } else {
      let done = false;
      try {
        await fs.rename(src, dst);
        done = true;
      } catch {
        // 跨设备/跨盘：先复制再删源；失败时清掉不完整的副本，算跳过。
        try {
          if (typeof fs.cp === 'function') await fs.cp(src, dst, { recursive: true, force: false, errorOnExist: false });
          else await fs.copyFile(src, dst);
          if (typeof fs.rm === 'function') await fs.rm(src, { recursive: true, force: true });
          else await fs.unlink(src);
          done = true;
        } catch {
          try {
            if (typeof fs.rm === 'function') await fs.rm(dst, { recursive: true, force: true });
            else await fs.unlink(dst);
          } catch { /* 清理不完整的副本失败可忽略 */ }
          done = false;
        }
      }
      if (done) moved++;
      else skipped++;
    }
    processed++;
    if (processed % YIELD_EVERY === 0) {
      // 目录大时让出事件循环，避免切换期间阻塞健康检查/进度查询。
      await new Promise((r) => setImmediate(r));
    }
  }

  return { ok: true, same: false, moved, skipped, dir: target };
}

export default { switchOutDir, OUTDIR_CODES };

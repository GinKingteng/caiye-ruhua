// 体检子系统统一的 Python 调用包装：解释器与 env 都来自 server.mjs 注入的 ctx，不自己重算规则。
import { spawn } from 'node:child_process';

export function resolvePython(ctx, cfg) {
  try { return ctx.effectivePython(cfg) || 'python3'; } catch { return 'python3'; }
}

export function resolvePythonEnv(ctx, cfg) {
  let extra = {};
  try { extra = ctx.pythonEnv(cfg) || {}; } catch { extra = {}; }
  return { ...process.env, ...extra };
}

/** 运行一个 Python 脚本，返回 {code,out,err,timedOut}，不抛（超时会杀进程）。 */
export function runPython(ctx, cfg, args, opts = {}) {
  return new Promise(resolve => {
    const cmd = resolvePython(ctx, cfg);
    const env = resolvePythonEnv(ctx, cfg);
    const p = spawn(cmd, args, { cwd: opts.cwd, env, windowsHide: true });
    let out = '', err = '', timedOut = false;
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; try { p.kill('SIGKILL'); } catch {} }, opts.timeoutMs) : null;
    p.stdout.on('data', d => { out += d; if (out.length > 8 * 1024 * 1024) out = out.slice(-8 * 1024 * 1024); });
    p.stderr.on('data', d => { err += d; if (err.length > 2 * 1024 * 1024) err = err.slice(-2 * 1024 * 1024); });
    p.on('close', code => { if (timer) clearTimeout(timer); resolve({ code, out, err, timedOut }); });
    p.on('error', e => { if (timer) clearTimeout(timer); resolve({ code: -1, out, err: String(e.message || e), timedOut }); });
  });
}

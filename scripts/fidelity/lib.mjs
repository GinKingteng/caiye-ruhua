// fidelity 公共小工具：参数解析 / 找有 Pillow 的 python / 读 PNG 尺寸 / 跑 img.py
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIDELITY_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(FIDELITY_DIR, '..', '..');
export const IMG_PY = join(FIDELITY_DIR, 'img.py');

/** 极简参数解析：--key value / --key=value / --flag；非 -- 的位置参数放 _ 里 */
export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-')) { out._.push(a); continue; }
    if (a.startsWith('--') && a.includes('=')) {
      const k = a.slice(2, a.indexOf('='));
      out[k] = a.slice(a.indexOf('=') + 1);
    } else if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out[k] = next; i++; }
      else out[k] = true;
    }
  }
  return out;
}

/** 找一个能 `import PIL.Image` 的 python：FIDELITY_PYTHON → /usr/bin/python3 → 裁页入画内置 → PATH python3 */
export function pickPillowPython() {
  const cands = [
    process.env.FIDELITY_PYTHON,
    '/usr/bin/python3',
    '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12',
    'python3',
  ].filter(Boolean);
  for (const bin of cands) {
    const env = { ...process.env };
    if (bin.includes('/pyenv/python/')) {
      const site = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
      if (existsSync(site)) env.PYTHONPATH = [site, env.PYTHONPATH].filter(Boolean).join(':');
    }
    const r = spawnSync(bin, ['-c', 'import PIL.Image'], { env, timeout: 8000 });
    if (r.status === 0) return { bin, env };
  }
  return null;
}

/** 调 img.py，返回它那一行 JSON；失败返回 {ok:false,error} */
export function runImg(args) {
  const py = pickPillowPython();
  if (!py) return { ok: false, error: '找不到能 import PIL 的 python（试过 FIDELITY_PYTHON / /usr/bin/python3 / 裁页入画内置 / python3）' };
  const r = spawnSync(py.bin, [IMG_PY, ...args], { env: py.env, encoding: 'utf8', timeout: 120000 });
  const line = String(r.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
  let j = null;
  try { j = JSON.parse(line); } catch { /* fallthrough */ }
  if (!j || typeof j !== 'object') {
    return { ok: false, error: `img.py 输出无法解析（exit ${r.status}）：${(String(r.stderr || '') + String(r.stdout || '')).trim().slice(-300) || '无输出'}` };
  }
  return j;
}

/** 读 PNG 尺寸（IHDR 宽高） */
export function pngSize(file) {
  const buf = readFileSync(file);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/** 取参数值；没给返回 fallback */
export function opt(args, key, fallback = null) {
  const v = args[key];
  return v === undefined || v === true ? fallback : v;
}

export function numOpt(args, key, fallback) {
  const v = Number(opt(args, key, fallback));
  return Number.isFinite(v) ? v : fallback;
}

export { basename, dirname, join, resolve, readFileSync, existsSync };

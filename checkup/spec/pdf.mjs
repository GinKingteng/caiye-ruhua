// PDF 规范读取：子进程调用 scripts/checkup-pdf.py（vendor/pypdf），参数数组传参，不拼 shell。
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { fail } from '../errors.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); // checkup/spec
const ROOT = dirname(dirname(HERE)); // proto-studio
const SCRIPT = join(ROOT, 'scripts', 'checkup-pdf.py');
const VENDOR = join(ROOT, 'vendor', 'pypdf');

const DEFAULT_TIMEOUT_MS = 60 * 1000;
const MAX_OUTPUT = 32 * 1024 * 1024;

function withVendor(env) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const prev = env && env.PYTHONPATH ? String(env.PYTHONPATH) : '';
  const parts = prev ? prev.split(sep) : [];
  if (!parts.includes(VENDOR)) parts.unshift(VENDOR);
  return {
    ...(env || process.env),
    PYTHONPATH: parts.join(sep),
    PYTHONIOENCODING: 'utf-8',
  };
}

function defaultRun(python, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(python, args, {
      env: opts.env,
      timeout: opts.timeoutMs,
      maxBuffer: MAX_OUTPUT,
      windowsHide: true,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr, code: 0 });
    });
  });
}

function parseJsonOut(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { /* 可能有多余输出，取最后一行 JSON */ }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try { return JSON.parse(lines[i]); } catch { /* continue */ }
    }
  }
  return null;
}

/**
 * @param {string} filePath
 * @param {{python?:string, runCommand?:Function, timeoutMs?:number}} opts
 */
export async function readPdf(filePath, opts = {}) {
  const python = opts.python || 'python3';
  const env = withVendor(opts.env);
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const runner = typeof opts.runCommand === 'function' ? opts.runCommand : defaultRun;

  let res;
  try {
    res = await runner(python, ['-B', SCRIPT, filePath], { env, timeoutMs });
  } catch (err) {
    // 即便子进程非 0 退出，stdout 里可能仍有结构化错误
    const out = err && typeof err === 'object' ? parseJsonOut(err.stdout) : null;
    if (out && out.error) throw mapScriptError(out);
    const timedOut = err && (err.killed || /ETIMEDOUT|timed? ?out|timeout/i.test(String(err.message || err.code || '')));
    throw fail('E_SPEC_PARSE', {
      message: timedOut ? 'PDF 解析超时（超过 60 秒）' : `PDF 解析失败：${String(err?.message || err).slice(0, 300)}`,
    });
  }

  const stdout = typeof res === 'string' ? res : (res && (res.stdout ?? res.out ?? res));
  const data = parseJsonOut(stdout);
  if (!data) {
    const stderr = res && typeof res === 'object' ? String(res.stderr || '').slice(0, 300) : '';
    throw fail('E_SPEC_PARSE', { message: `PDF 解析脚本输出无法识别${stderr ? '：' + stderr : ''}` });
  }
  if (data.error) throw mapScriptError(data);
  if (data.encrypted) throw mapScriptError({ error: 'E_SPEC_ENCRYPTED', message: 'PDF 已加密，无法读取' });
  if (!Array.isArray(data.pages) || data.pageCount < 1) {
    throw fail('E_SPEC_PARSE', { message: 'PDF 解析结果为空（未读到任何页面）' });
  }
  const textChars = Number(data.textChars) || 0;
  if (textChars < 1) {
    throw fail('E_SPEC_SCAN', { message: 'PDF 未抽取到文本，疑似扫描件/图片型 PDF（请提供文字版 PDF 或先做 OCR）' });
  }
  return {
    pages: data.pages.map((p, i) => ({ page: Number(p.page) || i + 1, text: String(p.text ?? '') })),
    pageCount: Number(data.pageCount) || data.pages.length,
    encrypted: false,
    textChars,
  };
}

function mapScriptError(obj) {
  const code = obj.error === 'E_SPEC_ENCRYPTED' || obj.error === 'E_SPEC_SCAN' ? obj.error : 'E_SPEC_PARSE';
  return fail(code, { message: obj.message || 'PDF 解析失败' });
}

export default { readPdf };

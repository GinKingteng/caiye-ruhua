// 规范读取主入口：按扩展名分发 md/txt/json/docx/pdf → 规范化文本或页面数组。
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { fail } from '../errors.mjs';
import { decodeText } from './text-read.mjs';
import { parseDocx } from './docx-read.mjs';
import { readPdf } from './pdf.mjs';
import { parseClauses } from './clauses.mjs';

const FORMAT_BY_EXT = Object.freeze({
  md: 'md', markdown: 'md',
  txt: 'txt', text: 'txt',
  json: 'json',
  pdf: 'pdf',
  docx: 'docx',
});

const LIMIT_BYTES = Object.freeze({
  md: 10 * 1024 * 1024,
  txt: 10 * 1024 * 1024,
  json: 10 * 1024 * 1024,
  docx: 50 * 1024 * 1024,
  pdf: 100 * 1024 * 1024,
});
const LIMIT_LABEL = Object.freeze({ md: '10MB', txt: '10MB', json: '10MB', docx: '50MB', pdf: '100MB' });

/** 扩展名 → 格式：'md'|'txt'|'json'|'pdf'|'docx'|null */
export function formatOf(name) {
  const s = String(name ?? '').trim().toLowerCase();
  const m = /\.([a-z0-9]+)$/.exec(s);
  if (!m) return null;
  return FORMAT_BY_EXT[m[1]] || null;
}

function humanSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

/** 展平 JSON：每个叶子键值一行 `a.b.c: value`（数组元素 `arr[0]: value`）。 */
export function flattenJson(root) {
  const lines = [];
  const walk = (value, path) => {
    if (value === null || typeof value !== 'object') {
      lines.push(`${path || 'value'}: ${formatLeaf(value)}`);
      return;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) { lines.push(`${path || 'value'}: []`); return; }
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    const keys = Object.keys(value);
    if (keys.length === 0) { lines.push(`${path || 'value'}: {}`); return; }
    for (const k of keys) {
      const p = path ? `${path}.${k}` : k;
      walk(value[k], p);
    }
  };
  walk(root, '');
  return lines;
}

function formatLeaf(v) {
  if (typeof v === 'string') {
    if (v === '' || /[\r\n\t]/.test(v) || /^\s|\s$/.test(v)) return JSON.stringify(v);
    return v;
  }
  if (v === null || v === undefined) return 'null';
  return String(v);
}

/**
 * 读取规范文件（不切分条款）。
 * @param {string} filePath
 * @param {{format?:string, ext?:string, python?:string, runCommand?:Function, env?:object, timeoutMs?:number}} opts
 * @returns {Promise<{sourceFile:string, format:string, text:string, pages?:Array, clauses?:undefined, limits:string[], blocks?:Array, mediaCount?:number, pageCount?:number, encoding?:string}>}
 */
export async function readSpec(filePath, opts = {}) {
  if (!filePath || typeof filePath !== 'string') {
    throw fail('E_SPEC_PARSE', { message: '规范文件路径为空' });
  }
  const fmt = opts.format || opts.ext || formatOf(filePath);
  const format = FORMAT_BY_EXT[String(fmt || '').toLowerCase()] || null;
  if (!format) {
    throw fail('E_BAD_TYPE', { message: '规范文件类型不支持（支持 .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json）' });
  }

  let st;
  try {
    st = await stat(filePath);
  } catch (err) {
    throw fail('E_SPEC_PARSE', { message: `规范文件不存在或无法访问：${basename(filePath)}` });
  }
  if (!st.isFile()) {
    throw fail('E_SPEC_PARSE', { message: `规范路径不是文件：${basename(filePath)}` });
  }
  if (st.size > LIMIT_BYTES[format]) {
    throw fail('E_TOO_LARGE', {
      message: `规范文件 ${humanSize(st.size)}，超过 ${LIMIT_LABEL[format]} 上限`,
      size: humanSize(st.size),
      max: LIMIT_LABEL[format],
      maxBytes: LIMIT_BYTES[format],
    });
  }

  const limits = [];
  const sourceFile = filePath;

  if (format === 'pdf') {
    const res = await readPdf(filePath, {
      python: opts.python || 'python3',
      runCommand: opts.runCommand,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
    });
    const text = res.pages.map((p) => p.text).join('\n\n');
    if (!String(text).trim()) {
      throw fail('E_SPEC_SCAN', {
        message: `未能从 PDF 提取到文本（共 ${res.pageCount || res.pages.length} 页，可能是扫描件或图片型 PDF），请改用 Word / Markdown / HTML 规范`,
      });
    }
    return {
      sourceFile,
      format,
      text,
      pages: res.pages,
      pageCount: res.pageCount,
      limits,
    };
  }

  let buf;
  try {
    buf = await readFile(filePath);
  } catch (err) {
    throw fail('E_SPEC_PARSE', { message: `读取规范文件失败：${basename(filePath)}` });
  }
  if (buf.length === 0) {
    throw fail('E_SPEC_EMPTY', { message: '规范文件为空' });
  }

  if (format === 'docx') {
    let res;
    try {
      res = parseDocx(buf);
    } catch (err) {
      if (err && err.code) throw err;
      throw fail('E_SPEC_PARSE', { message: `docx 解析失败：${String(err?.message || err).slice(0, 200)}` });
    }
    if (!res.text.trim() && res.mediaCount === 0) {
      throw fail('E_SPEC_EMPTY', { message: 'docx 中没有可提取的文本' });
    }
    return {
      sourceFile,
      format,
      text: res.text,
      blocks: res.blocks,
      mediaCount: res.mediaCount,
      limits,
    };
  }

  const decoded = decodeText(buf);
  let text = decoded.text;
  if (decoded.assumed) limits.push('encoding-assumed: 文件编码未识别，已按 GBK/非严格 UTF-8 解码');
  if (format === 'json') {
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (err) {
      const msg = String(err?.message || err);
      const posM = /position (\d+)/.exec(msg);
      let where = '';
      if (posM) {
        const pos = Number(posM[1]);
        const before = text.slice(0, pos);
        const line = before.split('\n').length;
        const col = pos - before.lastIndexOf('\n');
        where = `（第 ${line} 行第 ${col} 列附近）`;
      }
      throw fail('E_SPEC_PARSE', { message: `JSON 规范文件格式不对${where}，请检查括号、引号和逗号是否完整、成对` });
    }
    const lines = flattenJson(parsed);
    if (!lines.length) throw fail('E_SPEC_EMPTY', { message: 'JSON 规范中没有任何键值' });
    text = lines.join('\n');
  }
  if (!String(text).trim()) {
    throw fail('E_SPEC_EMPTY', { message: '规范文件没有可提取的文本' });
  }
  return {
    sourceFile,
    format,
    text,
    limits,
    ...(decoded.encoding !== 'utf-8' || decoded.assumed ? { encoding: decoded.encoding } : {}),
  };
}

/**
 * 规范解析对外主入口：读取 + 切分条款 + 统计。
 * @returns {Promise<{sourceFile:string, fileName:string, format:string, text:string, pages:Array, clauses:Array, limits:string[], counts:{total:number, quantifiable:number, manual:number, byCategory:Object}}>}
 */
export async function parseSpec(filePath, opts = {}) {
  const read = await readSpec(filePath, opts);
  // PDF 条款切分依赖页面结构（页/行），不能只传拼接后的纯文本，否则会得到 0 条
  const clauseInput = read.format === 'pdf' ? (Array.isArray(read.pages) ? read.pages : []) : read.text;
  const { clauses, limits } = parseClauses(clauseInput, {
    format: read.format,
    blocks: read.blocks,
    mediaCount: read.mediaCount,
    limits: read.limits,
  });
  if (read.format === 'pdf' && clauses.length === 0) {
    throw fail('E_SPEC_SCAN', {
      message: `未能从 PDF 提取到可用的规范条款（共 ${read.pageCount || (read.pages || []).length} 页，可能是扫描件或版式无法识别），请改用 Word / Markdown / TXT 规范`,
    });
  }

  const byCategory = {};
  let quantifiable = 0;
  let manual = 0;
  for (const c of clauses) {
    byCategory[c.category] = (byCategory[c.category] || 0) + 1;
    if (c.decision === 'manual') manual += 1;
    else quantifiable += 1;
  }
  return {
    sourceFile: filePath,
    fileName: basename(filePath),
    format: read.format,
    text: read.text,
    pages: read.pages || [],
    clauses,
    limits,
    counts: {
      total: clauses.length,
      quantifiable,
      manual,
      byCategory,
    },
  };
}

export default { readSpec, parseSpec, formatOf, flattenJson };

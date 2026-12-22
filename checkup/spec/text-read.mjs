// 文本解码：BOM → 严格 UTF-8 → GBK 回退（标注 assumed）。
import { fail } from '../errors.mjs';

/**
 * 解码文本缓冲区。
 * @param {Buffer|Uint8Array} buf
 * @returns {{text:string, encoding:'utf-8'|'utf-16le'|'utf-16be'|'gbk', assumed:boolean}}
 */
export function decodeText(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf ?? 0);
  if (bytes.length === 0) return { text: '', encoding: 'utf-8', assumed: false };

  // BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: stripBom(decodeStrict(bytes.subarray(3), 'utf-8')), encoding: 'utf-8', assumed: false };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: stripBom(decodeStrict(bytes.subarray(2), 'utf-16le')), encoding: 'utf-16le', assumed: false };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: stripBom(decodeStrict(bytes.subarray(2), 'utf-16be')), encoding: 'utf-16be', assumed: false };
  }

  // 严格 UTF-8
  try {
    const text = stripBom(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!looksBinary(text)) return { text, encoding: 'utf-8', assumed: false };
  } catch {
    // 继续尝试 GBK
  }

  // GBK（Node 内置 ICU 多数可用；不可用则报错）
  try {
    const text = stripBom(new TextDecoder('gbk', { fatal: true }).decode(bytes));
    if (!looksBinary(text)) return { text, encoding: 'gbk', assumed: true };
  } catch {
    // 回退：非严格 utf-8（可能含替换符），并标注 assumed
    try {
      const text = stripBom(new TextDecoder('utf-8').decode(bytes));
      if (!looksBinary(text)) return { text, encoding: 'utf-8', assumed: true };
    } catch {
      // 落到下面的错误
    }
  }

  throw fail('E_SPEC_PARSE', { message: '规范文本编码无法识别（请另存为 UTF-8 或 GBK 后重试）' });
}

function stripBom(text) {
  return text.replace(/^\uFEFF/, '');
}

function decodeStrict(bytes, encoding) {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw fail('E_SPEC_PARSE', { message: `规范文本按 ${encoding} 解码失败` });
  }
}

function looksBinary(text) {
  if (!text) return false;
  let bad = 0;
  const sample = text.slice(0, 4096);
  for (let i = 0; i < sample.length; i += 1) {
    const c = sample.charCodeAt(i);
    if (c === 0 || (c < 9) || (c > 13 && c < 32)) bad += 1;
  }
  return bad > sample.length * 0.1;
}

export default { decodeText };

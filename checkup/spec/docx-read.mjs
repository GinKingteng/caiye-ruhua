// 自研 OOXML 读取：用 zip-read 解出 word/document.xml，提取标题/段落/列表/表格文本。
// 不解析 word/media/*（图片内色值无法自动解析）。
import { readZipEntries } from '../safety/zip-read.mjs';
import { fail } from '../errors.mjs';

const MAX_ENTRIES = 10000;
const MAX_TOTAL = 200 * 1024 * 1024;
const MAX_ENTRY = 50 * 1024 * 1024;

/** XML 实体解码 */
function decodeEntities(s) {
  if (!s || !s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, g) => {
    if (g === 'amp') return '&';
    if (g === 'lt') return '<';
    if (g === 'gt') return '>';
    if (g === 'quot') return '"';
    if (g === 'apos') return "'";
    if (g.startsWith('#x') || g.startsWith('#X')) {
      const n = parseInt(g.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : '';
    }
    if (g.startsWith('#')) {
      const n = parseInt(g.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : '';
    }
    return '';
  });
}

/** 取开始标签的属性 */
function attrOf(openTag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`);
  const m = re.exec(openTag);
  return m ? decodeEntities(m[1]) : null;
}

/** 从 w:p 内部抽取纯文本（w:t / w:tab / w:br / w:cr / w:noBreakHyphen） */
function paragraphText(pInner) {
  let out = '';
  const re = /<w:(t|tab|br|cr|noBreakHyphen)(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/w:\1>)/g;
  let m;
  while ((m = re.exec(pInner))) {
    const tag = m[1];
    if (tag === 't') out += decodeEntities(m[2] || '');
    else if (tag === 'tab') out += '\t';
    else if (tag === 'br' || tag === 'cr') out += '\n';
    else if (tag === 'noBreakHyphen') out += '-';
  }
  return out;
}

/** 找到与 start 处 `<w:tbl` 匹配的 `</w:tbl>` 结束位置（返回结束标签后的索引） */
function findMatchEnd(xml, start, closeTag) {
  let depth = 0;
  let idx = start;
  while (idx < xml.length) {
    let nextOpen = -1;
    let probe = xml.indexOf('<w:tbl', idx);
    while (probe >= 0) {
      const ch = xml[probe + 6];
      if (ch === undefined || /[\s>]/.test(ch)) { nextOpen = probe; break; }
      probe = xml.indexOf('<w:tbl', probe + 6);
    }
    const nextClose = xml.indexOf(closeTag, idx);
    if (nextClose < 0) return -1;
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1;
      idx = nextOpen + 6;
      continue;
    }
    depth -= 1;
    idx = nextClose + closeTag.length;
    if (depth <= 0) return idx;
  }
  return -1;
}

/** 解析表格：rows 为全部行 [[cell,...]]（首行作表头） */
function parseTables(tblStartTag, tblInner) {
  void tblStartTag;
  const rows = [];
  const trRe = /<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g;
  let m;
  while ((m = trRe.exec(tblInner))) {
    const trInner = m[1];
    const cells = [];
    const tcRe = /<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g;
    let cm;
    while ((cm = tcRe.exec(trInner))) {
      const cellParas = [];
      const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
      let pm;
      while ((pm = pRe.exec(cm[1]))) {
        const t = paragraphText(pm[1]).replace(/\s+/g, ' ').trim();
        if (t) cellParas.push(t);
      }
      cells.push(cellParas.join(' '));
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

/** 解析 w:p 的属性与文本 */
function parseParagraph(pOpen, pInner) {
  const styleVal = /<w:pStyle\s+[^>]*w:val="([^"]*)"/.exec(pInner);
  const style = styleVal ? styleVal[1] : (attrOf(pOpen, 'w:pStyle') || '');
  const outline = /<w:outlineLvl\s+[^>]*w:val="(\d+)"/.exec(pInner);
  const isList = /<w:numPr[\s>/]/.test(pInner) || /<w:numPr\s*\/>/.test(pInner);
  const text = paragraphText(pInner).replace(/\u00a0/g, ' ').trim();
  let level = 0;
  if (style) {
    const sm = /^(?:heading|标题)\s*_?([1-6])$/i.exec(style.trim());
    if (sm) level = Number(sm[1]);
    else if (/^(?:title|标题)$/i.test(style.trim())) level = 1;
  }
  if (!level && outline) {
    const n = Number(outline[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 5) level = n + 1;
  }
  if (!level && /标题\s*[1-6]/.test(style)) level = Number(/([1-6])/.exec(style)[1]);
  return { text, level, isList };
}

/** 渲染表格行：`列名：值；列名：值` */
export function renderTableRow(header, cells) {
  return cells.map((cell, i) => `${header[i] || `列${i + 1}`}：${cell}`).join('；');
}

/**
 * 解析 docx 缓冲区。
 * @returns {{blocks:Array, mediaCount:number, text:string, tableCount:number}}
 */
export function parseDocx(buffer) {
  const entries = readZipEntries(buffer, {
    maxEntries: MAX_ENTRIES,
    maxTotalBytes: MAX_TOTAL,
    maxEntryBytes: MAX_ENTRY,
  });
  let documentXmlEntry = null;
  for (const [name, data] of entries) {
    if (name === 'word/document.xml') { documentXmlEntry = data; break; }
  }
  if (!documentXmlEntry) {
    throw fail('E_SPEC_PARSE', { message: 'docx 缺少 word/document.xml，文件可能已损坏或不是 Word 文档' });
  }
  const xml = documentXmlEntry.toString('utf8').replace(/^\uFEFF/, '');
  const bodyStart = xml.indexOf('<w:body');
  const bodyEnd = xml.lastIndexOf('</w:body>');
  const body = bodyStart >= 0 && bodyEnd > bodyStart
    ? xml.slice(xml.indexOf('>', bodyStart) + 1, bodyEnd)
    : xml;

  const blocks = [];
  let i = 0;
  // 性能：缓存下一个表格位置，避免每段都用 indexOf 扫描剩余整篇 XML（2 万段时是 O(n²)，曾耗时 7s+）
  let nextTbl = body.indexOf('<w:tbl', 0);
  while (i < body.length) {
    const nextP = body.indexOf('<w:p', i);
    if (nextTbl >= 0 && nextTbl < i) nextTbl = body.indexOf('<w:tbl', i);
    if (nextP < 0 && nextTbl < 0) break;
    const nextIsTbl = nextTbl >= 0 && (nextP < 0 || nextTbl < nextP);
    if (nextIsTbl) {
      // 确认不是 <w:tblPr 等（tbl 后紧跟空白、> 或 /）
      const after = body[nextTbl + 6];
      if (after && !/[\s>/]/.test(after)) { i = nextTbl + 6; continue; }
      const end = findMatchEnd(body, nextTbl, '</w:tbl>');
      if (end < 0) {
        throw fail('E_SPEC_PARSE', { message: 'docx 文档 XML 表格结构不完整' });
      }
      const openEnd = body.indexOf('>', nextTbl);
      const tblInner = body.slice(openEnd + 1, end - '</w:tbl>'.length);
      const rows = parseTables(body.slice(nextTbl, openEnd + 1), tblInner);
      if (rows.length) {
        const header = rows[0];
        const dataRows = rows.length > 1 ? rows.slice(1) : [];
        const rowTexts = dataRows.map((cells) => renderTableRow(header, cells));
        blocks.push({ type: 'table', header, rows: dataRows, rowTexts });
      }
      i = end;
      continue;
    }
    // <w:p ...> 或 <w:p/>
    const after = body[nextP + 4];
    if (after && !/[\s>/]/.test(after)) { i = nextP + 4; continue; }
    const openEnd = body.indexOf('>', nextP);
    if (openEnd < 0) break;
    const pOpen = body.slice(nextP, openEnd + 1);
    const selfClosing = /\/>$/.test(pOpen);
    let pInner = '';
    let end = openEnd + 1;
    if (!selfClosing) {
      const close = body.indexOf('</w:p>', openEnd);
      if (close < 0) {
        throw fail('E_SPEC_PARSE', { message: 'docx 文档 XML 段落结构不完整' });
      }
      pInner = body.slice(openEnd + 1, close);
      end = close + '</w:p>'.length;
    }
    const para = parseParagraph(pOpen, pInner);
    if (para.text || para.level) {
      if (para.level) blocks.push({ type: 'heading', level: para.level, text: para.text });
      else blocks.push({ type: 'paragraph', text: para.text, list: para.isList });
    }
    i = end;
  }

  // media 统计
  let mediaCount = 0;
  let tableCount = 0;
  for (const name of entries.keys()) {
    if (name.startsWith('word/media/') && !name.endsWith('/')) mediaCount += 1;
  }
  const lines = [];
  for (const b of blocks) {
    if (b.type === 'heading') {
      tableCount += 0;
      lines.push(`${'#'.repeat(Math.min(b.level || 1, 6))} ${b.text}`);
    } else if (b.type === 'table') {
      tableCount += 1;
      for (const r of b.rowTexts) lines.push(r);
    } else if (b.text) {
      lines.push(b.text);
    }
  }
  const text = lines.join('\n');
  return { blocks, mediaCount, text, tableCount };
}

export default { parseDocx, renderTableRow };

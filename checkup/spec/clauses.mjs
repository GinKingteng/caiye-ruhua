// 规范条款切分（规则）：md/txt/docx/pdf/json → 条款列表；不静默丢弃条款。
import { fail } from '../errors.mjs';
import { extractAllQuantifiable, extractQuantifiable } from './quantify.mjs';

export const AUTO_KINDS = Object.freeze(['color', 'font-size', 'spacing', 'radius', 'size', 'page-width', 'contrast']);
export const MANUAL_REASONS = Object.freeze(['subjective', 'missing-data', 'parse-limited']);
const AUTO_SET = new Set(AUTO_KINDS);
const MAX_QUOTE = 500;

const RULE_SENTENCE_RE = /(必须|应当|应(?!用|答|急|变|届|聘|试|邀)|不得|禁止|不应|不能|不允许|不超过|不低于|不大于|不小于|至少|至多|最多|要求|须|建议|统一|一律|≥|≤|>=|<=|±|容差|需(?![求]))/;
const SUBJECTIVE_RE = /(美观|协调|简洁|清晰|友好|易用|舒适|合理|自然|流畅|大气|现代|专业|风格|优雅|精致|平衡|适当|合适|良好|较好|辨识度|体验|感觉)/;
const VISUAL_RE = /(颜色|色值|配色|主色|辅色|辅助色|色板|背景色|文字色|边框色|字号|字体|间距|边距|圆角|半径|宽度|高度|尺寸|对比度|像素|px)/i;
const IMAGE_REF_RE = /(如图|见图|下图|上图|图示|图片|截图|示意|参考图|色板图)/;

const SECTION_NAME_BY_KEY = Object.freeze({
  colors: '颜色', color: '颜色', palette: '颜色', colorPalette: '颜色',
  fontSizes: '字号', fontSize: '字号', fonts: '字体', typography: '字体', fontFamily: '字体',
  spacing: '间距', margins: '间距', padding: '间距', gap: '间距',
  radius: '圆角', borderRadius: '圆角', radii: '圆角',
  size: '尺寸', sizes: '尺寸', components: '组件', component: '组件',
  page: '页面', canvas: '画布', layout: '布局', contrast: '对比度',
});

function clipQuote(q) {
  const s = String(q ?? '').trim();
  return s.length > MAX_QUOTE ? s.slice(0, MAX_QUOTE) : s;
}

export function clauseCategory(quant, statement) {
  if (quant && quant.kind) {
    switch (quant.kind) {
      case 'color': return 'color';
      case 'font-size': return 'typography';
      case 'spacing': return 'spacing';
      case 'radius': return 'radius';
      case 'size':
      case 'page-width': return 'size';
      case 'contrast': return 'contrast';
      case 'contains':
      case 'forbids': return 'content';
      case 'ratio':
      case 'count': return 'data';
      default: break;
    }
  }
  const s = String(statement || '');
  if (/(点击|交互|跳转|悬停|hover|弹窗|按钮|链接|跳转|滑动|拖拽|展开|收起)/i.test(s)) return 'interaction';
  if (/(布局|导航|侧栏|顶栏|栅格|网格|排列|对齐|位置|层级|结构|上下|左右|间距)/.test(s)) return 'layout';
  if (/(文案|措辞|术语|标题|名称|文字|提示语|文案)/.test(s)) return 'content';
  if (/(日期|金额|数字|格式|数据)/.test(s)) return 'data';
  return 'other';
}

export function isSubjective(statement) {
  return SUBJECTIVE_RE.test(String(statement || ''));
}

/** 人工核对原因：subjective / missing-data / parse-limited */
export function resolveManualReason(statement, quant, opts = {}) {
  const s = String(statement || '');
  if (isSubjective(s)) return 'subjective';
  const format = opts.format || '';
  const mediaCount = Number(opts.mediaCount) || 0;
  if (format === 'docx' && mediaCount > 0 && (/(图片|图像|图示|截图|配图|图中|如图|见图|下图|上图)/.test(s)) && VISUAL_RE.test(s)) return 'parse-limited';
  if (IMAGE_REF_RE.test(s) && (VISUAL_RE.test(s) || /(规范|样式|颜色|尺寸)/.test(s))) return 'parse-limited';
  if (quant && (quant.kind === 'contains' || quant.kind === 'forbids')) return 'missing-data';
  return 'missing-data';
}

export function splitSentences(text) {
  const s = String(text ?? '');
  const out = [];
  let start = 0;
  for (let i = 0; i < s.length; i += 1) {
    if ('。；;！？!?'.includes(s[i])) {
      let j = i + 1;
      while (j < s.length && '。；;！？!?'.includes(s[j])) j += 1;
      const piece = s.slice(start, j).trim();
      if (piece) out.push(piece);
      start = j;
      i = j - 1;
    }
  }
  const tail = s.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** 一句话含多个可量化数值时，按逗号拆成多条条款（quote 仍是原文子串） */
function splitQuantParts(sentence) {
  const sent = String(sentence ?? '');
  if (extractAllQuantifiable(sent).length <= 1) return [sent];
  const parts = sent.match(/[^，,]+[，,]?/g) || [];
  if (parts.length < 2) return [sent];
  const cleaned = parts.map((p) => p.replace(/[，,]$/, '').trim()).filter(Boolean);
  if (cleaned.length < 2) return [sent];
  if (!cleaned.every((p) => extractAllQuantifiable(p).length > 0)) return [sent];
  return cleaned;
}

function makeClauseFactory(clauses, limits) {
  return function push(candidate) {
    const quote = clipQuote(candidate.quote);
    if (!quote) return null;
    const statement = String(candidate.statement ?? quote).trim();
    if (!statement) return null;
    // 同文去重（同一 section 内同 quote 不重复）
    const quant = candidate.quantifiable !== undefined
      ? candidate.quantifiable
      : extractQuantifiable(quote);
    const isAuto = !!(quant && AUTO_SET.has(quant.kind));
    let manualReason;
    if (!isAuto) {
      manualReason = resolveManualReason(statement, quant, candidate);
      if (!MANUAL_REASONS.includes(manualReason)) manualReason = 'missing-data';
    }
    const clause = {
      id: `c${clauses.length + 1}`,
      category: clauseCategory(quant, statement),
      statement,
      quote,
      location: candidate.location || { section: '' },
      checkable: true,
      quantifiable: quant || null,
      decision: isAuto ? 'auto' : 'manual',
      extractor: 'rule',
    };
    if (!isAuto) clause.manualReason = manualReason;
    clauses.push(clause);
    return clause;
  };
}

function headingPath(stack) {
  return stack.filter(Boolean).join(' > ');
}

function setHeading(stack, level, title) {
  const lv = Math.max(1, Math.min(9, Number(level) || 1));
  stack.length = lv - 1;
  stack[lv - 1] = String(title || '').trim();
  return headingPath(stack);
}

const MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const CN_HEADING_RE = /^([一二三四五六七八九十百]+[、.．]|第[一二三四五六七八九十百\d]+[章节篇部分][\s:：]?)(.*)$/;
const LIST_RE = /^(\s*)(?:[-*+•·]|\d+[.)、]|[（(]\d+[)）]|[a-zA-Z][.)])\s+(.+)$/;
const MD_TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function isTableRow(line) {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length > 2;
}

function looksLikeHeadingLine(line) {
  const t = line.trim();
  if (!t || t.length > 48) return false;
  if (RULE_SENTENCE_RE.test(t) || extractQuantifiable(t)) return false;
  if (MD_HEADING_RE.test(t) || CN_HEADING_RE.test(t)) return true;
  if (/^\d+(?:\.\d+)*[\s、.．]+[^，。；;:：]{1,30}$/.test(t)) return true;
  if (/^[（(]?[一二三四五六七八九十]+[)）]?[\s、.．]+[^，。；;]{1,30}$/.test(t)) return true;
  return false;
}

/** 处理 md / txt 文本 */
function parseText(text, opts, push, limits) {
  const lines = String(text ?? '').split(/\r?\n/);
  const stack = [];
  let section = '';
  let paragraphBuf = [];
  let paragraphNo = 0;
  let inCode = false;
  const format = opts.format || 'txt';

  const flushParagraph = () => {
    if (!paragraphBuf.length) return;
    const joined = paragraphBuf.join(' ').replace(/\s+/g, ' ').trim();
    paragraphBuf = [];
    if (!joined) return;
    paragraphNo += 1;
    const sentences = splitSentences(joined);
    for (const sent of sentences) {
      for (const part of splitQuantParts(sent)) {
        push({
          statement: part,
          quote: part,
          location: { section, paragraph: paragraphNo },
          format,
        });
      }
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.trim();
    if (/^```/.test(line)) {
      flushParagraph();
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (!line) {
      flushParagraph();
      continue;
    }
    // markdown 标题
    const mh = MD_HEADING_RE.exec(line);
    if (mh) {
      flushParagraph();
      section = setHeading(stack, mh[1].length, mh[2]);
      continue;
    }
    // 中文标题（一、二、 / 第X章）
    const ch = CN_HEADING_RE.exec(line);
    if (ch && !RULE_SENTENCE_RE.test(line) && !extractQuantifiable(line)) {
      flushParagraph();
      const title = (ch[1] + ch[2]).trim();
      if (ch[2].trim()) {
        section = setHeading(stack, 1, title);
        continue;
      }
      // 仅编号无标题文本 → 当作标题行
      section = setHeading(stack, 1, title);
      continue;
    }
    // markdown 表格行
    if (isTableRow(line)) {
      flushParagraph();
      if (MD_TABLE_SEP_RE.test(line)) continue;
      // 表头行：下一行是分隔行
      const next = (lines[i + 1] || '').trim();
      if (MD_TABLE_SEP_RE.test(next)) continue;
      paragraphNo += 1;
      push({
        statement: line,
        quote: line,
        location: { section, paragraph: paragraphNo },
        format,
      });
      continue;
    }
    // 列表项
    const lm = LIST_RE.exec(raw);
    if (lm) {
      flushParagraph();
      paragraphNo += 1;
      const itemText = lm[2].trim();
      // 列表项内若有多句且超长，仍以整项为边界；超 500 字才拆句
      if (itemText.length > MAX_QUOTE) {
        for (const sent of splitSentences(itemText)) {
          if (!sent) continue;
          push({
            statement: sent,
            quote: sent,
            location: { section, paragraph: paragraphNo },
            format,
          });
        }
      } else {
        const parts = splitQuantParts(itemText);
        for (const part of parts) {
          push({
            statement: part,
            quote: part,
            location: { section, paragraph: paragraphNo },
            format,
          });
        }
      }
      continue;
    }
    // 普通段落行：累积（支持多行段落）
    paragraphBuf.push(line.replace(/^>\s*/, ''));
    // txt 每行即段落；md 段落允许软换行，遇到空行/标题/列表/表格/代码围栏才 flush
    const nextRaw = lines[i + 1];
    if (format === 'txt') {
      flushParagraph();
    } else if (nextRaw === undefined) {
      flushParagraph();
    } else {
      const nt = nextRaw.trim();
      const NUMERIC_CLAUSE = /(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?\s*(?:px|pt|rem|em|%|ms|s)\b)/;
      if (!nt || MD_HEADING_RE.test(nt) || LIST_RE.test(nextRaw) || isTableRow(nt) || /^```/.test(nt)
        || (format === 'md' && NUMERIC_CLAUSE.test(line) && NUMERIC_CLAUSE.test(nt))) {
        flushParagraph();
      }
    }
  }
  flushParagraph();
  void limits;
}

/** 处理 PDF 页面数组 */
function parsePdfPages(pages, opts, push, limits) {
  let pageCount = 0;
  for (const p of pages || []) {
    const pageNo = Number(p.page) || pageCount + 1;
    pageCount += 1;
    const stack = [];
    let section = '';
    let paragraphNo = 0;
    const lines = String(p.text ?? '').split(/\r?\n/);
    let buf = [];
    const flush = () => {
      if (!buf.length) return;
      const joined = buf.join(' ').replace(/\s+/g, ' ').trim();
      buf = [];
      if (!joined) return;
      paragraphNo += 1;
      for (const sent of splitSentences(joined)) {
        for (const part of splitQuantParts(sent)) {
          push({
            statement: part,
            quote: part,
            location: { section, page: pageNo, paragraph: paragraphNo },
            format: 'pdf',
          });
        }
      }
    };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) { flush(); continue; }
      if (looksLikeHeadingLine(line)) {
        flush();
        const cm = CN_HEADING_RE.exec(line);
        if (cm) section = setHeading(stack, 1, (cm[1] + cm[2]).trim());
        else {
          const lv = /^(\d+)((?:\.\d+)*)/.exec(line);
          if (lv) section = setHeading(stack, lv[2].split('.').length, line);
          else section = setHeading(stack, 1, line);
        }
        continue;
      }
      const lm = LIST_RE.exec(raw);
      if (lm) {
        flush();
        paragraphNo += 1;
        const itemText = lm[2].trim();
        push({
          statement: itemText,
          quote: itemText,
          location: { section, page: pageNo, paragraph: paragraphNo },
          format: 'pdf',
        });
        continue;
      }
      buf.push(line);
    }
    flush();
  }
  if (pageCount === 0) limits.push('pdf-empty: PDF 未读到任何页面');
}

/** 处理 JSON 展平后的行（每行一条条款） */
const JSON_LINE_RE = /^([^:：]+)[：:]\s*(.*)$/;

function parseJsonLines(text, opts, push, limits) {
  const lines = String(text ?? '').split(/\r?\n/);
  let n = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    n += 1;
    let section = '';
    const m = JSON_LINE_RE.exec(line);
    if (m) {
      const keyPath = m[1].trim();
      const top = keyPath.replace(/\[.*$/, '').split('.')[0];
      const mapped = SECTION_NAME_BY_KEY[top];
      section = mapped ? (mapped === top ? mapped : `${mapped} (${top})`) : top;
    }
    push({
      statement: line,
      quote: line,
      location: { section, paragraph: n },
      format: 'json',
    });
  }
  void limits;
}

/** 处理 docx 结构化块 */
function parseDocxBlocks(blocks, opts, push, limits) {
  const mediaCount = Number(opts.mediaCount) || 0;
  const stack = [];
  let section = '';
  let paragraphNo = 0;
  for (const b of blocks || []) {
    if (b.type === 'heading') {
      section = setHeading(stack, b.level || 1, b.text);
      continue;
    }
    if (b.type === 'table') {
      for (const rowText of b.rowTexts || []) {
        paragraphNo += 1;
        const text = String(rowText || '').trim();
        if (!text) continue;
        push({
          statement: text,
          quote: text,
          location: { section, paragraph: paragraphNo },
          format: 'docx',
          mediaCount,
        });
      }
      continue;
    }
    if (b.type === 'paragraph') {
      const text = String(b.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      paragraphNo += 1;
      if (b.list) {
        push({
          statement: text,
          quote: text,
          location: { section, paragraph: paragraphNo },
          format: 'docx',
          mediaCount,
        });
        continue;
      }
      for (const sent of splitSentences(text)) {
        for (const part of splitQuantParts(sent)) {
          push({
            statement: part,
            quote: part,
            location: { section, paragraph: paragraphNo },
            format: 'docx',
            mediaCount,
          });
        }
      }
    }
  }
  if (mediaCount > 0) {
    limits.push(`docx 内嵌图片中的色值未解析（共 ${mediaCount} 张图片）；规范中该条款依赖图片内色值，请人工核对或提供文本版（如 hex 值 / 表格）`);
  }
}

/**
 * 规范条款切分主入口。
 * @param {string|Array|{blocks:Array}} input 文本 / PDF 页面数组 / docx 块
 * @param {{format?:string, blocks?:Array, mediaCount?:number, limits?:string[]}} opts
 * @returns {{clauses:Array, limits:string[]}}
 */
export function parseClauses(input, opts = {}) {
  const format = opts.format || 'txt';
  const limits = Array.isArray(opts.limits) ? [...opts.limits] : [];
  const clauses = [];
  const push = makeClauseFactory(clauses, limits);
  const mediaCount = Number(opts.mediaCount) || 0;

  if (format === 'docx' && (Array.isArray(opts.blocks) || (input && Array.isArray(input.blocks)))) {
    const blocks = Array.isArray(opts.blocks) ? opts.blocks : input.blocks;
    parseDocxBlocks(blocks, { mediaCount }, push, limits);
  } else if (format === 'pdf' || Array.isArray(input)) {
    const pages = Array.isArray(input) ? input : [];
    parsePdfPages(pages, opts, push, limits);
  } else if (format === 'json') {
    parseJsonLines(input, opts, push, limits);
  } else if (typeof input === 'string') {
    parseText(input, opts, push, limits);
  } else if (input && Array.isArray(input.pages)) {
    parsePdfPages(input.pages, opts, push, limits);
  } else if (input === undefined || input === null) {
    throw fail('E_SPEC_PARSE', { message: '规范文本为空，无法切分条款' });
  } else {
    parseText(String(input), opts, push, limits);
  }

  // docx 含图片但没有任何 parse-limited 条款 → 补一条人工核对条款，避免静默丢弃图片中的规范
  if (format === 'docx' && mediaCount > 0 && !clauses.some((c) => c.manualReason === 'parse-limited')) {
    const id = `c${clauses.length + 1}`;
    clauses.push({
      id,
      category: 'other',
      statement: `文档含 ${mediaCount} 张内嵌图片，图片中的规范内容（色值/图示）未自动解析，需人工核对；规范中该条款依赖图片内色值，请人工核对或提供文本版（如 hex 值 / 表格）`,
      quote: '',
      location: { section: '内嵌图片' },
      checkable: true,
      quantifiable: null,
      decision: 'manual',
      manualReason: 'parse-limited',
      extractor: 'rule',
    });
  }

  return { clauses, limits };
}

export default { parseClauses, clauseCategory, resolveManualReason, splitSentences, AUTO_KINDS, MANUAL_REASONS };

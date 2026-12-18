// checkup/ai/spec-parse.mjs — AI 规范条款补足（§5.6.3）
// 规则条款优先；模型只补足（同 location+kind 视为已有），quote 必须逐字出现在文本块中。
import path from 'node:path';
import {
  AI_TASKS,
  AI_DEFAULTS,
  modelNameOf,
  normalizeAiOptions,
  promptPathFor,
  readPromptVersion,
} from './config.mjs';
import { createAiClient, errorMessage, isCanceledNow } from './client.mjs';
import { normalizeForMatch } from './verify.mjs';
import { AUTO_KINDS, clauseCategory, resolveManualReason } from '../spec/clauses.mjs';
import { normalizeColor } from '../spec/quantify.mjs';

const ALLOWED_PROMPT_BASENAMES = new Set(Object.values(AI_TASKS).map((t) => t.promptFile));
const MAX_QUOTE = 500;
const AI_KINDS = new Set(AUTO_KINDS);
const NUMERIC_UNIT = Object.freeze({
  'font-size': 'px',
  spacing: 'px',
  radius: 'px',
  size: 'px',
  'page-width': 'px',
  contrast: ':1',
});

function charLen(s) {
  return Array.from(String(s)).length;
}

function clipChars(s, max) {
  const arr = Array.from(String(s ?? ''));
  return arr.length > max ? arr.slice(0, max).join('') : arr.join('');
}

function errOf(code, message) {
  return Object.assign(new Error(message), { code });
}

function parseItems(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    let s = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
    if (fence) s = fence[1].trim();
    if (!s.startsWith('{') && !s.startsWith('[')) {
      const a = s.indexOf('{');
      const b = s.lastIndexOf('}');
      if (a >= 0 && b > a) s = s.slice(a, b + 1);
    }
    try {
      parsed = JSON.parse(s);
    } catch {
      throw errOf('E_AI_BAD_JSON', '模型返回不是合法 JSON');
    }
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.items)) return parsed.items;
    if (Array.isArray(parsed.clauses)) return parsed.clauses;
  }
  throw errOf('E_AI_BAD_JSON', '模型返回缺少 items 数组');
}

/**
 * 把规范文本切成 ≤ maxChars 的文本块（按行累积，优先在空行/标题处断开）。
 * 最多返回 maxBlocks 块（模型增强只处理前 maxBlocks 块，其余留给规则提取）。
 */
export function buildSpecParseBlocks(text, { maxChars = AI_DEFAULTS.maxSpecParseBlockChars, maxBlocks = 4 } = {}) {
  const src = String(text ?? '');
  if (!src.trim()) return { blocks: [], chars: 0, truncated: false };
  const lines = src.split(/\r?\n/);
  const blocks = [];
  let cur = [];
  let curLen = 0;
  const max = Math.max(500, Number(maxChars) || AI_DEFAULTS.maxSpecParseBlockChars);
  const flush = () => {
    if (!cur.length) return;
    const t = cur.join('\n').trim();
    if (t) blocks.push({ blockId: `b${blocks.length + 1}`, text: t });
    cur = [];
    curLen = 0;
  };
  for (const line of lines) {
    const l = line.length + 1;
    if (cur.length && curLen + l > max) flush();
    cur.push(line);
    curLen += l;
  }
  flush();
  const limit = Math.max(1, Math.floor(Number(maxBlocks) || 4));
  const kept = blocks.slice(0, limit);
  return { blocks: kept, chars: src.length, truncated: blocks.length > limit };
}

function normalizeQuantifiable(quant, statement) {
  if (!quant || typeof quant !== 'object') return null;
  const kind = typeof quant.kind === 'string' ? quant.kind : '';
  if (!AI_KINDS.has(kind)) return null;
  if (kind === 'color') {
    const hex = typeof quant.value === 'string' ? normalizeColor(quant.value) : '';
    if (!hex) return null;
    return { kind: 'color', value: hex, unit: '' };
  }
  const value = Number(quant.value);
  if (!Number.isFinite(value) || value < 0) return null;
  const out = { kind, value, unit: typeof quant.unit === 'string' && quant.unit.trim() ? quant.unit.trim() : (NUMERIC_UNIT[kind] || '') };
  const tol = Number(quant.tolerance);
  if (Number.isFinite(tol) && tol >= 0) out.tolerance = tol;
  return out;
}

/**
 * 校验单个文本块里模型给出的条款。返回 {clauses, dropped, verified, conclusions}。
 * quote 必须（NFKC 归一后）逐字包含在该块文本中，否则丢弃。
 */
export function verifySpecParseItems(raw, blockText) {
  const items = parseItems(raw);
  const hay = normalizeForMatch(blockText);
  const clauses = [];
  let dropped = 0;
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      dropped += 1;
      continue;
    }
    const rawQuote = typeof item.quote === 'string' ? item.quote.trim() : '';
    const nq = normalizeForMatch(rawQuote);
    if (!nq || charLen(nq) > MAX_QUOTE || !hay.includes(nq)) {
      dropped += 1;
      continue;
    }
    let statement = typeof item.statement === 'string' ? item.statement.trim() : '';
    if (!statement) statement = rawQuote.slice(0, MAX_QUOTE);
    statement = clipChars(statement, MAX_QUOTE);
    const quant = normalizeQuantifiable(item.quantifiable, statement);
    const isAuto = !!(quant && AI_KINDS.has(quant.kind));
    let manualReason;
    if (!isAuto) {
      const asked = typeof item.manualReason === 'string' ? item.manualReason : '';
      const valid = ['subjective', 'missing-data', 'parse-limited'].includes(asked) ? asked : null;
      manualReason = valid || resolveManualReason(statement, quant, {});
    }
    const locRaw = item.location && typeof item.location === 'object' ? item.location : {};
    const section = typeof locRaw.section === 'string' && locRaw.section.trim() ? locRaw.section.trim() : '模型补足';
    const location = { section };
    if (Number.isFinite(Number(locRaw.paragraph))) location.paragraph = Number(locRaw.paragraph);

    const dedupeKey = `${normalizeForMatch(rawQuote)}|${quant ? quant.kind : 'manual'}`;
    if (seen.has(dedupeKey)) {
      dropped += 1;
      continue;
    }
    seen.add(dedupeKey);

    const clause = {
      id: `m${clauses.length + 1}`,
      category: clauseCategory(quant, statement),
      statement,
      quote: clipChars(rawQuote, MAX_QUOTE),
      location,
      checkable: item.checkable !== false,
      quantifiable: quant || null,
      decision: isAuto ? 'auto' : 'manual',
      extractor: 'model',
    };
    if (!isAuto) clause.manualReason = manualReason;
    clauses.push(clause);
  }
  return { clauses, dropped, verified: clauses.length, conclusions: items.length };
}

/** 规则条款与模型条款合并：规则优先（同 location 文本 + 同 kind 视为重复），模型只补足。 */
export function mergeSpecClauses(ruleClauses, modelClauses) {
  const out = [];
  const seenKind = new Set();
  const seenQuote = new Set();
  for (const c of Array.isArray(ruleClauses) ? ruleClauses : []) {
    if (!c) continue;
    out.push({ ...c });
    const loc = c.location && c.location.section ? String(c.location.section) : '';
    const kind = c.quantifiable && c.quantifiable.kind ? c.quantifiable.kind : 'manual';
    seenKind.add(`${loc}|${kind}`);
    seenQuote.add(normalizeForMatch(c.quote || ''));
  }
  for (const c of Array.isArray(modelClauses) ? modelClauses : []) {
    if (!c) continue;
    const loc = c.location && c.location.section ? String(c.location.section) : '';
    const kind = c.quantifiable && c.quantifiable.kind ? c.quantifiable.kind : 'manual';
    // "同 location+kind"：模型条款若模型 section 与规则 section 名不同，按 quote 更可靠——
    // 规则优先的实质是：同 quote 或同 location+kind 已有规则条款时不再重复。
    const qn = normalizeForMatch(c.quote || '');
    if (qn && seenQuote.has(qn)) continue;
    if (seenKind.has(`${loc}|${kind}`)) continue;
    if (qn) seenQuote.add(qn);
    seenKind.add(`${loc}|${kind}`);
    const { id: _id, ...rest } = c;
    out.push({ ...rest, extractor: 'model' });
  }
  // 重新编号 c1..cN，保持稳定
  return out.map((c, i) => ({ ...c, id: `c${i + 1}` }));
}

/**
 * AI 规范条款补足。失败不抛：返回 rule 条款与 aiStatus:'rule'。
 * @returns {Promise<{clauses:Array, aiMeta:object, aiStatus:'ai'|'rule'|'disabled', reason?:string}>}
 */
export async function runSpecParseAi({
  text,
  clauses: ruleClauses = [],
  ask,
  cfg,
  promptPath,
  jobId,
  isCanceled,
  options,
} = {}) {
  const taskCfg = AI_TASKS.specParse;
  const prompt = promptPath || promptPathFor('specParse');
  const model = modelNameOf(cfg);
  const promptVersion = readPromptVersion(prompt, taskCfg.promptVersion);
  const aiOpts = normalizeAiOptions(options);
  const meta = {
    model,
    promptVersion,
    calls: 0,
    verified: 0,
    dropped: 0,
    conclusions: 0,
    truncated: false,
    reason: null,
    blocks: 0,
  };
  const base = path.basename(String(prompt || ''));
  if (!ALLOWED_PROMPT_BASENAMES.has(base)) {
    meta.reason = `提示词不在白名单内：${base || '(空)'}`;
    return { clauses: mergeSpecClauses(ruleClauses, []), aiMeta: meta, aiStatus: 'rule', reason: meta.reason };
  }
  const ruleMerged = mergeSpecClauses(ruleClauses, []);
  const { blocks } = buildSpecParseBlocks(text, {
    maxBlocks: aiOpts.maxSpecParseBlocks,
    maxChars: AI_DEFAULTS.maxSpecParseBlockChars,
  });
  meta.blocks = blocks.length;
  if (!blocks.length) {
    return { clauses: ruleMerged, aiMeta: meta, aiStatus: 'rule' };
  }

  const maxCalls = Math.min(aiOpts.maxLlmCalls, taskCfg.maxCalls);
  let client;
  try {
    client = createAiClient({
      ask,
      cfg,
      promptPath: prompt,
      jobId,
      isCanceled,
      maxCalls,
      temperature: taskCfg.temperature,
      maxTokens: taskCfg.maxTokens,
      label: taskCfg.label,
    });
  } catch (err) {
    meta.reason = errorMessage(err);
    return { clauses: ruleMerged, aiMeta: meta, aiStatus: 'rule', reason: meta.reason };
  }

  const modelClauses = [];
  let failedReason = null;
  for (const block of blocks) {
    if (isCanceledNow(isCanceled)) {
      failedReason = '已取消';
      break;
    }
    if (client.calls >= maxCalls) {
      meta.truncated = true;
      break;
    }
    let raw;
    try {
      const res = await client.call({ blockId: block.blockId, text: block.text }, `${taskCfg.label}（${block.blockId}）`);
      if (res && res.skipped) {
        meta.truncated = true;
        break;
      }
      raw = res;
    } catch (err) {
      failedReason = isCanceledNow(isCanceled) || (err && err.code === 'E_CANCELED') ? '已取消' : errorMessage(err);
      break;
    }
    let checked;
    try {
      checked = verifySpecParseItems(raw, block.text);
    } catch (err) {
      failedReason = errorMessage(err);
      break;
    }
    meta.conclusions += checked.conclusions;
    meta.dropped += checked.dropped;
    modelClauses.push(...checked.clauses);
  }

  meta.calls = client.calls;
  if (client.truncated) meta.truncated = true;
  // 模型失败 → 全部用规则结果（丢弃模型已产出的条款）
  if (failedReason) {
    meta.reason = failedReason;
    meta.verified = 0;
    return { clauses: ruleMerged, aiMeta: meta, aiStatus: 'rule', reason: failedReason };
  }
  const merged = mergeSpecClauses(ruleClauses, modelClauses);
  const ruleCount = ruleMerged.length;
  meta.verified = Math.max(0, merged.length - ruleCount);
  meta.modelClauses = meta.verified;
  if (meta.verified === 0 && meta.conclusions > 0) {
    // 全部被丢弃：仍算调用成功（aiStatus 记录实际：无模型条款补足）
    meta.reason = meta.reason || 'model-clauses-all-dropped';
  }
  return { clauses: merged, aiMeta: meta, aiStatus: 'ai' };
}

export default { runSpecParseAi, buildSpecParseBlocks, verifySpecParseItems, mergeSpecClauses };

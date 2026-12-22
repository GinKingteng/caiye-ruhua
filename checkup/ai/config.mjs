// checkup/ai/config.mjs — AI 模块白名单、默认值与提示词路径（§5.6 / §9.2）
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/** AI 可挂载的任务白名单（§9.2）：只认识这三条提示词，绝不加载任意 prompt 路径。 */
export const AI_TASKS = Object.freeze({
  semantic: Object.freeze({
    key: 'semantic',
    promptFile: 'checkup-semantic.md',
    label: '语义检查',
    temperature: 0.1,
    maxTokens: 2000,
    maxCalls: 8,
    promptVersion: '2026.12.1',
  }),
  specParse: Object.freeze({
    key: 'specParse',
    promptFile: 'checkup-spec-parse.md',
    label: '规范解析增强',
    temperature: 0.1,
    maxTokens: 2000,
    maxCalls: 4,
    promptVersion: '2026.12.1',
  }),
  specDraft: Object.freeze({
    key: 'specDraft',
    promptFile: 'checkup-spec-draft.md',
    label: '设计规范起草',
    temperature: 0.2,
    maxTokens: 3000,
    maxCalls: 2,
    promptVersion: '2026.12.1',
  }),
});

export const SEMANTIC_TASKS = Object.freeze(['wd06', 'ct03', 'ct04']);

/** 语义检查任务的规则映射：task → 规则定义（issue 标题/严重级/类别）。 */
export const SEMANTIC_TASK_RULES = Object.freeze({
  wd06: Object.freeze({ ruleId: 'WD-06', category: 'WD', severity: 'low', name: '命名含义不明确' }),
  ct03: Object.freeze({ ruleId: 'CT-03', category: 'CT', severity: 'medium', name: '疑似错别字' }),
  ct04: Object.freeze({ ruleId: 'CT-04', category: 'CT', severity: 'medium', name: '术语不一致' }),
});

export const AI_DEFAULTS = Object.freeze({
  semantic: false,
  specEnhance: false,
  redact: true,
  maxLlmCalls: 8,
  maxSemanticBatch: 120,
  maxSemanticChars: 9000,
  maxSpecParseBlocks: 4,
  maxSpecParseBlockChars: 6000,
  maxDraftCalls: 2,
  maxCandidateText: 200,
  maxQuoteLen: 200,
  maxSuggestionLen: 60,
});

/** 把调用方传入的 ai 选项归一为统一结构（缺省关闭）。 */
export function normalizeAiOptions(ai) {
  const src = ai && typeof ai === 'object' ? ai : {};
  const num = (v, d, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return d;
    return Math.min(max, Math.max(min, Math.floor(n)));
  };
  return {
    semantic: src.semantic === true,
    specEnhance: src.specEnhance === true,
    redact: src.redact === false ? false : true,
    maxLlmCalls: num(src.maxLlmCalls, AI_DEFAULTS.maxLlmCalls, 0, 20),
    maxSemanticBatch: num(src.maxSemanticBatch, AI_DEFAULTS.maxSemanticBatch, 1, 500),
    maxSemanticChars: num(src.maxSemanticChars, AI_DEFAULTS.maxSemanticChars, 1000, 60000),
    maxSpecParseBlocks: num(src.maxSpecParseBlocks, AI_DEFAULTS.maxSpecParseBlocks, 1, 8),
    maxDraftCalls: num(src.maxDraftCalls, AI_DEFAULTS.maxDraftCalls, 1, 4),
  };
}

/** 从配置里取当前模型名（仅用于 aiMeta.model，不参与请求）。 */
export function modelNameOf(cfg) {
  if (!cfg || typeof cfg !== 'object') return '';
  const direct = cfg.model || cfg.modelName;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (cfg.activeModel && typeof cfg.activeModel === 'object') {
    const m = cfg.activeModel;
    if (typeof m.model === 'string' && m.model.trim()) return m.model.trim();
    if (typeof m.name === 'string' && m.name.trim()) return m.name.trim();
  }
  const list = Array.isArray(cfg.models) ? cfg.models : [];
  const activeId = cfg.activeModelId || cfg.activeId || (cfg.activeModel && cfg.activeModel.id);
  const hit = (activeId && list.find((m) => m && (m.id === activeId || m.name === activeId))) || list[0];
  if (hit && typeof hit === 'object') {
    const name = hit.model || hit.name || hit.id;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return '';
}

/** 任务 → 提示词绝对路径；只允许 AI_TASKS 中的白名单任务。 */
export function promptPathFor(task) {
  const entry = AI_TASKS[task];
  if (!entry) throw new Error(`未知的 AI 任务：${String(task)}（白名单：${Object.keys(AI_TASKS).join('/')}）`);
  return fileURLToPath(new URL(`../../prompt/${entry.promptFile}`, import.meta.url));
}

/** 读取提示词版本：优先首行 `<!-- version: X -->`，读不到时退化为 sha1 前 8 位。 */
export function readPromptVersion(promptPath, fallback = 'v1') {
  try {
    if (!promptPath || !existsSync(promptPath)) return fallback;
    const text = readFileSync(promptPath, 'utf8');
    const m = /^\s*<!--\s*version\s*:\s*([^\s>]+)\s*-->/i.exec(text);
    if (m) return m[1].trim();
    return createHash('sha1').update(text).digest('hex').slice(0, 8);
  } catch {
    return fallback;
  }
}

/** 解析提示词文件里的版本注释（导出给测试用）。 */
export function promptVersionFromText(text, fallback = 'v1') {
  if (typeof text !== 'string' || !text) return fallback;
  const m = /^\s*<!--\s*version\s*:\s*([^\s>]+)\s*-->/i.exec(text);
  if (m) return m[1].trim();
  return createHash('sha1').update(text).digest('hex').slice(0, 8);
}

export function taskConfig(task) {
  return AI_TASKS[task] || null;
}

/**
 * 裁页入画 · 原型体检 —— 后端纯函数核心统一出口。
 *
 * 外部（server.mjs / 测试）只需要从这里 import：
 *   runCheckup / parseRpToIr / parseHtmlToIr / IR helpers / errors / 规则注册表 / zip 读取
 */

export * from './errors.mjs';
export * from './version.mjs';

export {
  INPUT_KINDS, SEVERITIES, CATEGORIES, VERIFY_VALUES, SEVERITY_RANK, NODE_TYPES, ACTION_TYPES,
  mapNodeType, normalizeColor, naturalCompare, normalizeNode, makeParseReport,
  normalizeIr, finalizeIr, validateIr, assertIr, irSummary, findPage, findNode, IR_SCHEMA,
} from './ir.mjs';

export { readZipEntries, crc32, ZIP_DEFAULTS } from './safety/zip-read.mjs';

export { parseRpToIr, buildIrFromRp, readRpJson, rpJsonToIr, mapRpAction, extractStyleFromRaw } from './input/rp.mjs';
export {
  parseHtmlToIr, buildIrFromHtml, parseHtmlDocument, htmlToIr, buildIrFromZipEntries,
  tokenizeHtml, buildDomTree, mapHtmlTag, decodeEntities,
} from './input/html.mjs';

export { LIMITS, LIMIT_TEXT, formatBytes, limitsForMeta } from './input/limits.mjs';
export { validateInput, validateUploadMeta, detectInputKind, safeBaseName, extensionOf } from './input/validate.mjs';
export { isAxureHtml, extractJsonAfter, parseDocumentJs, extractPageData, detectAxure } from './input/axure-detect.mjs';

export { THRESHOLDS, normalizeThresholds, isLargeText } from './rules/thresholds.mjs';
export {
  RULES_META, RULE_IDS, RULES_META_SCHEMA, PROMPTS, getRuleMeta, buildRulesMeta, validateRuleMeta,
} from './rules/meta.mjs';
export {
  makeIssue, makeSpecItem, issueId, specItemId, categoryOf, normalizeNodeIds, defaultDedupeKey, normalizeConfidence,
} from './rules/issue.mjs';
export { sortIssues, dedupeIssues, resolveConflicts, ensureStableIds, SEVERITY_RANK as DEDUPE_SEVERITY_RANK, CATEGORY_ORDER, CONFLICT_CHAINS } from './rules/dedupe.mjs';
export { createContext, runAllRules, runRuleModules, finalizeIssues, lintIr, buildLintDoc } from './rules/context.mjs';
export { RULE_MODULES, RULES, loadRules, ruleById, validateRegistry } from './rules/registry.mjs';

export { runCheckup, runCheckupSync } from './run-checkup.mjs';

export { contrastRatio, parseColor, compositeColor, toHex, relativeLuminance, estimateTextLayout } from './rules/vs.mjs';
export { scanSensitiveText, redactSensitiveText, maskSensitive } from './rules/ct.mjs';

/** 裁页入画 · 原型体检 —— 版本与 schema 单一来源 */

export const CHECKUP_VERSION = '1.0.0';
export const IR_SCHEMA = 'caiye/checkup-ir/1';
export const REPORT_SCHEMA = 'caiye/checkup-report/1';
export const TOKENS_SCHEMA = 'caiye/design-tokens/1';
export const RULES_VERSION = '2026.12.1';

export const WARNING_CODES = Object.freeze([
  'AXURE11_FALLBACK',
  'PAGE_RENDER_TIMEOUT',
  'PAGE_RENDER_FAILED',
  'SCREENSHOT_FAILED',
  'SCREENSHOT_TRUNCATED',
  'MASTER_UNRESOLVED',
  'UNSUPPORTED_TYPE',
  'EXPR_UNPARSED',
  'GENERIC_HTML_PARTIAL',
  'GENERIC_HTML_MULTI_PAGE',
  'IMAGE_MISSING',
  'TEXT_MEASURE_ESTIMATED',
  'MULTI_PACKAGE_ROOT',
  'PATH_ESCAPE_ATTEMPT',
  'PAGE_LIMIT_SOFT',
  'AXURE_SINGLE_MODE',
  'STUDIO_EXPORT_FALLBACK',
  'AXURE_VERSION_UNKNOWN',
]);

export const UNEXECUTED_REASONS = Object.freeze([
  'no-spec',
  'generic-html',
  'ai-disabled',
  'unsupported-type',
  'limits',
  'no-nav-data',
  'input-kind',
  'no-data',
]);

export default { CHECKUP_VERSION, IR_SCHEMA, REPORT_SCHEMA, TOKENS_SCHEMA, RULES_VERSION, WARNING_CODES, UNEXECUTED_REASONS };

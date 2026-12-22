/**
 * 裁页入画 · 原型体检 —— 设计规范文档构建（§7.6 / §20）
 *
 * 本模块是 tokens 层与 report 层的胶水：
 *   buildSpecModel / buildSpecDoc  ← 复用 doc-model.mjs（13 章、md 同步、模板生成）
 *   renderSpecHtml(model, opts)    ← 复用 report/html.mjs 的规范模式渲染（完全自包含、无脚本、可打印）
 *   renderSpecDocx(model, opts)    ← 复用 report/docx.mjs 的规范模式（无第三方依赖的最小 docx）
 *   buildDesignSpec(checkup, tokens, opts) → { html, md, model, tokens }
 *
 * 规范模式复用报告 HTML renderer（opts.kind='spec' / model.kind='spec'），不另写一套页面骨架；
 * 样式全部内联在 report/html.mjs 中，本文件不引入外部资源与依赖。
 */
import {
  buildSpecModel as buildSpecModelBase,
  buildSpecDoc as buildSpecDocBase,
  serializeSpecMarkdown,
  parseSpecMarkdown,
  COMPONENT_LABELS,
} from './doc-model.mjs';
import { SPEC_CHAPTERS, SPEC_TEMPLATE_LABEL, SPEC_AI_LABEL } from './templates.mjs';
import { renderReportHtml } from '../report/html.mjs';
import { buildDocx } from '../report/docx.mjs';

/** 把 doc-model 的 meta.warnings 提升为 model.warnings（html/docx 规范模式读后者） */
export function normalizeSpecModel(model) {
  if (!model || typeof model !== 'object') return model;
  const metaWarnings = Array.isArray(model.meta?.warnings) ? model.meta.warnings : [];
  const warnings = Array.isArray(model.warnings) && model.warnings.length ? model.warnings.slice() : metaWarnings.slice();
  return { ...model, kind: 'spec', warnings };
}

/** buildSpecModel(tokens, md?, opts?) → 规范文档模型（kind:'spec'），warnings 已提升 */
export function buildSpecModel(tokens, md = null, opts = {}) {
  return normalizeSpecModel(buildSpecModelBase(tokens, md, opts));
}

/**
 * buildSpecDoc(checkup, tokens, opts?) → 规范文档模型
 * @param {object} checkup checkup.json（取 tool/source/input 元信息）
 * @param {object} tokens design-tokens.json
 * @param {object} [opts] { md, pages, toolName, toolVersion }
 */
export function buildSpecDoc(checkup, tokens, opts = {}) {
  return normalizeSpecModel(buildSpecDocBase(checkup || {}, tokens || {}, opts || {}));
}

/** renderSpecHtml(model, opts?) → 完全自包含的中文规范 HTML（复用报告 renderer 的 spec 模式） */
export function renderSpecHtml(model, opts = {}) {
  const m = normalizeSpecModel(model);
  return renderReportHtml(m, { ...(opts || {}), kind: 'spec' });
}

/** renderSpecDocx(model, opts?) → Buffer（最小合法 .docx，无第三方依赖） */
export function renderSpecDocx(model, opts = {}) {
  const m = normalizeSpecModel(model);
  return buildDocx(m, opts || {});
}

/**
 * buildDesignSpec(checkup, tokens, opts?) → { html, md, model, tokens }
 * - md 优先使用 opts.md（已存在的规范正文，避免覆盖人工/AI 修改）；否则从 model 序列化。
 * - html 总是重新渲染（与 tokens/md 当前状态一致）。
 */
export function buildDesignSpec(checkup, tokens, opts = {}) {
  const options = opts || {};
  const model = buildSpecDoc(checkup || {}, tokens || {}, options);
  const html = renderSpecHtml(model, options);
  const md = typeof options.md === 'string' && options.md.trim()
    ? options.md
    : serializeSpecMarkdown(model);
  return { html, md, model, tokens: tokens || {} };
}

export {
  serializeSpecMarkdown,
  parseSpecMarkdown,
  COMPONENT_LABELS,
  SPEC_CHAPTERS,
  SPEC_TEMPLATE_LABEL,
  SPEC_AI_LABEL,
};

export default {
  buildSpecModel,
  buildSpecDoc,
  renderSpecHtml,
  renderSpecDocx,
  buildDesignSpec,
  normalizeSpecModel,
  serializeSpecMarkdown,
  parseSpecMarkdown,
};

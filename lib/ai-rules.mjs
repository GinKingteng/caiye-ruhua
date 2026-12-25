/**
 * ai-rules.mjs — AI 增强（ARH 第二意见）的确定性规则、门禁与 HTML 工具。
 *
 * 设计原则：
 *  - 编排器与验收都在这里用代码完成，模型永远不能给自己打分放行；
 *  - 数字/文本守恒、原生结构不退步、审计零失败零告警、必须严格变好，缺一不可；
 *  - 这一层不依赖具体模型，可单测（tests/ai-rules.test.mjs）。
 */

import { existsSync, readFileSync } from 'node:fs';

export const AI_SCHEMA_VERSION = 1;
export const AI_MAX_ROUNDS = 3;

export function decodeEntitiesLite(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; } })
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ' '; } });
}

/** 去掉脚本/样式/注释/标签后的可读文本（用于数字守�恒与摘要）。 */
export function htmlToText(html) {
  return decodeEntitiesLite(String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeNumberToken(t) {
  return String(t || '').replace(/,/g, '').replace(/\s+/g, '');
}

/** 可读文本中的数字多重集合（含小数/百分号/负号）；返回 {counts:Map, ordered:Array} */
export function extractNumbers(htmlOrText) {
  const text = /<[a-z!/]/i.test(String(htmlOrText || '')) ? htmlToText(htmlOrText) : String(htmlOrText || '');
  const ordered = [];
  const counts = new Map();
  // 负号只在「不是紧跟字母/数字/下划线」时算数的符号：A-200 的 200 是编号不是 -200；-6.0% 仍是负数。
  const re = /\d[\d,]*(?:\.\d+)?%?/g;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index;
    const neg = start > 0 && text[start - 1] === '-' && !(start >= 2 && /[A-Za-z0-9_]/.test(text[start - 2]));
    const t = normalizeNumberToken((neg ? '-' : '') + m[0]);
    if (!t) continue;
    ordered.push(t);
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  return { counts, ordered };
}

/** original 有而 candidate 少了哪些数字（考虑次数）。 */
export function missingNumbers(originalHtml, candidateHtml) {
  const a = extractNumbers(originalHtml);
  const b = extractNumbers(candidateHtml);
  const missing = [];
  for (const [t, n] of a.counts.entries()) {
    const got = b.counts.get(t) || 0;
    for (let i = 0; i < n - got; i++) missing.push(t);
  }
  return missing;
}


/** 统计 HTML 中「可被本地转换器确定性识别的声明式交互」：details / aria tab / dialog 触发器。 */
export function declaredInteractions(html) {
  const tags = String(html || '').match(/<[a-zA-Z][^>]*>/g) || [];
  let details = 0, tabs = 0, dialogs = 0;
  for (const tag of tags) {
    if (/^<details\b/i.test(tag)) details++;
    if (/\baria-controls\s*=/i.test(tag) && /\baria-expanded\s*=/i.test(tag)) tabs++;
    if (/\baria-haspopup\s*=\s*["']dialog["']/i.test(tag) || /\bdata-modal-open\b/i.test(tag) || /\bdata-toggle\s*=\s*["']modal["']/i.test(tag)) dialogs++;
  }
  return { details, tabs, dialogs, total: details + tabs + dialogs };
}

export function sourceProfile(html) {
  const s = String(html || '');
  const scripts = s.match(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi) || [];
  const inlineScriptBytes = scripts.reduce((n, x) => n + (/<script\b[^>]*\bsrc\s*=/i.test(x) ? 0 : x.length), 0);
  const onAttrs = (s.match(/\son[a-z]+\s*=\s*["']/gi) || []).length;
  const buttons = (s.match(/<(button|a|summary|select|input)\b/gi) || []).length;
  const tables = (s.match(/<table\b/gi) || []).length;
  const ariaControls = (s.match(/aria-controls\s*=/gi) || []).length;
  const details = (s.match(/<details\b/gi) || []).length;
  const dialogs = (s.match(/role\s*=\s*["']dialog["']|<dialog\b/gi) || []).length;
  const rows = (s.match(/<tr\b/gi) || []).length;
  const inputs = (s.match(/<(input|textarea|select)\b/gi) || []).length;
  return { bytes: s.length, scripts: scripts.length, inlineScriptBytes, onAttrs, buttons, tables, rows, inputs, ariaControls, details, dialogs, interactionDemand: declaredInteractions(s) };
}

/**
 * 分诊：只有「静态/展示页」才进入 ARH。内联脚本多（SPA/逻辑渲染）、on* 绑定多、
 * 或源页交互控件很多但基线一个交互都没识别出来（低捕获陷阱）时，不整页重写，保留基线。
 */
export function triageSource(html, base) {
  const p = sourceProfile(html);
  if (p.inlineScriptBytes >= 4000 || p.onAttrs >= 2) {
    return { eligible: false, code: 'defer_dynamic', reason: `源页面含较多动态脚本/事件绑定（内联脚本 ${p.inlineScriptBytes} 字节，on* 绑定 ${p.onAttrs} 处），整页改写可能破坏交互，已保留基线；复杂交互请留给完整交互引擎。`, profile: p };
  }
  const baseIx = base && base.metrics ? base.metrics.interactions : 0;
  if (p.buttons >= 12 && baseIx === 0 && p.ariaControls + p.details + p.dialogs === 0) {
    return { eligible: false, code: 'defer_low_capture', reason: `源页面有 ${p.buttons} 个可点控件但基线未捕获到交互，属于低捕获陷阱；已保留基线，不冒险做整页重写。`, profile: p };
  }
  return { eligible: true, code: 'ai_arh', reason: '静态/展示页，适合 AI 第二意见（ARH）改写。', profile: p };
}

/** 从 convert 结果读取 compile-plan 的交互/结构指标。 */
export function readPlanMetrics(res) {
  const metrics = { interactions: 0, panels: 0, repeaters: 0, nativeInputs: 0, pages: 1, hotspots: 0 };
  try {
    if (res && res.pages && Array.isArray(res.pages)) metrics.pages = res.pages.length;
    const path = res && res.auditPath ? res.auditPath.replace(/audit-report\.json$/i, 'compile-plan.json') : null;
    if (!path) return metrics;
    if (!existsSync(path)) return metrics;
    const d = JSON.parse(readFileSync(path, 'utf8'));
    const pages = Array.isArray(d.pages) ? d.pages : [];
    if (pages.length) metrics.pages = pages.length;
    for (const p of pages) {
      const ix = Array.isArray(p.interactions) ? p.interactions : [];
      metrics.interactions += ix.length;
      metrics.hotspots += ix.filter(x => x && x.sourceId).length;
      metrics.panels += Array.isArray(p.dynamicPanels) ? p.dynamicPanels.length : 0;
      metrics.repeaters += Array.isArray(p.repeaters) ? p.repeaters.length : 0;
      metrics.nativeInputs += Array.isArray(p.nativeInputs) ? p.nativeInputs.length : 0;
    }
  } catch { /* 指标只用于门禁参考，读不到按 0 处理 */ }
  return metrics;
}

/**
 * 汇总一次转换的确定性质量画像。
 * @param {object} res convert() 返回值（/api/import-html 响应）
 * @param {string} htmlText 对应 HTML（候选=ARH 输出；基线=原始 HTML）
 * @param {string} originalHtml 原始 HTML（用于数字守恒）
 */
export function summarizeConversion(res, htmlText, originalHtml) {
  let audit = {};
  try {
    if (res && res.auditPath && existsSync(res.auditPath)) audit = JSON.parse(readFileSync(res.auditPath, 'utf8')) || {};
  } catch { audit = {}; }
  const failures = Array.isArray(audit.failures) ? audit.failures : [];
  const warnings = Array.isArray(res && res.warnings) ? res.warnings : [];
  const m = audit.metrics || {};
  const planMetrics = readPlanMetrics(res);
  const missing = missingNumbers(originalHtml || htmlText || '', htmlText || '');
  const score = failures.length * 100 + warnings.length * 20
    + (m.text_overlap_count || 0) * 10 + (m.text_image_overlap_count || 0) * 10
    + (m.text_clip_count || 0) * 10 + (m.invisible_text_count || 0) * 8
    + (m.missing_glyph_count || 0) * 6 + missing.length * 15;
  return {
    ok: !!(res && res.ok !== false),
    auditOk: failures.length === 0,
    failures,
    warnings,
    metrics: {
      textOverlap: m.text_overlap_count || 0,
      textImageOverlap: m.text_image_overlap_count || 0,
      textClip: m.text_clip_count || 0,
      invisibleText: m.invisible_text_count || 0,
      missingGlyph: m.missing_glyph_count || 0,
      ...planMetrics,
      nativeRepeaters: Array.isArray(res && res.nativeRepeaters) ? res.nativeRepeaters.length : 0,
      nativeTables: Array.isArray(res && res.nativeTables) ? res.nativeTables.length : 0,
    },
    data: {
      numbersOriginal: extractNumbers(originalHtml || htmlText || '').ordered.length,
      numbersCandidate: extractNumbers(htmlText || '').ordered.length,
      missingNumbers: Array.from(new Set(missing)).slice(0, 20),
      missingCount: missing.length,
    },
    rpBytes: (res && res.rpBytes) || 0,
    rpVersionUsed: (res && res.rpVersionUsed) || null,
    pages: planMetrics.pages || ((res && res.source && res.source.pages) || 1),
    interactions: planMetrics.interactions || 0,
    panels: planMetrics.panels || 0,
    inventory: {
      demand: declaredInteractions(originalHtml || htmlText || ''),
      declared: declaredInteractions(htmlText || ''),
    },
    score,
  };
}

/**
 * 确定性门禁：候选 ARH 是否比基线更好、且没造成任何退步。
 * @returns {{pass:boolean, improved:boolean, issues:string[], regression:boolean}}
 */
export function evaluateGate(base, cand) {
  const issues = [];
  const b = base.metrics || {};
  const c = cand.metrics || {};
  if (!cand.auditOk && cand.failures.length) {
    const sample = cand.failures.slice(0, 4).map(f => f.detail || f.title || f.text || f.gate || '审计失败').join('；');
    issues.push(`审计仍有 ${cand.failures.length} 处失败：${sample}`);
  }
  if (cand.warnings.length) {
    issues.push(`仍有 ${cand.warnings.length} 条转换告警：${cand.warnings.slice(0, 3).map(w => String(w).replace(/\s+/g, ' ').slice(0, 90)).join('；')}`);
  }
  if (cand.data.missingCount > 0) {
    issues.push(`文本数字缺失 ${cand.data.missingCount} 处：${cand.data.missingNumbers.join('、')}`);
  }
  if ((c.nativeRepeaters || 0) < (b.nativeRepeaters || 0)) {
    issues.push(`原生表格/重复器数量从 ${b.nativeRepeaters || 0} 退步到 ${c.nativeRepeaters || 0}`);
  }
  if ((c.nativeTables || 0) < (b.nativeTables || 0)) {
    issues.push(`原生表格数量从 ${b.nativeTables || 0} 退步到 ${c.nativeTables || 0}`);
  }
  if ((c.interactions || 0) < (b.interactions || 0)) {
    issues.push(`已识别交互数量从 ${b.interactions || 0} 退步到 ${c.interactions || 0}`);
  }
  if ((c.panels || 0) < (b.panels || 0)) {
    issues.push(`动态面板数量从 ${b.panels || 0} 退步到 ${c.panels || 0}`);
  }
  const demand = (base.inventory && base.inventory.demand) || null;
  const decl = (cand.inventory && cand.inventory.declared) || null;
  if (demand && decl) {
    for (const k of ['details', 'tabs', 'dialogs']) {
      if ((decl[k] || 0) < (demand[k] || 0)) {
        issues.push(`声明式交互退步：源页面 ${k}=${demand[k] || 0}，候选只剩 ${decl[k] || 0}（必须用原生 details / aria-controls+aria-expanded / aria-haspopup=dialog 保留）`);
      }
    }
  }
  const improved = cand.score < base.score;
  if (issues.length === 0 && !improved) issues.push(`没有比基线严格变好（基线分 ${base.score}，候选分 ${cand.score}）`);
  return { pass: issues.length === 0, improved, issues, regression: issues.some(x => /退步|缺失/.test(x)) };
}

/** 从模型输出里抠出 HTML：容忍 ```html 代码块与前后说明。 */
export function cleanArhHtml(raw) {
  let s = String(raw || '').trim();
  const fence = s.match(/```(?:html|HTML)?\s*([\s\S]*?)```/);
  if (fence && /<(?:!doctype|html)\b/i.test(fence[1])) s = fence[1].trim();
  const i = s.search(/<!doctype\s+html|<html\b/i);
  if (i > 0) s = s.slice(i);
  // 安全/确定性：去掉脚本与内联事件（ARH 只交付静态/声明式交互）
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(["'])[\s\S]*?\1/gi, '')
    .replace(/javascript:/gi, 'java-script:');
  return s.trim();
}

export function validateArhHtml(html) {
  const s = String(html || '');
  const issues = [];
  if (s.length < 120) issues.push('返回内容太短');
  if (!/<html\b/i.test(s)) issues.push('缺少 <html>');
  if (/<script\b/i.test(s)) issues.push('不应包含脚本');
  if (s.length > 2_000_000) issues.push('输出超过 2MB 上限');
  if (!/<body\b/i.test(s)) issues.push('缺少 <body>');
  return { ok: issues.length === 0, issues };
}

export function buildFeedback(base, cand, gate, round) {
  const lines = [];
  lines.push(`第 ${round} 轮结果：基线分 ${base.score}，本轮候选分 ${cand.score}；本轮未通过门禁。`);
  if (gate && gate.issues && gate.issues.length) lines.push('必须修复的问题：\n- ' + gate.issues.join('\n- '));
  lines.push('请只修复上面的问题，不要改动已经正确的布局与文案；所有数字、原生表格/重复器、已有交互必须保留；禁止脚本。只输出完整 HTML。');
  return lines.join('\n');
}

/** 给规划器/改写器的结构化摘要（不把整页 CSS/JS 泼给模型）。 */
export function buildPageDigest(html, base) {
  const p = sourceProfile(html || '');
  const text = htmlToText(html || '');
  return {
    profile: p,
    visibleTextSample: text.slice(0, 1800),
    numberCount: extractNumbers(html || '').ordered.length,
    baseline: base ? {
      score: base.score, failures: base.failures.slice(0, 8).map(f => ({ gate: f.gate, detail: f.detail || f.text || f.widget || '' })),
      warnings: base.warnings.slice(0, 8).map(w => String(w).replace(/\s+/g, ' ').slice(0, 220)),
      metrics: base.metrics,
    } : null,
  };
}

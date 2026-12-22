/**
 * 裁页入画 · 原型体检 —— 报告内容模型（纯函数）
 *
 * buildReportModel(checkup, {assets}) → ReportModel
 *   - checkup 来自 checkup.json（schema caiye/checkup-report/1），issues 字段/状态非法时
 *     不抛错、默认化并在 model.warnings 里给警告（HTML 顶部横幅展示）。
 *   - 统计值（bySeverity/byCategory/auto/llm/manual）一律由 issues 现算，不以 checkup.stats 为准；
 *     传入 checkup.stats 与重算结果不一致时记警告。
 *   - 与 opts.specCompare / opts.specClauses 核对，不一致/规范项未命中记警告。
 *   - 证据图片登记见 report/images.mjs（assets 目录路径由调用方传入；不存在则记为缺失）。
 */
import { REPORT_SCHEMA, CHECKUP_VERSION } from '../version.mjs';
import {
  createImageRegistry, MAX_INLINE_IMAGES, imageMissingText, dataUriToBuffer,
} from './images.mjs';

export const SEVERITY_ORDER = ['high', 'medium', 'low'];
export const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };
export const SEVERITY_LABELS = { high: '高', medium: '中', low: '低' };

export const STATUS_ORDER = ['open', 'confirmed', 'false-positive', 'ignored'];
export const STATUS_LABELS = {
  open: '待确认',
  confirmed: '已确认',
  'false-positive': '误报',
  ignored: '已忽略',
};

export const CATEGORY_ORDER = ['ST', 'WD', 'IX', 'VS', 'CT'];
export const CATEGORY_LABELS = {
  ST: '结构（ST）',
  WD: '元件（WD）',
  IX: '交互（IX）',
  VS: '视觉（VS）',
  CT: '内容（CT）',
};
const PREFIX_CATEGORY = { ST: 'ST', WD: 'WD', IX: 'IX', VS: 'VS', CT: 'CT' };
const CATEGORY_ALIASES = {
  structure: 'ST', widget: 'WD', interaction: 'IX', visual: 'VS', content: 'CT',
  '结构': 'ST', '元件': 'WD', '交互': 'IX', '视觉': 'VS', '内容': 'CT',
};
/** 任意 category 值（前缀码/全称/中文）→ 前缀码 ST/WD/IX/VS/CT；未知原样返回 */
export function categoryCode(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  const up = s.toUpperCase();
  if (PREFIX_CATEGORY[up]) return PREFIX_CATEGORY[up];
  return CATEGORY_ALIASES[s] || CATEGORY_ALIASES[s.toLowerCase()] || s;
}

export const VERIFY_LABELS = { rule: '自动', llm: '模型', manual: '人工' };

export const AI_STATUS_VALUES = ['executed', 'disabled', 'failed', 'running', 'partial'];
export const AI_PARSE_VALUES = ['ai', 'rule', 'disabled', 'failed'];
export const AI_DRAFT_VALUES = ['ai', 'template', 'disabled', 'failed'];
export const AI_STATUS_LABELS = {
  executed: '已执行',
  disabled: '未开启',
  failed: '失败（不影响其它检查）',
  running: '进行中',
  partial: '部分执行',
  ai: 'AI 执行',
  rule: '规则抽取',
  template: '模板生成（未启用 AI 归纳）',
};

export function severityLabel(s) {
  return SEVERITY_LABELS[s] || String(s ?? '');
}

export function statusLabel(s) {
  return STATUS_LABELS[s] || String(s ?? '');
}

export function categoryLabel(c) {
  return CATEGORY_LABELS[categoryCode(c)] || String(c ?? '');
}

export function verifyLabel(v) {
  return VERIFY_LABELS[v] || String(v ?? '');
}

export function aiStatusLabel(s) {
  return AI_STATUS_LABELS[s] || String(s ?? '');
}

export function categoryOf(issue) {
  const c = issue && typeof issue.category === 'string' ? categoryCode(issue.category) : '';
  if (c && PREFIX_CATEGORY[c]) return c;
  const rid = String(issue?.ruleId || '');
  const prefix = rid.slice(0, 2).toUpperCase();
  if (PREFIX_CATEGORY[prefix]) return prefix;
  return c || 'other';
}

/** 本地时间 ISO（带时区偏移），供报告时间展示与 generatedAt */
export function localIsoNow(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = n => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** ISO/时间值 → 本地时间字符串；非法值原样（空值返回 '—'） */
export function formatTime(value, opts = {}) {
  if (value === null || value === undefined || value === '') return '—';
  let d;
  if (value instanceof Date) d = value;
  else if (typeof value === 'number') d = new Date(value);
  else if (typeof value === 'string') {
    const s = value.trim();
    // 仅日期或带空格的时间按本地时间解析
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { const [y, m, day] = s.split('-').map(Number); d = new Date(y, m - 1, day); }
    else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s)) d = new Date(s.replace(' ', 'T'));
    else d = new Date(s);
  } else d = new Date(String(value));
  if (!d || Number.isNaN(d.getTime())) return String(value);
  const pad = n => String(n).padStart(2, '0');
  const out = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return opts.seconds ? `${out}:${pad(d.getSeconds())}` : out;
}

export function durationText(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  const s = n / 1000;
  if (s < 60) return `${Math.round(s * 10) / 10}s`;
  const m = Math.floor(s / 60), sec = Math.round(s - m * 60);
  return `${m}分${sec}秒`;
}

export { MAX_INLINE_IMAGES, imageMissingText, dataUriToBuffer };

/**
 * 按 ruleId + pageId 聚合视图，不改 issues 原数组、不改 total。
 * 聚合结果 items 保留全部命中，count === items.length。
 */
export function groupIssues(issues = []) {
  const map = new Map();
  for (const raw of Array.isArray(issues) ? issues : []) {
    if (!raw || typeof raw !== 'object') continue;
    const ruleId = String(raw.ruleId || '');
    const pageId = String(raw.page?.id ?? raw.page?.name ?? raw.pageId ?? '');
    const key = `${ruleId}|${pageId}`;
    let g = map.get(key);
    if (!g) {
      g = {
        key,
        ruleId,
        pageId,
        pageName: String(raw.page?.name ?? raw.pageName ?? ''),
        title: String(raw.title || ruleId),
        category: categoryOf(raw),
        severity: SEVERITY_RANK[raw.severity] !== undefined ? raw.severity : 'medium',
        count: 0,
        items: [],
      };
      map.set(key, g);
    }
    if (SEVERITY_RANK[raw.severity] < SEVERITY_RANK[g.severity]) g.severity = raw.severity;
    g.items.push(raw);
    g.count++;
  }
  return [...map.values()].sort((a, b) =>
    (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
    || b.count - a.count
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function normalizeStatus(s) {
  return STATUS_ORDER.includes(s) ? s : 'open';
}

function normalizeIssue(raw, index) {
  const it = raw && typeof raw === 'object' ? { ...raw } : {};
  const ruleId = String(it.ruleId || '');
  const category = categoryOf(it);
  const page = it.page && typeof it.page === 'object' ? { ...it.page, id: String(it.page.id ?? ''), name: String(it.page.name ?? it.page.id ?? '') } : { id: '', name: '' };
  const statusRaw = it.status;
  const status = normalizeStatus(statusRaw);
  const severity = SEVERITY_RANK[it.severity] !== undefined ? it.severity : 'medium';
  const evidence = it.evidence && typeof it.evidence === 'object' ? { ...it.evidence } : {};
  const verifyRaw = it.verify ?? evidence.verify;
  const verify = ['rule', 'llm', 'manual'].includes(verifyRaw) ? verifyRaw : 'rule';
  const snippet = it.snippet ?? evidence.snippet ?? '';
  return {
    ...it,
    id: String(it.id ?? `issue-${index + 1}`),
    ruleId,
    category,
    severity,
    title: String(it.title ?? ruleId),
    detail: String(it.detail ?? ''),
    advice: String(it.advice ?? it.suggestion ?? ''),
    snippet: typeof snippet === 'string' ? snippet : String(snippet ?? ''),
    status,
    statusRaw: statusRaw === undefined ? 'open' : String(statusRaw),
    verify,
    page,
    nodeIds: Array.isArray(it.nodeIds) ? it.nodeIds.map(String) : [],
    evidence,
  };
}

function sortIssues(list) {
  return list.slice().sort((a, b) => {
    const sa = STATUS_ORDER.indexOf(a.status), sb = STATUS_ORDER.indexOf(b.status);
    if (sa !== sb) return sa - sb;
    const va = SEVERITY_RANK[a.severity] ?? 9, vb = SEVERITY_RANK[b.severity] ?? 9;
    if (va !== vb) return va - vb;
    const ca = CATEGORY_ORDER.indexOf(a.category), cb = CATEGORY_ORDER.indexOf(b.category);
    if (ca !== cb) return (ca < 0 ? 99 : ca) - (cb < 0 ? 99 : cb);
    if (a.page.name !== b.page.name) return a.page.name < b.page.name ? -1 : 1;
    if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
}

function countBy(list, keyFn) {
  const out = {};
  for (const it of list) {
    const k = keyFn(it);
    if (k === null || k === undefined) continue;
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

export function computeIssueSummary(issues = []) {
  const list = Array.isArray(issues) ? issues : [];
  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const it of list) if (bySeverity[it.severity] !== undefined) bySeverity[it.severity]++;
  const byCategoryRaw = countBy(list, it => it.category);
  const byCategory = {};
  for (const c of [...CATEGORY_ORDER, ...Object.keys(byCategoryRaw).filter(c => !CATEGORY_ORDER.includes(c)).sort()]) {
    if (byCategoryRaw[c]) byCategory[c] = byCategoryRaw[c];
  }
  const byStatus = { open: 0, confirmed: 0, 'false-positive': 0, ignored: 0 };
  for (const it of list) if (byStatus[it.status] !== undefined) byStatus[it.status]++;
  const byVerify = { rule: 0, llm: 0, manual: 0 };
  for (const it of list) if (byVerify[it.verify] !== undefined) byVerify[it.verify]++;
  return {
    total: list.length,
    bySeverity,
    byCategory,
    byStatus,
    auto: byVerify.rule,
    llm: byVerify.llm,
    manual: byVerify.manual,
  };
}

function normalizeWarnings(list) {
  const out = [];
  for (const w of Array.isArray(list) ? list : []) {
    if (w === null || w === undefined) continue;
    if (typeof w === 'string') { out.push({ code: w, message: w, pageId: '', pageName: '' }); continue; }
    if (typeof w === 'object') {
      out.push({
        code: String(w.code ?? w.type ?? ''),
        message: String(w.message ?? w.detail ?? w.code ?? ''),
        pageId: w.pageId !== undefined ? String(w.pageId) : '',
        pageName: String(w.pageName ?? ''),
        ...w,
      });
    }
  }
  return out;
}

function normalizeAiStatus(ai, aiMeta) {
  const src = ai && typeof ai === 'object' ? ai : {};
  const meta = aiMeta && typeof aiMeta === 'object' ? aiMeta : {};
  const semMeta = meta.semantic && typeof meta.semantic === 'object' ? meta.semantic : {};
  const specMeta = meta.spec && typeof meta.spec === 'object' ? meta.spec : {};
  const semantic = AI_STATUS_VALUES.includes(src.semantic) ? src.semantic : 'disabled';
  const specParse = AI_PARSE_VALUES.includes(src.specParse) ? src.specParse : 'disabled';
  const specDraft = AI_DRAFT_VALUES.includes(src.specDraft) ? src.specDraft : 'disabled';
  const dropped = Number(semMeta.dropped ?? specMeta.dropped ?? 0);
  const truncated = semMeta.truncated === true;
  return {
    semantic,
    specParse,
    specDraft,
    model: semMeta.model ?? specMeta.model ?? src.model ?? null,
    promptVersion: semMeta.promptVersion ?? specMeta.promptVersion ?? src.promptVersion ?? null,
    message: src.message ? String(src.message) : '',
    calls: Number.isFinite(Number(semMeta.calls)) ? Number(semMeta.calls) : 0,
    candidates: Number.isFinite(Number(semMeta.candidates)) ? Number(semMeta.candidates) : 0,
    verified: Number.isFinite(Number(semMeta.verified)) ? Number(semMeta.verified) : 0,
    dropped: Number.isFinite(dropped) ? dropped : 0,
    truncated,
    draftFallbackReason: specMeta.draftFallbackReason ?? null,
  };
}

function normalizeUnexecuted(list) {
  const out = [];
  for (const u of Array.isArray(list) ? list : []) {
    if (!u) continue;
    if (typeof u === 'string') { out.push({ ruleId: u, reason: '' }); continue; }
    if (typeof u === 'object') out.push({ ruleId: String(u.ruleId ?? u.id ?? ''), reason: String(u.reason ?? '') });
  }
  return out;
}

const MANUAL_REASON_ALIAS = {
  subjective: 'subjective', 'subjective-judgment': 'subjective',
  missingData: 'missingData', 'missing-data': 'missingData',
  parseLimited: 'parseLimited', 'parse-limited': 'parseLimited',
};

function normalizeSpecCompare(input, warnings, opts) {
  let raw = null;
  const fromCheckup = input && typeof input === 'object' ? input : null;
  const fromOpts = opts.specCompare && typeof opts.specCompare === 'object' ? opts.specCompare : null;
  if (fromCheckup && fromOpts) {
    const same = JSON.stringify(stripBig(fromCheckup)) === JSON.stringify(stripBig(fromOpts));
    if (!same) warnings.push('spec-compare.json 与 checkup.json 中的规范比对不一致，以 checkup.json 为准');
    raw = fromCheckup;
  } else if (fromCheckup) raw = fromCheckup;
  else if (fromOpts) {
    raw = fromOpts;
    warnings.push('checkup.json 未记录规范比对，已使用 spec-compare.json');
  }
  if (!raw) return null;

  const items = Array.isArray(raw.items) ? raw.items.map(x => ({ ...x })) : [];
  const failItems = items.filter(i => i && i.status === 'fail');
  // 冲突条款单列（不计入三态）：status manual + manualReason 'conflict' 的项归入冲突清单
  const isConflictItem = i => i && (i.conflict === true || i.manualReason === 'conflict');
  const manualItems = items.filter(i => i && i.status === 'manual' && !isConflictItem(i));
  const conflictItems = items.filter(isConflictItem);
  const passItems = items.filter(i => i && i.status === 'pass');
  const pass = Number.isFinite(Number(raw.pass)) ? Number(raw.pass) : passItems.length;
  // 以实际明细为准：不通过/人工确认条数必须与 failItems/manualItems 一致，条款总数 = 通过 + 不通过 + 人工（A+B=N）
  const fail = failItems.length;
  const manual = manualItems.length;
  const clauses = pass + fail + manual;
  const auto = pass + fail;
  const autoRate = clauses > 0 ? Number(Math.min(1, auto / clauses).toFixed(4)) : 0;
  const conflictCount = conflictItems.length;
  const total = clauses + conflictCount;
  if (Number.isFinite(Number(raw.total)) && Number(raw.total) !== total) {
    warnings.push(`规范比对记录的条款总数（${raw.total}）与明细（可判定 ${clauses} + 冲突 ${conflictCount}）不一致，已按明细数显示`);
  }
  if (Number.isFinite(Number(raw.fail)) && Number(raw.fail) !== fail) warnings.push(`规范比对记录的不通过数（${raw.fail}）与明细条数（${fail}）不一致，已按明细条数显示`);
  if (Number.isFinite(Number(raw.manual)) && Number(raw.manual) !== manual) warnings.push(`规范比对记录的人工确认数（${raw.manual}）与明细条数（${manual}）不一致，已按明细条数显示`);
  const reasonCount = { subjective: 0, missingData: 0, parseLimited: 0 };
  for (const it of manualItems) {
    const r = MANUAL_REASON_ALIAS[it.manualReason] || it.manualReason;
    if (reasonCount[r] !== undefined) reasonCount[r]++;
  }
  const manualByReason = { ...reasonCount, ...(raw.manualByReason && typeof raw.manualByReason === 'object' ? raw.manualByReason : {}) };
  const conflicts = Array.isArray(raw.conflicts) ? raw.conflicts : [];

  // 规范项未命中：items 的 clauseId 对照 opts.specClauses
  const sc = opts.specClauses;
  if (sc !== undefined && sc !== null) {
    const ids = new Set();
    const arr = Array.isArray(sc) ? sc : (Array.isArray(sc?.clauses) ? sc.clauses : []);
    for (const c of arr) {
      if (typeof c === 'string') ids.add(c);
      else if (c && typeof c === 'object') {
        const id = c.id ?? c.clauseId;
        if (id) ids.add(String(id));
      }
    }
    const missed = new Set();
    for (const it of items) {
      const cid = it?.specRef?.clauseId ?? it?.clauseId ?? null;
      if (cid && ids.size && !ids.has(String(cid))) missed.add(String(cid));
    }
    if (missed.size) warnings.push(`规范项未命中（已记录 ${missed.size} 条）：${[...missed].sort().slice(0, 10).join('、')}`);
    if (ids.size === 0 && items.length > 0) warnings.push('规范条款清单为空，无法核对规范项命中');
  }

  return {
    clauses,
    auto,
    pass,
    fail,
    manual,
    autoRate,
    manualByReason,
    conflicts,
    conflictItems,
    conflictCount,
    total,
    counts: { total, judgeable: clauses, pass, fail, manual, conflict: conflictCount, auto, autoRate },
    items,
    passItems,
    failItems,
    manualItems,
  };
}

function stripBig(obj) {
  // 比对时忽略 possible 的 generatedAt/timestamp 字段
  const clone = JSON.parse(JSON.stringify(obj ?? {}));
  for (const k of ['generatedAt', 'createdAt', 'updatedAt', 'timestamp']) delete clone[k];
  return clone;
}

function normalizeRules(meta) {
  let raw = [];
  if (Array.isArray(meta)) raw = meta;
  else if (meta && typeof meta === 'object') raw = Array.isArray(meta.rules) ? meta.rules : Object.values(meta.rules || {});
  const out = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    out.push({
      id: String(r.id ?? r.ruleId ?? ''),
      name: String(r.name ?? r.title ?? ''),
      category: String(r.category ?? ''),
      severity: SEVERITY_RANK[r.severity] !== undefined ? r.severity : (r.severity ? String(r.severity) : ''),
      mode: String(r.mode ?? ''),
      version: String(r.version ?? ''),
      exemptions: Array.isArray(r.exemptions) ? r.exemptions : [],
    });
  }
  return out;
}

function normalizeRulesByCategory(meta, rules) {
  if (meta && typeof meta === 'object' && meta.counts && typeof meta.counts === 'object') return { ...meta.counts };
  const out = {};
  for (const r of rules) {
    const c = r.category || PREFIX_CATEGORY[r.id.slice(0, 2)] || 'other';
    out[c] = (out[c] || 0) + 1;
  }
  return out;
}

function oneLiner(text, max = 80) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + '…';
}

/**
 * @param {object} checkup checkup.json 内容
 * @param {object} opts {assets?: string|{dir}, specCompare?, specClauses?, rulesMeta?, pages?, designTokens?, designSpec?, generatedAt?, kind?}
 * @returns ReportModel
 */
export function buildReportModel(checkup, opts = {}) {
  const c = checkup && typeof checkup === 'object' && !Array.isArray(checkup) ? checkup : {};
  const o = opts && typeof opts === 'object' ? opts : {};
  const warnings = [];

  if (c.schema !== undefined && c.schema !== REPORT_SCHEMA) {
    warnings.push(`checkup.json schema 不是 ${REPORT_SCHEMA}（实际：${String(c.schema)}），已按兼容方式尝试渲染`);
  }

  const rawIssues = Array.isArray(c.issues) ? c.issues : [];
  if (c.issues !== undefined && !Array.isArray(c.issues)) warnings.push('checkup.json 的 issues 字段不是数组，已按空列表处理');
  const normalized = [];
  let badStatus = 0;
  rawIssues.forEach((raw, i) => {
    const it = normalizeIssue(raw, i);
    if (it.statusRaw !== it.status) badStatus++;
    normalized.push(it);
  });
  if (badStatus > 0) warnings.push(`有 ${badStatus} 条问题的状态值不在 open/confirmed/false-positive/ignored 范围内，已按待确认处理`);

  const sorted = sortIssues(normalized);
  const summary = computeIssueSummary(sorted);

  const provided = c.stats && typeof c.stats === 'object' ? c.stats : null;
  if (provided) {
    const mismatched = [];
    if (provided.total !== undefined && Number(provided.total) !== summary.total) mismatched.push(`total（记录 ${provided.total}，重算 ${summary.total}）`);
    if (provided.bySeverity && (Number(provided.bySeverity.high) || 0) !== summary.bySeverity.high) mismatched.push(`high（记录 ${Number(provided.bySeverity.high) || 0}，重算 ${summary.bySeverity.high}）`);
    if (provided.bySeverity && (Number(provided.bySeverity.medium) || 0) !== summary.bySeverity.medium) mismatched.push(`medium（记录 ${Number(provided.bySeverity.medium) || 0}，重算 ${summary.bySeverity.medium}）`);
    if (provided.bySeverity && (Number(provided.bySeverity.low) || 0) !== summary.bySeverity.low) mismatched.push(`low（记录 ${Number(provided.bySeverity.low) || 0}，重算 ${summary.bySeverity.low}）`);
    for (const k of ['auto', 'llm', 'manual']) {
      if (provided[k] !== undefined && Number(provided[k]) !== summary[k]) mismatched.push(`${k}（记录 ${provided[k]}，重算 ${summary[k]}）`);
    }
    if (mismatched.length) warnings.push(`checkup.json 统计与问题明细重算结果不一致（以问题明细为准）：${mismatched.join('；')}`);
  }

  const parseReport = {
    warnings: normalizeWarnings(c.irSummary?.parseWarnings ?? c.parseReport?.warnings ?? c.parseWarnings ?? []),
    limits: normalizeWarnings([...(Array.isArray(c.irSummary?.limits) ? c.irSummary.limits : []), ...(Array.isArray(c.spec?.limits) ? c.spec.limits : []), ...(Array.isArray(c.parseReport?.limits) ? c.parseReport.limits : []), ...(Array.isArray(c.specLimits) ? c.specLimits : [])]),
  };
  const aiStatus = normalizeAiStatus(c.aiStatus ?? c.ai, c.aiMeta);
  const unexecutedRules = normalizeUnexecuted(c.unexecutedRules ?? c.unexecuted);
  const specCompare = normalizeSpecCompare(c.specCompare, warnings, { specCompare: o.specCompare, specClauses: o.specClauses });
  if (Array.isArray(o.specClauses) && o.specClauses.length && !c.designTokens) { /* 规范模式下方由 designSpec 承载 */ }

  // ---- 证据图片登记 ----
  const registry = createImageRegistry({
    assetsDir: typeof o.assets === 'string' ? o.assets : (o.assets && typeof o.assets === 'object' ? (o.assets.dir || o.assets.assetsDir || null) : null),
    maxInline: o.maxInline,
  });
  for (const it of sorted) {
    const rel = it.evidence?.crop ?? it.evidence?.image ?? it.evidence?.screenshot ?? null;
    if (rel) registry.add(String(rel), { kind: it.evidence?.fullPage ? 'page' : 'issue', pageId: it.page.id });
    const pageRel = it.evidence?.pageFull ?? null;
    if (pageRel) registry.add(String(pageRel), { kind: 'page', pageId: it.page.id });
  }
  if (specCompare) {
    for (const it of [...specCompare.failItems, ...specCompare.manualItems]) {
      const rel = it?.evidence?.crop ?? it?.evidence?.image ?? null;
      if (rel) registry.add(String(rel), { kind: 'issue' });
    }
  }
  const images = {};
  for (const e of registry.entries()) images[e.rel] = e;
  const imageStats = registry.stats();

  // ---- 规范比对人工清单 ----
  let manualChecklist = null;
  if (specCompare) {
    manualChecklist = {
      items: specCompare.manualItems,
      byReason: {
        subjective: specCompare.manualItems.filter(i => i.manualReason === 'subjective' || i.manualReason === 'subjective-judgment').map(i => ({ ...i, manualReason: i.manualReason === 'subjective-judgment' ? 'subjective' : i.manualReason })),
        missingData: specCompare.manualItems.filter(i => i.manualReason === 'missing-data' || i.manualReason === 'missingData').map(i => ({ ...i, manualReason: 'missingData' })),
        parseLimited: specCompare.manualItems.filter(i => i.manualReason === 'parse-limited' || i.manualReason === 'parseLimited').map(i => ({ ...i, manualReason: 'parseLimited' })),
      },
      unmapped: specCompare.manualItems.filter(i => !['subjective', 'subjective-judgment', 'missing-data', 'missingData', 'parse-limited', 'parseLimited'].includes(i.manualReason)),
    };
  }

  // ---- 规范符合性问题（verify === 'manual' 或 specRef 存在） ----
  const allClauseIssues = normalized.filter(it => it.verify === 'manual' || it.specRef || it.clauseId).slice()
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || String(a.clauseId ?? a.specRef?.clauseId ?? '').localeCompare(String(b.clauseId ?? b.specRef?.clauseId ?? '')) || String(a.id).localeCompare(String(b.id)));

  // ---- 风险 Top N ----
  const topRisks = sorted
    .filter(it => (it.status === 'open' || it.status === 'confirmed') && it.severity === 'high')
    .slice(0, 10)
    .map(it => ({ issueId: it.id, ruleId: it.ruleId, title: it.title, pageName: it.page.name, oneLiner: oneLiner(it.detail || it.title) }));

  // ---- 设计规范 / 令牌 ----
  const designTokens = o.designTokens ?? c.designTokens ?? null;
  let designSpec = null;
  const rawDesignSpec = o.designSpec ?? c.designSpec ?? null;
  if (rawDesignSpec && typeof rawDesignSpec === 'object') {
    const chapters = Array.isArray(rawDesignSpec.chapters) ? rawDesignSpec.chapters : [];
    const dm = rawDesignSpec.meta && typeof rawDesignSpec.meta === 'object' ? rawDesignSpec.meta : rawDesignSpec;
    designSpec = {
      title: dm.title || '设计规范',
      generatedAt: dm.generatedAt || null,
      draftMethod: dm.draftMethod || 'template',
      chapters: chapters.map(ch => ({ key: ch.key, title: ch.title || '', blockCount: Array.isArray(ch.blocks) ? ch.blocks.length : 0 })),
      chapterCount: chapters.length,
      warningCount: Array.isArray(dm.warnings) ? dm.warnings.length : 0,
      file: rawDesignSpec.file || 'design-spec.html',
    };
  }

  const rules = normalizeRules(o.rulesMeta);
  const appendix = {
    // modelDropped 优先取 aiMeta.semantic.dropped（已核对），缺省 0

    rules,
    rulesByCategory: normalizeRulesByCategory(o.rulesMeta, rules),
    thresholds: (o.rulesMeta && typeof o.rulesMeta === 'object' && o.rulesMeta.thresholds && typeof o.rulesMeta.thresholds === 'object') ? { ...o.rulesMeta.thresholds } : {},
    ignored: sorted.filter(it => it.status === 'ignored'),
    falsePositive: sorted.filter(it => it.status === 'false-positive'),
    modelDropped: aiStatus.dropped || 0,
    coveredPages: (() => {
      const src = Array.isArray(o.pages) ? o.pages : [];
      return src.map(p => (typeof p === 'string' ? p : String(p?.name ?? p?.id ?? ''))).filter(Boolean);
    })(),
  };

  const byStatus = {
    open: sorted.filter(it => it.status === 'open'),
    confirmed: sorted.filter(it => it.status === 'confirmed'),
    'false-positive': sorted.filter(it => it.status === 'false-positive'),
    ignored: sorted.filter(it => it.status === 'ignored'),
  };

  const rulesVersion = c.tool?.rulesVersion ?? null;
  const currentRulesVersion = o.rulesMeta && typeof o.rulesMeta === 'object' ? (o.rulesMeta.rulesVersion ?? null) : null;
  if (currentRulesVersion && rulesVersion && String(currentRulesVersion) !== String(rulesVersion)) {
    warnings.push(`本报告由规则版本 ${rulesVersion} 生成，当前程序规则版本为 ${currentRulesVersion}（重新导出不重算，仅重新渲染）`);
  }

  const kind = o.kind === 'spec' ? 'spec' : 'report';
  const generatedAt = o.generatedAt || c.generatedAt || c.meta?.generatedAt || localIsoNow(o.now instanceof Date ? o.now : new Date());
  const elapsedMs = c.elapsedMs ?? c.timing?.totalMs ?? c.stats?.elapsedMs ?? null;
  const projectName = c.projectName || c.input?.projectName || c.meta?.projectName || o.projectName || '';
  const inputKind = c.input?.kind || c.source?.kind || '';
  const inputFileName = c.input?.fileName || c.source?.fileName || '';
  const aiEnabled = c.options?.ai?.semantic === true || c.options?.ai?.specEnhance === true
    || (c.aiEnabled === true) || aiStatus.semantic === 'executed';
  const summaryOut = {
    ...summary,
    byCategory: { ...summary.byCategory },
    aiStatus: { semantic: aiStatus.semantic, specParse: aiStatus.specParse, specDraft: aiStatus.specDraft },
    unexecutedRules,
    parseWarnings: parseReport.warnings,
    limits: parseReport.limits,
  };

  const meta = {
    kind,
    schema: c.schema || REPORT_SCHEMA,
    projectName,
    inputKind,
    inputFileName,
    checkedAt: generatedAt,
    checkedAtText: formatTime(generatedAt),
    toolName: c.tool?.name || '裁页入画',
    toolVersion: c.tool?.version || CHECKUP_VERSION,
    rulesVersion,
    currentRulesVersion,
    generatedAt,
    generatedAtText: formatTime(generatedAt),
    elapsedMs: elapsedMs !== null && Number.isFinite(Number(elapsedMs)) ? Number(elapsedMs) : null,
    elapsedText: elapsedMs !== null && Number.isFinite(Number(elapsedMs)) ? durationText(Number(elapsedMs)) : '',
    pages: Number(c.irSummary?.pageCount) || appendix.coveredPages.length || 0,
    widgets: Number(c.irSummary?.widgetCount) || 0,
    mode: c.mode || null,
    aiEnabled,
  };

  const source = {
    fileName: c.input?.fileName || c.source?.fileName || '',
    kind: c.input?.kind || c.source?.kind || '',
    size: c.input?.size ?? c.source?.size ?? null,
    pages: Array.isArray(c.pages) ? c.pages : [],
  };

  const title = `「${source.fileName || projectName || '未命名原型'}」原型体检报告`;

  const groups = groupIssues(sorted);
  const model = {
    kind,
    title,
    meta,
    source,
    summary: summaryOut,
    issues: sorted,
    byStatus,
    groupIssues: groups,
    groups,
    specCompare,
    manualChecklist,
    clauseIssues: allClauseIssues,
    designTokens,
    designSpec,
    unexecutedRules,
    parseReport,
    aiStatus,
    aiDropped: aiStatus.dropped || appendix.modelDropped,
    topRisks,
    appendix,
    images,
    imageStats,
    warnings,
    options: { maxInline: MAX_INLINE_IMAGES },
  };
  return model;
}

export default {
  buildReportModel, groupIssues, formatTime, durationText, localIsoNow, computeIssueSummary, categoryCode,
  SEVERITY_LABELS, STATUS_LABELS, CATEGORY_LABELS, VERIFY_LABELS, AI_STATUS_LABELS,
  severityLabel, statusLabel, categoryLabel, verifyLabel, aiStatusLabel,
};

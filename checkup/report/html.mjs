/**
 * 裁页入画 · 原型体检 —— 静态报告 HTML 渲染（完全自包含、无脚本、可打印）
 *
 * renderReportHtml(model, opts) -> string
 *   - 内联 CSS（<style>），无 <script>、无外链、无 CDN、无事件属性；打印友好（@media print）。
 *   - 所有动态文本经 escapeHtml；内联样式色值仅接受 normalizeColor 校验后的颜色。
 *   - opts.kind === 'spec' 或 model.kind === 'spec' 时渲染设计规范文档（同样式复用）。
 */
import { normalizeColor } from '../tokens/stats.mjs';
import {
  SEVERITY_RANK, CATEGORY_ORDER, STATUS_LABELS, CATEGORY_LABELS, SEVERITY_LABELS,
  statusLabel, severityLabel, categoryLabel, verifyLabel, aiStatusLabel,
  formatTime, imageMissingText, MAX_INLINE_IMAGES,
} from './model.mjs';

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

const esc = escapeHtml;

function pct(n, d) {
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return '0%';
  return `${Math.round((n / d) * 1000) / 10}%`;
}

const REASON_LABELS = {
  'no-spec': '未提供规范',
  'generic-html': '通用 HTML 解析（无 Axure 结构）',
  'ai-disabled': 'AI 未开启',
  'unsupported-type': '不支持的元件类型',
  limits: '超出解析上限',
};

const MANUAL_REASON_LABELS = {
  subjective: '主观判断（需人工复核）',
  'subjective-judgment': '主观判断（需人工复核）',
  missingData: '缺少数据',
  'missing-data': '缺少数据',
  parseLimited: '解析受限',
  'parse-limited': '解析受限',
  unspecified: '未标注原因',
};

const CSS = `
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:#eef1f4;color:#1f2933;font:14px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
.page{max-width:1080px;margin:0 auto;padding:28px 20px 56px}
.cover{background:#fff;border:1px solid #d9e0e6;border-radius:12px;padding:26px 28px 22px;margin-bottom:16px}
.cover .kicker{font-size:12px;letter-spacing:.08em;color:#52606d;text-transform:uppercase;margin:0 0 6px}
.cover h1{font-size:25px;line-height:1.3;margin:0 0 10px;font-weight:700}
.cover .sub{color:#52606d;font-size:13px;margin:0 0 4px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.chip{display:inline-block;padding:3px 10px;border-radius:999px;background:#f0f4f8;color:#334e68;font-size:12px;border:1px solid #d9e2ec}
.chip.ok{background:#e3f9e5;border-color:#a7e3b0;color:#1b6535}
.chip.warn{background:#fff3c4;border-color:#f5d67b;color:#7c5a00}
.chip.bad{background:#fde8e8;border-color:#f6b5b5;color:#8a1c1c}
.card{background:#fff;border:1px solid #d9e0e6;border-radius:12px;padding:20px 24px;margin-bottom:16px}
.card h2{font-size:18px;margin:0 0 14px;padding-bottom:8px;border-bottom:2px solid #e4e9ee;display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.card h2 .num{color:#829ab1;font-size:13px;font-weight:600}
.card h3{font-size:15px;margin:18px 0 8px;color:#243b53}
.card h4{font-size:13.5px;margin:14px 0 6px;color:#334e68}
.muted{color:#627d98}
.small{font-size:12px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}
p{margin:8px 0}
ul,ol{margin:6px 0 8px;padding-left:22px}
li{margin:2px 0}
a{color:#1c6b52;text-decoration:none}
a:hover{text-decoration:underline}
.toc{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12.5px;margin:0;padding:0;list-style:none}
.toc a{color:#334e68}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:10px;margin:10px 0 4px}
.stat{border:1px solid #d9e2ec;border-radius:10px;padding:10px 12px;background:#f8fafc}
.stat .v{font-size:22px;font-weight:700;line-height:1.2}
.stat .l{font-size:12px;color:#627d98;margin-top:2px}
.stat.high .v{color:#b42318}
.stat.med .v{color:#b54708}
.stat.low .v{color:#0b6cb8}
table{width:100%;border-collapse:collapse;margin:8px 0 10px;font-size:13px}
th,td{border:1px solid #d9e2ec;padding:6px 8px;text-align:left;vertical-align:top;word-break:break-word;overflow-wrap:anywhere}
th{background:#f0f4f8;color:#243b53;font-weight:600;white-space:nowrap}
tbody tr:nth-child(even) td{background:#fafbfc}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;line-height:1.6;border:1px solid transparent;white-space:nowrap}
.badge.high{background:#fde8e8;color:#9b1c1c;border-color:#f6b5b5}
.badge.medium{background:#fef3c7;color:#8a5300;border-color:#f2d27a}
.badge.low{background:#e0f2fe;color:#075985;border-color:#a8d4f5}
.badge.open{background:#e0f2fe;color:#075985;border-color:#a8d4f5}
.badge.confirmed{background:#dcfce7;color:#166534;border-color:#9de3b3}
.badge.false-positive{background:#f1f5f9;color:#475569;border-color:#d5dde6}
.badge.ignored{background:#f1f5f9;color:#64748b;border-color:#d5dde6}
.badge.rule{background:#f0f4f8;color:#334e68;border-color:#d9e2ec}
.badge.llm{background:#ede9fe;color:#5b21b6;border-color:#cdbdf5}
.badge.manual{background:#fff3c4;color:#7c5a00;border-color:#f5d67b}
.badge.pass{background:#dcfce7;color:#166534;border-color:#9de3b3}
.badge.fail{background:#fde8e8;color:#9b1c1c;border-color:#f6b5b5}
.badge.manualstate{background:#fff3c4;color:#7c5a00;border-color:#f5d67b}
.issue{border:1px solid #d9e2ec;border-radius:10px;padding:12px 14px;margin:10px 0;background:#fff}
.issue .head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:6px}
.issue .title{font-weight:600;font-size:14px}
.issue .ruleid{font-size:12px;color:#486581}
.issue .meta{font-size:12px;color:#627d98;margin:2px 0 6px}
.issue .label{font-weight:600;color:#334e68;margin-right:4px}
pre.snippet{margin:6px 0;padding:8px 10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;word-break:break-word;font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;max-height:260px;overflow:auto}
.thumbs{display:flex;flex-wrap:wrap;gap:10px;margin:8px 0 2px;align-items:flex-start}
.thumb{border:1px solid #d9e2ec;border-radius:8px;padding:6px;background:#fafbfc;max-width:340px}
.thumb img{display:block;max-width:100%;height:auto;border-radius:4px}
.thumb .cap{font-size:11.5px;color:#627d98;margin-top:4px;word-break:break-all}
.img-missing{font-size:12px;color:#8a1c1c;background:#fdf2f2;border:1px dashed #f0b4b4;border-radius:6px;padding:6px 8px}
.banner{border-radius:10px;padding:10px 14px;margin-bottom:14px;font-size:13px;border:1px solid}
.banner.warn{background:#fff8dd;border-color:#f2d27a;color:#6b4e00}
.banner.info{background:#eef6ff;border-color:#b6d8f7;color:#0b3a66}
.banner ul{margin:4px 0 0}
.swatch{display:inline-block;width:16px;height:16px;border-radius:4px;border:1px solid #bcccdc;vertical-align:-3px;margin-right:6px}
.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:6px 18px;margin:8px 0}
.kv div{font-size:13px}
.kv .k{color:#627d98;margin-right:6px}
.chapter{margin-bottom:16px}
.chapter h2{font-size:19px}
.chapter h3{font-size:15px}
.cover-chapter .lead{font-size:15px;color:#334e68}
.cover-chapter .title-big{font-size:28px;font-weight:700;margin:4px 0 10px}
.spec-table td:first-child{white-space:nowrap}
.samples li{font-size:12.5px;color:#334e68}
.samples code{background:#f0f4f8;border-radius:4px;padding:0 4px;font-size:12px}
.foot{color:#829ab1;font-size:12px;text-align:center;margin-top:22px}
.issue.dim{opacity:.82}
.bar{height:8px;border-radius:4px;background:#e4e9ee;overflow:hidden;margin:4px 0}
.bar > i{display:block;height:100%;background:#1c6b52;border-radius:4px}
@media (max-width:640px){
  .page{padding:14px 10px 32px}
  .card{padding:14px 12px}
  .cover{padding:18px 14px}
  th{white-space:normal}
}
@media print{
  body{background:#fff}
  .page{max-width:none;padding:0}
  .card,.cover,.issue,.stat,.thumb{box-shadow:none}
  .card{border-color:#cbd2d9;break-inside:auto;page-break-inside:auto}
  .cover{break-inside:avoid;page-break-inside:avoid}
  .issue{break-inside:avoid;page-break-inside:avoid}
  tr{break-inside:avoid;page-break-inside:avoid}
  thead{display:table-header-group}
  h2,h3,h4{break-after:avoid;page-break-after:avoid}
  a{color:inherit;text-decoration:none}
  pre.snippet{max-height:none;overflow:visible}
  .toc a{color:#334e68}
  @page{margin:13mm}
}
`;

// ---------------- 通用片段 ----------------

function chip(label, cls = '') {
  return `<span class="chip ${cls ? esc(cls) : ''}">${esc(label)}</span>`;
}

function badge(label, cls) {
  return `<span class="badge ${esc(cls)}">${esc(label)}</span>`;
}

function severityBadge(s) {
  return badge(severityLabel(s), SEVERITY_RANK[s] !== undefined ? s : 'medium');
}

function statusBadge(s) {
  return badge(statusLabel(s), s);
}

function verifyBadge(v) {
  return badge(verifyLabel(v), ['rule', 'llm', 'manual'].includes(v) ? v : 'rule');
}

function safetyColor(value) {
  const c = normalizeColor(value);
  return c && /^(#[0-9A-F]{6}|rgba\(\d+, \d+, \d+, [0-9.]+\))$/.test(c) ? c : null;
}

function swatchHtml(value) {
  const c = safetyColor(value);
  return c ? `<span class="swatch" style="background:${esc(c)}"></span>` : '';
}

function textHtml(text) {
  return esc(text).replace(/\r?\n/g, '<br>');
}

function imageHtml(model, rel, alt = '证据截图') {
  const key = String(rel || '');
  if (!key) return '';
  const entry = model?.images?.[key];
  if (entry && entry.inline && entry.dataUri) {
    return `<div class="thumb"><img alt="${esc(alt)}" src="${esc(entry.dataUri)}"><div class="cap">${esc(key)}</div></div>`;
  }
  return `<div class="img-missing">${esc(imageMissingText(key, entry))}</div>`;
}

function thumbsHtml(model, issue) {
  const ev = issue?.evidence || {};
  const rels = [];
  for (const k of ['crop', 'image', 'screenshot', 'pageFull']) {
    if (typeof ev[k] === 'string' && ev[k] && !rels.includes(ev[k])) rels.push(ev[k]);
  }
  if (!rels.length) return '';
  return `<div class="thumbs">${rels.map(r => imageHtml(model, r, k_alt(r))).join('')}</div>`;
}

function k_alt(rel) {
  return /pages\//.test(rel) ? '页面截图' : '问题区域裁剪截图';
}

function tableHtml(columns, rows, cls = '') {
  const head = `<thead><tr>${columns.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>`;
  const body = `<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c === null || c === undefined ? '' : c}</td>`).join('')}</tr>`).join('') ||
    `<tr><td colspan="${Math.max(1, columns.length)}" class="muted">（无数据）</td></tr>`}</tbody>`;
  return `<table class="${esc(cls)}">${head}${body}</table>`;
}

function card(id, num, title, inner) {
  return `<section class="card" id="${esc(id)}"><h2><span class="num">${esc(num)}</span>${esc(title)}</h2>${inner}</section>`;
}

// ---------------- 报告 ----------------

function renderOverview(model) {
  const s = model.summary || {};
  const sev = s.bySeverity || { high: 0, medium: 0, low: 0 };
  const by = s.byStatus || {};
  const m = model.meta || {};
  const src = model.source || {};
  const stats = [
    ['问题总数', s.total ?? 0, ''],
    ['高', sev.high || 0, 'high'],
    ['中', sev.medium || 0, 'med'],
    ['低', sev.low || 0, 'low'],
    ['待确认', by.open || 0, ''],
    ['已确认', by.confirmed || 0, ''],
    ['误报', by['false-positive'] || 0, ''],
    ['已忽略', by.ignored || 0, ''],
    ['自动判定', s.auto || 0, ''],
    ['模型判定', s.llm || 0, ''],
    ['人工判定', s.manual || 0, ''],
  ];
  const statsHtml = `<div class="stats">${stats.map(([l, v, c]) => `<div class="stat ${c}"><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`).join('')}</div>`;
  const kv = [
    ['输入文件', src.fileName || '（未记录）'],
    ['输入类型', src.kind || '（未记录）'],
    ['页面数', m.pages ?? 0],
    ['元件数', m.widgets ?? 0],
    ['模式', m.mode || '（未记录）'],
    ['AI 开关', m.aiEnabled ? '已开启' : '未开启'],
    ['耗时', m.elapsedText || '（未记录）'],
    ['生成时间', m.generatedAtText || formatTime(m.generatedAt)],
    ['工具版本', `${m.toolName || '裁页入画'} ${m.toolVersion || ''}${m.rulesVersion ? `（规则集 ${m.rulesVersion}）` : ''}`],
  ];
  const kvHtml = `<div class="kv">${kv.map(([k, v]) => `<div><span class="k">${esc(k)}：</span>${esc(v)}</div>`).join('')}</div>`;
  let riskHtml = '';
  if (Array.isArray(model.topRisks) && model.topRisks.length) {
    riskHtml = `<h3>高风险问题 Top ${model.topRisks.length}</h3><ol>${model.topRisks.map(r => `<li>${severityBadge('high')} <span class="mono small">${esc(r.ruleId)}</span> <strong>${esc(r.title)}</strong>${r.pageName ? ` · ${esc(r.pageName)}` : ''}：${esc(r.oneLiner)}</li>`).join('')}</ol>`;
  } else {
    riskHtml = `<p class="muted">未发现高风险问题（或高风险问题已全部标记为误报/已忽略）。</p>`;
  }
  let designHtml = '';
  if (model.designSpec || model.designTokens) {
    const parts = [];
    if (model.designSpec) parts.push(`已生成设计规范（<span class="mono">${esc(model.designSpec.file || 'design-spec.html')}</span>，${esc(model.designSpec.chapters?.length ?? 0)} 章，正文方式：${esc(model.designSpec.draftMethod === 'ai' ? 'AI 归纳' : '模板生成')}${model.designSpec.warningCount ? `，注意：${esc(model.designSpec.warningCount)} 条与 tokens 不同步警告` : ''}）。`);
    if (model.designTokens && Array.isArray(model.designTokens.color?.palette)) parts.push(`设计令牌（caiye/design-tokens/1）：主色等色板见第 11 节。`);
    designHtml = `<div class="banner info">${parts.map(esc).join('<br>')}</div>`;
  }
  return card('overview', '1', '概览', statsHtml + kvHtml + riskHtml + designHtml);
}

function renderCategories(model) {
  const issues = model.issues || [];
  const cats = [...CATEGORY_ORDER, ...new Set(issues.map(i => i.category).filter(c => !CATEGORY_ORDER.includes(c)))];
  const rows = [];
  for (const c of cats) {
    const list = issues.filter(i => i.category === c);
    if (!list.length && !CATEGORY_ORDER.includes(c)) continue;
    if (!list.length) continue;
    const h = list.filter(i => i.severity === 'high').length;
    const me = list.filter(i => i.severity === 'medium').length;
    const l = list.filter(i => i.severity === 'low').length;
    const auto = list.filter(i => i.verify === 'rule').length;
    const llm = list.filter(i => i.verify === 'llm').length;
    const manual = list.filter(i => i.verify === 'manual').length;
    rows.push([esc(categoryLabel(c)), esc(h), esc(me), esc(l), esc(list.length), esc(auto), esc(llm), esc(manual)]);
  }
  const total = issues.length;
  const sumH = issues.filter(i => i.severity === 'high').length;
  const sumM = issues.filter(i => i.severity === 'medium').length;
  const sumL = issues.filter(i => i.severity === 'low').length;
  const rowsHtml = rows.length ? rows : [];
  const totalRow = [[`<strong>合计</strong>`, `<strong>${sumH}</strong>`, `<strong>${sumM}</strong>`, `<strong>${sumL}</strong>`, `<strong>${total}</strong>`, `<strong>${model.summary.auto}</strong>`, `<strong>${model.summary.llm}</strong>`, `<strong>${model.summary.manual}</strong>`]];
  const inner = `<p class="muted small">按问题所属类别统计（总数 = issues.length，含已忽略/误报）；百分比见附录口径说明。</p>`
    + tableHtml(['类别', '高', '中', '低', '合计', '自动', '模型', '人工'], [...rowsHtml, ...totalRow]);
  return card('categories', '2', '分类统计', inner);
}

function renderIssueCard(model, issue) {
  const dim = issue.status === 'ignored' || issue.status === 'false-positive' ? ' dim' : '';
  const page = issue.page || {};
  const nodeIds = Array.isArray(issue.nodeIds) && issue.nodeIds.length
    ? `<div class="meta"><span class="label">定位节点：</span><span class="mono">${esc(issue.nodeIds.join('、'))}</span></div>` : '';
  const snippet = issue.snippet ? `<div class="label">片段</div><pre class="snippet">${esc(issue.snippet)}</pre>` : '';
  const advice = issue.advice ? `<p><span class="label">建议：</span>${textHtml(issue.advice)}</p>` : '';
  const evidence = issue.evidence && (issue.evidence.crop || issue.evidence.image || issue.evidence.screenshot || issue.evidence.pageFull)
    ? `<div class="label">证据</div>${thumbsHtml(model, issue)}` : '';
  const verifyNote = issue.verify !== 'rule' ? ` ${verifyBadge(issue.verify)}` : '';
  return `<article class="issue${dim}">
<div class="head">${severityBadge(issue.severity)} ${statusBadge(issue.status)}${verifyNote}<span class="mono ruleid">${esc(issue.ruleId)}</span><span class="title">${esc(issue.title)}</span></div>
<div class="meta"><span class="label">页面：</span>${esc(page.name || '—')}${page.id ? ` <span class="mono">(${esc(page.id)})</span>` : ''}${issue.ruleTitle ? ` · <span class="label">规则：</span>${esc(issue.ruleTitle)}` : ''}</div>
${nodeIds}
${issue.detail ? `<p><span class="label">详情：</span>${textHtml(issue.detail)}</p>` : ''}
${snippet}${advice}${evidence}
</article>`;
}

function renderIssues(model) {
  const issues = model.issues || [];
  const main = issues.filter(i => i.status === 'open' || i.status === 'confirmed');
  const ignoredCount = issues.filter(i => i.status === 'ignored').length;
  const fpCount = issues.filter(i => i.status === 'false-positive').length;
  if (!main.length) {
    return card('issues', '3', '问题明细', `<p class="muted">没有待确认或已确认的问题。${issues.length ? `（另有 ${ignoredCount} 条已忽略、${fpCount} 条误报，见附录。）` : ''}</p>`);
  }
  const cats = [...CATEGORY_ORDER, ...new Set(main.map(i => i.category).filter(c => !CATEGORY_ORDER.includes(c)))];
  let inner = `<p class="muted small">按类别分组；共 ${main.length} 条待确认/已确认问题${(ignoredCount || fpCount) ? `（另有 ${ignoredCount} 条已忽略、${fpCount} 条误报，见附录）` : ''}。</p>`;
  for (const c of cats) {
    const list = main.filter(i => i.category === c);
    if (!list.length) continue;
    inner += `<h3>${esc(categoryLabel(c))}（${list.length}）</h3>`;
    for (const it of list) inner += renderIssueCard(model, it);
  }
  return card('issues', '3', '问题明细', inner);
}

const SPEC_STATUS_LABELS = { pass: '符合', fail: '不符合', manual: '需人工确认' };

function specRefOf(it) {
  return it && it.specRef && typeof it.specRef === 'object' ? it.specRef : {};
}

function specLocation(ref) {
  const loc = ref.location;
  if (!loc) return '';
  if (typeof loc === 'string') return loc;
  if (typeof loc !== 'object') return '';
  const parts = [];
  if (loc.file) parts.push(String(loc.file));
  if (loc.section) parts.push('§' + loc.section);
  if (loc.page) parts.push('第 ' + loc.page + ' 页');
  if (loc.paragraph) parts.push('第 ' + loc.paragraph + ' 段');
  return parts.join(' ');
}

function specItemField(it, ...keys) {
  const ref = specRefOf(it);
  for (const k of keys) {
    let v;
    if (k === 'clauseId') v = it?.clauseId ?? ref.clauseId ?? it?.id;
    else if (k === 'clauseText') v = it?.clauseText ?? it?.statement ?? ref.quote ?? it?.requirement ?? it?.quote;
    else if (k === 'pageName') {
      if (it?.page && typeof it.page === 'object') v = it.page.name;
      else if (typeof it?.page === 'string') v = it.page;
      else v = it?.pageName;
    } else if (k === 'actual') v = it?.meta?.actual ?? ref.actual ?? it?.actual ?? it?.evidenceText ?? it?.observed;
    else v = it?.[k];
    if (v !== undefined && v !== null && v !== '') {
      if (typeof v === 'object') {
        if (typeof v.name === 'string') return v.name;
        if (typeof v.text === 'string') return v.text;
        if (typeof v.statement === 'string') return v.statement;
        return JSON.stringify(v);
      }
      return String(v);
    }
  }
  return '';
}

function renderSpecCompare(model) {
  const sc = model.specCompare;
  if (!sc) {
    return card('spec-compare', '4', '规范比对', `<p class="muted">本次体检未进行规范比对（未提供规范文件）。规范比对未执行时，规范类规则不计入问题数，也不计入符合率。</p>`);
  }
  const s = model.summary || {};
  const stats = [
    ['条款总数', sc.total], ['可判定条款', sc.clauses], ['冲突单列', sc.conflictCount || 0],
    ['自动可判定', sc.auto], ['通过', sc.pass], ['不通过', sc.fail],
    ['人工待确认', sc.manual], ['自动判定率', pct(sc.auto, sc.clauses)],
  ];
  const statsHtml = `<div class="stats">${stats.map(([l, v]) => `<div class="stat"><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`).join('')}</div>`;
  const judgeable = sc.pass + sc.fail + sc.manual;
  const bar = `<div class="bar"><i style="width:${esc(pct(sc.pass, Math.max(1, judgeable)))}"></i></div><p class="muted small">绿条 = 通过占比（通过 / 可判定条款数）；自动判定率 = 自动可判定 / 可判定条款数；条款总数 = 可判定条款数 + 冲突单列数；可判定条款数 = 符合 + 不符合 + 人工核对。存在冲突时冲突条款单列、不计入三态。</p>`;
  const tri = tableHtml(['状态', '含义', '数量', '计入问题数', '计入符合率'], [
    [badge('符合', 'pass'), '原型符合规范条款（自动判定通过）', esc(sc.pass), '否', '是（分母为可判定条款数）'],
    [badge('不符合', 'fail'), '原型不符合规范条款（VS-12/VS-13 命中，写入 specCompare.items，不写入通用问题 issues）', esc(sc.fail), '否（规范不符合单列）', '是（分母为可判定条款数）'],
    [badge('需人工确认', 'manualstate'), '无法自动判定，进入人工清单，由人工复核', esc(sc.manual), '否（人工核对单列）', '否（分母为可判定条款数）'],
  ]);
  const conflictClauseText = c => (Array.isArray(c?.clauses) && c.clauses.length
    ? c.clauses.map(x => `${x.id ? `[${x.id}] ` : ''}${x.statement || x.quote || ''}${x.value ? `（${x.value}）` : ''}`).join('；')
    : '');
  const conflicts = Array.isArray(sc.conflicts) && sc.conflicts.length
    ? `<h3>冲突项</h3><ul>${sc.conflicts.map(c => {
      if (typeof c === 'string') return `<li>${esc(c)}（相关条款已合并并转入人工复核）</li>`;
      const cl = conflictClauseText(c);
      return `<li><strong>冲突</strong>：${esc(c.note || c.text || c.message || JSON.stringify(c))}${cl ? `<br><span>冲突条款：${esc(cl)}</span>` : ''}<br><span>相关条款已合并并转入人工复核（不计入三态）</span></li>`;
    }).join('')}</ul>`
    : `<p class="muted">无规范条款之间的冲突记录。</p>`;
  const clauseLabel = (it) => {
    const id = specItemField(it, 'clauseId') || '—';
    const loc = specLocation(specRefOf(it));
    return esc(loc ? id + '（' + loc + '）' : id);
  };
  const failRows = (sc.failItems || []).map(it => [
    clauseLabel(it),
    esc(specItemField(it, 'clauseText') || '—'),
    esc(specItemField(it, 'pageName') || '—'),
    esc(specItemField(it, 'actual', 'detail') || '—'),
    esc(specItemField(it, 'title', 'message', 'reason') || '')
      + (it.suggestion ? '<div class="muted small">' + esc(it.suggestion) + '</div>' : ''),
    it.evidence?.crop || it.evidence?.image ? imageHtml(model, it.evidence.crop || it.evidence.image) : '',
  ]);
  const failHtml = failRows.length
    ? tableHtml(['条款', '规范原文', '页面', '实际情况', '说明 / 建议', '证据'], failRows)
    : `<p class="muted">无「不符合」条款。</p>`;
  const failDetails = (sc.failItems || []).map(it => {
    const rel = it.evidence?.crop || it.evidence?.image;
    const detail = specItemField(it, 'detail', 'actual', 'message');
    return rel ? `<div class="thumb">${thumbsHtml(model, it.evidence)}</div>` : '';
  }).filter(Boolean).join('');

  // 人工清单
  let manualHtml = '';
  if (sc.manualItems && sc.manualItems.length) {
    const groups = new Map();
    for (const it of sc.manualItems) {
      const reason = MANUAL_REASON_LABELS[it.manualReason] ? it.manualReason : 'unspecified';
      if (!groups.has(reason)) groups.set(reason, []);
      groups.get(reason).push(it);
    }
    const rows = [];
    for (const [reason, list] of groups) {
      for (const it of list) {
        rows.push([
          badge(MANUAL_REASON_LABELS[reason] || MANUAL_REASON_LABELS.unspecified, 'manualstate'),
          clauseLabel(it),
          esc(specItemField(it, 'clauseText') || '—'),
          esc(specItemField(it, 'pageName') || '—'),
          esc(specItemField(it, 'note', 'message', 'reasonText') || it.title || it.detail || MANUAL_REASON_LABELS[reason] || ''),
        ]);
      }
    }
    const br = sc.manualByReason || {};
    manualHtml = `<h3>人工清单（${sc.manualItems.length} 条）</h3>
<p class="muted small">按原因分布：主观判断 ${esc(br.subjective ?? 0)} 条、缺少数据 ${esc(br.missingData ?? 0)} 条、解析受限 ${esc(br.parseLimited ?? 0)} 条。</p>
${tableHtml(['原因', '条款', '规范要求', '页面', '说明'], rows)}`;
  } else if (sc.manual > 0) {
    manualHtml = `<h3>人工清单</h3><p class="muted">规范比对照记录了 ${esc(sc.manual)} 条人工项，但未提供明细 items（见附录解析限制说明）。</p>`;
  } else {
    manualHtml = `<h3>人工清单</h3><p class="muted">无需要人工确认的条款。</p>`;
  }

  const inner = `<p>规范比对共 ${esc(sc.total)} 条条款：可判定 ${esc(sc.clauses)} 条（自动可判定 ${esc(sc.auto)} 条：通过 ${esc(sc.pass)}，不通过 ${esc(sc.fail)}；需人工确认 ${esc(sc.manual)} 条），冲突单列 ${esc(sc.conflictCount || 0)} 条（不计入三态）；自动判定率 ${esc(pct(sc.auto, sc.clauses))}（自动可判定 / 可判定条款数）。</p>`
    + statsHtml + bar + tri + conflicts
    + `<h3>不符合条款（${(sc.failItems || []).length}）</h3>` + failHtml + failDetails
    + manualHtml
    + `<p class="muted small">三态口径：符合 = pass、不符合 = fail、需人工确认 = manual；pass/fail 的条款数之和 = 自动可判定项，manual 不计入符合率分子。通用体检问题统计与规范符合性统计相互独立，不可相加。</p>`;
  return card('spec-compare', '4', '规范比对', inner);
}

function renderAiStatus(model) {
  const ai = model.aiStatus || {};
  const rows = [
    [`语义检查（ai-semantic）`, aiLabel(ai.semantic), esc(ai.model || '—'), esc(ai.promptVersion || '—')],
    [`规范解析（ai-spec-parse）`, aiLabel(ai.specParse), '—', '—'],
    [`规范草稿（ai-spec-draft）`, aiLabel(ai.specDraft), '—', '—'],
  ];
  const inner = tableHtml(['AI 能力', '状态', '模型', 'prompt 版本'], rows)
    + (ai.message ? `<p><span class="label">说明：</span>${textHtml(ai.message)}</p>` : '')
    + `<p class="muted small">AI 为可选能力：关闭或失败时仅语义/规范相关项不执行，其余离线规则结果仍有效。${model.aiDropped ? ` 模型语义建议被来源校验丢弃 ${esc(model.aiDropped)} 条（已记录于附录）。` : ''}</p>`;
  return card('ai', '5', 'AI 状态', inner);
}

function aiLabel(status) {
  const ok = status === 'succeeded' || status === 'executed' || status === 'ai';
  const warn = status === 'rule' || status === 'template' || status === 'partial' || status === 'running';
  const cls = ok ? 'ok' : status === 'failed' ? 'bad' : status === 'disabled' ? '' : warn ? 'warn' : '';
  return `<span class="chip ${cls}">${esc(aiStatusLabel(status))}</span>`;
}

function renderUnexecuted(model) {
  const list = model.unexecutedRules || [];
  if (!list.length) return card('unexecuted', '6', '未执行规则', `<p class="muted">全部规则已执行。</p>`);
  const rows = list.map(u => [esc(u.ruleId || '—'), esc(REASON_LABELS[u.reason] || u.reason || '未标注原因')]);
  return card('unexecuted', '6', '未执行规则', `<p class="muted small">未执行规则不计入问题总数，也不计入符合率；原因见下表。</p>${tableHtml(['规则', '原因'], rows)}`);
}

function renderParseReport(model) {
  const pr = model.parseReport || { warnings: [], limits: [] };
  const parts = [];
  parts.push(`<h3>解析告警（${pr.warnings.length}）</h3>`);
  parts.push(pr.warnings.length
    ? `<ul>${pr.warnings.map(w => `<li>${w.code ? `<span class="mono small">${esc(w.code)}</span> ` : ''}${esc(w.message || w.code || '')}${w.pageName ? `（页面：${esc(w.pageName)}）` : ''}</li>`).join('')}</ul>`
    : `<p class="muted">无解析告警。</p>`);
  parts.push(`<h3>解析限制（${pr.limits.length}）</h3>`);
  parts.push(pr.limits.length
    ? `<ul>${pr.limits.map(w => `<li>${esc(typeof w === 'string' ? w : (w.message || w.code || JSON.stringify(w)))}</li>`).join('')}</ul>`
    : `<p class="muted">无解析限制记录。</p>`);
  parts.push(`<p class="muted small">解析告警与解析限制说明报告结论的边界：因解析受限而未检查到的内容不会出现在问题明细中，也不会被算作「通过」。</p>`);
  return card('parse', '7', '解析限制', parts.join(''));
}

function renderDesign(model) {
  const tokens = model.designTokens;
  const ds = model.designSpec;
  const parts = [];
  if (ds) {
    parts.push(`<p>设计规范文件：<span class="mono">${esc(ds.file || 'design-spec.html')}</span>；共 ${esc(ds.chapters?.length ?? 0)} 章；生成时间：${esc(formatTime(ds.generatedAt))}；正文方式：${esc(ds.draftMethod === 'ai' ? 'AI 归纳' : '模板生成（未启用 AI 归纳）')}${ds.warningCount ? `；与 tokens 不同步警告 ${esc(ds.warningCount)} 条` : ''}。</p>`);
  }
  if (tokens && typeof tokens === 'object') {
    const palette = Array.isArray(tokens.color?.palette) ? tokens.color.palette : [];
    if (palette.length) {
      partTable: {
        const rows = palette.map(p => [
          `${swatchHtml(p.value)}<span class="mono">${esc(p.value)}</span>`,
          esc(p.role || ''), esc(p.count ?? 0), esc(p.pages ?? 0),
        ]);
        parts.push(`<h3>色板（design-tokens/1）</h3>${tableHtml(['色值', '角色', '出现次数', '页面数'], rows)}`);
      }
    }
    if (tokens.typography && Array.isArray(tokens.typography.scale)) {
      const rows = tokens.typography.scale.slice(0, 8).map(s => [esc(s.role || '其他'), esc(s.fontSize), esc(s.fontWeight), esc(s.lineHeight ?? '—'), esc(s.count)]);
      parts.push(`<h3>字阶</h3>${tableHtml(['角色', '字号(px)', '字重', '行高(px)', '出现次数'], rows)}`);
    }
    if (Array.isArray(tokens.components) && tokens.components.length) {
      parts.push(`<p>组件类型（${tokens.components.length}）：${tokens.components.map(c => esc(c.type)).join('、')}。</p>`);
    }
    if (tokens.confidence) {
      parts.push(`<p>提炼置信度：${esc(tokens.confidence.overall || 'low')}；样本不足章节：${(tokens.confidence.lowSampleSections || []).length ? esc(tokens.confidence.lowSampleSections.join('、')) : '无'}。</p>`);
    }
    if (Array.isArray(tokens.manualReview) && tokens.manualReview.length) {
      parts.push(`<h3>待人工确认项（${tokens.manualReview.length}）</h3><ul>${tokens.manualReview.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`);
    }
  }
  if (!parts.length) parts.push(`<p class="muted">本次体检未生成设计规范与设计令牌。</p>`);
  return card('design', '8', '设计规范摘要', parts.join(''));
}

function renderAppendix(model) {
  const ap = model.appendix || {};
  const parts = [];
  const fp = ap.falsePositive || [];
  const ig = ap.ignored || [];
  if (fp.length) {
    parts.push(`<h3>误报（${fp.length}）</h3>`);
    parts.push(tableHtml(['严重度', '规则', '页面', '标题', '说明'], fp.map(it => [severityBadge(it.severity), `<span class="mono small">${esc(it.ruleId)}</span>`, esc(it.page?.name || '—'), esc(it.title), esc(it.statusNote || it.advice || '')])));
  }
  if (ig.length) {
    parts.push(`<h3>已忽略（${ig.length}）</h3>`);
    parts.push(tableHtml(['严重度', '规则', '页面', '标题', '说明'], ig.map(it => [severityBadge(it.severity), `<span class="mono small">${esc(it.ruleId)}</span>`, esc(it.page?.name || '—'), esc(it.title), esc(it.statusNote || it.advice || '')])));
  }
  if (!fp.length && !ig.length) parts.push(`<p class="muted">无已忽略/误报问题。</p>`);

  if (Array.isArray(ap.rules) && ap.rules.length) {
    parts.push(`<h3>规则清单（${ap.rules.length}）</h3>`);
    parts.push(tableHtml(['规则', '名称', '类别', '严重度', '判定方式', '版本'], ap.rules.map(r => [`<span class="mono small">${esc(r.id)}</span>`, esc(r.name), esc(categoryLabel(r.category || '')), esc(severityLabel(r.severity) || r.severity || '—'), esc(r.mode || '—'), esc(r.version || '—')])));
  }
  const th = ap.thresholds || {};
  const thKeys = Object.keys(th);
  if (thKeys.length) {
    parts.push(`<h3>规则阈值</h3>`);
    parts.push(tableHtml(['阈值项', '取值'], thKeys.map(k => [`<span class="mono small">${esc(k)}</span>`, esc(typeof th[k] === 'object' ? JSON.stringify(th[k]) : String(th[k]))])));
  }
  const notes = [
    `统计口径：问题总数 = issues 数组长度（含待确认/已确认/误报/已忽略）；按严重度、类别、状态、判定方式（自动/模型/人工）分别计数，各类别之和等于总数。`,
    `超过 0 条问题即按问题数展示，百分比口径为 数量 ÷ 问题总数；规范比对自动判定率 = 自动可判定条款数 ÷ 可判定条款数（可判定条款数 = 符合 + 不符合 + 人工核对）；条款总数 = 可判定条款数 + 冲突单列条款数。`,
    `风险 Top 仅取「待确认/已确认」且严重度为「高」的问题，最多 10 条；误报与已忽略不参与风险排序，但保留在附录。`,
    `未执行规则与解析限制不计入问题数，也不计入符合率，仅在对应章节列出。`,
    `规范比对三态：符合（pass）/不符合（fail）/需人工确认（manual）；人工确认清单按主观判断、缺少数据、解析受限分组。`,
    `设计规范/设计令牌章节描述原型中已出现的样式，不代表品牌规范；样本不足章节以「请人工确认」标记，不做推断。`,
    `证据图片内嵌上限 ${MAX_INLINE_IMAGES} 张；超过上限或文件缺失时在对应问题处显示缺图/未内嵌文案，不静默省略。`,
    `解析告警（parseWarnings）与解析限制（limits）列出报告边界：因解析受限未检查到的内容不会被算作「通过」。`,
    `通用体检统计与规范符合性统计相互独立，不可相加。`,
  ];
  parts.push(`<h3>口径说明</h3><ul>${notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>`);
  if (ap.modelDropped) parts.push(`<p class="muted small">模型语义建议被来源校验丢弃：${esc(ap.modelDropped)} 条。</p>`);
  if (Array.isArray(ap.coveredPages) && ap.coveredPages.length) {
    parts.push(`<p class="muted small">覆盖页面（${ap.coveredPages.length}）：${ap.coveredPages.map(esc).join('、')}。</p>`);
  }
  return card('appendix', '9', '附录：口径说明 / 忽略项 / 规则', parts.join(''));
}

function reportToc() {
  const items = [
    ['overview', '概览'], ['categories', '分类统计'], ['issues', '问题明细'], ['spec-compare', '规范比对'],
    ['ai', 'AI 状态'], ['unexecuted', '未执行规则'], ['parse', '解析限制'], ['design', '设计规范摘要'], ['appendix', '附录'],
  ];
  return `<nav class="card" aria-label="目录"><h2>目录</h2><ul class="toc">${items.map(([id, t]) => `<li><a href="#${id}">${esc(t)}</a></li>`).join('')}</ul></nav>`;
}

function warningsHtml(model) {
  const w = model.warnings || [];
  if (!w.length) return '';
  return `<div class="banner warn"><strong>报告数据提示（${w.length} 条）</strong><ul>${w.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>`;
}

function renderReportHtmlDoc(model) {
  const m = model.meta || {};
  const chips = [
    chip(`页面 ${m.pages ?? 0}`),
    chip(`元件 ${m.widgets ?? 0}`),
    chip(`问题 ${model.summary?.total ?? 0}`, (model.summary?.bySeverity?.high || 0) > 0 ? 'bad' : ''),
    chip(`耗时 ${m.elapsedText || '—'}`),
    chip(`模式 ${m.mode || '—'}`),
    chip(`AI ${m.aiEnabled ? '开启' : '未开启'}`, m.aiEnabled ? 'ok' : ''),
  ].join('');
  const cover = `<header class="cover">
<div class="kicker">裁页入画 · 原型体检报告</div>
<h1>${esc(model.title || '原型体检报告')}</h1>
<p class="sub">生成时间：${esc(m.generatedAtText || formatTime(m.generatedAt))} · 工具：${esc(m.toolName || '裁页入画')} ${esc(m.toolVersion || '')}</p>
<p class="sub">输入：${esc(model.source?.fileName || '未记录')}${model.source?.kind ? `（${esc(model.source.kind)}）` : ''} · 报告 schema：${esc(m.schema || '')}</p>
<div class="chips">${chips}</div>
</header>`;
  const chapters = [
    renderOverview(model), renderCategories(model), renderIssues(model), renderSpecCompare(model),
    renderAiStatus(model), renderUnexecuted(model), renderParseReport(model), renderDesign(model), renderAppendix(model),
  ].join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="裁页入画 原型体检">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">
<title>${esc(model.title || '原型体检报告')}</title>
<style>${CSS}</style>
</head>
<body>
<div class="page">
${cover}
${warningsHtml(model)}
${reportToc()}
${chapters}
<div class="foot">裁页入画 · 原型体检 · 本报告为静态离线文档，不含脚本与外部资源。</div>
</div>
</body>
</html>
`;
}

// ---------------- 设计规范文档（spec 模式） ----------------

function renderBlocks(chapter, blocks) {
  const parts = [];
  for (const b of blocks || []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'p') parts.push(`<p>${textHtml(b.text || '')}</p>`);
    else if (b.type === 'list') parts.push(`<ul>${(b.items || []).map(it => `<li>${textHtml(it)}</li>`).join('')}</ul>`);
    else if (b.type === 'table') {
      const rows = (b.rows || []).map(r => (Array.isArray(r) ? r : [r]).map(c => textHtml(c)));
      parts.push(tableHtml((b.columns || []).map(String), rows, 'spec-table'));
    } else if (b.type === 'colors') {
      const rows = (b.items || []).map(it => [
        `${swatchHtml(it.value)}<span class="mono">${esc(it.value)}</span>${it.lowSample ? ' <span class="chip warn">样本不足</span>' : ''}`,
        esc(ROLE_LABELS[it.role] || it.role || ''),
        esc(it.count ?? '—'),
        esc(it.pages ?? '—'),
      ]);
      parts.push(tableHtml(['色值', '角色', '出现次数', '页面数'], rows));
    } else if (b.type === 'samples') {
      parts.push(`<ul class="samples">${(b.items || []).map(it => `<li><code>${esc(it.id || '')}</code>${it.label ? ` ${esc(it.label)}` : ''}</li>`).join('')}</ul>`);
    }
  }
  return parts.join('\n');
}

const ROLE_LABELS = {
  primary: '主色', surface: '表面色', secondary: '次要色', accent: '强调色',
  success: '成功', warning: '警告', danger: '危险',
  h1: '标题 1（h1）', h2: '标题 2（h2）', body: '正文（body）', caption: '辅助说明（caption）',
  other: '其他', brand: '品牌与整体风格', palette: '颜色与色板', material: '圆角与阴影', layout: '布局与密度',
  typography: '字体与字号', components: '组件',
};

function renderSpecHtmlDoc(model, opts) {
  const m = model.meta || {};
  const chapters = Array.isArray(model.chapters) ? model.chapters : [];
  const toc = `<nav class="card" aria-label="目录"><h2>目录</h2><ul class="toc">${chapters.map((ch, i) => `<li><a href="#ch-${i + 1}">${i + 1}. ${esc(ch.title)}</a></li>`).join('')}</ul></nav>`;
  const chips = [
    chip(`章节 ${chapters.length}`),
    chip(`来源页面 ${m.pageCount ?? 0}`),
    chip(`置信度 ${m.confidence || 'low'}`, m.confidence === 'high' ? 'ok' : m.confidence === 'medium' ? '' : 'warn'),
    chip(`待人工确认 ${m.manualReviewCount ?? 0}`, (m.manualReviewCount ?? 0) > 0 ? 'warn' : ''),
    chip(`正文 ${m.draftMethod === 'ai' ? 'AI 归纳' : '模板生成'}`, m.draftMethod === 'ai' ? 'ok' : ''),
  ].join('');
  const cover = `<header class="cover">
<div class="kicker">裁页入画 · 原型体检 · 设计规范</div>
<h1>${esc(model.title || m.title || '设计规范')}</h1>
<p class="sub">生成时间：${esc(formatTime(m.generatedAt))} · 工具：${esc(m.toolName || '裁页入画')} ${esc(m.toolVersion || '')}</p>
<p class="sub">来源原型：${esc(m.sourceName || m.projectName || '未命名原型')} · 设计令牌 schema：${esc(m.schema || '')}</p>
<div class="chips">${chips}</div>
</header>`;
  const body = chapters.map((ch, i) => {
    const cls = ch.key === 'cover' ? 'card chapter cover-chapter' : 'card chapter';
    return `<section class="${cls}" id="ch-${i + 1}"><h2><span class="num">${i + 1}</span>${esc(ch.title)}</h2>${renderBlocks(ch, ch.blocks)}</section>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="裁页入画 原型体检 · 设计规范">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">
<title>${esc(model.title || m.title || '设计规范')}</title>
<style>${CSS}</style>
</head>
<body>
<div class="page">
${cover}
${warningsHtml(model)}
${toc}
${body}
<div class="foot">裁页入画 · 原型体检 · 设计规范 · 本文件为静态离线文档，不含脚本与外部资源。</div>
</div>
</body>
</html>
`;
}

/**
 * @param {object} model ReportModel 或设计规范内容模型（kind='spec'）
 * @param {{kind?: 'report'|'spec', title?: string}} opts
 * @returns {string} 完整 HTML 文档
 */
export function renderReportHtml(model, opts = {}) {
  const m = model && typeof model === 'object' ? model : {};
  const kind = opts.kind === 'spec' || m.kind === 'spec' ? 'spec' : 'report';
  if (kind === 'spec' && Array.isArray(m.chapters)) return renderSpecHtmlDoc(m, opts);
  return renderReportHtmlDoc(normalizeReportModel(m));
}

/** 渲染器侧的最小归一：调用方直接传部分模型（未经过 buildReportModel）时不崩溃 */
function normalizeReportModel(src) {
  const s = src && typeof src === 'object' ? src : {};
  const sum = s.summary && typeof s.summary === 'object' ? s.summary : {};
  const emptyStatus = { open: [], confirmed: [], 'false-positive': [], ignored: [] };
  const byStatus = s.byStatus && typeof s.byStatus === 'object' ? s.byStatus : {};
  return {
    ...s,
    title: s.title || '原型体检报告',
    meta: s.meta && typeof s.meta === 'object' ? s.meta : {},
    source: s.source && typeof s.source === 'object' ? s.source : {},
    summary: {
      total: 0,
      auto: 0, llm: 0, manual: 0,
      ...sum,
      bySeverity: { high: 0, medium: 0, low: 0, ...(sum.bySeverity && typeof sum.bySeverity === 'object' ? sum.bySeverity : {}) },
      byCategory: sum.byCategory && typeof sum.byCategory === 'object' ? sum.byCategory : {},
    },
    issues: Array.isArray(s.issues) ? s.issues : [],
    topRisks: Array.isArray(s.topRisks) ? s.topRisks : [],
    byStatus: {
      open: Array.isArray(byStatus.open) ? byStatus.open : emptyStatus.open,
      confirmed: Array.isArray(byStatus.confirmed) ? byStatus.confirmed : emptyStatus.confirmed,
      'false-positive': Array.isArray(byStatus['false-positive']) ? byStatus['false-positive'] : emptyStatus['false-positive'],
      ignored: Array.isArray(byStatus.ignored) ? byStatus.ignored : emptyStatus.ignored,
    },
    unexecutedRules: Array.isArray(s.unexecutedRules) ? s.unexecutedRules : [],
    parseReport: s.parseReport && typeof s.parseReport === 'object'
      ? { warnings: Array.isArray(s.parseReport.warnings) ? s.parseReport.warnings : [], limits: Array.isArray(s.parseReport.limits) ? s.parseReport.limits : [] }
      : { warnings: [], limits: [] },
    appendix: s.appendix && typeof s.appendix === 'object' ? s.appendix : {},
    warnings: Array.isArray(s.warnings) ? s.warnings : [],
    specCompare: s.specCompare ?? null,
    aiStatus: s.aiStatus && typeof s.aiStatus === 'object' ? s.aiStatus : {},
  };
}

export default { renderReportHtml, escapeHtml };

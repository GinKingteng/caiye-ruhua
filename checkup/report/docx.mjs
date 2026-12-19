/**
 * 裁页入画 · 原型体检 —— Word (.docx) 报告生成
 *
 * buildDocx(model, opts) -> Buffer
 *   - 最小合法 OOXML：document.xml / styles.xml / core.xml / app.xml / rels；中文标题、段落、表格、证据图片。
 *   - 报告与设计规范两种模型都支持（model.chapters 存在即按规范文档排）。
 *   - 所有内容与 HTML 报告同源（同一 ReportModel），统计口径一致。
 */
import { DocBuilder } from './ooxml.mjs';
import {
  SEVERITY_RANK, CATEGORY_ORDER, categoryLabel, severityLabel, statusLabel, verifyLabel,
  aiStatusLabel, formatTime, imageMissingText,
} from './model.mjs';
import { dataUriToBuffer, readAssetFile } from './images.mjs';

const REASON_LABELS = {
  'no-spec': '未提供规范', 'generic-html': '通用 HTML 解析（无 Axure 结构）',
  'ai-disabled': 'AI 未开启', 'unsupported-type': '不支持的元件类型', limits: '超出解析上限',
};
const MANUAL_REASON_LABELS = {
  subjective: '主观判断（需人工复核）', 'subjective-judgment': '主观判断（需人工复核）',
  missingData: '缺少数据', 'missing-data': '缺少数据', parseLimited: '解析受限', 'parse-limited': '解析受限',
  unspecified: '未标注原因',
};
const ROLE_LABELS = {
  primary: '主色', surface: '表面色', secondary: '次要色', accent: '强调色', success: '成功', warning: '警告', danger: '危险',
  h1: '标题 1（h1）', h2: '标题 2（h2）', body: '正文（body）', caption: '辅助说明（caption）', other: '其他',
};

const v = (x, fb = '—') => (x === null || x === undefined || x === '' ? fb : String(x));

function pct(n, d) {
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return '0%';
  return `${Math.round((n / d) * 1000) / 10}%`;
}

function addIssueImages(doc, model, issue, opts) {
  const ev = issue?.evidence || {};
  const rels = [];
  for (const k of ['crop', 'image', 'screenshot', 'pageFull']) {
    if (typeof ev[k] === 'string' && ev[k] && !rels.includes(ev[k])) rels.push(ev[k]);
  }
  for (const rel of rels) {
    const entry = model?.images?.[rel];
    const assetsDir = opts?.assetsDir || (typeof opts?.assets === 'string' ? opts.assets : opts?.assets?.dir || null);
    const buf = entry?.dataUri ? dataUriToBuffer(entry.dataUri) : (assetsDir ? readAssetFile(assetsDir, rel) : null);
    if (buf) {
      const cropSize = ev.cropSize && ev.crop === rel ? ev.cropSize : null;
      doc.image({
        data: buf,
        mime: entry?.mime || (/png$/i.test(rel) ? 'image/png' : 'image/jpeg'),
        cropW: cropSize?.w, cropH: cropSize?.h, maxWidthPx: opts?.imageWidthPx || 480,
        alt: /pages\//.test(rel) ? '页面截图' : '问题区域截图',
      });
      doc.para(`图：${rel}`, { size: 16, color: '627D98' });
    } else {
      doc.para(imageMissingText(rel, entry), { size: 18, color: '8A1C1C' });
    }
  }
}

function renderReport(doc, model, opts) {
  const m = model.meta || {};
  const s = model.summary || {};
  const sev = s.bySeverity || { high: 0, medium: 0, low: 0 };
  const by = s.byStatus || {};

  doc.title(model.title || '原型体检报告');
  doc.para(`生成时间：${m.generatedAtText || formatTime(m.generatedAt)} · 工具：${m.toolName || '裁页入画'} ${m.toolVersion || ''}${m.rulesVersion ? `（规则集 ${m.rulesVersion}）` : ''}`, { size: 18, color: '52606D' });
  doc.para(`输入：${model.source?.fileName || '未记录'}${model.source?.kind ? `（${model.source.kind}）` : ''} · 页面 ${m.pages ?? 0} · 元件 ${m.widgets ?? 0} · 耗时 ${m.elapsedText || '—'} · 模式 ${m.mode || '—'} · AI ${m.aiEnabled ? '开启' : '未开启'}`, { size: 18, color: '52606D' });
  if (Array.isArray(model.warnings) && model.warnings.length) {
    doc.para(`报告数据提示（${model.warnings.length} 条）`, { bold: true, color: '8A5300' });
    for (const w of model.warnings) doc.bullet(w);
  }

  // 一、概览
  doc.heading('一、概览', 1);
  doc.table(['指标', '数量'], [
    ['问题总数', String(s.total ?? 0)],
    ['高', String(sev.high || 0)], ['中', String(sev.medium || 0)], ['低', String(sev.low || 0)],
    ['待确认', String(by.open || 0)], ['已确认', String(by.confirmed || 0)],
    ['误报', String(by['false-positive'] || 0)], ['已忽略', String(by.ignored || 0)],
    ['自动判定', String(s.auto || 0)], ['模型判定', String(s.llm || 0)], ['人工判定', String(s.manual || 0)],
  ], { widths: [3000, 1500] });
  doc.table(['项目', '内容'], [
    ['输入文件', model.source?.fileName || '（未记录）'],
    ['输入类型', model.source?.kind || '（未记录）'],
    ['页面数', String(m.pages ?? 0)], ['元件数', String(m.widgets ?? 0)],
    ['生成时间', m.generatedAtText || formatTime(m.generatedAt)],
    ['报告 schema', m.schema || ''],
  ], { widths: [2200, 5000] });
  if (Array.isArray(model.topRisks) && model.topRisks.length) {
    doc.heading('高风险问题 Top ' + model.topRisks.length, 2);
    model.topRisks.forEach((r, i) => doc.para(`${i + 1}. [高] ${r.ruleId} ${r.title}${r.pageName ? ` · ${r.pageName}` : ''}：${r.oneLiner}`, { size: 19 }));
  } else {
    doc.para('未发现高风险问题（或高风险问题已全部标记为误报/已忽略）。', { color: '627D98' });
  }

  // 二、分类统计
  doc.heading('二、分类统计', 1);
  const issues = model.issues || [];
  const cats = [...CATEGORY_ORDER, ...new Set(issues.map(i => i.category).filter(c => !CATEGORY_ORDER.includes(c)))].filter(c => issues.some(i => i.category === c));
  const catRows = cats.map(c => {
    const list = issues.filter(i => i.category === c);
    return [
      categoryLabel(c),
      String(list.filter(i => i.severity === 'high').length),
      String(list.filter(i => i.severity === 'medium').length),
      String(list.filter(i => i.severity === 'low').length),
      String(list.length),
      String(issues.filter(i => i.category === c && i.verify === 'rule').length),
      String(issues.filter(i => i.category === c && i.verify === 'llm').length),
      String(issues.filter(i => i.category === c && i.verify === 'manual').length),
    ];
  });
  catRows.push([{ text: '合计', bold: true }, String(sev.high || 0), String(sev.medium || 0), String(sev.low || 0), String(s.total ?? 0), String(s.auto || 0), String(s.llm || 0), String(s.manual || 0)]);
  doc.table(['类别', '高', '中', '低', '合计', '自动', '模型', '人工'], catRows, { widths: [1800, 600, 600, 600, 800, 800, 800, 800] });
  doc.para('按问题所属类别统计（总数 = issues.length，含已忽略/误报）。', { size: 17, color: '627D98' });

  // 三、问题明细
  doc.heading('三、问题明细', 1);
  const main = issues.filter(i => i.status === 'open' || i.status === 'confirmed');
  const igCount = issues.filter(i => i.status === 'ignored').length;
  const fpCount = issues.filter(i => i.status === 'false-positive').length;
  if (!main.length) {
    doc.para(`没有待确认或已确认的问题。${issues.length ? `（另有 ${igCount} 条已忽略、${fpCount} 条误报，见附录。）` : ''}`, { color: '627D98' });
  } else {
    doc.para(`共 ${main.length} 条待确认/已确认问题${(igCount || fpCount) ? `（另有 ${igCount} 条已忽略、${fpCount} 条误报，见附录）` : ''}，按类别分组。`, { size: 18, color: '627D98' });
    for (const c of cats) {
      const list = main.filter(i => i.category === c);
      if (!list.length) continue;
      doc.heading(`${categoryLabel(c)}（${list.length}）`, 2);
      for (const it of list) {
        doc.para(`[${severityLabel(it.severity)}] ${it.ruleId} ${it.title} · ${statusLabel(it.status)}`, { bold: true, keepNext: true });
        doc.para(`页面：${it.page?.name || '—'}${it.page?.id ? `（${it.page.id}）` : ''} · 判定：${verifyLabel(it.verify)}${it.nodeIds?.length ? ` · 定位节点：${it.nodeIds.join('、')}` : ''}`, { size: 18, color: '627D98' });
        if (it.detail) doc.para(`详情：${it.detail}`, { size: 19 });
        if (it.snippet) doc.para(`片段：${it.snippet}`, { size: 17, mono: true, color: '334E68' });
        if (it.advice) doc.para(`建议：${it.advice}`, { size: 19 });
        addIssueImages(doc, model, it, opts);
        doc.para('', { size: 10 });
      }
    }
  }

  // 四、规范比对
  doc.heading('四、规范比对', 1);
  const sc = model.specCompare;
  if (!sc) {
    doc.para('本次体检未进行规范比对（未提供规范文件）。规范类比未执行时不计入问题数，也不计入符合率。', { color: '627D98' });
  } else {
    doc.table(['指标', '数量'], [
      ['条款总数', String(sc.total)], ['可判定条款', String(sc.clauses)], ['冲突单列', String(sc.conflictCount || 0)],
      ['自动可判定', String(sc.auto)], ['通过', String(sc.pass)],
      ['不通过', String(sc.fail)], ['人工待确认', String(sc.manual)], ['自动判定率', pct(sc.auto, sc.clauses)],
    ], { widths: [3000, 1500] });
    doc.table(['状态', '含义', '数量', '计入符合率'], [
      ['符合（pass）', '原型符合规范条款（自动判定通过）', String(sc.pass), '是（分母为可判定条款数）'],
      ['不符合（fail）', '原型不符合规范条款', String(sc.fail), '是（分母为可判定条款数）'],
      ['需人工确认（manual）', '无法自动判定，由人工复核', String(sc.manual), '否（分母为可判定条款数）'],
    ], { widths: [1800, 3600, 900, 1800] });
    if (Array.isArray(sc.conflicts) && sc.conflicts.length) {
      doc.heading(`冲突项（${sc.conflicts.length}）`, 2);
      for (const c of sc.conflicts) doc.bullet(typeof c === 'string' ? c : (c.text || c.message || JSON.stringify(c)));
    } else {
      doc.para('无规范条款之间的冲突记录。', { size: 18, color: '627D98' });
    }
    doc.heading(`不符合条款（${(sc.failItems || []).length}）`, 2);
    if ((sc.failItems || []).length) {
      const clauseOf = (it) => {
        const id = specField(it, 'clauseId') || '—';
        const loc = specLocation(specRefOf(it));
        return loc ? id + '（' + loc + '）' : id;
      };
      const rows = sc.failItems.map(it => [
        clauseOf(it),
        specField(it, 'clauseText') || '—',
        specField(it, 'pageName') || '—',
        specField(it, 'actual', 'detail') || '—',
      ]);
      doc.table(['条款', '规范原文', '页面', '实际情况'], rows, { widths: [1600, 3000, 1400, 3800] });
      for (const it of sc.failItems) addIssueImages(doc, model, it, opts);
    } else {
      doc.para('无「不符合」条款。', { color: '627D98' });
    }
    doc.heading(`人工清单（${(sc.manualItems || []).length}）`, 2);
    if ((sc.manualItems || []).length) {
      const rows = sc.manualItems.map(it => [
        MANUAL_REASON_LABELS[it.manualReason] || '未标注原因',
        specField(it, 'clauseId') || '—',
        specField(it, 'clauseText') || '—',
        specField(it, 'pageName') || '—',
        specField(it, 'note', 'message', 'reasonText') || it.title || '',
      ]);
      doc.table(['原因', '条款', '规范原文', '页面', '说明'], rows, { widths: [1500, 1100, 3200, 1200, 1800] });
    } else {
      doc.para('无需要人工确认的条款。', { color: '627D98' });
    }
    doc.para('三态口径：符合 = pass、不符合 = fail、需人工确认 = manual；通用体检统计与规范符合性统计相互独立，不可相加。', { size: 17, color: '627D98' });
  }

  // 五、AI 状态
  doc.heading('五、AI 状态', 1);
  const ai = model.aiStatus || {};
  doc.table(['AI 能力', '状态', '模型', 'prompt 版本'], [
    ['语义检查（ai-semantic）', aiStatusLabel(ai.semantic), ai.model || '—', ai.promptVersion || '—'],
    ['规范解析（ai-spec-parse）', aiStatusLabel(ai.specParse), '—', '—'],
    ['规范草稿（ai-spec-draft）', aiStatusLabel(ai.specDraft), '—', '—'],
  ], { widths: [2600, 2400, 1600, 1400] });
  if (ai.message) doc.para(`说明：${ai.message}`, { size: 18 });
  doc.para(`AI 为可选能力：关闭或失败时仅语义/规范相关项不执行，其余离线规则结果仍有效。${model.aiDropped ? `模型语义建议被来源校验丢弃 ${model.aiDropped} 条。` : ''}`, { size: 17, color: '627D98' });

  // 六、未执行规则
  doc.heading('六、未执行规则', 1);
  const un = model.unexecutedRules || [];
  if (!un.length) doc.para('全部规则已执行。', { color: '627D98' });
  else {
    doc.table(['规则', '原因'], un.map(u => [u.ruleId || '—', REASON_LABELS[u.reason] || u.reason || '未标注原因']), { widths: [2200, 5000] });
    doc.para('未执行规则不计入问题总数，也不计入符合率。', { size: 17, color: '627D98' });
  }

  // 七、解析限制
  doc.heading('七、解析限制', 1);
  const pr = model.parseReport || { warnings: [], limits: [] };
  doc.heading(`解析告警（${pr.warnings.length}）`, 2);
  if (pr.warnings.length) for (const w of pr.warnings) doc.bullet(`${w.code ? `[${w.code}] ` : ''}${w.message || w.code || ''}${w.pageName ? `（页面：${w.pageName}）` : ''}`);
  else doc.para('无解析告警。', { color: '627D98' });
  doc.heading(`解析限制（${pr.limits.length}）`, 2);
  if (pr.limits.length) for (const w of pr.limits) doc.bullet(typeof w === 'string' ? w : (w.message || w.code || JSON.stringify(w)));
  else doc.para('无解析限制记录。', { color: '627D98' });
  doc.para('解析告警与解析限制说明报告结论的边界：因解析受限而未检查到的内容不会出现在问题明细中，也不会被算作「通过」。', { size: 17, color: '627D98' });

  // 八、设计规范摘要
  doc.heading('八、设计规范摘要', 1);
  const ds = model.designSpec;
  const tokens = model.designTokens;
  if (!ds && !tokens) doc.para('本次体检未生成设计规范与设计令牌。', { color: '627D98' });
  else {
    if (ds) doc.para(`设计规范文件：${ds.file || 'design-spec.html'}；共 ${ds.chapters?.length ?? 0} 章；生成时间：${formatTime(ds.generatedAt)}；正文方式：${ds.draftMethod === 'ai' ? 'AI 归纳' : '模板生成（未启用 AI 归纳）'}。`, { size: 18 });
    if (tokens && typeof tokens === 'object') {
      const palette = Array.isArray(tokens.color?.palette) ? tokens.color.palette : [];
      if (palette.length) {
        doc.table(['色值', '角色', '出现次数', '页面数'], palette.map(p => [p.value, ROLE_LABELS[p.role] || p.role || '', String(p.count ?? 0), String(p.pages ?? 0)]), { widths: [1800, 1600, 1600, 1600] });
      }
      if (Array.isArray(tokens.components) && tokens.components.length) doc.para(`组件类型（${tokens.components.length}）：${tokens.components.map(c => c.type).join('、')}。`, { size: 18 });
      if (tokens.confidence) doc.para(`提炼置信度：${tokens.confidence.overall || 'low'}；样本不足章节：${(tokens.confidence.lowSampleSections || []).length ? tokens.confidence.lowSampleSections.join('、') : '无'}。`, { size: 18 });
      if (Array.isArray(tokens.manualReview) && tokens.manualReview.length) {
        doc.heading(`待人工确认项（${tokens.manualReview.length}）`, 2);
        for (const x of tokens.manualReview) doc.bullet(x);
      }
    }
  }

  // 九、附录
  doc.heading('九、附录：口径说明 / 忽略项 / 规则', 1);
  const ap = model.appendix || {};
  const fp = ap.falsePositive || [], ig = ap.ignored || [];
  if (fp.length) {
    doc.heading(`误报（${fp.length}）`, 2);
    doc.table(['严重度', '规则', '页面', '标题'], fp.map(it => [severityLabel(it.severity), it.ruleId, it.page?.name || '—', it.title]), { widths: [900, 1400, 2200, 4800] });
  }
  if (ig.length) {
    doc.heading(`已忽略（${ig.length}）`, 2);
    doc.table(['严重度', '规则', '页面', '标题'], ig.map(it => [severityLabel(it.severity), it.ruleId, it.page?.name || '—', it.title]), { widths: [900, 1400, 2200, 4800] });
  }
  if (!fp.length && !ig.length) doc.para('无已忽略/误报问题。', { color: '627D98' });
  if (Array.isArray(ap.rules) && ap.rules.length) {
    doc.heading(`规则清单（${ap.rules.length}）`, 2);
    doc.table(['规则', '名称', '类别', '严重度', '判定方式', '版本'], ap.rules.map(r => [r.id, r.name, categoryLabel(r.category || ''), severityLabel(r.severity) || r.severity || '—', r.mode || '—', r.version || '—']), { widths: [1000, 2600, 1600, 900, 1200, 1000] });
  }
  const th = ap.thresholds || {};
  if (Object.keys(th).length) {
    doc.heading('规则阈值', 2);
    doc.table(['阈值项', '取值'], Object.keys(th).sort().map(k => [k, typeof th[k] === 'object' ? JSON.stringify(th[k]) : String(th[k])]), { widths: [2600, 5000] });
  }
  doc.heading('口径说明', 2);
  for (const n of [
    '问题总数 = issues 数组长度（含待确认/已确认/误报/已忽略）；按严重度、类别、状态、判定方式分别计数，各类别之和等于总数。',
    '风险 Top 仅取「待确认/已确认」且严重度为「高」的问题，最多 10 条；误报与已忽略不参与风险排序，但保留在附录。',
    '未执行规则与解析限制不计入问题数，也不计入符合率。',
    '规范比对三态：符合（pass）/不符合（fail）/需人工确认（manual）；人工确认清单按主观判断、缺少数据、解析受限分组。',
    '设计规范/设计令牌描述原型中出现的样式，不代表品牌规范；样本不足章节以「请人工确认」标记。',
    '通用体检统计与规范符合性统计相互独立，不可相加。',
  ]) doc.bullet(n);
}

function specRefOf(it) {
  return it && it.specRef && typeof it.specRef === 'object' ? it.specRef : {};
}
function specLocation(ref) {
  const loc = ref.location;
  if (!loc) return '';
  if (typeof loc === 'string') return loc;
  if (typeof loc !== 'object') return '';
  const parts = [];
  if (loc.section) parts.push('§' + loc.section);
  if (loc.page) parts.push('第 ' + loc.page + ' 页');
  if (loc.paragraph) parts.push('第 ' + loc.paragraph + ' 段');
  return parts.join(' ');
}
function specField(it, ...keys) {
  const ref = specRefOf(it);
  for (const k of keys) {
    let v2;
    if (k === 'clauseId') v2 = it?.clauseId ?? ref.clauseId ?? it?.id;
    else if (k === 'clauseText') v2 = it?.clauseText ?? it?.statement ?? ref.quote ?? it?.requirement ?? it?.quote;
    else if (k === 'pageName') v2 = it?.page && typeof it.page === 'object' ? it.page.name : (typeof it?.page === 'string' ? it.page : it?.pageName);
    else if (k === 'actual') v2 = it?.meta?.actual ?? ref.actual ?? it?.actual ?? it?.evidenceText ?? it?.observed;
    else v2 = it?.[k];
    if (v2 !== undefined && v2 !== null && v2 !== '') {
      if (typeof v2 === 'object') {
        if (typeof v2.name === 'string') return v2.name;
        if (typeof v2.text === 'string') return v2.text;
        if (typeof v2.statement === 'string') return v2.statement;
        return JSON.stringify(v2);
      }
      return String(v2);
    }
  }
  return '';
}

function renderSpec(doc, model, opts) {
  const m = model.meta || {};
  doc.title(model.title || m.title || '设计规范');
  doc.para(`生成时间：${formatTime(m.generatedAt)} · 工具：${m.toolName || '裁页入画'} ${m.toolVersion || ''} · 设计令牌 schema：${m.schema || ''}`, { size: 18, color: '52606D' });
  doc.para(`来源原型：${m.sourceName || m.projectName || '未命名原型'} · 页面 ${m.pageCount ?? 0} · 元件 ${m.widgetCount ?? 0} · 置信度 ${m.confidence || 'low'} · 正文方式：${m.draftMethod === 'ai' ? 'AI 归纳' : '模板生成（未启用 AI 归纳）'}`, { size: 18, color: '52606D' });
  if (Array.isArray(model.warnings) && model.warnings.length) {
    doc.para(`规范正文与 tokens 同步提示（${model.warnings.length} 条）`, { bold: true, color: '8A5300' });
    for (const w of model.warnings) doc.bullet(w);
  }
  const chapters = Array.isArray(model.chapters) ? model.chapters : [];
  chapters.forEach((ch, i) => {
    doc.heading(`${i + 1}. ${ch.title}`, 1);
    for (const b of ch.blocks || []) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'p') doc.para(b.text || '', { size: 20 });
      else if (b.type === 'list') { for (const it of b.items || []) doc.bullet(it); }
      else if (b.type === 'table') doc.table((b.columns || []).map(String), (b.rows || []).map(r => (Array.isArray(r) ? r : [r]).map(c => String(c ?? ''))));
      else if (b.type === 'colors') doc.table(['色值', '角色', '出现次数', '页面数'], (b.items || []).map(it => [`${it.value}${it.lowSample ? '（样本不足）' : ''}`, ROLE_LABELS[it.role] || it.role || '', v(it.count), v(it.pages)]), { widths: [2000, 1600, 1400, 1400] });
      else if (b.type === 'samples') { for (const it of b.items || []) doc.para(`${it.id}${it.label ? ` ${it.label}` : ''}`, { size: 17, mono: true, color: '334E68' }); }
    }
  });
  doc.para(`裁页入画 · 原型体检 · 设计规范（${m.schema || ''}）`, { size: 17, color: '829AB1', align: 'center' });
}

/**
 * @param {object} model ReportModel（或 kind='spec' 的规范内容模型）
 * @param {{assetsDir?: string, assets?: any, title?: string, created?: Date, imageWidthPx?: number}} opts
 * @returns {Buffer} 合法 .docx
 */
export function buildDocx(model, opts = {}) {
  const m = model && typeof model === 'object' ? model : {};
  const doc = new DocBuilder({ title: opts.title || m.title || m.meta?.title || '报告' });
  const isSpec = m.kind === 'spec' || (Array.isArray(m.chapters) && !m.issues && !m.summary);
  if (isSpec) renderSpec(doc, m, opts);
  else renderReport(doc, m, opts);
  return doc.toBuffer({ title: opts.title || m.title || m.meta?.title || '报告', created: opts.created || new Date(), mtime: opts.created || new Date() });
}

export default { buildDocx };

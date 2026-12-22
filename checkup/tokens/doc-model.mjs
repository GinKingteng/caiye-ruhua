/**
 * 裁页入画 · 原型体检 —— 设计规范文档内容模型（13 章）
 *
 * buildSpecModel(tokens, md?, opts?) -> {kind:'spec', meta, chapters:[{key,title,blocks}]}
 *   blocks: {type:'p',text} | {type:'list',items} | {type:'table',columns,rows}
 *         | {type:'colors',items:[{value,role,count,pages,lowSample?}]}
 *         | {type:'samples',items:[{id,label?}]}
 * 每章数据全部来自 tokens 对象（不直接再读 IR）；md 为可选的「规范正文」，按章节锚点对应，
 * 缺少/多出的章节在 meta.warnings 中给出「规范正文与 tokens 不同步」警告。
 */
import { TOKENS_SCHEMA, CHECKUP_VERSION } from '../version.mjs';
import {
  SPEC_CHAPTERS, ROLE_LABELS, sectionLabel, draftMethodLabel, groupDecisions, fixedDecisions,
  colorUsageText, typographyUsageText, spacingUsageText, materialUsageText, layoutSummaryText,
  densityLabel, accessibilitySummaryText, patternsText, confidenceLabel, confidenceDescription,
} from './templates.mjs';

export const COMPONENT_LABELS = Object.freeze({
  'button-primary': '主按钮（button-primary）',
  'button-secondary': '次按钮（button-secondary）',
  'button-danger': '危险按钮（button-danger）',
  'button-disabled': '禁用按钮（button-disabled）',
  input: '输入（input）',
  select: '下拉选择（select）',
  table: '表格（table）',
  card: '卡片（card）',
  tabs: '标签页（tabs）',
  nav: '导航（nav）',
  dialog: '弹窗（dialog）',
});

const v = (x, fallback = '未采集') => (x === null || x === undefined || x === '' ? fallback : String(x));
const p = text => ({ type: 'p', text: String(text ?? '') });
const list = items => ({ type: 'list', items: (items || []).map(String) });
const table = (columns, rows) => ({ type: 'table', columns, rows });

function pagesFrom(tokens, checkup, opts) {
  const listSrc = Array.isArray(opts.pages) ? opts.pages
    : Array.isArray(checkup?.pages) ? checkup.pages
      : Array.isArray(tokens?.source?.pageNames) ? tokens.source.pageNames
        : [];
  return listSrc.map(item => {
    if (item === null || item === undefined) return '';
    if (typeof item === 'string') return item;
    return String(item.name ?? item.title ?? item.id ?? '');
  }).filter(Boolean);
}

function defaultChapterBlocks(key, tokens, meta) {
  const color = tokens.color || {};
  const palette = Array.isArray(color.palette) ? color.palette : [];
  const semantic = color.semantic && typeof color.semantic === 'object' ? color.semantic : {};
  const bg = Array.isArray(color.background) ? color.background : [];
  const text = Array.isArray(color.text) ? color.text : [];
  const border = Array.isArray(color.border) ? color.border : [];
  const typography = tokens.typography || {};
  const scale = Array.isArray(typography.scale) ? typography.scale : [];
  const spacing = tokens.spacing || {};
  const radius = tokens.radius || {};
  const shadow = tokens.shadow || {};
  const components = Array.isArray(tokens.components) ? tokens.components : [];
  const layout = tokens.layout || {};
  const patterns = tokens.patterns || {};
  const a11y = tokens.accessibility || {};
  const low = new Set(Array.isArray(tokens.confidence?.lowSampleSections) ? tokens.confidence.lowSampleSections : []);

  switch (key) {
    case 'cover': {
      const blocks = [
        p(`项目：${meta.projectName}`),
        p(`生成时间：${meta.generatedAt}`),
        p(`来源原型：${meta.sourceName}${meta.sourceKind ? `（${meta.sourceKind}）` : ''}，${meta.pageCount} 个页面、${meta.widgetCount} 个元件`),
        p(`工具版本：${meta.toolName} ${meta.toolVersion}${meta.rulesVersion ? `（规则集 ${meta.rulesVersion}）` : ''}`),
        p(`设计令牌 schema：${meta.schema}`),
        p(`正文生成方式：${draftMethodLabel(meta.draftMethod)}`),
      ];
      return blocks;
    }
    case 'overview': {
      const lowText = meta.lowSampleSections.length ? meta.lowSampleSections.map(sectionLabel).join('、') : '无';
      const overviewBlocks = [
        p(`本规范由「${meta.sourceName}」原型自动提炼，覆盖 ${meta.pageCount} 个页面、${meta.widgetCount} 个元件（节点），数据来自解析后的 IR 统计，不含人工访谈与品牌资料。`),
        p(`提炼置信度：${confidenceLabel(meta.confidence)}（判定：${confidenceDescription(meta.confidence)}）；样本不足章节：${lowText}；待人工确认项：${meta.manualReviewCount} 条。`),
        p(`本规范正文${meta.draftMethod === 'ai' ? '由 AI 归纳生成，并已逐章节核对来源数据' : '由固定模板生成（未启用 AI 归纳）'}；章节结构：封面、概览、色彩、字体与字阶、间距与栅格、圆角描边阴影、组件、布局、交互模式、文案与命名、可访问性基线、设计决策与待人工确认、附录，共 13 章。`),
        table(['项目', '内容'], [
          ['原型名称', meta.sourceName],
          ['输入类型', v(meta.sourceKind)],
          ['页面数', String(meta.pageCount)],
          ['元件数', String(meta.widgetCount)],
          ['生成时间', meta.generatedAt],
          ['工具版本', `${meta.toolName} ${meta.toolVersion}`],
          ['设计令牌 schema', meta.schema],
          ['正文生成方式', draftMethodLabel(meta.draftMethod)],
        ]),
      ];
      const limits = Array.isArray(tokens.limits) ? tokens.limits.filter(Boolean) : [];
      if (limits.length) {
        overviewBlocks.push(p(`检查范围限制（共 ${limits.length} 条，以下内容未自动解析，请人工核对）：`), list(limits));
      }
      return overviewBlocks;
    }
    case 'color': {
      const colorItems = [];
      for (const e of palette) {
        if (!e || !e.value) continue;
        const item = { value: e.value, role: e.role || '', count: e.count ?? 0, pages: e.pages ?? 0 };
        if (e.lowSample) item.lowSample = true;
        colorItems.push(item);
      }
      for (const [role, value] of Object.entries(semantic)) {
        if (!value || colorItems.some(i => i.value === value)) continue;
        colorItems.push({ value, role, count: null, pages: null });
      }
      const blocks = [
        p('色板表列出从原型中提取并聚类（ΔE76 < 3 合并到频次最高代表）的颜色桶；次数为出现次数，页面为去重页面数。'),
        { type: 'colors', items: colorItems },
        p(`页面背景色（按频次前 3）：${bg.length ? bg.join('、') : '未采集'}。`),
        p(`文字色（按频次前 3）：${text.length ? text.join('、') : '未采集'}。`),
        p(`描边色（按频次前 3）：${border.length ? border.join('、') : '未采集'}。`),
        p(colorUsageText(tokens)),
      ];
      if (!Object.keys(semantic).length) blocks.push(p('未检测到可归类的语义色（成功/警告/危险），如需语义色请在人工确认阶段补充。'));
      return blocks;
    }
    case 'typography': {
      const rows = scale.map(s => [
        ROLE_LABELS[s.role] || s.role || ROLE_LABELS.other,
        String(v(s.fontSize)),
        String(v(s.fontWeight)),
        v(s.lineHeight),
        String(s.count ?? ''),
        s.lowSample ? '样本不足，请人工确认' : '',
      ]);
      const fonts = Array.isArray(typography.fontFamily) ? typography.fontFamily : [];
      return [
        p(`字体族（按文本节点数排序）：${fonts.length ? fonts.join('、') : '未采集'}。`),
        table(['角色', '字号(px)', '字重', '行高(px)', '出现次数', '备注'], rows),
        p(`最小字号：${v(typography.minFontSize)}px；正文字号：${v(scale.find(s => s.role === 'body')?.fontSize)}px；正文行高：${v(typography.lineHeight)}。`),
        p(typographyUsageText(tokens)),
      ];
    }
    case 'spacing': {
      const sc = Array.isArray(spacing.scale) ? spacing.scale : [];
      const total = sc.length;
      const pageW = Number(layout.pageWidth) || 0;
      const pageM = Number(spacing.pageMargin) || 0;
      const navW = layout.nav === 'left' ? Number(layout.sidebarWidth) || 0 : 0;
      const contentW = pageW > 0 ? Math.max(0, pageW - navW - pageM * 2) : 0;
      return [
        p(`基础栅格：${v(spacing.base, 4)}px（若 ≥ 70% 的间距值可被 8 整除取 8，否则取 4）。`),
        table(['间距值(px)', '出现次数'], sc.map(value => [String(value), String(findCount(tokens, 'spacing', value))])),
        p(`刻度数量：${total}；页面边距：${pageM}px；内容宽度约 ${contentW}px（画布 ${v(layout.pageWidth, 0)}×${v(layout.pageHeight, 0)}px）。`),
        p(spacingUsageText(tokens)),
        ...(low.has('spacing') ? [p('样本不足，请人工确认：间距值样本少于 5 个。')] : []),
      ];
    }
    case 'material': {
      const rScale = Array.isArray(radius.scale) ? radius.scale : [];
      const levels = Array.isArray(shadow.levels) ? shadow.levels : [];
      return [
        p(`默认圆角：${v(radius.default, 0)}px；圆角刻度：${rScale.length ? rScale.map(x => `${x}px`).join('、') : '未采集（无正圆角）'}。`),
        table(['圆角(px)', '出现次数'], rScale.map(value => [String(value), String(findCount(tokens, 'radius', value))])),
        p(`描边颜色：${border.length ? border.join('、') : '未采集'}（来自色彩章节 border 桶）。`),
        p(levels.length ? `阴影级别（按频次前 3）：${levels.join('；')}。` : '未检测到阴影样式。'),
        p(materialUsageText(tokens)),
        ...(low.has('radius') || low.has('shadow') ? [p('样本不足，请人工确认：圆角或阴影样式出现次数少于 2 次。')] : []),
      ];
    }
    case 'components': {
      const rows = components.map(c => [
        COMPONENT_LABELS[c.type] || c.type,
        String(c.size?.h ?? ''),
        String(c.size?.paddingX ?? ''),
        v(c.style?.fill, '—'),
        v(c.style?.color, '—'),
        v(c.style?.fontSize, '—'),
        v(c.style?.radius, '—'),
        (c.samples || []).join('、') + (c.lowSample ? '（样本不足，请人工确认）' : ''),
      ]);
      const blocks = [
        p('组件样式以原型中出现频次最高的属性为基准（高度/内边距取中位数，填充/文字色/字号/圆角取众数）；样本为页内元件的 页ID/节点ID 引用。'),
        table(['组件', '高度(px)', '水平内边距(px)', '填充', '文字色', '字号', '圆角', '样本'], rows),
      ];
      const samples = [];
      for (const c of components) {
        for (const s of c.samples || []) samples.push({ id: s, label: COMPONENT_LABELS[c.type] || c.type });
      }
      if (samples.length) blocks.push({ type: 'samples', items: samples.slice(0, 30) });
      if (!components.length) blocks.push(p('未检测到可归类组件（按钮/输入/表格/卡片/标签页/导航/弹窗）。'));
      return blocks;
    }
    case 'layout': {
      return [
        p(layoutSummaryText(tokens)),
        p(`控件密度说明：${densityLabel(layout.density)}（由控件高度中位数判定：≤32 紧凑、33–44 标准、>44 宽松；样本不足 5 时取标准）。`),
        p(`侧栏背景色：${v(layout.sidebarBg)}；卡片列数：${v(layout.cardCols, 1)}（按卡片同行分组统计众数）。`),
        ...(low.has('layout') ? [p('样本不足，请人工确认：布局样本不足（侧栏/顶栏/控件/卡片均不足以判定）。')] : []),
      ];
    }
    case 'patterns': {
      return [
        p(patternsText(tokens)),
        p('交互模式清单为二期：本规范仅统计模式出现次数，不展开交互流程、状态切换与条件逻辑。'),
        ...(low.has('patterns') ? [p('样本不足，请人工确认：未发现弹窗/标签页/折叠交互模式。')] : []),
      ];
    }
    case 'naming': {
      return [
        p('文案与命名约定未采集（二期）。本规范不包含按钮文案语气、字段命名、页面命名一致性等结论；如需约束请在人工确认阶段补充。'),
        p(`当前覆盖页面：${meta.pages.length ? meta.pages.join('、') : '未提供页面清单'}。`),
      ];
    }
    case 'accessibility': {
      return [
        p(accessibilitySummaryText(tokens)),
        p('本基线为提炼时采用的统一阈值，不代表已对每个页面逐一计算通过率；逐页可访问性问题见通用体检规则（CT 类别）。'),
        p(`对比度阈值：${v(a11y.minContrast, 4.5)}:1；最小目标尺寸：${v(a11y.minTargetSize, 24)}px；最小字号：${v(typography.minFontSize)}px（来自字体章节）。`),
        ...(low.has('accessibility') ? [p('样本不足，请人工确认：文本节点少于 5 个，字号与对比度基线无法代表全站。')] : []),
      ];
    }
    case 'decisions': {
      const manual = Array.isArray(tokens.manualReview) ? tokens.manualReview.slice() : [];
      const groups = groupDecisions(manual);
      const items = [];
      for (const g of groups) {
        for (const it of g.items) items.push(`【${g.title}】${it}`);
      }
      const blocks = [
        p('以下项目为提炼过程中样本不足或未采集、需人工确认的内容（按主体分组）。'),
        list(items.length ? items : ['（无样本不足项）']),
        p('固定补充事项：'),
        list(fixedDecisions()),
      ];
      for (const s of meta.lowSampleSections) {
        if (!manual.some(m => m.includes(sectionLabel(s)))) blocks.push(p(`样本不足章节：${sectionLabel(s)}。`));
      }
      return blocks;
    }
    case 'appendix': {
      return [
        p('统计方法：颜色经 ΔE76 < 3 聚类合并到频次最高代表（tie-break 按 hex 字典序）；字号/间距/圆角/阴影按出现频次统计；组件按类型归类并取中位数尺寸；布局取众数/中位数。'),
        p(`覆盖页面（${meta.pages.length} 页）：${meta.pages.length ? meta.pages.join('、') : '未提供页面清单'}。`),
        p('来源限制：原型是设计结果的近似，不代表设计意图；通用体检统计与规范符合性统计相互独立，不可相加。'),
        p(`schema ${meta.schema}；工具 ${meta.toolName} ${meta.toolVersion}；生成时间 ${meta.generatedAt}。`),
        p(`正文生成方式：${draftMethodLabel(meta.draftMethod)}${meta.promptVersion ? `（prompt ${meta.promptVersion}）` : ''}。`),
      ];
    }
    default:
      return [];
  }
}

function findCount(tokens, kind, value) {
  // 频率明细只保存在 tokens 之外的统计里时无法回查；tokens 的 scale 不带 count，
  // 这里从 layout/typography 之外的扩展字段读取（可选），否则返回空字符串。
  const extra = tokens?.stats && typeof tokens.stats === 'object' ? tokens.stats[kind] : null;
  if (Array.isArray(extra)) {
    const hit = extra.find(e => e && e.value === value);
    if (hit) return hit.count ?? '';
  }
  return '';
}

// ---------------- Markdown 序列化 / 解析 ----------------

function mdCell(text) {
  return String(text ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function mdRow(cells) {
  return `| ${(cells || []).map(mdCell).join(' | ')} |`;
}

function splitMdRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
}

/** 共享内容模型 → Markdown（design-spec.md） */
export function serializeSpecMarkdown(model) {
  const lines = [`# ${model?.meta?.title || '设计规范'}`, ''];
  for (const ch of model?.chapters || []) {
    lines.push(`## ${ch.title}`, '');
    for (const b of ch.blocks || []) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'p') {
        lines.push(String(b.text ?? '').replace(/\r?\n/g, '\n'), '');
      } else if (b.type === 'list') {
        for (const it of b.items || []) lines.push(`- ${String(it ?? '').replace(/\r?\n/g, ' ')}`);
        lines.push('');
      } else if (b.type === 'table') {
        const cols = b.columns || [];
        lines.push(mdRow(cols));
        lines.push(mdRow(cols.map(() => '---')));
        for (const r of b.rows || []) lines.push(mdRow(r));
        lines.push('');
      } else if (b.type === 'colors') {
        lines.push(mdRow(['色值', '角色', '次数', '页面']));
        lines.push(mdRow(['---', '---', '---', '---']));
        for (const it of b.items || []) {
          lines.push(mdRow([it.value, ROLE_LABELS[it.role] || it.role || '', it.count ?? '', it.pages ?? '']));
        }
        lines.push('');
      } else if (b.type === 'samples') {
        for (const it of b.items || []) lines.push(`- \`${it.id}\`${it.label ? ' ' + String(it.label).replace(/\r?\n/g, ' ') : ''}`);
        lines.push('');
      }
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function normHeading(text) {
  return String(text || '').replace(/^\s*\d+\s*[.、)）]\s*/, '').replace(/\s+/g, '').replace(/[：:]/g, '').toLowerCase();
}

function matchChapterKey(heading) {
  const h = normHeading(heading);
  if (!h) return null;
  for (const ch of SPEC_CHAPTERS) {
    const t = normHeading(ch.title);
    if (h === t || h === ch.key || h.includes(t) || t.includes(h)) return ch.key;
    if (ch.key === 'material' && /圆角/.test(h) && /阴影/.test(h)) return 'material';
    if (ch.key === 'decisions' && /决策|待人工确认|确认项/.test(h)) return 'decisions';
    if (ch.key === 'appendix' && /附录/.test(h)) return 'appendix';
    if (ch.key === 'overview' && /概览|概述/.test(h)) return 'overview';
    if (ch.key === 'accessibility' && /可访问性|无障碍/.test(h)) return 'accessibility';
    if (ch.key === 'spacing' && /间距|栅格/.test(h)) return 'spacing';
    if (ch.key === 'typography' && /字体|字阶/.test(h)) return 'typography';
    if (ch.key === 'patterns' && /交互模式/.test(h)) return 'patterns';
  }
  return null;
}

function parseMdBlocks(lines) {
  const blocks = [];
  let para = [];
  let listItems = null;
  const flushPara = () => {
    if (para.length) { blocks.push({ type: 'p', text: para.join('\n') }); para = []; }
  };
  const flushList = () => {
    if (listItems && listItems.length) blocks.push({ type: 'list', items: listItems });
    listItems = null;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) { flushPara(); flushList(); i++; continue; }
    if (/^\s*[-*]\s+/.test(line)) {
      flushPara();
      if (!listItems) listItems = [];
      listItems.push(line.replace(/^\s*[-*]\s+/, ''));
      i++;
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flushPara(); flushList();
      const tableLines = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) { tableLines.push(lines[i]); i++; }
      if (tableLines.length) {
        const columns = splitMdRow(tableLines[0]);
        const rows = [];
        for (let k = 1; k < tableLines.length; k++) {
          const cells = splitMdRow(tableLines[k]);
          if (cells.every(c => /^:?-{2,}:?$/.test(c.replace(/\s+/g, '')))) continue;
          rows.push(cells);
        }
        blocks.push({ type: 'table', columns, rows });
      }
      continue;
    }
    flushList();
    para.push(line.trim());
    i++;
  }
  flushPara(); flushList();
  return blocks;
}

/** Markdown → Map<chapterKey, blocks[]>（未知章节以原始标题为 key） */
export function parseSpecMarkdown(md) {
  const map = new Map();
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n');
  let currentKey = null;
  let buffer = [];
  let title = '';
  const flush = () => {
    if (currentKey) map.set(currentKey, parseMdBlocks(buffer));
    buffer = [];
  };
  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1 && !/^##/.test(line)) {
      if (!title) title = h1[1].trim();
      continue;
    }
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) {
      flush();
      const heading = h2[1].trim();
      currentKey = matchChapterKey(heading) || heading;
      continue;
    }
    if (currentKey) buffer.push(line);
  }
  flush();
  return map;
}

/**
 * 构建规范文档内容模型。
 * @param {object} tokens design-tokens.json
 * @param {string|null} md 可选：规范正文 markdown（按章节锚点对应）
 * @param {object} opts {checkup, pages, toolName, toolVersion}
 */
export function buildSpecModel(tokens, md = null, opts = {}) {
  const t = tokens && typeof tokens === 'object' ? tokens : {};
  const checkup = opts.checkup && typeof opts.checkup === 'object' ? opts.checkup : {};
  const projectName = t.source?.name || checkup.input?.fileName || '未命名原型';
  const manualReview = Array.isArray(t.manualReview) ? t.manualReview.slice() : [];
  const lowSampleSections = Array.isArray(t.confidence?.lowSampleSections) ? t.confidence.lowSampleSections.slice() : [];
  const meta = {
    title: `${projectName} 设计规范`,
    projectName,
    generatedAt: t.generatedAt || new Date().toISOString(),
    sourceName: projectName,
    sourceKind: t.source?.inputKind || checkup.input?.kind || '',
    pageCount: Number(t.source?.pageCount) || 0,
    widgetCount: Number(t.source?.widgetCount) || 0,
    pages: pagesFrom(t, checkup, opts),
    toolName: checkup.tool?.name || opts.toolName || '裁页入画',
    toolVersion: checkup.tool?.version || opts.toolVersion || CHECKUP_VERSION,
    rulesVersion: checkup.tool?.rulesVersion ?? null,
    schema: t.schema || TOKENS_SCHEMA,
    draftMethod: t.generation?.draftMethod === 'ai' ? 'ai' : 'template',
    aiEnabled: t.generation?.aiEnabled === true,
    promptVersion: t.generation?.promptVersion ?? null,
    confidence: t.confidence?.overall || 'low',
    lowSampleSections,
    manualReviewCount: manualReview.length,
    warnings: [],
  };

  let mdMap = null;
  if (typeof md === 'string' && md.trim()) {
    mdMap = parseSpecMarkdown(md);
    const known = new Set(SPEC_CHAPTERS.map(c => c.key));
    const missing = SPEC_CHAPTERS.filter(c => !mdMap.has(c.key));
    if (missing.length) {
      meta.warnings.push(`规范正文与 tokens 不同步（缺少章节：${missing.map(c => c.title).join('、')}）`);
    }
    const extra = [...mdMap.keys()].filter(k => !known.has(k));
    if (extra.length) meta.warnings.push(`规范正文包含未知章节（已忽略）：${extra.join('、')}`);
  }

  const chapters = SPEC_CHAPTERS.map(ch => {
    let blocks;
    if (mdMap && mdMap.has(ch.key)) {
      blocks = mdMap.get(ch.key).map(b => ({ ...b }));
      // 数据表仍以 tokens 为准：md 章节缺少数据块时补上，避免规范正文只有叙述、丢数据
      if (ch.key === 'color' && !blocks.some(b => b.type === 'colors' || b.type === 'table')) {
        blocks.push(...defaultChapterBlocks('color', t, meta).filter(b => b.type === 'colors'));
      }
      if (ch.key === 'components' && !blocks.some(b => b.type === 'table')) {
        blocks.push(...defaultChapterBlocks('components', t, meta).filter(b => b.type === 'table'));
      }
    } else {
      blocks = defaultChapterBlocks(ch.key, t, meta);
    }
    return { key: ch.key, title: ch.title, blocks };
  });

  return { kind: 'spec', meta, chapters };
}

/** buildSpecDoc(checkup, tokens, opts) → 规范文档模型（13 章，模板生成） */
export function buildSpecDoc(checkup, tokens, opts = {}) {
  return buildSpecModel(tokens, opts.md ?? null, { ...opts, checkup });
}

export default { buildSpecModel, buildSpecDoc, serializeSpecMarkdown, parseSpecMarkdown, COMPONENT_LABELS };

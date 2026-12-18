/**
 * 裁页入画 · 原型体检 —— 设计规范固定模板与文案
 * 模板生成的正文由「固定文案 + tokens 插值」构成，不引入随机性。
 */

export const SPEC_TEMPLATE_LABEL = '模板生成（未启用 AI 归纳）';
export const SPEC_AI_LABEL = 'AI 归纳生成';

export const SPEC_CHAPTERS = Object.freeze([
  { key: 'cover', title: '封面' },
  { key: 'overview', title: '概览' },
  { key: 'color', title: '色彩规范' },
  { key: 'typography', title: '字体与字阶' },
  { key: 'spacing', title: '间距与栅格' },
  { key: 'material', title: '圆角 / 描边 / 阴影' },
  { key: 'components', title: '组件规范' },
  { key: 'layout', title: '布局规范' },
  { key: 'patterns', title: '交互模式' },
  { key: 'naming', title: '文案与命名约定' },
  { key: 'accessibility', title: '可访问性基线' },
  { key: 'decisions', title: '设计决策与待人工确认项' },
  { key: 'appendix', title: '附录：统计方法与覆盖页面' },
]);

export const ROLE_LABELS = Object.freeze({
  primary: '主色',
  surface: '表面色',
  secondary: '次要色',
  accent: '强调色',
  success: '成功',
  warning: '警告',
  danger: '危险',
  h1: '标题 1（h1）',
  h2: '标题 2（h2）',
  body: '正文（body）',
  caption: '辅助说明（caption）',
  other: '其他',
});

export const SECTION_LABELS = Object.freeze({
  color: '色彩',
  typography: '字体与字阶',
  spacing: '间距',
  radius: '圆角',
  shadow: '阴影',
  components: '组件',
  layout: '布局',
  patterns: '交互模式',
  accessibility: '可访问性',
});

export const DECISION_SUBJECTS = Object.freeze([
  { key: 'brand', title: '品牌与整体风格', re: /品牌|风格|主题|深色|浅色|主题色|方向/ },
  { key: 'typography', title: '字体与字号', re: /字体|字号|字重|行高/ },
  { key: 'palette', title: '颜色与色板', re: /颜色|色板|主色|语义色|对比度/ },
  { key: 'material', title: '圆角与阴影', re: /圆角|阴影|描边/ },
  { key: 'layout', title: '布局与密度', re: /布局|侧栏|顶栏|导航|间距|密度|卡片|栅格/ },
  { key: 'components', title: '组件', re: /组件|按钮|输入|表格|标签页|弹窗/ },
]);

export const DECISION_OTHER = Object.freeze({ key: 'other', title: '其他待确认' });
export const DECISION_FALLBACK = Object.freeze({ key: 'general', title: '通用' });

const FIXED_DECISIONS = [
  '文案与命名约定未采集（二期），不包含按钮文案语气、字段命名、页面命名一致性的结论。',
  '交互模式清单为二期，当前仅统计弹窗/标签页/折叠出现次数，不展开状态切换与条件逻辑。',
  '色彩与组件仅描述原型中已出现的样式，不代表品牌规范；新增样式前请先人工确认。',
];

export function sectionLabel(section) {
  return SECTION_LABELS[section] || section;
}

export function draftMethodLabel(method) {
  return method === 'ai' ? SPEC_AI_LABEL : SPEC_TEMPLATE_LABEL;
}

/** 待人工确认项按主体分组（固定顺序；未知主体归入「其他待确认」） */
export function groupDecisions(items = []) {
  const groups = DECISION_SUBJECTS.map(s => ({ key: s.key, title: s.title, items: [] }));
  const other = { key: DECISION_OTHER.key, title: DECISION_OTHER.title, items: [] };
  for (const item of items || []) {
    const text = String(item ?? '');
    if (!text) continue;
    const subject = DECISION_SUBJECTS.find(s => s.re.test(text));
    (subject ? groups.find(g => g.key === subject.key) : other).items.push(text);
  }
  const out = groups.filter(g => g.items.length);
  if (other.items.length) out.push(other);
  return out;
}

export function fixedDecisions() {
  return FIXED_DECISIONS.slice();
}

function v(text, fallback = '未采集') {
  return text === null || text === undefined || text === '' ? fallback : String(text);
}

export function colorUsageText(tokens) {
  const color = tokens?.color || {};
  const palette = Array.isArray(color.palette) ? color.palette : [];
  const get = role => palette.find(p => p && p.role === role)?.value;
  const sem = color.semantic && typeof color.semantic === 'object' ? color.semantic : {};
  const parts = [];
  parts.push(`主色 ${v(get('primary'))} 用于主按钮、主链接与选中态，不得用于大面积背景。`);
  if (get('surface')) parts.push(`卡片/面板表面色 ${get('surface')} 用于承载内容。`);
  if (get('secondary')) parts.push(`次要色 ${get('secondary')} 用于次要操作与辅助强调。`);
  if (get('accent')) parts.push(`强调色 ${get('accent')} 仅用于少量重点提示。`);
  const semParts = ['success', 'warning', 'danger'].filter(k => sem[k]).map(k => `${ROLE_LABELS[k]} ${sem[k]}`);
  if (semParts.length) parts.push(`语义色（${semParts.join('、')}）只用于状态反馈，不用于装饰。`);
  const text = Array.isArray(color.text) ? color.text : [];
  if (text.length) parts.push(`文字色按层级使用：${text.join(' / ')}。`);
  const border = Array.isArray(color.border) ? color.border : [];
  if (border.length) parts.push(`描边色：${border.join(' / ')}。`);
  return `使用约束：${parts.join(' ')}`;
}

export function typographyUsageText(tokens) {
  const t = tokens?.typography || {};
  const min = t.minFontSize ?? '未采集';
  const lh = t.lineHeight ?? '未采集';
  return `使用约束：标题仅使用 h1/h2 两档字号；正文统一使用 body 字号与字重；辅助说明使用 caption 字号；任何文字字号不得低于 ${min}px；正文行高 ${lh}。`;
}

export function spacingUsageText(tokens) {
  const s = tokens?.spacing || {};
  const base = s.base ?? 4;
  return `使用约束：所有内边距、元素间距与区块间距取 ${base}px 栅格刻度；页面左右留白不少于页面边距 ${v(s.pageMargin, 0)}px；新增间距值先归入现有刻度。`;
}

export function materialUsageText(tokens) {
  const r = tokens?.radius || {};
  const sh = tokens?.shadow || {};
  const levels = Array.isArray(sh.levels) ? sh.levels : [];
  return `使用约束：卡片与弹窗默认圆角 ${v(r.default, 0)}px，不使用圆角刻度之外的值；阴影仅使用已归一级别（共 ${levels.length} 级），层级越高阴影越深。`;
}

export function layoutSummaryText(tokens) {
  const l = tokens?.layout || {};
  const navLabel = l.nav === 'top' ? '顶部栏（top）' : l.nav === 'left' ? '左侧栏（left）' : '无导航（none）';
  return `画布 ${v(l.pageWidth, 0)}×${v(l.pageHeight, 0)}px；导航：${navLabel}；侧栏宽度：${v(l.sidebarWidth)}px；顶栏高度：${v(l.topbarHeight)}px；侧栏背景：${v(l.sidebarBg)}；控件密度：${v(l.density, 'normal')}；卡片列数：${v(l.cardCols, 1)}。`;
}

export function densityLabel(density) {
  if (density === 'compact') return '紧凑（compact）';
  if (density === 'loose') return '宽松（loose）';
  return '标准（normal）';
}

export function accessibilitySummaryText(tokens) {
  const a = tokens?.accessibility || {};
  const t = tokens?.typography || {};
  return `文本对比度阈值 ${v(a.minContrast, 4.5)}:1（WCAG AA 正文口径）；可点击目标最小尺寸 ${v(a.minTargetSize, 24)}px；最小字号 ${v(t.minFontSize)}px。`;
}

export function patternsText(tokens) {
  const p = tokens?.patterns || {};
  return `检测到的交互模式计数：弹窗（dialog）${p.modal ?? 0} 个、标签页（tabs）${p.tabs ?? 0} 组、折叠（show/hide 动作对）${p.collapse ?? 0} 处。`;
}

export function confidenceLabel(overall) {
  if (overall === 'high') return '高（high）';
  if (overall === 'medium') return '中（medium）';
  return '低（low）';
}

export function confidenceDescription(overall) {
  if (overall === 'high') return '页面数 ≥ 3 且节点数 ≥ 50';
  if (overall === 'medium') return '页面数 ≥ 1 且节点数 ≥ 10';
  return '页面数 < 3 或节点数 < 10，样本不足';
}

export default {
  SPEC_TEMPLATE_LABEL, SPEC_AI_LABEL, SPEC_CHAPTERS, ROLE_LABELS, SECTION_LABELS,
  DECISION_SUBJECTS, DECISION_OTHER, DECISION_FALLBACK, sectionLabel, draftMethodLabel,
  groupDecisions, fixedDecisions, colorUsageText, typographyUsageText, spacingUsageText,
  materialUsageText, layoutSummaryText, densityLabel, accessibilitySummaryText, patternsText,
  confidenceLabel, confidenceDescription,
};

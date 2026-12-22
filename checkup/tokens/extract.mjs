/**
 * 裁页入画 · 原型体检 —— 设计要素提炼（纯函数、确定性）
 *
 * extractDesignTokens(ir, opts) -> schema 'caiye/design-tokens/1'
 * 仅从 collectDesignStats(ir) 的统计结果按固定阈值规则推导；除 generatedAt 外
 * 两次调用逐字段一致（排序均带确定性 tie-break）。
 */
import { TOKENS_SCHEMA } from '../version.mjs';
import {
  collectDesignStats, colorHsl, contrastRatio, median, mode, parseFontFamily,
  normalizeFontWeight, relativeLuminance, finalizeColorBucket,
} from './stats.mjs';

export const DEFAULT_THRESHOLDS = Object.freeze({
  colorMinCount: 2,
  fontBucketMinCount: 2,
  spacingMinSamples: 5,
  radiusMinSamples: 2,
  shadowMinSamples: 2,
  componentMinNodes: 2,
  textMinNodes: 5,
});

export const SECTION_ORDER = ['color', 'typography', 'spacing', 'radius', 'shadow', 'components', 'layout', 'patterns', 'accessibility'];

const LOW_SAMPLE_NOTES = {
  color: '样本不足，请人工确认：部分颜色出现次数少于 2 次（主色/表面色/语义色），无法可靠归类',
  typography: '样本不足，请人工确认：部分字号桶出现次数少于 2 次',
  spacing: '样本不足，请人工确认：间距值样本少于 5 个',
  radius: '样本不足，请人工确认：圆角样本少于 2 次',
  shadow: '样本不足，请人工确认：阴影样本少于 2 次',
  components: '样本不足，请人工确认：部分组件出现次数少于 2 次',
  layout: '样本不足，请人工确认：布局样本不足（侧栏/顶栏/控件/卡片均不足以判定）',
  patterns: '样本不足，请人工确认：未发现弹窗/标签页/折叠交互模式',
  accessibility: '样本不足，请人工确认：文本节点少于 5 个，字号与对比度基线无法代表全站',
};

// 英文界面用：结构化给每条待人工确认项，避免前端对中文前缀做字符串替换导致中英混排
const LOW_SAMPLE_NOTES_EN = {
  color: 'Low sample: some colors appear fewer than 2 times (primary/surface/semantic) and cannot be classified reliably — please confirm manually',
  typography: 'Low sample: some font-size buckets appear fewer than 2 times',
  spacing: 'Low sample: fewer than 5 spacing values',
  radius: 'Low sample: fewer than 2 radius values',
  shadow: 'Low sample: fewer than 2 shadow values',
  components: 'Low sample: some component types appear fewer than 2 times',
  layout: 'Low sample: not enough layout samples (sidebar/top bar/controls/cards) to decide',
  patterns: 'Low sample: no modal/tab/collapse interaction patterns found',
  accessibility: 'Low sample: fewer than 5 text nodes; type and contrast baselines cannot represent the whole site',
};

const byValueAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round2 = n => Math.round(n * 100) / 100;

export function localIsoNow(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function hueInZone(h, zone) {
  if (zone === 'success') return h >= 90 && h <= 160;
  if (zone === 'warning') return h >= 30 && h <= 60;
  if (zone === 'danger') return h >= 340 || h <= 20;
  return false;
}

function saturationOf(value) {
  const hsl = colorHsl(value);
  return hsl ? hsl.s : 0;
}

function paletteEntry(role, bucket, minCount) {
  const e = { role, value: bucket.value, count: bucket.count, pages: bucket.pages, samples: bucket.samples };
  if (bucket.count < minCount) e.lowSample = true;
  return e;
}

function createColorSection(stats, thresholds, lowSections) {
  const all = stats.colorBuckets || [];
  const minCount = thresholds.colorMinCount;
  const backgroundList = (stats.colors?.background || []).slice(0, 3).map(b => b.value);
  const textList = (stats.colors?.text || []).slice(0, 3).map(b => b.value);
  const borderList = (stats.colors?.border || []).slice(0, 3).map(b => b.value);

  const chromaOk = b => {
    const hsl = colorHsl(b.value);
    return !!hsl && hsl.s > 0.25 && hsl.l >= 0.05 && hsl.l <= 0.95;
  };

  // primary：按钮/链接 fill 中 count 最高且饱和度 > 0.25；无则全页非中性色最高频
  let primary = all
    .filter(b => b.buttonLink > 0 && chromaOk(b))
    .sort((a, b) => b.buttonLink - a.buttonLink || b.count - a.count || byValueAsc(a.value, b.value))[0];
  if (!primary) primary = all.filter(chromaOk).sort((a, b) => b.count - a.count || byValueAsc(a.value, b.value))[0] || null;

  // surface：count 最高浅色（亮度 > 0.7）非页面背景
  const bgTop = backgroundList[0];
  const surface = all
    .filter(b => {
      if (b.value === bgTop) return false;
      const lum = relativeLuminance(b.value);
      return lum !== null && lum > 0.7;
    })
    .sort((a, b) => b.count - a.count || byValueAsc(a.value, b.value))[0] || null;

  // semantic：hue 分区 +（语义节点名 或 count≥2）
  const semantic = {};
  const semanticBuckets = {};
  for (const zone of ['success', 'warning', 'danger']) {
    const cands = all
      .filter(b => {
        const hsl = colorHsl(b.value);
        if (!hsl || hsl.s <= 0.25) return false;
        if (!hueInZone(hsl.h, zone)) return false;
        if (!(b.semantic?.[zone] > 0 || b.count >= 2)) return false;
        return true;
      })
      .sort((a, b) => (b.semantic?.[zone] || 0) - (a.semantic?.[zone] || 0) || b.count - a.count || byValueAsc(a.value, b.value));
    if (cands.length) {
      semantic[zone] = cands[0].value;
      semanticBuckets[zone] = cands[0];
    }
  }

  // secondary / accent：其余非中性色（去掉 primary / 背景 / 语义色）
  const used = new Set([primary?.value, ...Object.values(semantic), ...backgroundList].filter(Boolean));
  const rest = all
    .filter(b => chromaOk(b) && !used.has(b.value))
    .sort((a, b) => b.count - a.count || byValueAsc(a.value, b.value));
  const secondary = rest[0] || null;
  const accent = rest[1] || null;

  const palette = [];
  let colorLow = false;
  if (primary) { const e = paletteEntry('primary', primary, minCount); palette.push(e); if (e.lowSample) colorLow = true; }
  if (surface) { const e = paletteEntry('surface', surface, minCount); palette.push(e); if (e.lowSample) colorLow = true; }
  if (secondary) { const e = paletteEntry('secondary', secondary, minCount); palette.push(e); if (e.lowSample) colorLow = true; }
  if (accent) { const e = paletteEntry('accent', accent, minCount); palette.push(e); if (e.lowSample) colorLow = true; }
  for (const [zone, b] of Object.entries(semanticBuckets)) {
    if (b.count < minCount) colorLow = true;
  }
  if (colorLow) lowSections.add('color');

  const color = { palette };

  return { color, semantic, backgroundList, textList, borderList, colorLow };
}

function createTypographySection(stats, thresholds, lowSections) {
  const minCount = thresholds.fontBucketMinCount;
  const buckets = stats.fontSizes || [];
  const sizesDesc = [...new Set(buckets.map(b => b.fontSize))].sort((a, b) => b - a);
  const headingSizes = buckets.filter(b => b.headings > 0).map(b => b.fontSize);
  const h1Size = headingSizes.length ? Math.max(...headingSizes) : (sizesDesc[0] ?? null);
  const below = sizesDesc.filter(s => h1Size !== null && s < h1Size);
  const h2Size = below.length ? below[0] : null;

  const body = [...buckets]
    .filter(b => b.fontSize >= 12)
    .sort((a, b) => b.count - a.count || b.fontSize - a.fontSize || a.fontWeight - b.fontWeight)[0]
    || [...buckets].sort((a, b) => b.count - a.count || b.fontSize - a.fontSize)[0]
    || null;
  const caption = [...buckets].sort((a, b) => a.fontSize - b.fontSize || b.count - a.count)[0] || null;

  const pickRole = (size, exclude) => {
    if (size === null) return null;
    return [...buckets]
      .filter(b => b.fontSize === size && !exclude.has(b))
      .sort((a, b) => b.count - a.count || a.fontWeight - b.fontWeight)[0] || null;
  };
  const assigned = new Set();
  const roleOf = new Map();
  // body（全页出现最多的字号桶）优先占位：避免它在同一字号同时是 h2/caption 时被抢占导致正文角色缺失
  if (body) { roleOf.set(body, 'body'); assigned.add(body); }
  const h1 = pickRole(h1Size, assigned);
  if (h1) { roleOf.set(h1, 'h1'); assigned.add(h1); }
  const h2 = pickRole(h2Size, assigned);
  if (h2) { roleOf.set(h2, 'h2'); assigned.add(h2); }
  if (caption && !assigned.has(caption)) { roleOf.set(caption, 'caption'); assigned.add(caption); }

  let typographyLow = false;
  const scale = buckets.map(b => {
    const e = { fontSize: b.fontSize, fontWeight: b.fontWeight, count: b.count, pages: b.pages };
    const role = roleOf.get(b);
    if (role) e.role = role;
    if (role === 'body' && b.lineHeight !== null && b.lineHeight !== undefined) e.lineHeight = round2(b.lineHeight);
    if (b.count < minCount) { e.lowSample = true; typographyLow = true; }
    return e;
  }).sort((a, b) => b.fontSize - a.fontSize || b.count - a.count || a.fontWeight - b.fontWeight);
  if (typographyLow) lowSections.add('typography');

  const fontFamily = (stats.fonts || []).map(f => f.value);
  let minFontSize = stats.accessibility?.minFontSize;
  if (minFontSize === null || minFontSize === undefined) {
    const all = buckets.map(b => b.fontSize);
    minFontSize = all.length ? Math.min(...all) : null;
  }
  const typography = { fontFamily, scale, minFontSize: minFontSize === null ? null : round2(minFontSize) };
  if (body && body.lineHeight !== null && body.lineHeight !== undefined) typography.lineHeight = round2(body.lineHeight);
  return typography;
}

function createSpacingSection(stats, thresholds, lowSections) {
  const buckets = [...(stats.spacing || [])].sort((a, b) => b.count - a.count || a.value - b.value);
  const total = buckets.reduce((s, b) => s + b.count, 0);
  const divBy8 = buckets.reduce((s, b) => s + (Number.isInteger(b.value) && b.value % 8 === 0 ? b.count : 0), 0);
  const base = total > 0 && divBy8 / total >= 0.7 ? 8 : 4;
  const scale = buckets.slice(0, 12).map(b => b.value).sort((a, b) => a - b);
  const pageMargin = mode(stats.spacingPageMargin || [], 'small');
  if (total < thresholds.spacingMinSamples) lowSections.add('spacing');
  return { base, scale, pageMargin: pageMargin === null || pageMargin === undefined ? 0 : pageMargin };
}

function createRadiusSection(stats, thresholds, lowSections) {
  const buckets = stats.radius || [];
  const total = buckets.reduce((s, b) => s + b.count, 0);
  const scale = buckets
    .filter(b => b.value > 0)
    .sort((a, b) => b.count - a.count || a.value - b.value)
    .slice(0, 8)
    .map(b => b.value)
    .sort((a, b) => a - b);
  const def = [...buckets].sort((a, b) => b.count - a.count || a.value - b.value)[0];
  if (total < thresholds.radiusMinSamples) lowSections.add('radius');
  return { scale, default: def ? def.value : 0 };
}

function createShadowSection(stats, thresholds, lowSections) {
  const buckets = [...(stats.shadow || [])].sort((a, b) => b.count - a.count || byValueAsc(a.value, b.value));
  const total = buckets.reduce((s, b) => s + b.count, 0);
  if (total < thresholds.shadowMinSamples) lowSections.add('shadow');
  return { levels: buckets.slice(0, 3).map(b => b.value) };
}

function classifyComponent(c, primaryValue) {
  if (c.type === 'button' || c.type === 'formSubmit') {
    if (primaryValue && c.fill === primaryValue) return 'button-primary';
    if (!c.fill) return 'button-secondary';
    const hsl = colorHsl(c.fill);
    if (hsl && hsl.s > 0.25 && (hsl.h >= 340 || hsl.h <= 20)) return 'button-danger';
    if (c.disabled) return 'button-disabled';
    return 'button-secondary';
  }
  if (['input', 'input-text', 'input-password', 'textarea', 'checkbox', 'radio'].includes(c.type)) return 'input';
  if (c.type === 'select') return 'select';
  if (c.type === 'table') return 'table';
  if (c.type === 'card' || (c.type === 'box' && (c.radius || 0) > 0 && c.hasChildText)) return 'card';
  if (c.type === 'tabs' || c.type === 'tab') return 'tabs';
  if (c.type === 'nav' || c.type === 'menu' || c.type === 'sidebar') return 'nav';
  if (c.type === 'dialog' || c.type === 'mask') return 'dialog';
  return null;
}

const COMPONENT_ORDER = [
  'button-primary', 'button-secondary', 'button-danger', 'button-disabled',
  'input', 'select', 'table', 'card', 'tabs', 'nav', 'dialog',
];

function createComponentsSection(stats, thresholds, lowSections, primaryValue) {
  const groups = new Map();
  for (const c of stats.components || []) {
    const type = classifyComponent(c, primaryValue);
    if (!type) continue;
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(c);
  }
  const components = [];
  let low = false;
  for (const type of COMPONENT_ORDER) {
    const nodes = groups.get(type);
    if (!nodes || !nodes.length) continue;
    const h = median(nodes.map(n => n.h));
    const padXs = nodes.map(n => n.paddingX).filter(v => Number.isFinite(v));
    const paddingX = padXs.length ? median(padXs) : 0;
    const style = {};
    const fillMode = mode(nodes.map(n => n.fill), 'lex');
    if (fillMode !== null && fillMode !== undefined) style.fill = fillMode;
    const colorMode = mode(nodes.map(n => n.color), 'lex');
    if (colorMode !== null && colorMode !== undefined) style.color = colorMode;
    const fsMode = mode(nodes.map(n => n.fontSize), 'small');
    if (fsMode !== null && fsMode !== undefined) style.fontSize = round2(fsMode);
    const rMode = mode(nodes.map(n => n.radius), 'small');
    if (rMode !== null && rMode !== undefined) style.radius = rMode;
    const e = {
      type,
      size: { h: h === null ? 0 : Math.round(h), paddingX: Math.round(paddingX) },
      style,
      samples: nodes.map(n => `${n.pageId}/${n.nodeId}`).sort().slice(0, 3),
    };
    if (nodes.length < thresholds.componentMinNodes) { e.lowSample = true; low = true; }
    components.push(e);
  }
  if (low) lowSections.add('components');
  return components;
}

function createLayoutSection(stats, lowSections) {
  const sidebars = stats.layout?.sidebarCandidates || [];
  const topbars = stats.layout?.topbarCandidates || [];
  const controlHeights = stats.controls || [];
  const cardGroups = stats.layout?.cardGroups || [];
  const nav = sidebars.length ? 'left' : topbars.length ? 'top' : 'none';
  const sidebarWidth = sidebars.length ? Math.round(median(sidebars.map(s => s.width))) : null;
  const topbarHeight = topbars.length ? Math.round(median(topbars.map(t => t.height))) : null;
  const sidebarBg = mode(sidebars.map(s => s.fill), 'lex');
  let density = 'normal';
  if (controlHeights.length >= 5) {
    const mh = median(controlHeights);
    if (mh !== null) density = mh <= 32 ? 'compact' : mh <= 44 ? 'normal' : 'loose';
  }
  const cols = mode(cardGroups.map(g => g.cols), 'small');
  const cardCols = cols === null || cols === undefined ? 1 : cols;
  const pageWidth = mode(stats.pageWidths || [], 'small');
  const pageHeight = mode(stats.pageHeights || [], 'small');
  const thin = (stats.pageCount || 0) === 0 || (nav === 'none' && controlHeights.length < 5 && cardGroups.length === 0);
  if (thin) lowSections.add('layout');
  return {
    pageWidth: pageWidth === null || pageWidth === undefined ? 0 : pageWidth,
    pageHeight: pageHeight === null || pageHeight === undefined ? 0 : pageHeight,
    nav,
    sidebarWidth,
    topbarHeight,
    sidebarBg: sidebarBg === undefined ? null : sidebarBg,
    density,
    cardCols,
  };
}

export function extractDesignTokens(ir, opts = {}) {
  const stats = opts.stats || collectDesignStats(ir);
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds || {}) };
  const lowSections = new Set();

  const colorInfo = createColorSection(stats, thresholds, lowSections);
  const typography = createTypographySection(stats, thresholds, lowSections);
  const spacing = createSpacingSection(stats, thresholds, lowSections);
  const radius = createRadiusSection(stats, thresholds, lowSections);
  const shadow = createShadowSection(stats, thresholds, lowSections);
  const primaryValue = colorInfo.color.palette.find(p => p.role === 'primary')?.value ?? null;
  const components = createComponentsSection(stats, thresholds, lowSections, primaryValue);
  const layout = createLayoutSection(stats, lowSections);
  const patterns = {
    modal: stats.patterns?.modal || 0,
    tabs: stats.patterns?.tabs || 0,
    collapse: stats.patterns?.collapse || 0,
  };
  if (patterns.modal + patterns.tabs + patterns.collapse === 0) lowSections.add('patterns');

  const minTargetSize = stats.accessibility?.minTargetSize;
  const accessibility = {
    minContrast: 4.5,
    minTargetSize: Number.isFinite(minTargetSize) ? minTargetSize : 24,
  };
  if ((stats.accessibility?.textNodes || 0) < thresholds.textMinNodes) lowSections.add('accessibility');

  const lowSampleSections = SECTION_ORDER.filter(s => lowSections.has(s));
  const pageCount = stats.pageCount || 0;
  const nodeCount = stats.nodes?.total || 0;
  let overall = 'low';
  if (pageCount >= 3 && nodeCount >= 50) overall = 'high';
  else if (pageCount >= 1 && nodeCount >= 10) overall = 'medium';

  const color = { palette: colorInfo.color.palette };
  if (Object.keys(colorInfo.semantic).length) color.semantic = colorInfo.semantic;
  color.background = colorInfo.backgroundList;
  color.text = colorInfo.textList;
  color.border = colorInfo.borderList;

  const draftMethod = opts.draftMethod === 'ai' ? 'ai' : 'template';
  const tokens = {
    schema: TOKENS_SCHEMA,
    generatedAt: opts.generatedAt || localIsoNow(opts.now instanceof Date ? opts.now : new Date()),
    generation: {
      draftMethod,
      aiEnabled: opts.aiEnabled === true,
      promptVersion: opts.promptVersion ?? null,
    },
    source: {
      name: stats.project?.name || '未命名原型',
      inputKind: stats.project?.inputKind || '',
      pageCount,
      widgetCount: stats.project?.widgetCount || nodeCount,
    },
    color,
    typography,
    spacing,
    radius,
    shadow,
    components,
    layout,
    patterns,
    accessibility,
    confidence: { overall, lowSampleSections },
    manualReview: lowSampleSections.map(s => LOW_SAMPLE_NOTES[s]),
    // 英文界面可直接取这两个字段，避免前端对中文前缀做替换（SP-036）
    manualReviewEn: lowSampleSections.map(s => LOW_SAMPLE_NOTES_EN[s] || LOW_SAMPLE_NOTES[s]),
    manualReviewItems: lowSampleSections.map(s => ({ section: s, text: LOW_SAMPLE_NOTES[s], textEn: LOW_SAMPLE_NOTES_EN[s] || LOW_SAMPLE_NOTES[s] })),
  };
  return tokens;
}

export default { extractDesignTokens, DEFAULT_THRESHOLDS, SECTION_ORDER };

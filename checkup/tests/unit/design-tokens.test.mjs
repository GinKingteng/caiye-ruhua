// checkup/tests/unit/design-tokens.test.mjs — 设计规范统计/提炼单测（T17，§6.1/§6.2）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectDesignStats, normalizeColor, contrastRatio, relativeLuminance, clusterColors, deltaE76, colorLab,
  normalizeShadow, parseFontFamily, parseLength, parsePadding, normalizeFontWeight,
} from '../../tokens/stats.mjs';
import { extractDesignTokens, DEFAULT_THRESHOLDS, SECTION_ORDER } from '../../tokens/extract.mjs';

function page(id, width, height, nodes) {
  return { id, name: `页面${id}`, width, height, nodes };
}
function node(id, type, extra = {}) {
  return { id, type, x: 0, y: 0, w: 100, h: 32, ...extra };
}

/** 3 页 IR：背景 #F5F7FA、主色按钮 #1677FF、文字 #1F2937、字体 PingFang SC、8 的间距、圆角 4/8 */
function makeIR() {
  const nodesA = [
    node('bg', 'background', { x: 0, y: 0, w: 1440, h: 900, style: { fill: '#F5F7FA' } }),
    node('side', 'sidebar', { x: 0, y: 0, w: 220, h: 900, style: { fill: '#16222B' }, meta: { padding: 8 } }),
    node('top', 'topbar', { x: 220, y: 0, w: 1220, h: 56, style: { fill: '#FFFFFF' } }),
    node('b1', 'button', { x: 260, y: 120, w: 120, h: 40, text: '提交订单', style: { fill: '#1677FF', color: '#FFFFFF', fontSize: 14, fontWeight: 500, fontFamily: 'PingFang SC, sans-serif', radius: 4 }, meta: { padding: '0 16px' } }),
    node('b2', 'button', { x: 400, y: 120, w: 120, h: 40, text: '取消', style: { fill: '#1677FF', color: '#FFFFFF', fontSize: 14, fontWeight: 500, fontFamily: 'PingFang SC, sans-serif', radius: 4 }, meta: { padding: '0 16px' } }),
    node('b3', 'button', { x: 540, y: 120, w: 120, h: 40, text: '保存', style: { fill: '#1677FF', color: '#FFFFFF', fontSize: 14, fontWeight: 500, fontFamily: 'PingFang SC, sans-serif', radius: 4 }, meta: { padding: '0 16px' } }),
    node('t1', 'heading', { x: 260, y: 180, w: 300, h: 36, text: '订单管理', style: { color: '#1F2937', fontSize: 20, fontWeight: 600, fontFamily: 'PingFang SC, sans-serif' } }),
    node('t2', 'text', { x: 260, y: 220, w: 400, h: 24, text: '订单列表说明文案', style: { color: '#1F2937', fontSize: 14, fontFamily: 'PingFang SC, sans-serif' } }),
    node('t3', 'text', { x: 260, y: 250, w: 400, h: 24, text: '订单编号 1001', style: { color: '#1F2937', fontSize: 14, fontFamily: 'PingFang SC, sans-serif' } }),
    node('c1', 'card', { x: 260, y: 300, w: 360, h: 180, style: { fill: '#FFFFFF', radius: 8, border: '1px solid #EAECF0' } }),
    node('i1', 'input', { x: 260, y: 520, w: 240, h: 36, style: { fill: '#FFFFFF', border: '1px solid #EAECF0', fontSize: 14, fontFamily: 'PingFang SC, sans-serif', radius: 4 }, meta: { padding: 8 } }),
    node('i2', 'input', { x: 520, y: 520, w: 240, h: 36, style: { fill: '#FFFFFF', border: '1px solid #EAECF0', fontSize: 14, fontFamily: 'PingFang SC, sans-serif', radius: 4 }, meta: { padding: 8 } }),
    node('ok', 'text', { x: 260, y: 580, w: 60, h: 20, text: '成功', style: { color: '#52C41A', fontSize: 12, fontFamily: 'PingFang SC, sans-serif' } }),
  ];
  const nodesB = nodesA.map(n => ({ ...n, y: n.y + 0 })).map(n => (n.id === 't1' ? { ...n, text: '订单详情' } : n));
  const nodesC = nodesA.map(n => ({ ...n })).map(n => (n.id === 't1' ? { ...n, text: '订单统计' } : n));
  return { schema: 'caiye/checkup-ir/1', project: { name: '订单管理原型', inputKind: 'html' }, pages: [page('a', 1440, 900, nodesA), page('b', 1440, 900, nodesB), page('c', 1440, 900, nodesC)] };
}

test('颜色工具：归一化、对比度、聚类边界', () => {
  assert.equal(normalizeColor('#1677ff'), '#1677FF');
  assert.equal(normalizeColor('rgb(22, 119, 255)'), '#1677FF');
  assert.equal(normalizeColor('rgba(0, 0, 0, 0)'), null);
  assert.equal(normalizeColor('not-a-color'), null);
  const lum = relativeLuminance('#FFFFFF');
  assert.equal(lum, 1);
  assert.equal(contrastRatio('#000000', '#FFFFFF'), 21);
  assert.equal(contrastRatio('#FFFFFF', '#FFFFFF'), 1);
  assert.equal(deltaE76({ L: 50, a: 10, b: 10 }, { L: 50, a: 10, b: 10 }), 0);
  const lab1 = colorLab('#1677FF'), lab2 = colorLab('#1678FF');
  assert.ok(lab1 && lab2 && deltaE76(lab1, lab2) < 3, '相邻蓝色 ΔE76 应小于 3');
  assert.ok(deltaE76(lab1, colorLab('#FF0000')) > 50);
  // 聚类：极近色合并到代表色
  const merged = clusterColors([
    { value: '#1677FF', count: 3, pages: new Set(['a']), samples: new Set(['a/1']) },
    { value: '#1678FF', count: 1, pages: new Set(['a']), samples: new Set(['a/2']) },
    { value: '#FF0000', count: 1, pages: new Set(['a']), samples: new Set(['a/3']) },
  ]);
  assert.ok(merged.length <= 3);
  assert.ok(merged.some(c => String(c.value).toUpperCase() === '#1677FF'));
});

test('样式解析辅助', () => {
  assert.equal(parseLength('14px'), 14);
  assert.equal(parseLength('abc'), null);
  assert.equal(normalizeFontWeight('bold'), 700);
  assert.equal(normalizeFontWeight('normal'), 400);
  assert.equal(parseFontFamily('"PingFang SC", sans-serif'), 'PingFang SC');
  assert.deepEqual(parsePadding('8px 16px'), [8, 16]);
  assert.equal(normalizeShadow(''), null);
  assert.ok(normalizeShadow('0 2px 8px rgba(0,0,0,.1)').includes('rgba(0, 0, 0, 0.1)'));
});

test('collectDesignStats：计数、颜色、字体、间距、圆角、布局、组件', () => {
  const ir = makeIR();
  const stats = collectDesignStats(ir);
  assert.equal(stats.pageCount, 3);
  assert.deepEqual(stats.pageWidths, [1440, 1440, 1440]);
  const fill = stats.colors.fill || [];
  const blue = fill.find(c => c.value === '#1677FF');
  assert.ok(blue, '应统计到主色 #1677FF');
  assert.equal(blue.count, 9); // 3 页 × 3 按钮
  assert.equal(blue.pages, 3);
  assert.ok(stats.fonts.some(f => f.value === 'PingFang SC' && f.count >= 3));
  assert.ok(stats.fontSizes.some(s => s.fontSize === 14 && s.fontWeight === 500));
  assert.ok(stats.spacing.some(s => s.value === 16) && stats.spacing.some(s => s.value === 8));
  assert.ok(stats.radius.some(r => r.value === 4) && stats.radius.some(r => r.value === 8));
  assert.ok(stats.components.length > 0);
  assert.ok(stats.layout.sidebarCandidates.length > 0, '应识别侧栏候选');
  assert.ok(stats.layout.topbarCandidates.length > 0, '应识别顶栏候选');
  assert.ok(stats.accessibility.minTargetSize > 0);
  // 确定性
  assert.deepEqual(collectDesignStats(makeIR()), stats);
});

test('extractDesignTokens：schema、章节、主色识别、确定性', () => {
  const ir = makeIR();
  const tokens = extractDesignTokens(ir, { generatedAt: '2026-12-19T00:00:00+08:00' });
  assert.equal(tokens.schema, 'caiye/design-tokens/1');
  assert.equal(tokens.generatedAt, '2026-12-19T00:00:00+08:00');
  assert.equal(tokens.generation.draftMethod, 'template');
  assert.equal(tokens.generation.aiEnabled, false);
  // 颜色
  const palette = tokens.color.palette;
  assert.ok(Array.isArray(palette) && palette.length > 0);
  const primary = palette.find(p => p.role === 'primary');
  assert.ok(primary, '应识别 primary');
  assert.equal(primary.value, '#1677FF');
  assert.ok(palette.every(p => (p.lowSample === true) === (p.count < DEFAULT_THRESHOLDS.colorMinCount)));
  assert.ok(tokens.color.background.includes('#F5F7FA'));
  assert.ok(tokens.color.text.includes('#1F2937'));
  assert.ok(tokens.color.border.includes('#EAECF0'));
  assert.equal(tokens.color.semantic.success, '#52C41A');
  // 字体 / 字号
  assert.ok(tokens.typography.fontFamily.includes('PingFang SC'));
  assert.ok(tokens.typography.scale.some(s => s.role === 'body' && s.fontSize === 14));
  assert.ok(tokens.typography.scale.some(s => s.role === 'h1' && s.fontSize === 20));
  assert.equal(tokens.typography.minFontSize, 12);
  // 间距 / 圆角
  assert.ok([4, 8].includes(tokens.spacing.base));
  assert.ok(Array.isArray(tokens.spacing.scale) && tokens.spacing.scale.includes(16) && tokens.spacing.scale.includes(8));
  assert.equal(tokens.radius.default, 4);
  assert.deepEqual(tokens.radius.scale, [4, 8]);
  // 组件
  assert.ok(tokens.components.some(c => c.type === 'button-primary' && Array.isArray(c.samples) && c.samples.length > 0));
  assert.ok(tokens.components.some(c => c.type === 'input'));
  // 布局
  assert.equal(tokens.layout.pageWidth, 1440);
  assert.equal(tokens.layout.pageHeight, 900);
  assert.equal(tokens.layout.nav, 'left');
  assert.equal(tokens.layout.sidebarWidth, 220);
  assert.equal(tokens.layout.topbarHeight, 56);
  assert.equal(tokens.layout.sidebarBg, '#16222B');
  // 可访问性
  assert.equal(tokens.accessibility.minContrast, 4.5);
  assert.ok(tokens.accessibility.minTargetSize > 0);
  // 置信度
  assert.equal(tokens.confidence.overall, 'medium'); // 3 页 × 13 节点 = 39 < 50
  assert.equal(tokens.source.name, '订单管理原型');
  assert.equal(tokens.source.pageCount, 3);
  // 确定性：同 IR 两次提炼除 generatedAt 外逐字段一致
  const a = extractDesignTokens(ir, { generatedAt: '2026-12-19T00:00:00+08:00' });
  const b = extractDesignTokens(ir, { generatedAt: '2026-12-20T00:00:00+08:00' });
  assert.equal(a.generatedAt !== b.generatedAt, true);
  const strip = t => { const c = JSON.parse(JSON.stringify(t)); delete c.generatedAt; return c; };
  assert.deepEqual(strip(a), strip(b));
});

test('extractDesignTokens：页面≥3 且节点≥50 → confidence.overall=high', () => {
  const p = id => {
    const nodes = Array.from({ length: 20 }, (_, i) => node(`${id}-t${i}`, 'text', { x: 16 + (i % 4) * 100, y: 16 + Math.floor(i / 4) * 48, w: 80, h: 24, text: `文案${i}`, style: { color: '#333333', fontSize: 14, fontWeight: 400, fontFamily: 'Arial' } }));
    return page(id, 1200, 800, nodes);
  };
  const tokens = extractDesignTokens({ project: { name: '大数据量' }, pages: [p('a'), p('b'), p('c')] }, { generatedAt: '2026-12-19T00:00:00+08:00' });
  assert.equal(tokens.source.pageCount, 3);
  assert.ok(tokens.source.widgetCount >= 50);
  assert.equal(tokens.confidence.overall, 'high');
});

test('extractDesignTokens：空 IR / 无样本章节 → lowSample 与 manualReview', () => {
  const tokens = extractDesignTokens({ project: { name: '空' }, pages: [] }, { generatedAt: '2026-12-19T00:00:00+08:00' });
  assert.equal(tokens.schema, 'caiye/design-tokens/1');
  assert.deepEqual(tokens.color.palette, []);
  assert.equal(tokens.confidence.overall, 'low');
  for (const sec of ['spacing', 'radius', 'shadow', 'layout', 'patterns', 'accessibility']) {
    assert.ok(tokens.confidence.lowSampleSections.includes(sec), `空 IR 应标 ${sec} lowSample`);
  }
  assert.ok(Array.isArray(tokens.manualReview) && tokens.manualReview.length > 0);
  assert.ok(tokens.manualReview.every(s => typeof s === 'string'));
  // 章节顺序固定
  assert.deepEqual(SECTION_ORDER, ['color', 'typography', 'spacing', 'radius', 'shadow', 'components', 'layout', 'patterns', 'accessibility']);
});

test('extractDesignTokens：阈值可覆盖（稀疏样本标 lowSample）', () => {
  const ir = { project: { name: '单页' }, pages: [page('p', 1280, 800, [
    node('bg', 'background', { w: 1280, h: 800, style: { fill: '#FFFFFF' } }),
    node('b', 'button', { text: '确定', style: { fill: '#E4393C', color: '#FFFFFF', fontSize: 16, fontFamily: 'Arial' }, meta: { padding: 8 } }),
  ])] };
  const tokens = extractDesignTokens(ir, { thresholds: { colorMinCount: 2 }, generatedAt: '2026-12-19T00:00:00+08:00' });
  const red = tokens.color.palette.find(p => p.value === '#E4393C');
  assert.ok(red && red.lowSample === true, 'count<2 的颜色应标 lowSample');
  const strict = extractDesignTokens(ir, { thresholds: { colorMinCount: 99 }, generatedAt: '2026-12-19T00:00:00+08:00' });
  assert.ok(strict.color.palette.every(p => p.lowSample === true));
  assert.ok(strict.confidence.lowSampleSections.includes('color'));
});

test('extractDesignTokens：source 与 generation 字段', () => {
  const tokens = extractDesignTokens(makeIR(), { draftMethod: 'ai', aiEnabled: true, promptVersion: 'v3', generatedAt: '2026-12-19T00:00:00+08:00' });
  assert.equal(tokens.generation.draftMethod, 'ai');
  assert.equal(tokens.generation.aiEnabled, true);
  assert.equal(tokens.generation.promptVersion, 'v3');
  assert.equal(tokens.source.pageCount, 3);
  assert.ok(tokens.source.widgetCount > 0);
});

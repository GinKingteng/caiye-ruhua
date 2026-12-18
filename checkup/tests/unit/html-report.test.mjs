// checkup/tests/unit/html-report.test.mjs — HTML 报告渲染、转义与自包含单测（T18，§7.2）
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderReportHtml, escapeHtml } from '../../report/html.mjs';
import { buildReportModel } from '../../report/model.mjs';
import { buildSpecDoc, renderSpecHtml, buildDesignSpec } from '../../tokens/build-spec.mjs';
import { extractDesignTokens } from '../../tokens/extract.mjs';

const XSS = '<script>alert("xss")</script>';
const XSS_ATTR = '"><img src=x onerror=alert(1)>';

function sampleCheckup() {
  return {
    schema: 'caiye/checkup-report/1',
    tool: { name: '裁页入画', version: '2.0.0', rulesVersion: '2026.12.1' },
    input: { kind: 'html', fileName: `订单页 ${XSS}`, size: 2048 },
    generatedAt: '2026-12-19T00:10:00+08:00',
    elapsedMs: 3000,
    issues: [
      {
        id: 'i1', ruleId: 'ST-001', severity: 'high', category: 'ST', status: 'open', verify: 'rule',
        page: { id: 'home', name: `首页 ${XSS_ATTR}` }, title: `主色不统一 ${XSS}`, detail: `详细 <b>说明</b> ${XSS_ATTR}`,
        suggestion: `建议 ${XSS}`, snippet: '<div class="x">片段</div>',
      },
      {
        id: 'i2', ruleId: 'CT-002', severity: 'medium', category: 'CT', status: 'confirmed', verify: 'llm',
        page: { id: 'home', name: '首页' }, title: '文案疑似占位符', detail: 'Lorem ipsum', suggestion: '改为真实文案',
      },
      {
        id: 'i3', ruleId: 'VS-003', severity: 'low', category: 'VS', status: 'ignored', verify: 'rule',
        page: { id: 'list', name: '列表页' }, title: '低对比度（已忽略）', detail: '疑似误报', suggestion: '确认后关闭',
      },
      {
        id: 'i4', ruleId: 'WD-004', severity: 'medium', category: 'WD', status: 'false-positive', verify: 'manual',
        page: { id: 'list', name: '列表页' }, title: '误报项', detail: '经确认不适用', suggestion: '忽略',
      },
    ],
    specCompare: {
      clauses: 4, auto: 2, pass: 1, fail: 1, manual: 2, autoRate: 0.5,
      items: [
        { id: 's1', clauseId: 'C1', status: 'pass', title: '主色符合', specRef: { file: '规范.md', location: { section: '色彩', page: 2 }, quote: '主色 #1677FF', expected: '#1677FF', clauseId: 'C1' } },
        {
          id: 's2', clauseId: 'C2', status: 'fail', severity: 'high', title: `主色不符 ${XSS}`, page: { id: 'home', name: '首页' },
          specRef: { file: '规范.md', location: { section: '色彩', page: 2, paragraph: 5 }, quote: '主色统一 #1677FF', expected: '#1677FF', actual: '#1890FF', clauseId: 'C2' },
          detail: `实际 #1890FF ${XSS_ATTR}`, suggestion: '改为 #1677FF',
        },
        { id: 's3', clauseId: 'C3', status: 'manual', manualReason: 'subjective', title: '视觉层次', specRef: { file: '规范.md', location: { section: '布局' }, quote: '层次清晰', clauseId: 'C3' } },
        { id: 's4', clauseId: 'C4', status: 'manual', manualReason: 'missing-data', title: '动效时长缺数据', specRef: { file: '规范.md', location: { section: '动效' }, quote: '不超过 300ms', clauseId: 'C4' } },
      ],
    },
    aiStatus: { semantic: 'executed', specParse: 'rule', specDraft: 'template' },
    aiMeta: { semantic: { model: 'deepseek-chat', promptVersion: 'p1', calls: 2, verified: 1, dropped: 0 } },
    unexecutedRules: [{ ruleId: 'CT-03', reason: 'ai-disabled' }],
    parseReport: { warnings: [{ code: 'PS-01', message: `样式缺失 ${XSS}` }], limits: [{ code: 'LIM-01', message: 'JS 渲染内容未捕获' }] },
  };
}

function assertSelfContained(html, label) {
  assert.ok(html.startsWith('<!DOCTYPE html>'), `${label}: 应有 doctype`);
  assert.ok(/<html[^>]*lang="zh-CN"/.test(html), `${label}: 应声明 lang=zh-CN`);
  assert.ok(/<meta[^>]*charset="utf-8"/i.test(html), `${label}: 应有 charset`);
  assert.ok(/<style>[\s\S]+<\/style>/.test(html), `${label}: 应内联 CSS`);
  assert.ok(html.includes('@media print'), `${label}: 应含打印样式`);
  assert.ok(!/<script\b/i.test(html), `${label}: 不允许脚本`);
  assert.ok(!/<\/script/i.test(html), `${label}: 不允许 </script`);
  assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), `${label}: 不允许事件处理属性`);
  assert.ok(!/javascript:/i.test(html), `${label}: 不允许 javascript:`);
  assert.ok(!/(?:src|href)\s*=\s*["'](?:https?:)?\/\//i.test(html), `${label}: 不允许外链资源`);
  assert.ok(!/@import\s/i.test(html), `${label}: 不允许 @import`);
  assert.ok(!/<link\b/i.test(html), `${label}: 不允许 <link>`);
  assert.ok(html.length > 5000, `${label}: 内容完整`);
}

test('escapeHtml 转义五类字符与引号', () => {
  assert.equal(escapeHtml(`<a href="x" title='y'>&`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(123), '123');
});

test('report 模式：自包含、无脚本、章节齐全', () => {
  const model = buildReportModel(sampleCheckup());
  const html = renderReportHtml(model);
  assertSelfContained(html, 'report');
  // 章节
  for (const title of ['概览', '分类统计', '问题明细', '规范比对', 'AI 状态', '未执行规则', '解析限制', '附录：口径说明 / 忽略项 / 规则']) {
    assert.ok(html.includes(title), `缺少章节：${title}`);
  }
  // 人工清单
  assert.ok(html.includes('人工清单'));
  assert.ok(html.includes('视觉层次') && html.includes('动效时长缺数据'));
  // 三态
  assert.ok(html.includes('自动判定率'));
  assert.ok(html.includes('50%'));
  // 规范原文与预期/实际
  assert.ok(html.includes('主色统一 #1677FF'));
  assert.ok(html.includes('#1677FF') && html.includes('#1890FF'));
  // 问题明细关键字段（已确认问题 + snippet + 建议）
  assert.ok(html.includes('主色不统一'));
  assert.ok(html.includes('改为真实文案'));
  assert.ok(html.includes('片段'));
  // 未执行规则与解析限制
  assert.ok(html.includes('CT-03') && html.includes('AI 未开启'));
  assert.ok(html.includes('JS 渲染内容未捕获'));
  // 标题
  assert.ok(html.includes('原型体检报告'));
});

test('XSS：标题/详情/片段/页面/规范/告警全部转义', () => {
  const model = buildReportModel(sampleCheckup());
  const html = renderReportHtml(model);
  assert.ok(!html.includes('<script>alert'), '不应出现可执行脚本');
  assert.ok(!html.includes('<img src=x onerror'), '不应出现注入 img');
  assert.ok(!html.includes('<b>说明</b>'), '原始 HTML 片段需转义');
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), '标题中的脚本应转义显示');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), '属性注入应转义显示');
  assert.ok(html.includes('&lt;div class=&quot;x&quot;&gt;片段&lt;/div&gt;'), 'snippet 应转义');
  // 即使模型直接塞入恶意字段也不执行
  const raw = renderReportHtml({ title: XSS, meta: {}, summary: { total: 0, bySeverity: {}, byCategory: {} }, issues: [], specCompare: null, unexecutedRules: [], parseReport: { warnings: [], limits: [] } });
  assertSelfContained(raw, 'raw');
  assert.ok(!raw.includes('<script>alert'));
});

test('空模型 / 最简模型也能渲染且自包含', () => {
  const html = renderReportHtml(buildReportModel({}));
  assertSelfContained(html, 'empty');
  assert.ok(html.includes('暂无问题') || html.includes('没有'));
  const html2 = renderReportHtml(null);
  assertSelfContained(html2, 'null');
});

test('spec 模式：buildSpecDoc → renderReportHtml 与 renderSpecHtml 一致支持', () => {
  const ir = {
    pages: [
      {
        id: 'home', name: '订单首页', width: 1440, height: 900,
        nodes: [
          { id: 'bg', type: 'background', x: 0, y: 0, w: 1440, h: 900, style: { fill: '#FFFFFF' } },
          { id: 'n1', type: 'button', text: '提交订单', x: 20, y: 20, w: 120, h: 40, style: { fill: '#1677FF', color: '#FFFFFF', fontSize: 16, fontFamily: 'PingFang SC', fontWeight: 600, radius: 8 }, meta: { padding: '8px 16px' } },
          { id: 'n2', type: 'button', text: '取消', x: 160, y: 20, w: 100, h: 40, style: { fill: '#FFFFFF', color: '#1677FF', border: '1px solid #1677FF', fontSize: 14, fontFamily: 'PingFang SC', radius: 8 }, meta: { padding: '8px 16px' } },
          { id: 'n3', type: 'heading', text: '订单详情', x: 20, y: 90, w: 200, h: 30, style: { color: '#1F2937', fontSize: 20, fontWeight: 600, fontFamily: 'PingFang SC' } },
          { id: 'n4', type: 'text', text: '收货地址与配送时间说明', x: 20, y: 130, w: 400, h: 24, style: { color: '#6B7280', fontSize: 14, fontFamily: 'PingFang SC' } },
          { id: 'n5', type: 'input', text: '', x: 20, y: 170, w: 300, h: 36, style: { fill: '#FFFFFF', border: '1px solid #D1D5DB', radius: 4 }, meta: { padding: 8 } },
          { id: 'n6', type: 'card', text: '卡片内容', x: 20, y: 230, w: 400, h: 160, style: { fill: '#FFFFFF', border: '1px solid #E5E7EB', radius: 12, shadow: '0 2px 8px rgba(0,0,0,0.08)' }, meta: { padding: 16 } },
        ],
      },
    ],
    project: { name: `示例 ${XSS_ATTR}`, inputKind: 'html' },
  };
  const tokens = extractDesignTokens({ ...ir, source: { inputKind: 'html', name: `示例 ${XSS_ATTR}`, pageCount: 1, widgetCount: 7 } }, { generatedAt: '2026-12-19T00:10:00+08:00' });
  const specModel = buildSpecDoc({ tool: { name: '裁页入画', version: '2.0.0' }, input: { kind: 'html', fileName: 'demo.html' } }, tokens);
  const html = renderReportHtml(specModel);
  const html2 = renderReportHtml(specModel, { kind: 'spec' });
  const html3 = renderSpecHtml(specModel);
  assert.equal(html, html2);
  assert.equal(html, html3);
  assertSelfContained(html, 'spec');
  for (const title of ['封面', '概览', '色彩规范', '字体与字阶', '间距与栅格', '圆角 / 描边 / 阴影', '组件规范', '布局规范', '交互模式', '文案与命名约定', '可访问性基线', '设计决策与待人工确认项', '附录：统计方法与覆盖页面']) {
    assert.ok(html.includes(title), `规范缺少章节：${title}`);
  }
  assert.ok(html.includes('设计规范'));
  assert.ok(!html.includes('<img src=x'), '规范 sourceName 需转义');
  // buildDesignSpec 返回 html 与 md
  const ds = buildDesignSpec({ input: { kind: 'html', fileName: 'demo.html' } }, tokens);
  assert.equal(typeof ds.html, 'string');
  assert.equal(typeof ds.md, 'string');
  assert.ok(ds.md.includes('#') && ds.md.includes('色彩规范'));
  assert.ok(!ds.html.includes('<script'));
  assert.ok(ds.html.includes('1677FF') || ds.html.includes('#1677FF'));
  // 含 AI 概括 md 时：md 正文进入 HTML 且同样转义
  const craftedMd = ds.md.replace('## 概览', `## 概览\n\n${XSS}`);
  const specModel2 = buildSpecDoc({}, tokens, { md: craftedMd });
  const html4 = renderReportHtml(specModel2);
  assert.ok(!/<script>alert/.test(html4), 'md 正文中的脚本需转义');
});

test('长篇内容分页样式与打印友好（table 不溢出、break-inside）', () => {
  const html = renderReportHtml(buildReportModel(sampleCheckup()));
  assert.ok(/table\s*\{[^}]*width:\s*100%/.test(html) || html.includes('table-layout'), '表格应适配宽度');
  assert.ok(html.includes('break-inside') || html.includes('page-break-inside'), '应处理分页断行');
  assert.ok(html.includes('word-break') || html.includes('overflow-wrap'), '应处理长文本换行');
});

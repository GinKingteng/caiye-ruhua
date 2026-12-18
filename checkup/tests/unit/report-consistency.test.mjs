// checkup/tests/unit/report-consistency.test.mjs — 报告同源一致性 + 重导出（export/reexport）单测（T18，§7.4）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildReportModel } from '../../report/model.mjs';
import { renderReportHtml } from '../../report/html.mjs';
import { buildDocx } from '../../report/docx.mjs';
import { readZip } from '../../report/zip-write.mjs';
import { reexport, REEXPORT_HINT } from '../../report/export.mjs';
import { exportFormats, renderPdf } from '../../report/pdf.mjs';
import { extractDesignTokens } from '../../tokens/extract.mjs';
import { buildDesignSpec } from '../../tokens/build-spec.mjs';

function makeIR() {
  return {
    pages: [{
      id: 'home', name: '订单首页', width: 1440, height: 900,
      nodes: [
        { id: 'bg', type: 'background', x: 0, y: 0, w: 1440, h: 900, style: { fill: '#F5F7FA' } },
        { id: 't1', type: 'heading', x: 20, y: 20, w: 200, h: 32, text: '订单管理', style: { color: '#1F2937', fontSize: 20, fontWeight: 600, fontFamily: 'PingFang SC' } },
        { id: 't2', type: 'text', x: 20, y: 60, w: 240, h: 24, text: '订单列表说明', style: { color: '#1F2937', fontSize: 14, fontFamily: 'PingFang SC' } },
        { id: 't3', type: 'text', x: 20, y: 90, w: 240, h: 24, text: '订单编号 1001', style: { color: '#1F2937', fontSize: 14, fontFamily: 'PingFang SC' } },
        { id: 'b1', type: 'button', x: 20, y: 130, w: 120, h: 40, text: '提交订单', style: { fill: '#1677FF', color: '#FFFFFF', fontSize: 14, fontWeight: 500, fontFamily: 'PingFang SC', radius: 4 }, meta: { padding: '0 16px' } },
        { id: 'b2', type: 'button', x: 160, y: 130, w: 120, h: 40, text: '取消', style: { fill: '#1677FF', color: '#FFFFFF', fontSize: 14, fontWeight: 500, fontFamily: 'PingFang SC', radius: 4 }, meta: { padding: '0 16px' } },
        { id: 'i1', type: 'input', x: 20, y: 190, w: 240, h: 36, text: '', style: { fill: '#FFFFFF', border: '1px solid #D1D5DB', fontSize: 14, fontFamily: 'PingFang SC', radius: 4 }, meta: { padding: 8 } },
        { id: 'c1', type: 'card', x: 20, y: 250, w: 360, h: 160, text: '', style: { fill: '#FFFFFF', radius: 8, border: '1px solid #EAECF0', shadow: '0 2px 8px rgba(0,0,0,0.08)' } },
      ],
    }],
    project: { name: '订单管理原型', inputKind: 'html' },
  };
}

function makeFixture(dir, opts = {}) {
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  const issues = [
    {
      id: 'i1', ruleId: 'ST-001', severity: 'high', category: 'ST', status: 'open', verify: 'rule',
      page: { id: 'home', name: '订单首页' }, title: '主色不统一', detail: '检测到 3 种蓝色', suggestion: '统一主色',
      snippet: '<button style="background:#1890FF">提交</button>', nodeIds: ['b1', 'b2'],
    },
    {
      id: 'i2', ruleId: 'CT-002', severity: 'medium', category: 'CT', status: 'open', verify: 'llm',
      page: { id: 'home', name: '订单首页' }, title: '文案疑似占位符', detail: '出现 Lorem ipsum', suggestion: '替换真实文案',
    },
    {
      id: 'i3', ruleId: 'VS-003', severity: 'low', category: 'VS', status: 'ignored', verify: 'rule',
      page: { id: 'home', name: '订单首页' }, title: '已忽略的低对比度提示', detail: '确认不适用', suggestion: '',
    },
  ];
  const specCompare = {
    clauses: 4, auto: 2, pass: 1, fail: 1, manual: 2, autoRate: 0.5,
    items: [
      { id: 'spec_1', clauseId: 'C-1', status: 'pass', title: '主色符合', specRef: { file: '规范.md', location: { section: '色彩', page: 1 }, quote: '主色 #1677FF', expected: '#1677FF', clauseId: 'C-1' } },
      {
        id: 'spec_2', clauseId: 'C-2', status: 'fail', severity: 'high', title: '主色不符合规范', page: { id: 'home', name: '订单首页' },
        specRef: { file: '规范.md', location: { section: '色彩', page: 2, paragraph: 4 }, quote: '主色统一使用 #1677FF', expected: '#1677FF', actual: '#1890FF', clauseId: 'C-2' },
        detail: '实际使用 #1890FF', suggestion: '改为 #1677FF',
      },
      { id: 'spec_3', clauseId: 'C-3', status: 'manual', manualReason: 'subjective', title: '视觉层次是否清晰', specRef: { file: '规范.md', location: { section: '布局' }, quote: '视觉层次清晰', clauseId: 'C-3' } },
      { id: 'spec_4', clauseId: 'C-4', status: 'manual', manualReason: 'missing-data', title: '动效时长', specRef: { file: '规范.md', location: { section: '动效' }, quote: '动画时长不超过 300ms', clauseId: 'C-4' } },
    ],
  };
  const checkup = {
    schema: 'caiye/checkup-report/1', mode: 'checkup',
    tool: { name: '裁页入画', version: '2.0.0', rulesVersion: '2026.12.1' },
    input: { kind: 'html', fileName: '订单页.html', size: 4321 },
    generatedAt: '2026-12-19T00:10:00+08:00', createdAt: '2026-12-19T00:00:00+08:00', elapsedMs: 3200,
    pages: [{ id: 'home', name: '订单首页' }, { id: 'list', name: '订单列表' }],
    irSummary: { pageCount: 2, widgetCount: 12 },
    stats: { total: 3, bySeverity: { high: 1, medium: 1, low: 1 }, auto: 2, llm: 1, manual: 0, byCategory: { ST: 1, CT: 1, VS: 1 } },
    issues,
    specCompare,
    aiStatus: { semantic: 'executed', specParse: 'rule', specDraft: 'template' },
    aiMeta: { semantic: { model: 'deepseek-chat', promptVersion: 'p1', calls: 1, verified: 1, dropped: 0 } },
    unexecutedRules: [{ ruleId: 'CT-03', reason: 'ai-disabled' }],
    parseReport: { warnings: [{ code: 'PS-01', message: '部分样式缺失' }], limits: [{ code: 'LIM-01', message: 'JS 渲染内容未捕获' }] },
    options: { exportFormats: ['html'] },
    files: [],
  };
  fs.writeFileSync(path.join(dir, 'checkup.json'), JSON.stringify(checkup, null, 2));
  fs.writeFileSync(path.join(dir, 'rules-meta.json'), JSON.stringify({
    rulesVersion: '2026.12.1',
    counts: { ST: 1, CT: 1, VS: 1 },
    rules: [
      { id: 'ST-001', name: '主色统一', category: 'ST', severity: 'high', mode: 'auto' },
      { id: 'CT-002', name: '占位文案', category: 'CT', severity: 'medium', mode: 'llm' },
      { id: 'VS-003', name: '对比度', category: 'VS', severity: 'low', mode: 'auto' },
    ],
    thresholds: { maxColors: 6 },
  }, null, 2));
  const clauses = { clauses: specCompare.items.map(it => ({ id: it.clauseId })) };
  fs.writeFileSync(path.join(dir, 'spec-clauses.json'), JSON.stringify(clauses, null, 2));
  fs.writeFileSync(path.join(dir, 'spec-compare.json'), JSON.stringify(specCompare, null, 2));
  const tokens = extractDesignTokens(makeIR(), { generatedAt: '2026-12-19T00:10:00+08:00' });
  fs.writeFileSync(path.join(dir, 'design-tokens.json'), JSON.stringify(tokens, null, 2));
  const ds = buildDesignSpec(checkup, tokens);
  fs.writeFileSync(path.join(dir, 'design-spec.md'), ds.md);
  if (opts.specCheckup) {
    fs.writeFileSync(path.join(dir, 'checkup.json'), JSON.stringify({ ...checkup, mode: 'spec', options: { exportFormats: [] }, files: [] }, null, 2));
  }
  return { checkup, specCompare, tokens, md: ds.md, dir };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-report-'));
}

test('buildReportModel 从文件读取：统计自洽、排序稳定、与 HTML/DOCX 同源', () => {
  const dir = tmpDir();
  try {
    const { checkup, specCompare } = makeFixture(dir);
    const rulesMeta = JSON.parse(fs.readFileSync(path.join(dir, 'rules-meta.json'), 'utf8'));
    const model = buildReportModel(checkup, {
      rulesMeta, specCompare, specClauses: JSON.parse(fs.readFileSync(path.join(dir, 'spec-clauses.json'), 'utf8')),
    });
    assert.equal(model.summary.total, checkup.issues.length);
    assert.equal(model.summary.total, checkup.stats.total);
    assert.deepEqual(model.summary.bySeverity, checkup.stats.bySeverity);
    assert.equal(model.summary.auto + model.summary.llm + model.summary.manual, model.summary.total);
    assert.equal(model.specCompare.clauses, specCompare.clauses);
    assert.equal(model.specCompare.pass + model.specCompare.fail + model.specCompare.manual, specCompare.clauses);
    assert.equal(model.warnings.length, 0, '一致的数据不应产生 any 告警');
    // 聚合视图不改 total
    assert.equal(model.summary.total, 3);
    assert.equal(model.groups.reduce((s, g) => s + g.count, 0), 3);
    // HTML 与 DOCX 同源
    const html = renderReportHtml(model);
    const docx = buildDocx(model);
    const docXml = readZip(docx).get('word/document.xml').toString('utf8');
    for (const text of ['主色不统一', '文案疑似占位符', '视觉层次是否清晰', '主色统一使用 #1677FF', '#1890FF', 'CT-03', 'AI 未开启']) {
      assert.ok(html.includes(text), `HTML 缺少：${text}`);
      assert.ok(docXml.includes(text.replace(/</g, '&lt;').replace(/>/g, '&gt;')), `DOCX 缺少：${text}`);
    }
    // HTML 中总数为 3 条待确认/已确认 + 1 条已忽略
    assert.ok(html.includes('共 2 条待确认/已确认问题'), 'HTML 主问题数');
    assert.ok(html.includes('另有 1 条已忽略'), 'HTML 已忽略数');
    // DOCX 概览问题总数 = 3
    const idx = docXml.indexOf('问题总数');
    assert.ok(idx > 0);
    assert.ok(/<w:t[^>]*>3<\/w:t>/.test(docXml.slice(idx, idx + 1500)), 'DOCX 问题总数应为 3');
    // DOCX 分类统计合计行 = 3
    const idx2 = docXml.lastIndexOf('合计');
    assert.ok(/<w:t[^>]*>3<\/w:t>/.test(docXml.slice(idx2, idx2 + 3500)), 'DOCX 合计行问题总数应为 3');
    // 规范比对数值一致（HTML）
    assert.ok(html.includes('规范比对共 4 条条款'));
    assert.ok(html.includes('自动可判定 2 条（通过 1，不通过 1）'));
    assert.ok(html.includes('需人工确认 2 条'));
    // 规范比对数值一致（DOCX）
    for (const [label, value] of [['条款总数', 4], ['自动可判定', 2], ['通过', 1], ['不通过', 1], ['人工待确认', 2]]) {
      const at = docXml.indexOf(label);
      assert.ok(at > 0, `DOCX 规范比对应有「${label}」`);
      assert.ok(new RegExp(`<w:t[^>]*>${value}</w:t>`).test(docXml.slice(at, at + 1500)), `DOCX「${label}」应为 ${value}`);
    }
    // 未执行规则/解析限制
    assert.ok(html.includes('JS 渲染内容未捕获') && docXml.includes('JS 渲染内容未捕获'));
    assert.ok(html.includes('部分样式缺失') && docXml.includes('部分样式缺失'));
    // 单测模板：HTML 自包含无脚本
    assert.ok(!/<script\b/i.test(html));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reexport：html+docx+pdf，PDF 不可用时降级 warnings 且不抛；更新 checkup.json files/options', async () => {
  const dir = tmpDir();
  try {
    const { checkup } = makeFixture(dir);
    const before = fs.readFileSync(path.join(dir, 'checkup.json'), 'utf8');
    const notChrome = path.join(dir, 'not-chrome');
    fs.writeFileSync(notChrome, 'not executable');
    const r = await reexport(dir, {
      formats: ['html', 'docx', 'pdf'],
      opts: { chromePath: notChrome, shellBridge: false, timeoutMs: 4000 },
    });
    assert.equal(r.mode, 'checkup');
    assert.equal(r.files.html, 'report.html');
    assert.equal(r.files.docx, 'report.docx');
    assert.equal(r.files.pdf, null, '无 Chrome 且桥不可用时应降级');
    assert.ok(fs.existsSync(path.join(dir, 'report.html')));
    assert.ok(fs.existsSync(path.join(dir, 'report.docx')));
    assert.ok(!fs.existsSync(path.join(dir, 'report.pdf')));
    // 失败信息
    assert.ok(Array.isArray(r.failed) && r.failed.some(f => f.format === 'pdf' && f.code === 'PDF_FAILED'), 'failed 含 pdf');
    assert.ok(r.warnings.some(w => w.code === 'PDF_FAILED'), 'warnings 含 PDF_FAILED');
    assert.ok(r.warnings.some(w => w.code === 'NO_PRINT_BRIDGE'), 'warnings 含 NO_PRINT_BRIDGE');
    // 产物有效
    const html = fs.readFileSync(path.join(dir, 'report.html'), 'utf8');
    assert.ok(html.includes('主色不统一') && !/<script\b/i.test(html));
    const docx = readZip(fs.readFileSync(path.join(dir, 'report.docx')));
    assert.ok(docx.has('[Content_Types].xml') && docx.has('word/document.xml'));
    assert.ok(docx.get('word/document.xml').toString('utf8').includes('主色不统一'));
    // checkup.json 更新：options.exportFormats 并集、files 清单以实际存在为准、不改 generatedAt/issues
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'checkup.json'), 'utf8'));
    for (const f of ['html', 'docx', 'pdf']) assert.ok(after.options.exportFormats.includes(f), `exportFormats 应含 ${f}`);
    assert.ok(Array.isArray(after.files));
    assert.ok(after.files.includes('report.html') && after.files.includes('report.docx'));
    assert.ok(!after.files.includes('report.pdf'), '未生成的 pdf 不应登记');
    assert.equal(after.generatedAt, checkup.generatedAt);
    assert.deepEqual(after.issues, checkup.issues);
    assert.deepEqual(after.specCompare, checkup.specCompare);
    assert.equal(after.stats.total, 3);
    assert.notEqual(fs.readFileSync(path.join(dir, 'checkup.json'), 'utf8'), before);
    // pdf 降级不把 failed 变成 ok=false? 按规格：失败进 failed/warnings；ok 表示无 failed
    assert.equal(r.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reexport：仅 html 时无失败项、ok=true；design-tokens 存在时 report 模式仍不强制生成规范', async () => {
  const dir = tmpDir();
  try {
    makeFixture(dir);
    const r = await reexport(dir, { formats: ['html'], opts: { shellBridge: false } });
    assert.equal(r.ok, true);
    assert.equal(r.files.html, 'report.html');
    assert.equal(r.files.docx, null);
    assert.equal(r.files.pdf, null);
    assert.equal(r.failed.length, 0);
    assert.equal(r.warnings.length, 0);
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'checkup.json'), 'utf8'));
    assert.deepEqual(after.options.exportFormats, ['html']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reexport：缺产物抛 E_MISSING_ARTIFACT（409）并列出缺失项，hint 固定', async () => {
  const dir = tmpDir();
  try {
    makeFixture(dir);
    fs.rmSync(path.join(dir, 'rules-meta.json'));
    await assert.rejects(
      () => reexport(dir, { formats: ['html'], opts: { shellBridge: false } }),
      (err) => {
        assert.equal(err.code, 'E_MISSING_ARTIFACT');
        assert.equal(err.status, 409);
        assert.equal(err.hint, REEXPORT_HINT);
        assert.equal(err.hint, '缺少可重新导出所需产物，请重新检查');
        assert.deepEqual(err.detail.missing, ['rules-meta.json']);
        return true;
      },
    );
    // assets/ 缺失也计入 missing
    fs.writeFileSync(path.join(dir, 'rules-meta.json'), '{}');
    fs.rmSync(path.join(dir, 'assets'), { recursive: true, force: true });
    await assert.rejects(
      () => reexport(dir, { formats: ['html'], opts: { shellBridge: false } }),
      (err) => {
        assert.equal(err.code, 'E_MISSING_ARTIFACT');
        assert.ok(err.detail.missing.includes('assets/'));
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reexport（spec 模式）：design-tokens + design-spec.md → design-spec.html/docx，md 原样保留', async () => {
  const dir = tmpDir();
  try {
    const { md, tokens } = makeFixture(dir, { specCheckup: true });
    const mdBefore = fs.readFileSync(path.join(dir, 'design-spec.md'), 'utf8');
    const notChrome = path.join(dir, 'not-chrome');
    fs.writeFileSync(notChrome, 'not executable');
    const r = await reexport(dir, {
      formats: ['html', 'docx', 'pdf'],
      opts: { mode: 'spec', chromePath: notChrome, shellBridge: false, timeoutMs: 4000 },
    });
    assert.equal(r.mode, 'spec');
    assert.equal(r.files.html, 'design-spec.html');
    assert.equal(r.files.docx, 'design-spec.docx');
    assert.equal(r.files.pdf, null);
    assert.ok(fs.existsSync(path.join(dir, 'design-spec.html')));
    assert.ok(fs.existsSync(path.join(dir, 'design-spec.docx')));
    assert.equal(fs.readFileSync(path.join(dir, 'design-spec.md'), 'utf8'), mdBefore, '设计规范 md 母版不被改写');
    assert.equal(mdBefore, md);
    const html = fs.readFileSync(path.join(dir, 'design-spec.html'), 'utf8');
    assert.ok(html.includes('设计规范') && html.includes('色彩规范') && html.includes('可访问性基线'));
    assert.ok(html.includes('1677FF') || html.includes('#1677FF'));
    assert.ok(!/<script\b/i.test(html));
    const docXml = readZip(fs.readFileSync(path.join(dir, 'design-spec.docx'))).get('word/document.xml').toString('utf8');
    assert.ok(docXml.includes('设计规范') && docXml.includes('色彩规范'));
    assert.ok(r.warnings.some(w => w.code === 'PDF_FAILED'));
    // checkup.json（mode spec）更新 files/exportFormats
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'checkup.json'), 'utf8'));
    assert.ok(after.options.exportFormats.includes('html') && after.options.exportFormats.includes('docx'));
    assert.ok(after.files.includes('design-spec.html') && after.files.includes('design-spec.docx'));
    assert.ok(tokens.color.palette.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renderPdf / exportFormats：参数缺失与直接调用不抛', async () => {
  const dir = tmpDir();
  try {
    const r1 = await renderPdf(path.join(dir, 'missing.html'), path.join(dir, 'out.pdf'), { shellBridge: false, chromePath: '/nonexistent' });
    assert.equal(r1.ok, false);
    assert.equal(typeof r1.error, 'string');
    assert.equal(r1.code, 'PDF_FAILED');
    // exportFormats 多格式：不传 model 也能写 html/docx（自动从空模型）
    const r2 = await exportFormats(dir, { formats: ['html', 'docx'], model: buildReportModel({}) });
    assert.equal(r2.files.html, 'report.html');
    assert.equal(r2.files.docx, 'report.docx');
    assert.ok(fs.existsSync(path.join(dir, 'report.docx')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

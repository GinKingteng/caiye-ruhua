// checkup/tests/unit/docx-write.test.mjs — 最小 .docx / ZIP 写入单测（T18，§7.3）
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { writeZip, readZip, crc32 } from '../../report/zip-write.mjs';
import { buildDocx } from '../../report/docx.mjs';
import { buildReportModel } from '../../report/model.mjs';
import { buildSpecDoc } from '../../tokens/build-spec.mjs';
import { extractDesignTokens } from '../../tokens/extract.mjs';
import { escXml } from '../../report/ooxml.mjs';

const XSS = '<script>alert("x")</script>';
const REQUIRED = ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/_rels/document.xml.rels', 'word/styles.xml'];

function sampleModel(opts = {}) {
  const checkup = {
    schema: 'caiye/checkup-report/1',
    tool: { name: '裁页入画', version: '2.0.0', rulesVersion: '2026.12.1' },
    input: { kind: 'html', fileName: '订单页.html', size: 1024 },
    generatedAt: '2026-12-19T00:10:00+08:00',
    elapsedMs: 2500,
    issues: [
      { id: 'i1', ruleId: 'ST-001', severity: 'high', category: 'ST', status: 'open', verify: 'rule', page: { id: 'home', name: '首页' }, title: `主色不统一 ${XSS}`, detail: '存在 3 种主色 <b>说明</b>', suggestion: '统一主色为 #1677FF', snippet: '<div class="a">snippet</div>' },
      { id: 'i2', ruleId: 'CT-002', severity: 'medium', category: 'CT', status: 'open', verify: 'llm', page: { id: 'home', name: '首页' }, title: '文案疑似占位', detail: 'Lorem ipsum', suggestion: '替换真实文案' },
      { id: 'i3', ruleId: 'VS-003', severity: 'low', category: 'VS', status: 'ignored', verify: 'rule', page: { id: 'list', name: '列表' }, title: '已忽略项', detail: '低对比度', suggestion: '' },
    ],
    specCompare: {
      clauses: 3, auto: 2, pass: 1, fail: 1, manual: 1, autoRate: 0.67,
      items: [
        { id: 's1', clauseId: 'C1', status: 'pass', specRef: { file: '规范.md', location: { section: '色彩' }, quote: '主色 #1677FF', expected: '#1677FF' } },
        { id: 's2', clauseId: 'C2', status: 'fail', severity: 'high', title: '主色不符', page: { id: 'home', name: '首页' }, specRef: { file: '规范.md', location: { section: '色彩', page: 2, paragraph: 5 }, quote: '主色统一 #1677FF', expected: '#1677FF', actual: '#1890FF' }, detail: '实际 #1890FF', suggestion: '改为 #1677FF' },
        { id: 's3', clauseId: 'C3', status: 'manual', manualReason: 'subjective', title: '视觉层次', specRef: { file: '规范.md', location: { section: '布局' }, quote: '层次清晰' } },
      ],
    },
    aiStatus: { semantic: 'executed', specParse: 'rule', specDraft: 'template' },
    aiMeta: { semantic: { model: 'deepseek-chat', promptVersion: 'p1', calls: 1 } },
    unexecutedRules: [{ ruleId: 'CT-03', reason: 'ai-disabled' }],
    parseReport: { warnings: [{ code: 'PS-01', message: '样式缺失' }], limits: [{ code: 'LIM-01', message: 'JS 渲染内容未捕获' }] },
  };
  return buildReportModel(checkup, opts);
}

test('crc32 与 writeZip/readZip 往返（中文名、store/deflate、Buffer/string）', () => {
  assert.equal(crc32(Buffer.from('hello')), 0x3610a686);
  assert.equal(crc32('中文'), crc32(Buffer.from('中文', 'utf8')));
  const big = '重复内容'.repeat(500);
  const buf = writeZip([
    { name: 'a.txt', data: 'hello', mtime: new Date(2026, 0, 2, 3, 4, 6) },
    { name: '目录/中文.txt', data: big },
    { name: 'bin.dat', data: Buffer.from([0, 1, 2, 255]) },
    { name: 'stored.txt', data: 'short', compress: false },
  ]);
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.readUInt32LE(0), 0x04034b50, '本地文件头签名');
  const files = readZip(buf);
  assert.equal(files.size, 4);
  assert.equal(files.get('a.txt').toString('utf8'), 'hello');
  assert.equal(files.get('目录/中文.txt').toString('utf8'), big);
  assert.deepEqual([...files.get('bin.dat')], [0, 1, 2, 255]);
  assert.equal(files.get('stored.txt').toString('utf8'), 'short');
  // 空 entries 与非法条目名
  assert.throws(() => writeZip([]));
  assert.throws(() => writeZip([{ name: '../evil', data: 'x' }]));
  assert.throws(() => writeZip([{ name: '/abs', data: 'x' }]));
});

test('buildDocx：合法 zip、必备条目、中文 document.xml', () => {
  const model = sampleModel();
  const buf = buildDocx(model);
  assert.ok(Buffer.isBuffer(buf));
  assert.ok(buf.length > 3000, 'docx 内容不应过小');
  assert.equal(buf[0], 0x50); assert.equal(buf[1], 0x4b); assert.equal(buf[2], 0x03); assert.equal(buf[3], 0x04);
  const files = readZip(buf);
  for (const name of REQUIRED) assert.ok(files.has(name), `缺少条目 ${name}`);
  assert.ok(files.has('docProps/core.xml') && files.has('docProps/app.xml'));
  // 每个 XML 都可解析为字符串并带 XML 声明
  for (const name of REQUIRED) assert.match(files.get(name).toString('utf8'), /^<\?xml/);
  const docXml = files.get('word/document.xml').toString('utf8');
  assert.ok(docXml.includes('<w:document'), 'document.xml 根元素');
  assert.ok(docXml.includes('<w:body>'));
  assert.ok(docXml.includes('一、概览') && docXml.includes('三、问题明细') && docXml.includes('四、规范比对'));
  assert.ok(docXml.includes('主色不统一'), '问题标题中文');
  assert.ok(docXml.includes('统一主色为 #1677FF'), '建议中文');
  assert.ok(docXml.includes('视觉层次'), '人工清单中文');
  assert.ok(docXml.includes('主色统一 #1677FF'), '规范原文');
  assert.ok(docXml.includes('#1890FF'), '实际值');
  assert.ok(docXml.includes('CT-03') && docXml.includes('AI 未开启'));
  assert.ok(docXml.includes('<w:tbl>'), '至少一个表格');
  assert.ok(/<w:tbl>[\s\S]*<w:tbl>/.test(docXml), '问题明细/三态统计表格');
  // 独立 zlib 校验：document.xml 是合法 deflate 流且 CRC 一致
  const xmlBuf = files.get('word/document.xml');
  const inflated = zlib.inflateRawSync ? documentXmlFromZip(buf) : null;
  assert.equal(inflated, xmlBuf.toString('utf8'));
  // Content_Types 声明 document 与 styles
  const ct = files.get('[Content_Types].xml').toString('utf8');
  assert.ok(ct.includes('wordprocessingml.document.main+xml'));
  assert.ok(ct.includes('wordprocessingml.styles+xml'));
  const rels = files.get('word/_rels/document.xml.rels').toString('utf8');
  assert.ok(rels.includes('styles.xml'));
  // XSS：XML 中转义，不出现原始 <script>
  assert.ok(!docXml.includes('<script>'));
  assert.ok(docXml.includes('&lt;script&gt;'), '脚本应 XML 转义');
  assert.ok(!/<b>说明<\/b>/.test(docXml));
});

/** 独立于 readZip 的最小解析：读中央目录 + inflateRawSync，返回 document.xml 文本 */
function documentXmlFromZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'EOCD 存在');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (name === 'word/document.xml') {
      const lNameLen = buf.readUInt16LE(localOff + 26), lExtraLen = buf.readUInt16LE(localOff + 28);
      const data = buf.slice(localOff + 30 + lNameLen + lExtraLen, localOff + 30 + lNameLen + lExtraLen + csize);
      return (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('未找到 word/document.xml');
}

test('buildDocx：空模型/最简模型不崩溃，返回合法 docx', () => {
  for (const m of [buildReportModel({}), buildReportModel(null), {}]) {
    const buf = buildDocx(m);
    const files = readZip(buf);
    for (const name of REQUIRED) assert.ok(files.has(name), `空模型缺少 ${name}`);
    assert.ok(files.get('word/document.xml').toString('utf8').includes('裁页入画'));
  }
});

test('buildDocx：规范文档模式（kind spec，13 章）', () => {
  const ir = {
    pages: [{
      id: 'home', name: '首页', width: 1440, height: 900,
      nodes: [
        { id: 'bg', type: 'background', x: 0, y: 0, w: 1440, h: 900, style: { fill: '#FFFFFF' } },
        { id: 'b1', type: 'button', text: '提交', x: 20, y: 20, w: 120, h: 40, style: { fill: '#1677FF', color: '#FFFFFF', fontSize: 14, fontFamily: 'PingFang SC', radius: 8 }, meta: { padding: '0 16px' } },
        { id: 'b2', type: 'button', text: '取消', x: 160, y: 20, w: 120, h: 40, style: { fill: '#1677FF', color: '#FFFFFF', fontSize: 14, fontFamily: 'PingFang SC', radius: 8 }, meta: { padding: '0 16px' } },
        { id: 't1', type: 'text', text: '说明文字', x: 20, y: 80, w: 200, h: 24, style: { color: '#1F2937', fontSize: 14, fontFamily: 'PingFang SC' } },
        { id: 't2', type: 'text', text: '说明文字二', x: 20, y: 110, w: 200, h: 24, style: { color: '#1F2937', fontSize: 14, fontFamily: 'PingFang SC' } },
        { id: 'card', type: 'card', text: '', x: 20, y: 150, w: 300, h: 120, style: { fill: '#FFFFFF', border: '1px solid #E5E7EB', radius: 12 }, meta: { padding: 16 } },
      ],
    }],
    project: { name: '订单管理', inputKind: 'html' },
  };
  const tokens = extractDesignTokens(ir, { generatedAt: '2026-12-19T00:10:00+08:00' });
  const specModel = buildSpecDoc({ tool: { name: '裁页入画', version: '2.0.0' } }, tokens);
  const buf = buildDocx(specModel);
  const files = readZip(buf);
  for (const name of REQUIRED) assert.ok(files.has(name));
  const docXml = files.get('word/document.xml').toString('utf8');
  assert.ok(docXml.includes('订单管理 设计规范'));
  assert.ok(docXml.includes('色彩规范') && docXml.includes('字体与字阶') && docXml.includes('间距与栅格'));
  assert.ok(docXml.includes('圆角 / 描边 / 阴影') && docXml.includes('组件规范') && docXml.includes('可访问性基线'));
  assert.ok(docXml.includes('设计决策与待人工确认项') && docXml.includes('附录：统计方法与覆盖页面'));
  assert.ok(docXml.includes('1677FF') || docXml.includes('#1677FF'));
});

test('escXml 转义 XML 特殊字符', () => {
  assert.equal(escXml(`<a & "b" 'c'>`), '&lt;a &amp; &quot;b&quot; &apos;c&apos;&gt;');
  assert.equal(escXml(null), '');
});

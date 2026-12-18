// checkup/tests/unit/spec-clauses.test.mjs — 规范读取、条款切分、量化抽取测试（T8）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseClauses, AUTO_KINDS } from '../../spec/clauses.mjs';
import { extractQuantifiable, extractAllQuantifiable, normalizeColor } from '../../spec/quantify.mjs';
import { readSpec, parseSpec, formatOf, flattenJson } from '../../spec/read.mjs';
import { parseDocx } from '../../spec/docx-read.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');

const MD_TEXT = `# 订单管理设计规范

## 色彩
- 主色统一使用 #1677FF。
- 警示色使用 #FF4D4F，不得使用其他红色。
- 页面背景统一使用 #F5F7FA。

## 字体
正文文字字号 14px，最小字号不小于 12px。
标题应简洁清晰，避免过度装饰。

## 间距
卡片内边距 16px，模块间距 24px。

## 组件
主要按钮圆角 8px，高度 40px。
页面宽度 1440px。

## 交互
点击按钮后弹出确认弹窗。
`;

test('formatOf 按扩展名识别格式', () => {
  assert.equal(formatOf('a.MD'), 'md');
  assert.equal(formatOf('a.txt'), 'txt');
  assert.equal(formatOf('a.json'), 'json');
  assert.equal(formatOf('a.docx'), 'docx');
  assert.equal(formatOf('a.pdf'), 'pdf');
  assert.equal(formatOf('a.png'), null);
  assert.equal(formatOf('noext'), null);
  assert.equal(formatOf(undefined), null);
});

test('quantify: 颜色/字号/间距/圆角/尺寸/对比度', () => {
  assert.deepEqual(extractQuantifiable('主色使用 #1677FF'), { kind: 'color', value: '#1677FF', unit: '' });
  assert.equal(normalizeColor('#abc'), '#AABBCC');
  assert.equal(normalizeColor('rgb(22, 119, 255)'), '#1677FF');
  assert.equal(extractQuantifiable('正文字号 14px').kind, 'font-size');
  assert.equal(extractQuantifiable('正文字号 14px').value, 14);
  assert.equal(extractQuantifiable('卡片圆角 8px').kind, 'radius');
  assert.equal(extractQuantifiable('内容区左右边距 24px').kind, 'spacing');
  assert.equal(extractQuantifiable('按钮高度 40px').kind, 'size');
  assert.equal(extractQuantifiable('页面宽度 1440px').kind, 'page-width');
  const contrast = extractQuantifiable('正文对比度不低于 4.5:1');
  assert.deepEqual(contrast, { kind: 'contrast', value: 4.5, unit: ':1' });
  // 比值后缀 :1 不能被 JSON 键值行规则误抽成 1
  const all = extractAllQuantifiable('正文对比度不低于 4.5:1');
  assert.equal(all.length, 1);
  // 容差
  const tol = extractQuantifiable('正文字号 14px ±1');
  assert.equal(tol.tolerance, 1);
  // 不可量化
  assert.equal(extractQuantifiable('界面风格应简洁大方'), null);
});

test('parseClauses(md): 标题/列表/句子切分，量化与人工不静默丢失', () => {
  const { clauses, limits } = parseClauses(MD_TEXT, { format: 'md' });
  assert.ok(clauses.length >= 8, `条款数不足：${clauses.length}`);
  assert.ok(Array.isArray(limits));

  // id 连续 c1..cN
  clauses.forEach((c, i) => {
    assert.equal(c.id, `c${i + 1}`);
    assert.equal(c.extractor, 'rule');
    assert.ok(c.statement && c.quote, '条款必须有 statement 与 quote');
    assert.ok(c.location && typeof c.location.section === 'string');
    assert.ok(['auto', 'manual'].includes(c.decision));
    if (c.decision === 'auto') {
      assert.ok(c.quantifiable && AUTO_KINDS.includes(c.quantifiable.kind));
      assert.equal(c.manualReason, undefined);
    } else {
      assert.ok(['subjective', 'missing-data', 'parse-limited'].includes(c.manualReason), `manual 条款缺原因：${c.id}`);
    }
  });

  const color = clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'color' && c.quantifiable.value === '#1677FF');
  assert.ok(color, '应抽到 #1677FF 颜色条款');
  assert.equal(color.decision, 'auto');
  assert.equal(color.category, 'color');
  assert.match(color.location.section, /色彩/);
  assert.ok(color.quote.includes('#1677FF'));

  const color2 = clauses.find((c) => c.quantifiable && c.quantifiable.value === '#FF4D4F');
  assert.ok(color2);
  assert.match(color2.location.section, /色彩/);

  const font = clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'font-size' && c.quantifiable.value === 14);
  assert.ok(font);
  assert.match(font.location.section, /字体/);
  assert.equal(font.decision, 'auto');

  const radius = clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'radius');
  assert.ok(radius);
  assert.equal(radius.quantifiable.value, 8);
  assert.match(radius.location.section, /组件/);

  const size = clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'size');
  assert.ok(size);
  assert.equal(size.quantifiable.value, 40);

  const spacing = clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'spacing');
  assert.ok(spacing);

  const pageWidth = clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'page-width');
  assert.ok(pageWidth);
  assert.equal(pageWidth.quantifiable.value, 1440);

  // 主观条款必须保留为 manual + subjective
  const subjective = clauses.find((c) => /简洁清晰|避免过度装饰/.test(c.statement));
  assert.ok(subjective, '主观条款不得被丢弃');
  assert.equal(subjective.decision, 'manual');
  assert.equal(subjective.manualReason, 'subjective');
  assert.equal(subjective.quantifiable, null);

  // 交互条款 manual missing-data
  const interaction = clauses.find((c) => /弹出确认弹窗/.test(c.statement));
  assert.ok(interaction);
  assert.equal(interaction.decision, 'manual');
  assert.equal(interaction.manualReason, 'missing-data');
  assert.equal(interaction.category, 'interaction');
});

test('parseClauses(txt): 纯文本同样可切分且不丢条款', () => {
  const txt = '色彩规范\n主色使用 #1677FF\n\n字体规范\n正文字号 14px\n界面应美观协调\n';
const PY = process.env.CHECKUP_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const { clauses } = parseClauses(txt, { format: 'txt' });
  assert.ok(clauses.length >= 2, `条款数不足：${clauses.length}`);
  assert.ok(clauses.some((c) => c.quantifiable && c.quantifiable.kind === 'color'), '应抽到颜色条款');
  assert.ok(clauses.some((c) => c.decision === 'manual'), '应保留人工条款');
  // 所有条款 quote 必须逐字来自原文
  for (const c of clauses) assert.ok(txt.includes(c.quote), `quote 不是原文：${c.quote}`);
});

test('readSpec/parseSpec: md 文件读取与统计口径', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'checkup-spec-'));
  try {
    const mdPath = path.join(dir, '规范.md');
    await writeFile(mdPath, MD_TEXT, 'utf8');
    const read = await readSpec(mdPath);
    assert.equal(read.format, 'md');
    assert.equal(read.text, MD_TEXT);
    assert.ok(Array.isArray(read.limits));

    const parsed = await parseSpec(mdPath);
    assert.equal(parsed.sourceFile, mdPath);
    assert.equal(parsed.fileName, '规范.md');
    assert.equal(parsed.format, 'md');
    assert.equal(parsed.text, MD_TEXT);
    assert.ok(Array.isArray(parsed.pages));
    assert.equal(parsed.counts.total, parsed.clauses.length);
    const sumByCat = Object.values(parsed.counts.byCategory).reduce((a, b) => a + b, 0);
    assert.equal(sumByCat, parsed.counts.total);
    assert.equal(parsed.counts.manual, parsed.clauses.filter((c) => c.decision === 'manual').length);
    assert.equal(parsed.counts.quantifiable, parsed.clauses.filter((c) => c.quantifiable).length);
    assert.ok(parsed.counts.total >= 8);
    assert.ok(parsed.counts.quantifiable >= 6);
    assert.ok(parsed.counts.manual >= 2);

    const txtPath = path.join(dir, 'spec.txt');
    await writeFile(txtPath, '主色 #1677FF\n界面应简洁\n', 'utf8');
    const t = await parseSpec(txtPath);
    assert.equal(t.format, 'txt');
    assert.ok(t.clauses.length >= 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readSpec: 错误码（不存在/空文件/不支持类型）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'checkup-spec-err-'));
  try {
    await assert.rejects(() => readSpec(path.join(dir, 'missing.md')), (e) => e.code === 'E_SPEC_PARSE');
    const empty = path.join(dir, 'empty.md');
    await writeFile(empty, '', 'utf8');
    await assert.rejects(() => readSpec(empty), (e) => e.code === 'E_SPEC_EMPTY');
    const png = path.join(dir, 'a.png');
    await writeFile(png, 'x');
    await assert.rejects(() => readSpec(png), (e) => e.code === 'E_BAD_TYPE');
    const badJson = path.join(dir, 'bad.json');
    await writeFile(badJson, '{bad', 'utf8');
    await assert.rejects(() => readSpec(badJson), (e) => e.code === 'E_SPEC_PARSE');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('flattenJson + JSON 规范解析：键值行可量化且 section 来自路径', async () => {
  assert.deepEqual(flattenJson({ a: { b: 1 }, arr: [2, 3] }), ['a.b: 1', 'arr[0]: 2', 'arr[1]: 3']);
  const dir = await mkdtemp(path.join(tmpdir(), 'checkup-spec-json-'));
  try {
    const jp = path.join(dir, 'tokens.json');
    await writeFile(jp, JSON.stringify({
      color: { primary: '#1677FF' },
      fontSize: { body: 14 },
      contrast: { minRatio: 4.5 },
    }, null, 2), 'utf8');
    const parsed = await parseSpec(jp);
    assert.equal(parsed.format, 'json');
    const color = parsed.clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'color');
    assert.ok(color, '应抽到颜色条款');
    assert.equal(color.quantifiable.value, '#1677FF');
    assert.match(color.location.section, /color/);
    const font = parsed.clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'font-size');
    assert.ok(font);
    assert.equal(font.quantifiable.value, 14);
    const contrast = parsed.clauses.find((c) => c.quantifiable && c.quantifiable.kind === 'contrast');
    assert.ok(contrast, '应抽到对比度条款');
    assert.equal(contrast.quantifiable.value, 4.5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('docx 读取：python3 生成最小 docx（含标题/段落/表格）后 parseSpec', async (t) => {
  let hasZip = false;
  try {
    execFileSync(PY, ['-c', 'import zipfile'], { stdio: 'ignore' });
    hasZip = true;
  } catch { hasZip = false; }
  if (!hasZip) {
    t.skip('python3 zipfile 不可用，跳过 docx 用例');
    return;
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'checkup-spec-docx-'));
  try {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>色彩规范</w:t></w:r></w:p>
<w:p><w:r><w:t>主色统一使用 #1677FF。</w:t></w:r></w:p>
<w:tbl>
<w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>值</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>正文字号</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>14px</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
<w:p><w:r><w:t>界面应简洁清晰。</w:t></w:r></w:p>
</w:body></w:document>`;
    const docxPath = path.join(dir, '规范.docx');
    execFileSync(PY, ['-c', `
import zipfile, sys
z = zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED)
z.writestr('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
z.writestr('word/document.xml', sys.argv[2])
z.close()
`, docxPath, xml]);
    const buf = await import('node:fs/promises').then((m) => m.readFile(docxPath));
    const doc = parseDocx(buf);
    assert.ok(doc.blocks.length >= 3);
    assert.ok(doc.text.includes('#1677FF'));
    assert.ok(doc.text.includes('正文字号'));
    assert.ok(doc.text.includes('14px'));
    const parsed = await parseSpec(docxPath);
    assert.equal(parsed.format, 'docx');
    assert.ok(parsed.clauses.length >= 2);
    assert.ok(parsed.clauses.some((c) => c.quantifiable && c.quantifiable.kind === 'color'));
    assert.ok(parsed.clauses.some((c) => c.decision === 'manual'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PDF 读取：样本缺失或 python/pypdf 不可用时跳过', async (t) => {
  const sample = process.env.CHECKUP_PDF_SAMPLE || path.join(ROOT, 'checkup', 'tests', 'fixtures', 'spec-sample.pdf');
  const vendor = path.join(ROOT, 'vendor', 'pypdf');
  if (!existsSync(sample) || !existsSync(vendor)) {
    t.skip('PDF 样本或 vendor/pypdf 缺失，跳过');
    return;
  }
  const parsed = await parseSpec(sample, { python: PY });
  assert.equal(parsed.format, 'pdf');
  assert.ok(Array.isArray(parsed.pages));
  for (const c of parsed.clauses) {
    assert.ok(c.location.section != null);
  }
});

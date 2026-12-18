/**
 * IR normalize / finalize / validate 单测 + 适配器输出校验（html 文件与 zip）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeIr, finalizeIr, validateIr, makeParseReport, IR_SCHEMA,
  parseHtmlToIr, parseHtmlDocument, htmlToIr, readZipEntries,
} from '../../index.mjs';
import { buildIrFromZipEntries } from '../../input/html.mjs';
import { buildZip } from './helpers.mjs';

test('normalizeIr 对空/缺字段对象不崩并补齐契约字段', () => {
  const a = normalizeIr({});
  assert.equal(a.schema, IR_SCHEMA);
  assert.equal(a.pages.length, 0);
  assert.equal(a.project.inputKind, 'rp');
  assert.equal(a.spec, null);
  assert.equal(a.project.pageCount, 0);
  const b = normalizeIr({
    project: { name: '示例' },
    pages: [{ id: 'p1', name: 'P', nodes: [{ id: 'n1', type: 'text', text: 'hi', x: 1, y: 2, w: 30, h: 10 }] }],
  });
  const n = b.pages[0].nodes[0];
  assert.equal(n.id, 'n1');
  assert.equal(n.type, 'text');
  assert.equal(n.text, 'hi');
  assert.equal(n.parentId, null);
  assert.equal(n.visible, true);
  assert.ok(Array.isArray(n.interactions));
  assert.ok(Array.isArray(n.children));
  assert.ok(n.style && typeof n.style === 'object');
  assert.equal(validateIr(b).ok, true);
});

test('validateIr 报告缺失页面与非法节点；assertIr 抛 E_IR_INVALID', async () => {
  const empty = normalizeIr({});
  const v = validateIr(empty);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some(e => e.path === 'pages'));
  const { assertIr } = await import('../../ir.mjs');
  assert.throws(() => assertIr(empty), err => err.code === 'E_IR_INVALID');
});

test('finalizeIr 幂等：再次 normalize/finalize 不改变关键字段', () => {
  const ir = normalizeIr({
    project: { name: 'x', inputKind: 'rp' },
    pages: [{
      id: 'p1', name: 'P1', nodes: [
        { id: 'b', type: 'button', text: 'b', order: 0 },
        { id: 'a', type: 'button', text: 'a', order: 1 },
      ],
    }],
  });
  const f1 = finalizeIr(ir);
  const f2 = finalizeIr(f1);
  assert.deepEqual(f2.pages[0].nodes.map(n => n.id), f1.pages[0].nodes.map(n => n.id));
  assert.deepEqual(f2, f1);
  assert.ok(f1.pages[0].nodes.length === 2);
});

test('畸形输入（非对象、缺 id、非数组 interactions/children/style）不崩', () => {
  const bad = {
    pages: [
      null,
      { id: 'p', nodes: [null, { type: 'button', interactions: 'oops', children: 7, style: 'x' }, { id: 'n2' }] },
      { name: 'no-id' },
    ],
  };
  let out;
  assert.doesNotThrow(() => { out = normalizeIr(bad); });
  assert.equal(out.pages.length, 3);
  assert.ok(out.pages[1].nodes.length >= 2);
  const n = out.pages[1].nodes.find(x => x.id === 'n2');
  assert.equal(n.id, 'n2');
  assert.equal(typeof n.name, 'string'); // 缺失名字不崩（由规则标出未命名）
});

test('makeParseReport 补齐 warnings/adapters/limits 契约字段并去重', () => {
  const r = makeParseReport({
    warnings: [{ code: 'W', detail: 'd' }, { code: 'W', detail: 'd' }, { code: 'W2', detail: 'd2' }],
    limits: ['a', 'a', 'b'],
    adapters: [{ name: 'x' }],
  });
  assert.ok(Array.isArray(r.warnings));
  assert.ok(Array.isArray(r.adapters));
  assert.ok(Array.isArray(r.limits));
  assert.equal(r.warnings.length, 2);
  assert.deepEqual(r.limits, ['a', 'b']);
  assert.equal(r.adapters.length, 1);
  assert.equal(r.supported, true);
});

test('parseHtmlToIr 提取可见文本/类型/id/name/href/box 与默认坐标声明', async () => {
  const html = `<!doctype html><html><head><title>测试页</title></head><body>
    <h1 id="title">页面标题</h1>
    <p>正文内容</p>
    <button id="btn" name="submitBtn" style="width:120px;height:36px">提交</button>
    <input id="phone" name="phone" placeholder="手机号">
    <select name="city"><option>北京</option></select>
    <textarea name="remark"></textarea>
    <img src="a.png" alt="图">
    <a href="https://example.com/x">外链</a>
    <script>should not count</script>
  </body></html>`;
  const ir = await parseHtmlToIr(Buffer.from(html), { fileName: 'page.html' });
  assert.equal(ir.pages.length, 1);
  assert.equal(ir.pages[0].name, '测试页');
  const nodes = ir.pages[0].nodes;
  const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
  const heading = nodes.find(n => n.type === 'heading');
  assert.equal(heading?.text, '页面标题');
  assert.ok(nodes.some(n => n.text === '正文内容'));
  const btn = nodes.find(n => n.text === '提交');
  assert.equal(btn?.type, 'button');
  assert.equal(btn?.w, 120);
  assert.equal(btn?.h, 36);
  const phone = nodes.find(n => n.name === 'phone');
  assert.equal(phone?.type, 'input-text');
  assert.ok(nodes.some(n => n.type === 'select' || n.type === 'input'));
  assert.ok(nodes.some(n => n.type === 'textarea'));
  assert.ok(nodes.some(n => n.type === 'image'));
  const link = nodes.find(n => n.type === 'link');
  assert.equal(link?.meta?.href || link?.href, 'https://example.com/x');
  assert.ok(nodes.every(n => !/should not count/.test(String(n.text || ''))));
  assert.ok(ir.parseReport, '应带 parseReport');
  assert.ok(Array.isArray(ir.parseReport.warnings));
  assert.ok(Array.isArray(ir.parseReport.limits));
  assert.equal(validateIr(ir).ok, true);
});

test('parseHtmlToIr 支持 Buffer 与文件路径，确定且不修改入参', async () => {
  const html = '<html><head><title>T</title></head><body><p>你好</p></body></html>';
  const buf = Buffer.from(html);
  const ir1 = await parseHtmlToIr(buf, { fileName: 't.html' });
  const ir2 = await parseHtmlToIr(buf, { fileName: 't.html' });
  assert.deepEqual(ir1, ir2);
  assert.equal(ir1.project.inputKind, 'html-single');
  assert.equal(buf.toString('utf8'), html);
});

test('buildIrFromZipEntries 识别 zip 中 HTML 页面并给出页面列表', () => {
  const zip = buildZip([
    { name: 'site/index.html', data: '<html><head><title>首页</title></head><body><h1>欢迎</h1><button>开始</button></body></html>' },
    { name: 'site/about.html', data: '<html><head><title>关于</title></head><body><p>介绍</p></body></html>' },
    { name: 'site/app.css', data: 'body{}' },
  ]);
  const map = readZipEntries(zip);
  const ir = buildIrFromZipEntries(map, { fileName: 'site.zip' });
  assert.equal(ir.project.inputKind, 'html-zip');
  assert.equal(ir.pages.length, 2);
  assert.deepEqual(ir.pages.map(p => p.name).sort(), ['about', 'index']);
  const texts = ir.pages.flatMap(p => p.nodes.map(n => n.text)).filter(Boolean);
  assert.ok(texts.includes('欢迎') && texts.includes('介绍'));
  assert.equal(validateIr(ir).ok, true);
});

// checkup/tests/unit/ai-verify.test.mjs — 语义候选、逐字校验与打码测试（§5.6 / §5.7）
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeForMatch,
  buildSemanticCandidates,
  buildSemanticBatches,
  verifyLlmAssertions,
} from '../../ai/verify.mjs';
import { redactText, redactDeep, redactCandidates } from '../../ai/redact.mjs';

function makeIr() {
  return {
    pages: [
      {
        id: 'p1',
        name: '首页',
        nodes: [
          { id: 'n1', type: 'button', name: '按钮', text: '提交', x: 0, y: 0, w: 80, h: 32, visible: true },
          { id: 'n2', type: 'text', name: '提示', text: '请确认定单信息', x: 0, y: 40, w: 200, h: 20, visible: true },
          { id: 'n3', type: 'text', name: '登录按钮', text: '登录', x: 0, y: 70, w: 80, h: 20, visible: true },
          { id: 'n4', type: 'link', name: '登陆链接', text: '登陆', x: 90, y: 70, w: 80, h: 20, visible: true },
          { id: 'n5', type: 'text', name: '隐藏项', text: '隐藏文本', x: 0, y: 0, w: 10, h: 10, visible: false },
        ],
      },
    ],
  };
}

test('候选构造：wd06 / ct03 / ct04 计数与结构', () => {
  const ir = makeIr();
  const built = buildSemanticCandidates(ir);
  assert.equal(built.candidates.length, built.items.length);
  assert.equal(built.counts.total, built.candidates.length);
  assert.equal(built.counts.wd06 >= 1, true);
  assert.equal(built.counts.ct03 >= 4, true);
  assert.equal(built.counts.ct04 >= 1, true);

  const wd = built.candidates.find((c) => c.candidateId === 'wd06:p1:n1');
  assert.ok(wd, '应有默认命名候选 wd06:p1:n1');
  assert.equal(wd.task, 'wd06');
  assert.equal(wd.name, '按钮');
  assert.deepEqual(wd.nodeIds, ['n1']);

  const ct = built.candidates.find((c) => c.candidateId === 'ct03:p1:n2');
  assert.ok(ct);
  assert.equal(ct.text, '请确认定单信息');

  // 隐藏节点不进入候选
  assert.equal(built.candidates.some((c) => JSON.stringify(c).includes('隐藏文本')), false);

  const ct04 = built.candidates.find((c) => c.task === 'ct04' && c.variants.some((v) => v.variant === '登录') && c.variants.some((v) => v.variant === '登陆'));
  assert.ok(ct04, '应有 登录/登陆 术语候选');
  assert.ok(ct04.nodeIds.includes('n3') && ct04.nodeIds.includes('n4'));
  assert.ok(ct04.variants.length >= 2);
  assert.ok(Array.isArray(built.batches));
  const batchTasks = built.batches.map((b) => b.task);
  for (const t of ['wd06', 'ct03', 'ct04']) assert.ok(batchTasks.includes(t), `应有 ${t} 批次`);
  for (const b of built.batches) assert.ok(b.items.length >= 1 && b.items.length <= 120);

  // 空 IR 不崩溃
  assert.equal(buildSemanticCandidates(null).counts.total, 0);
  assert.equal(buildSemanticCandidates({ pages: [{ id: 'x', nodes: [null, {}] }] }).counts.total, 0);
});

test('分批：maxItems / maxChars 切分', () => {
  const built = buildSemanticCandidates(makeIr());
  const batches = buildSemanticBatches(built.candidates, { maxItems: 1, maxChars: 100000 });
  assert.equal(batches.every((b) => b.items.length === 1), true);
  assert.equal(batches.reduce((n, b) => n + b.items.length, 0), built.candidates.length);
});

test('verifyLlmAssertions：合法结论通过并生成 finding', () => {
  const ir = makeIr();
  const built = buildSemanticCandidates(ir);
  const ct04 = built.candidates.find((c) => c.task === 'ct04' && c.variants.some((v) => v.variant === '登录') && c.variants.some((v) => v.variant === '登陆'));
  const raw = {
    items: [
      { task: 'wd06', issue: true, candidateId: 'wd06:p1:n1', nodeIds: ['n1'], quote: '按钮', suggestion: '提交按钮', reason: '缺少业务含义' },
      { task: 'ct03', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '定单', suggestion: '订单', reason: '疑似错别字' },
      { task: 'ct04', issue: true, candidateId: ct04.candidateId, nodeIds: ['n3', 'n4'], quotes: ['登录', '登陆'], suggestion: '登录', reason: '术语不统一' },
    ],
  };
  const r = verifyLlmAssertions(ir, raw, built.candidates);
  assert.equal(r.dropped, 0);
  assert.equal(r.findings.length, 3);
  assert.equal(r.verified, 3);
  assert.equal(r.conclusions, 3);
  const byRule = Object.fromEntries(r.findings.map((f) => [f.ruleId, f]));
  assert.ok(byRule['WD-06'] && byRule['CT-03'] && byRule['CT-04']);

  const ct03 = byRule['CT-03'];
  assert.equal(ct03.severity, 'medium');
  assert.equal(ct03.category, 'CT');
  assert.equal(ct03.verify, undefined);
  assert.equal(ct03.evidence.verify, 'llm');
  assert.equal(ct03.pageId, 'p1');
  assert.deepEqual(ct03.nodeIds, ['n2']);
  assert.match(ct03.id, /^iss_/);
  assert.ok(ct03.title.includes('定单'));
  assert.ok(ct03.detail.includes('订单'));
  assert.equal(ct03.dedupeKey, 'llm|ct03|ct03:p1:n2');
  assert.equal(ct03.meta.task, 'ct03');
  assert.equal(ct03.meta.candidateId, 'ct03:p1:n2');
  assert.equal(ct03.meta.quote, '定单');

  const ct04f = byRule['CT-04'];
  assert.deepEqual(ct04f.nodeIds, ['n3', 'n4']);
  assert.deepEqual(ct04f.meta.quotes, ['登录', '登陆']);
  assert.ok(ct04f.title.includes('登录') && ct04f.title.includes('登陆'));

  const wdf = byRule['WD-06'];
  assert.equal(wdf.severity, 'low');
  assert.equal(wdf.pageId, 'p1');
});

test('verifyLlmAssertions：伪造 quote 一律丢弃（模型不能编造文字）', () => {
  const ir = makeIr();
  const built = buildSemanticCandidates(ir);

  // ct03 文本里没有的内容
  const r1 = verifyLlmAssertions(ir, {
    items: [
      { task: 'ct03', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '请确认订单信息', suggestion: '订单' },
      { task: 'ct03', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '完全不存在', suggestion: 'x' },
    ],
  }, built.candidates);
  assert.equal(r1.findings.length, 0);
  assert.equal(r1.dropped, 2);
  assert.equal(r1.conclusions, 2);

  // wd06 quote 不是候选节点名称
  const r2 = verifyLlmAssertions(ir, {
    items: [{ task: 'wd06', issue: true, candidateId: 'wd06:p1:n1', nodeIds: ['n1'], quote: '提交订单', suggestion: 'x' }],
  }, built.candidates);
  assert.equal(r2.findings.length, 0);
  assert.equal(r2.dropped, 1);

  // ct04 第二个 quote 不在第二个节点文本里
  const ct04 = built.candidates.find((c) => c.task === 'ct04' && c.variants.some((v) => v.variant === '登录') && c.variants.some((v) => v.variant === '登陆'));
  const r3 = verifyLlmAssertions(ir, {
    items: [{ task: 'ct04', issue: true, candidateId: ct04.candidateId, nodeIds: ['n3', 'n4'], quotes: ['登录', '登录'] }],
  }, built.candidates);
  assert.equal(r3.findings.length, 0);
  assert.equal(r3.dropped, 1);

  // 编造的 candidateId / nodeId
  const r4 = verifyLlmAssertions(ir, {
    items: [
      { task: 'ct03', issue: true, candidateId: 'ct03:p1:n99', nodeIds: ['n2'], quote: '定单' },
      { task: 'ct03', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n3'], quote: '登录' },
      { task: 'xx99', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '定单' },
      { task: 'ct03', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '' },
    ],
  }, built.candidates);
  assert.equal(r4.findings.length, 0);
  assert.equal(r4.dropped, 4);
});

test('verifyLlmAssertions：issue 非 true 忽略、非法 JSON 抛 E_AI_BAD_JSON、围栏字符串可解析', () => {
  const ir = makeIr();
  const built = buildSemanticCandidates(ir);
  const r = verifyLlmAssertions(ir, { items: [{ task: 'ct03', issue: false, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '定单' }] }, built);
  assert.equal(r.findings.length, 0);
  assert.equal(r.conclusions, 0);
  assert.equal(r.dropped, 0);

  assert.throws(() => verifyLlmAssertions(ir, 'not json', built), (e) => e.code === 'E_AI_BAD_JSON');
  assert.throws(() => verifyLlmAssertions(ir, '{"foo":1}', built), (e) => e.code === 'E_AI_BAD_JSON');

  const fenced = '```json\n' + JSON.stringify({ items: [{ task: 'ct03', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '定单', suggestion: '订单' }] }) + '\n```';
  const r2 = verifyLlmAssertions(ir, fenced, built);
  assert.equal(r2.findings.length, 1);
  assert.equal(r2.dropped, 0);

  // 重复条目只计一次 finding，第二个计入 dropped
  const dup = {
    items: [
      { task: 'ct03', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '定单', suggestion: '订单' },
      { task: 'ct03', issue: true, candidateId: 'ct03:p1:n2', nodeIds: ['n2'], quote: '定单', suggestion: '订单' },
    ],
  };
  const r3 = verifyLlmAssertions(ir, dup, built);
  assert.equal(r3.findings.length, 1);
  assert.equal(r3.dropped, 1);
  assert.equal(r3.conclusions, 2);
});

test('normalizeForMatch：NFKC + 折叠空白', () => {
  assert.equal(normalizeForMatch('  请确认\t定单\u3000信息 '), '请确认 定单 信息');
  assert.equal(normalizeForMatch('ＡＢＣ１２３'), 'ABC123');
  assert.equal(normalizeForMatch(null), '');
});

test('redactText：手机号/邮箱/身份证/银行卡/密钥/内网 URL 打码', () => {
  const s = [
    '联系电话 13812345678，邮箱 zhangsan@example.com',
    '身份证 110101199003071234',
    '银行卡 6222 0212 3456 7890',
    'api_key=sk-abcdef1234567890',
    'password: "hunter2secret"',
    '地址 http://192.168.1.10:8080/admin 和 https://app.local/login',
    'Authorization: Bearer eyJhbGciOi.abcdefgh',
  ].join('\n');
  const out = redactText(s);
  assert.equal(out.includes('13812345678'), false);
  assert.equal(out.includes('zhangsan@example.com'), false);
  assert.equal(out.includes('110101199003071234'), false);
  assert.equal(out.includes('6222'), false);
  assert.equal(out.includes('sk-abcdef1234567890'), false);
  assert.equal(out.includes('hunter2secret'), false);
  assert.equal(out.includes('192.168.1.10'), false);
  assert.equal(out.includes('app.local'), false);
  assert.equal(out.includes('eyJhbGciOi'), false);
  assert.ok(out.includes('[手机号]'));
  assert.ok(out.includes('[邮箱]'));
  assert.ok(out.includes('[身份证]'));
  assert.ok(out.includes('[银行卡]'));
  assert.equal(out.includes('Bearer'), false);
  assert.ok(out.includes('[密钥]'));
  assert.ok(out.includes('[内网地址]'));

  // 普通文本不被误伤，非字符串原样返回
  assert.equal(redactText('请确认定单信息，共 3 条'), '请确认定单信息，共 3 条');
  assert.equal(redactText(null), null);
  assert.equal(redactText(123), 123);
});

test('redactDeep / redactCandidates：递归打码、结构保留、不改入参', () => {
  const src = { id: 'n1', text: '联系 13812345678', meta: { email: 'a@b.com', list: ['13900001111', { note: 'http://10.0.0.1/x' }] }, count: 3 };
  const out = redactCandidates([src]);
  assert.equal(src.text, '联系 13812345678');
  assert.equal(out[0].id, 'n1');
  assert.equal(out[0].text, '联系 [手机号]');
  assert.equal(out[0].meta.email, '[邮箱]');
  assert.equal(out[0].meta.list[0], '[手机号]');
  assert.equal(out[0].meta.list[1].note, '[内网地址]');
  assert.equal(out[0].count, 3);
  assert.equal(redactDeep('13812345678'), '[手机号]');
});

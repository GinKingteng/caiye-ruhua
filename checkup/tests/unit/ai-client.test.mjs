// checkup/tests/unit/ai-client.test.mjs — AI 调用封装、语义执行器与提示词白名单测试（§5.6）
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import {
  callSemantic,
  callAi,
  createAiClient,
  errorMessage,
  isCanceledNow,
  throwIfCanceled,
} from '../../ai/client.mjs';
import { runSemanticCheck } from '../../ai/semantic.mjs';
import {
  AI_TASKS,
  promptPathFor,
  readPromptVersion,
  promptVersionFromText,
  normalizeAiOptions,
  modelNameOf,
  taskConfig,
} from '../../ai/config.mjs';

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
        ],
      },
    ],
  };
}

test('callSemantic：注入 ask 的调用约定与缺 ask 报错', async () => {
  const seen = [];
  const ask = async (cfg, promptPath, payload, opts) => {
    seen.push({ cfg, promptPath, payload, opts });
    return { items: [] };
  };
  const cfg = { model: 'deepseek-chat' };
  const res = await callSemantic({ ask, cfg, promptPath: '/tmp/p.md', batch: { task: 'ct03', items: [] }, jobId: 'job1', label: '语义检查（疑似错别字）' });
  assert.deepEqual(res, { items: [] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cfg, cfg);
  assert.equal(seen[0].promptPath, '/tmp/p.md');
  assert.equal(seen[0].payload, JSON.stringify({ task: 'ct03', items: [] }));
  assert.deepEqual(seen[0].opts, { temperature: 0.1, maxTokens: 2000, jobId: 'job1', label: '语义检查（疑似错别字）' });

  // batch 为字符串时直接透传
  await callAi({ ask, cfg, promptPath: '/tmp/p.md', batch: 'raw-text', temperature: 0.2, maxTokens: 3000 });
  assert.equal(seen[1].payload, 'raw-text');
  assert.equal(seen[1].opts.temperature, 0.2);
  assert.equal(seen[1].opts.maxTokens, 3000);

  await assert.rejects(() => callSemantic({ ask: null, cfg, promptPath: 'x', batch: 'y' }), (e) => e.code === 'E_AI_FAILED');
});

test('createAiClient：调用上限、truncated、剩余次数与取消', async () => {
  let n = 0;
  const ask = async () => { n += 1; return { items: [] }; };
  const client = createAiClient({ ask, cfg: {}, promptPath: '/tmp/p.md', maxCalls: 2 });
  assert.equal(client.canCall(), true);
  assert.equal(client.remaining(), 2);
  await client.call('a');
  await client.call('b');
  assert.equal(client.calls, 2);
  assert.equal(client.remaining(), 0);
  assert.equal(client.truncated, false);
  const skipped = await client.call('c');
  assert.deepEqual(skipped, { skipped: true });
  assert.equal(client.truncated, true);
  assert.equal(n, 2, '超限后绝不调用 ask');

  // 取消检查
  let canceled = false;
  const ask2 = async () => ({ items: [] });
  const c2 = createAiClient({ ask: ask2, cfg: {}, promptPath: '/tmp/p.md', isCanceled: () => canceled });
  await c2.call('a');
  canceled = true;
  await assert.rejects(() => c2.call('b'), (e) => e.code === 'E_CANCELED');
  assert.equal(c2.calls, 1, '取消时不计数');
  assert.equal(isCanceledNow(() => true), true);
  assert.equal(isCanceledNow(null), false);
  assert.throws(() => throwIfCanceled(() => true), (e) => e.code === 'E_CANCELED');
  assert.equal(errorMessage(new Error('boom')), 'boom');
  assert.equal(errorMessage('str'), 'str');
  assert.equal(errorMessage(null), '未知错误');
});

test('runSemanticCheck：成功执行、逐字校验并返回 aiMeta', async () => {
  const ir = makeIr();
  let calls = 0;
  const prompts = [];
  const ask = async (cfg, promptPath, payload) => {
    calls += 1;
    prompts.push(promptPath);
    const batch = JSON.parse(payload);
    if (batch.task === 'wd06') {
      const c = batch.items[0];
      return { items: [{ task: 'wd06', issue: true, candidateId: c.candidateId, nodeIds: c.nodeIds, quote: c.name, suggestion: '提交按钮' }] };
    }
    if (batch.task === 'ct03') {
      const c = batch.items.find((x) => x.nodeId === 'n2');
      return { items: [{ task: 'ct03', issue: true, candidateId: c.candidateId, nodeIds: c.nodeIds, quote: '定单', suggestion: '订单', reason: '疑似错别字' }] };
    }
    if (batch.task === 'ct04') {
      const c = batch.items.find((x) => x.variants.some((v) => v.variant === '登录') && x.variants.some((v) => v.variant === '登陆'));
      return { items: [{ task: 'ct04', issue: true, candidateId: c.candidateId, nodeIds: ['n3', 'n4'], quotes: ['登录', '登陆'], suggestion: '登录' }] };
    }
    return { items: [] };
  };
  const r = await runSemanticCheck({ ir, ask, cfg: { model: 'deepseek-chat' }, jobId: 'j1' });
  assert.equal(r.aiStatus, 'executed');
  assert.equal(r.reason, undefined);
  assert.equal(r.aiMeta.calls, 3);
  assert.equal(r.aiMeta.model, 'deepseek-chat');
  assert.equal(r.aiMeta.promptVersion, AI_TASKS.semantic.promptVersion);
  assert.equal(r.aiMeta.verified, r.findings.length);
  assert.equal(r.findings.length >= 2, true);
  assert.ok(r.findings.some((f) => f.ruleId === 'CT-03'));
  assert.equal(calls, 3);
  assert.ok(prompts.every((p) => p.endsWith('checkup-semantic.md')));
  assert.equal(r.aiMeta.verified, r.findings.length);
});

test('runSemanticCheck：模型伪造 quote 被丢弃，不产生 finding', async () => {
  const ir = makeIr();
  const ask = async (cfg, promptPath, payload) => {
    const batch = JSON.parse(payload);
    const c = batch.items[0];
    return {
      items: [{
        task: batch.task,
        issue: true,
        candidateId: c.candidateId,
        nodeIds: c.nodeIds || [c.nodeId],
        quote: '完全编造的文字',
        quotes: ['完全编造的文字', '也是编造的'],
      }],
    };
  };
  const r = await runSemanticCheck({ ir, ask, cfg: {} });
  assert.equal(r.aiStatus, 'executed');
  assert.equal(r.findings.length, 0);
  assert.equal(r.aiMeta.dropped > 0, true);
  assert.equal(r.aiMeta.verified, 0);
});

test('runSemanticCheck：ask 失败不抛，返回 failed + reason', async () => {
  const ir = makeIr();
  const ask = async () => { throw new Error('模型请求超时'); };
  const r = await runSemanticCheck({ ir, ask, cfg: {} });
  assert.equal(r.aiStatus, 'failed');
  assert.equal(r.findings.length, 0);
  assert.ok(r.reason.includes('模型请求超时'));
  assert.ok(r.aiMeta.reason.includes('模型请求超时'));
});

test('runSemanticCheck：提示词白名单拒绝任意路径，未注入 ask 也不抛', async () => {
  const ir = makeIr();
  const r = await runSemanticCheck({ ir, ask: async () => ({ items: [] }), cfg: {}, promptPath: '/tmp/evil.md' });
  assert.equal(r.aiStatus, 'failed');
  assert.ok(r.reason.includes('白名单'));

  const r2 = await runSemanticCheck({ ir, ask: null, cfg: {} });
  assert.equal(r2.aiStatus, 'failed');
  assert.ok(r2.reason.length > 0);
});

test('runSemanticCheck：maxLlmCalls 截断与取消', async () => {
  const ir = makeIr();
  let n = 0;
  const ask = async () => { n += 1; return { items: [] }; };
  const r = await runSemanticCheck({ ir, ask, cfg: {}, options: { maxLlmCalls: 1 } });
  assert.equal(r.aiStatus, 'executed');
  assert.equal(r.aiMeta.calls, 1);
  assert.equal(r.aiMeta.truncated, true);
  assert.equal(n, 1);

  let canceled = false;
  const ask2 = async () => { canceled = true; return { items: [] }; };
  const r2 = await runSemanticCheck({ ir, ask: ask2, cfg: {}, isCanceled: () => canceled });
  assert.equal(r2.aiStatus, 'failed');
  assert.ok(r2.reason.includes('取消'));

  // 空 IR：无需调用即 executed
  const r3 = await runSemanticCheck({ ir: { pages: [] }, ask: async () => ({ items: [] }), cfg: {} });
  assert.equal(r3.aiStatus, 'executed');
  assert.equal(r3.aiMeta.calls, 0);
  assert.equal(r3.aiMeta.candidates, 0);
});

test('config：白名单任务路径、提示词文件存在且含版本与输出格式说明', () => {
  assert.deepEqual(Object.keys(AI_TASKS).sort(), ['semantic', 'specDraft', 'specParse']);
  assert.throws(() => promptPathFor('unknown'), /未知的 AI 任务/);
  for (const [task, def] of Object.entries(AI_TASKS)) {
    const p = promptPathFor(task);
    assert.ok(p.endsWith(def.promptFile));
    assert.equal(existsSync(p), true, `提示词应存在：${p}`);
    const text = readFileSync(p, 'utf8');
    assert.ok(/^\s*<!--\s*version:\s*\S+\s*-->/.test(text), `${def.promptFile} 首行应有 version 注释`);
    assert.equal(readPromptVersion(p), '2026.12.1');
    assert.ok(text.includes('JSON'), `${def.promptFile} 应写明 JSON 输出`);
  }
  assert.equal(promptVersionFromText('<!-- version: v9 -->\nabc'), 'v9');
  assert.equal(promptVersionFromText('no version').length, 8);
  assert.equal(promptVersionFromText(''), 'v1');

  assert.deepEqual(normalizeAiOptions(undefined), {
    semantic: false, specEnhance: false, redact: true, maxLlmCalls: 8,
    maxSemanticBatch: 120, maxSemanticChars: 9000, maxSpecParseBlocks: 4, maxDraftCalls: 2,
  });
  assert.equal(normalizeAiOptions({ semantic: true, redact: false, maxLlmCalls: 999 }).maxLlmCalls, 20);
  assert.equal(normalizeAiOptions({ semantic: true, redact: false }).redact, false);
  assert.equal(modelNameOf({ model: 'm1' }), 'm1');
  assert.equal(modelNameOf({ activeModel: { name: 'm2' } }), 'm2');
  assert.equal(modelNameOf({}), '');
  assert.equal(taskConfig('semantic').promptFile, 'checkup-semantic.md');
  assert.equal(taskConfig('nope'), null);
});

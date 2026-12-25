/**
 * ai-enhance.test.mjs — AI 增强（ARH）确定性规则、编排器与 worker ai 分支单测。
 * 不调真实模型、不写正式数据目录；全部在 os.tmpdir() 隔离目录里用 mock 模型/转换器。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractNumbers, missingNumbers, triageSource, evaluateGate, cleanArhHtml, validateArhHtml, summarizeConversion, declaredInteractions,
} from '../lib/ai-rules.mjs';
import { createAiEnhancer, parseJsonLoose } from '../lib/ai-enhance.mjs';
import { createTaskStore } from '../lib/task-store.mjs';
import { createTaskWorker } from '../lib/task-worker.mjs';

function root() { return mkdtempSync(join(tmpdir(), 'cyrh-ai-')); }

function mkRes(baseDir, key, { failures = [], metrics = {}, warnings = [], pages = 1, interactions = 0, repeaters = 0, panels = 0 } = {}) {
  const dir = join(baseDir, key); mkdirSync(dir, { recursive: true });
  const auditPath = join(dir, 'audit-report.json');
  writeFileSync(auditPath, JSON.stringify({ failures, metrics }), 'utf8');
  writeFileSync(join(dir, 'compile-plan.json'), JSON.stringify({
    pages: Array.from({ length: pages }, () => ({
      interactions: Array.from({ length: interactions }, (_, i) => ({ sourceId: 'w' + i })),
      dynamicPanels: Array.from({ length: panels }, () => ({})),
      repeaters: Array.from({ length: repeaters }, () => ({})),
      nativeInputs: [],
    })),
  }), 'utf8');
  const rpPath = join(dir, key + '.rp'); writeFileSync(rpPath, 'fake-rp', 'utf8');
  return { ok: true, rpPath, rpName: key + '.rp', auditPath, rpBytes: 7, rpVersionUsed: 11, warnings, nativeRepeaters: [], nativeTables: [] };
}

const ORIG = `<!doctype html><html><head><title>测试</title><style>.k{color:#123456}</style></head><body>
<h1>测试页</h1><div class="k"><span style="background:#eef">强调文字</span> 共 100 条，完成率 3.5%，编号 A-200。</div>
<p>这是一段用于测试的说明文字，需要保持完整显示，不能丢失任何数字与原文信息。</p></body></html>`;
const CAND_BAD = ORIG.replace('<h1>测试页</h1>', '<h1>测试页</h1><div>第1轮布局仍有重叠</div>');
const CAND_OK = ORIG.replace('<span style="background:#eef">强调文字</span>', '<strong>强调文字</strong>').replace('.k{color:#123456}', '.k{color:#123456;}');

function enhancerFor(baseDir, opts = {}) {
  const log = { ai: 0, convert: [] };
  const convert = async (args) => {
    log.convert.push(args.name);
    if (/\.ai-r1\.html$/i.test(args.name)) return mkRes(baseDir, 'cand1', { failures: [{ gate: 'text_overlap', detail: '仍有1处重叠' }], metrics: { text_overlap_count: 1 } });
    if (/\.ai-r2\.html$/i.test(args.name)) return mkRes(baseDir, 'cand2', { failures: [], metrics: {}, interactions: 0 });
    return mkRes(baseDir, 'base', { failures: [{ gate: 'text_overlap', detail: '2处重叠' }, { gate: 'text_clip', detail: '1处裁剪' }], warnings: ['sticky 提醒'], metrics: { text_overlap_count: 2, text_clip_count: 1 } });
  };
  const plan = opts.plan || { action: 'arh', reason: '静态页有重叠', issues: ['文字重叠'], constraints: ['保留数字'], acceptance: ['0 失败'] };
  const callAI = async (cfg, messages, callOpts) => {
    log.ai++;
    if (log.ai === 1) return JSON.stringify(plan);
    if (log.ai === 2) return '```html\n' + CAND_BAD + '\n```';
    return CAND_OK;
  };
  const enhancer = createAiEnhancer({
    convert, callAI, loadConfig: () => ({ models: [{ id: 'm1', base: 'http://127.0.0.1:1', key: 'k', model: 'mock' }] }),
    hasModel: (cfg, id) => !!(cfg.models || []).find(m => m.id === id)?.key,
  });
  return { enhancer, log };
}

const INPUT = { htmlBuf: Buffer.from(ORIG, 'utf8'), name: 'page.html', rpVersion: 11, job: { id: 'j1' }, task: { id: 't1' }, version: { id: 'v1' }, artifact: { id: 'a1', options: { modelId: 'm1' } }, options: { modelId: 'm1', maxRounds: 3 }, hooks: {} };

test('ai-rules：数字/文本守恒、HTML 清理与校验', () => {
  assert.deepEqual(extractNumbers('共 1,234 条，完成率 3.5%，编号 A-200，-6.0%').ordered, ['1234', '3.5%', '200', '-6.0%']);
  assert.deepEqual(missingNumbers('<p>100 200</p>', '<p>100</p>'), ['200']);
  assert.deepEqual(missingNumbers('<p>100</p>', '<p>100 200</p>'), []);
  assert.equal(parseJsonLoose('```json\n{"action":"arh"}\n```').action, 'arh');
  assert.equal(parseJsonLoose('前话 {"action":"keep_baseline"} 后话').action, 'keep_baseline');
  const dirty = '<!doctype html><html><body><h1>Hi</h1><script>alert(1)</script><a onclick="x()">go</a><a href="javascript:x">bad</a></body></html>';
  const c = cleanArhHtml('说明\n```html\n' + dirty + '\n```\n尾巴');
  assert.ok(!/<script/i.test(c) && !/onclick/i.test(c) && !/javascript:/i.test(c));
  assert.equal(validateArhHtml('<p>短</p>').ok, false);
  assert.equal(validateArhHtml(CAND_OK).ok, true);
});

test('ai-rules：分诊挡掉动态/低捕获，门禁要求严格变好且无退步', () => {
  const dyn = '<!doctype html><html><body><button id="b">go</button><script>' + 'var a=1;'.repeat(600) + '</script></body></html>';
  assert.equal(triageSource(dyn, { metrics: { interactions: 0 } }).code, 'defer_dynamic');
  const many = '<!doctype html><html><body>' + '<button>操作</button>'.repeat(12) + '</body></html>';
  assert.equal(triageSource(many, { metrics: { interactions: 0 } }).code, 'defer_low_capture');
  assert.equal(triageSource(ORIG, { metrics: { interactions: 0 } }).eligible, true);
  const base = { score: 100, metrics: { nativeRepeaters: 1, nativeTables: 0, interactions: 1, panels: 0 }, data: {}, failures: [], warnings: [], auditOk: false };
  const good = { score: 10, metrics: { nativeRepeaters: 1, nativeTables: 0, interactions: 1, panels: 0 }, data: { missingCount: 0 }, failures: [], warnings: [], auditOk: true };
  assert.equal(evaluateGate(base, good).pass, true);
  assert.equal(evaluateGate(base, { ...good, score: 100 }).pass, false);
  assert.equal(evaluateGate(base, { ...good, warnings: ['x'] }).pass, false);
  assert.equal(evaluateGate(base, { ...good, data: { missingCount: 2, missingNumbers: ['200', '3.5%'] } }).pass, false);
  assert.equal(evaluateGate(base, { ...good, metrics: { ...good.metrics, nativeRepeaters: 0 } }).pass, false);
});

test('ai-enhance：拒绝改写→回退基线；接受候选时保留基线 options 并写入 ai 元数据', async () => {
  const dir = root();
  const { enhancer, log } = enhancerFor(dir);
  const hooks = [];
  const res = await enhancer({ ...INPUT, hooks: { progress: (p) => hooks.push(p.stage), check: () => {} } });
  assert.equal(res.ok, true);
  assert.equal(res.artifactPatch.label, 'AI 增强');
  assert.equal(res.artifactPatch.options.ai.status, 'accepted');
  assert.equal(res.artifactPatch.options.ai.bestRound, 2);
  assert.equal(res.artifactPatch.options.modelId, 'm1');
  assert.equal(res.rpName, 'cand2.rp');
  assert.equal(log.ai, 3);
  assert.equal(log.convert.length, 3);
  assert.ok(hooks.includes('ai_base') && hooks.includes('ai_plan') && hooks.includes('ai_rewrite') && hooks.includes('ai_convert'));
});

test('ai-enhance：多轮仍不过门禁则回退基线', async () => {
  const dir = root();
  const { enhancer } = enhancerFor(dir, { plan: { action: 'arh', reason: '尝试改写' } });
  // 让所有候选都带审计失败
  const convert = async (args) => mkRes(dir, /\.ai-r/.test(args.name) ? 'bad' : 'base2', { failures: [{ gate: 'text_overlap', detail: 'overlap' }], metrics: { text_overlap_count: 1 } });
  let calls = 0;
  const callAI = async () => (++calls === 1 ? JSON.stringify({ action: 'arh', reason: '尝试改写' }) : '<!doctype html><html><head><title>T</title></head><body><h1>' + 'x'.repeat(120) + '</h1></body></html>');
  const enhancer2 = createAiEnhancer({ convert, callAI, loadConfig: () => ({ models: [{ id: 'm1', base: 'b', key: 'k', model: 'm' }] }), hasModel: () => true });
  const res = await enhancer2({ ...INPUT, htmlBuf: Buffer.from('<!doctype html><html><body><p>' + 'y'.repeat(120) + '</p></body></html>'), options: { modelId: 'm1', maxRounds: 2 } });
  assert.equal(res.artifactPatch.options.ai.status, 'baseline_fallback');
  assert.match(res.artifactPatch.options.ai.reason, /回退基线/);
  assert.equal(res.rpName, 'base2.rp');
});

test('ai-enhance：模型缺失报 E_NO_MODEL；分诊拒绝时不调用模型', async () => {
  const dir = root();
  const enhancer = createAiEnhancer({ convert: async () => mkRes(dir, 'b'), callAI: async () => { throw new Error('should not call'); }, loadConfig: () => ({ models: [] }), hasModel: () => false });
  await assert.rejects(() => enhancer({ ...INPUT, options: { modelId: 'm1' } }), (e) => e.code === 'E_NO_MODEL');
  let calls = 0;
  const enhancer2 = createAiEnhancer({ convert: async () => mkRes(dir, 'b'), callAI: async () => { calls++; return '{}'; }, loadConfig: () => ({ models: [{ id: 'm1', base: 'b', key: 'k', model: 'm' }] }), hasModel: () => true });
  const dyn = '<!doctype html><html><body><button>点</button><script>' + 'x'.repeat(5000) + '</script></body></html>';
  const r = await enhancer2({ ...INPUT, htmlBuf: Buffer.from(dyn, 'utf8') });
  assert.equal(r.artifactPatch.options.ai.status, 'deferred_dynamic');
  assert.equal(calls, 0);
});

test('task-worker：ai 分支走 ai 钩子、写回 artifactPatch，且进度/完成态正确', async () => {
  const dir = root();
  const dataDir = join(dir, 'data'); const outDir = join(dir, 'out'); mkdirSync(dataDir, { recursive: true }); mkdirSync(outDir, { recursive: true });
  const store = createTaskStore({ dataDir, outDir });
  const htmlFile = join(dir, 'in.html'); writeFileSync(htmlFile, ORIG, 'utf8');
  const created = store.createTask({ title: 'AI测试', kind: 'web', method: 'ai', rpVersionRequested: 11, source: { htmlName: 'in.html', htmlPath: htmlFile, htmlBytes: ORIG.length }, artifact: { method: 'ai', options: { modelId: 'm1' } } });
  const job = store.listJobs({ status: 'queued' })[0];
  let aiArgs = null;
  const ai = async (args) => {
    aiArgs = args;
    args.hooks.progress('ai_plan', 2, 10, 'AI 正在分析页面…');
    const dir2 = join(outDir, 'html-aiw1'); mkdirSync(dir2, { recursive: true });
    writeFileSync(join(dir2, 'page_1.png'), 'png');
    writeFileSync(join(dir2, 'compile-plan.json'), JSON.stringify({ pages: [{ pageName: 'AI首页', canvas: { w: 1440, h: 900 } }] }));
    const rp = join(outDir, 'AI测试-ai.rp'); writeFileSync(rp, 'ai-rp-bytes');
    return { ok: true, rpPath: rp, rpName: 'AI测试-ai.rp', rpVersionUsed: 11, warnings: [], internalDir: 'html-aiw1', artifactPatch: { label: 'AI 增强', options: { modelId: 'm1', ai: { status: 'accepted', reason: 'ok' } } } };
  };
  const worker = createTaskWorker({ store, outDir, ai, convert: async () => { throw new Error('ai 分支不应调用基线 convert'); }, pollMs: 1000 });
  const r = await worker.runJob(job);
  assert.equal(r.ok, true);
  assert.equal(aiArgs.options.modelId, 'm1');
  const j2 = store.getJob(job.id); assert.equal(j2.status, 'done');
  const art = store.getArtifact(created.artifact.id);
  assert.equal(art.method, 'ai');
  assert.equal(art.label, 'AI 增强');
  assert.equal(art.options.ai.status, 'accepted');
  assert.equal(art.options.modelId, 'm1');
  assert.equal(art.rpName, 'AI测试-ai.rp');
  assert.equal(art.pageCount, 1);
});

test('declaredInteractions 统计 details / aria tab / dialog 声明式交互', () => {
  const html = `<!doctype html><html><body>
    <details><summary>更多</summary><p>内容</p></details>
    <button aria-controls="p1" aria-expanded="true">总览</button>
    <button aria-controls="p2" aria-expanded="false">明细</button>
    <button aria-haspopup="dialog" aria-controls="dlg">打开设置</button>
    <div id="dlg" role="dialog" aria-modal="true" hidden>设置</div>
  </body></html>`;
  const r = declaredInteractions(html);
  assert.equal(r.details, 1);
  assert.equal(r.tabs, 2);
  assert.equal(r.dialogs, 1);
  assert.equal(r.total, 4);
});

test('AI门禁拒绝丢失原页面声明式交互的候选（交互不变量）', () => {
  const base = {
    score: 10, auditOk: false, failures: [{ gate: 'text_clip', detail: '1 处裁剪' }], warnings: [],
    metrics: { interactions: 0, panels: 0, nativeTables: 0, nativeRepeaters: 0 },
    data: { missingCount: 0, missingNumbers: [] },
    inventory: { demand: { details: 1, tabs: 2, dialogs: 1, total: 4 }, declared: { details: 1, tabs: 2, dialogs: 1, total: 4 } },
  };
  const cand = {
    score: 0, auditOk: true, failures: [], warnings: [],
    metrics: { interactions: 0, panels: 0, nativeTables: 0, nativeRepeaters: 0 },
    data: { missingCount: 0, missingNumbers: [] },
    inventory: { demand: { details: 1, tabs: 2, dialogs: 1, total: 4 }, declared: { details: 0, tabs: 0, dialogs: 0, total: 0 } },
  };
  const g = evaluateGate(base, cand);
  assert.equal(g.pass, false);
  assert.ok(g.issues.some(x => /声明式交互退步/.test(x)));
});

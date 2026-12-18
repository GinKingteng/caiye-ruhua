/**
 * 规则确定性单测：
 *  - 同一 IR + 规则版本两次 runCheckup，issues 逐字段相同（JSON 字符串相等）
 *  - 不修改传入 IR
 *  - 排序 severity → category → pageId → ruleId → nodeId
 *  - unexecutedRules 记录 no-spec / ai-disabled / no-nav-data 等原因
 *  - AI 结论合并：WD-06 并入规则条目、CT-03 独立 llm 条目；specCompare items 不计入 stats
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheckup, normalizeIr } from '../../index.mjs';

function sampleIr() {
  return normalizeIr({
    project: { name: '体检样例', inputKind: 'rp' },
    pages: [
      {
        id: 'page-1', name: 'Page 1', width: 1200, height: 800,
        nodes: [
          { id: 'n-btn1', type: 'button', name: '按钮 1', text: '登录', x: 40, y: 40, w: 120, h: 40,
            style: { color: '#B0B0B0', fill: '#FFFFFF', fontSize: 10 }, order: 0 },
          { id: 'n-btn2', type: 'button', name: '提交', text: '提交', x: 200, y: 40, w: 100, h: 40, order: 1,
            interactions: [{ event: 'click', case: 'case1', actions: [] }] },
          { id: 'n-text1', type: 'text', name: 'Text 1', text: '请输入文字', x: 400, y: 40, w: 180, h: 30,
            style: { color: '#000000', fontSize: 14 }, order: 2 },
          { id: 'n-text2', type: 'text', name: '手机号文案', text: '联系电话 13800138000', x: 400, y: 90, w: 220, h: 30,
            style: { color: '#222222', fontSize: 16 }, order: 3 },
          { id: 'n-link', type: 'link', name: '帮助链接', text: '查看详情', x: 40, y: 120, w: 120, h: 28,
            style: { color: '#2266CC', fontSize: 14 }, meta: { href: '#' }, order: 4 },
          { id: 'n-img', type: 'image', name: '首页横幅', x: 40, y: 180, w: 300, h: 120, order: 5,
            meta: { imageSrc: 'missing.png', imageExists: false } },
        ],
      },
      {
        id: 'page-2', name: '详情页', width: 1000, height: 700,
        nodes: [
          { id: 'n-btn3', type: 'button', name: '提交订单', text: '提交订单', x: 20, y: 20, w: 140, h: 40, order: 0 },
        ],
      },
    ],
  });
}

test('同一输入两次 runCheckup 结果逐字段一致（确定性），且不修改入参', async () => {
  const ir = sampleIr();
  const snapshot = JSON.stringify(ir);
  const r1 = await runCheckup(ir, { options: {} });
  const r2 = await runCheckup(ir, { options: {} });
  assert.equal(JSON.stringify(ir), snapshot, 'runCheckup 不得修改传入 IR');
  assert.equal(JSON.stringify(r1.issues), JSON.stringify(r2.issues));
  assert.equal(JSON.stringify(r1.stats), JSON.stringify(r2.stats));
  assert.equal(JSON.stringify(r1.unexecutedRules), JSON.stringify(r2.unexecutedRules));
  assert.equal(JSON.stringify(r1.rulesMeta), JSON.stringify(r2.rulesMeta));
  assert.ok(r1.issues.length > 0, '样例应至少触发一些规则');
});

test('issues 排序：severity → category → pageId → ruleId → nodeId，且每个 issue 字段合法', async () => {
  const { issues } = await runCheckup(sampleIr(), { options: {} });
  const sev = { high: 0, medium: 1, low: 2 };
  const cat = { ST: 0, WD: 1, IX: 2, VS: 3, CT: 4 };
  const ids = new Set();
  for (let i = 0; i < issues.length; i += 1) {
    const it = issues[i];
    for (const k of ['id', 'ruleId', 'category', 'severity', 'title', 'detail', 'suggestion', 'pageId', 'nodeIds', 'snippet', 'bbox', 'evidence', 'verify', 'confidence', 'dedupeKey', 'status']) {
      assert.ok(Object.hasOwn(it, k), `issue 缺少字段 ${k}: ${it.ruleId}`);
    }
    assert.equal(it.status, 'open');
    assert.equal(it.verify, 'rule');
    assert.ok(['high', 'medium', 'low'].includes(it.confidence), `confidence=${it.confidence}`);
    assert.equal(it.category, String(it.ruleId).slice(0, 2));
    assert.ok(Array.isArray(it.nodeIds));
    assert.ok(it.evidence && typeof it.evidence === 'object');
    assert.equal(it.id, it.id && String(it.id));
    assert.ok(!ids.has(it.id), `id 重复：${it.id}`);
    ids.add(it.id);
    if (i > 0) {
      const a = issues[i - 1], b = it;
      const ka = [sev[a.severity] ?? 9, cat[a.category] ?? 9, a.pageId ?? '', a.ruleId ?? '', a.nodeIds?.[0] ?? ''];
      const kb = [sev[b.severity] ?? 9, cat[b.category] ?? 9, b.pageId ?? '', b.ruleId ?? '', b.nodeIds?.[0] ?? ''];
      let ok = false;
      for (let j = 0; j < 5; j += 1) {
        if (ka[j] === kb[j]) continue;
        ok = (typeof ka[j] === 'number' ? ka[j] < kb[j] : String(ka[j]) < String(kb[j]));
        break;
      }
      if (!ok && JSON.stringify(ka) === JSON.stringify(kb)) ok = true;
      assert.ok(ok, `排序错误：${a.ruleId}(${a.severity},${a.category},${a.pageId},${a.nodeIds}) 在 ${b.ruleId} 之前`);
    }
  }
});

test('样例触发预期规则并记录不可执行原因', async () => {
  const r = await runCheckup(sampleIr(), { options: {} });
  const ruleIds = new Set(r.issues.map(i => i.ruleId));
  // 登录按钮对比度不足 + 小字号；占位文案；默认页名；敏感手机号；坏链接；空交互按钮；缺失图片
  assert.ok(ruleIds.has('VS-01'));
  assert.ok(ruleIds.has('VS-02'));
  assert.ok(ruleIds.has('CT-01'));
  assert.ok(ruleIds.has('CT-07'));
  assert.ok(ruleIds.has('ST-02'));
  assert.ok(ruleIds.has('CT-11'));
  assert.ok(ruleIds.has('IX-01'));
  assert.ok(ruleIds.has('WD-05'));
  assert.ok(ruleIds.has('ST-04'));
  const un = new Map(r.unexecutedRules.map(u => [u.ruleId, u.reason]));
  assert.equal(un.get('VS-12'), 'no-spec');
  assert.equal(un.get('VS-13'), 'no-spec');
  assert.equal(un.get('CT-03'), 'ai-disabled');
  assert.ok(un.has('ST-06'));
  assert.equal(r.stats.total, r.issues.length);
  assert.equal(r.stats.high + r.stats.medium + r.stats.low, r.stats.total);
  assert.deepEqual(Object.keys(r.stats.byCategory).sort(), ['CT', 'IX', 'ST', 'VS', 'WD']);
  assert.equal(Object.values(r.stats.byCategory).reduce((a, b) => a + b, 0), r.stats.total);
  assert.equal(r.rulesMeta.rules.length, 34);
});

test('specCompare items 不计入 stats（仅读不过滤）', async () => {
  const specCompare = { available: true, items: [{ id: 'spec_x', ruleId: 'VS-12', severity: 'low', title: 'x' }] };
  const a = await runCheckup(sampleIr(), { options: {} });
  const b = await runCheckup(sampleIr(), { options: {}, specCompare });
  assert.equal(b.stats.total, a.stats.total);
  assert.deepEqual(b.specCompare, specCompare);
});

test('AI 结论合并：WD-06 并入已有规则条目、CT-03 作为独立 llm 条目', async () => {
  const ir = sampleIr();
  const base = await runCheckup(ir, { options: {} });
  const wd06 = base.issues.find(i => i.ruleId === 'WD-06');
  assert.ok(wd06, '样例应命中 WD-06');
  const otherNode = 'n-text1';
  const base2 = await runCheckup(ir, { options: { ai: { semantic: true } } });
  const wd06Text = base2.issues.find(i => i.ruleId === 'WD-06' && i.nodeIds.includes(otherNode));
  assert.ok(wd06Text);
  const aiFindings = [
    {
      ruleId: 'WD-06', category: 'WD', severity: 'low', title: '语义（待复核）命名含义不明确：Text 1',
      detail: '模型判断「Text 1」缺少业务含义。模型结论，待人工复核。',
      pageId: wd06Text.pageId, nodeIds: [otherNode],
      suggestion: '改为「请输入文字」', confidence: 'medium', status: 'open', verify: 'llm',
      dedupeKey: 'llm|wd06|x', meta: { task: 'wd06', candidateId: 'wd06:page-1:n-text1' },
    },
    {
      ruleId: 'CT-03', category: 'CT', severity: 'medium', title: '语义（待复核）错别字：「请输入文字」',
      detail: '模型判断疑似错别字。模型结论，待人工复核。',
      pageId: 'page-1', nodeIds: ['n-text1'],
      suggestion: '人工确认用字', confidence: 'medium', status: 'open', verify: 'llm',
      dedupeKey: 'llm|ct03|y', meta: { task: 'ct03', candidateId: 'ct03:page-1:n-text1' },
    },
  ];
  const r = await runCheckup(ir, { options: { ai: { semantic: true } }, aiFindings });
  const wd06After = r.issues.filter(i => i.ruleId === 'WD-06' && i.nodeIds.includes(otherNode));
  assert.equal(wd06After.length, 1, 'WD-06 规则优先，不新增重复条目');
  assert.match(wd06After[0].detail, /语义建议：改为「请输入文字」/);
  assert.equal(wd06After[0].verify, 'rule');
  assert.equal(wd06After[0].severity, 'low');
  const llm = r.issues.find(i => i.ruleId === 'CT-03');
  assert.ok(llm, 'CT-03 应作为独立条目');
  assert.equal(llm.verify, 'llm');
  assert.equal(llm.confidence, 'medium');
  assert.equal(llm.evidence.verify, 'llm');
  assert.equal(r.stats.llm, 1);
  assert.ok(!r.unexecutedRules.some(u => u.ruleId === 'CT-03' && u.reason === 'ai-disabled'));
});

test('缺字段/畸形 IR 下运行全部规则不崩溃', async () => {
  for (const bad of [{}, { pages: [null, { nodes: [null, {}] }] }, { pages: [{ id: 'p', nodes: [{ id: 'n', type: 'button' }] }] }]) {
    await assert.doesNotReject(async () => {
      const r = await runCheckup(bad, { options: {} });
      assert.ok(Array.isArray(r.issues));
      assert.ok(Array.isArray(r.unexecutedRules));
      assert.ok(r.stats && typeof r.stats.total === 'number');
    });
  }
});

test('单条规则异常被捕获并记入 unexecutedRules（no-data），不影响其它规则', async () => {
  const { RULE_MODULES } = await import('../../rules/registry.mjs');
  const boom = { meta: { id: 'ST-01', category: 'ST', name: '坏规则', enabled: true }, check() { throw new Error('boom'); } };
  const r = await runCheckup(sampleIr(), { options: {}, rules: [boom, ...RULE_MODULES.filter(m => m.meta.id === 'ST-02')] });
  assert.ok(r.unexecutedRules.some(u => u.ruleId === 'ST-01' && u.reason === 'no-data'));
  assert.ok(r.issues.some(i => i.ruleId === 'ST-02'));
});

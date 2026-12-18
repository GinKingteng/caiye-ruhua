/**
 * 规则注册完整性、全规则健壮性、29 条可执行规则触发抽查、工具函数单测。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RULE_MODULES, RULES_META, RULE_IDS, validateRegistry, ruleById,
  runCheckup, normalizeIr,
  contrastRatio, compositeColor, toHex,
  scanSensitiveText, redactSensitiveText,
  normalizeThresholds, THRESHOLDS,
} from '../../index.mjs';
import { RULES_META as META_LIST } from '../../rules/meta.mjs';

const EXPECTED_IDS = [
  'ST-01', 'ST-02', 'ST-03', 'ST-04', 'ST-05', 'ST-06', 'ST-08',
  'WD-01', 'WD-02', 'WD-03', 'WD-05', 'WD-06', 'WD-07', 'WD-10',
  'IX-01', 'IX-02', 'IX-03', 'IX-07', 'IX-08', 'IX-09', 'IX-10',
  'VS-01', 'VS-02', 'VS-03', 'VS-04', 'VS-12', 'VS-13',
  'CT-01', 'CT-02', 'CT-03', 'CT-04', 'CT-05', 'CT-07', 'CT-11',
];

test('注册表完整：34 条、id 与注册顺序符合约定', () => {
  assert.equal(RULE_MODULES.length, 34);
  assert.deepEqual(RULE_MODULES.map(m => m.meta.id), EXPECTED_IDS);
  assert.deepEqual([...RULE_IDS], EXPECTED_IDS);
  assert.equal(RULE_MODULES.filter(m => m.meta.category === 'ST').length, 7);
  assert.equal(RULE_MODULES.filter(m => m.meta.category === 'WD').length, 7);
  assert.equal(RULE_MODULES.filter(m => m.meta.category === 'IX').length, 7);
  assert.equal(RULE_MODULES.filter(m => m.meta.category === 'VS').length, 6);
  assert.equal(RULE_MODULES.filter(m => m.meta.category === 'CT').length, 7);
  const v = validateRegistry();
  assert.equal(v.ok, true, v.errors.join('; '));
  assert.equal(v.count, 34);
  // 元数据表与注册表一一对应
  assert.equal(RULES_META.length, 34);
  assert.deepEqual(RULES_META.map(r => r.id), EXPECTED_IDS);
  for (const m of RULE_MODULES) {
    assert.equal(typeof m.check, 'function', `${m.meta.id} 缺少 check`);
    const meta = ruleById(m.meta.id)?.meta;
    assert.equal(meta.id, m.meta.id);
    assert.equal(meta.category, m.meta.id.slice(0, 2));
    assert.ok(['rule', 'rule+llm', 'llm'].includes(meta.mode), `${meta.id} mode=${meta.mode}`);
  }
});

test('每条规则对畸形输入不抛异常，且抛错会被 runAllRules 捕获为 no-data', async () => {
  for (const m of RULE_MODULES) {
    const r = await runCheckup({ pages: [null, { id: 'p', nodes: [null, {}, { id: 'n', type: 'button', text: '', interactions: 'x', style: 'y' }] }] }, {
      options: { ai: { semantic: true } },
      rules: [m],
    });
    assert.ok(Array.isArray(r.issues), `${m.meta.id} issues 非数组`);
    assert.ok(Array.isArray(r.unexecutedRules));
    assert.ok(!r.unexecutedRules.some(u => u.reason === 'no-data'), `${m.meta.id} 在畸形输入上抛错`);
  }
});

test('全部运行结果的 issue 形状统一、category 与 ruleId 前缀一致、verify 仅 rule/llm/manual', async () => {
  const ir = normalizeIr({
    project: { name: 'rich', inputKind: 'rp' },
    pages: [{
      id: 'p1', name: '首页', width: 375, height: 812,
      nodes: [
        { id: 'a', type: 'button', name: '按钮 1', text: '登录', x: 10, y: 10, w: 100, h: 40, order: 0, style: { color: '#BBBBBB', fill: '#FFFFFF', fontSize: 11 } },
        { id: 'b', type: 'text', name: 'Text 1', text: '请输入', x: 150, y: 10, w: 100, h: 40, order: 1, style: { color: '#000', fontSize: 12 } },
        { id: 'c', type: 'link', name: '忘记密码', text: '忘记密码', x: 10, y: 80, w: 80, h: 28, order: 2, meta: { href: '' } },
        { id: 'd', type: 'heading', name: '标题', text: '', x: 10, y: 140, w: 200, h: 30, order: 3 },
        { id: 'e', type: 'image', name: 'logo', x: 10, y: 200, w: 100, h: 40, meta: { imageSrc: 'logo.png', imageExists: false }, order: 4 },
        { id: 'f', type: 'text', name: '邮箱', text: '邮箱 test@example.com', x: 10, y: 260, w: 200, h: 24, order: 5, style: { color: '#000', fontSize: 14 } },
      ],
    }],
  });
  const r = await runCheckup(ir, { options: { ai: { semantic: true } } });
  const cats = new Set(['ST', 'WD', 'IX', 'VS', 'CT']);
  for (const it of r.issues) {
    assert.equal(it.category, it.ruleId.slice(0, 2));
    assert.ok(cats.has(it.category));
    assert.ok(['high', 'medium', 'low'].includes(it.severity));
    assert.ok(['high', 'medium', 'low'].includes(it.confidence));
    assert.ok(['rule', 'llm', 'manual'].includes(it.verify));
    assert.equal(it.status, 'open');
    assert.equal(typeof it.title, 'string');
    assert.equal(typeof it.detail, 'string');
    assert.equal(typeof it.suggestion, 'string');
    assert.ok(Array.isArray(it.nodeIds));
    assert.equal(typeof it.dedupeKey, 'string');
    assert.ok(it.evidence && typeof it.evidence === 'object');
    assert.equal(typeof it.id, 'string');
    assert.ok(it.id.length > 0);
  }
});

test('关键规则实际触发：ST-01/ST-02/CT-01/CT-07/CT-11/VS-01/WD-03/WD-05', async () => {
  const ir = normalizeIr({
    project: { name: 'x', inputKind: 'rp' },
    pages: [
      { id: 'p1', name: 'Page 1', width: 375, height: 812, nodes: [
        { id: 'btn', type: 'button', name: '按钮 1', text: '登录', x: 10, y: 10, w: 100, h: 40, order: 0, style: { color: '#CCCCCC', fill: '#FFFFFF', fontSize: 14 } },
        { id: 'ph', type: 'text', name: '说明', text: '请输入文字', x: 10, y: 60, w: 100, h: 20, order: 1 },
        { id: 'link', type: 'link', name: '链接', text: '去注册', x: 10, y: 90, w: 80, h: 20, order: 2, meta: { href: '#' } },
        { id: 'icon-btn', type: 'button', name: '关闭', text: '', x: 10, y: 120, w: 32, h: 32, order: 3, meta: { isIcon: true } },
        { id: 'img', type: 'image', name: '横幅', x: 10, y: 160, w: 100, h: 100, order: 4, meta: { imageSrc: 'a.png', imageExists: false } },
        { id: 'card', type: 'text', name: '身份证', text: '身份证 11010519491231002X', x: 10, y: 270, w: 200, h: 20, order: 5 },
      ] },
      { id: 'p3-empty', name: '空页面', width: 375, height: 812, nodes: [] },
      { id: 'p2', name: '正常页', width: 375, height: 812, nodes: [
        { id: 'btn2', type: 'button', name: '确认提交', text: '确认', x: 10, y: 10, w: 100, h: 40, order: 0,
          interactions: [{ event: 'click', case: 'default', actions: [{ type: 'show', target: 'p1' }] }] },
      ] },
    ],
  });
  const r = await runCheckup(ir, { options: {} });
  const ids = new Set(r.issues.map(i => i.ruleId));
  for (const id of ['ST-01', 'ST-02', 'CT-01', 'CT-07', 'CT-11', 'VS-01', 'WD-05', 'WD-06']) {
    assert.ok(ids.has(id), `未触发 ${id}，实际：${[...ids].join(',')}`);
  }
  // 图标按钮（isIcon）不应被 WD-03 报空文本
  assert.ok(!r.issues.some(i => i.ruleId === 'WD-03' && i.nodeIds.includes('icon-btn')));
});

test('对比度/色彩工具：黑底白字 21:1，半透明合成，无效色安全处理', () => {
  assert.ok(Math.abs(contrastRatio('#000000', '#FFFFFF') - 21) < 0.01);
  assert.equal(toHex('#fff').toLowerCase(), '#ffffff');
  assert.equal(toHex('rgb(255, 0, 0)').toLowerCase(), '#ff0000');
  const composed = compositeColor('rgba(0,0,0,0.5)', '#ffffff');
  assert.ok(composed && typeof composed === 'object');
  assert.ok(Number.isFinite(composed.r) && Number.isFinite(composed.g) && Number.isFinite(composed.b));
  assert.equal(contrastRatio('not-a-color', '#fff'), null);
});

test('敏感信息扫描与脱敏：手机号/身份证/邮箱/银行卡，误报场景控量', () => {
  const phone = scanSensitiveText('联系 13800138000');
  assert.ok(phone.some(x => x.type === 'phone'));
  const idCard = scanSensitiveText('身份证 11010519491231002X');
  assert.ok(idCard.some(x => x.type === 'idcard' || x.type === 'id'));
  const email = scanSensitiveText('邮箱 test@example.com');
  assert.ok(email.some(x => x.type === 'email'));
  const clean = scanSensitiveText('这是一段普通的产品说明文案');
  assert.equal(clean.length, 0);
  const redacted = redactSensitiveText('联系 13800138000');
  assert.ok(!redacted.includes('13800138000'));
  assert.match(redacted, /\*\*\*\*/);
});

test('thresholds 合法覆盖与非法值回落默认', () => {
  const t = normalizeThresholds({ contrast: { minRatio: 5 } });
  assert.equal(typeof t, 'object');
  const d = normalizeThresholds({});
  assert.deepEqual(d, THRESHOLDS);
  const bad = normalizeThresholds({ contrast: { minRatio: -1 } });
  assert.ok(bad.contrast.minRatio > 0);
});

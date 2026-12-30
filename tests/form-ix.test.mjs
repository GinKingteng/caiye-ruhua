// M4b 表单交互与弹窗行为验收（结构断言 + 条件/动作解码 + 隔离实例转换）：
//  A4b-1 form-validation.html：提交按钮 click 多 Case（含 when），非法分支 show 错误提示 + focus，
//        合法分支 hide 错误 + show 成功提示；when 条件覆盖 空值/长度/格式（email 公式、phone pattern）。
//  A4b-2 modal-overlay.html：≥2 入口 show 同一个动态面板（lightbox）、遮罩 click hide 面板、
//        页面级 OnKeyUp/OnKeyDown 关闭、关闭动作带复位（set-text / set-check / set-selected）。
//  A4b-3 上述断言同时进 ix-gate（结构部分）。
// 条件细节（GetWidgetText / GetWidgetValueLength / GetCheckState / STO 公式）从 .rp 的 InteractionCase.Condition 解码验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRp } from '../vendor/zee-rp/scripts/rp-read.mjs';
import { readRecords } from '../vendor/zee-rp/scripts/rp-records.mjs';
import { parsePayload, field } from '../vendor/zee-rp/scripts/parse-payload.mjs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const SERVER = path.join(DIR, 'server.mjs');
const RP_READ = path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs');
const BUNDLED_PY = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
const BUNDLED_SITE = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

/** 从 .rp 的 InteractionCase.Condition 解码出条件里用到的原生表达式特征。 */
export function decodeCaseConditions(rpPath) {
  const records = readRecords(fs.readFileSync(rpPath));
  const out = [];
  for (const r of records) {
    if (r.className !== 'Axure:Page' && r.className !== 'Axure:PanelState') continue;
    let g; try { g = parsePayload(r); } catch { continue; }
    for (const k of g.objects.values()) {
      if (k.className !== 'Axure:InteractionCase') continue;
      const condRef = field(k.body, 'Condition');
      const cond = condRef ? g.objects.get(condRef.value) : null;
      if (!cond) continue;
      const fns = new Set(), classes = new Set(), sto = [], ops = [];
      const seen = new Set();
      const visit = (o, depth = 0) => {
        if (!o || depth > 12 || seen.has(o.id)) return;
        seen.add(o.id);
        classes.add(o.className.replace('Axure:Expr:', ''));
        const fn = field(o.body, 'function-name');
        if (fn && fn.text) fns.add(fn.text);
        const opv = field(o.body, 'operation') ?? field(o.body, 'op');
        if (opv && opv.value !== undefined) ops.push(opv.value);
        if (o.className === 'Axure:Expr:StringLiteral') {
          const v = field(o.body, 'value');
          if (v && typeof v.text === 'string') sto.push(v.text);
        }
        for (const [, v] of o.body.entries ?? []) {
          if (v && v.tag === 3) visit(g.objects.get(v.value), depth + 1);
          else if (v && v.tag === 2) for (const it of v.items ?? []) if (it.tag === 3) visit(g.objects.get(it.value), depth + 1);
          else if (v && v.tag === 1) for (const [, vv] of v.entries ?? []) {
            if (vv.tag === 3) visit(g.objects.get(vv.value), depth + 1);
            else if (vv.tag === 2) for (const it of vv.items ?? []) if (it.tag === 3) visit(g.objects.get(it.value), depth + 1);
          }
        }
      };
      visit(cond);
      out.push({ record: r.index, caseId: k.id, description: field(k.body, 'Description')?.text ?? '', fns: [...fns], classes: [...classes], sto, ops });
    }
  }
  return out;
}

/** 从 .rp 的动作对象解码出目标元件名（set-check/set-selected 等 rp-read 不解析目标的场景用）。 */
export function decodeActionTargets(rpPath) {
  const records = readRecords(fs.readFileSync(rpPath));
  const names = new Map(); // record:widgetId -> name
  const graphs = new Map();
  for (const r of records) {
    if (!['Axure:Page', 'Axure:PanelState'].includes(r.className)) continue;
    try {
      const g = parsePayload(r);
      graphs.set(r, g);
      for (const o of g.objects.values()) {
        if (!o.className.startsWith('Axure:DiagramObject:')) continue;
        const nb = field(o.body, 'name-block');
        const nm = nb ? field(nb, 'text')?.text : null;
        if (nm) names.set(`${r.index}:${o.id}`, nm);
      }
    } catch {}
  }
  const actions = [];
  for (const [r, g] of graphs) {
    for (const a of g.objects.values()) {
      if (!/InterationActionSetFunction$/.test(a.className || '')) continue;
      const fn = field(a.body, 'SetFunction')?.text ?? '';
      const block = g.objects.get(field(a.body, 'action')?.value);
      const call = g.objects.get(field(block?.body ?? {}, 'subexpressions')?.items?.[0]?.value);
      const args = field(call?.body ?? {}, 'args')?.items ?? [];
      const pathLit = g.objects.get(args[0]?.value);
      const pathObj = g.objects.get(field(pathLit?.body ?? {}, 'value')?.value);
      const wid = field(pathObj?.body ?? {}, 'object-id')?.value;
      const val = g.objects.get(args[1]?.value);
      actions.push({ record: r.index, fn, targetId: wid, targetName: names.get(`${r.index}:${wid}`) ?? null, value: field(val?.body ?? {}, 'value')?.text ?? field(val?.body ?? {}, 'value')?.value });
    }
  }
  return actions;
}

let convPromise = null;
const cleanups = [];
test.after(() => { for (const fn of cleanups) { try { fn(); } catch {} } });

function convertFixtures() {
  if (convPromise) return convPromise;
  convPromise = (async () => {
    const port = await freePort();
    const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-form-ix-'));
    fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
    fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: BUNDLED_PY }));
    const token = 'form-ix-tok';
    const child = spawn(NODE, [SERVER], {
      cwd: DIR,
      env: {
        ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
        PROTO_API_TOKEN: token, PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
        PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1', PROTO_DISABLE_TASK_WORKER: '1',
        // 受限沙箱/CI 里 Chrome 自身沙箱起不来 → 显式放开（仅测试实例的子进程）
        ZEE_CHROME_NO_SANDBOX: process.env.ZEE_CHROME_NO_SANDBOX ?? '1',
        ZEE_PYTHON: BUNDLED_PY, ...(fs.existsSync(BUNDLED_SITE) ? { PYTHONPATH: BUNDLED_SITE } : {}),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errlog = '';
    child.stderr.on('data', d => { errlog += d.toString(); });
    cleanups.push(() => { try { child.kill('SIGKILL'); } catch {} try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
    const BASE = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) { up = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(up, '隔离实例没有起来：' + errlog.slice(-800));
    const convert = async (file) => {
      const html = fs.readFileSync(path.join(DIR, 'tests/fixtures', file), 'utf8');
      const res = await fetch(BASE + '/api/import-html', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': token },
        body: JSON.stringify({ html, name: file, rpVersion: '11' }), signal: AbortSignal.timeout(240000),
      });
      const data = await res.json();
      assert.ok(res.ok && data.ok, `${file} 转换失败：${data.error || ''}\n${errlog.slice(-1200)}`);
      assert.equal(Number(data.rpVersionUsed), 11, `${file} 应走 Axure 11`);
      assert.ok(data.rpPath && fs.existsSync(data.rpPath), `${file} 缺少 .rp 产物`);
      return { rpPath: data.rpPath, data };
    };
    const form = await convert('form-validation.html');
    const modal = await convert('modal-overlay.html');
    return { form, modal, errlog };
  })();
  return convPromise;
}

function rpReadCli(rpPath, extra = []) {
  const r = spawnSync(NODE, [RP_READ, rpPath, '--json', '--full', ...extra], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(r.status, 0, 'rp-read CLI 失败：' + (r.stderr || '').slice(-800));
  return JSON.parse(r.stdout);
}

function allWidgets(rp) {
  return [
    ...(rp.pages || []).flatMap(p => (p.widgets || []).map(w => ({ ...w, _page: p.name }))),
    ...(rp.containedWidgets || []),
  ];
}

function panelNameOf(w) {
  const p = w && w.panel;
  return p ? (p.name || '') : '';
}
function modalPanel(rp) {
  const ws = allWidgets(rp).filter(w => /DynamicPanel/.test(w.type || w.className || ''));
  return ws.find(w => /弹窗|反馈|意见/.test(JSON.stringify(w.panel || w.name || ''))) || ws[0];
}

// ───────────────────────── A4b-1 表单校验 ─────────────────────────
test('A4b-1 form-validation：提交按钮 click 多 Case（when 空值/长度/格式）+ 非法分支 show 错误/focus + 合法分支 hide 错误/show 成功', async () => {
  const { form } = await convertFixtures();
  const rpJson = rpReadCli(form.rpPath);
  assert.equal(rpJson.records.unparseable, 0, 'rp 记录应全部可解析');
  assert.equal(rpJson.counts.danglingRefs, 0, '不应有悬空引用');
  assert.equal(rpJson.problems.length, 0, 'rp-read 不应有 problems：' + JSON.stringify(rpJson.problems.slice(0, 2)));

  const widgets = allWidgets(rpJson);
  // 提交按钮：click 事件带多 case 的那个按钮
  const submitWidget = widgets.find(w => (w.interactions || []).some(ix => ix.event === 'OnClick' && (ix.cases || []).length >= 5));
  assert.ok(submitWidget, '应有一个提交按钮带 ≥5 个 click case');
  const click = submitWidget.interactions.find(ix => ix.event === 'OnClick');
  const cases = click.cases || [];
  const conditional = cases.filter(c => c.hasCondition === true);
  const fallback = cases.filter(c => c.hasCondition === false);
  assert.ok(conditional.length >= 4, `when 条件 case 应 ≥4 个，实际 ${conditional.length}`);
  assert.ok(fallback.length >= 1, '应有合法分支（无条件/else case）');
  assert.ok(/(成功|提交成功)/.test(cases.map(c => c.description).join('|')), '应有提交成功分支的 case 说明');

  const actions = cases.flatMap(c => c.actions || []);
  const byType = t => actions.filter(a => a.type === t);
  assert.ok(byType('show').length >= 3, `show 动作应 ≥3（错误提示 + 成功提示），实际 ${byType('show').length}`);
  assert.ok(byType('hide').length >= 2, `hide 动作应 ≥2（合法分支隐藏错误提示），实际 ${byType('hide').length}`);
  assert.ok(byType('focus').length >= 1, '非法分支应有 focus 聚焦输入框动作');
  const showTargets = byType('show').map(a => String(a.human || '')).join('|');
  const hideTargets = byType('hide').map(a => String(a.human || '')).join('|');
  const hintNames = widgets.filter(w => /请输入|请先|正确|成功|邮箱|手机|姓名|文字/.test(String(w.text || ''))).map(w => w.name);
  assert.ok(hintNames.some(n => showTargets.includes(n)), 'show 动作目标应包含错误/成功提示元件：' + showTargets.slice(0, 200));
  assert.ok(hintNames.some(n => hideTargets.includes(n)), 'hide 动作目标应包含错误提示元件：' + hideTargets.slice(0, 200));
  // 非法分支（条件 case）里必须有 show + focus；合法分支（else）里必须有 hide + show 成功
  const badCase = conditional.find(c => (c.actions || []).some(a => a.type === 'show') && (c.actions || []).some(a => a.type === 'focus'));
  assert.ok(badCase, '应存在“show 错误提示 + focus”的非法分支');
  const okCase = fallback.find(c => (c.actions || []).some(a => a.type === 'hide') && (c.actions || []).some(a => a.type === 'show'));
  assert.ok(okCase, '合法分支应同时有 hide 错误提示 + show 成功提示');

  // 条件解码：必填（GetWidgetText 比较空串）、长度（GetWidgetValueLength）、勾选（GetCheckState）、格式（STO 公式 contains）
  const conds = decodeCaseConditions(form.rpPath);
  const fns = new Set(conds.flatMap(c => c.fns));
  const stoText = conds.flatMap(c => c.sto).join('\n');
  assert.ok(fns.has('GetWidgetText'), '必填/文本条件应为原生 GetWidgetText 谓词');
  assert.ok(fns.has('GetWidgetValueLength'), 'minlength 应编译为原生 GetWidgetValueLength 谓词');
  assert.ok(fns.has('GetCheckState'), '复选框必填应编译为原生 GetCheckState 谓词');
  assert.ok(/GetWidgetText|GetWidgetValueLength|GetCheckState/.test([...fns].join(',')), '条件应包含原生可编辑谓词');
  assert.ok(conds.filter(c => c.hasOwnProperty('sto') && c.sto.some(s => s.includes('@'))).length >= 1, '邮箱格式条件应存在（含 @ 判定）');
  assert.ok(conds.some(c => c.sto.some(s => /charAt|indexOf/.test(s))), '手机号 pattern 应转换为字符判定公式（长度+前缀+第二位范围）');
  // 长度条件：GetWidgetValueLength 与数字比较（op 5/6/7/8 = > < >= <=）
  const lengthConds = conds.filter(c => c.fns.includes('GetWidgetValueLength'));
  assert.ok(lengthConds.some(c => c.ops.some(o => [5, 6, 7, 8].includes(o))), '长度谓词应带数字比较');

  // 降级 warning：type=url 无法用 Axure 原生谓词表达 → 必须在 warnings 里说明
  const warns = (form.data.warnings || []).join('\n') + '\n' + JSON.stringify(form.data.interactionSummary || {});
  assert.match(warns, /url|网址/i, '应给出 url 格式校验未生成的 warning');
});

// ───────────────────────── A4b-2 弹窗 ─────────────────────────
test('A4b-2 modal-overlay：多入口指向同一面板、遮罩 click hide、Esc 对应页面键盘事件、关闭复位动作', async () => {
  const { modal } = await convertFixtures();
  const rpJson = rpReadCli(modal.rpPath, ['--include-master-widgets']);
  assert.equal(rpJson.records.unparseable, 0, 'rp 记录应全部可解析');
  assert.equal(rpJson.counts.danglingRefs, 0, '不应有悬空引用');
  assert.equal(rpJson.problems.length, 0, 'rp-read 不应有 problems：' + JSON.stringify(rpJson.problems.slice(0, 2)));

  const panel = modalPanel(rpJson);
  assert.ok(panel, '应存在弹窗动态面板');
  const panelName = panel.name;
  const states = Array.isArray(panel.panel) ? panel.panel : ((panel.panel && panel.panel.states) || []);
  assert.ok(states.length >= 1, '弹窗面板应有状态');
  const stateBlob = JSON.stringify(states) + JSON.stringify((rpJson.containedWidgets || []).map(w => w.container));
  assert.ok(states.some(s => s.name) || /panel/.test(stateBlob), '面板状态应可读');

  const widgets = allWidgets(rpJson);
  const showOf = w => (w.interactions || []).flatMap(ix => (ix.cases || []).flatMap(c => (c.actions || []).filter(a => a.type === 'show')));
  const showText = a => String(a.human || '');
  // 多入口：≥2 个不同元件 click 后 show 同一个面板（lightbox）
  const triggerShows = widgets.filter(w => showOf(w).some(a => showText(a).includes(panelName) && /灯箱/.test(showText(a))));
  assert.ok(triggerShows.length >= 2, `应有 ≥2 个入口 show 同一弹窗面板（lightbox），实际 ${triggerShows.length} 个：${triggerShows.map(w => w.name).join('、')}`);
  for (const w of triggerShows) {
    assert.ok(showOf(w).some(a => showText(a).includes(panelName)), `${w.name} 的 show 目标应为弹窗面板 ${panelName}`);
  }

  // 遮罩 click hide：面板状态内的遮罩元件有 click → hide 面板（含隐藏自身或面板）
  const hideOf = w => (w.interactions || []).flatMap(ix => (ix.cases || []).flatMap(c => (c.actions || []).filter(a => a.type === 'hide')));
  // 遮罩是铺满视口的大底面（本夹具 1440×900），不是关闭按钮；按几何识别（按钮/图标都很小）
  const maskWidget = widgets.find(w => hideOf(w).some(a => showText(a).includes(panelName))
    && Number(w.w) >= 600 && Number(w.h) >= 300);
  assert.ok(maskWidget, '应存在遮罩元件（铺满视口的大底面）click → hide 弹窗面板的交互');
  assert.ok((maskWidget.interactions || []).some(ix => ix.event === 'OnClick' && (ix.cases || []).some(c => (c.actions || []).some(a => a.type === 'hide' && showText(a).includes(panelName)))));

  // Esc：页面级 OnKeyUp/OnKeyDown，动作 hide 面板
  const pageIx = (rpJson.pages || []).flatMap(p => p.interactions || []);
  const escIx = pageIx.find(ix => /OnKey(Up|Down)/.test(ix.event) && (ix.cases || []).some(c => (c.actions || []).some(a => a.type === 'hide' && showText(a).includes(panelName))));
  assert.ok(escIx, '页面级 OnKeyUp/OnKeyDown 应有 hide 弹窗面板动作');
  // Esc 条件：原生 KeyPressLiteral / GetKeyPressed（vendor 支持时）；不支持时必须有 warning 说明降级
  const conds = decodeCaseConditions(modal.rpPath);
  const hasKeyCond = conds.some(c => c.fns.includes('GetKeyPressed') || c.classes.includes('KeyPressLiteral'));
  const warnText = (modal.data.warnings || []).join('\n') + '\n' + JSON.stringify(modal.data.interactionSummary || {});
  assert.ok(hasKeyCond || /Esc|按键|键盘/i.test(warnText), 'Esc 若没有被原生按键条件精确限定，必须在 warnings 中写明降级');
  if (!hasKeyCond) {
    const escWarn = (modal.data.warnings || []).find(w => /Esc|OnKeyUp|按键/.test(String(w)));
    assert.ok(escWarn, 'warnings（供用户/验收可见）必须包含 Esc 降级说明：' + warnText.slice(0, 300));
  }

  // 关闭复位：set-text 复位输入框初始值、set-check 复位复选框、set-selected 复位下拉框
  const acts = decodeActionTargets(modal.rpPath);
  assert.ok(acts.some(a => a.fn === 'SetWidgetFormText' && a.targetName && /联系人|输入框/.test(a.targetName) && String(a.value) === '李四'), '关闭动作应 set-text 复位联系人输入框为初始值「李四」');
  assert.ok(acts.some(a => a.fn === 'SetCheckState' && a.targetName), '关闭动作应 set-check 复位复选框');
  assert.ok(acts.some(a => a.fn === 'SetSelectedOption' && a.targetName), '关闭动作应 set-selected 复位下拉框');
  // 至少两个关闭入口（关闭按钮 / 遮罩 / Esc）携带复位动作
  const resetCount = acts.filter(a => ['SetWidgetFormText', 'SetCheckState', 'SetSelectedOption'].includes(a.fn)).length;
  assert.ok(resetCount >= 6, `复位动作应覆盖多个关闭入口（≥6 条），实际 ${resetCount}`);
});

// M2 表格 / 中继器「可交互数据」验收断言：
// ① 含按钮/链接/输入/下拉的表格不再整表跳过——转成原生 Repeater，行内控件成为行模板内
//    独立元件（按钮/链接保留名字与点击动作，open-link 尽量带 [[Item.ColumnN]]；输入/下拉成为
//    行模板内原生控件），DataSet 列/行数正确、OnBeforeItemLoad 绑定仍在、dangling 0。
// ② 行交互：行按钮/链接 click、展开行 OnItemLoad + when 条件 show/hide 明细、表头点击
//    repeater-sort、筛选 chips repeater-filter / remove-filter、页码 set-repeater-page；
//    未还原的行为逐条进 warning（nativeRepeaters[].warnings 与响应 warnings）。
// ③ Axure 9：不支持原生中继器行交互时，响应必须明确说明（不静默降级）。
// 本测试用隔离实例（随机 PORT + 临时 PROTO_DATA/PROTO_OUT/PROTO_API_TOKEN + PROTO_USAGE_DISABLED=1），
// 跑真实转换得到 .rp 后用 rp-read 读回结构；测完清理进程与临时目录。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

let iso, port, child, base, childErr = '';
const H = () => ({ 'Content-Type': 'application/json', 'X-Caiye-Token': 'm2-repeater-token' });

before(async () => {
  iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-m2-repeater-'));
  fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
  port = await freePort();
  const py = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
  const pySite = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';
  const hasPy = fs.existsSync(py);
  if (hasPy) fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: py }));
  child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
      PROTO_API_TOKEN: 'm2-repeater-token', PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
      PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
      ...(hasPy ? { PYTHONPATH: [pySite, process.env.PYTHONPATH].filter(Boolean).join(':'), ZEE_PYTHON: py } : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', b => { childErr += String(b); });
  base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) break;
    try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  assert.ok(up, '隔离 server 未启动\n' + childErr.slice(-1500));
});

after(async () => {
  try { if (child && child.exitCode === null) child.kill('SIGTERM'); } catch {}
  await sleep(300);
  try { if (iso) fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
});

const convert = async (fixture, rpVersion = 11) => {
  const html = fs.readFileSync(path.join(DIR, 'tests', 'fixtures', fixture), 'utf8');
  const r = await fetch(base + '/api/import-html', {
    method: 'POST', headers: H(),
    body: JSON.stringify({ html, name: fixture, rpVersion }), signal: AbortSignal.timeout(240000),
  });
  const t = await r.text();
  let data; try { data = JSON.parse(t); } catch { data = { ok: false, error: t.slice(0, 400) }; }
  return { status: r.status, data };
};

const fieldOf = (node, key) => node?.entries?.find(([k]) => k.text === key)?.[1];
const listOf = node => node?.items ?? [];
const widgetName = node => fieldOf(fieldOf(node?.body, 'name-block'), 'text')?.text ?? '';

// 直接解析 .rp：取每个 Repeater 的 DataSet 列名/行值、事件列表（含 case 条件是否挂上）。
const rawRepeaters = async (rpPath) => {
  const { readRecords } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/rp-records.mjs')).href);
  const { parsePayload, field } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/parse-payload.mjs')).href);
  const out = [];
  for (const rec of readRecords(fs.readFileSync(rpPath)).filter(r => r.className === 'Axure:Page')) {
    const graph = parsePayload(rec);
    for (const rep of [...graph.objects.values()].filter(o => o.className === 'Axure:DiagramObject:Repeater')) {
      const data = graph.objects.get(field(rep.body, 'Data').value);
      const columns = [];
      for (const item of listOf(field(data.body, 'columns'))) {
        const prop = graph.objects.get(item.value);
        columns.push(field(prop.body, 'name').text);
      }
      const rows = [];
      for (const item of listOf(field(data.body, 'rows'))) {
        const row = graph.objects.get(item.value);
        const values = [];
        for (const el of listOf(field(row.body, 'elements'))) {
          const element = graph.objects.get(el.value);
          const v = field(element.body, 'value');
          values.push(typeof v?.text === 'string' ? v.text : (v?.value ?? ''));
        }
        rows.push(values);
      }
      const ixMap = field(rep.body, 'InteractionMap');
      const events = [];
      if (ixMap) {
        const collect = (id, out = new Set()) => {
          if (!id || out.has(id) || !graph.objects.has(id)) return out;
          out.add(id);
          const walk = n => {
            if (!n || typeof n !== 'object') return;
            if (n.tag === 3) { collect(n.value, out); return; }
            if (n.tag === 1 && n.entries) for (const [, v] of n.entries) walk(v);
            else if (n.tag === 2 && n.items) n.items.forEach(walk);
          };
          walk(graph.objects.get(id).body);
          return out;
        };
        const ids = collect(ixMap.value);
        const objs = [...ids].map(id => graph.objects.get(id)).filter(Boolean);
        for (const ev of objs.filter(o => o.className === 'Axure:InteractionEvent')) {
          events.push({ eventType: field(ev.body, 'event-type').value });
        }
      }
      out.push({ name: widgetName(rep), columns, rows, events });
    }
  }
  return out;
};

const actionsOf = widget => (widget?.interactions || []).flatMap(ix => (ix.cases || []).flatMap(c => (c.actions || []).map(a => ({ ...a, _event: ix.event, _case: c }))));

test('A2-1 table-with-links：含链接/按钮/输入/下拉的表格转成原生 Repeater，行内控件独立并绑定行数据', { timeout: 300000 }, async () => {
  const { status, data } = await convert('table-with-links.html', 11);
  assert.equal(status, 200, JSON.stringify(data).slice(0, 300) + ' / ' + childErr.slice(-800));
  assert.equal(data.ok, true, 'table-with-links v11 转换应成功: ' + JSON.stringify(data).slice(0, 500));
  const rep = (data.nativeRepeaters || []).find(r => r.ok);
  assert.ok(rep, '应物化出至少一个中继器: ' + JSON.stringify(data.nativeRepeaters || []).slice(0, 400));
  assert.equal(rep.columns, 6, 'DataSet 应有 6 列（编号/名称/状态/操作/备注/标记）');
  assert.equal(rep.rows, 3, 'DataSet 应有 3 行数据（不含表头）');
  assert.ok(data.rpPath && fs.existsSync(data.rpPath), '响应应给出 rpPath');

  const { readRp } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs')).href);
  const rp = readRp(fs.readFileSync(data.rpPath), { full: true, path: data.rpPath, includeMasterWidgets: true });
  assert.equal(rp.records.unparseable, 0, 'rp 应可解析');
  assert.equal(rp.counts.danglingRefs, 0, '不应有悬空引用');
  assert.equal((rp.problems || []).length, 0, 'rp-read problems 应为 0：' + JSON.stringify(rp.problems || []).slice(0, 400));

  const pageWidgets = rp.pages.flatMap(p => p.widgets || []);
  const repeaters = pageWidgets.filter(w => w.type === 'Repeater');
  assert.equal(repeaters.length, 1, '应恰有 1 个原生 Repeater');
  const repWidget = repeaters[0];

  // DataSet 列名/行值
  const raw = await rawRepeaters(data.rpPath);
  assert.equal(raw.length, 1);
  assert.deepEqual(raw[0].columns, ['Column1', 'Column2', 'Column3', 'Column4', 'Column5', 'Column6'], '中文表头列应规范化为 ASCII 列名 Column1..6');
  assert.equal(raw[0].rows.length, 3);
  assert.deepEqual(raw[0].rows[0].slice(0, 3), ['A-001', '第一行数据', '进行中'], '行数据应写入 DataSet（控件文字不混入单元格数据）');
  assert.equal(raw[0].rows[1][0], 'A-002');
  assert.equal(raw[0].rows[2][0], 'A-003');

  // 行文本绑定：OnBeforeItemLoad（291）仍在，每列一条 SetWidgetRichText
  assert.ok(raw[0].events.some(e => e.eventType === 291), '中继器应有 OnBeforeItemLoad（event-type 291）');
  assert.ok(repWidget.interactions.some(ix => ix.event === 'OnBeforeItemLoad' && ix.cases.some(c => c.actions.length >= 6)),
    'OnBeforeItemLoad 应绑定 6 列文本');

  // 行模板内独立控件：链接/按钮保留名字与点击动作，open-link URL 带 [[Item.Column1]] 行数据
  const template = (rp.containedWidgets || []).filter(w => (w.container || []).some(c => /行模板/.test(c)));
  assert.ok(template.length >= 6, '行模板内应有列单元格 + 链接/按钮/输入/下拉独立元件，实际 ' + template.length);
  const templateActions = template.flatMap(w => actionsOf(w));
  const links = templateActions.filter(a => a.type === 'link');
  assert.ok(links.length >= 2, '行模板内应有链接/按钮的 open-link 动作（查看 + 编辑），实际 ' + links.length);
  const linkHumans = links.map(a => String(a.human || '')).join('\n');
  assert.match(linkHumans, /orders\/\[\[Item\.Column1\]\]/, '查看链接应携带当前行数据：' + linkHumans.slice(0, 300));
  assert.match(linkHumans, /orders\/\[\[Item\.Column1\]\]\/edit/, '编辑按钮应携带当前行数据：' + linkHumans.slice(0, 300));
  // 动作在行模板元件上，且事件为 OnClick
  assert.ok(links.every(a => a._event === 'OnClick'), '链接/按钮动作应挂在 OnClick 上');
  // 链接按钮本身是独立元件，不是被吞进单元格文字
  const templateNames = template.map(w => w.name).filter(Boolean);
  assert.ok(templateNames.some(n => /查看/.test(n)), '应保留「查看」链接元件：' + templateNames.join('、'));
  assert.ok(templateNames.some(n => /编辑/.test(n)), '应保留「编辑」按钮元件：' + templateNames.join('、'));

  // 输入框/下拉框转成行模板内原生控件
  const templateTypes = template.map(w => w.type);
  assert.ok(templateTypes.includes('TextBox'), '行内 input 应转为行模板内原生输入框（TextBox），实际：' + templateTypes.join('、'));
  assert.ok(templateTypes.includes('ComboBox') || templateTypes.includes('ListBox'), '行内 select 应转为行模板内原生下拉框（ComboBox），实际：' + templateTypes.join('、'));

  // 这些控件不应再以原表格形状残留在页面上：行模板外不应有第二个「查看/编辑」或原始表格行组
  const outsideNames = pageWidgets.map(w => w.name).filter(Boolean);
  assert.ok(!outsideNames.includes(rep.name.replace(/ 中继器$/, '')), '原「表格 N」组应被中继器替换，不残留：' + outsideNames.filter(n => /^表格/.test(n)).join('、'));
  assert.equal((data.nativeTables || []).length, 0, '成功转成中继器后不应再回报原生表格');
});

test('A2-2 repeater-row-action：行按钮/展开行/排序/筛选/分页与未还原 warning', { timeout: 300000 }, async () => {
  const { status, data } = await convert('repeater-row-action.html', 11);
  assert.equal(status, 200, JSON.stringify(data).slice(0, 300) + ' / ' + childErr.slice(-800));
  assert.equal(data.ok, true, 'repeater-row-action v11 转换应成功: ' + JSON.stringify(data).slice(0, 500));
  const rep = (data.nativeRepeaters || []).find(r => r.ok);
  assert.ok(rep, '应物化出中继器: ' + JSON.stringify(data.nativeRepeaters || []).slice(0, 400));
  assert.equal(rep.rows, 5, '隐藏的明细行不应计入 DataSet 行数，应只有 5 个数据行');
  assert.equal(rep.columns, 7, '列应为 5 列数据 + Expanded + Detail1');
  // 交互摘要口径：中继器自动生成的交互（排序/分页/筛选/行绑定）单列 repeaterAuto，并在 warnings 说明
  const ixs = data.interactionSummary || {};
  assert.ok(Number(ixs.repeaterAuto) > 0, 'interactionSummary.repeaterAuto 应 > 0：' + JSON.stringify(ixs).slice(0, 300));
  assert.ok((data.warnings || []).some(w => /中继器交互.*由「表格→中继器」自动生成/.test(String(w))), 'warnings 应说明中继器自动生成交互不计入源页面 converted');

  const { readRp } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs')).href);
  const rp = readRp(fs.readFileSync(data.rpPath), { full: true, path: data.rpPath, includeMasterWidgets: true });
  assert.equal(rp.counts.danglingRefs, 0, '不应有悬空引用');
  assert.equal((rp.problems || []).length, 0, 'rp-read problems 应为 0：' + JSON.stringify(rp.problems || []).slice(0, 500));

  const pageWidgets = rp.pages.flatMap(p => p.widgets || []);
  const repWidget = pageWidgets.find(w => w.type === 'Repeater');
  assert.ok(repWidget, '应有原生 Repeater');
  const repName = repWidget.name;

  const raw = await rawRepeaters(data.rpPath);
  assert.deepEqual(raw[0].columns, ['Column1', 'Column2', 'Column3', 'Column4', 'Column5', 'Expanded', 'Detail1']);
  assert.equal(raw[0].rows.length, 5);
  assert.equal(raw[0].rows[0][0], 'T-001');
  assert.equal(raw[0].rows[0][5], '0', 'Expanded 列默认应为 0（收起）');
  assert.match(raw[0].rows[0][6], /T-001 因等待物料到货延期一天/, '隐藏明细行文本应进入 Detail1 列：' + raw[0].rows[0][6]);
  assert.match(raw[0].rows[4][6], /T-005 待图纸会审后确认/);

  // 行展开：OnItemLoad（289）带 when 条件 show/hide 明细
  const itemLoad = repWidget.interactions.find(ix => ix.event === 'OnItemLoad');
  assert.ok(itemLoad, '中继器应有 OnItemLoad 事件（行展开条件显隐）');
  assert.ok(itemLoad.cases.length >= 2, 'OnItemLoad 应有条件分支与 else 分支');
  const condCase = itemLoad.cases.find(c => c.hasCondition === true);
  assert.ok(condCase, 'OnItemLoad 应有带条件（when）的 case');
  assert.match(String(condCase.conditionText || ''), /Item\.Expanded/, 'when 条件应判断 Item.Expanded：' + condCase.conditionText);
  assert.ok(condCase.actions.some(a => a.type === 'show'), '条件成立应 show 行明细');
  assert.ok(itemLoad.cases.some(c => c.hasCondition === false && c.actions.some(a => a.type === 'hide')), 'else 分支应 hide 行明细');

  // 行模板内控件
  const template = (rp.containedWidgets || []).filter(w => (w.container || []).some(c => /行模板/.test(c)));
  const templateActions = template.flatMap(w => actionsOf(w));
  const linkActions = templateActions.filter(a => a.type === 'link');
  const linkHumans = linkActions.map(a => String(a.human || '')).join('\n');
  assert.match(linkHumans, /tasks\/\[\[Item\.Column1\]\]/, '行按钮「详情」open-link 应携带 [[Item.Column1]]：' + linkHumans.slice(0, 300));
  assert.match(linkHumans, /tasks\/\[\[Item\.Column1\]\]\/log/, '行链接「日志」open-link 应携带 [[Item.Column1]]：' + linkHumans.slice(0, 300));
  const toggle = templateActions.find(a => a.type === 'toggle');
  assert.ok(toggle, '行内「展开」按钮应有 toggle 动作');
  const detailWidget = template.find(w => /明细/.test(w.name || ''));
  assert.ok(detailWidget, '行模板内应有默认隐藏的行明细元件（名字含「明细」）');
  assert.ok(String(toggle.human || '').includes(detailWidget.name), '展开按钮 toggle 目标应指向行明细元件：' + toggle.human);
  assert.ok(template.filter(w => w.name === detailWidget.name).length === 1);

  // 表头点击 → repeater-sort（排序按钮在提升后的表头层里，仍可点）
  const sortActions = pageWidgets.flatMap(w => actionsOf(w)).filter(a => a.type === 'repeater-sort');
  assert.ok(sortActions.length >= 2, '两个可排序表头应各有 repeater-sort 动作，实际 ' + sortActions.length);
  for (const a of sortActions) {
    assert.equal(a.repeater, repName, '排序目标应是该中继器：' + a.human);
    assert.match(String(a.column || ''), /^Column[0-9]+$/, '排序列应是 DataSet 的 ASCII 列名：' + a.column);
    assert.equal(a.ascending, true, 'data-sort="asc" 应写为升序');
    assert.equal(a.removeAll, true, '表头排序应清除旧排序');
  }

  // 筛选 chips → repeater-filter / remove-filter
  const filterActions = pageWidgets.flatMap(w => actionsOf(w));
  const filters = filterActions.filter(a => a.type === 'repeater-filter');
  assert.equal(filters.length, 2, '两个状态 chip 应各生成 repeater-filter，实际 ' + filters.length);
  for (const a of filters) {
    assert.equal(a.repeater, repName);
    assert.equal(a.column, 'Column3', '状态列是第 3 列 → Column3');
    assert.ok(['进行中', '已完成'].includes(a.filter), '过滤值应是 chip 的 data-filter-value：' + a.filter);
    assert.equal(a.removeOthers, true, 'chip 单选筛选应替换旧过滤');
  }
  const removeFilters = filterActions.filter(a => a.type === 'remove-filter');
  assert.ok(removeFilters.some(a => a.removeAll === true), '「全部」chip 应生成 remove-filter removeAll');

  // 分页 → set-repeater-page（页码 / 上一页 / 下一页）
  const pageActions = pageWidgets.flatMap(w => actionsOf(w)).filter(a => a.type === 'set-repeater-page');
  assert.ok(pageActions.length >= 4, '分页器应有 4 个 set-repeater-page 动作（上一页/1/2/下一页），实际 ' + pageActions.length);
  assert.ok(pageActions.every(a => a.repeater === repName), '分页动作应指向该中继器');
  assert.ok(pageActions.some(a => a.pageType === 'value' && a.page === '1'));
  assert.ok(pageActions.some(a => a.pageType === 'value' && a.page === '2'));
  assert.ok(pageActions.some(a => a.pageType === 'next'));
  assert.ok(pageActions.some(a => a.pageType === 'previous'));

  // 未还原行为逐条 warning：行内「导出」按钮的任意 JS 点击行为无法静态还原
  assert.ok(Array.isArray(rep.warnings) && rep.warnings.length >= 1, '中继器报告应有逐条 warnings：' + JSON.stringify(rep).slice(0, 400));
  const repWarnText = rep.warnings.map(w => typeof w === 'string' ? w : JSON.stringify(w)).join('\n');
  assert.match(repWarnText, /导出/, 'warning 应指出行内「导出」按钮的位置/控件：' + repWarnText.slice(0, 400));
  assert.match(repWarnText, /点击|onclick|未还原|无法还原|行为/, 'warning 应说明原因：' + repWarnText.slice(0, 400));
  assert.ok(Array.isArray(data.warnings) && data.warnings.some(w => /导出|行内控件|点击行为/.test(w)),
    '转换响应 warnings 也应透出中继器未还原项：' + JSON.stringify(data.warnings || []).slice(0, 400));
});

test('A2-2b Axure 9：不支持原生中继器行交互时明确说明，不静默降级', { timeout: 300000 }, async () => {
  const { status, data } = await convert('repeater-row-action.html', 9);
  assert.equal(status, 200, JSON.stringify(data).slice(0, 300));
  assert.equal(data.ok, true, 'Axure 9 仍应转换成功（按形状组还原）: ' + JSON.stringify(data).slice(0, 400));
  const warns = (data.warnings || []).join('\n');
  assert.match(warns, /Axure\s*9/, '响应应明确指出 Axure 9 不支持原生中继器行交互：' + warns.slice(0, 400));
  assert.match(warns, /中继器|行交互|排序|筛选|分页|展开/, '说明应提到丢失的能力：' + warns.slice(0, 400));
  const { readRp } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs')).href);
  const rp = readRp(fs.readFileSync(data.rpPath), { full: true, path: data.rpPath });
  assert.equal(rp.pages.flatMap(p => p.widgets || []).filter(w => w.type === 'Repeater').length, 0, 'Axure 9 不应出现原生 Repeater');
});

// 把 HTML 里提取的表格模型物化成 Axure 11 原生 Repeater（中继器）：克隆 rp11-controls.rp 的 Repeater 实例，
// 用表头文本建 DataSet 列、用数据行建 DataSet 行，并按列重建行模板（每列一个 [[Item.列名]] 绑定控件）。
// 表头原组提升为独立 Layer，原「表格 N」组其余部分删除；调用方保证只在开关打开且版本 11 时进来。
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { readRecords, encodeRecord, replaceRecord } from './rp-records.mjs';
import { parsePayload, encodePayload, field } from './parse-payload.mjs';
import { closureOf, cloneInto } from './clone-closure.mjs';
import { cloneLibraryWidget } from './clone-library-widget.mjs';
import { readRp } from './rp-read.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, '..', 'templates', 'rp11-controls.rp');
const REPEATER_WIDGET = '#38';

const pageRecord = buf => readRecords(buf).find(r => r.className === 'Axure:Page');
const intern = (strings, text) => {
  let i = strings.indexOf(text);
  if (i < 0) { i = strings.length; strings.push(text); }
  return i + 1;
};
const str = (strings, text) => ({ tag: 8, value: intern(strings, text), text });
const int = value => ({ tag: 5, value });
const bool = value => ({ tag: 0x19, value });
const guid = value => ({ tag: 0x11, value });
const ref = value => ({ tag: 3, value });
const list = items => ({ tag: 2, items });
const id22 = value => ({ tag: 0x16, value });
const newId = (graph) => { graph.roots.find(n => n.tag === 0x1e).values.push(randomBytes(16).toString('hex')); return graph.roots.find(n => n.tag === 0x1e).values.length; };
const addObject = (graph, strings, className, body) => {
  const id = newId(graph);
  const object = { tag: 9, id, classIndex: intern(strings, className), className, body };
  graph.objects.set(id, object);
  graph.roots.splice(graph.roots.length - 1, 0, object);
  return object;
};
const nameOf = o => { const nb = field(o.body ?? {}, 'name-block'); return nb ? (field(nb, 'text')?.text ?? '') : ''; };
// HTML 生成的形状与库控件的几何属性代码不同，统一按低 30 位识别。
const propValue = (graph, shape, code) => {
  const style = graph.objects.get(field(shape.body, 'MyStyle')?.value);
  if (!style) return null;
  const item = field(style.body, 'PropList')?.items?.find(node => (field(node, 'DOAName').value & 0x3fffffff) === code);
  return item ? field(item, 'Value') : null;
};
const shapeXY = (graph, shape) => {
  const xy = propValue(graph, shape, 101) ?? propValue(graph, shape, 69);
  if (!xy) return null;
  // xy 是 {tag:1, entries:[[{text:'X'}, node], ...]}，需按 key 取；直接 xy.X 恒为 undefined，
  // 会让中继器静默退回 DOM 坐标（带页面偏移）而不对齐表头。
  const x = field(xy, 'X')?.value;
  const y = field(xy, 'Y')?.value;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
};
// 容器子对象字段名有两种：Layer/组用 DiagramObjects，页面 Diagram 与中继器行模板用 diagram-objects。
const childrenNode = object => (object.body && object.body.entries ? (field(object.body, 'DiagramObjects') ?? field(object.body, 'diagram-objects')) : undefined);
const childIds = (graph, object) => (childrenNode(object)?.items ?? [])
  .filter(item => item.tag === 3 && graph.objects.has(item.value)).map(item => item.value);
const findLayer = (graph, name) => [...graph.objects.values()].find(o =>
  o.className === 'Axure:DiagramObject:Layer' && nameOf(o) === name);
const findChildLayer = (graph, parent, includes) => childIds(graph, parent)
  .map(id => graph.objects.get(id))
  .find(o => o?.className === 'Axure:DiagramObject:Layer' && nameOf(o).includes(includes));
const collectRefs = (graph, id, out = new Set()) => {
  if (out.has(id) || !graph.objects.has(id)) return out;
  out.add(id);
  const object = graph.objects.get(id);
  for (const [key, value] of object.body?.entries ?? []) {
    if (value.tag === 3 && graph.objects.has(value.value)) collectRefs(graph, value.value, out);
    if (value.tag === 2) for (const item of value.items ?? []) if (item.tag === 3 && graph.objects.has(item.value)) collectRefs(graph, item.value, out);
  }
  return out;
};
const removeDeep = (graph, id) => {
  const ids = collectRefs(graph, id);
  for (const object of graph.objects.values()) {
    const listNode = childrenNode(object);
    if (listNode?.items) listNode.items = listNode.items.filter(item => !(item.tag === 3 && ids.has(item.value)));
  }
  graph.roots = graph.roots.filter(node => !(node.tag === 9 && ids.has(node.id)));
  for (const id2 of ids) graph.objects.delete(id2);
};
const detachFromParent = (graph, childId) => {
  for (const object of graph.objects.values()) {
    const listNode = childrenNode(object);
    if (listNode?.items) listNode.items = listNode.items.filter(item => !(item.tag === 3 && item.value === childId));
  }
};
const pageDiagramId = graph => {
  const page = [...graph.objects.values()].find(o => o.className === 'Axure:Page');
  return field(page.body, 'diagram').value;
};
const setParentDiagram = (graph, object, diagramId) => {
  const dict = field(field(object.body, 'name-block'), 'property-dictionary');
  if (dict) field(dict, 'parent-diagram-id').value = diagramId;
};


// 库控件的行模板形状不带富文本；绑定列必须有 RichTextBlock，按 rp11 控件库 #297 的编码补一个。
const makeRichText = (strings, { text, label, objectId, diagramId }) => {
  const key = k => str(strings, k);
  const run = { tag: 1, entries: [
    [key('Type'), str(strings, 'Axure:AttributedString:AxRun')],
    [key('Text'), str(strings, text)],
    [key('Family'), str(strings, 'Arial')],
    [key('Size'), { tag: 6, value: 9.75 }],
    [key('Weight'), int(400)],
    [key('Style'), int(0)],
    [key('Stretch'), int(5)],
    [key('Underline'), bool(false)],
    [key('Color'), int(4287401100)],
    [key('Baseline'), int(0)],
    [key('CharacterSpacing'), int(0)],
    [key('Strikethrough'), bool(false)],
  ] };
  const paragraph = { tag: 1, entries: [
    [key('Wrapping'), int(0)],
    [key('Trimming'), int(0)],
    [key('HorizontalAlignment'), int(0)],
    [key('LineSpacing'), int(0)],
    [key('ListInfo'), { tag: 1, entries: [[key('IndentLevel'), int(0)], [key('ListType'), int(0)]] }],
    [key('Inlines'), { tag: 2, items: [run] }],
  ] };
  const version = { tag: 1, entries: [[key('Major'), int(11)], [key('Minor'), int(0)], [key('Build'), int(0)], [key('Revision'), int(0)]] };
  return { tag: 1, entries: [
    [key('*type'), str(strings, 'rich-text-block')],
    [key('attributed-string'), { tag: 1, entries: [[key('Version'), version], [key('Paragraphs'), { tag: 2, items: [paragraph] }]] }],
    [key('property-dictionary'), { tag: 1, entries: [
      [key('type'), str(strings, 'rich-text-object')],
      [key('diagram-object-label'), str(strings, label)],
      [key('text-object-id'), int(objectId)],
      [key('parent-diagram-id'), int(diagramId)],
      [key('parent-panel-diagram-name'), str(strings, '')],
      [key('parent-panel-name'), str(strings, '')],
    ] }],
  ] };
};
const ensureRowText = (graph, strings, shape, label, diagramId) => {
  if (field(shape.body, 'RichTextBlock')) return;
  const index = shape.body.entries.findIndex(([node]) => node.text === 'AutoFitHeight');
  const node = makeRichText(strings, { text: ' ', label, objectId: shape.id, diagramId });
  shape.body.entries.splice(index < 0 ? shape.body.entries.length : index, 0, [str(strings, 'RichTextBlock'), node]);
};

// 删除旧列/行后，模板对象里仍可能有槽指向已删对象（带交互的页面会出现）。这些槽在
// Axure 自身文件里是「全零 GUID 哨兵」；把指向已删对象的引用归到零哨兵，避免最终
// three-zeros 检查报 sentinelSlotsNonZero。
const pruneDanglingRefs = (graph) => {
  const vals = graph.roots.find(n => n.tag === 0x1e).values;
  let zeroIndex = vals.findIndex(v => /^0+$/.test(v));
  if (zeroIndex < 0) { vals.push('0'.repeat(32)); zeroIndex = vals.length - 1; }
  const zeroRef = zeroIndex + 1;
  const walk = node => {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.tag === 3) {
      const value = node.value;
      if (!graph.objects.has(value) && value >= 1 && value <= vals.length && !/^0+$/.test(vals[value - 1])) node.value = zeroRef;
      return;
    }
    if (node.tag === 1 && node.entries) { node.entries.forEach(([key, value]) => { walk(key); walk(value); }); return; }
    if (node.tag === 2 && node.items) node.items.forEach(walk);
    if (node.body) walk(node.body);
  };
  graph.roots.forEach(walk);
  return zeroRef;
};

const cellText = (cell) => {
  if (!cell) return '';
  if (typeof cell === 'string') return cell.trim();
  return (cell.runs ?? []).map(run => run.text ?? '').join('').trim();
};

// Axure 的行文本绑定不是“把 [[Item.列名]] 写成 RichTextBlock 里的普通文字”：官方导出只会把普通
// 文字原样放进 axure-repeater-template，模板里仍是字面量。真值来自 Repeater 的 OnBeforeItemLoad
// （event-type 291）交互 —— rp11-controls.rp #38 的控件库中继器就是每列一条 SetWidgetRichText：
// FCall(SetWidgetRichText, [DiagramObjectPathLiteral, StringLiteral([[Item.列名]]), BooleanLiteral(True)])，
// StringLiteral 的 variable-identifiers 挂一个 TextVariableIdentifier（Id=列变量 GUID，Name=Item.列名），
// repeater-scope 指向该中继器的 DataSet；目标路径与 DataSetProp.linked-widget-path 共用同一个
// DiagramObjectPath（object-id 指向行模板形状）。这里按同一结构为每列重建动作。
const interactionObject = o => /^Axure:(?:Interaction|Interation|Expr:|Tree$|Node$)/.test(o?.className ?? '');
// 删掉库模板自带的旧行载入交互。只收交互类对象：沿引用深走时不能把 StringLiteral.repeater-scope
// 指向的 DataSet、DiagramObjectPathLiteral 指向的行路径一起删掉。
const removeInteractionTree = (graph, rootId) => {
  const root = graph.objects.get(rootId);
  if (!root || !interactionObject(root)) return;
  const removed = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.tag === 3) {
      const target = graph.objects.get(node.value);
      if (target && interactionObject(target) && !removed.has(target.id)) { removed.add(target.id); walk(target.body); }
      return;
    }
    if (node.tag === 1 && node.entries) for (const pair of node.entries) { walk(pair[0]); walk(pair[1]); }
    else if (node.tag === 2 && node.items) for (const item of node.items) walk(item);
  };
  removed.add(root.id); walk(root.body);
  for (const object of graph.objects.values()) {
    const listNode = childrenNode(object);
    if (listNode?.items) listNode.items = listNode.items.filter(it => !(it.tag === 3 && removed.has(it.value)));
  }
  graph.roots = graph.roots.filter(node => !(node.tag === 9 && removed.has(node.id)));
  for (const id of removed) graph.objects.delete(id);
};
// columns: [{ name, varId (列变量 GUID 索引，DataSetProp.variable-id 与 Element.column-id 同值), pathId }]
const buildItemLoadInteraction = (graph, strings, { dataSet, columns, nullRef }) => {
  const body = pairs => ({ tag: 1, entries: pairs });
  const zeroGuid = guid(nullRef);
  const tree = addObject(graph, strings, 'Axure:Tree', body([[str(strings, 'children'), list([])]]));
  tree.body.entries.push([str(strings, 'tree'), ref(tree.id)]);
  const eventNode = addObject(graph, strings, 'Axure:Node', body([
    [str(strings, 'children'), list([])], [str(strings, 'parent-node'), ref(tree.id)], [str(strings, 'tree'), ref(tree.id)],
  ]));
  const caseNode = addObject(graph, strings, 'Axure:Node', body([
    [str(strings, 'children'), list([])], [str(strings, 'parent-node'), ref(eventNode.id)], [str(strings, 'tree'), ref(tree.id)],
  ]));
  field(tree.body, 'children').items.push(ref(eventNode.id));
  field(eventNode.body, 'children').items.push(ref(caseNode.id));
  const event = addObject(graph, strings, 'Axure:InteractionEvent', body([
    [str(strings, 'Disabled'), bool(false)],
    [str(strings, 'event-type'), int(291)],
    [str(strings, 'master-containing-raised-event'), { tag: 0x10, values: [0, nullRef] }],
    [str(strings, 'raised-event-id'), zeroGuid],
    [str(strings, 'variable-id'), zeroGuid],
  ]));
  const kase = addObject(graph, strings, 'Axure:InteractionCase', body([
    [str(strings, 'Disabled'), bool(false)],
    [str(strings, 'Description'), str(strings, '')],
    [str(strings, 'Condition'), { tag: 3, value: nullRef }],
    [str(strings, 'IsNewIfGroup'), bool(false)],
  ]));
  const payloads = [[eventNode, event], [caseNode, kase]];
  for (const col of columns) {
    const pathLiteral = addObject(graph, strings, 'Axure:Expr:DiagramObjectPathLiteral', body([
      [str(strings, 'value'), ref(col.pathId)],
    ]));
    const stringLiteral = addObject(graph, strings, 'Axure:Expr:StringLiteral', body([
      [str(strings, 'value'), str(strings, `[[Item.${col.name}]]`)],
      [str(strings, 'variable-identifiers'), list([])],
      [str(strings, 'repeater-scope'), ref(dataSet.id)],
      [str(strings, 'TargetRepeaterScope'), { tag: 3, value: nullRef }],
    ]));
    const variable = addObject(graph, strings, 'Axure:Expr:TextVariableIdentifier', body([
      [str(strings, 'Id'), guid(col.varId)],
      [str(strings, 'Name'), str(strings, `Item.${col.name}`)],
      [str(strings, 'Expr'), ref(stringLiteral.id)],
      [str(strings, 'TargetOverride'), bool(false)],
    ]));
    field(stringLiteral.body, 'variable-identifiers').items.push(ref(variable.id));
    const plain = addObject(graph, strings, 'Axure:Expr:BooleanLiteral', body([
      [str(strings, 'value'), str(strings, 'True')],
    ]));
    const call = addObject(graph, strings, 'Axure:Expr:FCall', body([
      [str(strings, 'function-name'), str(strings, 'SetWidgetRichText')],
      [str(strings, 'args'), list([ref(pathLiteral.id), ref(stringLiteral.id), ref(plain.id)])],
    ]));
    const block = addObject(graph, strings, 'Axure:Expr:Block', body([
      [str(strings, 'subexpressions'), list([ref(call.id)])],
    ]));
    const action = addObject(graph, strings, 'Axure:InterationActionSetFunction', body([
      [str(strings, 'Disabled'), bool(false)],
      [str(strings, 'action'), ref(block.id)],
      [str(strings, 'SetFunction'), str(strings, 'SetWidgetRichText')],
    ]));
    const actionNode = addObject(graph, strings, 'Axure:Node', body([
      [str(strings, 'children'), list([])], [str(strings, 'parent-node'), ref(caseNode.id)], [str(strings, 'tree'), ref(tree.id)],
    ]));
    field(caseNode.body, 'children').items.push(ref(actionNode.id));
    payloads.push([actionNode, action]);
  }
  const nodeTable = body(payloads.map(([node, payload]) => [ref(node.id), ref(payload.id)]));
  return addObject(graph, strings, 'Axure:InteractionTreeMap', body([
    [str(strings, 'node-table'), nodeTable],
    [str(strings, 'tree'), ref(tree.id)],
    [str(strings, 'PackageMode'), bool(false)],
  ]));
};
const uniqueNames = (names) => {
  const seen = new Map();
  return names.map((name, index) => {
    const base = name || `列 ${index + 1}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base}${count}`;
  });
};

export function applyRepeaterTableModels(buffer, models, { rpVersion = 11 } = {}) {
  const reports = [];
  if (rpVersion !== 11 || !Array.isArray(models) || !models.length) return { buffer, reports };
  const work = mkdtempSync(join(tmpdir(), 'native-repeater-'));
  let current = buffer;
  try {
    for (const [index, model] of models.entries()) {
      const label = model?.name || `表格 ${index + 1}`;
      try {
        if (!model?.cells?.length) throw new Error('表格模型为空');
        // 中继器行模板每列只有一个固定矩形几何，无法表达 colspan/rowspan 外观：
        // 含合并单元格的表格整表跳过（不改缓冲），由调用方回退原生 Table 或原组。
        const visualMerges = Array.isArray(model.visualMerges) ? model.visualMerges : [];
        const mergeSpans = visualMerges.filter(m => (m.rowSpan ?? 1) > 1 || (m.columnSpan ?? 1) > 1);
        if (model.hasMerges === true || mergeSpans.length) {
          reports.push({
            name: label, ok: false, skipped: true, reason: 'merged-cells',
            merges: Number.isFinite(model.mergedCells) ? model.mergedCells : (mergeSpans.length || visualMerges.length),
            message: '含合并单元格（colspan/rowspan>1），中继器行模板无法表达合并外观，已回退',
          });
          continue;
        }
        const headerFlags = Array.isArray(model.headerRows) && model.headerRows.length === model.cells.length
          ? model.headerRows
          : model.cells.map((_, r) => r === 0);
        // 无表头表格（headerRows 全 false）不再把首行当列名：首行像其他数据行一样进 DataSet，
        // 列名退回「列 1..n」，也不提升表头 Layer。旧模型没带 headerRows 时仍按首行表头兼容。
        const headerCount = headerFlags.filter(Boolean).length;
        let matrix = model.cells.map(row => row.map(cellText));
        for (const merge of visualMerges) {
          for (let r = merge.row; r < merge.row + merge.rowSpan; r++) {
            for (let c = merge.column; c < merge.column + merge.columnSpan; c++) {
              if (matrix[r]?.[c] !== undefined) matrix[r][c] = merge.text ?? matrix[r][c];
            }
          }
        }
        const headerRows = matrix.slice(0, headerCount);
        // 能力 2：表格数据探针采到的完整数据行（JS 分页时 DOM 初始只有第 1 页的几行）替换 DataSet 数据行；
        // 行模板仍用模型里的首行外观，表头不动。行数列数与模型列数一致才用。
        if (Array.isArray(model.harvestRows) && model.harvestRows.length) {
          const cols = model.columnWidths.length;
          matrix = [...headerRows, ...model.harvestRows.map(r => Array.from({ length: cols }, (_, c) => String(r[c] ?? '')))];
        }
        const rowHidden = Array.isArray(model.rowHidden) ? model.rowHidden.slice(0, matrix.length) : matrix.map(() => false);
        // 隐藏行（display:none）是「行展开」的明细行：不计为 DataSet 数据行，挂到前一个可见数据行上。
        const mainRowIndices = [];
        const detailRowsOf = new Map();
        let lastMain = null;
        for (let r = headerCount; r < matrix.length; r++) {
          if (headerFlags[r]) continue;
          if (rowHidden[r]) {
            if (lastMain !== null) {
              if (!detailRowsOf.has(lastMain)) detailRowsOf.set(lastMain, []);
              detailRowsOf.get(lastMain).push(r);
            }
          } else {
            mainRowIndices.push(r);
            lastMain = r;
          }
        }
        const dataRowIndices = mainRowIndices;
        if (!dataRowIndices.length) throw new Error('表格没有数据行，中继器无行可承载');
        const rowsCount = dataRowIndices.length;
        const detailCountMax = Math.max(0, ...[...detailRowsOf.values()].map(rows => rows.length));
        const detailHeightByRow = new Map((Array.isArray(model.detailHeights) ? model.detailHeights : []).map(d => [d.row, d.height]));
        const detailTextOfRow = r => (matrix[r] || []).map(v => String(v ?? '').trim()).filter(Boolean).join(' ');
        const columnCount = model.columnWidths.length;
        const rawNames = [];
        for (let c = 0; c < columnCount; c++) {
          let name = '';
          for (let r = headerRows.length - 1; r >= 0 && !name; r--) name = headerRows[r][c] ?? '';
          rawNames.push(name);
        }
        const displayNames = uniqueNames(rawNames);
        // Axure 的 STO 标识符只接受 ASCII 字母/下划线开头的名字：中文列名（如「订单号」）会让
        // 官方 HTML 生成器把 [[Item.订单号]] 编译成 {sto:"error"}，文本原样不替换（rp 11.0.0.4137
        // 实测；方括号/引号/unicode 转义同样失败）。DataSet 列名与表达式因此统一用合法标识符
        // （中文列名 → ColumnN），可读的表头文字仍由表头层保留；导出时 Axure 会把列名小写化，
        // 唯一性也按小写判断，避免 OrderID / orderid 合并成同一列。
        const usedColumnNames = new Set();
        const columnNames = displayNames.map((name, i) => {
          const base = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `Column${i + 1}`;
          let unique = base;
          for (let n = 2; usedColumnNames.has(unique.toLowerCase()); n++) unique = `${base}_${n}`;
          usedColumnNames.add(unique.toLowerCase());
          return unique;
        });
        // 行展开需要两样额外数据：Expanded（当前行是否展开，默认 0）+ Detail1..K（隐藏明细行文本）。
        const expandedColumn = detailCountMax > 0 ? (() => {
          let name = 'Expanded';
          for (let n = 2; usedColumnNames.has(name.toLowerCase()); n++) name = `Expanded_${n}`;
          usedColumnNames.add(name.toLowerCase());
          return name;
        })() : null;
        const detailColumnNames = [];
        for (let k = 0; k < detailCountMax; k++) {
          let name = `Detail${k + 1}`;
          for (let n = 2; usedColumnNames.has(name.toLowerCase()); n++) name = `Detail${k + 1}_${n}`;
          usedColumnNames.add(name.toLowerCase());
          detailColumnNames.push(name);
        }
        if (expandedColumn) columnNames.push(expandedColumn, ...detailColumnNames);
        const width = model.columnWidths.reduce((a, b) => a + b, 0);
        const headerHeight = model.rowHeights.slice(0, headerCount).reduce((a, b) => a + b, 0);
        const dataHeight = model.rowHeights.slice(headerCount).reduce((a, b) => a + b, 0);
        const rowHeight = model.rowHeights[headerCount] ?? 43;
        // 原组几何：数据行起点取「表体」首行里最靠左上形状的页坐标（模型 x/y 与组坐标有偏移）。
        const baseGraph = parsePayload(pageRecord(current));
        const pageSummary = readRp(current, { path: 'page.rp' });
        const targetPageName = pageSummary.pages[0]?.name;
        const group = findLayer(baseGraph, label);
        // 表格可能被动态面板折叠进 PanelState 记录（页级图里找不到组）。这时不能照样克隆中继器，
        // 否则页级出现一份中继器副本、面板状态里原表格组还在 → 重复且错位。跳过转换、保留原组。
        if (!group) {
          reports.push({ name: label, ok: false, skipped: true, reason: 'group-not-found',
            message: '表格不在页级图（可能在动态面板状态中），跳过中继器转换，保留原组', fallback: 'group' });
          continue;
        }
        const bodyLayer = findChildLayer(baseGraph, group, '表体');
        const bodyRows = bodyLayer ? childIds(baseGraph, bodyLayer).map(id => baseGraph.objects.get(id)).filter(o => o?.className === 'Axure:DiagramObject:Layer') : [];
        // 单行表头时「表头行 1」可能嵌在 表体 里，直接取第一个 Layer 会把表头当头行 → 中继器起点
        // 压到表头位置并把表头盖住（弹窗样例即此现象）。优先取名字不是「表头*」的首个行层。
        const firstRow = bodyRows.find(o => !/^表头/.test(nameOf(o))) ?? bodyRows[0] ?? null;
        // 锚点必须是「数据行 / 表格容器」的左上边界，不能取首个直接子 VectorShape：行首列常是
        // 多行文本、缩进或嵌套组（Layer），首个直接子形状会落在第 N 列（u4 x=874 vs 表头 231），
        // 导致整表中继器右移。优先用行 Layer 自身几何（与表头 Layer 同一把尺子）；行层缺几何时
        // 递归取行内所有后代形状的最左/最上坐标；再退化才用 DOM 模型坐标（表头左边界/表顶）。
        const rowXY = firstRow ? shapeXY(baseGraph, firstRow) : null;
        let anchor = rowXY;
        if (!anchor && firstRow) {
          let minX = Infinity, minY = Infinity;
          const visit = (id) => {
            const o = baseGraph.objects.get(id);
            if (!o) return;
            const xy = shapeXY(baseGraph, o);
            if (xy) { minX = Math.min(minX, xy.x); minY = Math.min(minY, xy.y); }
            for (const cid of childIds(baseGraph, o)) visit(cid);
          };
          for (const cid of childIds(baseGraph, firstRow)) visit(cid);
          if (Number.isFinite(minX)) anchor = { x: minX, y: Number.isFinite(minY) ? minY : 0 };
        }
        const x = anchor?.x ?? model.x;
        const y = anchor?.y ?? (model.y + headerHeight);
        const repName = label.includes('中继器') ? label : `${label} 中继器`;

        const input = join(work, `in-${index}.rp`);
        const cloned = join(work, `clone-${index}.rp`);
        writeFileSync(input, current);
        cloneLibraryWidget(TEMPLATE, input, cloned, {
          sourcePageName: 'Page 1', sourceWidget: REPEATER_WIDGET, targetPageName,
          name: repName, x, y, width, height: dataHeight,
          allowTopLevelDependencies: true,
        });

        // 在同一张页图上重建行模板与 DataSet（实验已验证：克隆体入 roots 后再改字段，官方编译器 accepted）。
        let cloneBuf = readFileSync(cloned);
        let rec = pageRecord(cloneBuf);
        let graph = parsePayload(rec), strings = [...rec.strings];
        const guids = graph.roots.find(n => n.tag === 0x1e).values;
        let zeroIndex = guids.findIndex(v => /^0+$/.test(v));
        if (zeroIndex < 0) { guids.push('0'.repeat(32)); zeroIndex = guids.length - 1; }
        const nullRef = zeroIndex + 1;
        // 设置任意 DOA 样式属性（中继器尺寸/分页等）：已有项改值，没有就追加。
        const setPropNode = (owner, code, valueNode) => {
          const styleObj = (owner.className === 'Axure:RepeaterStyle' || owner.className === 'Axure:Style')
            ? owner : graph.objects.get(field(owner.body, 'MyStyle')?.value);
          const props = field(styleObj?.body ?? {}, 'PropList')?.items;
          if (!props) return;
          const item = props.find(n => (field(n, 'DOAName')?.value & 0x3fffffff) === code);
          if (item) { item.entries = item.entries.filter(([k]) => k.text !== 'Value'); item.entries.push([str(strings, 'Value'), valueNode]); return; }
          props.push({ tag: 1, entries: [[str(strings, 'DOAName'), int(0xc0000000 | code)], [str(strings, 'Value'), valueNode]] });
        };
        const setGeometry = (widget, xv, yv, wv, hv) => {
          setPropNode(widget, 101, { tag: 1, entries: [[str(strings, 'X'), { tag: 6, value: xv }], [str(strings, 'Y'), { tag: 6, value: yv }]] });
          setPropNode(widget, 105, { tag: 1, entries: [[str(strings, 'Width'), { tag: 6, value: wv }], [str(strings, 'Height'), { tag: 6, value: hv }]] });
        };
        const setClosureParent = (createdList, parentId) => {
          const walk = node => {
            if (!node || typeof node !== 'object') return;
            if (node.tag === 1 && node.entries) {
              for (const [k, v] of node.entries) {
                if (k?.text === 'parent-diagram-id' && v && typeof v.value === 'number') v.value = parentId;
                walk(v);
              }
            } else if (node.tag === 2 && node.items) node.items.forEach(walk);
          };
          for (const obj of createdList) walk(obj.body);
        };
        const hideShape = shape => {
          const vis = field(shape.body, 'VisibleFromSettings');
          if (vis) vis.value = false;
          else shape.body.entries.push([str(strings, 'VisibleFromSettings'), bool(false)]);
        };
        const modelWarnings = (Array.isArray(model.warnings) ? model.warnings : []).map(w =>
          typeof w === 'string' ? w : (w?.message || JSON.stringify(w)));
        const warnings = [...modelWarnings];
        const planInteractions = [];
        const repeater = [...graph.objects.values()].find(o => o.className === 'Axure:DiagramObject:Repeater' && nameOf(o) === repName);
        if (!repeater) throw new Error(`克隆后的中继器 "${repName}" 不存在`);
        // 库模板中继器自带 OnBeforeItemLoad 交互（Item.Score/Last_Name/First_Name），克隆时必须清掉，
        // 否则引用不存在的列与已删除模板元件，运行时会写字/报错。清完会在下方按当前列重建行文本绑定。
        const ixEntry = repeater.body.entries.find(([k]) => k.text === 'InteractionMap');
        if (ixEntry) {
          const ixId = ixEntry[1]?.value;
          repeater.body.entries = repeater.body.entries.filter(([k]) => k.text !== 'InteractionMap');
          try { removeInteractionTree(graph, ixId); } catch { /* 交互树残留不影响 */ }
        }
        const baseId = field(repeater.body, 'BaseDiagram').value;
        const base = graph.objects.get(baseId);
        const dataSet = graph.objects.get(field(repeater.body, 'Data').value);
        const templateShapes = (field(base.body, 'diagram-objects')?.items ?? [])
          .filter(item => item.tag === 3 && graph.objects.get(item.value)?.className === 'Axure:DiagramObject:VectorShape')
          .map(item => item.value);
        if (!templateShapes.length) throw new Error('Repeater 行模板没有可用的 VectorShape');
        const sourceShapeId = templateShapes[0];
        ensureRowText(graph, strings, graph.objects.get(sourceShapeId), `单元格-${displayNames[0]}`, baseId);
        const created = [];
        const shapeIds = [];
        const listNode = field(base.body, 'diagram-objects');
        listNode.items = [];
        const templateMainRow = dataRowIndices[0];
        const templateDetailRowIndices = detailRowsOf.get(templateMainRow) || [];
        for (let c = 0; c < columnCount; c++) {
          const clone = cloneInto({ version: 11, srcGraph: graph, srcStrings: strings, dstGraph: graph, dstStrings: strings, closure: closureOf(graph, sourceShapeId), rootOldId: sourceShapeId });
          created.push(...clone.created);
          const shape = graph.objects.get(clone.rootNewId);
          shapeIds.push(shape.id);
          const style = graph.objects.get(field(shape.body, 'MyStyle').value);
          for (const item of field(style.body, 'PropList').items) {
            const code = field(item, 'DOAName').value & 0x3fffffff;
            const value = field(item, 'Value');
            if (code === 101) { field(value, 'X').value = model.columnWidths.slice(0, c).reduce((a, b) => a + b, 0); field(value, 'Y').value = 0; }
            if (code === 105) { field(value, 'Width').value = model.columnWidths[c]; field(value, 'Height').value = rowHeight; }
          }
          const label2 = `单元格-${displayNames[c]}`;
          const nameNode = field(field(shape.body, 'name-block'), 'text');
          nameNode.value = intern(strings, label2); nameNode.text = label2;
          field(field(field(shape.body, 'name-block'), 'property-dictionary'), 'parent-diagram-id').value = baseId;
          // 初始文本留空：行载入动作（下方 InteractionMap）会用 SetWidgetRichText 写入每行数据。
          // 这里若写 [[Item.列名]] 字面量，Axure 导出只把它当普通文本，模板里会原样显示。
          const text = '';
          const rich = field(shape.body, 'RichTextBlock');
          const inline = field(field(field(rich, 'attributed-string'), 'Paragraphs').items[0], 'Inlines');
          const textNode = field(inline.items[0], 'Text');
          textNode.value = intern(strings, text); textNode.text = text;
          const richDict = field(rich, 'property-dictionary');
          field(richDict, 'text-object-id').value = shape.id;
          field(richDict, 'parent-diagram-id').value = baseId;
          field(richDict, 'diagram-object-label').value = intern(strings, label2);
          listNode.items.push({ tag: 3, value: shape.id });
        }
        // 行明细元件（默认隐藏）：每个隐藏明细行一列，文本由 OnBeforeItemLoad 绑定 DetailK。
        const detailShapeIds = [];
        const detailNames = [];
        let detailY = rowHeight;
        for (let k = 0; k < detailCountMax; k++) {
          const clone = cloneInto({ version: 11, srcGraph: graph, srcStrings: strings, dstGraph: graph, dstStrings: strings, closure: closureOf(graph, sourceShapeId), rootOldId: sourceShapeId });
          created.push(...clone.created);
          const shape = graph.objects.get(clone.rootNewId);
          const dh = detailHeightByRow.get(templateDetailRowIndices[k]) ?? 30;
          setGeometry(shape, 0, detailY, width, dh);
          const label2 = `${label}-明细${k + 1}`;
          const nameNode = field(field(shape.body, 'name-block'), 'text');
          nameNode.value = intern(strings, label2); nameNode.text = label2;
          field(field(field(shape.body, 'name-block'), 'property-dictionary'), 'parent-diagram-id').value = baseId;
          const rich = field(shape.body, 'RichTextBlock');
          if (rich) {
            const inline = field(field(field(rich, 'attributed-string'), 'Paragraphs').items[0], 'Inlines');
            const textNode = field(inline.items[0], 'Text');
            textNode.value = intern(strings, ''); textNode.text = '';
            const richDict = field(rich, 'property-dictionary');
            field(richDict, 'text-object-id').value = shape.id;
            field(richDict, 'parent-diagram-id').value = baseId;
            field(richDict, 'diagram-object-label').value = intern(strings, label2);
          }
          hideShape(shape);
          detailShapeIds.push(shape.id);
          detailNames.push(label2);
          listNode.items.push({ tag: 3, value: shape.id });
          detailY += dh;
        }
        // 行内控件：按节点名找原元件（按钮/链接在表格组里，输入/下拉是页面已物化的原生控件），
        // 克隆进行模板并保留名字——plan 交互按同名绑定，控件因此可编辑、可点击。
        const nativeKinds = new Set(['input', 'select', 'textarea', 'checkbox', 'radio']);
        const sourceGroup = findLayer(graph, label);
        const originalNativeIds = [];
        if (sourceGroup) {
          for (const ctl of model.controls || []) {
            if (!nativeKinds.has(ctl.kind) || !ctl.name) continue;
            for (const o of graph.objects.values()) {
              if (o.className.startsWith('Axure:DiagramObject:') && nameOf(o) === ctl.name) originalNativeIds.push(o.id);
            }
          }
        }
        for (const ctl of model.controls || []) {
          if (ctl.row !== templateMainRow || !ctl.name) continue;
          try {
            let src = null;
            if (nativeKinds.has(ctl.kind)) {
              src = [...graph.objects.values()].find(o => o.className.startsWith('Axure:DiagramObject:') && !o.className.endsWith(':Layer') && nameOf(o) === ctl.name) || null;
              if (!src) { warnings.push(`表格「${label}」第 ${ctl.row + 1} 行第 ${ctl.col + 1} 列的行内控件「${ctl.text || ctl.tag}」没有找到已物化的原生控件，未纳入行模板`); continue; }
            } else {
              if (!sourceGroup) throw new Error('表格组不存在');
              const refs = collectRefs(graph, sourceGroup.id);
              for (const id of refs) {
                const o = graph.objects.get(id);
                if (!o || !o.className.startsWith('Axure:DiagramObject:') || nameOf(o) !== ctl.name) continue;
                if (!o.className.endsWith(':Layer')) { src = o; break; }
                src ??= o;
              }
              if (!src) { warnings.push(`表格「${label}」第 ${ctl.row + 1} 行第 ${ctl.col + 1} 列的行内控件「${ctl.text || ctl.tag}」在表格组里找不到对应元件，未纳入行模板`); continue; }
            }
            const clone = cloneInto({ version: 11, srcGraph: graph, srcStrings: strings, dstGraph: graph, dstStrings: strings, closure: closureOf(graph, src.id), rootOldId: src.id });
            created.push(...clone.created);
            const root = graph.objects.get(clone.rootNewId);
            setGeometry(root, ctl.x ?? 0, ctl.y ?? 0, ctl.w ?? 30, ctl.h ?? 24);
            setClosureParent(clone.created, baseId);
            listNode.items.push({ tag: 3, value: root.id });
          } catch (error) {
            warnings.push(`表格「${label}」第 ${ctl.row + 1} 行第 ${ctl.col + 1} 列的行内控件「${ctl.text || ctl.tag}」转行模板失败：${error?.message || error}`);
          }
        }
        // 变体行操作按钮（u4「发货」只在待发货的行出现）：模板行没有时从有它的行克隆进模板并默认隐藏，
        // 由 OnItemLoad 按条件列显隐（Item.<状态列> == 待发货 → show，否则 hide）；点击改状态列并隐藏自己。
        const rowControlInfos = [];
        const planVariables = {};
        for (const rc of model.jsRowControls || []) {
          if (!rc.name) continue;
          try {
            if (!sourceGroup) throw new Error('表格组不存在');
            let src = null;
            const refs = collectRefs(graph, sourceGroup.id);
            for (const id of refs) {
              const o = graph.objects.get(id);
              if (!o || !o.className.startsWith('Axure:DiagramObject:') || nameOf(o) !== rc.name) continue;
              if (!o.className.endsWith(':Layer')) { src = o; break; }
              src ??= o;
            }
            if (!src) { warnings.push(`表格「${label}」的行内操作「${rc.text}」在表格组里找不到元件，未纳入行模板`); continue; }
            const clone = cloneInto({ version: 11, srcGraph: graph, srcStrings: strings, dstGraph: graph, dstStrings: strings, closure: closureOf(graph, src.id), rootOldId: src.id });
            created.push(...clone.created);
            const root = graph.objects.get(clone.rootNewId);
            setGeometry(root, rc.x ?? 0, rc.y ?? 0, rc.w ?? 30, rc.h ?? 24);
            setClosureParent(clone.created, baseId);
            listNode.items.push({ tag: 3, value: root.id });
            hideShape(root);
            const condCol = columnNames[Number(rc.condColumnIndex)] || '';
            const keyCol = Number(rc.keyColumnIndex) >= 0 ? (columnNames[Number(rc.keyColumnIndex)] || '') : '';
            if (condCol) {
              const varName = rowControlInfos.length ? `caiye_rowkey_${rowControlInfos.length + 1}` : 'caiye_rowkey_1';
              if (keyCol) planVariables[varName] = { type: 'text', value: '' };
              rowControlInfos.push({ name: rc.name, text: rc.text, condColumn: condCol, condValue: String(rc.condValue || ''), nextValue: String(rc.nextValue || ''), targetCell: `单元格-${rc.targetCell}`, keyColumn: keyCol, varName });
            }
            else warnings.push(`表格「${label}」的行内操作「${rc.text}」找不到条件列，未生成条件显隐`);
          } catch (error) {
            warnings.push(`表格「${label}」的行内操作「${rc.text}」转行模板失败：${error?.message || error}`);
          }
        }
        graph.roots.splice(graph.roots.length - 1, 0, ...created);
        // 行模板已建好：页面级的原原生控件（每行一个）从页面上移除，避免残留重影。
        for (const id of originalNativeIds) { try { removeDeep(graph, id); } catch { /* 已随组删除 */ } }
        // 旧行模板形状（克隆时的 sourceShapeId 及其兄弟）全部删除，避免与新建列重复。
        for (const id of templateShapes) removeDeep(graph, id);
        // 重建 DataSet：删旧列（DataSetProp + DiagramObjectPath）与旧行（Row + Element）。
        const dataBody = dataSet.body;
        const dataEntries = key => dataBody.entries.find(([node]) => node.text === key)[1];
        for (const item of dataEntries('columns').items) removeDeep(graph, item.value);
        for (const item of dataEntries('rows').items) removeDeep(graph, item.value);
        dataEntries('columns').items = [];
        dataEntries('rows').items = [];
        const columnsInfo = [];
        const addColumn = (name, linkedShapeId) => {
          let pathId = null;
          if (linkedShapeId !== null && linkedShapeId !== undefined) {
            const path = addObject(graph, strings, 'Axure:DiagramObjectPath', { tag: 1, entries: [
              [str(strings, 'rdo-path'), list([])],
              [str(strings, 'repeater-path'), list([id22(repeater.id)])],
              [str(strings, 'object-id'), id22(linkedShapeId)],
              [str(strings, 'is-dummy'), bool(false)],
            ]});
            pathId = path.id;
          }
          // 列变量 GUID 必须独立分配：DataSetProp.variable-id（guid 索引）≠ DataSetProp 对象 id
          // （rp11-controls.rp #38 的模板即如此）。TextVariableIdentifier.Id、Element.column-id
          // 都引用 variable-id，三者必须同值。
          const varId = newId(graph);
          const prop = addObject(graph, strings, 'Axure:DocumentModel:DataSetProp', { tag: 1, entries: [
            [str(strings, 'name'), str(strings, name)],
            [str(strings, 'variable-id'), guid(varId)],
            [str(strings, 'linked-widget-path'), ref(pathId ?? nullRef)],
          ]});
          dataEntries('columns').items.push({ tag: 3, value: prop.id });
          columnsInfo.push({ name, varId, pathId });
        };
        for (let c = 0; c < columnCount; c++) addColumn(columnNames[c], shapeIds[c]);
        // 列顺序与 columnNames 对齐：主列 → Expanded（无绑定控件）→ Detail1..K（绑定行明细元件）。
        if (expandedColumn) addColumn(expandedColumn, null);
        for (let k = 0; k < detailColumnNames.length; k++) addColumn(detailColumnNames[k], detailShapeIds[k] ?? null);
        // 行上下文详情列（u4 订单详情逐行字段）：无绑定控件，供 set-text-from-repeater-item 读 [[Item.DetailN]]。
        for (const f of (model.jsDetailFields || [])) addColumn(String(f.column), null);
        // 整行点击详情（u5 列表）：字段同样落成 Detail 列，点击行后按当前行填充面板。
        const rowClickFields = (model.jsRowClickDetail && Array.isArray(model.jsRowClickDetail.fields)) ? model.jsRowClickDetail.fields : [];
        for (const f of rowClickFields) addColumn(String(f.column), null);
        // 数值排序列的隐藏排序键：数据列是带千分位/百分号/分钟的显示文本（"48,210"、"2:14"），
        // 官方预览实测 Axure 数值排序对它们不生效；改为追加零填充的纯文本键列用文本排序，
        // 数值顺序（含时长 m:ss → 秒）正确（例：000000000048210.0000 < 000000000342810.0000）。
        const numericSortCols = [];
        for (const s of model.sortControls || []) {
          if (!s || !s.jsSort || !s.numeric) continue;
          const c = Number(s.col);
          if (c >= 0 && c < columnCount && !numericSortCols.includes(c)) numericSortCols.push(c);
        }
        const sortKeyName = c => 'SortKey' + (c + 1);
        for (const c of numericSortCols) addColumn(sortKeyName(c), null);
        const numSortKey = (text) => {
          const s0 = String(text == null ? '' : text).replace(/,/g, '').trim();
          let num = NaN;
          const dur = s0.match(/^(\d+):(\d{2})$/);
          if (dur) num = Number(dur[1]) * 60 + Number(dur[2]);
          else { const mm = s0.match(/-?\d+(?:\.\d+)?/); if (mm) num = Number(mm[0]); }
          if (!Number.isFinite(num)) return '~' + s0;
          const neg = num < 0, abs = Math.abs(num), ip = Math.floor(abs);
          let fp = Math.round((abs - ip) * 10000);
          let ipStr = String(ip);
          if (fp >= 10000) { ipStr = String(ip + 1); fp = 0; }
          return (neg ? '0' : '1') + ipStr.padStart(14, '0') + '.' + String(fp).padStart(4, '0');
        };
        const harvestIndex = new Map(dataRowIndices.map((ri, i) => [ri, i]));
        for (const rowIdx of dataRowIndices) {
          const values = [...(matrix[rowIdx] || [])].slice(0, columnCount);
          if (expandedColumn) {
            values.push('0');
            const details = (detailRowsOf.get(rowIdx) || []).map(detailTextOfRow);
            for (let k = 0; k < detailCountMax; k++) values.push(details[k] ?? '');
          }
          if (Array.isArray(model.jsDetailFields)) {
            const hi = harvestIndex.get(rowIdx) ?? 0;
            for (const f of model.jsDetailFields) values.push(String((f.values || [])[hi] ?? ''));
          }
          if (rowClickFields.length) {
            const hi = harvestIndex.get(rowIdx) ?? 0;
            for (const f of rowClickFields) values.push(String((f.values || [])[hi] ?? ''));
          }
          for (const c of numericSortCols) values.push(numSortKey((matrix[rowIdx] || [])[c]));
          const rowObject = addObject(graph, strings, 'Axure:DocumentModel:DataSet:Row', { tag: 1, entries: [[str(strings, 'elements'), list([])]] });
          const elements = field(rowObject.body, 'elements');
          for (let c = 0; c < columnsInfo.length; c++) {
            const element = addObject(graph, strings, 'Axure:DocumentModel:DataSet:Element', { tag: 1, entries: [
              [str(strings, 'column-id'), guid(columnsInfo[c].varId)],
              [str(strings, 'type'), int(0)],
              [str(strings, 'value'), str(strings, values[c] ?? '')],
            ]});
            elements.items.push({ tag: 3, value: element.id });
          }
          dataEntries('rows').items.push({ tag: 3, value: rowObject.id });
        }
        // 行文本绑定：每列一条 OnBeforeItemLoad → SetWidgetRichText，按官方控件库的结构引用
        // DataSet 列变量（TextVariableIdentifier.Id=列变量 GUID varId）与 linked-widget-path 同一条行路径。
        const interactionMap = buildItemLoadInteraction(graph, strings, {
          dataSet, columns: columnsInfo.filter(c => c.pathId !== null), nullRef,
        });
        repeater.body.entries.push([str(strings, 'InteractionMap'), ref(interactionMap.id)]);
        // 分页：中继器样式 PageSize（DOA 1208，模板默认 0xffffffff=不分页）。
        if (model.pageSize && Number.isFinite(Number(model.pageSize))) {
          const rs = graph.objects.get(field(repeater.body, 'RepeaterStyle')?.value);
          if (rs) setPropNode(rs, 1208, int(Math.max(1, Math.min(rowsCount, Math.floor(Number(model.pageSize))))));
        }
        // ── 行交互的合成交互（在页面 .rp 绑定阶段由 proto.mjs 追加进 deferredInteractions）──
        // 1) 行展开：首行展开按钮 click → toggle 行明细；中继器 OnItemLoad + when(Item.Expanded=='1')
        //    show 明细，else hide 明细（初始状态由 OnItemLoad 条件统一控制）。
        const itemLoadCases = [];
        if (detailCountMax > 0) {
          const templateExpands = (model.controls || []).filter(c => c.row === templateMainRow && c.expand);
          for (const ctl of templateExpands) {
            if (!ctl.name) continue;
            planInteractions.push({
              trigger: ctl.name,
              events: [{ event: 'OnClick', cases: [{
                description: '展开/收起行明细', isNewIfGroup: true,
                actions: detailNames.map(n => ({ type: 'toggle', target: n, duration: 0 })),
              }] }],
            });
          }
          if (!templateExpands.some(c => c.name)) warnings.push(`表格「${label}」检测到隐藏明细行，但首行没有可用的展开按钮；明细默认隐藏，仅由 OnItemLoad 的 Item.Expanded 条件控制`);
          if (!templateDetailRowIndices.length) warnings.push(`表格「${label}」首行没有隐藏明细行；行明细高度按默认值处理`);
          itemLoadCases.push(
            {
              description: '按 Item.Expanded 显示行明细', isNewIfGroup: true, condition: 'if',
              when: { op: '==', left: { runtime: { kind: 'item', repeater: repName, field: expandedColumn, valueType: 'text' } }, right: { value: '1' } },
              actions: detailNames.map(n => ({ type: 'show', target: n, duration: 0 })),
            },
            {
              description: '未展开时隐藏行明细', isNewIfGroup: false, condition: 'else',
              actions: detailNames.map(n => ({ type: 'hide', target: n, duration: 0 })),
            });
        }
        // 变体行操作按钮（u4「发货」）：OnItemLoad 按条件列显示/隐藏；点击改状态列 + 隐藏自己。
        for (const rc of rowControlInfos) {
          itemLoadCases.push(
            {
              description: `${rc.text}：按「${rc.condColumn}」显示`, isNewIfGroup: true, condition: 'if',
              when: { op: '==', left: { runtime: { kind: 'item', repeater: repName, field: rc.condColumn, valueType: 'text' } }, right: { value: rc.condValue } },
              actions: [{ type: 'show', target: rc.name, duration: 0 }],
            },
            {
              description: `${rc.text}：条件不满足时隐藏`, isNewIfGroup: false, condition: 'else',
              actions: [{ type: 'hide', target: rc.name, duration: 0 }],
            });
          const rcActions = [];
          if (rc.keyColumn) {
            // 写回中继器 DataSet：Axure 的更新规则不能用 Item.X 直接比「当前行」（官方 STO 编译不过），
            // 照 rp1 编译器对 caller 的处理：先把当前行键值 hoist 到全局变量，再用
            // predicate「变量 == TargetItem.<唯一键>」匹配目标行，只更新被点的这一行。
            rcActions.push({
              type: 'set-variable', variable: rc.varName,
              runtime: { kind: 'item', repeater: repName, field: rc.keyColumn, valueType: 'text' },
            });
            rcActions.push({
              type: 'repeater-update-items', target: repName,
              predicate: {
                kind: 'binary', op: '==', valueType: 'boolean',
                left: { kind: 'variable', name: rc.varName, valueType: 'text' },
                right: { kind: 'item', repeater: repName, field: rc.keyColumn, valueType: 'text' },
              },
              updates: [{ column: rc.condColumn, runtime: { kind: 'literal', value: rc.nextValue, valueType: 'text' } }],
            });
          }
          rcActions.push({ type: 'set-text', target: rc.targetCell, text: rc.nextValue }, { type: 'hide', target: rc.name, duration: 0 });
          planInteractions.push({
            trigger: rc.name,
            events: [{ event: 'OnClick', cases: [{
              description: `${rc.text}：状态改为${rc.nextValue}`, isNewIfGroup: true, actions: rcActions,
            }] }],
          });
        }
        // u4 详情面板「立即发货」：按钮在弹窗里（不在中继器行上下文），不能直接读 Item.<列>；
        // 详情打开时「查看」已把该行订单号写进详情里的订单号元件 → 拿它（去掉「订单号 」前缀）
        // 当判据：slice(订单号元件文本, 前缀长) == TargetItem.<唯一键>，只改当前打开的这一行；
        // 再把订单号拼进 toast「订单 <号> 已发货」、关详情。
        try {
          const ship = model.jsDetailShip;
          const orderRc = rowControlInfos.find(r => r.keyColumn && /发货/.test(r.text || '')) || rowControlInfos.find(r => r.keyColumn && /已/.test(r.nextValue || ''));
          if (ship && ship.trigger && ship.orderNode && ship.toastNode && orderRc) {
            const orderRef = Number(ship.orderSlice) > 0
              ? { kind: 'call', fn: 'slice', valueType: 'text', args: [
                  { kind: 'widget', name: ship.orderNode, valueType: 'text' },
                  { kind: 'literal', value: Number(ship.orderSlice), valueType: 'number' }] }
              : { kind: 'widget', name: ship.orderNode, valueType: 'text' };
            const toastText = { kind: 'call', fn: 'concat', valueType: 'text', args: [
              { kind: 'literal', value: '订单 ', valueType: 'text' }, orderRef,
              { kind: 'literal', value: ' 已发货', valueType: 'text' }] };
            const acts = [
              {
                type: 'repeater-update-items', target: repName,
                // 键列单元格可能是「订单号+支付方式」，用 contains 匹配订单号片段（只命中唯一订单）
                predicate: {
                  kind: 'call', fn: 'contains', valueType: 'boolean',
                  args: [
                    { kind: 'item', repeater: repName, field: orderRc.keyColumn, valueType: 'text' },
                    orderRef,
                  ],
                },
                updates: [{ column: orderRc.condColumn, runtime: { kind: 'literal', value: orderRc.nextValue || '已发货', valueType: 'text' } }],
              },
              { type: 'set-text', target: ship.toastNode, runtime: toastText },
              { type: 'show', target: ship.toastNode, duration: 0 },
            ];
            // 源页：点立即发货 → 关详情 + toast（2200ms 后消失）。先关详情再等 toast 消失。
            if (ship.panelNode) acts.push({ type: 'hide', target: ship.panelNode, duration: 0 });
            acts.push({ type: 'wait', ms: 1800 }, { type: 'hide', target: ship.toastNode, duration: 0 });
            if (ship.runnerNode) {
              // 面板状态记录里的按钮与页面级中继器不在同一记录：跨记录无法解析 DataSet。
              // → 执行器（页面级隐藏元件）在页面上下文执行改数据；面板按钮只 raise-event 触发它。
              planInteractions.push({ trigger: ship.runnerNode, events: [{ event: 'OnClick', cases: [{
                description: `详情：立即发货（${orderRc.condValue} → ${orderRc.nextValue}）`, isNewIfGroup: true, actions: acts,
              }] }] });
              planInteractions.push({ trigger: ship.trigger, events: [{ event: 'OnClick', cases: [{
                description: '立即发货：触发页面级发货执行器', isNewIfGroup: true,
                actions: [{ type: 'raise-event', target: ship.runnerNode, firePage: true, event: 'OnClick' }],
              }] }] });
            } else {
              planInteractions.push({ trigger: ship.trigger, events: [{ event: 'OnClick', cases: [{
                description: `详情：立即发货（${orderRc.condValue} → ${orderRc.nextValue}）`, isNewIfGroup: true, actions: acts,
              }] }] });
            }
          }
        } catch (e) { warnings.push(`详情「立即发货」交互未生成：${e?.message || e}`); }
        // 整行点击详情（u5 列表 tr[onclick]）：行节点转中继器后被删，模板行没有「查看」按钮 →
        // 在重建的模板列形状（单元格-<列名>）上加 OnClick：show 详情面板 + set-text-from-repeater-item
        // 把当前行各字段写进面板。每列都加，点行任意位置都可打开。
        try {
          const rowDet = model.jsRowClickDetail;
          if (rowDet && Array.isArray(rowDet.fields) && rowDet.fields.length && rowDet.panel) {
            const rowActs = [
              { type: 'show', target: rowDet.panel, duration: 0, ...(rowDet.showType ? { showType: rowDet.showType } : {}) },
              // 列表视图的浮层是隐藏子树：面板内节点带 hidden，show 面板后逐个点亮
              ...(rowDet.showHidden || []).map(nm => ({ type: 'show', target: String(nm), duration: 0 })),
              // 名字尾随空格（语义名截断产生如「把 12 月迭代的 」）在 .rp 里被 trim → 比较前也 trim
              ...rowDet.fields.map(f => ({ type: 'set-text-from-repeater-item', target: String(f.nodeName || '').trim(), repeater: repName, column: f.column })),
            ];
            for (let c = 0; c < columnCount; c++) {
              const trg = `单元格-${displayNames[c]}`;
              planInteractions.push({ trigger: trg, events: [{ event: 'OnClick', cases: [{
                description: '点击行：打开详情并填充当前行', isNewIfGroup: true, actions: rowActs,
              }] }] });
            }
          }
        } catch (e) { warnings.push(`整行点击详情未生成：${e?.message || e}`); }
        if (itemLoadCases.length) {
          planInteractions.push({ trigger: repName, events: [{ event: 'OnItemLoad', cases: itemLoadCases }] });
        }
        // 2) 表头点击排序：repeater-sort（removeAll 清旧排序，toggle 支持再次点击反向）。
        for (const s of model.sortControls || []) {
          if (!s.name) continue;
          if (!(s.col >= 0 && s.col < columnCount)) { warnings.push(`表格「${label}」的排序表头「${s.columnHeader}」列越界，未还原`); continue; }
          const useKey = !!(s.jsSort && s.numeric && numericSortCols.includes(Number(s.col)));
          const sortCol = useKey ? sortKeyName(Number(s.col)) : columnNames[s.col];
          planInteractions.push({
            trigger: s.name,
            events: [{ event: 'OnClick', cases: [{
              description: `按表头「${s.columnHeader}」排序`,
              isNewIfGroup: true,
              actions: [
                { type: 'repeater-sort', target: repName, column: sortCol, ascending: s.direction !== 'desc', toggle: true, removeAll: true, label: s.sortColumn || s.columnHeader, ...(s.jsSort ? { sortType: useKey ? 2 : (s.numeric ? 1 : 2) } : {}) },
                // 源页排序后 state.page=1（回到第 1 页）：Axure 的排序不会自动回到第 1 页（官方预览实测）
                { type: 'set-repeater-page', target: repName, pageType: 'value', page: '1' },
              ],
            }] }],
          });
        }
        // 3) 筛选 chips：repeater-filter（condition 模式：Item.<列> == 值）/ remove-filter（全部）。
        for (const f of model.filterControls || []) {
          if (!f.name) continue;
          let colIdx = rawNames.findIndex(n => n === f.columnHeader);
          if (colIdx < 0) colIdx = displayNames.indexOf(f.columnHeader);
          if (colIdx < 0 || colIdx >= columnCount) { warnings.push(`表格「${label}」的筛选控件「${f.label}」指向的列「${f.columnHeader}」不存在，未还原`); continue; }
          if (f.removeAll) {
            planInteractions.push({ trigger: f.name, events: [{ event: 'OnClick', cases: [{
              description: `筛选「${f.label || '全部'}」：清除筛选`, isNewIfGroup: true,
              actions: [{ type: 'remove-filter', target: repName, removeAll: true }, { type: 'set-repeater-page', target: repName, pageType: 'value', page: '1' }],
            }] }] });
          } else {
            planInteractions.push({ trigger: f.name, events: [{ event: 'OnClick', cases: [{
              description: `按「${f.columnHeader}」筛选：${f.value}`,
              isNewIfGroup: true,
              actions: [{ type: 'repeater-filter', target: repName, column: columnNames[colIdx], filter: f.value, condition: true, removeOthers: true, label: f.label || f.value }, { type: 'set-repeater-page', target: repName, pageType: 'value', page: '1' }],
            }] }] });
          }
        }
        // 3b) 下拉筛选（u8 来源渠道筛选）：combobox 的 OnSelectionChange 按选中项文本条件过滤；
        //     选中「全部…」选项时 remove-filter(removeAll) 清除筛选。
        if (model.jsFilter && model.jsFilter.name) {
          const fj = model.jsFilter;
          const cidx = Number(fj.colIndex);
          if (!(cidx >= 0 && cidx < columnCount)) {
            warnings.push(`表格「${label}」的筛选下拉指向的列不存在，未生成筛选交互`);
          } else {
            const cases = [];
            for (const o of fj.options || []) {
              const tx = String(o.text || '');
              if (!tx) continue;
              cases.push({
                description: o.clear ? '筛选：全部' : `按「${fj.column}」筛选：${tx}`,
                isNewIfGroup: true, condition: 'if',
                when: { op: '==', left: { widget: fj.name, fn: 'GetWidgetText' }, right: { value: tx } },
                actions: [o.clear
                  ? { type: 'remove-filter', target: repName, removeAll: true }
                  : { type: 'repeater-filter', target: repName, column: columnNames[cidx], filter: tx, condition: true, removeOthers: true, label: tx },
                  { type: 'set-repeater-page', target: repName, pageType: 'value', page: '1' }],
              });
            }
            if (cases.length) planInteractions.push({ trigger: fj.name, events: [{ event: 'OnSelectionChange', cases }] });
          }
        }
        // 4) 分页器：页码 → set-repeater-page(value)；上一页/下一页 → previous/next。
        for (const p of model.paginationControls || []) {
          if (!p.name) continue;
          planInteractions.push({ trigger: p.name, events: [{ event: 'OnClick', cases: [{
            description: `翻页：${p.label || p.pageType}`, isNewIfGroup: true,
            actions: [{ type: 'set-repeater-page', target: repName, pageType: p.pageType || 'value', page: String(p.page || '1') }],
          }] }] });
        }
        // 表头原组提升为页级 Layer：中继器只承载数据行，表头仍需保持原样可编辑。
        const pageDiagram = pageDiagramId(graph);
        const group2 = findLayer(graph, label);
        if (group2) {
          // 表头可能是整块「表头 / 表头 N」容器（多行 thead），也可能是「表头行 N」层，
          // 且常嵌在「表体」层里（单行 th 的表格：表格 1 > 表体 > 表头行 1）。必须递归找：
          // 之前只看表格组直接子级，找不到就直接删组，把表头一起丢了。
          const isLayer = o => o?.className === 'Axure:DiagramObject:Layer';
          const allLayers = [];
          const kidsOf = id => { const obj = graph.objects.get(id); return obj ? childIds(graph, obj) : []; };
          const collectLayers = id => { for (const cid of kidsOf(id)) { const o = graph.objects.get(cid); if (!o) continue; if (isLayer(o)) allLayers.push(o); collectLayers(cid); } };
          collectLayers(group2.id);
          const contains = (ancestorId, nodeId) => { for (const cid of kidsOf(ancestorId)) { if (cid === nodeId || contains(cid, nodeId)) return true; } return false; };
          const containers = allLayers.filter(o => /^表头(?: \d+)?$/.test(nameOf(o)));
          const outerContainers = containers.filter(c => !containers.some(p => p !== c && contains(p.id, c.id)));
          const headerLayers = outerContainers.length
            ? outerContainers
            : allLayers.filter(o => /^表头行(?:\s|$)/.test(nameOf(o)));
          for (const headerLayer of headerLayers) {
            detachFromParent(graph, headerLayer.id);
            const pageDiagramObject = graph.objects.get(pageDiagram);
            childrenNode(pageDiagramObject).items.push({ tag: 3, value: headerLayer.id });
            setParentDiagram(graph, headerLayer, pageDiagram);
            const fixKids = (id) => { for (const cid of kidsOf(id)) { setParentDiagram(graph, graph.objects.get(cid), id); fixKids(cid); } };
            fixKids(headerLayer.id);
          }
          removeDeep(graph, group2.id);
        }
        // cloneLibraryWidget 把 parent-diagram-id 当 GUID 引用重映射，克隆出的中继器会指向不存在的 diagram。
        setParentDiagram(graph, repeater, pageDiagram);
        pruneDanglingRefs(graph);
        current = replaceRecord(cloneBuf, rec, encodeRecord(rec, strings, encodePayload(graph.roots)));
        reports.push({
          name: label, columns: columnNames.length, rows: rowsCount, headerRows: headerCount,
          merges: visualMerges.length, ok: true,
          ...(warnings.length ? { warnings } : {}),
          ...(planInteractions.length ? { planInteractions } : {}),
          ...(Object.keys(planVariables).length ? { planVariables } : {}),
        });
      } catch (error) {
        // 单张表失败不影响整页：保留原来的组，记录原因
        reports.push({ name: label, ok: false, error: String(error?.message || error), stack: String(error?.stack || '').split('\n').slice(0, 6).join(' | ') });
      }
    }
    return { buffer: current, reports };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

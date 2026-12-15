// 把 HTML 里提取的表格模型物化成 Axure 11 原生 Table：克隆 rp11-controls.rp 的 Table 实例，
// 重建 TableCell，删掉原来的「表格 N」组。合并单元格用同页 VectorShape 覆盖层（set-native-table 的 visualMerges）。
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readRecords, encodeRecord, replaceRecord } from './rp-records.mjs';
import { parsePayload, encodePayload, field } from './parse-payload.mjs';
import { cloneLibraryWidget } from './clone-library-widget.mjs';
import { setNativeTable } from './set-native-table.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, '..', 'templates', 'rp11-controls.rp');

const pageRecord = buf => readRecords(buf).find(r => r.className === 'Axure:Page');
const intern = (strings, text) => {
  let i = strings.indexOf(text);
  if (i < 0) { i = strings.length; strings.push(text); }
  return i + 1;
};
const collectRefs = (graph, id, out) => {
  if (out.has(id)) return;
  out.add(id);
  const obj = graph.objects.get(id);
  const kids = field(obj?.body ?? {}, 'DiagramObjects');
  for (const item of kids?.items ?? []) if (item.tag === 3) collectRefs(graph, item.value, out);
};
const findGroup = (graph, name) => [...graph.objects.values()].find(o =>
  o.className === 'Axure:DiagramObject:Layer' && field(field(o.body, 'name-block'), 'text')?.text === name);
// 组里的 VectorShape 带原生 RichTextBlock 才能做合并覆盖层模板
const findOverlayTemplate = (graph, groupId) => {
  const ids = new Set();
  collectRefs(graph, groupId, ids);
  return [...ids].map(id => graph.objects.get(id)).find(o =>
    o && o.className === 'Axure:DiagramObject:VectorShape' && field(o.body, 'RichTextBlock'))?.id ?? null;
};
// cloneLibraryWidget 会把 parent-diagram-id 当成 GUID 引用重映射，克隆出来的 Table 会指向不存在的 diagram；
// 这里把它修回目标页真正的 diagram 对象（覆盖层与单元格都依赖这个 id）。
const repairTableParent = (buf, tableName) => {
  const rec = pageRecord(buf), graph = parsePayload(rec), strings = [...rec.strings];
  const page = [...graph.objects.values()].find(o => o.className === 'Axure:Page');
  const diagramId = field(page.body, 'diagram').value;
  const table = [...graph.objects.values()].find(o =>
    o.className === 'Axure:DiagramObject:Table' && field(field(o.body, 'name-block'), 'text')?.text === tableName);
  if (!table) throw new Error(`克隆后的表格 "${tableName}" 不存在`);
  field(field(field(table.body, 'name-block'), 'property-dictionary'), 'parent-diagram-id').value = diagramId;
  return replaceRecord(buf, rec, encodeRecord(rec, strings, encodePayload(graph.roots)));
};

// 合并覆盖层模板是原组里的单元格形状，parent-diagram-id 指向组；覆盖层必须挂在页上，
// 所以先把模板形状提升到表格所在页（同页同级），后续 clone 出来的覆盖层才合法。
const promoteOverlayTemplate = (buf, widgetId, tableName) => {
  const rec = pageRecord(buf), graph = parsePayload(rec), strings = [...rec.strings];
  const table = [...graph.objects.values()].find(o =>
    o.className === 'Axure:DiagramObject:Table' && field(field(o.body, 'name-block'), 'text')?.text === tableName);
  const template = graph.objects.get(widgetId);
  if (!table || !template) throw new Error('覆盖层模板或表格不存在');
  const target = field(field(template.body, 'name-block'), 'property-dictionary');
  const node = field(target, 'parent-diagram-id');
  if (!node) throw new Error('覆盖层模板缺少 parent-diagram-id');
  const pageDiagramId = field(field(field(table.body, 'name-block'), 'property-dictionary'), 'parent-diagram-id').value;
  node.value = pageDiagramId;
  // HTML 生成的形状富文本没有 property-dictionary（库里控件才有）；覆盖层克隆要用，
  // 这里按库编码补齐 text-object-id / parent-diagram-id，值交给 setNativeTable 覆写。
  const rich = field(template.body, 'RichTextBlock');
  if (rich && !field(rich, 'property-dictionary')) {
    const dict = { tag: 1, entries: [
      [{ tag: 8, value: intern(strings, 'text-object-id'), text: 'text-object-id' }, { tag: 5, value: widgetId }],
      [{ tag: 8, value: intern(strings, 'parent-diagram-id'), text: 'parent-diagram-id' }, { tag: 0x11, value: pageDiagramId }],
    ] };
    rich.entries.push([{ tag: 8, value: intern(strings, 'property-dictionary'), text: 'property-dictionary' }, dict]);
  }
  return replaceRecord(buf, rec, encodeRecord(rec, strings, encodePayload(graph.roots)));
};

const renameTable = (buf, from, to) => {
  const rec = pageRecord(buf);
  const graph = parsePayload(rec), strings = [...rec.strings];
  const table = [...graph.objects.values()].find(o =>
    o.className === 'Axure:DiagramObject:Table' && field(field(o.body, 'name-block'), 'text')?.text === from);
  if (!table) throw new Error(`Native table "${from}" not found for rename`);
  const node = field(field(table.body, 'name-block'), 'text');
  node.value = intern(strings, to);
  node.text = to;
  return replaceRecord(buf, rec, encodeRecord(rec, strings, encodePayload(graph.roots)));
};
const removeGroup = (buf, name) => {
  const rec = pageRecord(buf);
  const graph = parsePayload(rec), strings = [...rec.strings];
  const group = findGroup(graph, name);
  if (!group) throw new Error(`Table group "${name}" not found for removal`);
  const ids = new Set();
  collectRefs(graph, group.id, ids);
  const page = [...graph.objects.values()].find(o => o.className === 'Axure:Page');
  const diagram = graph.objects.get(field(page.body, 'diagram').value);
  const children = field(diagram.body, 'diagram-objects');
  if (children?.items) children.items = children.items.filter(it => !(it.tag === 3 && ids.has(it.value)));
  // 组可能挂在别的 Layer 下：所有容器的 DiagramObjects 都要摘掉这些 id，否则父组留下指向已删对象的引用
  for (const object of graph.objects.values()) {
    const list = field(object.body ?? {}, 'DiagramObjects');
    if (list?.items) list.items = list.items.filter(it => !(it.tag === 3 && ids.has(it.value)));
  }
  graph.roots = graph.roots.filter(node => !(node.tag === 9 && ids.has(node.id)));
  for (const id of ids) graph.objects.delete(id);
  return replaceRecord(buf, rec, encodeRecord(rec, strings, encodePayload(graph.roots)));
};

export function applyNativeTableModels(buffer, models, { rpVersion = 11 } = {}) {
  const reports = [];
  if (rpVersion !== 11 || !Array.isArray(models) || !models.length) return { buffer, reports };
  const work = mkdtempSync(join(tmpdir(), 'native-table-'));
  let current = buffer;
  try {
    for (const [index, model] of models.entries()) {
      const label = model?.name || `表格 ${index + 1}`;
      try {
        if (!model?.cells?.length) throw new Error('表格模型为空');
        // 合并单元格（colspan/rowspan）无法用原生 Table 表达，覆盖层方案在 Axure 11 里会露出
        // 底层网格且文字错位（实测合并样本截图），含合并的表回退原组（视觉正确、形状可编辑）。
        if (model.hasMerges === true || (Array.isArray(model.visualMerges) && model.visualMerges.length)) {
          reports.push({ name: label, ok: false, skipped: true, reason: 'merged-cells',
            message: '含合并单元格（colspan/rowspan>1），原生 Table 无法表达合并外观，已回退原组', fallback: 'group' });
          continue;
        }
        // 组不在页级图（表格在动态面板状态里）时跳过：否则会克隆出页级 Table 副本，
        // 且 removeGroup 找不到组报错后 current 已被 renameTable 覆盖 → 页面多出重复表格。
        if (!findGroup(parsePayload(pageRecord(current)), label)) {
          reports.push({ name: label, ok: false, skipped: true, reason: 'group-not-found',
            message: '表格不在页级图（可能在动态面板状态中），跳过原生 Table 转换，保留原组', fallback: 'group' });
          continue;
        }
        const width = model.columnWidths.reduce((a, b) => a + b, 0);
        const height = model.rowHeights.reduce((a, b) => a + b, 0);
        const cloneName = `${label} (原生)`;
        const input = join(work, `in-${index}.rp`);
        const cloned = join(work, `clone-${index}.rp`);
        const filled = join(work, `filled-${index}.rp`);
        writeFileSync(input, current);
        cloneLibraryWidget(TEMPLATE, input, cloned, {
          sourcePageName: 'Page 1', sourceWidget: '#33', targetPageName: 'Page 1',
          name: cloneName, x: model.x, y: model.y, width, height,
          allowTopLevelDependencies: true,
        });
        let overlayId = null;
        if (model.visualMerges?.length) {
          const g = parsePayload(pageRecord(readFileSync(cloned)));
          const group = findGroup(g, label);
          overlayId = group ? findOverlayTemplate(g, group.id) : null;
        }
        const spec = {
          table: cloneName,
          cells: model.cells,
          rowHeights: model.rowHeights,
          columnWidths: model.columnWidths,
          visualMerges: model.visualMerges ?? [],
          allowTouchingMerges: true,
          overlayNamePrefix: `${label} 合并`,
          ...(overlayId ? { visualMergeTemplateWidgetId: overlayId } : {}),
        };
        if (spec.visualMerges.length && !overlayId) throw new Error('有合并单元格但组内找不到可用的 VectorShape 文本模板');
        writeFileSync(cloned, repairTableParent(readFileSync(cloned), cloneName));
        if (overlayId) writeFileSync(cloned, promoteOverlayTemplate(readFileSync(cloned), overlayId, cloneName));
        setNativeTable(cloned, filled, spec);
        // 事务式提交：改名与删原组都成功后才替换 current，失败不污染已生成缓冲。
        const renamed = renameTable(readFileSync(filled), cloneName, label);
        current = removeGroup(renamed, label);
        reports.push({ name: label, rows: model.rowHeights.length, columns: model.columnWidths.length,
          merges: spec.visualMerges.length, ok: true });
      } catch (error) {
        // 单张表失败不影响整页：保留原来的组，记录原因
        reports.push({ name: label, ok: false, error: String(error?.message || error), stack: String(error?.stack || '').split('\n').slice(0,6).join(' | ') });
      }
    }
    return { buffer: current, reports };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

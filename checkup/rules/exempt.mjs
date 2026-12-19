/**
 * 豁免判定与节点分类（规则共用；全部纯函数、缺字段安全）。
 * 依据 §5.4：装饰豁免、层级关系、状态、隐藏、系统/组件等。
 */

export const DECOR_TYPES = Object.freeze(new Set([
  'page', 'background', 'shape', 'line', 'divider', 'mask', 'group',
]));
export const CONTAINER_TYPES = Object.freeze(new Set([
  'group', 'panel', 'card', 'dialog', 'list', 'table', 'tabs', 'page', 'background', 'shape',
]));
export const TEXT_TYPES = Object.freeze(new Set([
  'text', 'label', 'heading', 'button', 'link', 'tab', 'menuItem', 'cell', 'tableHeader', 'listItem',
  'input', 'input-text', 'input-password', 'textarea', 'select', 'formSubmit', 'checkbox', 'radio',
]));
export const INTERACTIVE_TYPES = Object.freeze(new Set([
  'button', 'iconButton', 'link', 'tab', 'menuItem', 'formSubmit', 'input', 'input-text', 'input-password',
  'textarea', 'select', 'checkbox', 'radio', 'listItem', 'cell',
]));
export const FORM_TYPES = Object.freeze(new Set([
  'input', 'input-text', 'input-password', 'textarea', 'select', 'checkbox', 'radio',
]));
export const BUTTON_TYPES = Object.freeze(new Set(['button', 'iconButton', 'link', 'tab', 'menuItem', 'formSubmit']));
export const CONTENT_TYPES = Object.freeze(new Set([
  'text', 'label', 'heading', 'button', 'link', 'tab', 'menuItem', 'cell', 'tableHeader', 'listItem',
  'input', 'input-text', 'input-password', 'textarea', 'select', 'formSubmit', 'checkbox', 'radio',
  'image', 'icon', 'card', 'dialog', 'table', 'tabs', 'list', 'chart', 'richText', 'video', 'map',
]));

function str(v) { return v == null ? '' : String(v); }

export function isHidden(node) {
  if (!node) return true;
  return node.visible === false || node.state === 'hidden';
}

export function isDisabled(node) {
  if (!node) return false;
  return node.state === 'disabled' || node.meta?.disabled === true || node.meta?.readonly === true;
}

export function isDecor(node) {
  return !!node && DECOR_TYPES.has(node.type);
}

export function isContainer(node) {
  return !!node && CONTAINER_TYPES.has(node.type);
}

export function isControl(node) {
  return !!node && FORM_TYPES.has(node.type);
}

export function isFormControl(node) {
  return isControl(node);
}

export function isInteractiveType(node) {
  return !!node && (node.interactive === true || INTERACTIVE_TYPES.has(node.type));
}

export function isClickable(node) {
  if (!node || isHidden(node) || isDisabled(node)) return false;
  if (node.interactive === true) return true;
  if (INTERACTIVE_TYPES.has(node.type)) return true;
  if (Array.isArray(node.interactions) && node.interactions.length) return true;
  return false;
}

export function hasText(node) {
  return !!node && str(node.text).trim().length > 0;
}

export function isTextNode(node) {
  return !!node && TEXT_TYPES.has(node.type);
}

export function isTableNode(node) {
  return !!node && (node.type === 'cell' || node.type === 'tableHeader' || node.type === 'table');
}

export function isImageNode(node) {
  return !!node && (node.type === 'image' || node.type === 'icon');
}

/** 文本占位/图标类：无可读文本但有明确语义的图标豁免空文本检查 */
export function isIconSemantic(node) {
  if (!node) return false;
  const name = str(node.name).trim();
  const meta = node.meta || {};
  if (meta.icon || meta.iconName || meta.ariaLabel || meta.alt || meta.tooltip) return true;
  if (/^(icon|ico|arrow|caret|close|search|menu|more|star|heart|delete|edit|add|minus|plus)\b/i.test(name)) return true;
  if (/图标|箭头|关闭|搜索|菜单|更多|收藏|删除|编辑|新增|减号|加号|折叠|展开/i.test(name)) return true;
  return false;
}

/** 输入框类：scrollable/多行文本，内容溢出不算 VS-03 */
export function isInputScrollable(node) {
  if (!node) return false;
  if (['textarea', 'input', 'input-text', 'input-password', 'richText'].includes(node.type)) return true;
  if (node.meta?.scrollable === true) return true;
  const st = node.style || {};
  return [st.overflow, st.overflowX, st.overflowY].some(v => /auto|scroll/i.test(String(v || '')));
}

/** 单元格：WD-02 / WD-01 对表格内 cell 豁免 */
export function isCell(node) {
  return isTableNode(node);
}

/** 默认状态/隐藏 */
export function isDefaultState(node) {
  if (!node) return false;
  return node.state === 'default' || node.state === 'normal' || !node.state;
}

/** 背景/形状/画布类 */
export function isCanvasShape(node) {
  return !!node && ['page', 'background', 'shape', 'line', 'divider', 'mask'].includes(node.type);
}

/** 图片 / 图标 / 装饰 / 容器：WD-03/WD-05 等豁免 */
export function isNonTextLeaf(node) {
  return !!node && (isDecor(node) || isImageNode(node) || isContainer(node));
}

/** 父页面节点映射（节点 id → 节点）；用于祖先查找 */
export function nodeMapOf(page) {
  const map = new Map();
  const nodes = Array.isArray(page?.nodes) ? page.nodes : [];
  for (const n of nodes) {
    if (!n || n.id == null) continue;
    if (!map.has(String(n.id))) map.set(String(n.id), n);
  }
  return map;
}

/** 返回祖先链（从父到根，[parent, grandparent, ...]） */
export function ancestorsOf(node, map) {
  const out = [];
  if (!node || !map) return out;
  const seen = new Set([String(node.id)]);
  let cur = node;
  let guard = 0;
  while (cur && guard++ < 100) {
    const pid = cur.parentId;
    if (pid === null || pid === undefined || pid === '') break;
    const key = String(pid);
    if (seen.has(key)) break;
    seen.add(key);
    const p = map.get(key);
    if (!p) break;
    out.push(p);
    cur = p;
  }
  return out;
}

export function isDescendant(node, ancestorId, map) {
  if (!node || ancestorId == null) return false;
  return ancestorsOf(node, map).some(a => String(a.id) === String(ancestorId));
}

/** 叶子文本节点（无子节点，或有子节点但自身带文本） */
export function isLeafText(node, map) {
  if (!node || !hasText(node) || isDecor(node)) return false;
  const hasChildren = (Array.isArray(node.children) && node.children.length > 0) || (node.isParent === true);
  return !hasChildren || isTextNode(node);
}

/** 组件类型（完整组件内部豁免）：dialog/card/table 子项由组件自身负责 */
export function isComponentInternal(node, map) {
  if (!node || !map) return false;
  const anc = ancestorsOf(node, map);
  return anc.some(a => a.type === 'dialog' || a.type === 'table' || a.type === 'tabs' || a.type === 'list');
}

/** 测试数据候选：数字/日期/示例占位词 */
export function isDefaultStateNode(node) {
  return isDefaultState(node);
}

export default {
  DECOR_TYPES, CONTAINER_TYPES, TEXT_TYPES, INTERACTIVE_TYPES, FORM_TYPES, BUTTON_TYPES, CONTENT_TYPES,
  isHidden, isDisabled, isDecor, isContainer, isControl, isFormControl, isInteractiveType, isClickable, hasText,
  isTextNode, isTableNode, isImageNode, isIconSemantic, isInputScrollable, isCell, isDefaultState, isCanvasShape,
  isNonTextLeaf, nodeMapOf, ancestorsOf, isDescendant, isLeafText, isComponentInternal,
};

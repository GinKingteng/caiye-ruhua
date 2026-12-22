/**
 * Axure RP → 统一 IR
 *
 * 通过 `vendor/zee-rp/scripts/rp-read.mjs <rp> --json --full`（process.execPath，120s 超时）
 * 读取 .rp 为 JSON，再把 pages/widgets/interactions 映射成 IR。
 *
 * 导出：
 *   parseRpToIr(rpPath, opts?) -> IR（finalize 后）  async
 *   buildIrFromRp(rpPath, opts?) -> 同 parseRpToIr（别名）  async
 *   readRpJson(rpPath, opts?) -> rp-read 原始 JSON  async
 *   rpJsonToIr(rp, opts?) -> IR（纯函数，供测试）
 *   mapRpAction(action, ctx) -> IR action[]（供测试）
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { fail } from '../errors.mjs';
import { finalizeIr, mapNodeType, IR_SCHEMA } from '../ir.mjs';
import { WARNING_CODES } from '../version.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RP_READ = path.resolve(HERE, '../../vendor/zee-rp/scripts/rp-read.mjs');

const READ_TIMEOUT_MS = 120000;
const READ_MAX_BUFFER = 256 * 1024 * 1024;

/* ----------------------------- 读取 rp-read ----------------------------- */

/** 读 .rp 为 rp-read 的 JSON。 */
export async function readRpJson(rpPath, { timeoutMs = READ_TIMEOUT_MS, execPath = process.execPath } = {}) {
  if (typeof rpPath !== 'string' || !rpPath.trim()) throw fail('E_RP_PARSE', { message: 'rp 路径为空' });
  let stat;
  try { stat = await readFile(rpPath); } catch (e) {
    throw fail('E_BAD_RP', { message: '无法读取原型文件，请确认文件存在且有读取权限后重新上传' });
  }
  if (!stat.length) throw fail('E_RP_PARSE', { message: 'rp 文件为空' });
  return await new Promise((resolve, reject) => {
    execFile(execPath, [RP_READ, rpPath, '--json', '--full'], {
      timeout: timeoutMs, maxBuffer: READ_MAX_BUFFER, encoding: 'utf8', windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) {
        const raw = (stderr || stdout || err.message || '').toString();
        if (err.killed || err.signal === 'SIGTERM') {
          reject(fail('E_RP_PARSE', { message: '原型文件解析超时，文件可能过大或结构异常，请重新导出 .rp 后重试', reason: 'timeout' }));
        } else if (/magic\s+[0-9a-f ]+!=\s*ac\s*ef|Not an Axure \.rp/i.test(raw)) {
          reject(fail('E_BAD_RP', { message: '不是有效的 Axure 原型文件（.rp 文件头应为 ac ef）。请确认选择的是 Axure 导出的 .rp 文件，或重新导出后再上传' }));
        } else if (/ENOENT|no such file/i.test(raw)) {
          reject(fail('E_RP_PARSE', { message: '原型文件不存在或已被移动，请重新上传' }));
        } else {
          // 不把脚本堆栈、绝对路径或英文原始报错透给用户
          reject(fail('E_RP_PARSE', { message: '这个 .rp 文件解析失败，结构无法识别。可以重新导出 .rp，或导出 HTML 包再试', exitCode: err.code }));
        }
        return;
      }
      const text = (stdout || '').trim();
      if (!text) { reject(fail('E_RP_PARSE', { message: 'rp-read 没有输出 JSON' })); return; }
      try {
        const json = JSON.parse(text);
        if (!json || typeof json !== 'object') throw new Error('不是对象');
        resolve(json);
      } catch (e) {
        reject(fail('E_RP_PARSE', { message: '这个 .rp 文件解析失败，结构无法识别。可以重新导出 .rp，或导出 HTML 包再试' }));
      }
    });
  });
}

/* -------------------------------- 工具 -------------------------------- */

function slug(s, fallback = 'page') {
  let out = String(s ?? '').trim().replace(/\s+/g, '-').replace(/[^\w\u4e00-\u9fff.-]+/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!out) out = fallback;
  return out.slice(0, 40);
}

function normEvent(rawEvent) {
  const s = String(rawEvent || 'OnClick').trim();
  const map = {
    onclick: 'click', ondblclick: 'dblclick', onload: 'load', onpageload: 'load',
    onbeforeunload: 'beforeunload', onmouseenter: 'mouseenter', onmouseleave: 'mouseleave',
    onmouseover: 'mouseover', onmouseout: 'mouseout', onmousedown: 'mousedown', onmouseup: 'mouseup',
    onmousemove: 'mousemove', onkeyup: 'keyup', onkeydown: 'keydown', onkeypress: 'keypress',
    ontextchange: 'change', onselectionchange: 'change', onfocus: 'focus', onlostfocus: 'blur',
    onblur: 'blur', onscroll: 'scroll', onresize: 'resize', oncontextmenu: 'contextmenu',
    onrightclick: 'contextmenu', onbeforeitemload: 'beforeItemLoad', onitemload: 'itemLoad',
    onitemtap: 'itemTap', onitemclick: 'itemClick', onitemselect: 'itemSelect',
    ondrag: 'drag', ondragdrop: 'drop', ondrop: 'drop', ontabchange: 'tabChange',
    onstatechange: 'stateChange', oncheck: 'change', onselectionchange2: 'change',
  };
  const key = s.toLowerCase().replace(/^on/, '').replace(/[^a-z]/g, '');
  return map['on' + key] || key || 'click';
}

const ARGB_TO_HEX = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return undefined;
  const u = (n >>> 0);
  const hex = u.toString(16).padStart(8, '0');
  const alpha = parseInt(hex.slice(0, 2), 16);
  if (alpha === 0) return undefined;
  if (alpha === 255) return `#${hex.slice(2).toUpperCase()}`;
  const r = parseInt(hex.slice(2, 4), 16), g = parseInt(hex.slice(4, 6), 16), b = parseInt(hex.slice(6, 8), 16);
  return `rgba(${r},${g},${b},${Math.round((alpha / 255) * 1000) / 1000})`;
};

/** 从 raw.MyStyle.body.PropList 提取样式（DOA 常量来自 vendor/zee-rp/scripts/ix-actions.mjs 实测） */
export function extractStyleFromRaw(raw) {
  const style = {};
  const props = raw?.MyStyle?.body?.PropList;
  if (!Array.isArray(props)) return style;
  for (const item of props) {
    if (!item || typeof item !== 'object') continue;
    const code = Number(item.DOAName);
    const val = item.Value;
    if (val == null) continue;
    switch (code) {
      case 3221225479: { // fill
        const c = ARGB_TO_HEX(val['fill-color']);
        if (c) style.fill = c;
        break;
      }
      case 3221225478: { // textColor
        const c = ARGB_TO_HEX(val['fill-color']);
        if (c) style.color = c;
        break;
      }
      case 3221225480: { // borderColor
        const c = ARGB_TO_HEX(val['fill-color']);
        if (c) style.borderColor = c;
        break;
      }
      case 3221225487: { // borderWidth
        const n = Number(val);
        if (Number.isFinite(n) && n >= 0) { style.borderWidth = n; if (n > 0) style.border = `${n}px solid ${style.borderColor || '#CCCCCC'}`; }
        break;
      }
      case 3221225542: { // opacity 0..1
        const n = Number(val);
        if (Number.isFinite(n)) style.opacity = Math.max(0, Math.min(1, n > 1 ? n / 100 : n));
        break;
      }
      case 3221225474: { // fontSize（存的是 CSS px 的 0.75 倍）
        const n = Number(val);
        if (Number.isFinite(n) && n > 0) style.fontSize = Math.round((n / 0.75) * 100) / 100;
        break;
      }
      case 3221225473: { // fontFamily
        if (typeof val === 'string' && val.trim()) style.fontFamily = val.trim();
        break;
      }
      case 3221225475: { // bold: 0=bold, 2=normal
        const n = Number(val);
        if (Number.isFinite(n)) style.fontWeight = n === 0 ? 700 : 400;
        break;
      }
      case 3221226473: { // 观测到值 700（字重）
        const n = Number(val);
        if (Number.isFinite(n) && n >= 100 && n <= 900) style.fontWeight = n;
        break;
      }
      default:
        break;
    }
  }
  return style;
}

const TYPE_OVERRIDES = {
  // Axure 短类型 → IR 类型（未能从通用别名表命中的）
  VectorShape: null, // 按文本/名称推断
  TextBox: 'input-text', TextArea: 'textarea', ComboBox: 'select', ListBox: 'select',
  Checkbox: 'checkbox', RadioButton: 'radio', ImageBox: 'image', DynamicPanel: 'dynamicPanel',
  Repeater: 'repeater', Table: 'table', TableCell: 'cell', MenuObject: 'menu',
  TreeNodeObject: 'other', InlineFrame: 'iframe', Ellipse: 'shape', HotSpot: 'box',
  HorizontalLine: 'line', VerticalLine: 'line', Button: 'button', Label: 'label',
  Heading: 'heading', Text: 'text', ImageMap: 'box', Connector: 'line',
  ReferenceDiagramObject: 'other', ListBox2: 'select', Tree: 'list', Box: 'box', Shape: 'shape',
};

const BUTTON_NAME_RE = /(^|[-_.\s])(btn|button|submit|cta|confirm|cancel|save|login|signin|search|next|prev|back|ok)([-_.\s]|$)/i;
const BUTTON_TEXT_RE = /^(提交|登录|注册|确定|取消|保存|删除|编辑|新增|添加|查询|重置|搜索|下一步|上一步|完成|返回|确认|发送|导出|下载|立即|去|换一换|查看更多|保存并|Sign in|Log in|Submit|Cancel|OK|Save|Delete|Search|Next|Back|Confirm|Continue|Next|Finish|Done)$/i;

function inferVectorType(w) {
  const text = String(w.text || '').trim();
  const name = String(w.name || '');
  if (text) {
    if (BUTTON_NAME_RE.test(name) || BUTTON_TEXT_RE.test(text)) return 'button';
    if (/(^|[-_.\s])(title|heading|h1|h2|h3)([-_.\s]|$)/i.test(name)) return 'heading';
    if (/(^|[-_.\s])(label)([-_.\s]|$)/i.test(name) && text.length <= 12) return 'label';
    return 'text';
  }
  if (/(^|[-_.\s])(bg|background|frame|rect|box|card|container|panel)([-_.\s]|$)/i.test(name)) return 'rect';
  return 'rect';
}

function mapWidgetType(w) {
  if (TYPE_OVERRIDES[w.type] !== undefined) {
    if (w.type === 'VectorShape') return inferVectorType(w);
    if (TYPE_OVERRIDES[w.type]) return TYPE_OVERRIDES[w.type];
  }
  const mapped = mapNodeType(w.type || w.className || '');
  return mapped;
}

/* ----------------------------- 交互映射 ----------------------------- */

function firstPageNameFromHuman(human) {
  const m = /打开页面「([^」]+)」/.exec(human || '');
  return m ? m[1] : null;
}
function urlFromHuman(human) {
  const m = /打开链接\s+(\S+?)(?:（(.*?)）)?$/.exec(human || '');
  return m ? m[1] : null;
}
function targetsFromHuman(human) {
  // `显示 a、b（300ms` / `设置面板 a、b 指定状态` / `设置文本 a、b = ...`
  const m = /^(?:显示|隐藏|切换显示|设置面板|设置文本|设置富文本|设置尺寸|置于顶层|置于底层|启用|禁用|切换启用|聚焦|旋转)\s+(.+?)(?=（|设置|指定|下一状态|上一状态|状态值|当前状态|，|$)/
    .exec(human || '');
  if (!m) return [];
  return m[1].split('、').map(s => s.trim()).filter(Boolean);
}

/**
 * 把 rp-read 的 action 映射为 IR action 数组。
 * ctx: { pageByName: Map<name,pageId>, widgetNameToId: Map<name,nodeId>, pageId, nodeName }
 */
export function mapRpAction(action, ctx = {}) {
  if (!action || typeof action !== 'object') return [];
  const rawType = String(action.type || '');
  const human = String(action.human || '');
  const rp1 = action.rp1 && typeof action.rp1 === 'object' ? action.rp1 : null;
  const out = [];
  const resolve = (name) => {
    if (!name) return undefined;
    if (ctx.widgetNameToId && ctx.widgetNameToId.has(name)) return ctx.widgetNameToId.get(name);
    return name;
  };
  const targets = targetsFromHuman(human);
  const targetNames = targets.length ? targets : (rp1?.target ? [String(rp1.target)] : []);

  const pushTargets = (type, extra = {}) => {
    if (!targetNames.length) { out.push({ type, ...extra }); return; }
    for (const t of targetNames) out.push({ type, target: resolve(t), ...extra });
  };

  switch (rawType) {
    case 'link': {
      if (/^打开页面/.test(human) || rp1?.type === 'link' && !rp1?.url) {
        const pageName = firstPageNameFromHuman(human) || (rp1?.page ?? rp1?.target) || null;
        const pageId = pageName && ctx.pageByName ? ctx.pageByName.get(pageName) : undefined;
        const external = /新窗口/.test(human);
        out.push({
          type: pageId ? 'openLink' : (pageName && /\.html?$|^https?:|^#|^\//.test(pageName) ? 'openUrl' : 'openLink'),
          ...(pageId ? { target: pageId } : pageName && /\.html?$|^https?:|^#|^\//.test(pageName) ? { value: pageName } : { target: pageName || '(未指定页面)' }),
          ...(external ? { external: true } : {}),
        });
      } else {
        const url = urlFromHuman(human) || rp1?.url || rp1?.value || (firstPageNameFromHuman(human));
        const external = /新窗口/.test(human);
        out.push({ type: 'openUrl', value: url || '(未指定链接)', ...(external ? { external: true } : {}) });
      }
      break;
    }
    case 'show': case 'hide': case 'toggle': {
      pushTargets(rawType, { effect: rawType });
      break;
    }
    case 'set-panel-state': {
      pushTargets('setPanelState', { effect: rp1?.state || rp1?.mode || 'state' });
      break;
    }
    case 'set-text': {
      let text = '';
      const tm = /=\s*(.*)$/.exec(human);
      if (tm) text = tm[1].trim();
      if (rp1?.text != null) text = String(rp1.text);
      pushTargets('setText', { value: text });
      break;
    }
    case 'set-variable': {
      const nm = /设置全局变量\s+(.+?)\s*=/.exec(human);
      const name = rp1?.name || (nm ? nm[1].trim() : '');
      const vm = /=\s*(.*)$/.exec(human);
      const value = rp1?.value != null ? String(rp1.value) : (vm ? vm[1].trim() : '');
      out.push({ type: 'setVar', name: name || '(未知变量)', value });
      break;
    }
    case 'wait': {
      const m = /等待\s+(\d+)\s*ms/.exec(human);
      const duration = Number(rp1?.duration ?? (m ? m[1] : 0)) || 0;
      out.push({ type: 'wait', duration });
      break;
    }
    case 'move': case 'set-position': case 'set-size': case 'rotate': case 'focus':
    case 'set-panel-order': case 'enable': case 'disable': case 'toggle-enabled': {
      // IR 没有直接对应类型：保留目标 + 原始类型说明，便于 IX 规则识别无响应动作
      pushTargets('unknown', { effect: rawType, value: human });
      break;
    }
    default: {
      if (/alert/i.test(rawType) || /弹出|提示框|对话框/.test(human)) {
        out.push({ type: 'alert', value: human });
      } else {
        out.push({ type: 'unknown', effect: rawType || 'unknown', value: human, ...(targetNames[0] ? { target: resolve(targetNames[0]) } : {}) });
      }
      break;
    }
  }
  // 保留 rp1 的告警可用性：rp1 === null 表示 rp-read 未能结构化该动作
  if (rp1 === null) {
    for (const a of out) if (!a.effect) a.effect = rawType || 'unknown';
  }
  return out;
}

function mapInteractions(widgetIxs, ctx, { targetNode, warnings, pageId }) {
  const out = [];
  if (!Array.isArray(widgetIxs)) return out;
  for (const ix of widgetIxs) {
    if (!ix || typeof ix !== 'object') continue;
    if (ix.disabled === true) continue;
    const event = normEvent(ix.event);
    const cases = Array.isArray(ix.cases) ? ix.cases : [];
    if (!cases.length) {
      out.push({ event, case: 'default', conditions: [], actions: [] });
      continue;
    }
    cases.forEach((kase, ci) => {
      if (!kase || kase.disabled === true) return;
      const actions = [];
      for (const a of kase.actions || []) {
        if (a?.disabled === true) continue;
        actions.push(...mapRpAction(a, ctx));
      }
      const conditions = [];
      if (kase.hasCondition === true) {
        conditions.push({ expr: kase.conditionHash ? `condition:${String(kase.conditionHash).slice(0, 12)}` : 'condition', static: null });
      } else if (kase.hasCondition === null) {
        conditions.push({ expr: 'condition:unknown', static: null });
      }
      out.push({
        event,
        case: String(kase.description || `case-${ci + 1}`).trim() || `case-${ci + 1}`,
        conditions,
        actions,
      });
    });
  }
  return out;
}

/* ------------------------------- 主映射 ------------------------------- */

/** rp-read JSON → IR（纯函数） */
export function rpJsonToIr(rp, { sourceName = '', version = null } = {}) {
  if (!rp || typeof rp !== 'object') throw fail('E_RP_PARSE', { message: 'rp-read 输出为空或格式不对' });
  const warnings = [];
  const limits = [];
  const adapters = [{ name: 'rp-read', path: 'vendor/zee-rp/scripts/rp-read.mjs', version: rp.version != null ? String(rp.version) : null }];

  if (rp.version != null && ![9, 10, 11].includes(Number(rp.version))) {
    warnings.push({ code: 'AXURE_VERSION_UNKNOWN', detail: `Axure 版本 ${rp.version} 不在已实测的 9/10/11 范围内，按 9 处理` });
  }
  const problems = Array.isArray(rp.problems) ? rp.problems : [];
  for (const p of problems.slice(0, 50)) {
    const detail = `rp-read: ${p.type || 'problem'}: ${p.message || JSON.stringify(p)}`;
    const code = /expr|dangling|unresolved|unnamed|missing/i.test(String(p.type || '')) ? 'MASTER_UNRESOLVED' : 'UNSUPPORTED_TYPE';
    warnings.push({ code, detail });
  }
  if (Array.isArray(rp.duplicates) && rp.duplicates.length) {
    limits.push(`rp-read 检测到 ${rp.duplicates.length} 处重复项（页面/元件名冲突）`);
  }

  const rawPages = Array.isArray(rp.pages) ? rp.pages : [];
  if (!rawPages.length) warnings.push({ code: 'UNSUPPORTED_TYPE', detail: 'rp 中没有可解析的页面' });

  // 页面 id：page-<序号>-<slug(name)>；重名页面追加序号避免碰撞
  const usedPageIds = new Set();
  const pages = rawPages.map((p, idx) => {
    let id = `page-${idx + 1}-${slug(p?.name || 'page')}`;
    while (usedPageIds.has(id)) id = `${id}-${idx + 1}`;
    usedPageIds.add(id);
    return { raw: p || {}, id, name: String(p?.name ?? '').trim() };
  });
  const pageByName = new Map();
  for (const p of pages) if (p.name && !pageByName.has(p.name)) pageByName.set(p.name, p.id);

  const irPages = pages.map((pg) => {
    const rawPage = pg.raw;
    const rawWidgets = Array.isArray(rawPage.widgets) ? rawPage.widgets : [];
    // Layer 父子关系：Layer.raw.DiagramObjects[].ref = "Axure:DiagramObject:VectorShape#18"
    const widgetById = new Map();
    for (const w of rawWidgets) if (w && w.id != null) widgetById.set(Number(w.id), w);
    const layerChildren = new Map(); // layerWidgetId -> [childWidgetId]
    const childToLayer = new Map(); // childWidgetId -> layerWidgetId
    for (const w of rawWidgets) {
      if (!w || w.type !== 'Layer') continue;
      const objs = w.raw?.DiagramObjects;
      if (!Array.isArray(objs)) continue;
      for (const o of objs) {
        const ref = String(o?.ref || '');
        const m = /#(\d+)$/.exec(ref);
        if (!m) continue;
        const cid = Number(m[1]);
        if (!widgetById.has(cid)) continue;
        if (!layerChildren.has(Number(w.id))) layerChildren.set(Number(w.id), []);
        layerChildren.get(Number(w.id)).push(cid);
        if (!childToLayer.has(cid)) childToLayer.set(cid, Number(w.id));
      }
    }
    // 根 Layer 的 id（父节点不是 Layer 的 Layer 视为页面根层）
    const layerParent = (layerId) => {
      const pl = childToLayer.get(layerId);
      return pl && pl !== layerId ? pl : null;
    };
    const resolveParentWidget = (widgetId) => {
      let lid = childToLayer.get(widgetId) ?? null;
      const seen = new Set();
      while (lid && layerParent(lid) != null && !seen.has(lid)) { seen.add(lid); lid = layerParent(lid); }
      return lid;
    };

    const nodeIdOf = (widget) => `w${widget.id}`;
    const nodes = [];
    const nameToId = new Map();
    const typeWarnings = new Set();
    for (const w of rawWidgets) {
      if (!w || typeof w !== 'object') continue;
      if (w.type === 'Layer') continue; // 结构包装，不产出节点
      const nid = nodeIdOf(w);
      const type = mapWidgetType(w);
      const style = extractStyleFromRaw(w.raw);
      const text = w.text == null ? '' : String(w.text);
      // 合理默认（缺失时）
      if (['text', 'heading', 'label', 'button', 'link', 'input-text', 'input-password', 'select', 'textarea', 'checkbox', 'radio'].includes(type)) {
        if (!style.color) style.color = '#333333';
        if (!style.fontSize) style.fontSize = type === 'heading' ? 24 : 14;
        if (['button', 'input-text', 'input-password', 'select', 'textarea'].includes(type) && !style.fill) style.fill = '#FFFFFF';
      }
      const parentLayerId = resolveParentWidget(Number(w.id));
      const parentWidget = parentLayerId != null ? widgetById.get(parentLayerId) : null;
      const parentNodeId = parentWidget && parentWidget.type !== 'Layer' ? nodeIdOf(parentWidget) : null;
      // 隐藏：VisibleFromSettings=false 或 style.opacity=0
      const visible = !(w.raw?.VisibleFromSettings === false) && !(style.opacity === 0);
      const panelStates = Array.isArray(w.panel) ? w.panel.map(s => ({ name: String(s?.name ?? 'State'), nodes: [] })) : null;
      if (panelStates && panelStates.length > 1) {
        limits.push(`页面「${pg.name}」动态面板「${w.name || nid}」的 ${panelStates.length} 个状态内部元件未展开（rp-read 未输出状态内元件），相关规则仅按面板本身判断`);
      }
      const meta = {
        axureId: w.id ?? null,
        guid: w.guid || undefined,
        className: w.className || undefined,
        rawType: w.type || undefined,
        layerParent: parentWidget ? (parentWidget.name || `Layer#${parentLayerId}`) : undefined,
        maxLength: Number.isFinite(w.maxLength) ? w.maxLength : undefined,
        readOnly: w.readOnly === true ? true : undefined,
        shape: w.shape != null ? w.shape : undefined,
      };
      for (const k of Object.keys(meta)) if (meta[k] === undefined) delete meta[k];
      nodes.push({
        id: nid,
        name: String(w.name ?? '').trim(),
        type,
        text: text.trim(),
        x: Number.isFinite(Number(w.x)) ? Number(w.x) : 0,
        y: Number.isFinite(Number(w.y)) ? Number(w.y) : 0,
        w: Math.max(0, Number.isFinite(Number(w.w)) ? Number(w.w) : 0),
        h: Math.max(0, Number.isFinite(Number(w.h)) ? Number(w.h) : 0),
        parentId: parentNodeId,
        visible,
        state: visible ? 'default' : 'hidden',
        style,
        interactions: [],
        children: [],
        states: panelStates,
        order: nodes.length,
        interactive: ['button', 'link', 'input-text', 'input-password', 'select', 'textarea', 'checkbox', 'radio', 'formSubmit', 'tab', 'menuItem', 'listItem', 'iconButton'].includes(type) || (Array.isArray(w.interactions) && w.interactions.length > 0),
        meta,
        source: { kind: 'axure', rawId: String(w.id ?? nid) },
      });
      if (w.name && !nameToId.has(String(w.name).trim())) nameToId.set(String(w.name).trim(), nid);
    }

    // 容器内元件（中继器行模板 / 动态面板状态等，rp-read 放在 containedWidgets）
    const contained = Array.isArray(rp.containedWidgets) ? rp.containedWidgets : [];
    // containedWidgets 没有页归属字段时，按 container 名称匹配页面内中继器/面板；仅当该页存在同名容器才纳入
    const pageWidgetNames = new Set(rawWidgets.map(w => String(w?.name ?? '').trim()).filter(Boolean));
    let containedAdded = 0;
    for (const cw of contained) {
      if (!cw || typeof cw !== 'object') continue;
      const containerNames = Array.isArray(cw.container) ? cw.container : [];
      const owner = containerNames.find(cn => {
        const m = /^(.+?)(?:\(|（|$)/.exec(String(cn));
        return m && pageWidgetNames.has(m[1].trim());
      });
      if (!owner) continue;
      const nid = `c${cw.id}`;
      if (nodes.some(n => n.id === nid)) continue;
      const type = mapWidgetType(cw);
      const style = extractStyleFromRaw(cw.raw);
      const text = cw.text == null ? '' : String(cw.text);
      if (['text', 'heading', 'label', 'button', 'link'].includes(type)) {
        if (!style.color) style.color = '#333333';
        if (!style.fontSize) style.fontSize = type === 'heading' ? 24 : 14;
      }
      const ownerName = /^(.+?)(?:\(|（|$)/.exec(String(owner))?.[1]?.trim();
      nodes.push({
        id: nid,
        name: String(cw.name ?? '').trim(),
        type,
        text: text.trim(),
        x: Number.isFinite(Number(cw.x)) ? Number(cw.x) : 0,
        y: Number.isFinite(Number(cw.y)) ? Number(cw.y) : 0,
        w: Math.max(0, Number.isFinite(Number(cw.w)) ? Number(cw.w) : 0),
        h: Math.max(0, Number.isFinite(Number(cw.h)) ? Number(cw.h) : 0),
        parentId: nameToId.get(ownerName) || null,
        visible: true,
        state: 'default',
        style,
        interactions: [],
        children: [],
        states: null,
        order: nodes.length,
        interactive: false,
        meta: { container: owner, axureId: cw.id ?? null, className: cw.className || undefined, contained: true },
        source: { kind: 'axure', rawId: String(cw.id ?? nid) },
      });
      containedAdded++;
    }
    if (containedAdded) limits.push(`页面「${pg.name}」包含 ${containedAdded} 个容器内元件（中继器/动态面板模板），坐标为容器内相对坐标`);

    // 交互映射（需要全页 name→nodeId 映射）
    const ctx = { pageByName, widgetNameToId: nameToId, pageId: pg.id };
    for (const node of nodes) {
      const wid = Number(node.meta?.axureId);
      const wObj = widgetById.get(wid);
      if (wObj && Array.isArray(wObj.interactions) && wObj.interactions.length) {
        node.interactions = mapInteractions(wObj.interactions, ctx, { targetNode: node, warnings, pageId: pg.id });
      }
    }
    // 页级交互（OnPageLoad 等）放 page.meta.interactions
    const pageIxs = mapInteractions(rawPage.interactions, { pageByName, widgetNameToId: nameToId, pageId: pg.id }, { warnings, pageId: pg.id });

    // children 归属：parentId → children
    for (const n of nodes) {
      if (n.parentId) {
        const parent = nodes.find(x => x.id === n.parentId);
        if (parent) parent.children.push(n.id);
      }
    }
    // 有父节点的子元件保持相对页面坐标；页面几何取最大值
    let maxX = 0, maxY = 0;
    for (const n of nodes) {
      if (n.visible === false) continue;
      if (n.w <= 0 || n.h <= 0) continue;
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + n.h);
    }
    const pageWidth = Math.max(1024, Math.ceil(maxX));
    const pageHeight = Math.max(600, Math.ceil(maxY));
    if (rawWidgets.some(w => w && w.type === 'Layer')) {
      // Layer 的几何为 null，已跳过
    }
    for (const ixt of pageIxs) {
      for (const a of ixt.actions) {
        if (a.type === 'openLink' && a.target && !pages.some(p => p.id === a.target)) {
          warnings.push({ code: 'MASTER_UNRESOLVED', detail: `页面「${pg.name}」的交互指向不存在的页面「${a.target}」` });
        }
      }
    }
    return {
      id: pg.id,
      name: pg.name || pg.id,
      width: pageWidth,
      height: pageHeight,
      nodes,
      evidence: { screenshot: null, screenshotError: null, scale: 1, imageW: 0, imageH: 0 },
      meta: {
        axureName: pg.name,
        folder: rawPage.folder || undefined,
        record: rawPage.record ?? undefined,
        interactions: pageIxs.length ? pageIxs : undefined,
      },
    };
  });

  // flows：从 openLink 交互推导
  const flowSet = new Map();
  for (const page of irPages) {
    const allIx = [];
    for (const n of page.nodes) allIx.push(...n.interactions);
    if (Array.isArray(page.meta?.interactions)) allIx.push(...page.meta.interactions);
    for (const ix of allIx) {
      for (const a of ix.actions || []) {
        if (a.type !== 'openLink' || !a.target) continue;
        const to = a.target;
        if (!pages.some(p => p.id === to)) continue; //  unresolved targets -> IX-02, not flow
        const key = `${page.id}|${to}|${a.target}|${ix.event}`;
        if (!flowSet.has(key)) flowSet.set(key, { from: page.id, to, via: '', event: ix.event || 'click' });
      }
    }
  }
  // via 最好填触发节点 id
  for (const page of irPages) {
    for (const n of page.nodes) {
      for (const ix of n.interactions) {
        for (const a of ix.actions || []) {
          if (a.type !== 'openLink' || !a.target) continue;
          const key = `${page.id}|${a.target}|${a.target}|${ix.event}`;
          if (flowSet.has(key)) flowSet.get(key).via = n.id;
        }
      }
    }
  }
  const flows = [...flowSet.values()];

  // 版本未知/未实测
  if (rp.version != null && [9, 10, 11].includes(Number(rp.version))) {
    adapters.push({ name: 'axure-rp-reader', version: String(rp.version) });
  }
  if (!rawPages.length) limits.push('未能从 rp 中读取到页面');
  limits.push('样式取自 MyStyle.PropList 的已知 DOA 属性；缺失字段使用默认值（正文 #333333 / 14px，表单控件与按钮底色 #FFFFFF）');
  limits.push('动态面板状态内部元件未展开（仅保留状态名）；中继器行模板元件按容器内相对坐标纳入');

  const ir = {
    schema: IR_SCHEMA,
    project: {
      name: sourceName || 'rp-prototype',
      inputKind: 'rp',
      pageCount: irPages.length,
      widgetCount: irPages.reduce((acc, p) => acc + p.nodes.length, 0),
      sourceHash: '',
    },
    pages: irPages,
    flows,
    parseReport: { supported: true, warnings, limits, adapters },
    spec: null,
    design: { pageWidths: irPages.map(p => ({ pageId: p.id, width: p.width, height: p.height })) },
  };
  return ir;
}

/** 运行 interaction-lint 补充告警（失败不影响主流程） */
async function runInteractionLint(rpJson, addWarning) {
  try {
    const mod = await import(new URL('../../vendor/zee-rp/scripts/interaction-lint.mjs', import.meta.url).href);
    if (typeof mod.lintNativeInteractions !== 'function') return;
    const variables = Array.isArray(rpJson.globalVariables)
      ? rpJson.globalVariables.filter(v => v && typeof v.name === 'string')
      : [];
    const version = [9, 10, 11].includes(Number(rpJson.version)) ? Number(rpJson.version) : 9;
    const owners = [];
    for (const page of rpJson.pages || []) {
      if (Array.isArray(page.interactions) && page.interactions.length) {
        owners.push({ page: page.name, name: `${page.name}#page`, interactions: page.interactions });
      }
      for (const w of page.widgets || []) {
        if (Array.isArray(w.interactions) && w.interactions.length) {
          owners.push({ page: page.name, name: w.name || `${w.type}#${w.id}`, widgetId: w.id, interactions: w.interactions });
        }
      }
    }
    if (!owners.length) return;
    const res = mod.lintNativeInteractions(owners, variables, version);
    const diags = Array.isArray(res?.diagnostics) ? res.diagnostics : [];
    for (const d of diags.slice(0, 100)) {
      addWarning('EXPR_UNPARSED', `interaction-lint ${d.code || d.severity || 'lint'}: ${d.message || JSON.stringify(d).slice(0, 200)}${d.page ? `（页面 ${d.page}）` : ''}`);
    }
  } catch {
    // 可选增强，失败静默
  }
}

/** 解析 .rp 为 IR */
export async function parseRpToIr(rpPath, opts = {}) {
  const rp = await readRpJson(rpPath, opts);
  let name = opts.name;
  if (!name) {
    try {
      const raw = await readFile(rpPath);
      name = path.basename(String(rpPath));
      rp._size = raw.length;
    } catch { name = path.basename(String(rpPath)); }
  }
  const ir = rpJsonToIr(rp, { sourceName: name, version: rp.version ?? null });
  // 补充 interaction-lint 告警
  await runInteractionLint(rp, (code, detail) => {
    if (WARNING_CODES.includes(code)) ir.parseReport.warnings.push({ code, detail });
  });
  if (opts.sourceHash) ir.project.sourceHash = String(opts.sourceHash).toLowerCase();
  const finalized = finalizeIr(ir);
  // finalize 后 warnings 已去重排序
  return finalized;
}

/** 别名 */
export const buildIrFromRp = parseRpToIr;

export default { parseRpToIr, buildIrFromRp, readRpJson, rpJsonToIr, mapRpAction, extractStyleFromRaw };

// M1 · 按操作还原「交互版」：把已采集的悬停 / 聚焦 / 输入后状态写成 Axure 原生交互。
//
// 输入是「初始页面」与「各状态页」的 rp1 文本（scene-snapshot 的 captureStates 产出）。
// 思路（默认关时完全不调用，产物与旧行为一致）：
//   1. 在每个交互状态页的 rp1 里，触发元素与「该状态才出现」的目标块都能按 widget 逻辑 id 找到
//      （rp1 的 #id 来自 DOM id；触发元素在采集时用 selector 查 DOM 取 id）。
//   2. 把这些新增块从状态页原样搬到初始页面（初始页里没有的触发块/目标块，例如未悬停时被导入器丢掉的下拉），
//      冲突的内部 id 改名为 ix_ 前缀；目标块加 hidden=true（初始隐藏）。
//   3. 在初始页的触发元素上写原生事件：hover → mouseover 显示 / mouseout 隐藏；focus → focus 显示 / blur 隐藏；
//      input → change（Axure OnTextChange）显示目标。
//   4. 找不到稳定 id、目标纯样式变化（无显隐目标）或容器定位失败 → 不动初始页，返回 warning（保留画面页，不静默失败）。
//
// 只用 RP/1 的基础事件与 show/hide 动作（Axure 9 / 11 的 RP 模板都实测可装配），不写条件/变量/面板状态。

const PAGE_RE = /^page\s+#page_(\d+)\b/;
const NODE_RE = /^(\s*)(@?[A-Za-z][A-Za-z0-9_-]*)\s+#([A-Za-z0-9_.-]+)(?=\s|\[|$)/;
const NAME_RE = /\bname="((?:[^"\\]|\\.)*)"/;
const HIDDEN_RE = /\bhidden\s*=\s*true\b/;

/** 只有显式 options.ix === true 才开启交互版（默认关；字符串/其它值不当作开启）。 */
export function sceneIxEnabled(options) {
  return !!(options && options.ix === true);
}

/** selector 里能直接取出 #id 时返回（兼容旧式 #id 选择器；nth-of-type 路径由采集阶段查 DOM 补 triggerId）。 */
export function selectorId(selector) {
  const s = String(selector || '');
  const m = /(?:^|[\s>+~(])#([A-Za-z][A-Za-z0-9_-]*)/.exec(s);
  return m ? m[1] : '';
}

/**
 * 解析 rp1 文本：页面、节点树（逻辑 id、缩进、行号、子树结束行、父子/子节点）。
 * 不是完整 rp1 编译器，只解析「页面 + 节点声明行」这一层所需的树结构；动作/事件行保持原样不动。
 */
export function parseRp1(text) {
  const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    const m = PAGE_RE.exec(lines[i]);
    if (m) starts.push({ line: i, pageNo: Number(m[1]) });
  }
  const pages = starts.map((s, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1].line : lines.length;
    const nodes = [];
    const byId = new Map();
    const stack = [];
    for (let i = s.line + 1; i < end; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (/^\s*(\+|:|\/\/|#)/.test(line)) continue;
      const m = NODE_RE.exec(line);
      if (!m) continue;
      const indent = m[1].length;
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop().endLine = i;
      const node = {
        id: m[3], kind: m[2], line: i, indent, endLine: end, children: [],
        parent: stack.length ? stack[stack.length - 1] : null, raw: line,
      };
      if (node.parent) node.parent.children.push(node);
      nodes.push(node);
      if (!byId.has(node.id)) byId.set(node.id, node);
      stack.push(node);
    }
    while (stack.length) stack.pop().endLine = end;
    const nm = NAME_RE.exec(lines[s.line] || '');
    return { pageNo: s.pageNo, startLine: s.line, endLine: end, name: nm ? nm[1] : '', nodes, byId };
  });
  return { lines, pages };
}

function subtreeOf(node) {
  const out = [];
  const walk = (n) => { out.push(n); for (const c of n.children) walk(c); };
  walk(node);
  return out;
}

function pageIds(page) { return new Set(page.nodes.map((n) => n.id)); }

function hiddenIdSet(page) {
  const out = new Set();
  for (const n of page.nodes) if (HIDDEN_RE.test(n.raw)) out.add(n.id);
  return out;
}

function ancestorsOf(node) {
  const out = [];
  let p = node.parent;
  while (p) { out.push(p); p = p.parent; }
  return out;
}

/** 目标只取「容器/可显隐块」；触发元素自身（不存在于初始页时）子树里的纯文字标签不当作目标。 */
function isLabelKind(kind) {
  return /^(label|button|badge)$/i.test(String(kind || ''));
}

function nodeName(node) {
  const m = NAME_RE.exec(node.raw || '');
  return m ? m[1] : '';
}

/** 在 state 页里找「目标块」：相对原始初始页新增（或原隐藏现显示）的、与触发元素关联的显隐块。 */
function findTargets({ sTrigger, sPage, base0Ids, base0Hidden, triggerInBase }) {
  const picked = [];
  if (!triggerInBase) {
    // 触发元素本身不在初始页（如未悬停时被导入器丢掉的下拉入口）：目标 = 它子树里新增的非文字容器块（最高层）。
    const walk = (n) => {
      for (const ch of n.children) {
        if (!base0Ids.has(ch.id) && !isLabelKind(ch.kind)) { picked.push(ch); continue; }
        if (n === sTrigger && isLabelKind(ch.kind)) continue;
        if (!base0Ids.has(ch.id)) walk(ch); // 文字块下面一般没有容器；有就继续找
      }
    };
    walk(sTrigger);
  } else {
    // 触发元素在初始页：目标 = 新增块里父节点是触发元素祖先（含触发元素自身）的那些根。
    const trigAnc = new Set(ancestorsOf(sTrigger).map((n) => n.id));
    trigAnc.add(sTrigger.id);
    const newRoots = sPage.nodes.filter((n) => !base0Ids.has(n.id) && (!n.parent || base0Ids.has(n.parent.id)));
    for (const r of newRoots) if (r.parent && trigAnc.has(r.parent.id)) picked.push(r);
    // 原初始页里已有、但 hidden=true；在这个状态页里显示出来了 → 也可以由事件来显隐。
    for (const n of sPage.nodes) {
      if (!base0Ids.has(n.id) || !base0Hidden.has(n.id) || HIDDEN_RE.test(n.raw)) continue;
      if (n.parent && trigAnc.has(n.parent.id)) picked.push(n);
    }
  }
  // 去重：只保留最高层（祖先/后代同时命中时留祖先）
  const ids = new Set(picked.map((n) => n.id));
  return picked.filter((n) => {
    let p = n.parent;
    while (p) { if (ids.has(p.id)) return false; p = p.parent; }
    return true;
  });
}

/** 插入块时把冲突的内部 id 改名（ix_ 前缀），并同步块内 target= 引用。 */
function buildIdMap(node, baseNowIds, stateLines) {
  const map = {};
  const used = new Set(baseNowIds);
  for (const n of subtreeOf(node)) {
    if (!baseNowIds.has(n.id)) continue;
    let next = 'ix_' + n.id;
    let k = 2;
    while (used.has(next)) next = 'ix_' + k++ + '_' + n.id;
    map[n.id] = next;
    used.add(next);
  }
  return map;
}

function renameInBlock(line, idMap) {
  const keys = Object.keys(idMap);
  if (!keys.length) return line;
  let out = line.replace(/#([A-Za-z0-9_.-]+)/g, (m, id) => (idMap[id] ? '#' + idMap[id] : m));
  out = out.replace(/\btarget=([A-Za-z0-9_.-]+)/g, (m, id) => (idMap[id] ? 'target=' + idMap[id] : m));
  out = out.replace(/\btarget="#([A-Za-z0-9_.-]+)"/g, (m, id) => (idMap[id] ? `target="#${idMap[id]}"` : m));
  return out;
}

/**
 * 生成要插入的块文本（state 页的 node 子树）：改名冲突 id；对 hiddenIds 中的节点声明行补 hidden=true。
 * 返回行数组（不含换行符）。
 */
function blockLinesForInsert({ state, node, baseNowIds, hiddenIds }) {
  const idMap = buildIdMap(node, baseNowIds, state.lines);
  const out = [];
  for (let i = node.line; i < node.endLine; i++) {
    let line = renameInBlock(state.lines[i], idMap);
    const m = NODE_RE.exec(line);
    if (m) {
      const id = m[3];
      if (hiddenIds.has(id) && !HIDDEN_RE.test(line)) line = line.replace(/\s+$/, '') + ' hidden=true';
    }
    out.push(line);
  }
  return { lines: out, idMap };
}

/** 在 base 页里找插入点（行号）：按 state 里的兄弟顺序插到「后面第一个在 base 中存在的兄弟」之前；否则插到父节点子树末尾。 */
function insertionLine(basePage, node) {
  const parent = node.parent;
  if (!parent) return null;
  const sibs = parent.children;
  const at = sibs.indexOf(node);
  for (let j = at + 1; j < sibs.length; j++) {
    const hit = basePage.byId.get(sibs[j].id);
    if (hit) return hit.line;
  }
  const bp = basePage.byId.get(parent.id);
  if (bp) return bp.endLine;
  return null;
}

function eventAlreadyCovered(triggerLines, event, actions) {
  // triggerLines：触发元素子树的行（含事件块）。找 +on.<event>: 块，在块内找动作行。
  const blockStarts = [];
  for (let i = 0; i < triggerLines.length; i++) {
    const m = /^(\s*)\+on\.([A-Za-z0-9_-]+):\s*$/.exec(triggerLines[i]);
    if (m && m[2] === event) blockStarts.push({ at: i, indent: m[1].length });
  }
  for (const bs of blockStarts) {
    let end = triggerLines.length;
    for (let j = bs.at + 1; j < triggerLines.length; j++) {
      const line = triggerLines[j];
      if (!line.trim()) continue;
      const ind = (/^\s*/.exec(line) || [''])[0].length;
      if (ind <= bs.indent) { end = j; break; }
    }
    const body = triggerLines.slice(bs.at + 1, end).join('\n');
    if (actions.every((a) => new RegExp('^\\s*' + a.type + '\\s+target=' + a.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'm').test(body))) return true;
  }
  return false;
}

function eventSpecsFor(action, targetIds) {
  const t = targetIds.map(String);
  // 同一事件的多个目标合并在一个事件块里（rp1 对同一元件不应重复声明同一个事件）。
  if (action === 'hover') return [
    { event: 'mouseover', actions: t.map((id) => ({ type: 'show', target: id })) },
    { event: 'mouseout', actions: t.map((id) => ({ type: 'hide', target: id })) },
  ];
  if (action === 'focus') return [
    { event: 'focus', actions: t.map((id) => ({ type: 'show', target: id })) },
    { event: 'blur', actions: t.map((id) => ({ type: 'hide', target: id })) },
  ];
  // input/change：输入后出现（建议框/校验提示/联动目标）→ change 显示目标
  return [{ event: 'change', actions: t.map((id) => ({ type: 'show', target: id })) }];
}

function warnLine(warnings, label, reason) {
  warnings.push(`交互版：「${label || '状态'}」${reason}，已保留画面页（该状态仍可单独查看）。`);
}

/**
 * 把交互状态写成初始页的原生交互。
 * @param {{baseRp1Text: string, states: Array<{key?:string,label?:string,kind?:string,trigger?:string,triggerId?:string,steps?:Array,rp1Text?:string}>}} input
 * @returns {{text:string, applied:number, interactions:Array, warnings:string[]}}
 */
export function applySceneInteractions({ baseRp1Text, states } = {}) {
  const original = String(baseRp1Text == null ? '' : baseRp1Text);
  const out = { text: original, applied: 0, interactions: [], warnings: [] };
  const list = Array.isArray(states) ? states : [];
  const pending = [];
  for (const st of list) {
    if (!st || typeof st.rp1Text !== 'string' || !st.rp1Text.trim()) continue;
    const steps = Array.isArray(st.steps) ? st.steps : [];
    const last = steps[steps.length - 1] || {};
    const action = String(last.action || '');
    let kind = '';
    if (action === 'hover' || st.kind === 'hover' || st.trigger === 'hover') kind = 'hover';
    else if (action === 'focus') kind = 'focus';
    else if (action === 'input') kind = 'input';
    if (!kind) continue; // 点击类状态不归交互版管（走页面跳转）
    pending.push({ st, last, kind });
  }
  if (!pending.length) return out;

  const base0 = parseRp1(original);
  if (!base0.pages.length) {
    out.warnings.push('交互版：初始页没有可解析的 rp1 页面，无法写入交互，已保留画面页。');
    return out;
  }
  const base0Ids = pageIds(base0.pages[0]);
  const base0Hidden = hiddenIdSet(base0.pages[0]);
  let lines = base0.lines.slice();

  const appliedInteractions = [];
  for (const { st, last, kind } of pending) {
    const label = String(st.label || st.key || '状态');
    const stateP = parseRp1(st.rp1Text);
    const sPage = stateP.pages[0];
    if (!sPage) { warnLine(out.warnings, label, '的状态页没有可解析的 rp1 页面，无法写入原生交互'); continue; }
    let triggerId = String(st.triggerId || '').trim() || selectorId(last.selector);
    if (!triggerId) {
      warnLine(out.warnings, label, '的触发元素没有稳定的 id（选择器是路径样式），无法把事件绑定到 Axure 元件');
      continue;
    }
    const sTrigger = sPage.byId.get(triggerId);
    if (!sTrigger) {
      warnLine(out.warnings, label, `的触发元素 #${triggerId} 在状态页 rp1 里找不到，无法写入原生交互`);
      continue;
    }
    const triggerInBase = base0Ids.has(triggerId);
    const targetNodes = findTargets({ sTrigger, sPage, base0Ids, base0Hidden, triggerInBase });
    if (!targetNodes.length) {
      warnLine(out.warnings, label, '没有可显隐的目标（可能只是样式变化或由脚本动态生成，如聚焦变色），无法写成原生显示/隐藏交互');
      continue;
    }
    const targetIds = targetNodes.map((n) => n.id);

    // 这一步产生的所有插入（重新解析当前 base，前面状态已插入的块已在里面）
    const inserted = []; // { oldId → newId }
    const idRename = {};
    const baseNow = parseRp1(lines.join('\n'));
    const baseNowIds = pageIds(baseNow.pages[0]);
    const desiredEvents = eventSpecsFor(kind, targetIds);

    // 决定要插入哪些块
    const toInsert = []; // { node, hiddenIds:Set }
    if (!triggerInBase) {
      if (!baseNowIds.has(triggerId)) {
        // 插入 trigger 整块（含目标子树）；找到「最外层新增祖先」（父在 base 存在）作为插入单位
        let top = sTrigger;
        while (top.parent && !baseNowIds.has(top.parent.id) && !base0Ids.has(top.parent.id)) top = top.parent;
        const hiddenInBlock = new Set(targetIds.filter((id) => subtreeOf(top).some((n) => n.id === id)));
        toInsert.push({ node: top, hiddenIds: hiddenInBlock });
      }
    } else {
      for (const t of targetNodes) {
        if (baseNowIds.has(t.id)) continue; // 已插入/原页已有（如 hidden 已在 base）：不需要再插
        // 找最外层新增祖先（父在 base 存在）
        let top = t;
        while (top.parent && !baseNowIds.has(top.parent.id)) top = top.parent;
        const hiddenInBlock = new Set(targetIds.filter((id) => subtreeOf(top).some((n) => n.id === id)));
        toInsert.push({ node: top, hiddenIds: hiddenInBlock });
      }
    }
    if (toInsert.length) {
      // 逐个插入（每插一次重新解析 base 以更新行号）
      for (const item of toInsert) {
        const cur = parseRp1(lines.join('\n'));
        const curPage = cur.pages[0];
        let node = item.node;
        // trigger 可能已被前面状态插入了（同一 trigger 的不同上下文）→ 跳过
        if (curPage.byId.has(node.id)) continue;
        let top = node;
        while (top.parent && !curPage.byId.has(top.parent.id)) top = top.parent;
        const anchor = insertionLine(curPage, top);
        if (anchor == null) {
          warnLine(out.warnings, label, `的目标 #${node.id} 无法定位到初始页的容器`);
          continue;
        }
        const built = blockLinesForInsert({ state: stateP, node: top, baseNowIds: pageIds(curPage),
          hiddenIds: new Set([...item.hiddenIds].filter((id) => subtreeOf(top).some((n) => n.id === id))) });
        lines.splice(anchor, 0, ...built.lines);
        Object.assign(idRename, built.idMap);
        if (item.node === sTrigger || top === sTrigger) { /* trigger inserted */ }
        inserted.push({ topId: top.id, idMap: built.idMap });
      }
    }

    // 事件写进（重新解析后的）初始页触发元素
    const after = parseRp1(lines.join('\n'));
    const bPage = after.pages[0];
    const bTrigger = bPage.byId.get(triggerId);
    if (!bTrigger) { warnLine(out.warnings, label, `的触发元素 #${triggerId} 没能出现在初始页里，交互未写入`); continue; }
    // target 必须都在初始页里（否则动作引用悬空）
    const existingTargets = targetNodes.map((n) => idRename[n.id] || n.id).filter((id) => bPage.byId.has(id));
    if (!existingTargets.length) { warnLine(out.warnings, label, `的目标块没能出现在初始页里（容器未找到），交互未写入`); continue; }
    const eventsToWrite = eventSpecsFor(kind, existingTargets);
    const trigLines = lines.slice(bTrigger.line, bTrigger.endLine);
    const addLines = [];
    const written = [];
    for (const spec of eventsToWrite) {
      if (eventAlreadyCovered(trigLines, spec.event, spec.actions)) continue;
      addLines.push(' '.repeat(bTrigger.indent + 2) + '+on.' + spec.event + ':');
      for (const a of spec.actions) addLines.push(' '.repeat(bTrigger.indent + 4) + `${a.type} target=${a.target}`);
      written.push(spec);
    }
    if (!written.length && !appliedInteractions.some((x) => x.triggerId === triggerId && x.kind === kind)) {
      // 全部事件已存在（同一 trigger 的重复状态）→ 仍记录（去重后的事件里），但不重复计数
      const dup = appliedInteractions.find((x) => x.triggerId === triggerId);
      if (!dup) continue;
    }
    if (addLines.length) lines.splice(bTrigger.line + 1, 0, ...addLines);
    const rec = {
      key: st.key || '', label, kind, triggerId,
      triggerName: nodeName(sTrigger) || bTrigger.id,
      events: (written.length ? written : eventsToWrite).map((s) => ({ event: s.event, actions: s.actions })),
      targets: existingTargets,
      targetNames: existingTargets.map((id) => nodeName(bPage.byId.get(id)) || id),
    };
    // 同一 trigger + kind 的重复状态：合并，不重复计
    const dupIdx = appliedInteractions.findIndex((x) => x.triggerId === triggerId && x.kind === kind);
    if (dupIdx >= 0) appliedInteractions[dupIdx] = rec; else appliedInteractions.push(rec);
  }

  if (appliedInteractions.length) {
    out.text = lines.join('\n');
    out.applied = appliedInteractions.length;
    out.interactions = appliedInteractions;
  } else {
    out.text = original;
  }
  return out;
}

/**
 * 交互类规则 IX-01 / 02 / 03 / 07 / 08 / 09 / 10（§5.3.3）
 * IX-01/02/07 复用 vendor/zee-rp/studio/interaction-lint.mjs 的诊断
 * （经 rules/context.mjs 的 buildLintDoc 把 IR 投影成 studio lint doc）。
 */
import { getRuleMeta } from './meta.mjs';
import { isHidden, nodeMapOf, ancestorsOf, hasText } from './exempt.mjs';
import { BUTTON_TYPES } from './exempt.mjs';

const meta = id => getRuleMeta(id);

function str(v) { return v == null ? '' : String(v); }

function allActionsOf(page) {
  const out = [];
  for (const n of page.nodes || []) {
    for (const ix of Array.isArray(n.interactions) ? n.interactions : []) {
      for (const a of Array.isArray(ix.actions) ? ix.actions : []) {
        if (a && typeof a === 'object') out.push({ node: n, ix, action: a });
      }
    }
  }
  return out;
}

function interactionDataAvailable(ctx) {
  if (ctx.inputKind === 'rp') return true;
  for (const { nodes } of ctx.pages) {
    for (const n of nodes) {
      if (Array.isArray(n.interactions) && n.interactions.length) return true;
    }
  }
  return false;
}

function noDataSkip(ctx, ruleId, detail) {
  if (ctx.inputKind === 'html-single') {
    ctx.skip(ruleId, 'generic-html', '通用 HTML 单页无交互数据');
    return true;
  }
  if (!interactionDataAvailable(ctx)) {
    ctx.skip(ruleId, 'generic-html', detail || '通用 HTML 无交互数据');
    return true;
  }
  return false;
}

function nodeOf(ctx, pageId, nodeId) {
  const entry = ctx.getPage(pageId);
  if (!entry) return { entry: null, node: null };
  return { entry, node: entry.nodeMap.get(String(nodeId)) || null };
}

/* ------------------------------- IX-01 ------------------------------- */
function checkIx01(ir, ctx) {
  if (noDataSkip(ctx, 'IX-01')) return [];
  const out = [];
  const diags = ctx.lintDiagnostics('W_BUTTON_NO_INTERACTION');
  for (const d of diags) {
    if (!d || d.code !== 'W_BUTTON_NO_INTERACTION') continue;
    const { entry, node } = nodeOf(ctx, d.pageId, d.nodeId);
    if (!entry) continue;
    const label = node?.name || (hasText(node) ? node.text : '') || node?.id || d.nodeId;
    out.push({
      ruleId: 'IX-01', severity: 'high',
      title: `可点击元件无交互：${label}`,
      detail: `节点「${label}」（${d.nodeId}，type=${node?.type || '?'}）可见且未禁用、无交互祖先，但未绑定任何交互动作。`,
      suggestion: '给该按钮/链接加点击动作（跳转/显示/提交），或在原型中标注为静态展示',
      pageId: d.pageId, nodeIds: [d.nodeId],
      snippet: String(node?.text || node?.name || '').slice(0, 120),
      confidence: 0.88,
      dedupeKey: `IX-01|${d.pageId}|${d.nodeId}`,
      meta: { lintCode: d.code, lintMessage: d.message },
    });
  }
  return out;
}

/* ------------------------------- IX-02 ------------------------------- */
function checkIx02(ir, ctx) {
  if (noDataSkip(ctx, 'IX-02')) return [];
  const out = [];
  const diags = ctx.lintDiagnostics('W_SHOW_MASKED_BY_HIDDEN_ANCESTOR');
  for (const d of diags) {
    if (!d || d.code !== 'W_SHOW_MASKED_BY_HIDDEN_ANCESTOR') continue;
    const { entry, node } = nodeOf(ctx, d.pageId, d.nodeId);
    const targetNode = entry?.nodeMap.get(String(d.targetNodeId)) || null;
    const ancestorNode = entry?.nodeMap.get(String(d.maskedByAncestorId)) || null;
    const ids = [d.nodeId, d.targetNodeId, d.maskedByAncestorId].filter(v => v != null).map(String);
    out.push({
      ruleId: 'IX-02', severity: 'medium',
      title: `显示动作被隐藏祖先遮蔽：${node?.name || d.nodeId} → ${targetNode?.name || d.targetNodeId}`,
      detail: `节点「${node?.name || d.nodeId}」的 show 动作目标是「${targetNode?.name || d.targetNodeId}」，但其祖先「${ancestorNode?.name || d.maskedByAncestorId}」初始隐藏且未在同序列显示，运行时目标仍不可见。`,
      suggestion: '先显示被隐藏的父容器，再显示子元件；或把父容器设为初始可见',
      pageId: d.pageId, nodeIds: ids,
      snippet: String(node?.text || node?.name || '').slice(0, 120),
      confidence: 0.85,
      dedupeKey: `IX-02|${d.pageId}|${d.nodeId}|${d.targetNodeId}|${d.maskedByAncestorId}`,
      meta: { lintCode: d.code, lintMessage: d.message, targetNodeId: d.targetNodeId, maskedByAncestorId: d.maskedByAncestorId },
    });
  }
  return out;
}

/* ------------------------------- IX-03 ------------------------------- */
function checkIx03(ir, ctx) {
  if (noDataSkip(ctx, 'IX-03')) return [];
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    for (const n of nodes) {
      for (const ix of Array.isArray(n.interactions) ? n.interactions : []) {
        for (const c of Array.isArray(ix.conditions) ? ix.conditions : []) {
          if (!c || (c.static !== true && c.static !== false)) continue;
          const truthy = c.static === true;
          out.push({
            ruleId: 'IX-03', severity: 'medium',
            title: `条件${truthy ? '恒真' : '恒假'}：${c.expr || (truthy ? 'true' : 'false')}`,
            detail: `节点「${n.name || n.id}」（${n.id}）的事件 ${ix.event} 分支 ${ix.case} 条件「${c.expr || '(空)'}」可静态判定为${truthy ? '真' : '假'}，该分支将${truthy ? '总是' : '永远不会'}执行。`,
            suggestion: '检查这个条件表达式是否写死；动态条件请引用变量',
            pageId: page.id, nodeIds: [n.id],
            snippet: String(c.expr || String(c.static)).slice(0, 120),
            confidence: 0.95,
            dedupeKey: `IX-03|${page.id}|${n.id}|${ix.event}|${ix.case}|${c.expr || ''}|${c.static}`,
            meta: { event: ix.event, case: ix.case, static: c.static, expr: c.expr || '' },
          });
        }
      }
    }
  }
  return out;
}

/* ------------------------------- IX-07 ------------------------------- */
const IX07_EXEMPT = new Set(['mask', 'background', 'page']);

function checkIx07(ir, ctx) {
  if (noDataSkip(ctx, 'IX-07')) return [];
  const out = [];
  const allActions = ctx.pages.reduce((acc, { page }) => acc + allActionsOf(page).length, 0);
  const diags = ctx.lintDiagnostics('W_UNREACHABLE_HIDDEN_LAYER');
  for (const d of diags) {
    if (!d || d.code !== 'W_UNREACHABLE_HIDDEN_LAYER') continue;
    const { entry, node } = nodeOf(ctx, d.pageId, d.nodeId);
    if (!entry) continue;
    if (node) {
      if (IX07_EXEMPT.has(node.type)) continue;
      if (node.meta?.static === true || node.meta?.isMask === true) continue;
    }
    const label = node?.name || node?.id || d.nodeId;
    out.push({
      ruleId: 'IX-07', severity: 'medium',
      title: `不可达隐藏层：${label}`,
      detail: `节点「${label}」（${d.nodeId}）初始隐藏，已扫描全工程 ${allActions} 个动作，没有任何 show/toggle/setPanelState 指向它或其祖先/所在状态。`,
      suggestion: '为这个隐藏层加一个显示入口，或改为初始可见，或删除',
      pageId: d.pageId, nodeIds: [d.nodeId],
      snippet: String(node?.text || node?.name || '').slice(0, 120),
      confidence: 0.82,
      dedupeKey: `IX-07|${d.pageId}|${d.nodeId}`,
      meta: { lintCode: d.code, scannedActions: allActions, lintMessage: d.message },
    });
  }
  return out;
}

/* ------------------------------- IX-08 ------------------------------- */
const DIALOG_TYPES = new Set(['dialog', 'mask', 'dynamicPanel']);
const CLOSE_ACTIONS = new Set(['hide', 'closePanel']);

function isDialogLike(n) {
  if (!n) return false;
  if (DIALOG_TYPES.has(n.type)) return true;
  if (n.meta?.isModal === true) return true;
  return /弹窗|对话框|抽屉|modal|dialog/i.test(String(n.name || ''));
}

function ancestorIdsOf(node, map) {
  return ancestorsOf(node, map).map(a => String(a.id));
}

function isInside(node, ancestorId, map) {
  if (String(node.id) === String(ancestorId)) return true;
  return ancestorIdsOf(node, map).includes(String(ancestorId));
}

function checkIx08(ir, ctx) {
  if (noDataSkip(ctx, 'IX-08')) return [];
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    const actions = allActionsOf(page);
    const layers = nodes.filter(n => n && isDialogLike(n));
    for (const L of layers) {
      const lid = String(L.id);
      // 打开源：show / toggle / setPanelState 指向 L
      const openSources = actions.filter(({ action }) =>
        (action.type === 'show' || action.type === 'toggle' || action.type === 'setPanelState') &&
        String(action.target ?? '') === lid);
      if (!openSources.length) continue;
      // 关闭出口
      let hasExit = false;
      const ancIds = [lid, ...ancestorIdsOf(L, map)];
      for (const { node, action } of actions) {
        if (!node || isHidden(node)) continue;
        if (CLOSE_ACTIONS.has(action.type) && ancIds.includes(String(action.target ?? ''))) {
          // 关闭动作来源需在 L 子树内，或页面上任意位置（如“取消”按钮）或 L 的 mask 兄弟
          if (isInside(node, lid, map)) { hasExit = true; break; }
          // 页面上任意动作对 L 或其祖先有 hide
          if (String(action.target ?? '') === lid) { hasExit = true; break; }
          // mask 兄弟
          const parentId = L.parentId != null ? String(L.parentId) : null;
          if (node.type === 'mask' && String(node.parentId ?? '') === String(parentId ?? '') && String(node.id) !== lid) { hasExit = true; break; }
        }
        if (action.type === 'openLink' && isInside(node, lid, map)) { hasExit = true; break; }
      }
      if (hasExit) continue;
      const sourceIds = [...new Set(openSources.map(s => String(s.node.id)))].sort();
      out.push({
        ruleId: 'IX-08', severity: 'high',
        title: `弹窗/动态面板打开后无关闭出口：${L.name || L.id}`,
        detail: `层「${L.name || L.id}」（${L.id}，type=${L.type}）会被「${openSources.map(s => s.node.name || s.node.id).join('、')}」打开，但层内没有任何 hide/closePanel 指向它，也没有取消按钮、遮罩点击关闭或页面跳转可离开。`,
        suggestion: '在弹窗里加「取消/关闭」按钮，或给遮罩加点击关闭',
        pageId: page.id,
        nodeIds: [lid, ...sourceIds].sort(),
        snippet: String(L.text || L.name || L.id).slice(0, 120),
        confidence: 0.85,
        dedupeKey: `IX-08|${page.id}|${lid}`,
        meta: { layerId: lid, openSourceIds: sourceIds },
      });
    }
  }
  return out;
}

/* ------------------------------- IX-09 ------------------------------- */
const INPUT_FORM_TYPES = new Set(['input', 'input-text', 'input-password', 'select', 'textarea', 'checkbox', 'radio']);
const SUBMIT_TEXT_RE = /(提交|保存|确定|确认|登录|注册|发送|下一步)/;
const FEEDBACK_TYPES = new Set(['alert', 'setText', 'show', 'openLink', 'closePanel', 'setError']);
const FEEDBACK_TARGET_RE = /(提示|toast|成功|失败|错误|alert|dialog|弹窗)/i;

function isSubmitButton(n) {
  if (!n || isHidden(n)) return false;
  if (n.type === 'formSubmit') return true;
  const clickable = n.interactive === true || BUTTON_TYPES.has(n.type) || n.type === 'formSubmit';
  return clickable && SUBMIT_TEXT_RE.test(String(n.text || '')) && BUTTON_TYPES.has(n.type);
}

function hasValidation(F, inputs, submits) {
  if (inputs.some(i => i.meta?.required === true)) return true;
  for (const b of submits) {
    for (const ix of Array.isArray(b.interactions) ? b.interactions : []) {
      if (Array.isArray(ix.conditions) && ix.conditions.length > 0) return true;
      if (Array.isArray(ix.actions) && ix.actions.some(a => a && a.type === 'condition')) return true;
    }
  }
  return false;
}

function hasFeedback(b, page) {
  const map = nodeMapOf(page);
  for (const ix of Array.isArray(b.interactions) ? b.interactions : []) {
    for (const a of Array.isArray(ix.actions) ? ix.actions : []) {
      if (!a || !FEEDBACK_TYPES.has(a.type)) continue;
      if (a.type === 'show') {
        const target = map.get(String(a.target ?? ''));
        if (!target) continue;
        if (target.type === 'dialog' || target.type === 'mask' || FEEDBACK_TARGET_RE.test(`${target.name || ''} ${target.text || ''}`)) return true;
      } else return true;
    }
  }
  return false;
}

function checkIx09(ir, ctx) {
  if (noDataSkip(ctx, 'IX-09')) return [];
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    const map = nodeMapOf(page);
    const formNodes = nodes.filter(n => n && n.type === 'form');
    const covered = new Set();
    const groups = [];
    for (const F of formNodes) {
      const subtree = nodes.filter(n => n !== F && isInside(n, F.id, map));
      const inputs = subtree.filter(n => INPUT_FORM_TYPES.has(n.type) && !isHidden(n));
      const submits = subtree.filter(isSubmitButton);
      if (!inputs.length || !submits.length) continue;
      for (const n of [F, ...subtree]) covered.add(String(n.id));
      groups.push({ F, inputs, submits });
    }
    // 未归属显式表单的输入/提交：以页面为 F
    const freeInputs = nodes.filter(n => INPUT_FORM_TYPES.has(n.type) && !isHidden(n) && !covered.has(String(n.id)));
    const freeSubmits = nodes.filter(n => isSubmitButton(n) && !covered.has(String(n.id)));
    if (freeInputs.length && freeSubmits.length) {
      groups.push({ F: null, inputs: freeInputs, submits: freeSubmits });
    }
    for (const { F, inputs, submits } of groups) {
      const validation = hasValidation(F, inputs, submits);
      for (const b of submits) {
        const feedback = hasFeedback(b, page);
        if (validation && feedback) continue;
        const missing = [];
        if (!validation) missing.push('必填校验');
        if (!feedback) missing.push('成功/失败反馈');
        const formLabel = F ? (F.name || F.id) : (page.name || page.id);
        out.push({
          ruleId: 'IX-09', severity: 'high',
          title: `表单提交无校验或无反馈：${b.name || b.text || b.id}`,
          detail: `表单「${formLabel}」的提交按钮「${b.name || b.text || b.id}」（${b.id}）缺少：${missing.join('、')}。表单内输入 ${inputs.length} 个，提交按钮 ${submits.length} 个。`,
          suggestion: '提交按钮加必填校验与成功/失败提示（如直接显示「请输入手机号」）',
          pageId: page.id,
          nodeIds: [b.id, ...inputs.map(i => i.id), ...(F ? [F.id] : [])].sort(),
          snippet: String(b.text || b.name || '').slice(0, 120),
          confidence: 0.82,
          dedupeKey: `IX-09|${page.id}|${F ? F.id : 'page'}|${b.id}`,
          meta: { formId: F ? F.id : null, submitId: b.id, inputIds: inputs.map(i => i.id).sort(), missing },
        });
      }
    }
  }
  return out;
}

/* ------------------------------- IX-10 ------------------------------- */
function checkIx10(ir, ctx) {
  if (noDataSkip(ctx, 'IX-10')) return [];
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    for (const n of nodes) {
      const list = Array.isArray(n.interactions) ? n.interactions : [];
      if (!list.length) continue;
      const byEvent = new Map();
      for (const ix of list) {
        const ev = String(ix?.event ?? 'click');
        if (!byEvent.has(ev)) byEvent.set(ev, []);
        byEvent.get(ev).push(ix);
      }
      for (const [ev, arr] of [...byEvent.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        // (event, case) 重复
        const caseSeen = new Map();
        for (const ix of arr) {
          const key = String(ix.case ?? '');
          caseSeen.set(key, (caseSeen.get(key) || 0) + 1);
        }
        for (const [caseKey, count] of [...caseSeen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
          if (count < 2) continue;
          out.push({
            ruleId: 'IX-10', severity: 'medium',
            title: `同一事件重复绑定：${n.name || n.id} · ${ev} · ${caseKey}`,
            detail: `节点「${n.name || n.id}」（${n.id}）的事件 ${ev} 上 case「${caseKey}」绑定了 ${count} 次。`,
            suggestion: '合并重复的事件绑定，保留一个',
            pageId: page.id, nodeIds: [n.id],
            snippet: `${ev}/${caseKey}`,
            confidence: 0.9,
            dedupeKey: `IX-10|${page.id}|${n.id}|${ev}|case|${caseKey}`,
            meta: { event: ev, case: caseKey, count },
          });
        }
        // 无条件分支出现 >1 次
        const unconditional = arr.filter(ix => !Array.isArray(ix.conditions) || ix.conditions.length === 0);
        if (unconditional.length > 1) {
          out.push({
            ruleId: 'IX-10', severity: 'medium',
            title: `同一事件无条件重复绑定：${n.name || n.id} · ${ev}`,
            detail: `节点「${n.name || n.id}」（${n.id}）的事件 ${ev} 有 ${unconditional.length} 个无条件分支，后执行的分支会覆盖/重复前一个。`,
            suggestion: '合并重复的事件绑定，保留一个',
            pageId: page.id, nodeIds: [n.id],
            snippet: ev,
            confidence: 0.88,
            dedupeKey: `IX-10|${page.id}|${n.id}|${ev}|unconditional`,
            meta: { event: ev, unconditionalCount: unconditional.length },
          });
        }
      }
    }
  }
  return out;
}

export const RULES = [
  { meta: meta('IX-01'), check: checkIx01 },
  { meta: meta('IX-02'), check: checkIx02 },
  { meta: meta('IX-03'), check: checkIx03 },
  { meta: meta('IX-07'), check: checkIx07 },
  { meta: meta('IX-08'), check: checkIx08 },
  { meta: meta('IX-09'), check: checkIx09 },
  { meta: meta('IX-10'), check: checkIx10 },
];

export default RULES;

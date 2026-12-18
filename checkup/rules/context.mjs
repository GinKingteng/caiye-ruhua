/**
 * 规则执行上下文：IR 索引、issue 构造、未执行记录、lint 适配。
 *
 * runAllRules(ir, opts) → { issues, unexecutedRules }
 * createContext(ir, opts) → ctx（供 run-checkup.mjs 复用）
 */
import { normalizeIr } from '../ir.mjs';
import { lintDocumentInteractions } from '../../vendor/zee-rp/studio/interaction-lint.mjs';
import { THRESHOLDS, normalizeThresholds } from './thresholds.mjs';
import { makeIssue } from './issue.mjs';
import { dedupeIssues, sortIssues } from './dedupe.mjs';
import { nodeMapOf, ancestorsOf, isHidden, hasText, isCanvasShape } from './exempt.mjs';
import { RULE_MODULES } from './registry.mjs';

/* ---------------------------- lint 适配 ---------------------------- */

const BUTTON_LIKE = new Set(['button', 'iconButton', 'link', 'tab', 'menuItem', 'formSubmit']);

function lintTypeOf(node) {
  const t = node?.type;
  if (BUTTON_LIKE.has(t)) return 'button';
  return t || 'other';
}

function lintActionOf(action) {
  const a = action && typeof action === 'object' ? action : {};
  switch (a.type) {
    case 'show': return { type: 'show', target: a.target ?? null };
    case 'hide': return { type: 'hide', target: a.target ?? null };
    case 'toggle': return { type: 'toggle', target: a.target ?? null };
    case 'setPanelState': return { type: 'show', target: a.target ?? null, state: a.value ?? null };
    case 'closePanel': return { type: 'close-panel', target: a.target ?? null };
    case 'openLink': return { type: 'open-page', target: a.target ?? null };
    case 'openUrl': return { type: 'open-url', value: a.value ?? null };
    case 'setVar': return { type: 'set-var', name: a.name ?? null, value: a.value ?? null };
    case 'setText': return { type: 'set-text', target: a.target ?? null, value: a.value ?? null };
    case 'setValue': return { type: 'set-value', target: a.target ?? null, value: a.value ?? null };
    case 'alert': return { type: 'alert', message: a.value ?? null };
    case 'setError': return { type: 'set-error', target: a.target ?? null, value: a.value ?? null };
    case 'condition': return { type: 'when', expr: a.value ?? a.effect ?? '' };
    default: return { type: a.type || 'unknown', target: a.target ?? null, value: a.value ?? null };
  }
}

function conditionToWhen(cond) {
  if (!cond || typeof cond !== 'object') return '=$$_unknown';
  if (cond.static === true) return 'true';
  if (cond.static === false) return 'false';
  const expr = String(cond.expr ?? '').trim();
  if (!expr) return '=$$_unknown';
  // 让 lint 的常量判定不会误把字符串当字面量：非静态条件一律加动态前缀
  return expr.startsWith('=') ? expr : `=$${expr}`;
}

function interactionToSpec(ix) {
  const actions = Array.isArray(ix.actions) ? ix.actions.map(lintActionOf) : [];
  const conds = Array.isArray(ix.conditions) ? ix.conditions.filter(c => c && typeof c === 'object') : [];
  if (conds.length) {
    return { cases: conds.map((c, i) => ({ when: conditionToWhen(c), actions: i === conds.length - 1 ? actions : [] })) };
  }
  return { actions };
}

function buildEventSpecs(node) {
  const on = {};
  const list = Array.isArray(node.interactions) ? node.interactions : [];
  if (!list.length) return on;
  const byEvent = new Map();
  for (const ix of list) {
    if (!ix || typeof ix !== 'object') continue;
    const ev = String(ix.event ?? 'click').trim() || 'click';
    if (!byEvent.has(ev)) byEvent.set(ev, []);
    byEvent.get(ev).push(ix);
  }
  for (const [ev, arr] of byEvent.entries()) {
    const specs = arr.map(interactionToSpec);
    on[ev] = specs.length === 1 ? specs[0] : specs;
  }
  return on;
}

function lintNodeOf(node, childIdsOf) {
  const children = childIdsOf.get(node.id) || [];
  return children.map(id => lintNodeOf(childIdsOf.byId.get(id), childIdsOf));
}

/**
 * IR → interaction-lint 的 doc（studio 风格）。
 * - 节点 children 由 IR 的 parentId 关系重建（IR 的 children 可能不完整）
 * - 类型 button/iconButton/link/tab/menuItem/formSubmit 统一映射为 lint 的 'button'
 * - 隐藏/禁用态映射为 visible:false / disabled:true
 */
export function buildLintDoc(ir) {
  const normalized = normalizeIr(ir);
  const variables = normalized.design?.variables && typeof normalized.design.variables === 'object' && !Array.isArray(normalized.design.variables)
    ? { ...normalized.design.variables }
    : {};
  const pages = [];
  for (const page of normalized.pages) {
    const nodes = Array.isArray(page.nodes) ? page.nodes : [];
    const byId = new Map();
    for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
    const childrenByParent = new Map();
    const roots = [];
    for (const n of nodes) {
      const pid = n.parentId != null && n.parentId !== '' ? String(n.parentId) : null;
      if (pid && byId.has(pid) && pid !== n.id) {
        if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
        childrenByParent.get(pid).push(n.id);
      } else roots.push(n.id);
    }
    const mk = (id, guard) => {
      const n = byId.get(id);
      if (!n || guard > 100) return null;
      const hidden = n.visible === false || n.state === 'hidden';
      const disabled = n.state === 'disabled' || n.meta?.disabled === true || n.meta?.readonly === true;
      const children = (childrenByParent.get(id) || [])
        .concat(Array.isArray(n.children) ? n.children.filter(cid => cid !== id && byId.has(cid)) : [])
        .filter((v, i, a) => a.indexOf(v) === i)
        .map(cid => mk(cid, guard + 1)).filter(Boolean);
      return {
        id: n.id,
        type: lintTypeOf(n),
        visible: !hidden,
        disabled,
        state: n.state || (hidden ? 'hidden' : 'default'),
        children,
        on: buildEventSpecs(n),
      };
    };
    const root = {
      id: `__page_root_${page.id}`,
      type: 'page',
      visible: true,
      disabled: false,
      state: 'default',
      children: roots.map(id => mk(id, 0)).filter(Boolean),
      on: {},
    };
    pages.push({ id: page.id, root });
  }
  return { variables, pages, components: {} };
}

/** 对 IR 跑 lint（结果缓存在 ctx 上） */
export function lintIr(ctx) {
  if (ctx._lintCache) return ctx._lintCache;
  const doc = buildLintDoc(ctx.ir);
  ctx._lintCache = lintDocumentInteractions(doc, { includeCompleteness: true });
  return ctx._lintCache;
}

/* ------------------------------ 上下文 ------------------------------ */

export function createContext(ir, opts = {}) {
  const normalized = normalizeIr(ir);
  const thresholds = normalizeThresholds({ ...(opts.thresholds || {}), ...(opts.options?.thresholds || {}) });
  const pageList = [];
  const pageById = new Map();
  for (const page of normalized.pages) {
    const nodes = Array.isArray(page.nodes) ? page.nodes : [];
    const nodeMap = nodeMapOf(page);
    const visibleNodes = nodes.filter(n => !isHidden(n));
    const entry = { page, nodes, nodeMap, visibleNodes };
    pageList.push(entry);
    pageById.set(page.id, entry);
  }
  const inputKind = normalized.project?.inputKind || 'rp';
  const aiSemanticEnabled = opts.options?.ai?.semantic === true ||
    (opts.options?.ai?.semantic === undefined && Array.isArray(opts.aiFindings) && opts.aiFindings.length > 0);

  const ctx = {
    ir: normalized,
    pages: pageList,
    pageById,
    thresholds,
    options: opts.options || {},
    inputKind,
    aiSemanticEnabled,
    specCompare: opts.specCompare && typeof opts.specCompare === 'object' ? opts.specCompare : null,
    aiFindings: Array.isArray(opts.aiFindings) ? opts.aiFindings : [],
    llmVerify: typeof opts.llmVerify === 'function' ? opts.llmVerify : null,
    issues: [],
    unexecuted: [],
    _lintCache: null,
    _emitted: new Set(),
    _unexecutedKeys: new Set(),

    getPage(pageId) {
      return pageById.get(String(pageId)) || null;
    },
    nodesOf(page) {
      return Array.isArray(page?.nodes) ? page.nodes : [];
    },
    visibleNodesOf(page) {
      return Array.isArray(page?.nodes) ? page.nodes.filter(n => !isHidden(n)) : [];
    },
    ancestorsOf(node, page) {
      const e = pageById.get(page?.id);
      return ancestorsOf(node, e?.nodeMap);
    },
    isHidden,
    hasText,
    isCanvasShape,
    isGeneralHtml() {
      return inputKind === 'html-single' || inputKind === 'html-zip';
    },
    isNoInteractionsHtml() {
      // 通用 HTML（无交互数据）：html-single 一定没有；html-zip 由调用方通过 options 指定
      return inputKind === 'html-single' || this.options.genericHtml === true;
    },
    setSpecCompare(sc) {
      if (sc && typeof sc === 'object') ctx.specCompare = sc;
      return ctx.specCompare;
    },
    /** 构造 issue（自动补 page/nodes/bbox）并返回，不写入 issues */
    makeIssue(draft, extra = {}) {
      const d = { ...draft, ...extra };
      const pageId = d.pageId ?? d.page?.id ?? null;
      const entry = pageId != null ? pageById.get(String(pageId)) : null;
      const page = d.page || entry?.page || null;
      let nodes = d.nodes;
      if (!Array.isArray(nodes) && entry && Array.isArray(d.nodeIds)) {
        nodes = d.nodeIds.map(id => entry.nodeMap.get(String(id))).filter(Boolean);
      }
      return makeIssue(d, { page, nodes: Array.isArray(nodes) ? nodes : [], thresholds, pad: thresholds.bboxPad });
    },
    /** 报告 issue（写入，去重由 run-checkup 最终完成；这里按 id 防止规则内重复） */
    report(draft, extra = {}) {
      const issue = ctx.makeIssue(draft, extra);
      ctx.issues.push(issue);
      return issue;
    },
    /** 记录未执行原因（规则主动调用；registry 也会为抛错/缺实现的规则补记） */
    skip(ruleId, reason, detail) {
      const rid = String(ruleId || '');
      const r = String(reason || 'no-data');
      const key = `${rid}|${r}`;
      if (ctx._unexecutedKeys.has(key)) return;
      ctx._unexecutedKeys.add(key);
      const item = { ruleId: rid, reason: r };
      if (detail) item.detail = String(detail);
      ctx.unexecuted.push(item);
    },
    lint() {
      return lintIr(ctx);
    },
    lintDiagnostics(code) {
      const all = lintIr(ctx);
      return code ? all.filter(d => d && d.code === code) : all;
    },
  };
  return ctx;
}

/* -------------------- 模块级规则执行（registry 用） -------------------- */

function reasonForError(ruleId) {
  const cat = String(ruleId || '').split('-')[0];
  return ['IX', 'ST', 'WD', 'VS', 'CT'].includes(cat) ? 'no-data' : 'no-data';
}

/**
 * 执行一组规则模块（每项 { meta, check(ctx) }）。
 * 健壮性：单条规则抛错不拖垮整套；记录为未执行并继续。
 */
export function runRuleModules(ctx, modules) {
  const list = Array.isArray(modules) ? modules : [];
  for (const mod of list) {
    const ruleId = mod?.meta?.id || mod?.ruleId;
    const check = mod?.check;
    if (!ruleId || typeof check !== 'function') continue;
    try {
      const out = check(ctx.ir, ctx);
      if (Array.isArray(out)) {
        for (const draft of out) {
          if (draft && typeof draft === 'object') ctx.report(draft);
        }
      }
    } catch (err) {
      ctx.skip(ruleId, reasonForError(ruleId), err?.message || String(err));
    }
  }
  return ctx;
}

/**
 * 执行全部已注册规则（§5.1 门控逻辑：enabled / appliesTo / requiresSpec / mode==='llm'）。
 * @param {object} ir
 * @param {object} [opts] { rules, options, thresholds, specCompare, aiFindings, llmVerify }
 * @returns {{issues:Array, unexecutedRules:Array, specCompare:object|null}}
 */
export function runAllRules(ir, opts = {}) {
  const ctx = createContext(ir, opts);
  const rules = Array.isArray(opts.rules) ? opts.rules : RULE_MODULES;
  const inputKind = ctx.inputKind;
  for (const mod of rules) {
    const m = mod?.meta || (mod?.ruleId ? { id: mod.ruleId, ...mod } : null);
    const check = mod?.check;
    if (!m || !m.id || typeof check !== 'function') continue;
    if (m.enabled === false) continue;
    if (Array.isArray(m.appliesTo) && !m.appliesTo.includes(inputKind)) {
      ctx.skip(m.id, 'input-kind', `规则不适用于输入类型 ${inputKind}`);
      continue;
    }
    if (m.requiresSpec && !ctx.ir.spec && !ctx.specCompare) {
      ctx.skip(m.id, 'no-spec', '未提供设计规范');
      continue;
    }
    if (m.mode === 'llm' && !ctx.aiSemanticEnabled) {
      ctx.skip(m.id, 'ai-disabled', 'AI 语义检查未开启');
      continue;
    }
    try {
      const out = check(ctx.ir, ctx);
      if (Array.isArray(out)) {
        for (const draft of out) {
          if (draft && typeof draft === 'object') ctx.report(draft);
        }
      }
    } catch (err) {
      ctx.skip(m.id, 'no-data', err?.message || String(err));
    }
  }
  const issues = finalizeIssues(ctx.issues);
  const order = new Map();
  rules.forEach((r, i) => {
    const id = r?.meta?.id || r?.ruleId;
    if (id && !order.has(id)) order.set(id, i);
  });
  const unexecutedRules = [...ctx.unexecuted].sort((a, b) =>
    (order.get(a.ruleId) ?? 999) - (order.get(b.ruleId) ?? 999) ||
    String(a.ruleId).localeCompare(String(b.ruleId)) ||
    String(a.reason).localeCompare(String(b.reason)));
  return { issues, unexecutedRules, specCompare: ctx.specCompare || null };
}

/** 合并 issues：去重、冲突消解、稳定排序 */
export function finalizeIssues(issues) {
  return sortIssues(dedupeIssues(issues, { sort: false }));
}

export default {
  createContext, buildLintDoc, lintIr, runRuleModules, runAllRules, finalizeIssues, THRESHOLDS, normalizeThresholds, dedupeIssues, sortIssues,
};

// checkup/ai/verify.mjs — 纯函数：语义检查候选构造 + 模型结论逐字校验（§5.6 / §5.7）
// 不读写文件、不发网络请求；只依赖 IR 与模型返回的 JSON。
import { createHash } from 'node:crypto';
import {
  AI_DEFAULTS,
  SEMANTIC_TASKS,
  SEMANTIC_TASK_RULES,
} from './config.mjs';

const TEXT_TYPES = new Set(['text', 'label', 'heading', 'button', 'link', 'tab', 'menuItem', 'listItem', 'cell', 'tableHeader', 'input', 'select', 'textarea', 'checkbox', 'radio', 'option']);
const NON_CONTENT_TYPES = new Set(['page', 'background', 'group', 'mask', 'icon', 'image', 'shape', 'line', 'divider']);

const DEFAULT_NAME_RE = /^(?:按钮|矩形|矩形框|文本|文本块|文本域|文本标签|图片|图像|图标|形状|容器|分组|组合|组件|面板|输入框|下拉框|复选框|单选框|单选按钮|线|线条|热点|动态面板|中继器|表格|单元格|标签|标题|副标题|开关|滑块|进度条|列表|列表项|导航|菜单|选项卡|标签页|对话框|弹窗|背景|圆|椭圆|圆角矩形|三角形|箭头|矢量|组合框|占位符|按钮\s*\d+|button|rectangle|rect|text|label|image|img|icon|shape|group|panel|input|checkbox|radio|dropdown|select|table|cell|card|link|box|ellipse|circle|vector|hotspot|dynamic\s*panel|repeater|list|menu|tab|button\s*\d+|rect\s*\d+|text\s*\d+|label\s*\d+|image\s*\d+|icon\s*\d+|shape\s*\d+|group\s*\d+|panel\s*\d+|panel\s*\d+)\s*[-_#]?\s*\d*$/i;

/** 归一化用于逐字比对：NFKC + 折叠连续空白（含全角空格）+ 去首尾空白。 */
export function normalizeForMatch(s) {
  if (s == null) return '';
  return String(s).normalize('NFKC').replace(/[\s\u00a0\u3000]+/g, ' ').trim();
}

function charLen(s) {
  return Array.from(String(s)).length;
}

function clipChars(s, max) {
  const arr = Array.from(String(s));
  if (arr.length <= max) return { text: String(s), truncated: false };
  return { text: arr.slice(0, max).join(''), truncated: true };
}

function nodeTextFields(node) {
  if (!node || typeof node !== 'object') return [];
  const out = [];
  if (typeof node.text === 'string' && node.text) out.push(node.text);
  if (typeof node.name === 'string' && node.name) out.push(node.name);
  const meta = node.meta && typeof node.meta === 'object' ? node.meta : {};
  if (typeof meta.accessibleName === 'string' && meta.accessibleName) out.push(meta.accessibleName);
  if (typeof meta.value === 'string' && meta.value) out.push(meta.value);
  if (typeof meta.label === 'string' && meta.label) out.push(meta.label);
  if (typeof meta.placeholder === 'string' && meta.placeholder) out.push(meta.placeholder);
  return out;
}

function bboxOf(node) {
  if (!node || typeof node !== 'object') return null;
  const x = Number(node.x);
  const y = Number(node.y);
  const w = Number(node.w);
  const h = Number(node.h);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  return { x, y, w, h };
}

function hashId(seed) {
  return 'iss_' + createHash('sha1').update(String(seed)).digest('hex').slice(0, 12);
}

/** 构建 IR 节点索引：pageId → nodeId → {node,page}，以及 nodeId → 全部命中。 */
function buildNodeIndex(ir) {
  const byPage = new Map();
  const byId = new Map();
  const pages = Array.isArray(ir && ir.pages) ? ir.pages : [];
  for (const page of pages) {
    if (!page || typeof page !== 'object') continue;
    const pid = page.id != null ? String(page.id) : '';
    if (!byPage.has(pid)) byPage.set(pid, new Map());
    const nodes = Array.isArray(page.nodes) ? page.nodes : [];
    for (const node of nodes) {
      if (!node || typeof node !== 'object' || node.id == null) continue;
      const nid = String(node.id);
      byPage.get(pid).set(nid, node);
      if (!byId.has(nid)) byId.set(nid, []);
      byId.get(nid).push({ node, page });
    }
  }
  const find = (nodeId, pageId) => {
    const nid = String(nodeId);
    if (pageId != null && byPage.has(String(pageId))) {
      const n = byPage.get(String(pageId)).get(nid);
      if (n) return { node: n, page: pages.find((p) => p && p.id === pageId) || { id: pageId, name: '' } };
    }
    const list = byId.get(nid);
    if (list && list.length) return list[0];
    return null;
  };
  return { find, pages };
}

function pageInfo(page) {
  return { id: page && page.id != null ? page.id : '', name: page && page.name != null ? String(page.name) : '' };
}

function looksDefaultName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  return DEFAULT_NAME_RE.test(s);
}

// 语义模型可发现的同概念多词候选（规则词表未覆盖的组）。模型只判断是否值得统一。
const CONCEPT_GROUPS = [
  ['会员', '用户', '客户'],
  ['登录', '登陆', '登入'],
  ['账号', '账户', '帐户'],
  ['订单', '定单'],
  ['密码', '口令'],
  ['搜索', '查找', '查询'],
  ['新增', '添加', '新建'],
  ['编辑', '修改', '更改'],
  ['删除', '移除'],
  ['保存', '储存', '存储'],
  ['提交', '发送'],
  ['关闭', '退出'],
  ['详情', '详细'],
  ['确认', '确定'],
  ['取消', '撤销'],
  ['支付', '付款', '结账'],
  ['手机号', '手机号码', '电话'],
  ['验证码', '校验码'],
  ['名称', '名字'],
  ['编号', '号码', '序号'],
  ['设置', '设定', '配置'],
  ['刷新', '更新'],
  ['合计', '总计', '小计'],
  ['备注', '说明'],
];

/**
 * 构造语义检查候选（纯函数）。
 * @returns {{candidates:Array, items:Array, batches:Array, counts:{wd06:number,ct03:number,ct04:number,total:number}, chars:number}}
 */
export function buildSemanticCandidates(ir, opts = {}) {
  const maxText = Number(opts.maxCandidateText) > 0 ? Number(opts.maxCandidateText) : AI_DEFAULTS.maxCandidateText;
  const maxBatch = Number(opts.maxSemanticBatch) > 0 ? Number(opts.maxSemanticBatch) : AI_DEFAULTS.maxSemanticBatch;
  const maxChars = Number(opts.maxSemanticChars) > 0 ? Number(opts.maxSemanticChars) : AI_DEFAULTS.maxSemanticChars;
  const pages = Array.isArray(ir && ir.pages) ? ir.pages : [];
  const wd06 = [];
  const ct03 = [];
  const ct04Groups = [];
  const pageOrder = [];

  for (const page of pages) {
    if (!page || typeof page !== 'object') continue;
    const pid = page.id != null ? String(page.id) : '';
    const pinfo = pageInfo(page);
    pageOrder.push({ page, pid, pinfo });
    const nodes = Array.isArray(page.nodes) ? page.nodes : [];
    for (const node of nodes) {
      if (!node || typeof node !== 'object' || node.id == null) continue;
      if (node.visible === false) continue;
      const nid = String(node.id);
      const type = String(node.type || '');
      const meta = node.meta && typeof node.meta === 'object' ? node.meta : {};
      const accessibleName = typeof meta.accessibleName === 'string' ? meta.accessibleName : '';
      const name = typeof node.name === 'string'
        ? node.name
        : (node.name != null ? String(node.name) : '');
      const rawText = typeof node.text === 'string' ? node.text : (node.text != null ? String(node.text) : '');

      // WD-06：默认/无意义命名
      if (!NON_CONTENT_TYPES.has(type)) {
        const nm = name || accessibleName;
        if (nm && looksDefaultName(nm)) {
          wd06.push({
            task: 'wd06',
            candidateId: `wd06:${pid}:${nid}`,
            pageId: pid,
            page: pinfo,
            nodeId: nid,
            nodeIds: [nid],
            name: nm,
            accessibleName,
            text: clipChars(rawText.trim(), maxText).text,
          });
        }
      }

      // CT-03：可见文本节点
      const trimmed = rawText.trim();
      if (trimmed && !['page', 'background', 'mask'].includes(type)) {
        const clipped = clipChars(trimmed, maxText);
        ct03.push({
          task: 'ct03',
          candidateId: `ct03:${pid}:${nid}`,
          pageId: pid,
          page: pinfo,
          nodeId: nid,
          nodeIds: [nid],
          name,
          accessibleName,
          text: clipped.text,
          truncated: clipped.truncated,
        });
      }
    }
  }

  // CT-04：同概念多词候选（规则词表之外的扩展组）
  const nodeTextsForConcept = [];
  for (const { pid, pinfo } of pageOrder) {
    // already iterated nodes above; need texts again in stable order — keep from ct03-like pass
    const page = pages.find((p) => p && String(p.id) === pid);
    const nodes = Array.isArray(page && page.nodes) ? page.nodes : [];
    for (const node of nodes) {
      if (!node || typeof node !== 'object' || node.id == null) continue;
      if (node.visible === false) continue;
      const type = String(node.type || '');
      if (['page', 'background', 'mask'].includes(type)) continue;
      const raw = typeof node.text === 'string' && node.text.trim()
        ? node.text.trim()
        : (typeof node.name === 'string' ? node.name.trim() : '');
      if (!raw) continue;
      nodeTextsForConcept.push({ nodeId: String(node.id), pageId: pid, page: pinfo, raw });
    }
  }
  const seenGroupKey = new Set();
  for (const variants of CONCEPT_GROUPS) {
    const variantEntries = [];
    for (const variant of variants) {
      const hits = nodeTextsForConcept.filter((t) => t.raw.includes(variant));
      if (!hits.length) continue;
      const clippedNodes = [];
      for (const h of hits.slice(0, 8)) {
        const clipped = clipChars(h.raw, maxText);
        clippedNodes.push({
          nodeId: h.nodeId,
          pageId: h.pageId,
          page: h.page,
          text: clipped.text,
          truncated: clipped.truncated,
        });
      }
      variantEntries.push({ variant, nodes: clippedNodes });
    }
    if (variantEntries.length < 2) continue;
    // 至少两个不同 nodeId 才值得送模型
    const allNodeIds = new Set();
    for (const v of variantEntries) for (const n of v.nodes) allNodeIds.add(`${n.pageId}:${n.nodeId}`);
    if (allNodeIds.size < 2) continue;
    const key = variants[0];
    if (seenGroupKey.has(key)) continue;
    seenGroupKey.add(key);
    const groupId = `g${ct04Groups.length + 1}`;
    const flatNodes = [];
    const seenNode = new Set();
    for (const v of variantEntries) {
      for (const n of v.nodes) {
        const k = `${n.pageId}:${n.nodeId}`;
        if (seenNode.has(k)) continue;
        seenNode.add(k);
        flatNodes.push({ ...n, variant: v.variant });
      }
    }
    ct04Groups.push({
      task: 'ct04',
      candidateId: `ct04:${groupId}`,
      groupId,
      pageId: null,
      page: null,
      nodeIds: flatNodes.map((n) => n.nodeId),
      variants: variantEntries,
      nodes: flatNodes,
    });
    if (ct04Groups.length >= 80) break;
  }

  const candidates = [...wd06.slice(0, 200), ...ct03.slice(0, 1500), ...ct04Groups];
  const batches = buildSemanticBatches(candidates, { maxItems: maxBatch, maxChars });
  const chars = candidates.reduce((n, c) => n + JSON.stringify(c).length, 0);
  return {
    candidates,
    items: candidates,
    batches,
    counts: { wd06: Math.min(wd06.length, 200), ct03: Math.min(ct03.length, 1500), ct04: ct04Groups.length, total: candidates.length },
    chars,
  };
}

/** 把候选按任务分批：每批 ≤ maxItems 条、≤ maxChars 字符。 */
export function buildSemanticBatches(candidates, opts = {}) {
  const maxItems = Number(opts.maxItems) > 0 ? Math.floor(Number(opts.maxItems)) : AI_DEFAULTS.maxSemanticBatch;
  const maxChars = Number(opts.maxChars) > 0 ? Math.floor(Number(opts.maxChars)) : AI_DEFAULTS.maxSemanticChars;
  const list = Array.isArray(candidates) ? candidates : [];
  const taskOrder = ['wd06', 'ct03', 'ct04'];
  const batches = [];
  for (const task of taskOrder) {
    const items = list.filter((c) => c && c.task === task);
    let cur = [];
    let curChars = 0;
    const flush = () => {
      if (cur.length) batches.push({ task, items: cur, chars: curChars });
      cur = [];
      curChars = 0;
    };
    for (const item of items) {
      const len = JSON.stringify(item).length;
      if (cur.length && (cur.length >= maxItems || curChars + len > maxChars)) flush();
      cur.push(item);
      curChars += len;
    }
    flush();
  }
  return batches;
}

/** 模型原始返回 → items 数组（字符串时容错去代码块围栏并取 JSON）。 */
function parseRawItems(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    let s = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
    if (fence) s = fence[1].trim();
    if (!s.startsWith('{') && !s.startsWith('[')) {
      const start = s.indexOf('{');
      const end = s.lastIndexOf('}');
      if (start >= 0 && end > start) s = s.slice(start, end + 1);
    }
    try {
      parsed = JSON.parse(s);
    } catch {
      throw Object.assign(new Error('模型返回不是合法 JSON'), { code: 'E_AI_BAD_JSON' });
    }
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) return parsed.items;
  throw Object.assign(new Error('模型返回缺少 items 数组'), { code: 'E_AI_BAD_JSON' });
}

function normalizeCandidatesArg(candidates) {
  if (Array.isArray(candidates)) return candidates;
  if (candidates && typeof candidates === 'object') {
    if (Array.isArray(candidates.items)) return candidates.items;
    if (Array.isArray(candidates.candidates)) return candidates.candidates;
    if (Array.isArray(candidates.batches)) {
      const out = [];
      for (const b of candidates.batches) {
        if (b && Array.isArray(b.items)) out.push(...b.items);
      }
      return out;
    }
  }
  return [];
}

function extractQuotes(item) {
  const out = [];
  if (typeof item.quote === 'string') out.push(item.quote);
  else if (Array.isArray(item.quote)) out.push(...item.quote);
  if (Array.isArray(item.quotes)) out.push(...item.quotes);
  return out.filter((q) => typeof q === 'string');
}

function candidateNodeIds(candidate) {
  if (candidate.task === 'ct04') {
    const ids = [];
    for (const n of Array.isArray(candidate.nodes) ? candidate.nodes : []) {
      if (n && n.nodeId != null) ids.push(String(n.nodeId));
    }
    for (const v of Array.isArray(candidate.variants) ? candidate.variants : []) {
      for (const n of Array.isArray(v && v.nodes) ? v.nodes : []) {
        if (n && n.nodeId != null) ids.push(String(n.nodeId));
      }
    }
    return [...new Set(ids)];
  }
  if (Array.isArray(candidate.nodeIds) && candidate.nodeIds.length) return candidate.nodeIds.map(String);
  return candidate.nodeId != null ? [String(candidate.nodeId)] : [];
}

function candidateNode(candidate, nodeId) {
  if (candidate.task === 'ct04') {
    for (const n of Array.isArray(candidate.nodes) ? candidate.nodes : []) {
      if (n && String(n.nodeId) === String(nodeId)) return n;
    }
    for (const v of Array.isArray(candidate.variants) ? candidate.variants : []) {
      for (const n of Array.isArray(v && v.nodes) ? v.nodes : []) {
        if (n && String(n.nodeId) === String(nodeId)) return n;
      }
    }
    return null;
  }
  if (candidate.nodeId != null && String(candidate.nodeId) === String(nodeId)) return candidate;
  return null;
}

function buildFinding(ir, index, candidate, task, nodeIds, quotes, suggestion, reason) {
  const rule = SEMANTIC_TASK_RULES[task];
  const pageId = candidate.pageId != null ? String(candidate.pageId) : (candidate.page && candidate.page.id != null ? String(candidate.page.id) : null);
  const found = index.find(nodeIds[0], pageId);
  const node = found ? found.node : null;
  const page = found && found.page ? pageInfo(found.page) : (candidate.page || { id: pageId || '', name: '' });
  const bbox = bboxOf(node);
  const quote = quotes[0];
  const suggest = typeof suggestion === 'string' ? suggestion.trim() : '';
  const why = typeof reason === 'string' ? reason.trim() : '';
  let title;
  let detail;
  let suggestionText;
  if (task === 'ct03') {
    title = `语义（待复核）疑似错别字：「${quote}」→${suggest || '（未给出建议）'}`;
    detail = `模型判断「${quote}」疑似错别字${suggest ? `，建议改为「${suggest}」` : ''}${why ? `；理由：${why}` : ''}。模型结论，待人工复核。`;
    suggestionText = suggest ? `改为「${suggest}」（模型结论，待人工复核）` : '人工确认用字（模型结论，待人工复核）';
  } else if (task === 'ct04') {
    const q2 = quotes[1] || '';
    title = `语义（待复核）术语不一致：「${quote}」与「${q2}」`;
    detail = `模型判断「${quote}」与「${q2}」表达同一概念但用词不一致${suggest ? `，建议统一为「${suggest}」` : ''}${why ? `；理由：${why}` : ''}。模型结论，待人工复核。`;
    suggestionText = suggest ? `统一术语为「${suggest}」（模型结论，待人工复核）` : '统一两处术语（模型结论，待人工复核）';
  } else {
    title = `语义（待复核）命名含义不明确：「${quote}」`;
    detail = `模型判断元件命名「${quote}」缺少业务含义${suggest ? `，建议改为「${suggest}」` : ''}${why ? `；理由：${why}` : ''}。模型结论，待人工复核。`;
    suggestionText = suggest ? `将命名改为「${suggest}」（模型结论，待人工复核）` : '为元件补充有业务含义的名称（模型结论，待人工复核）';
  }
  const dedupeKey = `llm|${task}|${candidate.candidateId}`;
  const id = hashId(`${rule.ruleId}|${pageId || ''}|${nodeIds.join(',')}|${candidate.candidateId}`);
  const snippet = task === 'ct04' ? quotes.slice(0, 2).join(' / ') : quote;
  return {
    id,
    ruleId: rule.ruleId,
    category: rule.category,
    severity: rule.severity,
    title,
    detail,
    pageId: page.id || pageId || null,
    page,
    scope: 'node',
    nodeIds: nodeIds.map(String),
    pageIds: [page.id || pageId].filter(Boolean),
    bbox,
    evidence: {
      type: 'node',
      bbox,
      screenshot: null,
      crop: null,
      snippet,
      specRef: null,
      verify: 'llm',
    },
    suggestion: suggestionText,
    confidence: 'medium',
    status: 'open',
    specRef: null,
    dedupeKey,
    meta: {
      task,
      candidateId: candidate.candidateId,
      ruleName: rule.name,
      quote,
      quotes: quotes.slice(0, 2),
      suggestion: suggest,
      reason: why,
      verify: 'llm',
    },
  };
}

/**
 * 校验模型结论（纯函数）。任何未通过逐字校验的条目都计入 dropped，绝不产生问题。
 * @param {object} ir 归一化 IR
 * @param {object|string} raw 模型返回（JSON 字符串或 {items:[]}）
 * @param {Array|object} candidates 本批候选（数组或 buildSemanticCandidates 返回值）
 * @returns {{findings:Array, dropped:number, verified:number, conclusions:number}}
 */
export function verifyLlmAssertions(ir, raw, candidates) {
  const items = parseRawItems(raw);
  const list = normalizeCandidatesArg(candidates);
  const byCandidateId = new Map();
  for (const c of list) {
    if (c && c.candidateId != null) byCandidateId.set(String(c.candidateId), c);
  }
  const index = buildNodeIndex(ir);
  const maxQuoteLen = AI_DEFAULTS.maxQuoteLen;
  const maxSuggestLen = AI_DEFAULTS.maxSuggestionLen;

  const findings = [];
  const seenIds = new Set();
  let conclusions = 0;
  let dropped = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      dropped += 1;
      conclusions += 1;
      continue;
    }
    if (item.issue !== true) continue; // 模型判定"无问题"，不产生条目
    conclusions += 1;

    const task = typeof item.task === 'string' ? item.task : '';
    if (!SEMANTIC_TASKS.includes(task)) {
      dropped += 1;
      continue;
    }
    if (typeof item.candidateId !== 'string' && typeof item.candidateId !== 'number') {
      dropped += 1;
      continue;
    }
    const candidate = byCandidateId.get(String(item.candidateId));
    if (!candidate || candidate.task !== task) {
      dropped += 1;
      continue;
    }

    const rawNodeIds = Array.isArray(item.nodeIds) ? item.nodeIds : [];
    if (!rawNodeIds.length) {
      dropped += 1;
      continue;
    }
    const nodeIds = rawNodeIds.map((x) => (x == null ? '' : String(x)));
    const allowed = new Set(candidateNodeIds(candidate));
    if (nodeIds.some((id) => !id || !allowed.has(id))) {
      dropped += 1;
      continue;
    }
    // 节点必须真实存在于 IR
    let nodesOk = true;
    for (const nid of nodeIds) {
      const cnode = candidateNode(candidate, nid);
      const pid = cnode && cnode.pageId != null ? cnode.pageId : candidate.pageId;
      if (!index.find(nid, pid)) {
        nodesOk = false;
        break;
      }
    }
    if (!nodesOk) {
      dropped += 1;
      continue;
    }

    const rawQuotes = extractQuotes(item);
    if (!rawQuotes.length) {
      dropped += 1;
      continue;
    }
    const quotes = [];
    let quotesOk = true;
    for (const q of rawQuotes) {
      const nq = normalizeForMatch(q);
      if (!nq || charLen(nq) > maxQuoteLen) {
        quotesOk = false;
        break;
      }
      quotes.push(nq);
    }
    const rawQuotesTrim = rawQuotes.map((q) => String(q).trim());
    if (!quotesOk) {
      dropped += 1;
      continue;
    }

    // 任务专属校验
    let matched = false;
    if (task === 'wd06') {
      const nid = nodeIds[0];
      const cnode = candidateNode(candidate, nid);
      const found = index.find(nid, candidate.pageId);
      const fields = [
        candidate.name, candidate.accessibleName,
        cnode && cnode.name, cnode && cnode.accessibleName,
        found && found.node ? found.node.name : '',
        found && found.node && found.node.meta ? found.node.meta.accessibleName : '',
      ].map(normalizeForMatch).filter(Boolean);
      matched = quotes.some((q) => fields.includes(q));
    } else if (task === 'ct03') {
      const nid = nodeIds[0];
      const cnode = candidateNode(candidate, nid);
      const found = index.find(nid, candidate.pageId);
      const allowedTexts = [];
      if (cnode) allowedTexts.push(cnode.text, cnode.name, cnode.accessibleName);
      if (found && found.node) allowedTexts.push(...nodeTextFields(found.node));
      const hay = allowedTexts.map(normalizeForMatch).filter(Boolean);
      matched = quotes.some((q) => hay.some((h) => h.includes(q)));
      if (matched) { quotes.length = 1; }
    } else {
      // ct04：两个 quote 分别落在两个 nodeIds 的文本里
      if (nodeIds.length < 2 || quotes.length < 2 || nodeIds[0] === nodeIds[1]) {
        dropped += 1;
        continue;
      }
      let pairOk = quotes.length >= 2;
      for (let i = 0; i < 2 && pairOk; i++) {
        const nid = nodeIds[i];
        const cnode = candidateNode(candidate, nid);
        const found = index.find(nid, cnode && cnode.pageId != null ? cnode.pageId : candidate.pageId);
        const allowedTexts = [];
        if (cnode) allowedTexts.push(cnode.text, cnode.name);
        if (found && found.node) allowedTexts.push(...nodeTextFields(found.node));
        const hay = allowedTexts.map(normalizeForMatch).filter(Boolean);
        if (!hay.some((h) => h.includes(quotes[i]))) pairOk = false;
      }
      matched = pairOk;
      if (matched) quotes.length = 2;
    }
    if (!matched) {
      dropped += 1;
      continue;
    }

    const suggestionClip = clipChars(typeof item.suggestion === 'string' ? item.suggestion.trim() : '', maxSuggestLen);
    const suggestion = suggestionClip.text;
    const reasonClip = clipChars(typeof item.reason === 'string' ? item.reason.trim() : '', 200);
    // 用模型返回的原始 quote 文本（与 IR 逐字一致）作为展示；ct04 取两个
    const displayQuotes = task === 'ct04' ? rawQuotesTrim.slice(0, 2).map((s) => s.trim()) : [rawQuotesTrim[0].trim()];
    const finding = buildFinding(ir, index, candidate, task, nodeIds.slice(0, task === 'ct04' ? 2 : 1), displayQuotes, suggestion, reasonClip.text);
    if (seenIds.has(finding.id)) {
      dropped += 1;
      continue;
    }
    seenIds.add(finding.id);
    findings.push(finding);
  }

  return {
    findings,
    dropped,
    verified: findings.length,
    conclusions,
  };
}

export { DEFAULT_NAME_RE, CONCEPT_GROUPS };

/**
 * 内容/文案类规则 CT-01 / 02 / 03 / 04 / 05 / 07 / 11（§5.3.5）
 * CT-03 无规则部分（仅 AI 语义检查），AI 关闭 → unexecutedRules reason 'ai-disabled'。
 * 另导出敏感信息打码工具（ai/redact.mjs 可复用）。
 */
import { getRuleMeta } from './meta.mjs';
import { isHidden } from './exempt.mjs';

const meta = id => getRuleMeta(id);

function nfkc(s) {
  return String(s ?? '').normalize('NFKC').trim().toLowerCase();
}

function sliceText(s, n = 120) {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/* ------------------------------- CT-01 ------------------------------- */
const PLACEHOLDER_PATTERNS = [
  /^请输入(文字|内容|标题|文案|名称)?$/,
  /^(标题|标题文字?|文案|示例文字|示例)$/,
  /^todo$/,
  /^(x{3,}|xxx…+)/,
  /^lorem ipsum/,
  /^\*{3,}$/,
  /^占位/,
  /^点击(输入|编辑)/,
];

function matchPlaceholder(normText) {
  for (let i = 0; i < PLACEHOLDER_PATTERNS.length; i++) {
    if (PLACEHOLDER_PATTERNS[i].test(normText)) return i;
  }
  return -1;
}

function checkCt01(ir, ctx) {
  const out = [];
  const t = ctx.thresholds;
  const globalByText = new Map(); // normText -> { text, nodes: [{pageId, nodeId}] }
  for (const { page, nodes } of ctx.pages) {
    const byText = new Map(); // normText -> { text, nodes: [], pattern }
    for (const n of nodes) {
      if (!n || typeof n.text !== 'string') continue;
      const text = n.text.trim();
      if (!text) continue;
      const norm = nfkc(text);
      if (!norm) continue;
      if (!globalByText.has(norm)) globalByText.set(norm, { text, perPage: new Map(), count: 0 });
      const g = globalByText.get(norm);
      g.count++;
      g.perPage.set(page.id, (g.perPage.get(page.id) || 0) + 1);
      const pat = matchPlaceholder(norm);
      if (pat < 0) continue;
      if (!byText.has(norm)) byText.set(norm, { text, nodes: [], pattern: pat });
      byText.get(norm).nodes.push(n);
    }
    for (const [norm, g] of [...byText.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const ids = g.nodes.map(n => String(n.id));
      out.push({
        ruleId: 'CT-01', severity: 'high',
        title: `占位文案未替换：${g.text}`,
        detail: `页面「${page.name || page.id}」出现占位文案「${g.text}」${g.nodes.length} 次（规则 #${g.pattern + 1}）。`,
        suggestion: '把占位文案换成真实业务文案',
        pageId: page.id,
        nodeIds: ids,
        scope: ids.length > 1 ? 'page' : 'node',
        snippet: `${g.text}（该页出现 ${g.nodes.length} 次）`,
        confidence: 'high',
        dedupeKey: `CT-01|${page.id}|${norm}`,
        meta: { text: g.text, count: g.nodes.length, pattern: g.pattern, placeholder: true },
      });
    }
  }
  // 重复占位：全项目同文本出现 ≥5 次且长度 ≤20；已是占位模式的并入上面的占位条，不重复
  for (const [norm, g] of [...globalByText.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (g.count < t.duplicateTextMinCount) continue;
    if (g.text.length > t.duplicateTextMaxLen) continue;
    if (matchPlaceholder(norm) >= 0) continue;
    const firstPageId = [...g.perPage.keys()][0];
    const pageEntry = ctx.getPage(firstPageId);
    const allNodes = [];
    for (const [pid, count] of g.perPage) {
      const entry = ctx.getPage(pid);
      for (const n of entry?.page.nodes || []) {
        if (n && typeof n.text === 'string' && nfkc(n.text.trim()) === norm) allNodes.push({ pageId: pid, nodeId: String(n.id) });
      }
      if (pageEntry && count) allNodes.push({ __count: count, pageId: pid });
    }
    // 只保留真实节点（按 (pageId,nodeId) 去重）
    const seen = new Set();
    const ids = [];
    for (const x of allNodes) {
      if (x.__count) continue;
      const k = `${x.pageId}|${x.nodeId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      ids.push(x.nodeId);
    }
    out.push({
      ruleId: 'CT-01', severity: 'medium',
      title: `文案重复出现 ${g.count} 次：${g.text}`,
      detail: `全项目「${g.text}」出现 ${g.count} 次（${[...g.perPage.entries()].map(([pid, c]) => `${pid}×${c}`).join('、')}），疑似模板/占位文本未替换。`,
      suggestion: '把占位文案换成真实业务文案',
      pageId: firstPageId,
      nodeIds: ids.length ? ids : [],
      scope: 'project',
      snippet: `${g.text}（全文出现 ${g.count} 次）`,
      confidence: 'medium',
      dedupeKey: `repeat:${g.text}`,
      meta: { text: g.text, count: g.count, pages: [...g.perPage.entries()].map(([pid, c]) => ({ pageId: pid, count: c })), repeated: true },
    });
  }
  return out;
}

/* ------------------------------- CT-02 ------------------------------- */
const TEST_VALUES = new Set([
  '测试', '测试数据', '测试用户', '测试账号', '123', 'test', '张三', 'asdf', '111111', '11111111', '000000',
]);
const TEST_PHONES = new Set(['13800138000', '13900000000', '13912345678']);

export function isTestValue(raw) {
  const s = nfkc(raw);
  if (!s) return null;
  if (TEST_VALUES.has(s)) return '测试数据';
  if (/^1[3-9]\d{9}$/.test(s)) {
    if (TEST_PHONES.has(s) || /^1{5,}\d*$/.test(s)) return '示例手机号';
  }
  if (/(^|@)(test|example|demo|xxx)\b/.test(s) || /@(test|example)\.(com|cn)$/.test(s)) return '示例邮箱';
  return null;
}

function checkCt02(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    const groups = new Map(); // `${norm}|${field}` -> { key, value, field, nodes: [], kind }
    for (const n of nodes) {
      if (!n) continue;
      const fields = [];
      if (typeof n.text === 'string' && n.text.trim()) fields.push({ field: 'text', value: n.text.trim() });
      if (typeof n.meta?.value === 'string' && n.meta.value.trim()) fields.push({ field: 'value', value: n.meta.value.trim() });
      for (const f of fields) {
        const kind = isTestValue(f.value);
        if (!kind) continue;
        const key = `${nfkc(f.value)}|${f.field}`;
        if (!groups.has(key)) groups.set(key, { value: f.value, field: f.field, kind, nodes: [] });
        const g = groups.get(key);
        if (!g.nodes.includes(n)) g.nodes.push(n);
      }
    }
    for (const [key, g] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const ids = g.nodes.map(n => String(n.id));
      out.push({
        ruleId: 'CT-02', severity: 'medium',
        title: `疑似测试数据：${g.value}`,
        detail: `页面「${page.name || page.id}」的${g.field === 'value' ? '值(meta.value)' : '文本'}「${g.value}」命中${g.kind}（出现 ${g.nodes.length} 次）。`,
        suggestion: '换成真实示例数据（如「张伟」「138****5678」），避免测试数据上线',
        pageId: page.id,
        nodeIds: ids,
        scope: ids.length > 1 ? 'page' : 'node',
        snippet: `${g.value}（该页出现 ${g.nodes.length} 次）`,
        confidence: 'high',
        dedupeKey: `CT-02|${page.id}|${key}`,
        meta: { value: g.value, field: g.field, kind: g.kind, count: g.nodes.length },
      });
    }
  }
  return out;
}

/* ------------------------------- CT-03 ------------------------------- */
function checkCt03(ir, ctx) {
  // 无规则部分：仅 AI 语义检查（checkup-semantic）产出 verify:'llm' 问题
  if (!ctx.aiSemanticEnabled) {
    ctx.skip('CT-03', 'ai-disabled', '错别字/用词错误依赖 AI 语义检查，当前未开启');
  }
  return [];
}

/* ------------------------------- CT-04 ------------------------------- */
function checkCt04(ir, ctx) {
  const out = [];
  const groups = ctx.thresholds.termGroups || [];
  for (const group of groups) {
    const words = Array.isArray(group.words) ? group.words : Object.entries(group).filter(([k]) => k !== 'key').flatMap(([, v]) => Array.isArray(v) ? v : []);
    if (!words.length) continue;
    const stats = new Map(); // word -> { count, first: {pageId, node}, pages:Set }
    for (const w of words) stats.set(w, { count: 0, first: null, pages: new Set() });
    for (const { page, nodes } of ctx.pages) {
      for (const n of nodes) {
        if (!n || typeof n.text !== 'string') continue;
        const text = n.text;
        if (!text) continue;
        for (const w of words) {
          let idx = text.indexOf(w);
          let c = 0;
          while (idx !== -1) {
            c++;
            idx = text.indexOf(w, idx + w.length);
          }
          if (!c) continue;
          const s = stats.get(w);
          s.count += c;
          s.pages.add(page.id);
          if (!s.first) s.first = { pageId: page.id, node: n };
        }
      }
    }
    const present = words.filter(w => stats.get(w).count > 0);
    if (present.length < 2) continue;
    // 主写法：出现最多，平手取词表第一个
    let main = present[0];
    for (const w of present) {
      if (stats.get(w).count > stats.get(main).count) main = w;
    }
    const mainCount = stats.get(main).count;
    const pairs = [];
    for (let i = 0; i < present.length; i++) {
      for (let j = i + 1; j < present.length; j++) {
        pairs.push([present[i], present[j]]);
      }
    }
    for (const [a, b] of pairs) {
      const ca = stats.get(a).count, cb = stats.get(b).count;
      // 若组内某写法只出现 1 次且另一写法 ≥3 次 → 仅报少者与主写法，避免刷屏
      let x = a, y = b;
      if ((ca === 1 && cb >= 3) || (cb === 1 && ca >= 3)) {
        const minority = ca === 1 ? a : b;
        if (minority === main) continue;
        x = main;
        y = minority;
      }
      const fa = stats.get(x).first, fb = stats.get(y).first;
      if (!fa || !fb) continue;
      const nodeIds = [String(fa.node.id), String(fb.node.id)].sort();
      const crossPage = fa.pageId !== fb.pageId;
      const pageEntry = ctx.getPage(fa.pageId);
      out.push({
        ruleId: 'CT-04', severity: 'medium',
        title: `术语不一致：${x} ↔ ${y}`,
        detail: `同组术语出现多种写法：${present.map(w => `${w}(${stats.get(w).count} 次)`).join('、')}；「${x}」与「${y}」不一致。`,
        suggestion: `统一为「${main}」（规范术语）`,
        pageId: fa.pageId,
        pageName: pageEntry?.name,
        nodeIds,
        scope: crossPage ? 'project' : 'node',
        snippet: `${x} ↔ ${y}`,
        confidence: 'high',
        dedupeKey: `CT-04|${group.key || group[0] || words[0]}|${[x, y].sort().join('|')}`,
        meta: { termGroup: group.key || null, words: present.map(w => ({ word: w, count: stats.get(w).count })), mainWord: main, pair: [x, y], firstNodes: { [x]: { pageId: fa.pageId, nodeId: String(fa.node.id) }, [y]: { pageId: fb.pageId, nodeId: String(fb.node.id) } } },
      });
    }
  }
  return out;
}

/* ------------------------------- CT-05 ------------------------------- */
const CT05_TYPES = new Set(['heading', 'title', 'dialogTitle', 'emptyState']);
const CT05_NAME_RE = /(标题|按钮|空态|empty)/i;
const WD03_TYPES = new Set(['button', 'link', 'tab', 'iconButton', 'menuItem', 'formSubmit']);

function checkCt05(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    for (const n of nodes) {
      if (!n || isHidden(n)) continue;
      const t = n.type;
      const name = String(n.name || '');
      const isTitleLike = CT05_TYPES.has(t) || (CT05_NAME_RE.test(name) && t !== 'input' && t !== 'input-text' && t !== 'select' && t !== 'textarea');
      if (!isTitleLike) continue;
      // 按钮类与 WD-03 重叠，交由 WD-03（WD-03 优先）
      if (WD03_TYPES.has(t) || n.interactive === true) continue;
      if (String(n.text ?? '').trim() !== '') continue;
      if (n.meta?.ariaLabel || n.meta?.tooltip || n.meta?.isIcon === true) continue;
      out.push({
        ruleId: 'CT-05', severity: 'medium',
        title: `文案缺失：${n.name || n.id}`,
        detail: `节点「${n.name || n.id}」（${n.id}，type=${t}）属于标题/空态类但文本为空，且无 ariaLabel/tooltip/图标语义。`,
        suggestion: '补上标题/空态文案，或图标按钮配 tooltip',
        pageId: page.id, nodeIds: [n.id],
        snippet: n.name || n.id,
        confidence: 'high',
        dedupeKey: `CT-05|${page.id}|${n.id}`,
      });
    }
  }
  return out;
}

/* ------------------------------- CT-07 ------------------------------- */
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = '10X98765432';

function idCardValid(s) {
  if (!/^\d{17}[\dXx]$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * ID_WEIGHTS[i];
  return ID_CHECK[sum % 11] === s[17].toUpperCase();
}

function luhnValid(s) {
  let sum = 0;
  let alt = false;
  for (let i = s.length - 1; i >= 0; i--) {
    let d = Number(s[i]);
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const SENSITIVE_RULES = [
  {
    type: 'secret', label: '疑似密钥',
    re: /(?:AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|(?:api[_-]?key|token|secret)\s*[:=]\s*[A-Za-z0-9_\-]{12,})/gi,
    validate: () => true,
  },
  {
    type: 'idcard', label: '身份证号',
    re: /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g,
    validate: idCardValid,
  },
  {
    type: 'bankcard', label: '银行卡号',
    re: /(?<!\d)\d{16,19}(?!\d)/g,
    validate: luhnValid,
  },
  {
    type: 'phone', label: '手机号',
    re: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    validate: () => true,
  },
  {
    type: 'email', label: '邮箱',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    validate: () => true,
  },
  {
    type: 'intranet-url', label: '内网 URL',
    re: /https?:\/\/(?:localhost|127\.0\.0\.1|10\.|192\.168\.|[a-z0-9-]+\.(?:internal|local))[^\s"'<>]*/gi,
    validate: () => true,
  },
  {
    type: 'intranet-ip', label: '内网 IP',
    re: /(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)(?:\d{1,3}\.){1,2}\d{1,3}/g,
    validate: () => true,
  },
];

/** 打码：返回不泄露原文的展示串 */
export function maskSensitive(type, value) {
  const v = String(value ?? '');
  if (type === 'phone') return v.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
  if (type === 'idcard') return v.replace(/^(.{3}).+(.{4})$/, '$1***********$2');
  if (type === 'bankcard') return v.replace(/^(.{4})\d+(.{4})$/, '$1********$2');
  if (type === 'email') {
    const [local, domain] = v.split('@');
    if (!domain) return '***';
    return `${local.slice(0, 1)}***@${domain}`;
  }
  if (type === 'intranet-ip') {
    const parts = v.split('.');
    return `${parts[0]}.*.*${parts[3] !== undefined ? `.${parts[3]}` : ''}`;
  }
  if (type === 'intranet-url') {
    try {
      const u = new URL(v);
      return `${u.protocol}//***${u.pathname === '/' ? '' : u.pathname}`;
    } catch { return 'https://***'; }
  }
  if (type === 'secret') {
    const eq = v.search(/[:=]/);
    const head = eq > 0 ? v.slice(0, eq).replace(/[A-Za-z0-9_\-]{8,}/g, m => `${m.slice(0, 3)}***`) : '';
    return `${head}${head ? '=' : ''}****`;
  }
  return '***';
}

/** 扫描一段文本里的敏感信息，返回 [{type,label,value,masked,start,end}]（按出现顺序，互不重叠） */
export function scanSensitiveText(text) {
  const s = String(text ?? '');
  if (!s) return [];
  const found = [];
  const taken = [];
  for (const rule of SENSITIVE_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(s)) !== null) {
      const value = m[0];
      if (!value) { if (rule.re.lastIndex === m.index) rule.re.lastIndex++; continue; }
      if (!rule.validate(value)) continue;
      const start = m.index, end = start + value.length;
      if (taken.some(([a, b]) => start < b && end > a)) continue;
      taken.push([start, end]);
      found.push({ type: rule.type, label: rule.label, value, masked: maskSensitive(rule.type, value), start, end });
    }
  }
  found.sort((a, b) => a.start - b.start);
  return found;
}

/** 对 text/value/href 做脱敏（ai/redact.mjs 复用） */
export function redactSensitiveText(text) {
  const s = String(text ?? '');
  const hits = scanSensitiveText(s);
  if (!hits.length) return s;
  let out = '';
  let last = 0;
  for (const h of hits) {
    out += s.slice(last, h.start) + h.masked;
    last = h.end;
  }
  return out + s.slice(last);
}

function checkCt07(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    for (const n of nodes) {
      if (!n) continue;
      const fields = [
        { field: 'text', value: n.text },
        { field: 'meta.value', value: n.meta?.value },
        { field: 'meta.href', value: n.meta?.href },
      ];
      for (const f of fields) {
        if (typeof f.value !== 'string' || !f.value) continue;
        const hits = scanSensitiveText(f.value);
        for (const h of hits) {
          out.push({
            ruleId: 'CT-07', severity: 'high',
            title: `敏感/隐私信息（${h.label}）：${h.masked}`,
            detail: `节点「${n.name || n.id}」（${n.id}）的${f.field}中存在${h.label}（原文已打码）：${h.masked}。`,
            suggestion: '删除或替换为脱敏后的示例数据',
            pageId: page.id, nodeIds: [n.id],
            snippet: h.masked,
            confidence: 'high',
            dedupeKey: `CT-07|${page.id}|${n.id}|${h.type}|${h.masked}`,
            meta: { maskedType: h.type, masked: h.masked, field: f.field, value: h.masked },
          });
        }
      }
    }
  }
  return out;
}

/* ------------------------------- CT-11 ------------------------------- */
function isBadUrl(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  if (v === '#') return '占位链接 #';
  if (/^javascript:/i.test(v)) return 'javascript: 伪链接';
  if (/localhost|127\.0\.0\.1/i.test(v)) return '本机地址（localhost/127.0.0.1）';
  if (/(^|\/\/)([a-z0-9-]+\.)*example\.(com|org)(\/|$|:)/i.test(v)) return '示例域名 example.com/example.org';
  if (/^\/\//.test(v) || /^www\./i.test(v) || /^[a-z0-9-]+\.[a-z]{2,}\//i.test(v)) return '缺少协议（http/https）';
  const isRelative = /^(\/|\.\/|\.\.\/|\?)/.test(v);
  if (!isRelative && !/^[a-z][a-z0-9+.-]*:/i.test(v)) return 'URL 缺少协议且不是相对路径';
  if (!isRelative) {
    try {
      const u = new URL(v);
      if (!/^https?:$/.test(u.protocol)) return `非常规协议 ${u.protocol}`;
    } catch {
      return 'URL 非法（无法解析）';
    }
  }
  return null;
}

function checkCt11(ir, ctx) {
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    for (const n of nodes) {
      if (!n) continue;
      const urls = [];
      if (typeof n.meta?.href === 'string' && n.meta.href.trim()) urls.push({ value: n.meta.href.trim(), source: 'href' });
      for (const ix of Array.isArray(n.interactions) ? n.interactions : []) {
        for (const a of Array.isArray(ix.actions) ? ix.actions : []) {
          if (a && a.type === 'openUrl' && typeof a.value === 'string' && a.value.trim()) urls.push({ value: a.value.trim(), source: 'openUrl' });
        }
      }
      const seen = new Set();
      for (const u of urls) {
        const key = `${u.value}`;
        if (seen.has(key)) continue;
        const reason = isBadUrl(u.value);
        if (!reason) continue;
        seen.add(key);
        out.push({
          ruleId: 'CT-11', severity: 'medium',
          title: `占位/非法链接：${u.value.slice(0, 40)}`,
          detail: `节点「${n.name || n.id}」（${n.id}）的${u.source}「${u.value}」${reason}，用户点击后无法打开有效目标。`,
          suggestion: '把占位链接换成有效目标 URL，或改成页面跳转',
          pageId: page.id, nodeIds: [n.id],
          snippet: u.value.slice(0, 120),
          confidence: 'high',
          dedupeKey: `CT-11|${page.id}|${n.id}|${u.source}|${u.value}`,
          meta: { url: u.value, source: u.source, reason },
        });
      }
    }
  }
  return out;
}

export const RULES = [
  { meta: meta('CT-01'), check: checkCt01 },
  { meta: meta('CT-02'), check: checkCt02 },
  { meta: meta('CT-03'), check: checkCt03 },
  { meta: meta('CT-04'), check: checkCt04 },
  { meta: meta('CT-05'), check: checkCt05 },
  { meta: meta('CT-07'), check: checkCt07 },
  { meta: meta('CT-11'), check: checkCt11 },
];

export default RULES;

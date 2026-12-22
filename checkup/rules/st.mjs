/**
 * 结构类规则 ST-01 / 02 / 03 / 04 / 05 / 06 / 08（§5.3.1）
 * 每条导出 { meta, check(ir, ctx) }。
 */
import { getRuleMeta } from './meta.mjs';
import { isHidden, nodeMapOf } from './exempt.mjs';

function nfkc(s) {
  return String(s ?? '').normalize('NFKC').trim();
}

function normName(s) {
  return nfkc(s).toLowerCase().replace(/\s+/g, '');
}

const meta = id => getRuleMeta(id);

/* ------------------------------- ST-01 ------------------------------- */
function checkSt01(ir, ctx) {
  const out = [];
  const skipTypes = new Set(['background', 'page', 'mask']);
  for (const { page, nodes } of ctx.pages) {
    const visible = nodes.filter(n => n.visible !== false && n.state === 'default');
    const textNodes = visible.filter(n => !skipTypes.has(n.type) && String(n.text ?? '').trim().length > 0);
    if (textNodes.length > 0) continue;
    const visibleContent = visible.filter(n => !skipTypes.has(n.type));
    out.push({
      ruleId: 'ST-01',
      severity: 'high',
      title: `空页面：${page.name || page.id}`,
      detail: `页面「${page.name || page.id}」可见非背景节点 ${visibleContent.length} 个，其中带文本内容的节点 0 个${visibleContent.length ? '（仅有底板/形状，无文本）' : ''}。`,
      suggestion: '这个页面只有底板，补充页面标题、内容与主操作，或删除该页',
      pageId: page.id,
      nodeIds: [],
      scope: 'page',
      snippet: page.name || page.id,
      confidence: 0.95,
      dedupeKey: `ST-01|${page.id}`,
    });
  }
  return out;
}

/* ------------------------------- ST-02 ------------------------------- */
const DEFAULT_NAME_PATTERNS = [
  /^page\s*\d+$/,
  /^未命名.*$/,
  /^index$/,
  /^首页?\s*\d+$/,
  /^\d+$/,
  /^[!?.,;:~_\-—=*#@]+$/, // 纯符号/感叹号等无意义标题按缺失处理
];

function checkSt02(ir, ctx) {
  const out = [];
  for (const { page } of ctx.pages) {
    const raw = nfkc(page.name);
    const lower = raw.toLowerCase();
    let isDefault = false;
    if (!raw) isDefault = true;
    else {
      for (const re of DEFAULT_NAME_PATTERNS) {
        if (re.test(lower)) { isDefault = true; break; }
      }
      // 「首页」单独出现不算默认名
      if (lower === '首页') isDefault = false;
    }
    if (!isDefault) continue;
    out.push({
      ruleId: 'ST-02',
      severity: 'medium',
      title: raw ? `页面使用默认名：${raw}` : '页面标题缺失',
      detail: raw
        ? `页面「${raw}」（${page.id}）名称为默认名/占位名，无法体现业务含义。`
        : `页面（${page.id}）标题为空。`,
      suggestion: '把页面名改成业务名称，如「订单管理」',
      pageId: page.id,
      nodeIds: [],
      scope: 'page',
      snippet: raw,
      confidence: 0.95,
      dedupeKey: `ST-02|${page.id}`,
    });
  }
  return out;
}

/* ------------------------------- ST-03 ------------------------------- */
function checkSt03(ir, ctx) {
  const out = [];
  const groups = new Map();
  for (const { page } of ctx.pages) {
    const raw = nfkc(page.name);
    if (!raw) continue;
    const key = normName(raw);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { name: raw, pages: [] });
    groups.get(key).pages.push(page);
  }
  for (const [key, g] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (g.pages.length < 2) continue;
    const ids = g.pages.map(p => p.id);
    out.push({
      ruleId: 'ST-03',
      severity: 'medium',
      title: `页面重名：${g.name}（${g.pages.length} 个）`,
      detail: `以下页面名称归一后相同：「${g.name}」→ ${g.pages.map(p => `${p.name || '(空)'}（${p.id}）`).join('、')}。`,
      suggestion: '重命名其中一个页面',
      pageId: ids[0],
      nodeIds: [],
      scope: 'project',
      snippet: g.name,
      confidence: 0.98,
      dedupeKey: `ST-03|${key}`,
      meta: { pageIds: ids, name: g.name, count: g.pages.length },
    });
  }
  return out;
}

/* ------------------------------- ST-04 ------------------------------- */
function homePageOf(ir, ctx) {
  const start = ctx.pages.find(({ page }) => page.meta?.isStart === true);
  if (start) return start.page;
  return ctx.pages[0]?.page || null;
}

function reachableFrom(homeId, flows) {
  const adj = new Map();
  for (const f of Array.isArray(flows) ? flows : []) {
    if (!f || !f.from || !f.to) continue;
    const from = String(f.from), to = String(f.to);
    if (!adj.has(from)) adj.set(from, new Set());
    adj.get(from).add(to);
  }
  const seen = new Set([homeId]);
  const queue = [homeId];
  while (queue.length) {
    const cur = queue.shift();
    for (const nxt of adj.get(cur) || []) {
      if (!seen.has(nxt)) { seen.add(nxt); queue.push(nxt); }
    }
  }
  return seen;
}

function hasInteractionData(ctx) {
  if (ctx.inputKind === 'rp') return true;
  for (const { nodes } of ctx.pages) {
    for (const n of nodes) {
      if (Array.isArray(n.interactions) && n.interactions.length) return true;
      if (n.type === 'link' || n.type === 'menuItem') return true;
    }
  }
  return false;
}

function checkSt04(ir, ctx) {
  if (ctx.inputKind === 'html-single') { ctx.skip('ST-04', 'generic-html', '通用 HTML 单页无页面跳转信息'); return []; }
  const flows = Array.isArray(ir.flows) ? ir.flows : [];
  if (ctx.inputKind !== 'rp' && flows.length === 0 && !hasInteractionData(ctx)) {
    ctx.skip('ST-04', 'generic-html', '通用 HTML 无交互数据，无法判定页面可达性');
    return [];
  }
  if (ctx.pages.length <= 1) return [];
  const home = homePageOf(ir, ctx);
  if (!home) return [];
  const allIds = new Set(ctx.pages.map(({ page }) => page.id));
  const reach = reachableFrom(home.id, flows.filter(f => allIds.has(String(f.from)) && allIds.has(String(f.to))));
  const out = [];
  for (const { page } of ctx.pages) {
    if (page.id === home.id || page.visible === false || page.meta?.hidden === true) continue;
    if (reach.has(page.id)) continue;
    out.push({
      ruleId: 'ST-04',
      severity: 'high',
      title: `孤立页面：${page.name || page.id}`,
      detail: `从首页「${home.name || home.id}」出发沿页面跳转（flows 共 ${flows.length} 条）无法到达页面「${page.name || page.id}」，且它不是首页；该页面没有入口。`,
      suggestion: '给该页加一个入口（菜单/按钮/链接），或删除该页',
      pageId: page.id,
      nodeIds: [],
      scope: 'project',
      snippet: page.name || page.id,
      confidence: 0.8,
      dedupeKey: `ST-04|${page.id}`,
      meta: { homePageId: home.id, flowCount: flows.length, reachable: [...reach].sort() },
    });
  }
  return out;
}

/* ------------------------------- ST-05 ------------------------------- */
function pageTargetIndex(ctx) {
  const ids = new Set();
  const names = new Set();
  const urls = new Set();
  for (const { page } of ctx.pages) {
    ids.add(page.id);
    const n = normName(page.name);
    if (n) names.add(n);
    const url = page.meta?.url;
    if (url) {
      const u = String(url).trim();
      urls.add(u.toLowerCase());
      const base = u.split(/[?#]/)[0];
      urls.add(base.toLowerCase());
      const tail = base.split('/').filter(Boolean).pop();
      if (tail) urls.add(tail.toLowerCase());
    }
  }
  return { ids, names, urls };
}

function isEmptyUrl(value) {
  const v = String(value ?? '').trim();
  if (!v) return true;
  if (v === '#') return true;
  if (/^javascript:/i.test(v)) return true;
  if (/^about:blank$/i.test(v)) return true;
  return false;
}

function isExternalUrl(value) {
  return /^(https?:)?\/\//i.test(String(value ?? '').trim()) || /^(mailto:|tel:)/i.test(String(value ?? '').trim());
}

function checkSt05(ir, ctx) {
  if (ctx.inputKind === 'html-single') { ctx.skip('ST-05', 'generic-html', '通用 HTML 单页无交互数据'); return []; }
  if (!hasInteractionData(ctx)) { ctx.skip('ST-05', 'generic-html', '通用 HTML 无交互数据'); return []; }
  const idx = pageTargetIndex(ctx);
  const out = [];
  for (const { page, nodes } of ctx.pages) {
    for (const node of nodes) {
      const actions = [];
      for (const ix of Array.isArray(node.interactions) ? node.interactions : []) {
        for (const a of Array.isArray(ix.actions) ? ix.actions : []) actions.push(a);
      }
      for (const a of actions) {
        if (!a || typeof a !== 'object') continue;
        if (a.type === 'openLink') {
          const target = String(a.target ?? '').trim();
          const ok = target && (idx.ids.has(target) || idx.names.has(normName(target)) || idx.urls.has(target.toLowerCase()));
          if (ok) continue;
          out.push({
            ruleId: 'ST-05', severity: 'high',
            title: target ? `跳转目标不存在：${target}` : '链接目标为空',
            detail: `节点「${node.name || node.id}」的 openLink 目标${target ? `「${target}」不在页面集合中` : '为空'}。`,
            suggestion: '把跳转目标改成已存在的页面，或移除空链接',
            pageId: page.id, nodeIds: [node.id], snippet: target || '(空)',
            confidence: 0.95,
            dedupeKey: `ST-05|${page.id}|${node.id}|openLink|${target}`,
            meta: { action: 'openLink', target },
          });
        } else if (a.type === 'openUrl') {
          const value = String(a.value ?? '').trim();
          if (isEmptyUrl(value)) {
            out.push({
              ruleId: 'ST-05', severity: 'high',
              title: `空链接：${value || '(空)'}`,
              detail: `节点「${node.name || node.id}」的 openUrl 值为「${value || '(空)'}」（# / javascript: / about:blank 视为空链接）。`,
              suggestion: '把跳转目标改成已存在的页面，或移除空链接',
              pageId: page.id, nodeIds: [node.id], snippet: value || '(空)',
              confidence: 0.95,
              dedupeKey: `ST-05|${page.id}|${node.id}|openUrl|${value}`,
              meta: { action: 'openUrl', value },
            });
            continue;
          }
          if (isExternalUrl(value)) continue; // 外部 URL 归 CT-11
          // 站内页面地址 / 页面名
          const vLower = value.toLowerCase().replace(/^\.\//, '');
          const lookUps = [vLower, vLower.split(/[?#]/)[0], vLower.split('/').filter(Boolean).pop() || ''];
          const ok = lookUps.some(u => u && (idx.urls.has(u) || idx.ids.has(value) || idx.names.has(normName(value)) || idx.names.has(normName(lookUps[2] || ''))));
          if (ok) continue;
          out.push({
            ruleId: 'ST-05', severity: 'high',
            title: `站内跳转目标不存在：${value}`,
            detail: `节点「${node.name || node.id}」的 openUrl 指向「${value}」，按页面 url/name 均匹配不到页面。`,
            suggestion: '把跳转目标改成已存在的页面，或移除空链接',
            pageId: page.id, nodeIds: [node.id], snippet: value,
            confidence: 0.85,
            dedupeKey: `ST-05|${page.id}|${node.id}|openUrl|${value}`,
            meta: { action: 'openUrl', value },
          });
        }
      }
    }
  }
  return out;
}

/* ------------------------------- ST-06 ------------------------------- */
const NAV_TYPES = new Set(['nav', 'menu', 'sidebar', 'topbar', 'tabs']);
const NAV_ITEM_TYPES = new Set(['menuItem', 'tab']);

function checkSt06(ir, ctx) {
  if (ctx.inputKind === 'html-single') { ctx.skip('ST-06', 'generic-html', '通用 HTML 单页无导航结构'); return []; }
  if (!hasInteractionData(ctx)) { ctx.skip('ST-06', 'generic-html', '通用 HTML 无交互数据'); return []; }
  const idx = pageTargetIndex(ctx);
  let navContainerCount = 0;
  let linkItemCount = 0;
  const navTargets = new Set();
  const navNodeIds = [];

  for (const { nodes } of ctx.pages) {
    const map = nodeMapOf({ nodes });
    const isNavContainer = n => NAV_TYPES.has(n.type) || /^(nav|menu|sidebar|topbar)$/i.test(String(n.name || ''));
    const inNavSubtree = n => {
      let cur = n;
      let guard = 0;
      while (cur && guard++ < 100) {
        if (isNavContainer(cur)) return true;
        const pid = cur.parentId;
        if (pid == null) break;
        cur = map.get(String(pid));
      }
      return false;
    };
    for (const n of nodes) {
      if (isNavContainer(n)) navContainerCount += 1;
      if (!inNavSubtree(n)) continue;
      if (!NAV_ITEM_TYPES.has(n.type) && n.type !== 'link') continue;
      for (const ix of Array.isArray(n.interactions) ? n.interactions : []) {
        for (const a of Array.isArray(ix.actions) ? ix.actions : []) {
          if (!a) continue;
          let target = null;
          if (a.type === 'openLink') target = String(a.target ?? '').trim();
          else if (a.type === 'openUrl') {
            const v = String(a.value ?? '').trim();
            if (isEmptyUrl(v) || isExternalUrl(v)) continue;
            target = v.split(/[?#]/)[0].split('/').filter(Boolean).pop() || v;
          } else continue;
          if (!target) continue;
          linkItemCount += 1;
          navNodeIds.push(n.id);
          if (idx.ids.has(target)) navTargets.add(target);
          else {
            // 按页面名称/url 反查
            for (const { page } of ctx.pages) {
              if (idx.names.has(normName(target)) && normName(page.name) === normName(target)) navTargets.add(page.id);
              else if (page.meta?.url && String(page.meta.url).toLowerCase().endsWith(target.toLowerCase())) navTargets.add(page.id);
            }
          }
        }
      }
    }
  }
  if (navContainerCount === 0 || linkItemCount === 0) {
    ctx.skip('ST-06', 'no-nav-data', navContainerCount === 0 ? '未发现导航容器（nav/menu/sidebar/topbar/tabs）' : '导航中没有任何 openLink 项，无法判定导航覆盖');
    return [];
  }
  const home = homePageOf(ir, ctx);
  const out = [];
  for (const { page } of ctx.pages) {
    if (page.id === home?.id) continue;
    if (page.meta?.hidden === true || page.meta?.noNav === true) continue;
    if (navTargets.has(page.id)) continue;
    out.push({
      ruleId: 'ST-06', severity: 'medium',
      title: `页面不在任何导航里：${page.name || page.id}`,
      detail: `页面「${page.name || page.id}」（${page.id}）不在任何导航项目标中（已扫描导航项 ${linkItemCount} 个链接，覆盖 ${navTargets.size} 个页面）。`,
      suggestion: '在导航里补上该页入口，或确认它是否需要出现在导航中',
      pageId: page.id, nodeIds: [], scope: 'project',
      snippet: page.name || page.id,
      confidence: 0.75,
      dedupeKey: `ST-06|${page.id}`,
      meta: { navItemCount: linkItemCount, navTargets: [...navTargets].sort(), navNodeIds: [...new Set(navNodeIds)].sort() },
    });
  }
  return out;
}

/* ------------------------------- ST-08 ------------------------------- */
const WARN_SUGGESTION = '有类型未解析/渲染失败：按提示检查对应页或提供 HTML 导出重试';

function checkSt08(ir, ctx) {
  const warnings = Array.isArray(ir.parseReport?.warnings) ? ir.parseReport.warnings : [];
  const groups = new Map();
  for (const w of warnings) {
    if (!w || typeof w !== 'object') continue;
    const code = String(w.code ?? '').trim() || 'UNKNOWN_WARNING';
    const pageId = w.pageId != null && w.pageId !== '' ? String(w.pageId) : null;
    const key = `${code}|${pageId || ''}`;
    if (!groups.has(key)) groups.set(key, { code, pageId, items: [] });
    groups.get(key).items.push(w);
  }
  const out = [];
  for (const g of [...groups.values()].sort((a, b) => (a.code + '|' + (a.pageId || '') < b.code + '|' + (b.pageId || '') ? -1 : 1))) {
    const details = [...new Set(g.items.map(w => String(w.detail ?? '').trim()).filter(Boolean))];
    const nodeIds = [...new Set(g.items.map(w => w.nodeId).filter(v => v !== undefined && v !== null && v !== '').map(String))].sort();
    const pageId = g.pageId || (g.items.find(w => w.pageId)?.pageId ?? null);
    out.push({
      ruleId: 'ST-08',
      severity: 'high',
      title: `解析完整性告警：${g.code}${pageId ? `（${pageId}）` : ''}`,
      detail: `解析告警 ${g.code} 出现 ${g.items.length} 次${pageId ? `（页面 ${pageId}）` : ''}${details.length ? `：${details.join('；').slice(0, 300)}` : ''}。`,
      suggestion: WARN_SUGGESTION,
      pageId,
      nodeIds,
      scope: pageId ? 'page' : 'project',
      snippet: details[0] ? details[0].slice(0, 120) : g.code,
      confidence: 1,
      dedupeKey: `ST-08|${g.code}|${pageId || ''}`,
      meta: { code: g.code, count: g.items.length },
    });
  }
  return out;
}

export const RULES = [
  { meta: meta('ST-01'), check: checkSt01 },
  { meta: meta('ST-02'), check: checkSt02 },
  { meta: meta('ST-03'), check: checkSt03 },
  { meta: meta('ST-04'), check: checkSt04 },
  { meta: meta('ST-05'), check: checkSt05 },
  { meta: meta('ST-06'), check: checkSt06 },
  { meta: meta('ST-08'), check: checkSt08 },
];

export default RULES;

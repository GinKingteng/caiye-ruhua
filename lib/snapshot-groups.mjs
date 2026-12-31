/**
 * 场景快照：候选分组、代表挑选与分卷规划（纯函数，无浏览器 / 无文件依赖）。
 *
 * 目标：候选不再平铺，也不默认全选。按用户能理解的类别归类（页签、弹窗/面板、
 * 筛选、参数、树形、详情/列表操作、提示），每类默认挑 1–2 个代表让用户先跑出
 * 典型状态；用户可以展开、全选某类或逐个勾选。
 *
 * 约定：
 *  - stateId 就是扫描候选的 id（s01、s02…），在一次扫描内稳定；
 *  - groupId 由类别决定（g-tab、g-dialog…），跨同一份源文件的多次读取稳定；
 *  - optionsHash 为 16 位 sha256，是分卷产物幂等复用的关键：选择或参数一变就会变。
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from './task-store.mjs';

export const SNAPSHOT_SCHEMA_VERSION = 2;
export const SNAPSHOT_ENGINE_VERSION = 'snapshot-task-v1';
export const SNAPSHOT_POLICY_VERSION = 'snap-vol-v1';

export const SNAPSHOT_KINDS = Object.freeze([
  { kind: 'tab', label: '页签切换', desc: '点了会换成另一块内容；页签是整页切换，默认全选（这样每页的 tab / 导航都能互相跳）' },
  { kind: 'dialog', label: '弹窗 / 面板', desc: '会打开弹窗或整块面板的入口，例如操作说明、设置、导入导出、历史、账户' },
  { kind: 'params', label: '参数 / 选项', desc: '调阈值、时间、模式、范围、比例、开关等选项后会变的画面' },
  { kind: 'filter', label: '筛选 / 查询', desc: '筛选、搜索、排序、分页、清空后列表内容发生变化的画面' },
  { kind: 'tree', label: '树形 / 展开折叠', desc: '展开或收起节点、目录层级、展开全部' },
  { kind: 'detail', label: '详情 / 列表操作', desc: '查看详情、展开列表、行内操作、新增、修改、删除等' },
  { kind: 'toast', label: '提示 / 消息', desc: '提示、通知等一闪而过的画面' },
  { kind: 'hover', label: '悬停显示', desc: '悬停后才出现的菜单、浮层、提示；默认不勾选，需要的话手动勾选' },
  { kind: 'input', label: '输入 / 聚焦提示', desc: '聚焦或输入后才出现的建议、校验、提示；默认不勾选，需要的话手动勾选' },
]);
const KIND_ORDER = SNAPSHOT_KINDS.map((k) => k.kind);
const KIND_META = Object.fromEntries(SNAPSHOT_KINDS.map((k) => [k.kind, k]));

// 明确是「破坏/结束/提交」的控件不做默认代表：默认打开的弹窗里不该出现一个确认删除。
const DEFERRED_RE = /(删除|清空|重置|退出|注销|关闭|取消|返回|恢复|应用|保存|提交|确定|确认|执行|重启|卸载|清空全部|全部清空|删除全部|退出登录|注销账号)/;
const BOOST_RE = /(帮助|说明|设置|配置|筛选|高级|详情|导入|导出|添加|新建|编辑|历史|查询|搜索|展开|折叠|提示|预览|全屏|工作台|账户|用户)/;
const DEMO_RE = /(演示|测试|示例|占位)/;

/** 归类单个非页签候选；顺序有意为之（强特征优先）。 */
export function classifySnapshotCandidate(cand) {
  if (!cand || typeof cand !== 'object') return 'detail';
  if (cand.kind === 'tab') return 'tab';
  // 悬停/输入画面按扫描时的触发方式直接归类，不参与中文标签正则猜测（否则会落进 detail）
  if (cand.kind === 'hover') return 'hover';
  if (cand.kind === 'input') return 'input';
  const label = String(cand.label ?? '');
  const region = String(cand.group ?? '');
  if (/(成功|已复制|已保存|已重置|轻提示|toast)/i.test(label)) return 'toast';
  if (/(操作说明|使用说明|帮助|关于|导入|导出|上传|下载|全屏|历史|工作台|用户|账户|个人中心|登录|注册|退出登录|弹窗|对话框|弹框|面板|管理|反馈|设置|配置)/i.test(label)) {
    // 「设置」既可能是弹窗也可能是参数面板；如果落在参数区，归参数更直观。
    if (!/(弹窗|对话框|弹框|帮助|操作说明|关于|导入|导出|全屏|历史|工作台|用户|账户|个人中心|登录|管理|反馈)/i.test(label)
      && /(参数|选项|阈值|输入|范围|比例|开关|调整)/.test(label + ' ' + region)) return 'params';
    if (/^(设置|配置)$/.test(label.trim()) && /(参数|设置)/.test(region)) return 'params';
    return 'dialog';
  }
  if (/(筛选|过滤|搜索|查询|排序|分页|下一页|上一页|每页|清空|刷新|检索|查找|高级筛选|按.*排序)/i.test(label)) return 'filter';
  if (/(展开|折叠|节点|树|目录|下级|子级|上级|层级|收起|展开全部|全部展开|全部折叠)/i.test(label)) return 'tree';
  if (/(参数|阈值|时间范围|日期|时间|频率|速度|模式|类型|开关|启用|禁用|上限|下限|时长|间隔|周期|采样|单位|选项|下拉|调节|缩放|比例|范围|调整|步长|精度|语言|主题|深浅色)/i.test(label)) return 'params';
  if (/(提示|消息|通知|警告)/i.test(label)) return 'toast';
  if (/(查看|明细|详情|更多|列表|记录|数据|行|选择|选中|编辑|删除|复制|重命名|新增|添加|新建|保存|提交|撤销|重做|恢复|操作|停止|开始|暂停|播放|上一|下一|刷新)/.test(label)) return 'detail';
  return 'detail';
}

function scoreCandidate(c, idx) {
  let score = 100;
  const label = String(c.label ?? '');
  const steps = Array.isArray(c.steps) ? c.steps.length : 1;
  if (DEFERRED_RE.test(label)) score -= 60;
  if (DEMO_RE.test(label)) score -= 18;
  if (BOOST_RE.test(label)) score += 16;
  // 页面级（深度 1）优先：打开弹窗/面板通常就是根页面上的按钮；深层控件可能依赖前置展开。
  score += steps <= 1 ? 20 : Math.max(0, 20 - (steps - 1) * 4);
  score -= Math.min(label.length, 24) * 0.25;
  return score + (1 / (idx + 1000));
}

function topDistinct(cands) {
  // 同一组里挑代表：第一高分；第二个尽量与第一个不同「动作类」或至少不同区域。
  const ranked = cands.map((s, i) => ({ s, i, score: scoreCandidate(s, i) })).sort((a, b) => b.score - a.score || a.i - b.i);
  const out = [];
  if (!ranked.length) return out;
  out.push(ranked[0].s);
  // 页签代表保留原始顺序（前两个），不按分数乱跳。
  if (ranked[0].s.kind === 'tab') return out;
  const first = ranked[0].s;
  const region = String(first.group ?? '');
  const p2 = ranked.find(({ s }) => s.stateId !== first.stateId && String(s.group ?? '') !== region)
    || ranked.find(({ s }) => s.stateId !== first.stateId);
  if (p2) out.push(p2.s);
  return out;
}

/**
 * 把扫描候选归成各类（页签 / 弹窗 / 参数 / 筛选 / 树形 / 详情 / 提示 / 悬停 / 输入）；
 * 每类默认只标记 1–2 个代表（state.defaultSelected）。
 * 悬停与输入/聚焦画面默认不自动勾选（defaultSelected=false）：避免默认产物暴涨，
 * 用户可以在列表里手动勾选、按类别全选，或「全选」加入。
 * candidates 里已有分组的则尊重其 kind；否则 classify。
 */
export function buildSnapshotGroups(candidates) {
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && c.id) : [];
  const normalized = list.map((c, i) => {
    const kind = classifySnapshotCandidate(c);
    const originKind = c.kind === 'tab' ? 'tab' : ((c.kind === 'hover' || c.kind === 'input') ? c.kind : 'action');
    const state = {
      stateId: String(c.id),
      label: String(c.label ?? c.name ?? c.id),
      kind,
      originKind,
      group: String(c.group ?? ''),
      context: String(c.context ?? ''),
      steps: Array.isArray(c.steps) ? c.steps.map((x) => ({ label: String(x?.label ?? ''), ...(x && x.action && x.action !== 'click' ? { action: String(x.action) } : {}) })) : [],
      index: i,
      reason: '',
    };
    if (c.trigger) state.trigger = String(c.trigger);
    if (c.exampleText) state.exampleText = String(c.exampleText);
    return state;
  });
  const buckets = new Map(KIND_ORDER.map((k) => [k, []]));
  for (const s of normalized) buckets.get(s.kind).push(s);
  const groups = [];
  for (const kind of KIND_ORDER) {
    const statesRaw = buckets.get(kind);
    if (!statesRaw.length) continue;
    const meta = KIND_META[kind];
    let reps = [];
    if (kind === 'hover' || kind === 'input') {
      // 默认不自动勾选：悬停/输入画面在没有明确需求时不该进入默认产物
      reps = [];
    } else if (kind === 'tab') {
      // 页签/导航项是整页切换：默认全选，生成的各页里 tab 与导航栏才能互相跳转（只选 2 个时，
      // 点另外几个导航项没有对应页面可跳 → 用户看到的就是「基础交互没做上」）。
      reps = statesRaw;
    } else {
      reps = topDistinct(statesRaw).slice(0, 2);
    }
    const repIds = new Set(reps.map((s) => s.stateId));
    const states = statesRaw.map((s) => ({
      ...s,
      groupId: `g-${kind}`,
      defaultSelected: repIds.has(s.stateId),
      reason: repIds.has(s.stateId)
        ? (kind === 'tab' ? '页签是整页切换，默认全选' : (DEFERRED_RE.test(s.label) ? '' : '页面级、非破坏性代表'))
        : '',
    }));
    groups.push({
      groupId: `g-${kind}`,
      kind,
      label: meta.label,
      desc: meta.desc,
      stateCount: states.length,
      defaultSelectedCount: reps.length,
      defaultSelected: reps.length > 0,
      states,
    });
  }
  const defaultStateIds = [];
  // 与 resolveSnapshotSelection(默认) 同序：按类别顺序排列，保证 UI 与接口一致。
  for (const g of groups) for (const s of g.states) if (s.defaultSelected) defaultStateIds.push(s.stateId);
  const countsByKind = {};
  for (const g of groups) countsByKind[g.kind] = g.stateCount;
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    candidateCount: normalized.length,
    groups,
    countsByKind,
    defaultSelection: {
      stateIds: defaultStateIds,
      groupIds: groups.filter((g) => g.defaultSelected).map((g) => g.groupId),
    },
  };
}

function positiveInt(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min || i > max) return fallback;
  return i;
}

/** 分卷阈值可由环境变量覆盖；配置写进 plan/产物，方便之后按实测调参。 */
export function normalizeVolumePolicy(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const env = process.env || {};
  const maxStatePagesPerVolume = positiveInt(
    src.maxStatePagesPerVolume ?? env.PROTO_SNAPSHOT_MAX_STATE_PAGES,
    24, 1, 200,
  );
  const estNodesPerState = positiveInt(
    src.estNodesPerState ?? env.PROTO_SNAPSHOT_EST_NODES_PER_STATE,
    250, 1, 100000,
  );
  const maxEstNodesPerVolume = positiveInt(
    src.maxEstNodesPerVolume ?? env.PROTO_SNAPSHOT_MAX_EST_NODES,
    6000, 1, 5000000,
  );
  return {
    policyVersion: SNAPSHOT_POLICY_VERSION,
    maxStatePagesPerVolume,
    estNodesPerState,
    maxEstNodesPerVolume,
  };
}

function stateIndex(groups) {
  const all = new Map();
  for (const g of groups) for (const s of g.states) all.set(s.stateId, { ...s, groupId: g.groupId, kind: g.kind });
  return all;
}

/**
 * 解析选择。options 省略（undefined）→ 默认各类代表；
 *  - onlyTabs: true → 全选页签；
 *  - selectedStateIds: [...] → 精确勾选这些状态；
 *  - selectedGroupIds: [...] → 全选这些类别；
 * 显式传空数组表示什么都没选（调用方应报 E_EMPTY_SELECTION，而不是悄悄改成默认全选）。
 */
export function resolveSnapshotSelection(groups, options) {
  const all = stateIndex(groups);
  const opts = options && typeof options === 'object' ? options : null;
  const allIds = new Set(all.keys());
  const pick = (ids) => {
    const set = new Set();
    for (const id of ids) if (allIds.has(String(id))) set.add(String(id));
    return [...set];
  };
  if (opts && opts.onlyTabs === true) {
    return { mode: 'onlyTabs', stateIds: [...all.values()].filter((s) => s.kind === 'tab').map((s) => s.stateId), unknownIds: [] };
  }
  if (opts && Array.isArray(opts.selectedStateIds)) {
    const wanted = opts.selectedStateIds.map(String);
    return { mode: 'stateIds', stateIds: pick(wanted), unknownIds: wanted.filter((id) => !allIds.has(id)) };
  }
  if (opts && Array.isArray(opts.selectedGroupIds)) {
    const wantedGroups = new Set(opts.selectedGroupIds.map(String));
    const knownGroups = new Set(groups.map((g) => g.groupId));
    const ids = [];
    for (const g of groups) if (wantedGroups.has(g.groupId)) for (const s of g.states) ids.push(s.stateId);
    return { mode: 'groupIds', stateIds: ids, unknownGroupIds: [...wantedGroups].filter((g) => !knownGroups.has(g)), unknownIds: [] };
  }
  const ids = [];
  for (const g of groups) for (const s of g.states) if (s.defaultSelected) ids.push(s.stateId);
  return { mode: 'default', stateIds: ids, unknownIds: [] };
}

/** 应用用户自定义的画面名称（stateId → 名称）；只改展示/生成用标签，不改 stateId 与分组顺序。 */
export function applySnapshotLabelOverrides(groups, labels) {
  const map = new Map();
  if (labels && typeof labels === 'object') {
    for (const [id, name] of Object.entries(labels)) {
      if (typeof name !== 'string') continue;
      const t = name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
      if (t) map.set(String(id), t);
    }
  }
  if (!map.size) return groups;
  return (groups || []).map((g) => ({
    ...g,
    states: (g.states || []).map((s) => (map.has(String(s.stateId)) ? { ...s, label: map.get(String(s.stateId)) } : s)),
  }));
}

/**
 * 分卷：按类别顺序打包，不拆组；每卷首页是初始页面（不计入 stateCount），
 * 所以单卷文件页数 = 1 + stateCount，不超过阈值（单组超阈时独占一卷并写 warning）。
 */
export function planSnapshotVolumes({ groups, selectedStateIds, volumePolicy } = {}) {
  const policy = normalizeVolumePolicy(volumePolicy);
  const selected = new Set((selectedStateIds || []).map(String));
  const pickedGroups = [];
  for (const g of groups || []) {
    const picked = g.states.filter((s) => selected.has(s.stateId));
    if (picked.length) pickedGroups.push({ ...g, picked });
  }
  const volumes = [];
  const warnings = [];
  let cur = null;
  const close = () => {
    if (!cur) return;
    cur.estNodes = cur.stateCount * policy.estNodesPerState;
    cur.pageCount = cur.stateCount + 1; // 首页初始页面
    cur.part = volumes.length + 1;
    volumes.push(cur);
    cur = null;
  };
  for (const g of pickedGroups) {
    const weight = g.picked.length;
    const est = weight * policy.estNodesPerState;
    const wouldPages = (cur ? cur.stateCount : 0) + weight;
    const wouldNodes = (cur ? cur.stateCount * policy.estNodesPerState : 0) + est;
    const over = wouldPages > policy.maxStatePagesPerVolume || wouldNodes > policy.maxEstNodesPerVolume;
    if (cur && over) close();
    if (!cur) {
      cur = {
        part: volumes.length + 1,
        stateCount: 0,
        estNodes: 0,
        pageCount: 1,
        groups: [],
        stateIds: [],
        stateLabels: [],
      };
    }
    const aloneOver = weight > policy.maxStatePagesPerVolume || est > policy.maxEstNodesPerVolume;
    if (aloneOver) {
      const w = `「${g.label}」单组选了 ${weight} 个场景，超过单卷上限（${policy.maxStatePagesPerVolume} 个状态页 / ${policy.maxEstNodesPerVolume} 节点估算），已独占一卷，可能较慢`;
      warnings.push(w);
      cur.warnings = [...(cur.warnings || []), w];
    }
    cur.groups.push({ groupId: g.groupId, kind: g.kind, label: g.label, stateCount: weight });
    cur.stateIds.push(...g.picked.map((s) => s.stateId));
    cur.stateLabels.push(...g.picked.map((s) => s.label));
    cur.stateCount += weight;
    cur.estNodes += est;
    if (cur.stateCount >= policy.maxStatePagesPerVolume || cur.estNodes >= policy.maxEstNodesPerVolume) close();
  }
  close();
  const totalStates = volumes.reduce((n, v) => n + v.stateCount, 0);
  const totalPages = volumes.reduce((n, v) => n + v.pageCount, 0);
  return {
    policy,
    volumeCount: volumes.length,
    totalStatePages: totalStates,
    totalPages,
    homePages: volumes.length,
    selectedStateIds: [...selected],
    warnings,
    volumes,
  };
}

/**
 * 生成 optionsHash（16 位 hex）。同一源文件 + 相同选择 + 相同参数 → 同值，可复用产物。
 * sourceSha256 可传整串（取前 16 位纳入），不传则只按源名/大小也不安全，所以 API 层必须传。
 */
export function snapshotOptionsHash({
  sourceSha256, rpVersion, rpVersionUsed = null, selectionMode = 'default',
  stateIds = [], onlyTabs = false, volumePolicy, engineVersion = SNAPSHOT_ENGINE_VERSION,
  schemaVersion = SNAPSHOT_SCHEMA_VERSION, layout = 'collection', stateLabels = null,
  ix = false,
} = {}) {
  const policy = normalizeVolumePolicy(volumePolicy);
  const payload = {
    engineVersion,
    schemaVersion,
    method: 'snapshot',
    sourceSha256: String(sourceSha256 || ''),
    rpVersion: Number(rpVersion ?? 11),
    selectionMode: String(selectionMode || 'default'),
    stateIds: [...new Set((stateIds || []).map(String))].sort(),
    onlyTabs: !!onlyTabs,
    volumePolicy: policy,
  };
  // 交互版（M1，默认关）：只有显式开启才进入哈希，老任务默认哈希不变。
  if (ix === true) payload.ix = true;
  // 默认的多页合集沿用旧哈希（老任务幂等复用不受影响）；平铺是新的输出方式，参与哈希。
  const lay = String(layout || 'collection') === 'flat' ? 'flat' : 'collection';
  if (lay === 'flat') payload.layout = 'flat';
  // 画面名称参与生成结果（Axure 页名）；只有确实改过名时才进入哈希，老任务默认哈希不变。
  if (stateLabels && typeof stateLabels === 'object') {
    const labels = {};
    for (const id of Object.keys(stateLabels).sort()) {
      const name = stateLabels[id];
      if (typeof name !== 'string') continue;
      const t = name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
      if (t) labels[id] = t;
    }
    if (Object.keys(labels).length) payload.stateLabels = labels;
  }
  const canonical = canonicalJson(payload);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

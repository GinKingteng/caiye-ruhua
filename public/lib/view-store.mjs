// 裁页入画 · 每产物查看记忆与同名页对齐（纯函数；依据 技术方案-共识-最终.md V9/V10 与产品补记-同名页对齐）
export const VIEW_STORE_KEY = 'cyrh.vm.v2';
export const MAX_ARTIFACTS_PER_TASK = 20;
export const NO_SAME_PAGE_TOAST = '未找到同名页，已回到第 1 页';

export function normalizePageName(s) {
  return String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function pagesOf(artifact) {
  const pages = Array.isArray(artifact && artifact.pages) ? artifact.pages : [];
  return pages.map((p, i) => ({
    index: Number.isFinite(p.index) ? p.index : i + 1,
    name: p.name || '',
    title: p.title || '',
    sig: p.sig || '',
  })).sort((a, b) => a.index - b.index);
}

export function pageCountOf(artifact) {
  if (!artifact) return 0;
  if (Number.isFinite(artifact.pageCount) && artifact.pageCount > 0) return artifact.pageCount;
  return pagesOf(artifact).length;
}

export function validateMemory(memory, artifact) {
  const n = pageCountOf(artifact);
  if (!memory || typeof memory !== 'object') return null;
  const page = Number(memory.page);
  if (!Number.isInteger(page) || page < 1 || page > n) return null;
  return {
    page,
    scrollTop: Number.isFinite(Number(memory.scrollTop)) ? Number(memory.scrollTop) : 0,
    zoom: memory.zoom === undefined ? 'fit' : memory.zoom,
    selectedPanelStates: memory.selectedPanelStates && typeof memory.selectedPanelStates === 'object' ? { ...memory.selectedPanelStates } : undefined,
  };
}

/** 仅 name 精确 > title 精确，多条命中取最小页码；sig 不参与自动对齐 */
export function alignByInitialPage(initialPageName, artifact) {
  const target = normalizePageName(initialPageName);
  if (!target) return { page: null, alignedBy: 'none' };
  const pages = pagesOf(artifact);
  const byName = pages.find((p) => normalizePageName(p.name) === target);
  if (byName) return { page: byName.index, alignedBy: 'name' };
  const byTitle = pages.find((p) => normalizePageName(p.title) === target);
  if (byTitle) return { page: byTitle.index, alignedBy: 'title' };
  return { page: null, alignedBy: 'none' };
}

/**
 * 决定打开/切到某产物时的落页。
 * 有有效记忆 → 直接恢复，不提示；记忆失效 → 按同名页对齐；无命中 → 第 1 页 + 固定轻提示。
 */
export function resolveLanding({ artifact, version, memory } = {}) {
  const n = pageCountOf(artifact);
  const valid = validateMemory(memory, artifact);
  if (valid) return { page: valid.page, alignedBy: 'memory', shouldToast: false, toast: null, memory: valid };
  const initialName = version && version.source ? version.source.initialPageName : '';
  const hit = alignByInitialPage(initialName, artifact);
  if (hit.page != null) {
    return {
      page: hit.page,
      alignedBy: hit.alignedBy,
      shouldToast: false,
      toast: null,
      memory: { page: hit.page, scrollTop: 0, zoom: valid ? valid.zoom : 'fit', selectedPanelStates: undefined },
    };
  }
  return {
    page: n > 0 ? 1 : null,
    alignedBy: 'none',
    shouldToast: true,
    toast: NO_SAME_PAGE_TOAST,
    memory: n > 0 ? { page: 1, scrollTop: 0, zoom: valid ? valid.zoom : 'fit', selectedPanelStates: undefined } : null,
  };
}

/** home：只改 page=1、scrollTop=0、initialPanelStates；缩放保持不变（D-10） */
export function homeMemory(memory, initialPanelState) {
  const prev = memory && typeof memory === 'object' ? memory : {};
  return {
    ...prev,
    page: 1,
    scrollTop: 0,
    zoom: prev.zoom === undefined ? 'fit' : prev.zoom,
    selectedPanelStates: initialPanelState && typeof initialPanelState === 'object' ? { ...initialPanelState } : {},
  };
}

/**
 * 写入单产物记忆并按任务最多 20 个产物淘汰最久未用（touchedAt 小者先丢）。
 * store: {[artifactId]: {page,scrollTop,zoom,selectedPanelStates?,taskId?,touchedAt?}}
 * 返回 {store, evicted:[artifactId...]}
 */
export function setArtifactMemory(store, artifactId, entry, opts = {}) {
  const next = { ...(store || {}) };
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const taskId = opts.taskId ?? (entry && entry.taskId) ?? (next[artifactId] && next[artifactId].taskId);
  next[artifactId] = { ...(next[artifactId] || {}), ...entry, ...(taskId ? { taskId } : {}), touchedAt: now };
  const evicted = [];
  if (taskId) {
    const ids = Object.keys(next).filter((id) => next[id] && next[id].taskId === taskId);
    if (ids.length > MAX_ARTIFACTS_PER_TASK) {
      ids.sort((a, b) => (next[a].touchedAt || 0) - (next[b].touchedAt || 0));
      for (const id of ids.slice(0, ids.length - MAX_ARTIFACTS_PER_TASK)) {
        delete next[id];
        evicted.push(id);
      }
    }
  }
  return { store: next, evicted };
}

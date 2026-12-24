// 裁页入画 · 一级入口路由（纯状态；依据 产品方案-共识-最终.md §2）
export const PRIMARY_IDS = Object.freeze(['web', 'ai', 'check']);
export const CHECK_PANELS = Object.freeze(['checkup', 'spec']);
export const VIEW_KINDS = Object.freeze(['cmp', 'web', 'shot']);

export function createRouter(initial = {}) {
  const state = {
    primary: PRIMARY_IDS.includes(initial.primary) ? initial.primary : 'web',
    taskId: initial.taskId || null,
    checkPanel: CHECK_PANELS.includes(initial.checkPanel) ? initial.checkPanel : null,
    // 每类别草稿（文件/方式/版本/需求文案/滚动）会话内保留
    drafts: { web: {}, ai: {}, check: {} },
    ...initial,
  };
  function setPrimary(primary) {
    if (!PRIMARY_IDS.includes(primary)) throw new Error('E_BAD_PRIMARY');
    state.primary = primary;
    // 点一级=进入该类别的新建/工作区，不保留旧的 taskId 视图
    state.taskId = null;
    return state;
  }
  function openTask(taskId, kind) {
    if (!taskId) throw new Error('E_BAD_TASK');
    const primary = kind === 'ai' ? 'ai' : (kind === 'checkup' || kind === 'spec' ? 'check' : 'web');
    state.primary = primary;
    state.taskId = taskId;
    if (primary === 'check') state.checkPanel = kind === 'spec' ? 'spec' : 'checkup';
    return state;
  }
  function openCheck(panel) {
    if (!CHECK_PANELS.includes(panel)) throw new Error('E_BAD_CHECK_PANEL');
    state.primary = 'check';
    state.checkPanel = panel;
    state.taskId = null;
    return state;
  }
  function saveDraft(primary, patch) {
    if (!PRIMARY_IDS.includes(primary)) throw new Error('E_BAD_PRIMARY');
    state.drafts[primary] = { ...(state.drafts[primary] || {}), ...(patch || {}) };
    return state.drafts[primary];
  }
  function snapshot() {
    return JSON.parse(JSON.stringify(state));
  }
  return { state, setPrimary, openTask, openCheck, saveDraft, snapshot };
}

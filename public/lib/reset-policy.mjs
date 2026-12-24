// 裁页入画 · ResetCoordinator 纯状态机（依据 技术方案-共识-最终.md V9/V23 与 TECH4 §2.4 S1–S16）
// 不触碰 DOM；由前端壳在 iframe load/error 后调用。
export const RESET_TOAST = '已回到初始页面';
export const RESET_LOADING = '正在回到初始页面…';
export const RESET_FAILED = '网页没能在预览中重新加载';
export const RESET_RELOAD_TIMEOUT_MS = 3000;

export const DEFAULT_RESET_STATE = Object.freeze({
  view: 'cmp',            // 'cmp' | 'web' | 'shot'
  full: false,            // 是否全屏
  ab: false,              // 对照是否 A|B 模式
  link: 'on',             // 重置联动：'on' | 'off'
  rightAvailable: true,   // 是否存在右栏/产物（转换中、上传预览、AI 草稿为 false；shot 也 false）
  interacted: false,      // 左网页是否被交互过（文档不可访问按 true 处理）
  confirming: false,      // 是否弹出轻确认气泡
  status: 'idle',         // 'idle' | 'loading' | 'error'
  pendingRightHome: false,// 全屏网页重置且联动开：退出全屏时同步一次
  resetToken: 0,          // 自增，防过期 load
  syncCount: 0,           // 右栏 home 来源计数（reset | fsExit）
});

export function confirmText(linking) {
  return linking === 'on'
    ? '重置网页到初始页面？你在网页里点到/输入的内容会丢失；右侧 Axure 也会回到首页/初始面板状态（可在对照工具条关闭「重置联动」）；转换继续进行。'
    : '重置网页到初始页面？你在网页里点到/输入的内容会丢失，右侧原型不受影响，转换继续进行。';
}

const clone = (s) => ({ ...s });

export function markInteracted(state) {
  if (state.interacted) return state;
  return { ...state, interacted: true };
}

export function setLink(state, link) {
  return { ...state, link: link === 'off' ? 'off' : 'on' };
}

export function setViewContext(state, patch) {
  const next = { ...state, ...patch };
  if (next.view === 'shot') next.rightAvailable = false;
  if (!next.rightAvailable && next.link === 'on' && next.pendingRightHome) {
    // 上下文切换由调用方处理；这里不擅自改 pending
  }
  return next;
}

/** 点击「↺ 重置网页」：未交互立即进入 loading；已交互打开确认气泡 */
export function requestReset(state) {
  if (state.status === 'loading') return { state, confirm: false, reload: false };
  if (state.interacted && !state.confirming) {
    return { state: { ...state, confirming: true }, confirm: true, reload: false, text: confirmText(state.link) };
  }
  return confirmReset(state);
}

/** 确认气泡 [重置]（或未交互的单击）：只做左网页重载；不动右栏/记忆/pending 直到 load 成功 */
export function confirmReset(state) {
  const token = state.resetToken + 1;
  return {
    state: { ...clone(state), confirming: false, status: 'loading', resetToken: token },
    reload: true,
    token,
    loadingText: RESET_LOADING,
    timeoutMs: RESET_RELOAD_TIMEOUT_MS,
  };
}

/** 取消气泡 / Esc：零状态变化 */
export function cancelReset(state) {
  if (!state.confirming) return state;
  return { ...state, confirming: false };
}

/** iframe 失败或 3000ms 超时：进入错误态，不同步右栏、不写记忆、不设 pending */
export function resetFailed(state, token) {
  if (token != null && token !== state.resetToken) return state;
  if (state.status !== 'loading') return state;
  return { ...state, status: 'error', confirming: false };
}

/** 失败后 [再试一次]（或确认后的重试）：直接重新 loading，不弹确认 */
export function retryReset(state) {
  return confirmReset({ ...state, confirming: false, status: 'error' });
}

export function dismissResetError(state) {
  if (state.status !== 'error') return state;
  return { ...state, status: 'idle' };
}

/**
 * load 成功（token 必须等于当前 resetToken）。
 * 返回 effect 供外壳执行：
 *  - syncNow: 立即让右栏 home（单栏当前产物，或 A|B 两栏）
 *  - syncOnExit: 退出全屏时若联动仍开则同步一次并清 pending
 *  - updateMemoryNow / updateMemoryOnExit: 需要把对应产物记忆 page=1,scrollTop=0（zoom 保留）
 *  - clearPending: 全屏退出时清 pending（不重新加载左侧）
 *  - toast: 成功轻提示文案
 */
export function resetSucceeded(state, token) {
  if (token !== state.resetToken || state.status !== 'loading') {
    return { state, applied: false, effects: null };
  }
  const base = { ...state, status: 'idle', confirming: false, resetToken: state.resetToken };
  const effects = {
    syncNow: false,
    syncNowArtifacts: null, // 'current' | 'ab'
    syncOnExit: false,
    updateMemoryNow: null,  // 'current' | 'ab'
    updateMemoryOnExit: false,
    clearPending: false,
    toast: RESET_TOAST,
  };
  const linkOn = state.link === 'on';
  if (state.view === 'shot' || !state.rightAvailable) {
    // S13 转换中 / S14 上传、AI 草稿 / 结果图：无右栏，不写记忆、不设 pending
    return { state: base, applied: true, effects };
  }
  if (state.full) {
    if (state.view === 'cmp') {
      // S10/S11：全屏对照右栏可见 → 立即同步；不设 pending，退出不再动作
      if (linkOn) {
        effects.syncNow = true;
        effects.syncNowArtifacts = state.ab ? 'ab' : 'current';
        effects.updateMemoryNow = state.ab ? 'ab' : 'current';
        base.syncCount = state.syncCount + 1;
      }
      return { state: base, applied: true, effects };
    }
    // S7/S8/S9/S15：全屏网页（右栏不可见）→ 只置 pending；成功 load 不写记忆
    if (linkOn) {
      base.pendingRightHome = true;
      effects.syncOnExit = true;
      effects.updateMemoryOnExit = true;
    } else {
      base.pendingRightHome = linkOn && state.pendingRightHome ? true : false;
    }
    return { state: base, applied: true, effects };
  }
  // 非全屏
  if (state.view === 'cmp') {
    if (linkOn) {
      effects.syncNow = true;
      effects.syncNowArtifacts = state.ab ? 'ab' : 'current';
      effects.updateMemoryNow = state.ab ? 'ab' : 'current';
      base.syncCount = state.syncCount + 1;
    }
    // S2/S4：联动关 → 只动左
    return { state: base, applied: true, effects };
  }
  // S5/S6 网页视图（非全屏）
  if (linkOn) {
    effects.updateMemoryNow = 'current';
    base.syncCount = state.syncCount + 1; // 等价一次 home 记忆；右栏未渲染，不计同步界面？保留 syncCount 计来源更便于断言
  }
  return { state: base, applied: true, effects };
}

/**
 * 退出全屏：只有 pending 为 1 时才可能同步（S7/S8/S15）；退出时以当前 link 为准；
 * 绝不重载左页、不改左 iframe。
 */
export function exitFullscreen(state) {
  const next = { ...state, full: false };
  const effects = {
    syncOnExit: false,
    updateMemoryOnExit: false,
    clearPending: false,
    reloadLeft: false,
  };
  if (!state.pendingRightHome) return { state: next, effects };
  const linkOn = next.link === 'on';
  if (linkOn && next.rightAvailable && next.view !== 'shot') {
    effects.syncOnExit = true;
    effects.updateMemoryOnExit = true;
    next.syncCount = state.syncCount + 1;
  }
  next.pendingRightHome = false;
  effects.clearPending = true;
  return { state: next, effects };
}

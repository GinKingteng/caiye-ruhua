import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RESET_STATE, requestReset, confirmReset, cancelReset, resetSucceeded, resetFailed, exitFullscreen,
  retryReset, setLink, markInteracted, confirmText, RESET_TOAST,
} from '../public/lib/reset-policy.mjs';
import {
  resolveLanding, homeMemory, setArtifactMemory, alignByInitialPage, validateMemory, NO_SAME_PAGE_TOAST,
} from '../public/lib/view-store.mjs';
import { createStagePool } from '../public/lib/keepalive.mjs';
import { createRouter } from '../public/lib/router.mjs';

const baseArtifact = { id: 'a1', pageCount: 3, pages: [
  { index: 1, name: '01 首页', title: '首页' },
  { index: 2, name: '02 详情', title: '详情页' },
  { index: 3, name: '负荷配置', title: '负荷配置标题' },
]};
const version = { id: 'v1', source: { initialPageName: '负荷配置' } };

test('reset: 未交互直接 loading，交互后需确认，取消零变化', () => {
  let s = { ...DEFAULT_RESET_STATE };
  let r = requestReset(s); assert.equal(r.reload, true); assert.equal(r.state.status, 'loading'); assert.equal(r.token, 1);
  s = requestReset({ ...s, status: 'loading' }); assert.equal(s.reload, false);
  let s2 = markInteracted({ ...DEFAULT_RESET_STATE });
  r = requestReset(s2); assert.equal(r.confirm, true); assert.equal(r.state.confirming, true); assert.match(r.text, /重置网页到初始页面/); assert.match(r.text, /右侧 Axure 也会回到首页/);
  const canceled = cancelReset(r.state); assert.equal(canceled.confirming, false); assert.equal(canceled.resetToken, 0);
  assert.match(confirmText('off'), /右侧原型不受影响/);
});

function succeed(ctx, token = 1) {
  let s = { ...DEFAULT_RESET_STATE, ...ctx };
  const c = confirmReset(s); assert.equal(c.token, token);
  return resetSucceeded(c.state, token);
}

test('reset S1/S2 对照单栏', () => {
  let r = succeed({ view: 'cmp', ab: false, link: 'on' });
  assert.equal(r.applied, true); assert.equal(r.effects.syncNow, true); assert.equal(r.effects.syncNowArtifacts, 'current'); assert.equal(r.effects.updateMemoryNow, 'current'); assert.equal(r.state.pendingRightHome, false); assert.equal(r.state.syncCount, 1);
  r = succeed({ view: 'cmp', ab: false, link: 'off' });
  assert.equal(r.effects.syncNow, false); assert.equal(r.effects.updateMemoryNow, null); assert.equal(r.state.syncCount, 0);
});

test('reset S3/S4 对照 A|B', () => {
  let r = succeed({ view: 'cmp', ab: true, link: 'on' });
  assert.equal(r.effects.syncNowArtifacts, 'ab'); assert.equal(r.effects.updateMemoryNow, 'ab');
  r = succeed({ view: 'cmp', ab: true, link: 'off' }); assert.equal(r.effects.syncNow, false);
});

test('reset S5/S6 非全屏网页视图', () => {
  let r = succeed({ view: 'web', full: false, link: 'on' });
  assert.equal(r.effects.syncNow, false); assert.equal(r.effects.updateMemoryNow, 'current'); assert.equal(r.state.pendingRightHome, false);
  r = succeed({ view: 'web', full: false, link: 'off' }); assert.equal(r.effects.updateMemoryNow, null);
});

test('reset S7/S8/S9 全屏网页 + 退出联动；S15 退出时以当前 link 为准；S16 未重置退出不动作', () => {
  let r = succeed({ view: 'web', full: true, link: 'on' });
  assert.equal(r.effects.syncNow, false); assert.equal(r.state.pendingRightHome, true); assert.equal(r.state.syncCount, 0);
  let ex = exitFullscreen(r.state); assert.equal(ex.state.pendingRightHome, false); assert.equal(ex.state.syncCount, 1); assert.equal(ex.effects.syncOnExit, true); assert.equal(ex.effects.updateMemoryOnExit, true); assert.equal(ex.effects.reloadLeft, false);
  // S8: reset 后关联动
  let s8 = setLink(r.state, 'off'); ex = exitFullscreen({ ...s8, rightAvailable: true }); assert.equal(ex.effects.syncOnExit, false); assert.equal(ex.state.pendingRightHome, false);
  // S15: 重置时 link off → 后开 on
  let r9 = succeed({ view: 'web', full: true, link: 'off' }); assert.equal(r9.state.pendingRightHome, false);
  ex = exitFullscreen({ ...r9.state, link: 'on' }); assert.equal(ex.effects.syncOnExit, false);
  // S16
  ex = exitFullscreen({ ...DEFAULT_RESET_STATE, full: true }); assert.equal(ex.effects.syncOnExit, false); assert.equal(ex.state.syncCount, 0);
  // S15 pending=1 后关再开
  ex = exitFullscreen({ ...(setLink(r.state, 'off')), link: 'on' }); assert.equal(ex.effects.syncOnExit, true); assert.equal(ex.state.syncCount, 1);
});

test('reset S10/S11 全屏对照右栏可见：立即同步，退出不再动作', () => {
  let r = succeed({ view: 'cmp', full: true, link: 'on', ab: true });
  assert.equal(r.effects.syncNow, true); assert.equal(r.effects.syncNowArtifacts, 'ab'); assert.equal(r.state.pendingRightHome, false); assert.equal(r.state.syncCount, 1);
  let ex = exitFullscreen(r.state); assert.equal(ex.effects.syncOnExit, false); assert.equal(ex.state.syncCount, 1);
  r = succeed({ view: 'cmp', full: true, link: 'off' }); assert.equal(r.effects.syncNow, false);
});

test('reset S12 失败/超时：不同步不写记忆不设 pending；重试可成功；过期 token 忽略', () => {
  const c = confirmReset({ ...DEFAULT_RESET_STATE, view: 'cmp' });
  let failed = resetFailed(c.state, c.token); assert.equal(failed.status, 'error'); assert.equal(failed.syncCount, 0); assert.equal(failed.pendingRightHome, false);
  const retried = retryReset(failed); assert.equal(retried.reload, true); assert.equal(retried.token, 2); assert.equal(retried.state.status, 'loading');
  assert.equal(resetSucceeded(retried.state, 1).applied, false);
  assert.equal(resetSucceeded(retried.state, 2).applied, true);
});

test('reset S13/S14 无右栏（转换中/上传/AI 草稿/结果图）', () => {
  for (const ctx of [{ view: 'cmp', rightAvailable: false, link: 'on' }, { view: 'shot', link: 'on' }]) {
    const r = succeed(ctx);
    assert.equal(r.state.pendingRightHome, false); assert.equal(r.effects.syncNow, false); assert.equal(r.effects.updateMemoryNow, null); assert.equal(r.effects.toast, RESET_TOAST);
  }
});

test('view-store 同名页对齐：仅 name 精确 > title 精确，多条取最小页码，sig 不参与', () => {
  assert.deepEqual(alignByInitialPage('负荷配置', baseArtifact), { page: 3, alignedBy: 'name' });
  assert.deepEqual(alignByInitialPage('详情页', baseArtifact), { page: 2, alignedBy: 'title' });
  assert.deepEqual(alignByInitialPage('不存在', baseArtifact), { page: null, alignedBy: 'none' });
  const a = { pageCount: 3, pages: [{ index: 1, name: 'X', title: 'Y', sig: 's' }, { index: 2, name: 'x', title: 'Y' }, { index: 3, name: ' X ', title: 'Y' }] };
  assert.deepEqual(alignByInitialPage('x', a), { page: 1, alignedBy: 'name' }); // 多条取最小
  const sigOnly = { pageCount: 2, pages: [{ index: 1, name: 'a', title: 'b', sig: 'sig1' }] };
  assert.deepEqual(alignByInitialPage('sig1', sigOnly), { page: null, alignedBy: 'none' });
});

test('view-store 落页：有效记忆直接恢复；记忆失效/无记忆对齐；无命中回第1页并轻提示', () => {
  let r = resolveLanding({ artifact: baseArtifact, version, memory: { page: 2, scrollTop: 40, zoom: 120 } });
  assert.equal(r.page, 2); assert.equal(r.alignedBy, 'memory'); assert.equal(r.shouldToast, false);
  r = resolveLanding({ artifact: baseArtifact, version, memory: { page: 99, scrollTop: 0, zoom: 'fit' } });
  assert.equal(r.page, 3); assert.equal(r.alignedBy, 'name'); assert.equal(r.shouldToast, false);
  r = resolveLanding({ artifact: baseArtifact, version: { source: { initialPageName: '其他' } }, memory: null });
  assert.equal(r.page, 1); assert.equal(r.alignedBy, 'none'); assert.equal(r.shouldToast, true); assert.equal(r.toast, NO_SAME_PAGE_TOAST);
  assert.equal(validateMemory({ page: 0 }, baseArtifact), null);
});

test('view-store：home 保持 zoom、scrollTop=0、page=1；每任务最多 20 产物按最久未用淘汰', () => {
  const h = homeMemory({ page: 3, scrollTop: 500, zoom: 130, selectedPanelStates: { p: 's2' } }, { p: 's1' });
  assert.equal(h.page, 1); assert.equal(h.scrollTop, 0); assert.equal(h.zoom, 130); assert.deepEqual(h.selectedPanelStates, { p: 's1' });
  let store = {};
  for (let i = 0; i < 22; i++) store = setArtifactMemory(store, 'a' + i, { page: 1, zoom: 'fit' }, { taskId: 't', now: 1000 + i }).store;
  assert.equal(Object.keys(store).length, 20); assert.ok(!('a0' in store)); assert.ok(!('a1' in store)); assert.ok('a21' in store);
});

test('keepalive：默认3槽/40MB，淘汰最久非当前槽，只回收其它槽', () => {
  const pool = createStagePool();
  let r = pool.touch('t1', { sourceBytes: 10 }); assert.deepEqual(r.victims, []);
  pool.touch('t2', { sourceBytes: 10 }); pool.touch('t3', { sourceBytes: 10 });
  r = pool.touch('t4', { sourceBytes: 10 }); assert.deepEqual(r.victims, ['t1']); assert.equal(r.evictedBytes, 10);
  assert.equal(pool.isWarm('t1'), false); assert.equal(pool.isWarm('t4'), true); assert.equal(pool.stats().count, 3);
  // 再次访问 t2 后 t3 变成最旧
  pool.touch('t2', { sourceBytes: 10 }); r = pool.touch('t5', { sourceBytes: 10 }); assert.deepEqual(r.victims, ['t3']);
  // 字节阈值：当前槽保留；超字节淘汰其它最旧槽
  const p2 = createStagePool({ maxTasks: 5, maxSourceBytes: 50 });
  p2.touch('a', { sourceBytes: 20 }); p2.touch('b', { sourceBytes: 20 });
  let r2 = p2.touch('c', { sourceBytes: 20 }); // 60>50，当前 c 保留，淘汰最旧非当前 a(20)
  assert.deepEqual(r2.victims, ['a']);
  assert.equal(p2.isWarm('a'), false); assert.equal(p2.isWarm('b'), true);
  // maxTasks=0 不回收
  const p0 = createStagePool({ maxTasks: 0 }); p0.touch('x', { sourceBytes: 1 }); p0.touch('y', { sourceBytes: 1 }); assert.equal(p0.stats().count, 2);
});

test('router：三一级入口、设计检查两卡、草稿保留、打开任务映射类别', () => {
  const r = createRouter();
  assert.throws(() => r.setPrimary('scene'), /E_BAD_PRIMARY/);
  r.setPrimary('ai'); r.saveDraft('ai', { prompt: '做一个登录页' });
  r.openCheck('spec'); assert.equal(r.state.primary, 'check'); assert.equal(r.state.checkPanel, 'spec');
  r.openTask('t1', 'web'); assert.equal(r.state.primary, 'web'); assert.equal(r.state.taskId, 't1');
  r.openTask('t2', 'checkup'); assert.equal(r.state.primary, 'check'); assert.equal(r.state.checkPanel, 'checkup');
  r.setPrimary('ai'); assert.equal(r.state.taskId, null); assert.equal(r.state.drafts.ai.prompt, '做一个登录页');
});

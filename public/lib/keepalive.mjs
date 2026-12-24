// 裁页入画 · 任务槽 LRU 保活（依据 技术方案-共识-最终.md D5）
// 回收单元=任务槽；槽内只保留当前 Version 的 1 个左网页 iframe。只回收预览现场，不删任务/产物。
export function createStagePool(opts = {}) {
  const maxTasks = Number.isFinite(opts.maxTasks) ? Math.max(0, opts.maxTasks) : 3;
  const maxSourceBytes = Number.isFinite(opts.maxSourceBytes) ? opts.maxSourceBytes : 40 * 1024 * 1024;
  const slots = new Map(); // taskId -> {sourceBytes, lastUsed, pinned, hadIframe}
  let tick = 0;
  const totalBytes = () => [...slots.values()].reduce((s, v) => s + (v.sourceBytes || 0), 0);

  function evictVictims(keepTaskId) {
    const victims = [];
    if (maxTasks === 0) return victims;
    while (slots.size > maxTasks || totalBytes() > maxSourceBytes) {
      let victimId = null;
      let oldest = Infinity;
      for (const [id, v] of slots) {
        if (id === keepTaskId) continue;
        if (v.lastUsed < oldest) { oldest = v.lastUsed; victimId = id; }
      }
      if (!victimId) break;
      slots.delete(victimId);
      victims.push(victimId);
    }
    return victims;
  }

  const api = {
    /** 打开/切到某任务：标记为当前槽并刷新 LRU；返回被回收的其它任务及其字节 */
    touch(taskId, { sourceBytes = 0 } = {}) {
      const prev = slots.get(taskId);
      for (const v of slots.values()) v.pinned = false;
      const bytes = Number.isFinite(sourceBytes) && sourceBytes > 0 ? sourceBytes : (prev ? prev.sourceBytes : 0);
      slots.set(taskId, {
        sourceBytes: bytes,
        lastUsed: ++tick,
        pinned: true,
        hadIframe: prev ? prev.hadIframe : false,
      });
      const before = new Map([...slots].map(([id, v]) => [id, v.sourceBytes]));
      const victims = evictVictims(taskId);
      const evicted = victims.map((taskId) => ({ taskId, sourceBytes: before.get(taskId) || 0 }));
      return { victims, evicted, evictedBytes: evicted.reduce((s, x) => s + x.sourceBytes, 0) };
    },
    markIframe(taskId, present = true) {
      const v = slots.get(taskId);
      if (v) v.hadIframe = !!present;
      return !!v;
    },
    drop(taskId) {
      const v = slots.get(taskId);
      slots.delete(taskId);
      return v ? { taskId, sourceBytes: v.sourceBytes, hadIframe: v.hadIframe } : null;
    },
    dropAll() { const n = slots.size; slots.clear(); return n; },
    list() {
      return [...slots.entries()].map(([taskId, v]) => ({ taskId, sourceBytes: v.sourceBytes, lastUsed: v.lastUsed, pinned: v.pinned, hadIframe: v.hadIframe }));
    },
    stats() { return { count: slots.size, totalBytes: totalBytes(), maxTasks, maxSourceBytes }; },
    /** 该任务槽是否仍保活；false 表示进入需回初始态并可轻提示 */
    isWarm(taskId) { return slots.has(taskId); },
  };
  return api;
}

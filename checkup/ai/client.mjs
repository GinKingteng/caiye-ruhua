// checkup/ai/client.mjs — 体检层 AI 调用封装（§5.6）
// 不 import server.mjs、不直接发 HTTP：ask 由调用方从 ctx 注入（通常是 ctx.askModelJson）。
import { fail } from '../errors.mjs';

function canceledError() {
  const err = new Error('AI 调用已取消');
  err.code = 'E_CANCELED';
  return err;
}

export function isCanceledNow(isCanceled) {
  try {
    return typeof isCanceled === 'function' && isCanceled() === true;
  } catch {
    return false;
  }
}

export function throwIfCanceled(isCanceled) {
  if (isCanceledNow(isCanceled)) throw canceledError();
}

function assertAsk(ask) {
  if (typeof ask !== 'function') {
    throw fail('E_AI_FAILED', { message: '模型不可用：未注入 ask' });
  }
}

/**
 * 单次语义/规范 AI 调用。体检层不做额外重试（一次 ask 内重问算调用方内部行为）。
 * @returns {Promise<object|string>} ask 的返回值（通常已解析 JSON）
 */
export async function callSemantic({ ask, cfg, promptPath, batch, jobId, label }) {
  assertAsk(ask);
  const payload = typeof batch === 'string' ? batch : JSON.stringify(batch);
  return ask(cfg, promptPath, payload, {
    temperature: 0.1,
    maxTokens: 2000,
    jobId,
    label: label || '语义检查',
  });
}

/** 允许注入自定义 opts（spec-parse/spec-draft 需要不同 maxTokens/temperature）。 */
export async function callAi({ ask, cfg, promptPath, batch, jobId, label, temperature = 0.1, maxTokens = 2000 }) {
  assertAsk(ask);
  const payload = typeof batch === 'string' ? batch : JSON.stringify(batch);
  return ask(cfg, promptPath, payload, {
    temperature,
    maxTokens,
    jobId,
    label: label || 'AI 语义检查',
  });
}

/**
 * 带调用上限与取消检查的客户端。
 * maxCalls 用尽后 call() 返回 { skipped: true }，并置 truncated = true；绝不超限调用。
 */
export function createAiClient({
  ask,
  cfg,
  promptPath,
  jobId,
  isCanceled,
  maxCalls = 8,
  temperature = 0.1,
  maxTokens = 2000,
  label = '语义检查',
} = {}) {
  assertAsk(ask);
  const limit = Number.isFinite(Number(maxCalls)) ? Math.max(0, Math.floor(Number(maxCalls))) : 8;
  let calls = 0;
  let truncated = false;
  return {
    get calls() { return calls; },
    get maxCalls() { return limit; },
    get truncated() { return truncated; },
    remaining() { return Math.max(0, limit - calls); },
    canCall() { return calls < limit; },
    /** 调用一次；超限时返回 { skipped: true } 且不调用 ask。 */
    async call(batch, callLabel) {
      if (calls >= limit) {
        truncated = true;
        return { skipped: true };
      }
      throwIfCanceled(isCanceled);
      calls += 1;
      try {
        return await callAi({
          ask,
          cfg,
          promptPath,
          batch,
          jobId,
          label: callLabel || label,
          temperature,
          maxTokens,
        });
      } catch (err) {
        if (err && (err.code === 'E_CANCELED' || isCanceledNow(isCanceled))) throw err;
        throw err;
      }
    },
  };
}

export function errorMessage(err) {
  if (!err) return '未知错误';
  const s = typeof err === 'string' ? err : (err.message || String(err));
  return String(s).slice(0, 300);
}

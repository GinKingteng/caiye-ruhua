// checkup/ai/semantic.mjs — 语义检查执行器（§5.6）
// 失败不抛：返回 aiStatus:'failed' + reason，保留已校验的结论；不阻断体检。
import path from 'node:path';
import {
  AI_DEFAULTS,
  AI_TASKS,
  SEMANTIC_TASKS,
  modelNameOf,
  normalizeAiOptions,
  promptPathFor,
  readPromptVersion,
} from './config.mjs';
import {
  buildSemanticCandidates,
  buildSemanticBatches,
  verifyLlmAssertions,
} from './verify.mjs';
import { createAiClient, errorMessage, isCanceledNow } from './client.mjs';
import { redactDeep } from './redact.mjs';

export { buildSemanticCandidates, verifyLlmAssertions };

const TASK_LABELS = { wd06: '命名含义', ct03: '疑似错别字', ct04: '术语一致性' };
const ALLOWED_PROMPT_BASENAMES = new Set(Object.values(AI_TASKS).map((t) => t.promptFile));

/**
 * 执行语义检查。
 * @param {{ir:object, ask:Function, cfg:object, promptPath?:string, jobId?:string, isCanceled?:Function, options?:object}} args
 * @returns {Promise<{findings:Array, aiMeta:object, aiStatus:'executed'|'failed'|'disabled', reason?:string}>}
 */
export async function runSemanticCheck({
  ir,
  ask,
  cfg,
  promptPath,
  jobId,
  isCanceled,
  options,
} = {}) {
  const taskCfg = AI_TASKS.semantic;
  const prompt = promptPath || promptPathFor('semantic');
  const model = modelNameOf(cfg);
  const promptVersion = readPromptVersion(prompt, taskCfg.promptVersion);
  const aiOpts = normalizeAiOptions(options);
  const meta = {
    model,
    promptVersion,
    calls: 0,
    candidates: 0,
    conclusions: 0,
    verified: 0,
    dropped: 0,
    truncated: false,
    reason: null,
  };

  // 白名单：提示词文件名必须在允许列表内
  const base = path.basename(String(prompt || ''));
  if (!ALLOWED_PROMPT_BASENAMES.has(base)) {
    meta.reason = `提示词不在白名单内：${base || '(空)'}`;
    return { findings: [], aiMeta: meta, aiStatus: 'failed', reason: meta.reason };
  }

  let built;
  try {
    built = buildSemanticCandidates(ir, {
      maxSemanticBatch: aiOpts.maxSemanticBatch,
      maxSemanticChars: aiOpts.maxSemanticChars,
    });
  } catch (err) {
    meta.reason = `候选构造失败：${errorMessage(err)}`;
    return { findings: [], aiMeta: meta, aiStatus: 'failed', reason: meta.reason };
  }
  meta.candidates = built.counts.total;

  if (!built.batches.length) {
    return { findings: [], aiMeta: meta, aiStatus: 'executed' };
  }

  const maxCalls = Math.min(aiOpts.maxLlmCalls, taskCfg.maxCalls);
  let client;
  try {
    client = createAiClient({
      ask,
      cfg,
      promptPath: prompt,
      jobId,
      isCanceled,
      maxCalls,
      temperature: taskCfg.temperature,
      maxTokens: taskCfg.maxTokens,
      label: taskCfg.label,
    });
  } catch (err) {
    meta.reason = errorMessage(err);
    return { findings: [], aiMeta: meta, aiStatus: 'failed', reason: meta.reason };
  }

  const findings = [];
  const seenIds = new Set();
  let failedReason = null;

  for (const batch of built.batches) {
    if (isCanceledNow(isCanceled)) {
      failedReason = '已取消';
      break;
    }
    if (client.calls >= maxCalls) {
      meta.truncated = true;
      break;
    }
    const payload = aiOpts.redact
      ? redactDeep({ task: batch.task, items: batch.items })
      : { task: batch.task, items: batch.items };
    let raw;
    try {
      const res = await client.call(payload, `${taskCfg.label}（${TASK_LABELS[batch.task] || batch.task}）`);
      if (res && res.skipped) {
        meta.truncated = true;
        break;
      }
      raw = res;
    } catch (err) {
      if (isCanceledNow(isCanceled) || (err && err.code === 'E_CANCELED')) {
        failedReason = '已取消';
      } else {
        failedReason = errorMessage(err);
      }
      break;
    }
    let verified;
    try {
      verified = verifyLlmAssertions(ir, raw, batch.items);
    } catch (err) {
      failedReason = errorMessage(err);
      break;
    }
    meta.conclusions += verified.conclusions;
    meta.dropped += verified.dropped;
    for (const f of verified.findings) {
      if (seenIds.has(f.id)) {
        meta.dropped += 1;
        continue;
      }
      seenIds.add(f.id);
      findings.push(f);
    }
  }

  meta.calls = client.calls;
  if (client.truncated) meta.truncated = true;
  meta.verified = findings.length;
  if (failedReason) {
    meta.reason = failedReason;
    return { findings, aiMeta: meta, aiStatus: 'failed', reason: failedReason };
  }
  return { findings, aiMeta: meta, aiStatus: 'executed' };
}

export { SEMANTIC_TASKS, AI_DEFAULTS, buildSemanticBatches };

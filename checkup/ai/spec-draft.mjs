// checkup/ai/spec-draft.mjs — 设计规范正文 AI 归纳（§5.6.3 / §7.6）
// 输入只有统计汇总（tokens 数字摘要）+ 章节骨架，不发送原型原文。
// 输出中出现的每个数字必须能在统计汇总的数字集合里找到，否则整稿回退模板。
import path from 'node:path';
import {
  AI_TASKS,
  AI_DEFAULTS,
  modelNameOf,
  normalizeAiOptions,
  promptPathFor,
  readPromptVersion,
} from './config.mjs';
import { createAiClient, errorMessage, isCanceledNow } from './client.mjs';

const ALLOWED_PROMPT_BASENAMES = new Set(Object.values(AI_TASKS).map((t) => t.promptFile));
const NUM_RE = /-?\d+(?:\.\d+)?/g;

function fmtNum(n) {
  if (!Number.isFinite(n)) return String(n);
  const r = Math.round(n * 1e6) / 1e6;
  return String(Object.is(r, -0) ? 0 : r);
}

/** 递归收集 JSON 中出现的全部数字（含字符串里的数字片段）。 */
export function collectNumbers(value, out = new Set()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.add(fmtNum(value));
  } else if (typeof value === 'string') {
    for (const m of value.matchAll(NUM_RE)) out.add(fmtNum(Number(m[0])));
  } else if (Array.isArray(value)) {
    for (const v of value) collectNumbers(v, out);
  } else if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) collectNumbers(value[k], out);
  }
  return out;
}

/** 统计汇总数字集合：每个数字同时接受原值、/100、*100（覆盖 0.625 与 62.5% 双写）。 */
export function allowedNumberSet(stats) {
  const base = collectNumbers(stats);
  const out = new Set();
  for (const s of base) {
    const n = Number(s);
    if (!Number.isFinite(n)) continue;
    out.add(fmtNum(n));
    out.add(fmtNum(n / 100));
    out.add(fmtNum(n * 100));
  }
  return out;
}

function parseDraftRaw(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    let s = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
    if (fence) s = fence[1].trim();
    if (!s.startsWith('{') && !s.startsWith('[')) {
      const a = s.indexOf('{');
      const b = s.lastIndexOf('}');
      if (a >= 0 && b > a) s = s.slice(a, b + 1);
    }
    try {
      parsed = JSON.parse(s);
    } catch {
      return { ok: false, reason: 'invalid-json' };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'invalid-shape' };
  return { ok: true, value: parsed };
}

/**
 * 校验规范正文草稿。
 * @returns {{ok:boolean, reason?:string, missing?:string[], sections?:Array<{key:string,title:string,paragraphs:string[]}>, numbersChecked?:number}}
 */
export function verifyDraft(draft, stats) {
  let value = draft;
  if (typeof draft === 'string' || (draft && typeof draft === 'object' && !Array.isArray(draft) && !Array.isArray(draft.sections) && !Array.isArray(draft.chapters))) {
    const p = parseDraftRaw(draft);
    if (!p.ok) return { ok: false, reason: p.reason };
    value = p.value;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'invalid-shape' };
  const rawSections = Array.isArray(value.sections) ? value.sections : (Array.isArray(value.chapters) ? value.chapters : null);
  if (!rawSections || !rawSections.length) return { ok: false, reason: 'invalid-shape' };

  const sections = [];
  for (let i = 0; i < rawSections.length; i += 1) {
    const s = rawSections[i];
    if (!s || typeof s !== 'object' || Array.isArray(s)) return { ok: false, reason: 'invalid-shape' };
    const title = typeof s.title === 'string' ? s.title.trim() : '';
    if (!title) return { ok: false, reason: 'missing-title' };
    const key = typeof s.key === 'string' && s.key.trim() ? s.key.trim() : `section-${i + 1}`;
    const parasRaw = Array.isArray(s.paragraphs) ? s.paragraphs : [];
    const paragraphs = [];
    for (const p of parasRaw) {
      if (typeof p !== 'string') return { ok: false, reason: 'invalid-shape' };
      const t = p.trim();
      if (t) paragraphs.push(t);
    }
    sections.push({ key, title, paragraphs });
  }

  // 数字校验
  const allowed = allowedNumberSet(stats || {});
  const missing = [];
  const seenMissing = new Set();
  let checked = 0;
  for (const s of sections) {
    const texts = [s.title, ...s.paragraphs];
    for (const t of texts) {
      // `4.5:1` 这样的比值视为一个数 4.5（忽略 :1 后缀），避免要求汇总里必须出现 1
      const prepared = t.replace(/(\d+(?:\.\d+)?)\s*:\s*1\b/g, '$1');
      for (const m of prepared.matchAll(NUM_RE)) {
        const rawNum = m[0];
        const key = fmtNum(Number(rawNum));
        checked += 1;
        if (!allowed.has(key)) {
          const label = rawNum.includes('.') ? rawNum : key;
          if (!seenMissing.has(label)) {
            seenMissing.add(label);
            missing.push(label);
          }
        }
      }
    }
  }
  if (missing.length) {
    return { ok: false, reason: 'number-not-in-stats', missing, sections, numbersChecked: checked };
  }
  return { ok: true, sections, numbersChecked: checked };
}

/**
 * 执行规范正文 AI 归纳。失败/校验不过不抛：aiStatus:'template'，由调用方回退模板。
 * @returns {Promise<{draft:null|{sections:Array,draftMethod:'ai'}, sections:null|Array, aiMeta:object, aiStatus:'ai'|'template', reason?:string}>}
 */
export async function runSpecDraftAi({
  stats,
  tokens,
  skeleton,
  sections: skeletonIn,
  ask,
  cfg,
  promptPath,
  jobId,
  isCanceled,
  options,
} = {}) {
  const taskCfg = AI_TASKS.specDraft;
  const prompt = promptPath || promptPathFor('specDraft');
  const model = modelNameOf(cfg);
  const promptVersion = readPromptVersion(prompt, taskCfg.promptVersion);
  const aiOpts = normalizeAiOptions(options);
  const statsSource = stats || tokens || {};
  const skel = Array.isArray(skeleton) ? skeleton : (Array.isArray(skeletonIn) ? skeletonIn : []);
  const meta = {
    model,
    promptVersion,
    calls: 0,
    verified: 0,
    dropped: 0,
    reason: null,
  };
  const base = path.basename(String(prompt || ''));
  if (!ALLOWED_PROMPT_BASENAMES.has(base)) {
    meta.reason = `提示词不在白名单内：${base || '(空)'}`;
    return { draft: null, sections: null, aiMeta: meta, aiStatus: 'template', reason: meta.reason };
  }
  if (!skel.length) {
    meta.reason = 'missing-skeleton';
    return { draft: null, sections: null, aiMeta: meta, aiStatus: 'template', reason: meta.reason };
  }

  const maxCalls = Math.min(aiOpts.maxDraftCalls, taskCfg.maxCalls);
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
    return { draft: null, sections: null, aiMeta: meta, aiStatus: 'template', reason: meta.reason };
  }

  const payload = {
    stats: statsSource,
    skeleton: skel.map((s) => (s && typeof s === 'object' ? { key: String(s.key ?? ''), title: String(s.title ?? '') } : s)),
  };
  let lastReason = null;
  for (let attempt = 0; attempt < maxCalls; attempt += 1) {
    if (isCanceledNow(isCanceled)) {
      lastReason = '已取消';
      break;
    }
    if (client.calls >= maxCalls) {
      meta.truncated = true;
      break;
    }
    let raw;
    try {
      const res = await client.call(payload, `${taskCfg.label}（第 ${attempt + 1} 次）`);
      if (res && res.skipped) {
        meta.truncated = true;
        break;
      }
      raw = res;
    } catch (err) {
      lastReason = isCanceledNow(isCanceled) || (err && err.code === 'E_CANCELED') ? '已取消' : errorMessage(err);
      break;
    }
    const checked = verifyDraft(raw, statsSource);
    if (checked.ok) {
      meta.calls = client.calls;
      meta.verified = 1;
      const draft = { sections: checked.sections, draftMethod: 'ai' };
      return { draft, sections: draft.sections, aiMeta: meta, aiStatus: 'ai' };
    }
    meta.dropped += 1;
    lastReason = checked.reason || 'invalid';
  }
  meta.calls = client.calls;
  meta.reason = lastReason || 'draft-failed';
  return { draft: null, sections: null, aiMeta: meta, aiStatus: 'template', reason: meta.reason };
}

export default { verifyDraft, runSpecDraftAi, collectNumbers, allowedNumberSet };

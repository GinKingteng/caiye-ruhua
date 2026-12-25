/**
 * ai-enhance.mjs — AI 增强（ARH 第二意见）确定性编排器。
 *
 * 流程：模型可用检查 → 基线转换 → 分诊 → 规划（JSON）→ 受控 ARH 改写 →
 *       本地转换 → 确定性门禁 → 结构化反馈重试 → 接受候选 或 回退基线。
 *
 * 约定：所有模型调用、转换调用都由外部注入，便于单测；模型不直接碰产物目录，
 * 只有 runner 返回的最终结果（候选或基线）会交给 worker 发布。
 */
import {
  AI_SCHEMA_VERSION, AI_MAX_ROUNDS, summarizeConversion, triageSource, buildPageDigest,
  cleanArhHtml, validateArhHtml, evaluateGate, buildFeedback, htmlToText,
} from './ai-rules.mjs';

const MAX_SOURCE_CHARS = 140000;

const PLAN_SYSTEM = `你是「裁页入画」的 AI 转换规划器。你只会收到页面画像、基线转换指标与问题清单，**不能看到原始渲染**，所以必须保守。
任务：判断这个页面是否适合做「ARH 整页改写」（把页面重写为干净、语义化、可直接被本地转换器转成 Axure 的 HTML）。
只输出一个 JSON 对象，不要 markdown、不要解释文字、不要代码块围栏。JSON 结构：
{
  "action": "arh" | "keep_baseline" | "defer_risk",
  "reason": "一句话中文理由",
  "issues": ["要解决的具体问题，引用基线证据"],
  "constraints": ["改写时必须守住的约束，例如保留某些文字/数字/原生表格"],
  "acceptance": ["可验证的验收标准"]
}
决策规则：
- 基线已有审计失败或转换告警，且页面是静态/展示页 → action="arh"；
- 基线零失败零告警/无可见问题 → action="keep_baseline"（不要为了 AI 而 AI）；
- 页面明显是重交互/动态应用但被送进来 → action="defer_risk"；
- 严禁建议引入脚本、后端请求或外部资源；建议优先用语义化 HTML/CSS 和无脚本交互（details/summary、aria-controls+hidden、表格保持原生）。
交互不变量：sourceProfile.interactionDemand 列出源页面中可被本地转换器识别的声明式交互（details / aria tab / dialog 触发器）。若这些计数>0，改写计划必须明确要求全部保留这些交互（不得改成图片、不得只留静态外观、不得用脚本模拟），否则门禁会判退步。`;

const ARH_SYSTEM = `你是资深前端工程师 + 原型改造师，负责把网页重写为「Axure-ready HTML」（ARH），交给本地确定性转换器生成可编辑的 Axure 原型。
硬性规则：
1. 只输出完整、自包含的单文件 HTML（<!doctype html> 到 </html>）；不要 markdown 代码块，不要解释。
2. 禁止 <script>、on* 内联事件、javascript: URL、外部请求；不引用外部图片/字体（可用内联 CSS 渐变/纯色/简单 SVG 或原有字符样式）。
3. 视觉与内容保真优先：保留原文可见的所有文字与数字（一个都不能少）；不要擅自改业务数据。
4. 布局只用标准 CSS（flex/grid、固定 px 宽度与高度都可；整体宽度按原页面 1200–1440px 设计），避免 position:fixed/sticky、负 z-index、滚动条内隐藏内容、overflow:hidden 裁剪长文本、max-height 折叠关键内容。
5. 文字排版防重叠：不要把行内强调（span）做成带背景/内边距/边框的行内块嵌进段落；需要强调就用颜色/字重或把整段拆成独立块。避免绝对定位排文字，改用正常文档流。
6. 表格：真实数据表必须用原生 <table>，每个数据行用独立 <tr>，不要在单元格内放 button/a/input/select/textarea/summary（否则转换器无法保留原生重复器）；操作列可以用纯文本标签（span/div）或放到表格之外的工具栏。
7. 交互仅限声明式：可用 <details><summary>、带 aria-controls="panel-id" aria-expanded="true|false" 的按钮组 + 对应 hidden 面板（至少两个触发控件可识别为页签组），弹窗用 <button aria-haspopup="dialog" aria-controls="dlg"> + <div id="dlg" role="dialog" aria-modal="true" hidden>内容 + 关闭按钮（按钮文字含「关闭」或「知道了」或「完成」）。不要发明原页面没有的功能。
8. 输出长度尽量精炼但保持页面完整；不要省略数据行。
交互硬约束：sourceProfile.interactionDemand 中的 details / aria tab / dialog 数量必须至少原样保留。请继续使用原生 <details><summary>、带 aria-controls="id" aria-expanded="true|false" 的按钮+对应 id 面板、以及 aria-haspopup="dialog" 触发按钮+role="dialog" 弹窗（与 data-close/文本「关闭/取消」关闭按钮）；不得删除或改成脚本/纯装饰。表格内不要放表单控件（保原生表格），改用纯文本标签或表格外的触发。`;

function stripFences(s) {
  let t = String(s || '').trim();
  const fence = t.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  return t;
}

export function parseJsonLoose(text) {
  const t = stripFences(text);
  try { return JSON.parse(t); } catch { /* try slice */ }
  const i = t.indexOf('{');
  const j = t.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try { return JSON.parse(t.slice(i, j + 1)); } catch { return null; }
  }
  return null;
}

/** 默认模型可用性检查（server 可注入自己的 activeModel 版本）。 */
function defaultHasModel(cfg, modelId) {
  const list = Array.isArray(cfg && cfg.models) ? cfg.models : [];
  const ok = (m) => !!(m && m.base && m.key && m.model);
  const chosen = modelId ? list.find(m => m.id === modelId) : null;
  if (chosen) return ok(chosen);
  if (list.some(ok)) return true;
  return !!(cfg && cfg.apiBase && cfg.apiKey && cfg.model);
}

export function createAiEnhancer(deps) {
  const convert = deps.convert;
  const callAI = deps.callAI;
  const loadConfig = deps.loadConfig;
  const hasModel = deps.hasModel || defaultHasModel;
  const logger = deps.logger || (() => {});
  if (!convert || !callAI || !loadConfig) throw new Error('createAiEnhancer requires convert/callAI/loadConfig');

  return async function enhance(input) {
    const { htmlBuf, name = 'page.html', rpVersion = 11, job, task, version, artifact } = input || {};
    const options = (input && input.options) || {};
    const hooks = (input && input.hooks) || {};
    const modelId = String(options.modelId || '');
    const maxRounds = Math.max(1, Math.min(5, Number(options.maxRounds) || AI_MAX_ROUNDS));
    const htmlText = Buffer.isBuffer(htmlBuf) ? htmlBuf.toString('utf8') : String(htmlBuf || '');
    const t0 = Date.now();
    const check = () => { if (typeof hooks.check === 'function') hooks.check(); };
    const prog = (stage, completed, total, label) => {
      if (typeof hooks.progress === 'function') { try { hooks.progress({ stage, completed, total, label }); } catch { /* 进度失败不影响转换 */ } }
    };
    const aiMeta = {
      schemaVersion: AI_SCHEMA_VERSION, mode: 'arh', status: 'fallback',
      modelId, maxRounds, rounds: [], startedAt: new Date().toISOString(),
    };
    const finish = (res, status, reason, extra = {}) => {
      const meta = { ...aiMeta, ...extra, status, reason, elapsedMs: Date.now() - t0, finishedAt: new Date().toISOString() };
      const prevOpts = (artifact && artifact.options) || {};
      return {
        ...res,
        artifactPatch: {
          options: { ...prevOpts, ai: meta },
          label: 'AI 增强',
        },
        elapsedMs: Date.now() - t0,
      };
    };

    // 0) 模型先检查：没配置就直接报错给用户看，不去做无意义的基线转换
    let cfg = null;
    try { cfg = loadConfig() || {}; } catch { cfg = {}; }
    if (!hasModel(cfg, modelId)) {
      const err = new Error('还没有配置可用的大模型。请先到「设置 → 模型」添加并启用一个模型，再使用「AI 增强」。');
      err.code = 'E_NO_MODEL';
      throw err;
    }

    // 1) 基线转换（本地、不调模型）
    check();
    prog('ai_base', 1, 4 + maxRounds * 2, '先生成本地基线…');
    const baseRes = await convert({ htmlBuf, name, rpVersion, job, task, version, artifact });
    if (!baseRes || !baseRes.ok || !baseRes.rpPath) throw new Error('本地基线转换失败，无法进行 AI 增强');
    const baseSum = summarizeConversion(baseRes, htmlText, htmlText);
    const baseDigest = buildPageDigest(htmlText, baseSum);

    // 2) 确定性分诊：动态页/低捕获陷阱不整页重写
    const tri = triageSource(htmlText, { metrics: baseSum.metrics });
    if (!tri.eligible) {
      return finish(baseRes, tri.code === 'defer_dynamic' ? 'deferred_dynamic' : 'deferred_low_capture',
        tri.reason, { triage: tri, baseline: baseSum });
    }

    // 3) 规划：结构化 JSON（保守，无问题时 keep_baseline）
    let plan = null;
    try {
      check();
      prog('ai_plan', 2, 4 + maxRounds * 2, 'AI 正在分析页面与基线问题…');
      const planInput = {
        fileName: name, rpVersionRequested: rpVersion,
        baseline: baseDigest.baseline,
        sourceProfile: baseDigest.profile,
        visibleTextSample: baseDigest.visibleTextSample,
        options: { maxRounds, note: '改写后只能靠语义化HTML/CSS与无脚本交互；数字/文本不能丢；表格保持原生且单元格不放交互控件。' },
      };
      const planRaw = await callAI(cfg, [
        { role: 'system', content: PLAN_SYSTEM },
        { role: 'user', content: JSON.stringify(planInput) },
      ], { modelId, jobId: job && job.id, temperature: 0.1, maxTokens: 1800, timeoutMs: 120000, noJson: true });
      const parsed = parseJsonLoose(planRaw);
      if (!parsed || typeof parsed !== 'object' || !parsed.action) {
        return finish(baseRes, 'fallback_error', 'AI 规划结果格式无效，已回退基线。', { baseline: baseSum });
      }
      plan = {
        action: String(parsed.action).toLowerCase(),
        reason: String(parsed.reason || '').slice(0, 500),
        issues: Array.isArray(parsed.issues) ? parsed.issues.slice(0, 12).map(x => String(x).slice(0, 300)) : [],
        constraints: Array.isArray(parsed.constraints) ? parsed.constraints.slice(0, 12).map(x => String(x).slice(0, 300)) : [],
        acceptance: Array.isArray(parsed.acceptance) ? parsed.acceptance.slice(0, 10).map(x => String(x).slice(0, 300)) : [],
      };
      if (plan.action !== 'arh') {
        const status = plan.action === 'keep_baseline' ? 'keep_baseline' : 'deferred_risk';
        return finish(baseRes, status, plan.reason || (status === 'keep_baseline' ? '基线已达标，无需改写。' : '规划器判断页面风险较高，保留基线。'), { plan, baseline: baseSum, triage: tri });
      }
    } catch (e) {
      if (e && (e.code === 'E_CANCELED' || e.code === 'E_TASK_CANCELED')) throw e;
      logger('[ai-enhance] plan failed:', e && e.message);
      return finish(baseRes, 'fallback_error', `AI 规划调用失败，已回退基线：${(e && e.message) || e}`, { baseline: baseSum, triage: tri });
    }

    // 4) 改写-转换-验证 循环
    const sourceForPrompt = htmlText.length > MAX_SOURCE_CHARS
      ? htmlText.slice(0, MAX_SOURCE_CHARS) + '\n<!-- 原始 HTML 过长已截断；请只改写以上内容，不要编造 -->'
      : htmlText;
    let best = null;
    let prevHtml = null;
    let prevGate = null;
    for (let round = 1; round <= maxRounds; round++) {
      check();
      const baseProgress = 2 + (round - 1) * 2;
      prog('ai_rewrite', baseProgress, 4 + maxRounds * 2, `AI 改写第 ${round}/${maxRounds} 轮…`);
      let raw = '';
      try {
        const messages = round === 1
          ? [
            { role: 'system', content: ARH_SYSTEM },
            { role: 'user', content: `【改写计划】\n${JSON.stringify(plan, null, 2)}\n\n【基线已知问题（必须解决）】\n${JSON.stringify(baseDigest.baseline, null, 2)}\n\n【原始 HTML】\n${sourceForPrompt}` },
          ]
          : [
            { role: 'system', content: ARH_SYSTEM },
            { role: 'user', content: `【改写计划】\n${JSON.stringify(plan, null, 2)}\n\n【上一轮候选 HTML（在此基础上修复，不要推倒重来）】\n${prevHtml.slice(0, MAX_SOURCE_CHARS)}\n\n【验证反馈】\n${buildFeedback(baseSum, best ? best.sum : summarizeConversion(baseRes, htmlText, htmlText), prevGate, round - 1)}\n\n【修复要求】只修复反馈列出的问题；保持所有数字、纯文本、原生表格；不要脚本。只输出完整 HTML。` },
          ];
        raw = await callAI(cfg, messages, { modelId, jobId: job && job.id, temperature: 0.1, maxTokens: 16000, timeoutMs: 240000, noJson: true });
      } catch (e) {
        if (e && (e.code === 'E_CANCELED' || e.code === 'E_TASK_CANCELED')) throw e;
        logger('[ai-enhance] rewrite failed:', e && e.message);
        aiMeta.rounds.push({ round, gate: { pass: false, issues: [`模型调用失败：${(e && e.message) || e}`] } });
        if (round === 1) return finish(baseRes, 'fallback_error', `AI 改写调用失败，已回退基线：${(e && e.message) || e}`, { plan, baseline: baseSum, rounds: aiMeta.rounds });
        break;
      }
      const arhHtml = cleanArhHtml(raw);
      const v = validateArhHtml(arhHtml);
      if (!v.ok) {
        const gate = { pass: false, improved: false, regression: false, issues: v.issues };
        prevGate = gate; prevHtml = prevHtml || sourceForPrompt;
        aiMeta.rounds.push({ round, gate, htmlChars: arhHtml.length });
        prog('ai_validate', baseProgress + 1, 4 + maxRounds * 2, `第 ${round} 轮：AI 返回内容不合法，继续修复…`);
        continue;
      }
      check();
      prog('ai_convert', baseProgress + 1, 4 + maxRounds * 2, `第 ${round} 轮：本地转换并验证…`);
      let candRes = null;
      let candSum = null;
      let gate = null;
      try {
        candRes = await convert({ htmlBuf: Buffer.from(arhHtml, 'utf8'), name: `${String(name).replace(/\.html?$/i, '')}.ai-r${round}.html`, rpVersion, job, task, version, artifact });
        candSum = summarizeConversion(candRes, arhHtml, htmlText);
        gate = evaluateGate(baseSum, candSum);
      } catch (e) {
        if (e && (e.code === 'E_CANCELED' || e.code === 'E_TASK_CANCELED')) throw e;
        gate = { pass: false, improved: false, regression: false, issues: [`候选转换失败：${(e && e.message) || e}`] };
        aiMeta.rounds.push({ round, gate, htmlChars: arhHtml.length });
        prevGate = gate; prevHtml = arhHtml;
        continue;
      }
      const rec = {
        round, gate, htmlChars: arhHtml.length,
        score: candSum.score, baselineScore: baseSum.score,
        metrics: candSum.metrics, data: candSum.data, rpBytes: candSum.rpBytes, rpVersionUsed: candSum.rpVersionUsed,
        issues: candSum.failures.slice(0, 6).map(f => ({ gate: f.gate, detail: (f.detail || f.text || '').slice(0, 160) })),
      };
      aiMeta.rounds.push(rec);
      if (!best || candSum.score < best.sum.score) best = { res: candRes, sum: candSum, html: arhHtml, round, gate };
      if (gate.pass) break;
      prevHtml = arhHtml;
      prevGate = gate;
    }

    const candidateAccepted = !!(best && best.gate && best.gate.pass);
    if (candidateAccepted) {
      return finish(best.res, 'accepted',
        `AI 改写第 ${best.round} 轮通过门禁，已采用候选（基线分 ${baseSum.score} → 候选分 ${best.sum.score}）。`,
        { plan, baseline: baseSum, triage: tri, bestRound: best.round, rounds: aiMeta.rounds });
    }
    const lastIssues = aiMeta.rounds.length ? (aiMeta.rounds[aiMeta.rounds.length - 1].gate.issues || []).slice(0, 2).join('；') : '';
    return finish(baseRes, 'baseline_fallback',
      `AI 改写在 ${maxRounds} 轮内未通过确定性门禁，已回退基线${lastIssues ? `（原因：${lastIssues}）` : ''}。`,
      { plan, baseline: baseSum, triage: tri, bestRound: best ? best.round : null, bestScore: best ? best.sum.score : null, rounds: aiMeta.rounds });
  };
}

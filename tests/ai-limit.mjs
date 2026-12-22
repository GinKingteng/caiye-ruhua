#!/usr/bin/env node
/* AI 生成能力极限测试
 * ─────────────────────────────────────────────────────────────
 * 目的：量出「模型 + 客户端流水线」能稳定生成多大页面，而不是量本地转换能处理多大的 HTML。
 * 做法：逐级加码 prompt（页数 / 每页区块 / 表格行数 / 图表数），每条需求对三种策略各跑一次：
 *       单次生成（single）→ 分块 HTML（chunked）→ 规格渲染（spec）。
 * 记录：模型调用次数、总耗时、token（接口返回 usage 才有）、页数/区块/最大表格行、
 *       成功与否、失败模式、是否发生了回退（tried）。
 *
 * 用法：
 *   PORT=7837 PROTO_OUT=/tmp/aic2-out node server.mjs &
 *   node tests/ai-limit.mjs --port 7837 --out /tmp/ai-limit.json [--only pages] [--no-convert]
 *
 * 注意：脚本只调 /api/generate 的 stage=html，不触发本地转换（转换验收由 --convert 单独做，
 * 默认关，避免 30 多轮截图把时间全花在 Axure 编译上）。
 */
import { writeFileSync } from 'node:fs';

const ARGS = process.argv.slice(2);
const arg = (name, def) => {
  const i = ARGS.indexOf('--' + name);
  return i >= 0 && ARGS[i + 1] && !ARGS[i + 1].startsWith('--') ? ARGS[i + 1] : def;
};
const PORT = Number(arg('port', process.env.PORT || 7837));
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = arg('out', '/tmp/ai-limit.json');
const ONLY = arg('only', '');
const CONVERT = ARGS.includes('--convert');

/* 基准需求模板：每个维度只改一个数，其他保持不变，才能看出是谁先撑不住 */
function makePrompt({ pages, sections, rows, charts }) {
  const parts = [`做一个 ${pages} 页的后台管理系统`];
  parts.push(`每页 ${sections} 个内容区块`);
  if (sections >= 2) parts.push('左侧菜单 + 顶部栏');
  if (sections >= 3) parts.push('筛选表单');
  if (sections >= 4) parts.push(`订单表格 ${rows} 行`);
  if (sections >= 5) parts.push(`${charts} 个图表（折线/柱状）`);
  parts.push('表单 + 新建弹窗');
  parts.push('页面之间可以切换');
  parts.push('要像真实上线的系统，数据要真实');
  return parts.join('，') + '。';
}

/* 梯度定义：每个梯度只动一个维度 */
const STEPS = [
  { group: 'pages', label: '页数 1', cfg: { pages: 1, sections: 3, rows: 30, charts: 2 } },
  { group: 'pages', label: '页数 3', cfg: { pages: 3, sections: 3, rows: 30, charts: 2 } },
  { group: 'pages', label: '页数 5', cfg: { pages: 5, sections: 3, rows: 30, charts: 2 } },
  { group: 'pages', label: '页数 8', cfg: { pages: 8, sections: 3, rows: 30, charts: 2 } },
  { group: 'sections', label: '区块 2', cfg: { pages: 1, sections: 2, rows: 30, charts: 1 } },
  { group: 'sections', label: '区块 3', cfg: { pages: 1, sections: 3, rows: 30, charts: 1 } },
  { group: 'sections', label: '区块 5', cfg: { pages: 1, sections: 5, rows: 30, charts: 2 } },
  { group: 'sections', label: '区块 8', cfg: { pages: 1, sections: 8, rows: 30, charts: 2 } },
  { group: 'rows', label: '表格 10 行', cfg: { pages: 1, sections: 4, rows: 10, charts: 1 } },
  { group: 'rows', label: '表格 30 行', cfg: { pages: 1, sections: 4, rows: 30, charts: 1 } },
  { group: 'rows', label: '表格 60 行', cfg: { pages: 1, sections: 4, rows: 60, charts: 1 } },
  { group: 'charts', label: '图表 1', cfg: { pages: 1, sections: 4, rows: 30, charts: 1 } },
  { group: 'charts', label: '图表 3', cfg: { pages: 1, sections: 6, rows: 30, charts: 3 } },
];
const STRATEGIES = ['single', 'chunked', 'spec'];
const TARGETS = STEPS.filter(s => !ONLY || s.group === ONLY);

async function gen(step, strategy) {
  const jobId = 'lim-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const prompt = makePrompt(step.cfg);
  const t0 = Date.now();
  let r;
  try {
    const resp = await fetch(BASE + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage: 'html', prompt, jobId, rpVersion: 11, aiMode: strategy }),
      signal: AbortSignal.timeout(600000),
    });
    r = await resp.json();
  } catch (e) {
    return { ...row(step, strategy, prompt), ok: false, ms: Date.now() - t0, error: '请求失败：' + ((e && e.message) || e) };
  }
  const stats = r.stats || {};
  const mode = r.mode || (r.ok ? 'unknown' : '-');
  const rec = {
    ...row(step, strategy, prompt),
    ok: !!r.ok,
    mode,
    fellBack: Array.isArray(r.tried) && r.tried.length > 0,
    tried: r.tried || [],
    elapsedMs: Date.now() - t0,
    statsMs: stats.ms,
    calls: (stats.usage && stats.usage.calls) || null,
    tokens: stats.usage ? { prompt: stats.usage.prompt, completion: stats.usage.completion, total: stats.usage.total } : null,
    pages: stats.pages ?? null,
    blocks: stats.blocks ?? null,
    maxTableRows: stats.maxTableRows ?? null,
    lines: stats.lines ?? null,
    chars: stats.chars ?? null,
    warnings: r.warnings || [],
    repaired: r.repaired || 0,
    error: r.ok ? null : r.error || '未知错误',
    htmlName: r.htmlName || null,
  };
  // 转换验收（可选）：只验「能转成 v11 且编译通过」，不在这里测视觉
  if (CONVERT && r.ok && r.htmlName) {
    try {
      const html = await (await fetch(BASE + '/api/html?name=' + encodeURIComponent(r.htmlName))).text();
      const t1 = Date.now();
      const c = await (await fetch(BASE + '/api/import-html', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ html, name: 'lim', rpVersion: 11 }),
        signal: AbortSignal.timeout(300000),
      })).json();
      rec.convert = { ok: !!c.ok, ms: Date.now() - t1, pages: c.source && c.source.pages, nodes: c.source && c.source.nodes, rpPath: c.rpPath, error: c.ok ? null : c.error };
    } catch (e) {
      rec.convert = { ok: false, error: (e && e.message) || String(e) };
    }
  }
  return rec;
}
function row(step, strategy, prompt) {
  return { group: step.group, label: step.label, strategy, prompt };
}

const results = [];
for (const step of TARGETS) {
  for (const strategy of STRATEGIES) {
    process.stdout.write(`  ${step.label.padEnd(10)} ${strategy.padEnd(8)} `);
    const rec = await gen(step, strategy);
    results.push(rec);
    console.log(rec.ok
      ? `ok  mode=${rec.mode} pages=${rec.pages} blocks=${rec.blocks} rows=${rec.maxTableRows} tokens=${rec.tokens ? rec.tokens.total : '?'} calls=${rec.calls} ${(rec.elapsedMs / 1000).toFixed(1)}s${rec.fellBack ? ' [回退:' + rec.mode + ']' : ''}`
      : `FAIL ${(rec.error || '').slice(0, 60)} ${(rec.elapsedMs / 1000).toFixed(1)}s`);
  }
}

const summ = (list) => {
  const ok = list.filter(x => x.ok);
  const by = (k) => list.reduce((a, x) => ({ ...a, [x[k]]: (a[x[k]] || 0) + 1 }), {});
  return {
    total: list.length,
    ok: ok.length,
    fail: list.length - ok.length,
    rate: list.length ? +(ok.length / list.length * 100).toFixed(1) : 0,
    totalTokens: ok.reduce((a, x) => a + ((x.tokens && x.tokens.total) || 0), 0),
    totalCalls: ok.reduce((a, x) => a + (x.calls || 0), 0),
    byMode: by('mode'),
    fellBack: list.filter(x => x.fellBack).length,
  };
};
const perStrategy = Object.fromEntries(STRATEGIES.map(s => [s, summ(results.filter(r => r.strategy === s))]));
const perGroup = Object.fromEntries([...new Set(results.map(r => r.group))].map(g => [g, summ(results.filter(r => r.group === g))]));
const payload = { at: new Date().toISOString(), port: PORT, convert: CONVERT, results, perStrategy, perGroup };
writeFileSync(OUT, JSON.stringify(payload, null, 2), 'utf8');
console.log('\n  策略汇总 ' + JSON.stringify(perStrategy));
console.log('  维度汇总 ' + JSON.stringify(perGroup));
console.log('  已写 ' + OUT);

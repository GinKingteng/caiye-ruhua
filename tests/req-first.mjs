#!/usr/bin/env node
/* 需求优先改造验收（PORT=7838 / PROTO_OUT=/tmp/req-out）
 *
 * 覆盖：
 *  1) 复杂需求 spec 模式：需求清单逐条覆盖 100%、页数=需求、</html> 收尾、Axure 11 编译通过
 *  2) 复杂需求 chunked 模式（对照，aiSpecMode=false）：清单与覆盖率仍产出
 *  3) 规格失败回退（PROTO_FORCE_SPEC_FAIL=1 的服务实例）：跑到分块，需求清单不丢
 *  4) 关闭需求优先（aiReqFirst=false）的对照：没有清单/覆盖率
 *
 * 用法：node tests/req-first.mjs [--fallback]
 *   --fallback 连 7839（带 PROTO_FORCE_SPEC_FAIL=1 起的实例），只跑回退用例
 */
import http from 'node:http';

const BASE = process.env.TEST_BASE || 'http://127.0.0.1:7838';
const FALLBACK_ONLY = process.argv.includes('--fallback');

const PROMPT = [
  '做一个「运营数据中心」后台系统，共 3 页：概览、订单管理、客户管理。',
  '整体风格：深色科技风，绿色主色，左侧菜单宽 240px，顶部导航栏；紧凑密度。',
  '概览页：4 个指标卡（今日订单、成交额、新增客户、退款率）+ 3 个图表（折线趋势、柱状分布、环形占比）。',
  '订单管理页：表格 30 行数据（订单号、客户、金额、状态、下单时间），带状态筛选标签，表格按订单状态分组可折叠。',
  '客户管理页：卡片 3 列展示客户（姓名、等级、最近活跃）。',
  '点「新建订单」按钮弹出弹窗，弹窗里有表单（客户、金额、备注）和取消/确定按钮。',
  '文案要求：页面标题写「运营数据中心」，订单页表格标题写「订单明细」，客户页标题写「客户档案」。',
].join('\n');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail: detail === undefined ? '' : String(detail) });
  console.log((ok ? '  ✔ ' : '  ✘ ') + name + (detail ? '  — ' + String(detail).slice(0, 800) : ''));
}

function post(path, body, timeoutMs = 900000) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const u = new URL(path, BASE);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, json: JSON.parse(text), text }); }
        catch { resolve({ status: res.statusCode, json: null, text }); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时（' + timeoutMs + 'ms）')));
    req.on('error', reject);
    req.write(data); req.end();
  });
}

function get(path, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const u = new URL(path, BASE);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET' }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end();
  });
}

const count = (s, re) => (String(s).match(re) || []).length;

async function runSpecCase() {
  console.log('\n== 用例 1：复杂需求 → 规格模式（Axure 11）==');
  const t0 = Date.now();
  const r = await post('/api/generate', { prompt: PROMPT, rpVersion: 11, jobId: 'req-spec' });
  const d = r.json || {};
  console.log('  模式=' + d.mode + ' 耗时=' + Math.round((Date.now() - t0) / 1000) + 's ok=' + d.ok);
  if (d.warnings && d.warnings.length) console.log('  warnings: ' + JSON.stringify(d.warnings).slice(0, 1500));

  check('接口 ok', d.ok === true, d.error || r.status);
  check('走规格渲染', d.mode === 'spec', d.mode);
  check('有需求清单', !!(d.req && d.req.items && d.req.items.length), d.req ? d.req.items.length + ' 条' : '无');
  const cov = d.coverage || {};
  check('覆盖率 100%', cov.ok === true && cov.ratio === 100, cov.ratio + '%（' + cov.covered + '/' + cov.total + '）');
  if (cov.missing && cov.missing.length) console.log('  未覆盖：' + JSON.stringify(cov.missing.map(m => m.id + ' ' + m.text + ' ← ' + m.where)).slice(0, 1200));
  check('页数 ≥ 3', (d.stats && d.stats.pages || 0) >= 3, d.stats && d.stats.pages);
  check('Axure 11 编译通过', !!(d.verify && d.verify.ok && d.verify.accepted), JSON.stringify(d.verify || null).slice(0, 300));

  const htmlName = d.htmlName;
  if (htmlName) {
    const h = await get('/api/html?name=' + encodeURIComponent(htmlName));
    const html = h.text || '';
    check('HTML 有 </html> 收尾', /<\/html>\s*$/i.test(html.trim()), html.slice(-40));
    check('页数（proto-page）= 需求 3 页', count(html, /class="proto-page/g) >= 3, count(html, /class="proto-page/g));
    check('文案「运营数据中心」在页面', html.includes('运营数据中心'));
    check('文案「订单明细」在页面', html.includes('订单明细'));
    check('文案「客户档案」在页面', html.includes('客户档案'));
    check('表格 30 行', count(html, /<tr[ >]/g) >= 30, count(html, /<tr[ >]/g) + ' 个 tr');
    check('深色主题生效', /#0F1720|#0B1219|#17222D/i.test(html), '');
    check('侧栏 240px', /240px/.test(html), '');
    check('有弹窗结构', /proto-modal|dialog/i.test(html), '');
    check('有折叠交互脚本', /collapse|折叠/i.test(html), '');
  } else {
    check('有 HTML 产物', false, '没有 htmlName');
  }
  return d;
}

async function runChunkedCase() {
  console.log('\n== 用例 2：同一需求 → 分块模式（对照 aiSpecMode=false）==');
  const r = await post('/api/generate', { prompt: PROMPT, rpVersion: 11, jobId: 'req-chunk', aiSpecMode: false, stage: 'html' });
  const d = r.json || {};
  console.log('  模式=' + d.mode + ' ok=' + d.ok);
  check('接口 ok', d.ok === true, d.error || r.status);
  check('走分块模式', d.mode === 'chunked', d.mode);
  check('分块模式仍产出需求清单', !!(d.req && d.req.items && d.req.items.length), d.req ? d.req.items.length + ' 条' : '无');
  check('分块模式有覆盖率报告', !!d.coverage, d.coverage ? d.coverage.ratio + '%（' + d.coverage.covered + '/' + d.coverage.total + '）' : '无');
}

async function runFallbackCase() {
  console.log('\n== 用例 3：规格失败回退（PROTO_FORCE_SPEC_FAIL=1 实例）==');
  const r = await post('/api/generate', { prompt: PROMPT, rpVersion: 11, jobId: 'req-fb', stage: 'html' });
  const d = r.json || {};
  console.log('  模式=' + d.mode + ' ok=' + d.ok + ' tried=' + JSON.stringify(d.tried || []).slice(0, 400));
  check('接口 ok', d.ok === true, d.error || r.status);
  check('回退到分块（不是单次）', d.mode === 'chunked', d.mode);
  check('回退后需求清单没丢', !!(d.req && d.req.items && d.req.items.length), d.req ? d.req.items.length + ' 条' : '无');
  check('回退后有覆盖率', !!d.coverage, d.coverage ? d.coverage.ratio + '%' : '无');
}

async function runNoReqCase() {
  console.log('\n== 用例 4：关闭需求优先（aiReqFirst=false，对照）==');
  const r = await post('/api/generate', { prompt: PROMPT, rpVersion: 11, jobId: 'req-off', aiReqFirst: false, stage: 'html' });
  const d = r.json || {};
  console.log('  模式=' + d.mode + ' ok=' + d.ok);
  check('接口 ok', d.ok === true, d.error || r.status);
  check('关闭后没有需求清单', !(d.req && d.req.items && d.req.items.length), d.req ? d.req.items.length + ' 条（不该有）' : '无');
  check('关闭后没有覆盖率', !d.coverage, d.coverage ? '有（不该有）' : '无');
}

const main = async () => {
  console.log('BASE=' + BASE + (FALLBACK_ONLY ? '（只跑回退用例）' : ''));
  try {
    if (FALLBACK_ONLY) {
      await runFallbackCase();
    } else {
      await runSpecCase();
      await runChunkedCase();
      await runNoReqCase();
    }
  } catch (e) {
    check('测试执行异常', false, (e && e.message) || e);
  }
  const bad = results.filter(x => !x.ok);
  console.log('\n== 汇总：' + (results.length - bad.length) + '/' + results.length + ' 通过 ==');
  for (const b of bad) console.log('  ✘ ' + b.name + (b.detail ? ' — ' + b.detail.slice(0, 300) : ''));
  process.exit(bad.length ? 1 : 0);
};
main();

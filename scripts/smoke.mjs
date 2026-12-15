#!/usr/bin/env node
// 冒烟：只测「用户一上手就会碰到」的路径。任何一项红，都不许发版。
const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:7799';
let TOKEN = '';
let COOKIE = '';
async function loadToken() {
  try {
    const r = await fetch(BASE + '/');
    const sc = await r.text();
    const m = /__CAIYE_TOKEN\s*=\s*['"]([^'"]+)['"]/.exec(sc);
    if (m) TOKEN = m[1];
    const cm = /caiye_token=([^;]+)/.exec(r.headers.get('set-cookie') || '');
    if (cm) COOKIE = 'caiye_token=' + cm[1];
  } catch {}
}
const items = [];
const ok = (n, extra) => items.push({ n, pass: true, extra });
const bad = (n, extra) => items.push({ n, pass: false, extra });

async function get(p) {
  const h = {};
  if (TOKEN) h['X-Caiye-Token'] = TOKEN;
  if (COOKIE) h['Cookie'] = COOKIE;
  const r = await fetch(BASE + p, { headers: h });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, text: t, json: j };
}
async function post(p, body) {
  const h = { 'Content-Type': 'application/json' };
  if (TOKEN) h['X-Caiye-Token'] = TOKEN;
  if (COOKIE) h['Cookie'] = COOKIE;
  const r = await fetch(BASE + p, { method: 'POST', headers: h, body: JSON.stringify(body) });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, text: t, json: j };
}

await loadToken();

// 1 服务
try {
  const r = await get('/api/about');
  r.status === 200 && r.json?.version ? ok('服务在线', 'v' + r.json.version) : bad('服务在线', r.status + ' ' + r.text.slice(0, 80));
} catch (e) { bad('服务在线', e.message); }

// 2 静态资源
for (const p of ['/', '/static/app.js']) {
  const r = await get(p);
  r.status === 200 && r.text.length > 2000 ? ok('静态 ' + p, r.text.length + ' B') : bad('静态 ' + p, r.status);
}

// 3 转换：三种典型页面
const SAMPLES = {
  '简单表格': '<html><body style="font:14px sans-serif;padding:20px"><h1>订单</h1><table border="0" style="width:100%;border-collapse:collapse"><tr><th style="background:#f1f3f6;padding:8px;text-align:left">编号</th><th style="background:#f1f3f6;padding:8px;text-align:left">客户</th></tr><tr><td style="padding:8px;border-top:1px solid #eee">SO-001</td><td style="padding:8px;border-top:1px solid #eee">杭州青藤</td></tr></table></body></html>',
  '卡片+按钮': '<html><body style="font:14px sans-serif;padding:24px;background:#f5f6f8"><div style="background:#fff;border-radius:12px;padding:20px;box-shadow:0 1px 3px rgba(0,0,0,.06)"><b>项目进度</b><div style="height:6px;background:#eef;border-radius:3px;margin-top:12px"><i style="display:block;width:60%;height:6px;background:#2563eb;border-radius:3px"></i></div><button style="margin-top:14px;background:#2563eb;color:#fff;border:0;border-radius:8px;padding:8px 16px">查看详情</button></div></body></html>',
  '深色侧边栏': '<html><body style="margin:0;font:14px sans-serif;display:flex"><div style="width:200px;height:400px;background:linear-gradient(180deg,#111c2e,#0d1626);color:#fff;padding:16px"><div style="margin-bottom:14px">工作台</div><div style="margin-bottom:14px">设备列表</div></div><div style="flex:1;padding:20px"><h2 style="margin:0">概览</h2><p style="color:#667">今日新增 128 条</p></div></body></html>',
};
for (const [label, html] of Object.entries(SAMPLES)) {
  try {
    const r = await post('/api/import-html', { html, name: 'smoke-' + label + '.html' });
    if (!r.json?.ok) { bad('转换 ' + label, (r.json?.error || r.text).slice(0, 120)); continue; }
    const src = r.json.source || {};
    if (!(src.nodes > 0)) { bad('转换 ' + label, '元件数 0'); continue; }
    // spec 与预览图都要在
    const chk = await get('/api/check?name=' + encodeURIComponent(r.json.htmlName || ''));
    const hasSpec = !!chk.json?.spec, hasPrev = !!chk.json?.preview;
    if (!hasSpec || !hasPrev) { bad('产物 ' + label, `spec=${hasSpec} preview=${hasPrev}`); continue; }
    // 结构树要有元件
    const tree = await get('/api/tree?name=' + encodeURIComponent(r.json.htmlName || ''));
    const els = tree.json?.frames?.[0]?.els || [];
    if (!els.length) { bad('结构 ' + label, 'els 0'); continue; }
    ok('转换 ' + label, `${src.nodes} 元件 / 树 ${els.length} / ${Math.round(r.json.elapsedMs)}ms`);
  } catch (e) { bad('转换 ' + label, e.message); }
}

// 4 错误路径不能 500
const r404 = await get('/api/check?name=____nope____');
r404.status === 200 || r404.status === 404 ? ok('不存在的产物', 'HTTP ' + r404.status) : bad('不存在的产物', 'HTTP ' + r404.status);
const rBad = await post('/api/import-html', { html: '' });
[400, 200].includes(rBad.status) ? ok('空 HTML', 'HTTP ' + rBad.status + ' ' + (rBad.json?.error || '').slice(0, 30)) : bad('空 HTML', 'HTTP ' + rBad.status);

// 5 配置读
const cfg = await get('/api/config');
cfg.status === 200 && cfg.json?.outDir ? ok('配置接口', cfg.json.outDir) : bad('配置接口', cfg.status);

// 输出
const pass = items.filter(i => i.pass).length;
for (const i of items) console.log(`  ${i.pass ? 'OK  ' : 'FAIL'} ${i.n.padEnd(18)} ${i.extra || ''}`);
console.log(`\n  ${pass} 通过 / ${items.length - pass} 失败 / 共 ${items.length} 项`);
process.exit(items.some(i => !i.pass) ? 1 : 0);

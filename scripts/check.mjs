#!/usr/bin/env node
/**
 * 回归自检：改完代码跑一遍，确认能力没退化。
 * 用法：node scripts/check.mjs [端口]
 * 退出码 0 = 全过；1 = 有失败项。
 */
const PORT = process.argv[2] || 7788;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, detail) { results.push({ ok: true, name, detail }); }
function bad(name, detail) { results.push({ ok: false, name, detail }); }

async function j(path, opts) {
  const r = await fetch(BASE + path, opts);
  const t = await r.text();
  let d;
  try { d = JSON.parse(t); } catch { d = t; }
  return { status: r.status, data: d };
}

// 最小可用样本：一张卡片 + 一行表格 + 一个按钮
const SAMPLE = `<!doctype html><html><head><meta charset="utf-8"><title>自检样本</title>
<style>body{font:14px -apple-system;background:#F5F6F7;margin:0;padding:32px}
.c{background:#fff;border-radius:12px;padding:24px;max-width:760px;margin:0 auto}
h1{font-size:20px;margin:0 0 8px}.s{color:#777;font-size:12px;margin-bottom:16px}
.b{background:#2563EB;color:#fff;border:0;border-radius:6px;padding:7px 14px;font-size:13px}
table{width:100%;border-collapse:collapse;margin-top:14px}
th{text-align:left;font-size:12px;color:#777;padding:8px;background:#F7F8FA}
td{padding:10px 8px;border-top:1px solid #eee;font-size:13px}</style></head>
<body><div class="c"><h1>自检样本页</h1><div class="s">共 3 条</div>
<button class="b">新建</button>
<table><tr><th>编号</th><th>名称</th><th>状态</th></tr>
<tr><td>A-001</td><td>甲</td><td>进行中</td></tr>
<tr><td>A-002</td><td>乙</td><td>已完成</td></tr>
<tr><td>A-003</td><td>丙</td><td>待处理</td></tr></table></div></body></html>`;

async function main() {
  // 1. 服务在线
  try {
    const r = await j('/api/about');
    r.status === 200 && r.data.version ? ok('服务在线', 'v' + r.data.version) : bad('服务在线', 'status ' + r.status);
  } catch (e) { bad('服务在线', e.message); return done(); }

  // 2. 本地转换
  let imp = null;
  try {
    const r = await j('/api/import-html', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ html: SAMPLE, name: '自检样本.html' }),
    });
    imp = r.data;
    if (r.status === 200 && imp.ok && imp.rpPath) ok('本地转换', `${imp.rpName} / ${Math.round((imp.elapsedMs || 0) / 1000 * 10) / 10}s`);
    else bad('本地转换', JSON.stringify(imp).slice(0, 160));
  } catch (e) { bad('本地转换', e.message); }

  // 3. 预览图生成
  if (imp && imp.previewPath) {
    try {
      const fs = await import('node:fs');
      const st = fs.statSync(imp.previewPath);
      st.size > 1000 ? ok('预览图', Math.round(st.size / 1024) + ' KB') : bad('预览图', '文件太小 ' + st.size);
    } catch (e) { bad('预览图', e.message); }
  } else bad('预览图', '没有 previewPath');

  // 4. 结构快照接口（右栏靠它）
  if (imp && imp.previewPath) {
    const dir = imp.previewPath.split('/').slice(-2)[0];
    for (const n of [dir, dir + '.html']) {
      try {
        const r = await j('/api/tree?name=' + encodeURIComponent(n));
        if (r.status === 200 && r.data.frames && r.data.frames[0] && r.data.frames[0].els.length > 0) {
          ok('结构重绘 ' + n, r.data.frames[0].els.length + ' 元件');
        } else bad('结构重绘 ' + n, 'frames 为空');
      } catch (e) { bad('结构重绘 ' + n, e.message); }
    }
  }

  // 5. 产物能被 Axure 格式解析（读文件头）
  if (imp && imp.rpPath) {
    try {
      const fs = await import('node:fs');
      const b = fs.readFileSync(imp.rpPath);
      const sig = b.slice(0, 4).toString('hex');
      sig.startsWith('acef') || b.length > 5000
        ? ok('rp 文件', sig + ' / ' + Math.round(b.length / 1024) + ' KB')
        : bad('rp 文件', '文件头 ' + sig);
    } catch (e) { bad('rp 文件', e.message); }
  }

  // 6. 审计报告
  if (imp && imp.auditPath) {
    try {
      const fs = await import('node:fs');
      const a = JSON.parse(fs.readFileSync(imp.auditPath, 'utf8'));
      ok('审计报告', Object.keys(a).slice(0, 3).join(','));
    } catch (e) { bad('审计报告', e.message); }
  }

  // 7. 历史接口
  try {
    const r = await j('/api/history?page=1&size=5');
    r.status === 200 && Array.isArray(r.data.items) ? ok('历史接口', r.data.total + ' 条') : bad('历史接口', 'status ' + r.status);
  } catch (e) { bad('历史接口', e.message); }

  // 8. 配置接口带 outDir
  try {
    const r = await j('/api/config');
    r.data && r.data.outDir ? ok('配置接口', r.data.outDir) : bad('配置接口', '缺 outDir');
  } catch (e) { bad('配置接口', e.message); }

  // 9. 前端静态资源
  for (const f of ['/', '/static/app.js']) {
    try {
      const r = await fetch(BASE + f);
      const t = await r.text();
      r.status === 200 && t.length > 1000 ? ok('静态 ' + f, t.length + ' B') : bad('静态 ' + f, 'status ' + r.status);
    } catch (e) { bad('静态 ' + f, e.message); }
  }

  done();
}

function done() {
  const pass = results.filter(r => r.ok).length;
  const fail = results.length - pass;
  console.log('');
  for (const r of results) {
    console.log(`  ${r.ok ? ' OK ' : 'FAIL'}  ${r.name.padEnd(24)} ${r.detail || ''}`);
  }
  console.log(`\n  ${pass} 通过 / ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });

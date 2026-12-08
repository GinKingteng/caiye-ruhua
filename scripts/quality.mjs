#!/usr/bin/env node
/**
 * 转换质量探针：跑固定样本，量出「像不像」的几个硬指标。
 * 用法：node scripts/quality.mjs [端口]
 */
const PORT = process.argv[2] || 7788;
const BASE = `http://127.0.0.1:${PORT}`;

const SAMPLE = `<!doctype html><html><head><meta charset="utf-8"><title>质量样本</title>
<style>
body{font:14px -apple-system;background:#F5F6F8;margin:0;padding:28px;display:flex;gap:16px}
aside{width:180px;background:#1A2942;border-radius:10px;padding:12px}
aside a{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:6px;color:#C9D6EA;text-decoration:none;font-size:13px}
aside a.on{background:#25405F;color:#fff}
aside svg{width:15px;height:15px;flex:none}
main{flex:1}
.c{background:#fff;border-radius:10px;padding:18px;margin-bottom:14px}
h2{font-size:16px;margin:0 0 10px}
table{width:100%;border-collapse:collapse}
th{text-align:left;font-size:12px;color:#7A8798;padding:8px;background:#F7F9FC}
td{padding:9px 8px;border-top:1px solid #EEF1F5;font-size:13px}
</style></head><body>
<aside>
  <a class="on"><span><svg viewBox="0 0 24 24" fill="none" stroke="#7FA8FF" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="3"/></svg></span><span>电网概览</span></a>
  <a><span><svg viewBox="0 0 24 24" fill="none" stroke="#7FA8FF" stroke-width="2"><path d="M3 17l5-6 4 4 5-7 4 5"/></svg></span><span>负荷分析</span></a>
  <a><span><svg viewBox="0 0 24 24" fill="none" stroke="#7FA8FF" stroke-width="2"><circle cx="12" cy="12" r="8"/></svg></span><span>设备列表</span></a>
  <a><span><svg viewBox="0 0 24 24" fill="none" stroke="#7FA8FF" stroke-width="2"><path d="M12 3v18M3 12h18"/></svg></span><span>告警中心</span></a>
</aside>
<main>
  <div class="c"><h2>今日负荷</h2><div style="height:120px;background:linear-gradient(90deg,#E8F0FF,#F5F9FF);border-radius:6px"></div></div>
  <div class="c"><h2>设备明细</h2>
  <table><tr><th>编号</th><th>名称</th><th>状态</th></tr>
  <tr><td>DV-001</td><td>一号主变</td><td>运行</td></tr>
  <tr><td>DV-002</td><td>二号主变</td><td>检修</td></tr>
  <tr><td>DV-003</td><td>三号主变</td><td>运行</td></tr></table></div>
</main></body></html>`;

async function main() {
  const r = await fetch(BASE + '/api/import-html', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ html: SAMPLE, name: '质量样本.html' }),
  });
  const d = await r.json();
  if (!d.ok) { console.error('转换失败', d); process.exit(1); }
  const dir = d.previewPath.split('/').slice(-2)[0];
  const t = await fetch(BASE + '/api/tree?name=' + dir);
  const tree = await t.json();
  const els = (tree.frames || []).flatMap(f => f.els || []);
  const byKind = {};
  for (const e of els) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
  const rot = els.filter(e => e.rotation).length;
  const labels = els.filter(e => e.kind === 'text' && e.text);
  const imgs = els.filter(e => e.kind === 'image');

  // 菜单项：找「电网概览」这类文字，看它左边有没有 y 相近的图标
  const menuWords = ['电网概览', '负荷分析', '设备列表', '告警中心'];
  let paired = 0;
  for (const w of menuWords) {
    const lb = labels.find(l => (l.text || '').includes(w));
    if (!lb) continue;
    const near = imgs.filter(im => Math.abs((im.y + im.h / 2) - (lb.y + lb.h / 2)) < 14 && im.x < lb.x && im.x > lb.x - 60);
    if (near.length) paired++;
  }

  console.log('');
  console.log('  转换质量探针 —— 质量样本.html');
  console.log('  ' + '─'.repeat(46));
  console.log('  总元件      ' + els.length);
  console.log('  文字块      ' + (byKind.text || 0));
  console.log('  图片/图标   ' + (byKind.image || 0));
  console.log('  矩形        ' + (byKind.rect || 0));
  console.log('  带旋转的段  ' + rot + '   （折线/斜线的迹象）');
  console.log('  菜单图标文字配对  ' + paired + ' / 4');
  console.log('  ' + '─'.repeat(46));
  console.log('  耗时        ' + (Math.round((d.elapsedMs || 0) / 100) / 10) + 's');
  console.log('  产物        ' + d.rpName);
  console.log('');

  // 基线（v0.9.0 实测）：配对 0 / 4
  const bad = [];
  if (paired < 3) bad.push(`图标文字配对只有 ${paired}/4（基线 0，目标 ≥3）`);
  if (rot < 1) bad.push('没有任何带旋转的段，折线可能还是水平线');
  if (els.length < 20) bad.push(`元件总数 ${els.length} 偏少`);

  if (bad.length) {
    console.log('  未达标：');
    for (const b of bad) console.log('   · ' + b);
    console.log('');
    process.exit(1);
  }
  console.log('  全部达标');
  console.log('');
}
main().catch(e => { console.error(e); process.exit(1); });

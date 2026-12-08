#!/usr/bin/env node
/**
 * 质量探针 v2：用真实多页文件量「像不像」。
 * 用法：node scripts/quality2.mjs <html路径> [端口]
 */
import { readFileSync } from 'node:fs';
const file = process.argv[2];
const PORT = process.argv[3] || 7788;
const BASE = `http://127.0.0.1:${PORT}`;
if (!file) { console.error('用法: node scripts/quality2.mjs <html路径>'); process.exit(1); }

const html = readFileSync(file, 'utf8');
const r = await fetch(BASE + '/api/import-html', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ html, name: file.split('/').pop() }),
});
const d = await r.json();
if (!d.ok) { console.error('转换失败', JSON.stringify(d).slice(0, 300)); process.exit(1); }
const dir = d.previewPath.split('/').slice(-2)[0];
const tree = await (await fetch(BASE + '/api/tree?name=' + dir)).json();

let total = 0, orphan = [], menu = [];
for (const f of tree.frames || []) {
  total += f.els.length;
  for (const e of f.els) {
    if (e.kind !== 'text' || !e.text) continue;
    const t = String(e.text).trim();
    // 孤立 emoji / 单符号：长度 1–2 且不含中日韩汉字
    if (t.length <= 2 && !/[\u4e00-\u9fa5]/.test(t)) {
      orphan.push({ t, x: e.x, y: e.y, w: e.w, h: e.h });
    }
    // 只认侧边栏区域（x < 240）的菜单项，避开面包屑和页面标题
    if (e.x < 240 && /(电网概览|负荷分析|设备管理|设备列表|告警中心|工单管理|系统设置)/.test(t)) {
      menu.push({ t, x: e.x, y: e.y });
    }
  }
}

console.log('');
console.log('  ' + file.split('/').pop());
console.log('  ' + '─'.repeat(50));
console.log('  总元件        ' + total);
console.log('  孤儿符号块    ' + orphan.length + '   （emoji 没被合并的迹象，目标 0）');
for (const o of orphan.slice(0, 8)) console.log('      · "' + o.t + '" @(' + o.x + ',' + o.y + ') ' + o.w + 'x' + o.h);
console.log('  菜单项        ' + menu.length + ' 个');
menu.sort((a, b) => a.y - b.y);
for (const m of menu) console.log('      · ' + m.t.padEnd(6) + ' @(' + m.x + ',' + m.y + ')');
console.log('  ' + '─'.repeat(50));
console.log('  耗时 ' + (Math.round((d.elapsedMs || 0) / 100) / 10) + 's   ' + d.rpName);
console.log('');

// 判据：菜单项 x 应当一致（左对齐），y 递增
const xs = [...new Set(menu.map(m => m.x))];
if (menu.length >= 4 && xs.length > 1) {
  console.log('  ✗ 菜单项 x 不一致：' + xs.join(', ') + '（说明图标/文字分离，或者左内边距没对齐）');
  process.exit(1);
}
if (orphan.length > 2) {
  console.log('  ✗ 还有 ' + orphan.length + ' 个孤立符号块');
  process.exit(1);
}
console.log('  ✓ 通过');

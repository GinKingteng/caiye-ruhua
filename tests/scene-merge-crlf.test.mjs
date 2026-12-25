// 回归：Windows 上 Python 输出的 rp1 为 CRLF；合并多页时追加的 +click 必须留在同一物理行，
// 否则会被编译器当成孤立节点 '+click="goto page_2"'（Windows CI 1.0.13 失败根因）。
import assert from 'node:assert';
import { mergePagesRp1, mergeFlatPagesRp1 } from '../scene-snapshot.mjs';

const mk = (label, extra) => `rp/1 name="x"\npage #page_1 [800x600] name="${label}"\n  button #b_${label} [80x30] x=10 y=10 nav="to:${extra}"\n`;
const pages = [
  { key: 'a', label: 'A', rp1Text: mk('A', 'b').replace(/\n/g, '\r\n') },
  { key: 'b', label: 'B', rp1Text: mk('B', 'a').replace(/\n/g, '\r\n') },
];
const out = mergePagesRp1(pages, '合集-测试');
assert.ok(!out.includes('\r'), '合并结果不应残留 CR');
assert.ok(!/^\s*\+click=.*$/m.test(out), '不能出现以 +click= 开头的孤立物理行');
assert.match(out, /button #b_A \[80x30\] x=10 y=10 \+click="goto page_2"/);
assert.match(out, /button #b_B \[80x30\] x=10 y=10 \+click="goto page_1"/);
const flat = mergeFlatPagesRp1(pages, '平铺-测试');
assert.ok(!flat.includes('\r'), '平铺合并结果不应残留 CR');
assert.ok(!/\+click=/.test(flat), '平铺合并不应注入跳转属性');
console.log('PASS scene-merge-crlf');

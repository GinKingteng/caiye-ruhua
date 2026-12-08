#!/usr/bin/env node
// 轮次对比：读两次基线，判断这一轮是提升、负优化，还是没动。
// 用法：node scripts/compare-rounds.mjs [before.json] [after.json]
//       不给参数就取 tests/baseline 里最近两个。
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, 'tests', 'baseline');

// 指标定义：key、中文名、方向（1=越大越好，-1=越小越好）、目标值、单位
const METRICS = [
  ['avgTextCoverage',      '文字还原率',     1, 0.98, 'pct'],
  ['avgNativeRatio',       '原生元件率',     1, 0.97, 'pct'],
  ['avgContentRasterRatio','内容贴图面积',  -1, 0.05, 'pct'],
  ['avgPlateRasterRatio',  '底板贴图面积',  -1, 0.15, 'pct'],
  ['maxElapsedMs',         '最慢单页耗时',  -1, 15000, 'ms'],
  ['totalLinks',           '页间跳转数',     1, 1, 'num'],
];

const files = readdirSync(DIR).filter(f => f.endsWith('.json')).sort();
const pick = (arg, fallback) => arg ? arg : fallback;
const beforePath = pick(process.argv[2], files.at(-2));
const afterPath  = pick(process.argv[3], files.at(-1));
if (!beforePath || !afterPath) { console.error('基线不足两个，先跑 audit-metrics --all'); process.exit(2); }

const load = p => {
  const d = JSON.parse(readFileSync(join(DIR, p), 'utf8'));
  return { stamp: d.stamp, ...d.total };
};
const A = load(beforePath), B = load(afterPath);

const fmt = (v, unit) => unit === 'pct' ? `${(v * 100).toFixed(2)}%` : unit === 'ms' ? `${(v / 1000).toFixed(1)}s` : String(v);
const dist = (v, target) => Math.abs(v - target);

let verdicts = [];
console.log(`\n轮次对比  ${A.stamp}  →  ${B.stamp}\n`);
console.log('指标                  之前        现在        变化        距目标');
console.log('─'.repeat(74));
for (const [key, label, dir, target, unit] of METRICS) {
  const a = A[key], b = B[key];
  if (a === undefined || b === undefined) continue;
  const delta = b - a;
  const better = dir > 0 ? delta > 0 : delta < 0;
  const worse = dir > 0 ? delta < 0 : delta > 0;
  const moved = Math.abs(delta) > (unit === 'pct' ? 0.0005 : unit === 'ms' ? 50 : 0);
  const dA = dist(a, target), dB = dist(b, target);
  const closer = dB < dA - (unit === 'pct' ? 0.0005 : unit === 'ms' ? 50 : 0);
  const farther = dB > dA + (unit === 'pct' ? 0.0005 : unit === 'ms' ? 50 : 0);
  const mark = !moved ? '－' : better ? '↑' : '↓';
  const tag = !moved ? '持平' : closer ? '更近目标' : farther ? '离目标更远' : '同向';
  verdicts.push({ key, moved, better, closer, farther, dA, dB });
  const pct = unit === 'pct' ? `${(delta * 100 >= 0 ? '+' : '')}${(delta * 100).toFixed(2)}pp` : unit === 'ms' ? `${(delta / 1000 >= 0 ? '+' : '')}${(delta / 1000).toFixed(1)}s` : `${delta >= 0 ? '+' : ''}${delta}`;
  console.log(
    `${label.padEnd(12, '　')} ${fmt(a, unit).padStart(9)} ${fmt(b, unit).padStart(9)} ` +
    `${(mark + ' ' + pct).padStart(11)} ${tag.padEnd(8, '　')}`
  );
}

const improved = verdicts.filter(v => v.moved && v.better && v.closer).length;
const regressed = verdicts.filter(v => v.moved && !v.better && v.farther).length;
const mixed = verdicts.filter(v => v.moved && !(v.better && v.closer) && !(!v.better && v.farther)).length;

console.log('─'.repeat(74));
console.log(`更近目标 ${improved} 项 · 离目标更远 ${regressed} 项 · 有变化但方向不明 ${mixed} 项`);
console.log(
  regressed > improved ? '\n判定：**负优化**，这一轮应当回滚或重做。' :
  improved === 0 && regressed === 0 ? '\n判定：没有实质变化。' :
  improved > 0 && regressed === 0 ? '\n判定：**净提升**，无回退。' :
  '\n判定：**有得有失**，需逐项判断取舍是否值得。'
);
process.exit(regressed > improved ? 1 : 0);

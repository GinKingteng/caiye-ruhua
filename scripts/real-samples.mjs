#!/usr/bin/env node
/**
 * 本地 20 个真实样本回归（脱敏规则见 tests/baseline/manifest.json 的 realSamples）：
 *   · 扫 ~/Documents/青藤原型/import-*.html，按文件内容 sha256 去重（同内容保留 mtime 最新），
 *     按 mtime 倒序取前 N（默认 20）；去重后不足 N 个就按实际数量跑并明确打印。
 *   · 真实样本只在本机读取，不复制进仓库；临时 manifest 与 audit 结果都写 /tmp；
 *     落盘的 selection 记录只有序号/大小/mtime，不写真实文件名与哈希。
 *   · 跑法：复用 audit-metrics.mjs --manifest（每个样本做完整转换 + 度量），要求 PORT 指向隔离实例
 *     （本脚本拒绝 7788 正式实例；release.sh 里是 7799 的隔离数据实例 /tmp/cyrh-dev-data）。
 *   · 本地目录/样本不存在 → 明确 SKIP 并打印「未验证」，exit 0（不静默通过，也不会假装跑过）。
 *   · 门禁口径（2026-12-30 集成时定）：audit 的 M7a 3% 绝对阈值是为 6 个固定 fixture 定的；
 *     20 个真实样本里历史上有 2 个超过 3%（3.7%、14.7%），属于既有偏差、不是本轮退化，不能让它
 *     把发布门禁永久卡死。真实样本门禁改为：转换失败 → exit 1；传了 --prev → 以逐指标退化
 *     （audit 输出的 gates.ok）为准，退化/不可比/未验证 → exit 1；首跑没传 --prev → 记录型
 *     （转换必须全部成功、写出基线），M7a 超绝对阈值的样本列为已知偏差，不阻断。
 *
 * 用法：
 *   PORT=7799 node scripts/real-samples.mjs [--count 20] [--dir ~/Documents/青藤原型] [--out /tmp/caiye-real-samples-audit.json] [--manifest-out /tmp/caiye-real-samples-manifest.json] [--prev <上一份真实样本 audit JSON>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function parseCli(argv) {
  const o = { count: 20, dir: '', out: '/tmp/caiye-real-samples-audit.json', manifestOut: '/tmp/caiye-real-samples-manifest.json', prev: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--count') o.count = Number(argv[++i]) || 20;
    else if (a === '--dir') o.dir = argv[++i] || '';
    else if (a === '--out') o.out = argv[++i] || o.out;
    else if (a === '--manifest-out') o.manifestOut = argv[++i] || o.manifestOut;
    else if (a === '--prev') o.prev = argv[++i] || '';
  }
  return o;
}

const cli = parseCli(process.argv.slice(2));
const expandHome = p => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);
const dir = expandHome(cli.dir) || path.join(os.homedir(), 'Documents', '青藤原型');
const PORT = process.env.PORT || '';
if (!PORT || PORT === '7788') {
  console.error('  ! real-samples 需要 PORT 指向隔离实例（不得是 7788 正式实例；release.sh 会传 7799）');
  process.exit(2);
}
if (!fs.existsSync(dir)) {
  console.log(`  SKIP 20 真实样本回归：本地样本目录不存在（${dir}）→ 未验证，不算通过`);
  process.exit(0);
}
const files = fs.readdirSync(dir).filter(f => /^import-.*\.html$/i.test(f)).map(f => {
  const p = path.join(dir, f);
  try { const st = fs.statSync(p); return { p, mtimeMs: st.mtimeMs, size: st.size }; } catch { return null; }
}).filter(Boolean);
if (!files.length) {
  console.log(`  SKIP 20 真实样本回归：${dir} 下没有 import-*.html → 未验证，不算通过`);
  process.exit(0);
}
// sha256 去重（同内容保留 mtime 最新）
const bySha = new Map();
for (const f of files) {
  let h;
  try { h = createHash('sha256').update(fs.readFileSync(f.p)).digest('hex'); } catch { continue; }
  const prev = bySha.get(h);
  if (!prev || f.mtimeMs > prev.mtimeMs) bySha.set(h, { ...f, sha256: h });
}
const dedup = [...bySha.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
const picked = dedup.slice(0, cli.count);
console.log(`  真实样本：扫描 ${dir} 下 ${files.length} 个 import-*.html；sha256 去重后 ${dedup.length} 个；取 ${picked.length}/${cli.count}（mtime 倒序）`);
if (picked.length < cli.count) console.log(`  ! 去重后只有 ${picked.length} 个，不足 ${cli.count}：按实际 ${picked.length} 个跑（不补造样本，未验证部分如实标注）`);

const manifest = {
  schema: 'caiye-baseline-manifest/1', version: 1,
  _note: '本地真实样本（临时清单，不进仓库）：由 scripts/real-samples.mjs 生成；路径为本地绝对路径',
  fixtures: picked.map((f, i) => ({ id: 'real-' + (i + 1), path: f.p, hasExpect: false, category: 'real-sample' })),
};
fs.mkdirSync(path.dirname(cli.manifestOut), { recursive: true });
fs.writeFileSync(cli.manifestOut, JSON.stringify(manifest, null, 2), 'utf8');

const args = [path.join(ROOT, 'scripts', 'audit-metrics.mjs'), '--manifest', cli.manifestOut, '--out', cli.out];
if (cli.prev) args.push('--prev', cli.prev);
// 捕获 audit 的输出再透传：真实样本的门禁口径见文件头（M7a 绝对阈值只对 6 个固定 fixture 有意义）。
const r = spawnSync(process.execPath, args, { encoding: 'utf8', env: process.env, cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
let audit = null;
try { audit = JSON.parse(fs.readFileSync(cli.out, 'utf8')); } catch { /* ignore */ }
let exitCode = 0;
if (!audit) {
  console.error(`  ! 真实样本 audit 没有产出可读结果（audit exit ${r.status}）→ 未验证，按失败处理`);
  exitCode = 1;
} else {
  const failedConv = (audit.total && audit.total.failed) || 0;
  const results = Array.isArray(audit.results) ? audit.results : [];
  const m7bad = results.map((x, i) => ({ i: i + 1, v: (x.visual || {}).mean })).filter(x => typeof x.v === 'number' && x.v > 3);
  if (failedConv !== 0) {
    console.error(`  ! 真实样本转换失败 ${failedConv} 个 → 真实样本门禁 FAIL`);
    exitCode = 1;
  } else if (cli.prev) {
    const g = audit.gates;
    if (!g) { console.error('  ! 传了 --prev 但 audit 没输出 gates → 无法判断退化，按失败处理'); exitCode = 1; }
    else if (!g.ok) { console.error('  ! 真实样本逐指标退化/不可比/未验证 → 真实样本门禁 FAIL（看上面 gates 明细）'); exitCode = 1; }
    else console.log('  真实样本门禁 PASS：转换全部成功，且与上一份真实样本 baseline 比无退化。');
  } else {
    console.log(`  真实样本门禁（记录型首跑，未传 --prev）：转换全部成功（${results.length} 个）；M7a 离线代理绝对阈值 >3% 的样本 ${m7bad.length}/${results.length} 个` + (m7bad.length ? `（第 ${m7bad.map(x => `#${x.i} ${x.v}%`).join('、')} 个）` : ''));
    console.log('  └ 这些是既有历史偏差（3% 阈值本为 6 个固定 fixture 定），不阻断；要拦退化请传 --prev <上一份真实样本基线>。');
  }
}
// 脱敏选择记录：只记序号/大小/mtime，不写真实文件名或 sha256
try {
  fs.writeFileSync(cli.out.replace(/\.json$/, '-selection.json'), JSON.stringify({
    generatedAt: new Date().toISOString(), port: PORT, scanned: files.length, deduped: dedup.length, requested: cli.count, picked: picked.length,
    note: '真实样本只在本机读取，不进仓库；selection 记录不含真实文件名/哈希',
    selection: picked.map((f, i) => ({ order: i + 1, size: f.size, mtimeMs: Math.round(f.mtimeMs) })),
  }, null, 2), 'utf8');
} catch { /* 忽略 */ }
process.exit(exitCode);

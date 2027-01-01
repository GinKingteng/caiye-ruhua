// R-05 通用性回归门禁：scripts/sample-regression-gate.mjs 在隔离实例逐个转换 manifest 样例，
// 记录 ok/体积/actions/converted/折叠组/多状态面板，并与基线对比标出退化。
// 测试用两个 fixture：modal-merge.html（1 个多状态面板）、fixed-overlay-hidden.html（无多状态）；再验证基线退化判定 exit 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(DIR, 'scripts/sample-regression-gate.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-gate-test-'));
const manifest = path.join(tmp, 'manifest.json');
fs.writeFileSync(manifest, JSON.stringify([
  { name: 'mm', html: path.join(DIR, 'tests/fixtures/modal-merge.html') },
  { name: 'fo', html: path.join(DIR, 'tests/fixtures/fixed-overlay-hidden.html') },
]));
const run = (extra) => spawnSync(process.execPath, [SCRIPT, '--manifest', manifest, ...extra], { cwd: DIR, env: process.env, encoding: 'utf8', timeout: 240000 });

test('通用性回归门禁：2 fixture 转换成功、多状态面板识别、基线退化判定', { timeout: 300000 }, () => {
  const out1 = path.join(tmp, 'r1.json');
  const r1 = run(['--json', out1]);
  assert.equal(r1.status, 0, '门禁应通过：\n' + r1.stdout.slice(-800) + '\n' + r1.stderr.slice(-400));
  const res1 = JSON.parse(fs.readFileSync(out1, 'utf8'));
  assert.equal(res1.samples.length, 2);
  assert.ok(res1.samples.every((s) => s.ok), '两个 fixture 都应转换成功：' + JSON.stringify(res1.samples.map((s) => [s.name, s.ok, s.error])));
  const mm = res1.samples.find((s) => s.name === 'mm');
  assert.ok(mm.multi >= 1, 'modal-merge 应识别出多状态面板（弹窗（新建用户、确认删除）），实际 multi=' + mm.multi);
  assert.equal(mm.fold, 0, 'modal-merge 没有列表项整组显隐，不应有 grp_ 折叠组');
  const fo = res1.samples.find((s) => s.name === 'fo');
  assert.equal(fo.multi, 0, 'fixed-overlay-hidden 的单状态面板不算多状态');
  // 构造退化基线：md 的 converted 提高 → 应标退化并 exit 1
  const prev = JSON.parse(JSON.stringify(res1));
  const pm = prev.samples.find((s) => s.name === 'mm');
  pm.converted = (pm.converted || 0) + 5;
  const prevPath = path.join(tmp, 'prev.json');
  fs.writeFileSync(prevPath, JSON.stringify(prev));
  const out2 = path.join(tmp, 'r2.json');
  const r2 = run(['--json', out2, '--prev', prevPath]);
  assert.equal(r2.status, 1, 'converted 低于基线应 exit 1：\n' + r2.stdout.slice(-600));
  const res2 = JSON.parse(fs.readFileSync(out2, 'utf8'));
  assert.ok(res2.regressions.some((x) => x.name === 'mm' && /converted/.test(x.why)), '应标出 converted 下降：' + JSON.stringify(res2.regressions));
  fs.rmSync(tmp, { recursive: true, force: true });
});

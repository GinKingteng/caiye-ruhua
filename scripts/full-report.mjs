#!/usr/bin/env node
// full-report.mjs — 汇总驭电 M1 完整交互原型的构建/校验/浏览器实测结果到 full-report.json
// 用法：node proto-studio/scripts/full-report.mjs --dir proto-studio/experiments/full-engine/m1 [--out <full-report.json>]
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
const parseArgs = () => { const a = process.argv.slice(2); const o = {}; for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; return o; };
const a = parseArgs();
const dir = resolve(a.dir || '.');
const rd = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
const meta = rd('full-analyze-meta.json');
const pmap = rd('preview-map.json');
const check = rd('emit/check.json');
const compile = rd('emit/compile.json');
const build = rd('build/poc.rp.build-summary.json');
const native = rd('emit/native-check.json');
const verify = rd('emit/verify.json');
const rp = join(dir, 'build/poc.rp');
const rp1 = join(dir, 'emit/poc.rp1');
const rp1Text = readFileSync(rp1, 'utf8');
const stateCount = meta.states.length;
const hotspotTotal = meta.states.reduce((n, s) => n + s.hotspots.length, 0);
const valid = new Set(meta.states.map(s => s.key));
const skipped = meta.states.reduce((n, s) => n + s.hotspots.filter(h => !valid.has(h.to)).length, 0);
const kept = hotspotTotal - skipped;
const actions = (rp1Text.match(/^\s+(setPanelState|set \$)/gm) || []).length;
const vars = (rp1Text.match(/^var \$/gm) || []).length;
const statesList = meta.states.map(s => s.key);
const report = {
  engine: 'full-engine M1（整页快照 + 动态面板状态切换 + 透明热区 + 全局变量）',
  generatedAt: new Date().toISOString(),
  artifacts: { rp: { path: rp, bytes: existsSync(rp) ? statSync(rp).size : 0 }, rp1: { path: rp1, bytes: statSync(rp1).size }, exportHtml: 'export-html/驭电地级·源荷配置.html' },
  coverage: {
    target: { pages: 1, panels: 19, states: 31, variables: '10–15' },
    implemented: { pages: 1, dynamicPanels: 1, panelStates: stateCount, variables: vars, hotspots: kept, actions },
    browser: { steps: verify.total, passed: verify.passed, failed: verify.failed },
    states: statesList,
    skippedHotspots: skipped,
    skippedReason: '热区目标状态 fold / small_nav / curve_full 不在 27 个状态集合内（旧定制 3 个结构态未纳入），emit 时跳过；这些入口在原型中不可点',
  },
  pipeline: {
    check: { ok: check.ok, structural_ok: check.structural_ok, aesthetic_ok: check.aesthetic_ok, warnings: (check.warnings || []).slice(0, 5), diagnostics: (check.diagnostics || []).slice(0, 5) },
    compile: { ok: compile.ok, pageCount: compile.pageCount, diagnostics: (compile.diagnostics || []).slice(0, 5) },
    build: { ok: build.ok, version: build.version, backend: build.backend, elapsedMs: build.elapsedMs, counts: build.counts, eventCoverage: build.eventCoverage, error: build.error },
    nativeCheck: { status: native.status, version: native.version, officialCompile: { status: native.officialCompile && native.officialCompile.status, pagesScanned: native.officialCompile && native.officialCompile.pagesScanned, pageFiles: native.officialCompile && native.officialCompile.pageFiles, errorCount: native.officialCompile && native.officialCompile.errorCount }, editorReadiness: native.editorReadiness },
    browser: { total: verify.total, passed: verify.passed, failed: verify.failed, varsFinal: verify.varsFinal },
  },
  interactions: verify.results.map(r => ({ step: r.step, desc: r.desc, from: r.from, to: r.to, hotspot: r.hotspot, visible: r.visible, pass: r.pass, vars: r.vars })),
  gaps: [
    '目标 19 面板 / 31 状态：实际为 1 个动态面板 dp-screen + 27 个整页状态快照；未做 19 个并列/嵌套业务面板',
    '3 个结构态 fold / small_nav / curve_full 未纳入（其 6 个热区被跳过）',
    '交互为整页快照 + 透明热区 + 状态切换：未做 Axure 原生控件重绘，未验证原生表单输入/下拉选择等控件级交互',
    '弹窗状态下弹窗内热区按 dialogRect → 预览图亮区 bbox 比例映射（旧预览图弹窗被居中/加宽），balance 返回与 help 关闭实测点击成功，但非精确像素对齐',
    '变量为建模用静态映射（set $x = ...）：如 apply 固定 selectedTime="12:30"、factor 为累加无重置、selectedNode 由固定热区写死；非真实业务计算',
    '未做像素级视觉 diff；未在 Axure RP 11 GUI 内手工打开（已通过 Axure CLI compile accepted + 官方导出 HTML 浏览器实测）',
  ],
  reproduce: [
    '环境：PYENV_DIR=/Applications/裁页入画.app/Contents/Resources/pyenv ZEE_PYTHON=$PYENV_DIR/python/bin/python3.12 PYTHONPATH=$PYENV_DIR/site；NODE=/tmp/cyrh-dev.app/Contents/Resources/bin/node',
    'node proto-studio/scripts/full-analyze.mjs --out proto-studio/experiments/full-engine/m1/full-analyze-meta.json',
    'node proto-studio/vendor/zee-rp/scripts/full-emit.mjs --meta proto-studio/experiments/full-engine/m1/full-analyze-meta.json --preview-map proto-studio/experiments/full-engine/m1/preview-map.json --out-dir proto-studio/experiments/full-engine/m1/emit',
    '（在 vendor/zee-rp 下）node scripts/proto.mjs check --spec <m1/emit/poc.rp1>',
    '（在 vendor/zee-rp 下）node scripts/proto.mjs compile --spec <m1/emit/poc.rp1> --out-dir <m1/build>',
    'node proto-studio/experiments/full-engine/build.mjs <m1/build/compile-plan.json> <m1/build/poc.rp> 11 <m1/emit/poc.rp1>',
    '（在 vendor/zee-rp 下）node scripts/native-check.mjs <m1/build/poc.rp> --version 11 --compile --json',
    '（在 vendor/zee-rp 下）node tools/native-assembly/bridge.mjs export 11 <m1/build/poc.rp> <m1/export-html>',
    'node proto-studio/scripts/full-verify.mjs --html <m1/export-html/驭电地级·源荷配置.html> --meta <m1/full-analyze-meta.json> --out <m1/emit/verify.json>',
    'node proto-studio/scripts/full-report.mjs --dir <m1> --out <full-report.json>',
  ],
};
const out = a.out ? resolve(a.out) : join(dir, 'full-report.json');
writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
console.log(`REPORT ok=${report.pipeline.browser.passed}/${report.pipeline.browser.total} states=${stateCount} hotspots=${kept}/${hotspotTotal} actions=${actions} vars=${vars} -> ${out}`);

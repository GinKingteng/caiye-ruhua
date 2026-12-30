#!/usr/bin/env node
/**
 * 语义布局复核：对 HTML 导入产生的 rp1 做「改宽 / 改文案」变体 → 重新编译成 .rp
 * → 用 rp-read 读回结构 → 报告语义组成员、组内相对关系是否保持。
 *
 * 用法：
 *   node scripts/layout-reflow-check.mjs <import-*.rp1> [--out <dir>] [--json] [--card <语义组名>]
 *
 * 说明（边界，测试与报告共用）：
 *   - Axure 原生编组（Layer）的子元件按固定坐标存储（resizingConstraints 在导入链里是
 *     hasFixedLeft/Top/Width/Height，不随组宽拉伸），所以「改宽」只保证组内成员的
 *     左/上相对定位、上下顺序与间距不变；右侧/底部贴边的元件不会自动跟随，子元件
 *     宽度也不会自动铺满新组宽（除非同时手动改子宽）。
 *   - 「改文案」只保证组成员归属与其余元件的相对位置不变；文案变长不会自动撑高
 *     父容器/下推兄弟元件（label 的 h 在导入时已固定）。因此这里只使用仍在单行
 *     宽度内的加长文案做「关系保持」验证；溢出行为作为已知边界单独记录。
 *
 * 退出码 0 = baseline / widen / copy 三个变体编译成功、rp-read 无问题、
 * 改宽与改文案后相对关系保持；1 = 断言不成立。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readRp } from '../vendor/zee-rp/scripts/rp-read.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const VENDOR = path.join(ROOT, 'vendor/zee-rp/scripts');

function pickSite() {
  const cands = [
    process.env.ZEE_PY_SITE,
    '/Applications/裁页入画.app/Contents/Resources/pyenv/site',
  ].filter(Boolean);
  return cands.find((p) => fs.existsSync(p)) || null;
}
function pickPython() {
  const cands = [
    process.env.ZEE_PYTHON,
    '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12',
    'python3',
  ].filter(Boolean);
  const site = pickSite();
  for (const c of cands) {
    if (c.includes('/') && !fs.existsSync(c)) continue;
    const env = { ...process.env };
    if (site) env.PYTHONPATH = site;
    // 必须实际加载 Image（带 _imaging 扩展），只 import PIL 会误判没有 site 的 app 内置 python 为失败
    const r = spawnSync(c, ['-c', 'from PIL import Image; print("ok")'], { encoding: 'utf8', env });
    if (r.status === 0 && String(r.stdout).includes('ok')) return c;
  }
  throw new Error('找不到可用的 Python（需要 Pillow；可用 ZEE_PYTHON 指定）');
}

function compileVariant(rp1Text, label, workDir) {
  const py = pickPython();
  const site = pickSite();
  const outDir = path.join(workDir, label);
  fs.mkdirSync(outDir, { recursive: true });
  const specPath = path.join(outDir, 'variant.rp1');
  fs.writeFileSync(specPath, rp1Text, 'utf8');
  const env = { ...process.env, ZEE_PYTHON: py };
  if (site) env.PYTHONPATH = site;
  const comp = spawnSync(py, ['-B', path.join(VENDOR, 'proto.py'), 'compile', '--spec', specPath, '--out-dir', outDir], {
    encoding: 'utf8', env, maxBuffer: 32 * 1024 * 1024,
  });
  const planPath = path.join(outDir, 'compile-plan.json');
  if (comp.status !== 0 && !fs.existsSync(planPath)) {
    throw new Error(`编译失败（${label}）：${String(comp.stderr || comp.stdout || '').slice(-800)}`);
  }
  const rpPath = path.join(outDir, 'variant.rp');
  return import(pathToFileURL(path.join(VENDOR, 'proto.mjs')).href).then(({ buildInteractiveRp }) => {
    buildInteractiveRp(planPath, rpPath, { sourcePath: specPath, rpVersion: 11 });
    const rp = readRp(fs.readFileSync(rpPath), { full: true, path: rpPath });
    return { outDir, rpPath, rp, axes: readAxvg(outDir) };
  });
}

// 编译产物 page_*.axvg.json 里的组矩形（rp-read 对 Layer 只给位置，不给尺寸）。
function readAxvg(outDir) {
  const map = new Map();
  let files = [];
  try { files = fs.readdirSync(outDir).filter((f) => /^page_\d+\.axvg\.json$/.test(f)); } catch {}
  const walk = (items) => {
    for (const it of items || []) {
      if (it && it.name && it.rect && it.rect.size) {
        map.set(it.name, { x: it.rect.location?.x ?? 0, y: it.rect.location?.y ?? 0, w: it.rect.size.width, h: it.rect.size.height });
      }
      walk(it?.scene?.items);
    }
  };
  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8'));
      walk((doc.scene || doc).items);
    } catch {}
  }
  return map;
}

function describeGroup(rp, axes, name) {
  const page = (rp.pages || [])[0];
  const widgets = page?.widgets || [];
  const layer = widgets.find((w) => w.type === 'Layer' && w.name === name);
  if (!layer) return null;
  // Layer 的子项内联在 raw.DiagramObjects（嵌套 Layer 也在这里）→ 直接成员名。
  const members = (layer.raw?.DiagramObjects || [])
    .map((d) => d?.body?.['name-block']?.text)
    .filter(Boolean);
  const byName = new Map();
  for (const w of widgets) {
    if (w.type === 'Layer') continue;
    if (!byName.has(w.name)) byName.set(w.name, w);
  }
  const relative = {};
  for (const m of members) {
    const w = byName.get(m);
    if (w && typeof w.x === 'number' && typeof layer.x === 'number') {
      relative[m] = [Math.round(w.x - layer.x), Math.round(w.y - layer.y)];
    }
  }
  const rect = axes.get(name) || null;
  return {
    name,
    x: layer.x, y: layer.y,
    w: rect ? rect.w : null, h: rect ? rect.h : null,
    members,
    relative,
    rpProblems: rp.problems.length,
    danglingRefs: rp.counts?.danglingRefs ?? null,
  };
}

function cardBlockOf(rp1, cardName) {
  // 找语义组（box 行），并按缩进截出它的子块文本。
  const lines = rp1.split('\n');
  const re = new RegExp(`^(\\s*)box\\s+#(\\S+)\\s+\\[(\\d+)x(\\d+)\\]\\s+.*name="${cardName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
  const idx = lines.findIndex((l) => re.test(l));
  if (idx < 0) return null;
  const m = re.exec(lines[idx]);
  const indent = m[1].length;
  let end = idx + 1;
  while (end < lines.length) {
    const l = lines[end];
    if (l.trim() && (l.match(/^\s*/)?.[0].length ?? 0) <= indent) break;
    end++;
  }
  return { lines, idx, end, indent, id: m[2], w: Number(m[3]), h: Number(m[4]) };
}

function widen(rp1, cardBlock) {
  const { lines, idx, w, h } = cardBlock;
  lines[idx] = lines[idx].replace(`[${w}x${h}]`, `[${w + 120}x${h}]`);
  return lines.join('\n');
}
function replaceCopy(rp1, spec) {
  const { from, to } = spec;
  // 只改 label 的文本（引号内），name 保持不动。
  const re = new RegExp(`(label\\s+#\\S+\\s+\\[[^\\]]+\\]\\s+)"${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
  if (!re.test(rp1)) return { text: rp1, changed: false };
  return { text: rp1.replace(re, `$1"${to}"`), changed: true };
}

function eqRel(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  if (ka.join('\n') !== kb.join('\n')) return false;
  return ka.every((k) => a[k][0] === b[k][0] && a[k][1] === b[k][1]);
}

async function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const rest = argv.filter((a) => !a.startsWith('--'));
  const rp1Path = rest[0];
  if (!rp1Path) { console.error('用法: node scripts/layout-reflow-check.mjs <import-*.rp1> [--out <dir>] [--json] [--card <语义组名>]'); process.exit(2); }
  const outIdx = argv.indexOf('--out');
  const outDir = outIdx >= 0 && argv[outIdx + 1] ? path.resolve(argv[outIdx + 1]) : fs.mkdtempSync(path.join(os.tmpdir(), 'layout-reflow-'));
  const cardIdx = argv.indexOf('--card');
  const cardWant = cardIdx >= 0 && argv[cardIdx + 1] ? String(argv[cardIdx + 1]) : null;
  fs.mkdirSync(outDir, { recursive: true });
  const rp1 = fs.readFileSync(rp1Path, 'utf8');

  // 1) 选卡片组：优先 --card，否则取第一个 name 以「卡片-」开头的组。
  const cardLines = [...rp1.matchAll(/^\s*box\s+#\S+\s+\[\d+x\d+\].*name="([^"]+)"/gm)].map((m) => m[1]).filter((n) => /^卡片-/.test(n));
  const cardName = cardWant || cardLines[0];
  if (!cardName) throw new Error('rp1 里没有语义卡片组（name="卡片-…"）；请先跑语义布局导入');
  const block = cardBlockOf(rp1, cardName);
  if (!block) throw new Error(`找不到卡片组行：${cardName}`);

  const work = fs.mkdtempSync(path.join(outDir, 'v-'));
  const base = await compileVariant(rp1, 'baseline', work);
  const baseG = describeGroup(base.rp, base.axes, cardName);

  // 2) 改宽：只把语义组的 rp1 宽度 +120，重新编译。
  const wideRp1 = widen(rp1, block);
  const wide = await compileVariant(wideRp1, 'widen', work);
  const wideG = describeGroup(wide.rp, wide.axes, cardName);

  // 3) 改文案：把卡片里第一个内容标签换成仍在单行内的更长文案（保持原宽度）。
  const copySpec = { from: '适合个人使用的基本套餐', to: '适合个人与自由职业者长期使用的入门套餐' };
  const copyRes = replaceCopy(rp1, copySpec);
  let copyG = null, copyText = null, copyOk = false;
  if (copyRes.changed) {
    const cp = await compileVariant(copyRes.text, 'copy', work);
    copyG = describeGroup(cp.rp, cp.axes, cardName);
    const pg = (cp.rp.pages || [])[0] || { widgets: [] };
    const hit = (pg.widgets || []).find((w) => w.type !== 'Layer' && String(w.text || '').includes(copySpec.to));
    copyText = hit ? hit.text : null;
    copyOk = !!hit;
  }

  const checks = {
    baselineClean: base.rp.problems.length === 0 && (base.rp.counts?.danglingRefs ?? 0) === 0,
    widenGroupGrew: !!wideG && !!baseG && wideG.w === (baseG.w + 120),
    widenSameMembers: !!wideG && !!baseG && wideG.members.join('|') === baseG.members.join('|'),
    widenRelativeKept: !!wideG && !!baseG && eqRel(wideG.relative, baseG.relative),
    copyApplied: copyOk && copyText === copySpec.to,
    copySameMembers: !!copyG && !!baseG && copyG.members.join('|') === baseG.members.join('|'),
    copyRelativeKept: !!copyG && !!baseG && eqRel(copyG.relative, baseG.relative),
    copyGroupSizeKept: !!copyG && !!baseG && copyG.w === baseG.w && copyG.h === baseG.h,
  };
  const ok = Object.values(checks).every(Boolean);
  const report = {
    ok,
    rp1: path.resolve(rp1Path),
    card: cardName,
    checks,
    baseline: baseG,
    widen: wideG,
    copy: { ...copyG, newText: copyText },
    boundaries: [
      'Axure 原生编组子元件的 resizingConstraints 在本导入链固定为 hasFixedLeft/Top/Width/Height：改宽后子元件左/上相对位置与间距保持，但不自动拉伸宽度、右侧/底部贴边元件不跟随。',
      '改文案（仍在原单行宽度内）后组成员归属与其余元件相对位置保持；文案变长不会自动撑高父容器或下推兄弟元件（label 高度在导入时已固定），超出原宽度会溢出，需要手工调整尺寸。',
      '本复核重编译 rp1（不用 Axure 编辑器真实拖拽），验证的是导入/布局链路在尺寸与文案变化后的结构关系；Axure 内手动改宽/改文案的官方预览对照见 qa 证据。',
    ],
  };
  fs.writeFileSync(path.join(outDir, 'reflow-report.json'), JSON.stringify(report, null, 2), 'utf8');
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`layout-reflow-check: ${ok ? 'OK' : 'FAIL'}  card=${cardName}`);
    for (const [k, v] of Object.entries(checks)) console.log(`  ${v ? 'OK  ' : 'FAIL'} ${k}`);
    for (const b of report.boundaries) console.log('  边界: ' + b);
    console.log('  报告: ' + path.join(outDir, 'reflow-report.json'));
  }
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error('layout-reflow-check failed:', e && e.stack || e); process.exit(1); });

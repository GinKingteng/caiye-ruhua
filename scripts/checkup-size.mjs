#!/usr/bin/env node
/**
 * 原型体检（checkup）体积门禁 —— 技术方案 §9.1 / D21。
 *
 * 口径：
 *   - 源码：checkup/（排除 checkup/tests/）+ scripts/checkup-*.{py,mjs}
 *           + public/checkup*.{js,css} + prompt/checkup*.md（提示词/模板单列，同时计入源码）
 *   - vendor/pypdf（含 LICENSE）单列
 *   - 预算：源码 ≤ 1.2 MiB（1.1.0 因英文化词典上调），pypdf ≤ 1.3 MiB，模板 ≤ 0.5 MiB，合计 ≤ 3 MiB；
 *           合计 > 2.9 MiB 警告
 *   - 发布树/安装目录里出现 checkup/tests 直接失败
 *   - --install-dir / --zip 打印与基线的差值；zip 新增 > 1 MiB 失败
 *
 * 用法：
 *   node scripts/checkup-size.mjs
 *   node scripts/checkup-size.mjs --json
 *   node scripts/checkup-size.mjs --tree <dir>            # 发布树（stage 根 / resources/server / server 目录）
 *   node scripts/checkup-size.mjs --install-dir <dir> [--baseline <n>]
 *   node scripts/checkup-size.mjs --zip <file> [--baseline <n>]
 * 退出码 0 = 通过，1 = 超限或发现禁止内容。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MiB = 1024 * 1024;

const BUDGET = {
  // 1.2 MiB：1.1.0 起 checkup.js 内置设计检查规则的英文化词典/模板（34 条规则名 + title/详情/建议模板 + 错误文案本地化）使 public/checkup*.js 增加约 44 KB；总量仍远低于 3 MiB 预算与 2.9 MiB 警戒线。
  source: Math.round(1.2 * MiB),
  pypdf: Math.round(1.3 * MiB),
  template: Math.round(0.5 * MiB),
  total: 3 * MiB,
  warnTotal: Math.round(2.9 * MiB),
  delta: 1 * MiB,
};

// 安装后目录 / zip 的基线（与方案 §9.1 一致；可用 --baseline 覆盖）
const BASELINES = {
  install: 468156570, // macOS 安装后目录
  zipWin: 176984055, // Windows zip
  zipMac: 185384141, // macOS zip
};

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return '';
}
const JSON_OUT = process.argv.includes('--json');

function walkFiles(dir) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...walkFiles(full));
    else if (e.isFile()) {
      let size = 0;
      try { size = fs.statSync(full).size; } catch {}
      out.push({ file: full, size });
    }
  }
  return out;
}

function sum(list) {
  return list.reduce((a, x) => a + x.size, 0);
}

function dirBytes(dir) {
  return sum(walkFiles(dir));
}

/** 解析 --tree 传入目录里“服务端根”的真实位置（stage 根含 server/；安装目录是 resources/server；也可直接传 server 目录）。 */
function resolveServerBase(dir) {
  const candidates = [
    path.join(dir, 'server'),
    path.join(dir, 'resources', 'server'),
    path.join(dir, 'Resources', 'server'),
    path.join(dir, 'Contents', 'Resources', 'server'),
    dir,
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, 'checkup')) && fs.statSync(path.join(c, 'checkup')).isDirectory()) return c;
    } catch {}
  }
  return '';
}

/**
 * 统计一个“服务端根”下的体检体积。
 * @param {string} base
 */
export function measure(base, { strict = false } = {}) {
  const failures = [];
  const warnings = [];

  const checkupDir = path.join(base, 'checkup');
  const hasCheckup = fs.existsSync(checkupDir) && fs.statSync(checkupDir).isDirectory();
  if (!hasCheckup) failures.push(`缺少体检源码目录：${path.join(base, 'checkup')}`);

  // checkup/（排除 tests/）
  let checkupBytes = 0;
  if (hasCheckup) {
    for (const f of walkFiles(checkupDir)) {
      const rel = path.relative(checkupDir, f.file).split(path.sep).join('/');
      if (rel === 'tests' || rel.startsWith('tests/')) continue;
      checkupBytes += f.size;
    }
  }

  // scripts/checkup-*.{py,mjs}
  let scriptsBytes = 0;
  const scriptsDir = path.join(base, 'scripts');
  if (fs.existsSync(scriptsDir)) {
    for (const name of fs.readdirSync(scriptsDir)) {
      if (/^checkup-.*\.(py|mjs)$/i.test(name)) {
        try {
          const st = fs.statSync(path.join(scriptsDir, name));
          if (st.isFile()) scriptsBytes += st.size;
        } catch {}
      }
    }
  }

  // public/checkup*.{js,css}
  let publicBytes = 0;
  const publicDir = path.join(base, 'public');
  if (fs.existsSync(publicDir)) {
    for (const name of fs.readdirSync(publicDir)) {
      if (/^checkup.*\.(js|css)$/i.test(name)) {
        try {
          const st = fs.statSync(path.join(publicDir, name));
          if (st.isFile()) publicBytes += st.size;
        } catch {}
      }
    }
  }

  // prompt/checkup*.md（模板/提示词，单列，同时计入源码）
  let templateBytes = 0;
  const promptDir = path.join(base, 'prompt');
  if (fs.existsSync(promptDir)) {
    for (const name of fs.readdirSync(promptDir)) {
      if (/^checkup.*\.md$/i.test(name)) {
        try {
          const st = fs.statSync(path.join(promptDir, name));
          if (st.isFile()) templateBytes += st.size;
        } catch {}
      }
    }
  }

  // vendor/pypdf（含 LICENSE）
  const pypdfDir = path.join(base, 'vendor', 'pypdf');
  const hasPypdf = fs.existsSync(pypdfDir);
  const pypdfBytes = hasPypdf ? dirBytes(pypdfDir) : 0;
  const licenseFiles = hasPypdf
    ? walkFiles(pypdfDir).filter(f => path.basename(f.file).toUpperCase().startsWith('LICENSE'))
    : [];
  const hasLicense = licenseFiles.length > 0;
  if (!hasPypdf) failures.push(`缺少 vendor/pypdf：${pypdfDir}`);
  else if (!hasLicense) warnings.push('vendor/pypdf 缺少 LICENSE 文件（发布包应带许可证）');

  const sourceBytes = checkupBytes + scriptsBytes + publicBytes + templateBytes;
  const totalBytes = sourceBytes + pypdfBytes;

  if (sourceBytes > BUDGET.source) failures.push(`源码 ${sourceBytes} B 超出预算 ${BUDGET.source} B（1.1 MiB）`);
  if (templateBytes > BUDGET.template) failures.push(`模板/提示词 ${templateBytes} B 超出预算 ${BUDGET.template} B（0.5 MiB）`);
  if (pypdfBytes > BUDGET.pypdf) failures.push(`vendor/pypdf ${pypdfBytes} B 超出预算 ${BUDGET.pypdf} B（1.3 MiB）`);
  if (totalBytes > BUDGET.total) failures.push(`合计 ${totalBytes} B 超出预算 ${BUDGET.total} B（3 MiB）`);
  else if (totalBytes > BUDGET.warnTotal) warnings.push(`合计 ${totalBytes} B 已超过 2.9 MiB 警戒线（上限 3 MiB）`);

  const hasForbiddenTests = fs.existsSync(path.join(checkupDir, 'tests'));
  // 仓库本身保留 checkup/tests；只有发布树/安装目录不允许带
  if (strict && hasForbiddenTests) failures.push(`发布树包含 checkup/tests：${path.join(checkupDir, 'tests')}`);

  return {
    base,
    source: { bytes: sourceBytes, limit: BUDGET.source, items: { checkup: checkupBytes, scripts: scriptsBytes, public: publicBytes, template: templateBytes } },
    pypdf: { bytes: pypdfBytes, limit: BUDGET.pypdf, hasLicense },
    template: { bytes: templateBytes, limit: BUDGET.template },
    total: { bytes: totalBytes, limit: BUDGET.total, warnAt: BUDGET.warnTotal },
    forbiddenTests: hasForbiddenTests,
    failures,
    warnings,
  };
}

function fmt(n) {
  return `${n} B (${(n / 1024).toFixed(1)} KiB)`;
}

function main() {
  const failures = [];
  const warnings = [];
  const report = { ok: true, budgets: BUDGET, baselines: BASELINES, failures, warnings };

  const treeArg = arg('tree');
  const installArg = arg('install-dir');
  const zipArg = arg('zip');
  const baselineArg = arg('baseline');

  // 1) 体积测量：--tree / --install-dir 的 server 根，或仓库根
  let base;
  if (treeArg) {
    const resolved = path.resolve(treeArg);
    base = resolveServerBase(resolved);
    if (!base) failures.push(`--tree ${treeArg} 里找不到 checkup/（试了 server/、resources/server/、目录本身）`);
    report.tree = { dir: resolved, base: base || null };
  } else if (installArg) {
    const resolved = path.resolve(installArg);
    if (!fs.existsSync(resolved)) {
      failures.push(`--install-dir 不存在：${resolved}`);
      base = '';
      report.installDir = { dir: resolved, base: null };
    } else {
      base = resolveServerBase(resolved);
      if (!base) failures.push(`--install-dir ${installArg} 里找不到 server/checkup/（试了 server/、resources/server/、目录本身）`);
      report.installDir = { dir: resolved, base: base || null };
    }
  } else {
    base = REPO_ROOT;
  }

  if (base) {
    const m = measure(base, { strict: Boolean(treeArg || installArg) });
    report.measure = m;
    failures.push(...m.failures);
    warnings.push(...m.warnings);
  }

  // 2) --install-dir 目录总体积与基线差值（参考信息）
  if (installArg) {
    const dir = path.resolve(installArg);
    if (fs.existsSync(dir)) {
      const total = dirBytes(dir);
      const baseline = baselineArg ? Number(baselineArg) : BASELINES.install;
      const delta = total - baseline;
      report.installDir.bytes = total;
      report.installDir.baseline = baseline;
      report.installDir.delta = delta;
      if (delta > BUDGET.delta) {
        warnings.push(`安装目录比基线多 ${fmt(delta)}（> 1 MiB；未压缩目录含 pypdf，仅作参考）`);
      }
    }
  }

  // 3) --zip 体积与基线差值（新增 ≤ 1 MiB 为硬门禁）
  if (zipArg) {
    const zip = path.resolve(zipArg);
    if (!fs.existsSync(zip)) {
      failures.push(`--zip 不存在：${zip}`);
    } else {
      const st = fs.statSync(zip);
      const baseline = baselineArg ? Number(baselineArg) : BASELINES.zipWin;
      const delta = st.size - baseline;
      report.zip = { file: zip, bytes: st.size, baseline, delta, limit: BUDGET.delta };
      if (delta > BUDGET.delta) failures.push(`安装包比基线多 ${fmt(delta)}，超过新增预算 1 MiB（基线 ${baseline} B）`);
      else if (delta < 0) warnings.push(`安装包比基线小 ${fmt(-delta)}（基线可能过期，请核对）`);
    }
  }

  report.ok = failures.length === 0;

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('体检体积门禁（§9.1 / D21）');
    if (report.measure) {
      const m = report.measure;
      console.log(`  根目录：${m.base}`);
      console.log(`  源码（checkup/ 不含 tests）：${fmt(m.source.items.checkup)}`);
      console.log(`  源码（scripts/checkup-*.{py,mjs}）：${fmt(m.source.items.scripts)}`);
      console.log(`  源码（public/checkup*.{js,css}）：${fmt(m.source.items.public)}`);
      console.log(`  模板/提示词（prompt/checkup*.md，计入源码）：${fmt(m.source.items.template)}  [预算 ${fmt(m.template.limit)}]`);
      console.log(`  源码合计${m.source.bytes > m.source.limit ? '（超限）' : ''}：${fmt(m.source.bytes)}  [预算 ${fmt(m.source.limit)}]`);
      console.log(`  vendor/pypdf${m.pypdf.bytes > m.pypdf.limit ? '（超限）' : ''}：${fmt(m.pypdf.bytes)}  [预算 ${fmt(m.pypdf.limit)}，LICENSE ${m.pypdf.hasLicense ? '有' : '缺'}]`);
      console.log(`  合计${m.total.bytes > m.total.limit ? '（超限）' : m.total.bytes > m.total.warnAt ? '（警戒）' : ''}：${fmt(m.total.bytes)}  [预算 ${fmt(m.total.limit)}，警戒 ${fmt(m.total.warnAt)}]`);
      console.log(`  checkup/tests 存在：${m.forbiddenTests ? '是（仅发布树禁止）' : '否'}`);
    }
    if (report.installDir) {
      const d = report.installDir;
      console.log(`  安装目录：${d.dir}  字节 ${d.bytes ?? '?'}  基线 ${d.baseline ?? BASELINES.install}  差值 ${d.delta ?? '?'}`);
    }
    if (report.zip) {
      const z = report.zip;
      console.log(`  安装包：${z.file}  字节 ${z.bytes}  基线 ${z.baseline}  差值 ${z.delta}`);
    }
    for (const w of warnings) console.log(`  WARN  ${w}`);
    for (const f of failures) console.log(`  FAIL  ${f}`);
    console.log(failures.length ? `\n${failures.length} 项不通过` : '\n体积门禁通过');
  }

  process.exit(failures.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

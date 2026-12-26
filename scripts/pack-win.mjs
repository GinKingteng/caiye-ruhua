#!/usr/bin/env node
/**
 * 组装 Windows 版的运行资源（不含 Electron 打包本身）。
 *
 *   node scripts/pack-win.mjs --python <CPython 安装目录>
 *
 * 浏览器不再随包携带：Windows 外壳是 Electron，自带 Chromium，server 通过
 * CAIYE_CDP_ENDPOINT 复用它那个隐藏窗口（见 vendor/zee-rp/studio/cdp.mjs）。
 *
 * 产物：
 *   build-win/stage/server        server.mjs / platform.mjs / rp1parse.mjs / public / vendor / prompt / checkup / scripts/visual-metrics.py / scripts/checkup-*.py
 *   build-win/stage/pyenv/python  CPython（剔除测试、tk、pip 等用不上的部分）
 *
 * 设计说明：
 * - 只挑服务端真正要用的文件，仓库里的 tests/、mac/、字体调试脚本不进包；
 * - checkup/tests 不进包（体积约束 D21 与 checkup-size.mjs 门禁）；
 * - --verify-asar <path>：独立校验 app.asar 的 files 白名单（windows.yml 构建 zip 后调用）；
 * - Python 走「整目录复制 + 排除清单」而不是白名单：CPython 的运行时依赖散落在
 *   DLLs/、Lib/、*.pyd 里，白名单漏一个就是装上打不开，排除法更稳；
 * - 打完做一次结构校验，缺关键文件直接非零退出，不让 CI 拿半成品继续。
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, copyFileSync } from 'node:fs';
import { dirname, join, relative, resolve, basename, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function arg(name, fallback = '') {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : fallback;
}

const OUT = resolve(arg('out', join(ROOT, 'build-win', 'stage')));
// 注意：resolve('') 会变成当前目录。空参数必须保持空串，否则会把整个仓库
// 当成 python/chrome 目录复制进 stage，再自己复制自己（无限递归）。
const rawPy = arg('python', process.env.ZEE_PY_STAGE || '').trim();
const PY_SRC = rawPy ? resolve(rawPy) : '';
const rawChrome = arg('chrome', process.env.ZEE_CHROME_STAGE || '').trim();
const CHROME_SRC = rawChrome ? resolve(rawChrome) : '';

let bytes = 0;
let files = 0;
const skipped = [];

function copyTree(src, dst, filter) {
  // stage 可能在仓库里面；一旦 src 包含 OUT，递归复制会自己吞自己
  if (src === OUT || OUT.startsWith(src + sep)) return;
  const st = statSync(src);
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) {
      const rel = relative(src, join(src, name));
      if (filter && filter(rel, name, true)) { skipped.push(rel); continue; }
      copyTree(join(src, name), join(dst, name), filter);
    }
  } else if (st.isFile()) {
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    bytes += st.size;
    files++;
  }
}

// ---------- 1. 服务端 ----------
// scripts/visual-metrics.py：AI 生成后的视觉对照指标（server.mjs 按 HERE/scripts/ 找它），
// mac 包整目录 rsync 会自动带上，Windows 白名单漏了它就只能一直「视觉指标没算出来」。
const SERVER_ITEMS = ['server.mjs', 'scene-snapshot.mjs', 'platform.mjs', 'rp1parse.mjs', 'i18n-server.mjs', 'usage.mjs', 'public', 'vendor', 'prompt', 'checkup', 'lib', 'scripts/visual-metrics.py', 'scripts/checkup-image.py', 'scripts/checkup-pdf.py', 'README.md'];
function copyServer() {
  const dst = join(OUT, 'server');
  mkdirSync(dst, { recursive: true });
  // 仓库里带 __pycache__、.DS_Store 一类的脏东西，别原样搬进安装包
  const junk = (rel) => /(^|[\\/])(__pycache__|\.DS_Store)([\\/]|$)/.test(rel);
  // 体检测试（fixtures 很大）不发布：checkup/tests 整棵跳过
  const skipCheckupTests = (rel) => /(^|[\\/])tests([\\/]|$)/.test(rel);
  for (const item of SERVER_ITEMS) {
    const src = join(ROOT, item);
    if (!existsSync(src)) { console.log(`  · 跳过不存在的 ${item}`); continue; }
    const filter = item === 'checkup'
      ? (rel) => junk(rel) || skipCheckupTests(rel)
      : junk;
    copyTree(src, join(dst, item), filter);
  }
  // 服务端代码里的相对路径基于自身位置，原样保留即可
  console.log(`  server: ${files} 个文件`);
}

// ---------- 2. Python ----------
// 这些在运行时用不到，剔掉能省一半体积；剔除项要能在 Windows 上缺了也不影响
// `import PIL` / `import jsonschema` / `import json` / `import hashlib`。
// 对齐 mac 包里的精简度（mac 那份 stdlib 只有 26 MB）：测试、IDE、GUI 工具链、
// 打包器一律不要。转换真正用到的只有 json/hashlib/PIL/jsonschema 这一串。
const PY_EXCLUDE_DIRS = [
  'Lib/test', 'Lib/idlelib', 'Lib/turtledemo', 'Lib/tkinter', 'Lib/ensurepip',
  'Lib/lib2to3', 'Lib/distutils', 'Lib/unittest', 'Lib/pydoc_data', 'Lib/venv',
  'Lib/__pycache__', 'Lib/site-packages/pip', 'Lib/site-packages/setuptools',
  'Lib/site-packages/_distutils_hack', 'Lib/site-packages/pkg_resources',
  'Lib/site-packages/wheel', 'Lib/site-packages/tests',
  'include', 'Libs', 'tcl', 'Tools', 'Doc', 'Scripts',
];
const PY_EXCLUDE_FILE_RE = /\.(pdb|lib|exp|chm)$|(^|[\\/])Scripts[\\/][^\\/]+\.exe$/i;

function copyPython() {
  const dst = join(OUT, 'pyenv', 'python');
  const norm = (p) => p.split('\\').join('/');
  const filter = (rel) => {
    const r = norm(rel);
    if (PY_EXCLUDE_DIRS.some((d) => r === d || r.startsWith(d + '/'))) return true;
    if (PY_EXCLUDE_FILE_RE.test(r)) return true;
    return false;
  };
  copyTree(PY_SRC, dst, filter);
  console.log(`  python: ${files} 个文件`);
}

// ---------- 3. Chrome（可选，Windows 版不再需要） ----------
// 留着这个分支只为了还能打「自带浏览器」的老版本；Windows 现在复用外壳的 Chromium。
function copyChrome() {
  if (!CHROME_SRC || !existsSync(CHROME_SRC)) return;
  const dst = join(OUT, 'chrome', basename(CHROME_SRC));
  copyTree(CHROME_SRC, dst);
  console.log(`  chrome: ${files} 个文件`);
}

// ---------- 4. 校验 ----------
function must(p, label) {
  if (!existsSync(p)) { console.error(`\n× 缺少${label}：${p}`); process.exitCode = 1; return false; }
  return true;
}

// ---------- app.asar 白名单 ----------
// electron-builder@^26 把 @electron/asar 依赖 hoisted 到 win/node_modules；经 win/package.json
// 解析，找不到时：本地 SKIP 并记录，CI 下失败（避免白名单漏 shell-checkup.js 进发布包）。
function resolveAsarModule() {
  try {
    const req = createRequire(join(ROOT, 'win', 'package.json'));
    return req('@electron/asar');
  } catch {
    return null;
  }
}

function verifyAsarFile(asarPath) {
  if (!existsSync(asarPath)) {
    console.error(`× asar 文件不存在：${asarPath}`);
    process.exitCode = 1;
    return false;
  }
  const asarMod = resolveAsarModule();
  if (!asarMod) {
    console.error('× 解析不到 @electron/asar（先装 win/node_modules：cd win && npm install）');
    process.exitCode = 1;
    return false;
  }
  let entries = [];
  try {
    const list = typeof asarMod.listPackage === 'function'
      ? asarMod.listPackage.bind(asarMod)
      : (asarMod.default && asarMod.default.listPackage);
    if (typeof list !== 'function') throw new Error('@electron/asar 没有 listPackage');
    entries = list(asarPath) || [];
  } catch (e) {
    console.error(`× 读取 app.asar 失败：${String(e && e.message || e)}`);
    process.exitCode = 1;
    return false;
  }
  const names = new Set(entries.map((e) => String(e).replace(/\\/g, '/').replace(/^\/+/, '')));
  const need = ['window-chrome.js', 'shell-checkup.js', 'main.js', 'preload.js', 'package.json'];
  let ok = true;
  for (const n of need) {
    if (!names.has(n)) {
      console.error(`× app.asar 白名单缺少 ${n}（electron-builder.yml 的 files 是否漏了？）`);
      ok = false;
    }
  }
  if (ok) console.log(`  asar 白名单 OK：${asarPath}（${names.size} 项）`);
  else process.exitCode = 1;
  return ok;
}

function verify() {
  console.log('\n校验：');
  let ok = true;
  ok = must(join(OUT, 'server', 'server.mjs'), '服务端入口') && ok;
  ok = must(join(OUT, 'server', 'scene-snapshot.mjs'), '场景快照模块') && ok;
  ok = must(join(OUT, 'server', 'public', 'scene.js'), '场景快照前端') && ok;
  ok = must(join(OUT, 'server', 'prompt', 'scene-pick.md'), '场景挑选提示词') && ok;
  ok = must(join(OUT, 'server', 'lib', 'task-api.mjs'), '任务API模块') && ok;
  ok = must(join(OUT, 'server', 'vendor', 'zee-rp', 'studio', 'cdp.mjs'), 'CDP 模块') && ok;
  ok = must(join(OUT, 'server', 'vendor', 'zee-rp', 'scripts', 'proto.py'), 'Python 转换脚本') && ok;
  ok = must(join(OUT, 'server', 'vendor', 'zee-rp', 'scripts', 'native-table.mjs'), '原生表格模块') && ok;
  ok = must(join(OUT, 'server', 'vendor', 'zee-rp', 'scripts', 'native-repeater-table.mjs'), '中继器表格模块') && ok;
  ok = must(join(OUT, 'server', 'vendor', 'zee-rp', 'templates', 'rp11-controls.rp'), '原生元件模板') && ok;
  ok = must(join(OUT, 'server', 'scripts', 'visual-metrics.py'), '视觉指标脚本') && ok;
  ok = must(join(OUT, 'server', 'prompt', 'system.md'), 'AI 提示词') && ok;
  ok = must(join(OUT, 'server', 'prompt', 'spec.md'), 'AI 规格流水线提示词') && ok;
  ok = must(join(OUT, 'server', 'checkup', 'run-checkup.mjs'), '体检入口模块') && ok;
  ok = must(join(OUT, 'server', 'checkup', 'http.mjs'), '体检 HTTP 模块') && ok;
  ok = must(join(OUT, 'server', 'scripts', 'checkup-image.py'), '体检图片裁剪脚本') && ok;
  ok = must(join(OUT, 'server', 'scripts', 'checkup-pdf.py'), '体检 PDF 解析脚本') && ok;
  ok = must(join(OUT, 'server', 'vendor', 'pypdf', 'pypdf', '__init__.py'), 'pypdf 包') && ok;
  ok = must(join(OUT, 'server', 'vendor', 'pypdf', 'pypdf-5.1.0.dist-info', 'LICENSE'), 'pypdf 许可文件') && ok;
  ok = must(join(OUT, 'pyenv', 'python', 'python.exe'), '内置 Python') && ok;
  if (!ok) return false;

  if (existsSync(join(OUT, 'server', 'checkup', 'tests'))) {
    console.error('× server/checkup/tests 不应进安装包（测试不发布）');
    process.exitCode = 1;
    return false;
  }

  // 关键 Python 依赖在不在（Pillow 与 jsonschema 是转换必用）
  const siteDir = join(OUT, 'pyenv', 'python', 'Lib', 'site-packages');
  const hasPkg = (name) => existsSync(siteDir) && readdirSync(siteDir).some((d) => d.toLowerCase().startsWith(name));
  for (const pkg of ['pil', 'jsonschema']) {
    if (!hasPkg(pkg)) { console.error(`× Python 里没有 ${pkg}`); process.exitCode = 1; return false; }
  }

  // app.asar 白名单：已构建就校验；尚未构建时记录跳过；CI 下解析不到 @electron/asar 即失败。
  const asarCandidates = [arg('asar', '').trim(), join(ROOT, 'win', 'dist', 'win-unpacked', 'resources', 'app.asar')].filter(Boolean);
  const foundAsar = asarCandidates.find((p) => existsSync(p));
  if (foundAsar) {
    if (!verifyAsarFile(foundAsar)) return false;
  } else {
    const asarMod = resolveAsarModule();
    if (!asarMod) {
      const msg = 'asar 白名单校验（win/node_modules 未安装，解析不到 @electron/asar）';
      if (process.env.CI) { console.error('× ' + msg); process.exitCode = 1; return false; }
      console.log(`  [SKIP] ${msg}`);
      skipped.push('[SKIP] ' + msg);
    } else {
      const msg = 'asar 白名单校验（尚未构建 app.asar）';
      console.log(`  [SKIP] ${msg}`);
      skipped.push('[SKIP] ' + msg);
    }
  }
  return true;
}

// ---------- main ----------
// 独立模式：只校验 app.asar 白名单（windows.yml 构建 zip 后调用）
if (process.argv.includes('--verify-asar')) {
  const p = arg('verify-asar', '').trim();
  if (!p) {
    console.error('× --verify-asar 需要传入 app.asar 路径');
    process.exit(1);
  }
  const ok = verifyAsarFile(resolve(p));
  process.exit(ok ? 0 : 1);
}

if (!PY_SRC || !existsSync(PY_SRC)) {
  console.error('× 没给 --python（应为含 python.exe 的 CPython 安装目录）');
  process.exit(1);
}
if (!CHROME_SRC) {
  console.log('· 不带内置浏览器（Windows 版复用外壳的 Chromium）');
}

console.log(`输出目录 ${OUT}`);
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

copyServer();
copyPython();
copyChrome();

if (!verify()) process.exit(1);

console.log(`\n完成：${files} 个文件 / ${(bytes / 1048576).toFixed(1)} MB`);

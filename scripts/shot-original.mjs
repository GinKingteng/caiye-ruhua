#!/usr/bin/env node
// 把 HTML 用真实浏览器渲染成一张可以跟转换产物比对的截图（1440x900，1 倍图）。
//
// 浏览器只认随「裁页入画」携带的 headless shell，不用系统 Chrome：
// 不同机器上的 Chrome 版本不一样，拿它当基准，比出来的分数就不可复现。
//
// 用法：
//   node scripts/shot-original.mjs tests/fixtures/table-basic.html
//   node scripts/shot-original.mjs --all
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const FIXTURE_DIR = join(ROOT, 'tests', 'fixtures');
const SHOT_DIR = join(ROOT, 'tests', 'shots');
const CDP_MODULE = join(ROOT, 'vendor', 'zee-rp', 'studio', 'cdp.mjs');

// 视口固定，M1 的两个输入必须是同一把尺子
const VIEWPORT = { width: 1440, height: 900, dpr: 1 };
// 页面稳定后再等这么久，避免截到字体没换行、图表刚画一半的中间态
const SETTLE_MS = 350;

const APP_CHROME = '/Applications/裁页入画.app/Contents/Resources/chrome';
const CHROME_CANDIDATES = [
  process.env.PROTO_CHROME, // 换安装位置时的逃生口
  join(APP_CHROME, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
  join(APP_CHROME, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
  join(APP_CHROME, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
].filter(Boolean);

function findBundledChrome() {
  return CHROME_CANDIDATES.find(p => existsSync(p)) || '';
}

async function loadCdp() {
  const chrome = findBundledChrome();
  if (!chrome) {
    throw new Error(
      '找不到随应用携带的浏览器。期望位置：\n  ' + CHROME_CANDIDATES[0] +
      '\n可以用 PROTO_CHROME=/path/to/chrome-headless-shell 指定。',
    );
  }
  // cdp.mjs 的 CHROME_BIN 排在包内路径之后、系统 Chrome 之前，
  // 所以这里先设环境变量，再动态 import —— 静态 import 会读到未设置的值。
  process.env.CHROME_BIN = chrome;
  return import(pathToFileURL(CDP_MODULE).href);
}

/** 从 PNG 头里读宽高，用来当场确认截图尺寸没跑偏 */
function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function waitForStable(session) {
  await session.evaluate(`(async () => {
    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch {}
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return document.readyState;
  })()`);
  await new Promise(r => setTimeout(r, SETTLE_MS));
}

async function shootOne(cdp, file) {
  const abs = resolve(file);
  if (!existsSync(abs)) throw new Error(`样本不存在：${file}`);
  const name = basename(abs).replace(/\.html?$/i, '');
  const out = join(SHOT_DIR, `${name}-origin.png`);

  const session = await cdp.openPage('about:blank');
  let size = null;
  try {
    await session.navigate(pathToFileURL(abs).href);
    await waitForStable(session);
    const png = await session.screenshot({ format: 'png' });
    size = pngSize(png);
    if (!size) throw new Error('截图不是有效 PNG');
    if (size.width !== VIEWPORT.width || size.height !== VIEWPORT.height) {
      throw new Error(`截图尺寸 ${size.width}x${size.height}，应为 ${VIEWPORT.width}x${VIEWPORT.height}`);
    }
    writeFileSync(out, png);
  } finally {
    await session.close();
  }
  return { name, out, ...size };
}

function listFixtures() {
  return readdirSync(FIXTURE_DIR)
    .filter(f => /\.html?$/i.test(f))
    .sort()
    .map(f => join(FIXTURE_DIR, f));
}

async function main() {
  const args = process.argv.slice(2);
  const targets = args.includes('--all')
    ? listFixtures()
    : args.filter(a => !a.startsWith('--'));

  if (!targets.length) {
    console.error('用法：node scripts/shot-original.mjs <a.html> [b.html ...] | --all');
    process.exitCode = 2;
    return;
  }

  mkdirSync(SHOT_DIR, { recursive: true });
  const { launchChrome } = await loadCdp();
  const cdp = await launchChrome({ headless: true, ...VIEWPORT });
  const failed = [];
  try {
    for (const file of targets) {
      try {
        const r = await shootOne(cdp, file);
        console.log(`[shot] ${r.name.padEnd(12)} ${r.out}  ${r.width}x${r.height}`);
      } catch (err) {
        failed.push(file);
        console.error(`[shot] 失败 ${file}: ${err.message}`);
      }
    }
  } finally {
    await cdp.close();
  }
  if (failed.length) process.exitCode = 1;
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});

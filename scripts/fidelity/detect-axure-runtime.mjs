#!/usr/bin/env node
// M7b 运行时探测：本机能否用 Axure 官方程序集无头导出官方 HTML 并用 Chrome 截图。
//
// 只读探测：不启动 Axure GUI、不改任何文件、不读取用户文档/授权/配置。
// 原理与 vendor/zee-rp/tools/native-assembly/bridge.mjs 的 buildWorker/identify 对齐：
//   - 需要本机 dotnet SDK（Roslyn csc.dll 用来编译 Worker.cs）
//   - 需要已安装的 Axure RP 9 或 11（版本白名单 SHA-256 与 MVID 校验，见 bridge.mjs:17-28）
//   - RP9 运行时走 App 自带 mono-6.8.0.105-s1（bridge.mjs:44,120-123）；RP11 需要
//     Microsoft.AspNetCore.App >= 8（bridge.mjs:129-134）
//   - 需要本机 Chrome/Chromium（vendor/zee-rp/studio/cdp.mjs findChromeExecutable）用于截图
// 任一必要条件缺失 → 该版本 usable=false，调用方必须记 not-run（不得当 pass）。
//
// 用法：node scripts/fidelity/detect-axure-runtime.mjs   （总是输出 JSON，退出码 0）
// 也可被 import：export function detectAxureRuntime()。

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

// 与 vendor/zee-rp/tools/native-assembly/bridge.mjs:17-28 的 profiles 保持一致。
// 只用于探测判定；真正导出时 bridge.mjs 自己还会再校验一次 SHA-256 与 MVID。
export const AXURE_PROFILES = {
  9: {
    build: '9.0.0.3754',
    mvid: '2d412208-b31e-413e-9b68-fb5ea6830f64',
    sha256: '0f40edf1b8f5e4db8f999abd76e186157a457056b14a161cf53f514b2646abe1',
    workerArch: 'X64',
    fontFamily: 'NunitoSans',
    needsMono: true,
  },
  11: {
    build: '11.0.0.4137',
    mvid: '2743c1df-a331-4cd0-9018-a9ef9e36c143',
    sha256: 'e50b2ce406eee5e5666ae02c74694ec1be99310ae4a4e19de9d4aba1c37ed8a8',
    workerArch: 'Arm64',
    fontFamily: 'Inter',
    needsMono: false,
  },
};

function run(cmd, args, timeout = 20000) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true });
    return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? String(r.error.message || r.error) : null };
  } catch (e) {
    return { ok: false, status: -1, stdout: '', stderr: '', error: String(e && e.message || e) };
  }
}

// 与 bridge.mjs:30-33 完全同序的 dotnet 定位（显式 ZEE_DOTNET > PATH > homebrew > /usr/local/share > ~/.dotnet > 'dotnet'）。
export function locateDotnet() {
  if (process.env.ZEE_DOTNET) return { path: process.env.ZEE_DOTNET, source: 'ZEE_DOTNET' };
  const candidates = [];
  if (process.platform === 'darwin') {
    for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
      candidates.push({ path: join(dir, 'dotnet'), source: 'PATH' });
    }
    candidates.push(
      { path: '/opt/homebrew/bin/dotnet', source: 'homebrew' },
      { path: '/usr/local/share/dotnet/dotnet', source: '/usr/local/share/dotnet' },
      { path: join(homedir(), '.dotnet/dotnet'), source: '~/.dotnet' },
    );
  }
  const hit = candidates.find(c => existsSync(c.path));
  return hit || { path: 'dotnet', source: 'PATH-fallback' };
}

export function detectDotnet() {
  const loc = locateDotnet();
  const exists = loc.path === 'dotnet' ? Boolean(run('dotnet', ['--version']).ok) : existsSync(loc.path);
  const out = { path: loc.path, source: loc.source, exists, version: null, sdks: [], sdkFromBridgePerspective: null, cscOk: false, sdksOk: false, runtimes: [], aspNetCoreApp: [], aspNetCoreOk: false, error: null };
  if (!exists) return out;

  const ver = run(loc.path, ['--version']);
  if (ver.ok) out.version = ver.stdout.trim();

  const sdk = run(loc.path, ['--list-sdks']);
  if (sdk.ok) {
    out.sdkLines = sdk.stdout.trim().split(/\r?\n/).filter(Boolean);
    out.sdks = out.sdkLines.map(line => /^(\d+(?:\.\d+){2}[^ ]*) \[(.+)\]$/.exec(line)).filter(Boolean).map(m => ({ version: m[1], path: m[2] }));
    // bridge 取最后一行 SDK，用 <sdkPath>/<sdkVersion>/Roslyn/bincore/csc.dll
    const last = out.sdks.at(-1);
    if (last) {
      const csc = join(last.path, last.version, 'Roslyn', 'bincore', 'csc.dll');
      out.cscOk = existsSync(csc);
      out.sdkFromBridgePerspective = { version: last.version, csc };
    }
    out.sdksOk = Boolean(last) && out.cscOk;
  } else {
    out.error = sdk.stderr.trim() || sdk.error || 'dotnet --list-sdks failed';
  }

  const rt = run(loc.path, ['--list-runtimes']);
  if (rt.ok) {
    out.runtimeLines = rt.stdout.trim().split(/\r?\n/).filter(Boolean);
    out.runtimes = out.runtimeLines.map(line => /^(\S+) (\d+\.\d+\.\d+[^ ]*) \[(.+)\]$/.exec(line)).filter(Boolean).map(m => ({ name: m[1], version: m[2], path: m[3] }));
    const asp = out.runtimes.filter(r => r.name === 'Microsoft.AspNetCore.App' && Number(r.version.split('.')[0]) >= 8);
    out.aspNetCoreApp = asp.map(r => r.version);
    out.aspNetCoreOk = asp.length > 0;
  } else if (!out.error) {
    out.error = rt.stderr.trim() || rt.error || 'dotnet --list-runtimes failed';
  }
  return out;
}

function detectChrome() {
  return import('../../vendor/zee-rp/studio/cdp.mjs')
    .then(m => {
      try { const p = m.findChromeExecutable(); return { ok: true, path: p }; }
      catch (e) { return { ok: false, path: null, error: String(e && e.message || e) }; }
    })
    .catch(e => ({ ok: false, path: null, error: String(e && e.message || e) }));
}

function sha256File(file) {
  try { return createHash('sha256').update(readFileSync(file)).digest('hex'); } catch { return null; }
}

async function detectAxureVersion(version, dotnet) {
  const profile = AXURE_PROFILES[version];
  const out = {
    version, appPath: null, appExists: false, managed: null, entry: null, entryExists: false,
    expectedSha256: profile.sha256, sha256: null, shaMatch: false,
    build: profile.build, mvid: profile.mvid, workerArch: profile.workerArch,
    processArch: process.arch, archOk: process.arch === 'arm64',
    fonts: { family: profile.fontFamily, ok: false, files: [] },
    mono: null, dotnetSdkOk: dotnet.sdksOk, dotnetAspNetCoreOk: dotnet.aspNetCoreOk,
    ready: false, missing: [],
  };
  let installation;
  try {
    const { locateInstallation } = await import('../../vendor/zee-rp/tools/native-assembly/bridge.mjs');
    installation = locateInstallation(version);
  } catch (e) {
    out.missing.push('无法调用 vendor bridge 定位 Axure 安装：' + String(e && e.message || e));
    return out;
  }
  out.appPath = installation.root;
  out.managed = installation.managed;
  out.entry = installation.entry;
  out.appExists = existsSync(installation.root);
  out.entryExists = existsSync(installation.entry);
  if (!out.entryExists) {
    out.missing.push(`Axure RP${version} 程序集缺失：${installation.entry}（需安装 Axure RP ${version}.app 或设 AXURE_APP_RP${version}）`);
  } else {
    out.sha256 = sha256File(installation.entry);
    out.shaMatch = out.sha256 === profile.sha256;
    if (!out.shaMatch) out.missing.push(`Axure RP${version} 程序集 SHA-256 不在 bridge 白名单（期望 ${profile.sha256}，实际 ${out.sha256}）——未验证的构建不导出`);
  }
  if (!out.archOk) out.missing.push(`macOS bridge 只在 Apple Silicon 上验证过（当前 arch=${process.arch}）`);
  if (process.platform !== 'darwin') out.missing.push(`macOS bridge 仅支持 darwin（当前 ${process.platform}）`);

  // 字体：Worker.cs LoadThemeFonts 用 resources/Fonts/<family>-*.ttf（RP9 NunitoSans / RP11 Inter）
  try {
    const dir = join(installation.resources, 'Fonts');
    const files = readdirSync(dir).filter(f => f.startsWith(profile.fontFamily + '-') && f.toLowerCase().endsWith('.ttf'));
    out.fonts.files = files.slice(0, 8);
    out.fonts.ok = files.length > 0;
    if (!out.fonts.ok) out.missing.push(`Axure RP${version} 主题字体缺失：${dir}/${profile.fontFamily}-*.ttf`);
  } catch (e) {
    out.missing.push(`读取 Axure RP${version} Fonts 目录失败：${String(e && e.message || e)}`);
  }

  if (profile.needsMono) {
    const monoRoot = installation.mono;
    const monoBin = monoRoot && join(monoRoot, 'bin', 'mono-sgen');
    out.mono = { path: monoRoot, exists: Boolean(monoRoot && existsSync(monoRoot)), monoSgen: Boolean(monoBin && existsSync(monoBin)) };
    if (!out.mono.monoSgen) out.missing.push(`RP9 需要 App 自带 mono：${monoBin} 不存在`);
  }
  if (!dotnet.sdksOk) out.missing.push('缺本机 .NET SDK（bridge 需要 csc.dll 编译 Worker.cs；bridge.mjs:111-115）');
  if (!profile.needsMono && !dotnet.aspNetCoreOk) out.missing.push('RP11 需要 Microsoft.AspNetCore.App >= 8 运行时（bridge.mjs:129-134）');

  out.ready = out.entryExists && out.shaMatch && out.archOk && process.platform === 'darwin' && out.fonts.ok && dotnet.sdksOk && (profile.needsMono ? out.mono.monoSgen : dotnet.aspNetCoreOk);
  out.missing = [...new Set(out.missing)];
  return out;
}

export async function detectAxureRuntime() {
  const dotnet = detectDotnet();
  const chrome = await detectChrome();
  const axure = {};
  for (const v of [9, 11]) axure[v] = await detectAxureVersion(v, dotnet);
  const usable = { 9: axure[9].ready && chrome.ok, 11: axure[11].ready && chrome.ok };
  for (const v of [9, 11]) {
    if (axure[v].ready && !chrome.ok) axure[v].missing.push('缺 Chrome/Chromium（截图用）：' + (chrome.error || '未找到'));
  }
  return {
    tool: 'detect-axure-runtime',
    generatedAt: new Date().toISOString(),
    platform: { os: process.platform, arch: process.arch, node: process.version },
    dotnet,
    chrome,
    axure,
    usable,
    anyUsable: usable[9] || usable[11],
    notes: [
      'usable[v]=true 表示理论上能跑 M7b 官方导出+截图（仍需实测一次）；任一 false 的版本调用方必须记 not-run。',
      '不探测也不读取 Axure 授权/配置；授权问题会在导出阶段以 Axure 自己的报错出现。',
    ],
  };
}

function main() {
  detectAxureRuntime().then(r => {
    process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    process.exit(0);
  }).catch(e => {
    process.stdout.write(JSON.stringify({ tool: 'detect-axure-runtime', error: String(e && e.stack || e), anyUsable: false, usable: { 9: false, 11: false } }, null, 2) + '\n');
    process.exit(0);
  });
}

const invokedDirectly = (() => {
  try { return process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1])); } catch { return false; }
})();
if (invokedDirectly) main();

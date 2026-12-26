import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const chrome = require('../win/window-chrome.js');

test('Windows 使用自绘顶栏，给原生最小化/最大化/关闭按钮留出位置', () => {
  const o = chrome.windowChromeOptions('win32', 'light');
  assert.equal(o.titleBarStyle, 'hidden');
  assert.deepEqual(o.titleBarOverlay, { color: '#FFFFFF', symbolColor: '#5A626E', height: 56 });
  assert.equal(o.backgroundColor, '#F4F5F7');
  assert.equal(o.autoHideMenuBar, true);
});

test('深色主题与浅色主题的标题栏配色跟随前端变量且不同', () => {
  const light = chrome.titleBarOverlayForTone('light');
  const dark = chrome.titleBarOverlayForTone('dark');
  assert.notEqual(light.color, dark.color);
  assert.notEqual(dark.symbolColor, '#5A626E');
  assert.equal(light.height, 56);
  assert.equal(dark.height, 56);
  assert.equal(chrome.windowChromeOptions('win32', 'dark').backgroundColor, '#16181C');
});

test('非法主题值回退浅色，非 Windows 平台不添加自绘标题栏选项', () => {
  assert.equal(chrome.normalizeTone(''), 'light');
  assert.equal(chrome.normalizeTone('dark'), 'dark');
  assert.deepEqual(chrome.windowChromeOptions('darwin', 'dark'), {});
});

test('仅 macOS 安装应用菜单，Windows 移除全部原生菜单', () => {
  assert.equal(chrome.shouldInstallAppMenu('win32'), false);
  assert.equal(chrome.shouldInstallAppMenu('darwin'), true);
  const main = readFileSync(new URL('../win/main.js', import.meta.url), 'utf8');
  assert.match(main, /if \(!shouldInstallAppMenu\(process\.platform\)\)\s*\{[\s\S]*?Menu\.setApplicationMenu\(null\)/);
  assert.match(main, /\.\.\.chrome/);
  assert.match(main, /shell:theme-changed/);
});

test('打包白名单包含窗口外观模块，避免安装包里运行时缺模块', () => {
  const yml = readFileSync(new URL('../win/electron-builder.yml', import.meta.url), 'utf8');
  assert.match(yml, /^\s*-\s*window-chrome\.js\s*$/m);
  const pack = readFileSync(new URL('../scripts/pack-win.mjs', import.meta.url), 'utf8');
  assert.match(pack, /'window-chrome\.js'/);
});

test('前端主题切换通过预加载桥通知主进程，且 Windows 标记在预加载阶段落上', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /nh\.themeChanged\.postMessage\(dark \? 'dark' : 'light'\)/);
  const pre = readFileSync(new URL('../win/preload.js', import.meta.url), 'utf8');
  assert.match(pre, /classList\.add\('is-win'\)/);
  assert.match(pre, /ipcRenderer\.send\('shell:theme-changed'/);
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /html\.is-win header\{padding-right:152px;background:var\(--card\)/);
  assert.match(html, /app\.js\?v=20261226a/);
});

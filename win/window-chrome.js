// 裁页入画 · Windows 窗口外观
//
// 用一个模块保存窗口 chrome 配置：主进程用它创建/更新窗口，打包脚本用同一份
// 颜色与高度约定；以后调外观只改这里。
'use strict';

const TITLEBAR_HEIGHT = 56;

// 与 public/index.html 的 :root / [data-theme="dark"] 变量保持一致。
const TONES = {
  light: { color: '#FFFFFF', symbolColor: '#5A626E', pageBg: '#F4F5F7' },
  dark: { color: '#1E2126', symbolColor: '#A4ACB6', pageBg: '#16181C' },
};

function normalizeTone(value) {
  return value === 'dark' ? 'dark' : 'light';
}

function titleBarOverlayForTone(tone) {
  const t = TONES[normalizeTone(tone)];
  return { color: t.color, symbolColor: t.symbolColor, height: TITLEBAR_HEIGHT };
}

// 只在 Windows 使用单独的标题栏：隐藏原生标题栏/菜单，把最小化、最大化、
// 关闭按钮叠到应用自己的 56px 顶栏上。macOS 的窗口外观保持原样。
function windowChromeOptions(platform, tone) {
  if (platform !== 'win32') return {};
  const t = TONES[normalizeTone(tone)];
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlayForTone(tone),
    backgroundColor: t.pageBg,
    autoHideMenuBar: true,
  };
}

// 只有 macOS 保留系统应用菜单栏；Windows 用无菜单的极简顶栏，编辑快捷键由
// win/main.js 的 before-input-event 兜底。
function shouldInstallAppMenu(platform) {
  return platform === 'darwin';
}

module.exports = {
  TITLEBAR_HEIGHT,
  TONES,
  normalizeTone,
  titleBarOverlayForTone,
  windowChromeOptions,
  shouldInstallAppMenu,
};

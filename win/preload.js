// 页面与外壳之间的桥（与 mac 版 window.webkit.messageHandlers 同一套约定）。
// 页面里只认两条消息：
//   window.webkit.messageHandlers.pickDir.postMessage('')      → 弹目录选择器
//   window.webkit.messageHandlers.taskState.postMessage({running:n}) → 告诉外壳还有几个任务在转
//   window.webkit.messageHandlers.langChanged.postMessage('en-US'|'zh-CN') → 界面语言变化时同步原生菜单
//   window.webkit.messageHandlers.themeChanged.postMessage('dark'|'light') → 同步 Windows 顶栏配色
'use strict';

const { ipcRenderer } = require('electron');

const handlers = {
  pickDir: {
    postMessage: () => ipcRenderer.send('shell:pick-dir'),
  },
  langChanged: {
    postMessage: (payload) => ipcRenderer.send('shell:lang-changed', String(payload || '')),
  },
  themeChanged: {
    postMessage: (payload) => ipcRenderer.send('shell:theme-changed', payload === 'dark' ? 'dark' : 'light'),
  },
  taskState: {
    postMessage: (payload) => {
      // 页面偶尔会传非对象形状，统一收成 {running:n}
      const n = payload && typeof payload === 'object' ? payload.running : payload;
      ipcRenderer.send('shell:task-state', { running: Number(n) || 0 });
    },
  },
};

// Chromium 自带一个 window.webkit（老 WebKit 兼容层），只往上补 messageHandlers，别整个替换。
// 万一它不是可写的普通属性，退一步整个换成只有一个 messageHandlers 的对象——
// 页面只用这两条消息，替换掉不影响功能。
function install() {
  if (!window.webkit) {
    Object.defineProperty(window, 'webkit', { value: {}, writable: true, configurable: true });
  }
  if (!window.webkit.messageHandlers) {
    window.webkit.messageHandlers = {};
  }
  Object.assign(window.webkit.messageHandlers, handlers);
}

// 在首屏绘制前打上 Windows 标记：顶栏给原生窗口按钮留出右侧安全区，
// 字体与滚动条也换成 Windows 上更干净的样式。
function markPlatform() {
  try {
    if (process.platform === 'win32') document.documentElement.classList.add('is-win');
  } catch (_) {}
}

try {
  install();
} catch (_) {
  try {
    Object.defineProperty(window, 'webkit', {
      value: { messageHandlers: handlers },
      writable: true,
      configurable: true,
    });
  } catch (_) {
    // 到这里就没招了，页面会因为拿不到 messageHandlers 自行降级
  }
}
markPlatform();
try { window.addEventListener('DOMContentLoaded', markPlatform, { once: true }); } catch (_) {}

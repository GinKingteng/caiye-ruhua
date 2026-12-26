// 裁页入画 · Windows 外壳
//
// 和 mac 版（mac/ProtoStudio.swift）做同一件事：
//   1. 拿包里的 node 起 server.mjs（这里用 electron.exe 自身当 node，省一份运行时）；
//   2. 轮询 /api/health，等服务就绪再把它换成真页面；
//   3. 接住页面里 window.webkit.messageHandlers 的两条消息（选目录、任务数），
//      退出前若还有任务在转，先问一句。
//
// 页面本身（Resources/server/public）不改一行，mac 与 Windows 共用同一份前端。
'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createCheckupShell } = require('./shell-checkup.js');
const {
  normalizeTone,
  titleBarOverlayForTone,
  windowChromeOptions,
  shouldInstallAppMenu,
} = require('./window-chrome.js');

const PORT = Number(process.env.PORT || 7788);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_TITLE = '裁页入画';
const APP_TITLE_EN = 'Proto Studio';
let appLang = 'zh-CN';
function T(zh, en) { return appLang === 'en-US' ? en : zh; }
function appTitle() { return T(APP_TITLE, APP_TITLE_EN); }
// 语言来源与 server 一致：config.json 的 language；auto/缺失时跟随系统语言（app.getLocale 需在 app ready 后调用）。
function detectAppLang() {
  try {
    const dataDir = process.env.PROTO_DATA || path.join(process.env.LOCALAPPDATA || path.join(app.getPath('userData'), '..'), '裁页入画');
    const raw = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
    const v = (JSON.parse(raw) || {}).language;
    if (v === 'en-US') return 'en-US';
    if (v === 'zh-CN') return 'zh-CN';
  } catch {}
  try { if (String(app.getLocale() || '').toLowerCase().startsWith('en')) return 'en-US'; } catch {}
  return 'zh-CN';
}
// --selftest：起完整窗口跑一遍自检（页面是否真的起来了、两条桥通不通），结果落文件并按结果退出。
// CI 和真机排障都用得着；正常启动不受影响。
const SELFTEST = process.argv.includes('--selftest');

let win = null;
let serverProc = null;
let runningTasks = 0;
let isShuttingDown = false;
let restarts = [];          // 引擎自动重启的时间戳（60 秒窗口）

// 转换引擎原本要自带一份无头浏览器（整个 Chromium，占了包里一大半）。Windows 上外壳
// 本身就是 Electron，自带 Chromium，没必要再放一份：这里开一个 DevTools 端口，
// server 启动时拿 CAIYE_CDP_ENDPOINT 连过来，复用一个隐藏窗口完成渲染与测量。
// 0 = 让系统挑空闲端口，实际端口由 Electron 写进 userData/DevToolsActivePort。
app.commandLine.appendSwitch('remote-debugging-port', '0');
let confirmingClose = false;
let logPath = null;

// ---------- 日志：排障时能翻出到底哪一步没起来 ----------
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  try { console.log(line); } catch {}
  try {
    if (!logPath) logPath = path.join(app.getPath('userData'), 'proto-studio.log');
    fs.appendFileSync(logPath, line + '\n');
  } catch {}
}

// ---------- 服务端在哪 ----------
// 打包后：<安装目录>/resources/server；开发时：仓库根目录（win/ 的上一层）。
function resolveServerDir() {
  const packaged = path.join(process.resourcesPath || '', 'server');
  if (fs.existsSync(path.join(packaged, 'server.mjs'))) return packaged;
  const dev = path.resolve(__dirname, '..');
  if (fs.existsSync(path.join(dev, 'server.mjs'))) return dev;
  return packaged;
}

// ---------- 转换用的隐藏窗口 ----------
// server 的转换流程需要一个能导航、能读 DOM 的页面；Electron 不允许远程新开标签页，
// 所以外壳预先开好一个隐藏窗口，server 连过来复用这一页。
let workerWin = null;
let cdpEndpoint = '';
// 体检专用隐藏窗口 + 控制口（/set-out、/print-pdf），见 win/shell-checkup.js
let checkupShell = null;

// 网页里的 window.open / target=_blank 不允许凭空弹出 Electron 原生窗口。
// 隐藏转换窗口一律拒绝；主窗口只有明确的站外 http(s) 链接交给系统浏览器打开。
function guardWindowOpen(webContents, opts = {}) {
  if (!webContents || typeof webContents.setWindowOpenHandler !== 'function') return;
  webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(String(url || ''));
      const base = new URL(BASE);
      const isHttp = u.protocol === 'http:' || u.protocol === 'https:';
      if (opts.external && isHttp && u.origin !== base.origin) {
        shell.openExternal(u.toString()).catch(() => {});
      }
    } catch {}
    return { action: 'deny' };
  });
}

async function startWorkerWindow() {
  workerWin = new BrowserWindow({
    show: false,
    width: 1440,
    height: 900,
    title: 'caiye-worker',
    webPreferences: {
      backgroundThrottling: false,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      spellcheck: false,
    },
  });
  // 转换时页面脚本/链接可能尝试新开窗口（如 target=_blank 的登录页），
  // 隐藏窗口绝对不能真的弹到桌面上，否则会反复冒出游离窗口。
  guardWindowOpen(workerWin.webContents);
  // 标题是 server 认出这个窗口的唯一线索（导航到别处后标题会变，server 会记住页面 id）
  await workerWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<!doctype html><title>caiye-worker</title><body></body>'
  ));
  log('转换窗口就绪');
}

async function readDevToolsPort(timeoutMs = 8000) {
  const file = path.join(app.getPath('userData'), 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const first = String(fs.readFileSync(file, 'utf8')).split(/\r?\n/)[0].trim();
      const port = Number(first);
      if (port > 0) return port;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return 0;
}

// ---------- 起服务 ----------
async function portInUse(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function startServer() {
  const dir = resolveServerDir();
  if (!fs.existsSync(path.join(dir, 'server.mjs'))) {
    throw new Error(`找不到服务端程序：${path.join(dir, 'server.mjs')}`);
  }
  log('启动服务', dir);
  serverProc = spawn(process.execPath, ['server.mjs'], {
    cwd: dir,
    windowsHide: true,
    // ELECTRON_RUN_AS_NODE：让 electron.exe 以纯 node 模式跑，不进窗口逻辑
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(PORT),
      PROTO_LOCAL: '1',
      // 空串时 server 回退到内置浏览器（开发机没这层也没关系）
      CAIYE_CDP_ENDPOINT: cdpEndpoint,
      // Windows 没有 Info.plist：把外壳版本传给 server，关于页/检查更新才能显示真实版本
      CAIYE_VERSION: app.getVersion(),
      PROTO_UI_LANG: appLang,
      // 体检 PDF 由外壳隐藏窗口打印：控制口地址 + 一次性令牌（就绪时才传）
      ...(checkupShell && checkupShell.controlUrl
        ? { CAIYE_SHELL_CONTROL: checkupShell.controlUrl, CAIYE_SHELL_TOKEN: checkupShell.token }
        : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (b) => log('[srv]', String(b).trimEnd()));
  serverProc.stderr.on('data', (b) => log('[srv:err]', String(b).trimEnd()));
  serverProc.on('exit', (code, signal) => {
    log(`服务退出 code=${code} signal=${signal}`);
    if (isShuttingDown) return;
    // 引擎偶尔会因为一次转换崩掉；60 秒内最多自动拉三次，再多就是真坏了，
    // 一直重启只会让用户看到无限闪烁的加载页。
    const now = Date.now();
    restarts = restarts.filter((t) => now - t < 60000);
    if (restarts.length >= 3) {
      dialog.showMessageBox({
        type: 'error',
        title: APP_TITLE,
        message: T('本地引擎反复退出', 'The local engine keeps exiting'),
        detail: T(`一分钟内退出了 ${restarts.length + 1} 次，不再自动重启。\n日志：${logPath}`, `It exited ${restarts.length + 1} times within a minute, so auto-restart is paused.\nLog: ${logPath}`),
      }).catch(() => {});
      return;
    }
    restarts.push(now);
    log(`准备第 ${restarts.length} 次自动重启`);
    setTimeout(() => {
      if (isShuttingDown) return;
      try {
        startServer();
        waitReadyUntilReady().then((ok) => {
          if (ok && win && !win.isDestroyed()) {
            // 与 mac 的 engineResumed 对齐：页面本来就来自本服务时不重载，
            // 刷新/轮询会自然接上，别把用户当前正在看的页面冲掉。
            const cur = String(win.webContents.getURL() || '');
            if (!cur.startsWith(BASE)) {
              log('引擎已恢复，重新载入页面');
              win.loadURL(BASE);
            } else {
              log('引擎已恢复，页面保持现状');
            }
          }
        });
      } catch (e) {
        log('自动重启失败', String(e));
      }
    }, 1200);
  });
}

function stopCheckupShell() {
  const s = checkupShell;
  checkupShell = null;
  if (!s) return;
  try { s.stop().catch(() => {}); } catch {}
}

function stopServer() {
  const p = serverProc;
  serverProc = null;
  if (!p || p.killed) return;
  try {
    if (process.platform === 'win32') {
      // 先通知后端同步写 exit 事件（匿名使用统计），再做强制收树：taskkill 后 Node 没机会跑退出钩子。
      try {
        spawnSync('curl.exe', ['-s', '-m', '2', '-X', 'POST', BASE + '/api/usage-exit'], { windowsHide: true, timeout: 3000, stdio: 'ignore' });
      } catch {}
      // server 会再拉 python/chrome，整棵树一起收，别留孤儿进程
      spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    } else {
      p.kill('SIGTERM');
    }
  } catch (e) { log('停止服务失败', String(e)); }
}

// ---------- 探活 ----------
function probe(pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(BASE + pathname, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.on('error', () => resolve(0));
  });
}

async function waitReadyUntilReady() {
  // 服务就绪探针用 /api/health（轻量、无需令牌；/api/doctor 需要页面令牌）
  for (let i = 0; i < 60; i++) {
    if (isShuttingDown) return false;
    const code = await probe('/api/health');
    if (code === 200) return true;
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

// ---------- 窗口 ----------
let windowTone = nativeTheme && nativeTheme.shouldUseDarkColors ? 'dark' : 'light';

function splashHtml() {
  const dark = windowTone === 'dark';
  const bg = windowChromeOptions(process.platform, windowTone).backgroundColor || (dark ? '#16181C' : '#f7f8f6');
  const fg = dark ? '#E7EAEE' : '#1f2328';
  const dot = dark ? '#7B838F' : '#8a929b';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    html,body{height:100%;margin:0}
    body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;
      font-family:"Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;background:${bg};color:${fg};
      -webkit-user-select:none}
    .t{font-size:19px;font-weight:600;letter-spacing:.08em}
    .dots{display:flex;gap:7px}
    .dots i{width:7px;height:7px;border-radius:50%;background:${dot};animation:b 1.1s infinite ease-in-out}
    .dots i:nth-child(2){animation-delay:.16s}.dots i:nth-child(3){animation-delay:.32s}
    @keyframes b{0%,80%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-4px)}}
  </style></head><body><div class="t">${appTitle()}</div><div class="dots"><i></i><i></i><i></i></div></body></html>`;
}

// Windows 自绘顶栏后原生菜单被移除，编辑快捷键要在主进程补齐；
// Ctrl+R / Ctrl+0 也由这里负责，保证 Windows 上的行为不因去菜单而退化。
function applyWindowChrome(tone) {
  windowTone = normalizeTone(tone);
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return;
  try { win.setTitleBarOverlay(titleBarOverlayForTone(windowTone)); } catch (_) {}
  try {
    const opts = windowChromeOptions('win32', windowTone);
    if (opts.backgroundColor) win.setBackgroundColor(opts.backgroundColor);
  } catch (_) {}
}

function createWindow() {
  const chrome = windowChromeOptions(process.platform, windowTone);
  win = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1080,
    minHeight: 720,
    title: appTitle(),
    backgroundColor: '#f7f8f6',
    show: false,
    autoHideMenuBar: false,
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    ...chrome,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      // 页面靠 window.webkit.messageHandlers 跟外壳说话（与 mac 同一套约定），
      // 这条桥要在页面世界直接挂上去，所以关掉上下文隔离。
      contextIsolation: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  // 主窗口也不允许网页自己开系统级新窗口；站外链接交给默认浏览器。
  guardWindowOpen(win.webContents, { external: true });

  // 页面自带的快捷键（重新载入 / 实际大小）在菜单里；这里再兜一层浏览器行为
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    if (!mod || input.alt) return;
    const key = String(input.key || '').toLowerCase();
    // Windows 无应用菜单时，Chromium 不会替页面处理这些编辑快捷键。
    if (process.platform !== 'darwin') {
      if (input.shift && key === 'z') { win.webContents.redo(); e.preventDefault(); return; }
      if (input.shift) return;
      if (key === 'c') { win.webContents.copy(); e.preventDefault(); return; }
      if (key === 'v') { win.webContents.paste(); e.preventDefault(); return; }
      if (key === 'x') { win.webContents.cut(); e.preventDefault(); return; }
      if (key === 'a') { win.webContents.selectAll(); e.preventDefault(); return; }
      if (key === 'z') { win.webContents.undo(); e.preventDefault(); return; }
      if (key === 'y') { win.webContents.redo(); e.preventDefault(); return; }
    }
    if (key === 'r') { win.webContents.reloadIgnoringCache(); e.preventDefault(); }
    if (key === '0') { win.webContents.setZoomFactor(1); e.preventDefault(); }
  });

  win.webContents.on('did-finish-load', async () => {
    const url = win.webContents.getURL();
    // 页面刷新后外壳要知道当前任务数，别让「关窗确认」失灵
    try {
      const n = await win.webContents.executeJavaScript('window.__runningCount ? window.__runningCount() : 0');
      runningTasks = Number(n) || 0;
    } catch {}
    if (SELFTEST && url.startsWith('http')) {
      await new Promise((r) => setTimeout(r, 1500));
      runSelftest();
    }
  });

  // 与 mac 的 didFailProvisionalNavigation 对齐：本地引擎连不上时给一句人话，别停在空白页
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isShuttingDown || !isMainFrame) return;
    if (code === -3) return; // ERR_ABORTED：正常跳转/刷新被替换，不是故障
    if (!String(url || '').startsWith(BASE)) return;
    dialog.showMessageBox(win, {
      type: 'error', title: appTitle(), message: T('连不上本地引擎', 'Cannot reach the local engine'),
      detail: T(`错误 ${code}：${desc}\n日志：${logPath}`, `Error ${code}: ${desc}\nLog: ${logPath}`),
    }).catch(() => {});
  });

  // 还有任务在转的时候，问一句再关（mac 版同样的文案口径）
  win.on('close', (e) => {
    if (isShuttingDown) return;
    if (runningTasks > 0 && !confirmingClose) {
      e.preventDefault();
      dialog.showMessageBox(win, {
        type: 'warning',
        title: appTitle(),
        message: T(`还有 ${runningTasks} 个任务在转`, `${runningTasks} task(s) still running`),
        detail: T('关掉就没了——已经拆到一半的页面会白等。要继续关掉吗？', 'Closing now will lose progress on pages that are half-converted. Close anyway?'),
        buttons: [T('先别关', 'Keep Working'), T('继续关', 'Close Anyway')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }).then((r) => {
        if (r.response === 1) { confirmingClose = true; win.close(); }
      }).catch(() => {});
    }
  });

  win.on('closed', () => {
    win = null;
    // 转换用的隐藏窗口还在，window-all-closed 不会触发，这里主动收尾
    if (!isShuttingDown) app.quit();
  });

  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(splashHtml()));
}

// ---------- 自检 ----------
async function runSelftest() {
  const checks = [];
  const add = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: String(detail) });
    log(`自检 ${ok ? 'OK' : 'FAIL'} ${name} ${detail}`);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    add('页面已载入', win && !win.webContents.isLoading(), win ? win.webContents.getURL() : '');
    add('窗口标题', win && (win.getTitle().includes('裁页入画') || win.getTitle().includes('Proto Studio')), win ? win.getTitle() : '');

    const page = await win.webContents.executeJavaScript(`(() => ({
      title: document.title,
      hasPick: !!(window.webkit && window.webkit.messageHandlers && typeof window.webkit.messageHandlers.pickDir.postMessage === 'function'),
      hasState: !!(window.webkit && window.webkit.messageHandlers && typeof window.webkit.messageHandlers.taskState.postMessage === 'function'),
      hasBtnPick: !!document.querySelector('#btnPick'),
      hasBtnOut: !!document.querySelector('#btnPickOut'),
      hasOutInput: !!document.querySelector('#cfgOut'),
      hasRunningCount: typeof window.__runningCount === 'function'
    }))()`);
    add('窗口内有页面', page.title.length > 0, page.title);
    add('桥 pickDir', page.hasPick);
    add('桥 taskState', page.hasState);
    add('主按钮存在', page.hasBtnPick && page.hasBtnOut && page.hasOutInput);
    add('__runningCount 可用', page.hasRunningCount);

    // 真的往外壳发一次任务数，验证 IPC 通道打通（不是只验函数存在）
    await win.webContents.executeJavaScript(
      "window.webkit.messageHandlers.taskState.postMessage({ running: 7 }); true"
    );
    await sleep(600);
    add('taskState 直达外壳', runningTasks === 7, `runningTasks=${runningTasks}`);
    await win.webContents.executeJavaScript(
      "window.webkit.messageHandlers.taskState.postMessage({ running: 0 }); true"
    );
  } catch (e) {
    add('自检过程未抛异常', false, String(e && e.message || e));
  }

  // 留一张窗口截图：自检报告说「通过」是一回事，壳里到底画成什么样得看得见
  let shot = '';
  try {
    const img = await win.webContents.capturePage();
    shot = path.join(app.getPath('userData'), 'selftest.png');
    fs.writeFileSync(shot, img.toPNG());
  } catch (e) { log('截图失败', String(e)); }

  const pass = checks.every((c) => c.ok);
  const out = { pass, checks, shot, at: new Date().toISOString() };
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'selftest.json'), JSON.stringify(out, null, 2));
  } catch {}
  try { console.log('SELFTEST_JSON:' + JSON.stringify(out)); } catch {}
  isShuttingDown = true;
  stopServer();
  app.exit(pass ? 0 : 1);
}

function buildMenu() {
  if (!shouldInstallAppMenu(process.platform)) {
    // Windows：不创建任何原生菜单（编辑 / 视图 / 窗口全部移除），
    // 顶栏交给渲染层，窗口控制按钮由 titleBarOverlay 叠在右上角。
    Menu.setApplicationMenu(null);
    return;
  }
  const isMac = process.platform === 'darwin';
  const template = [];
  if (isMac) template.push({ role: 'appMenu' });
  template.push({
    label: T('编辑', 'Edit'),
    submenu: [
      { role: 'undo', label: T('撤销', 'Undo') }, { role: 'redo', label: T('重做', 'Redo') }, { type: 'separator' },
      { role: 'cut', label: T('剪切', 'Cut') }, { role: 'copy', label: T('复制', 'Copy') }, { role: 'paste', label: T('粘贴', 'Paste') },
      { role: 'selectAll', label: T('全选', 'Select All') },
    ],
  });
  template.push({
    label: T('视图', 'View'),
    submenu: [
      { label: T('重新载入', 'Reload'), accelerator: 'CmdOrCtrl+R', click: () => win && win.webContents.reloadIgnoringCache() },
      { label: T('实际大小', 'Actual Size'), accelerator: 'CmdOrCtrl+0', click: () => win && win.webContents.setZoomFactor(1) },
      { type: 'separator' },
      { role: 'toggleDevTools', label: T('开发者工具', 'Toggle Developer Tools') },
      { role: 'togglefullscreen', label: T('全屏', 'Toggle Full Screen') },
    ],
  });
  template.push({
    label: T('窗口', 'Window'),
    submenu: [{ role: 'minimize', label: T('最小化', 'Minimize') }, { role: 'close', label: T('关闭', 'Close') }],
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- 页面与外壳之间的两条消息 ----------
ipcMain.on('shell:lang-changed', (_e, v) => {
  if (v === 'en-US' || v === 'zh-CN') {
    appLang = v;
    buildMenu();
    if (win) win.setTitle(appTitle());
  }
});

ipcMain.on('shell:theme-changed', (_e, tone) => {
  applyWindowChrome(tone);
});

ipcMain.on('shell:task-state', (_e, payload) => {
  const n = Number(payload && payload.running);
  runningTasks = Number.isFinite(n) ? n : 0;
});

ipcMain.on('shell:pick-dir', async () => {
  if (!win) return;
  try {
    const r = await dialog.showOpenDialog(win, {
      title: T('选一个文件夹存产物', 'Choose a folder for outputs'),
      buttonLabel: T('存到这里', 'Save Here'),
      properties: ['openDirectory', 'createDirectory'],
    });
    const picked = r.canceled ? '' : (r.filePaths && r.filePaths[0]) || '';
    await win.webContents.executeJavaScript(
      `window.__onPickDir && window.__onPickDir(${JSON.stringify(picked)})`
    );
  } catch (e) { log('选目录失败', String(e)); }
});

// ---------- 启动 ----------
async function boot() {
  appLang = detectAppLang();
  buildMenu();
  createWindow();

  // 转换窗口先起来，拿到 DevTools 端口再起服务，server 才知道去哪儿连
  try {
    await startWorkerWindow();
    const port = await readDevToolsPort();
    if (port > 0) {
      cdpEndpoint = `http://127.0.0.1:${port}`;
      log('转换端口', cdpEndpoint);
    } else {
      log('没拿到 DevTools 端口，转换会回退到内置浏览器');
    }
  } catch (e) {
    log('转换窗口没起来', String(e));
  }

  // 体检专用隐藏窗口与控制口：失败不阻塞启动，server 会自动降级（仅 HTML/Word，PDF 记 PDF_FAILED）
  try {
    checkupShell = createCheckupShell({
      BrowserWindow, app, ipcMain, fs, path,
      outDir: process.env.PROTO_OUT,
      log,
    });
    const info = await checkupShell.ready();
    log('体检窗口就绪', info && info.controlUrl ? info.controlUrl : '');
  } catch (e) {
    log('体检窗口没起来（PDF 导出将降级）', String(e && e.message || e));
    stopCheckupShell();
  }

  // 端口被占时 server 会直接 exit 1（这样设计是为了避免两个实例抢同一个后端），
  // 但用户只会看到「引擎没起来」。先探一次，给一句人话。
  if (await portInUse(PORT)) {
    log(`端口 ${PORT} 已被占用`);
    dialog.showMessageBox({
      type: 'error', title: APP_TITLE,
      message: T(`端口 ${PORT} 被别的程序占用了`, `Port ${PORT} is already in use by another program`),
      detail: T(`换一个端口启动：设置环境变量 PORT=7789 后再打开（或先关掉占用 ${PORT} 的程序）。`, `Start with another port: set the PORT=7789 environment variable, then open the app again (or quit the program using port ${PORT}).`),
    }).then(() => { isShuttingDown = true; app.quit(); });
    return;
  }

  try {
    startServer();
  } catch (e) {
    log('启动服务失败', String(e));
    dialog.showMessageBox({
      type: 'error', title: appTitle(), message: T('本地引擎没能启动', 'The local engine failed to start'),
      detail: String(e.message || e),
    }).then(() => app.quit());
    return;
  }

  const ready = await waitReadyUntilReady();
  if (isShuttingDown) return;
  if (!ready) {
    log('等待服务就绪超时');
    dialog.showMessageBox({
      type: 'error', title: appTitle(), message: T('本地引擎没有起来', 'The local engine did not start'),
      detail: T(`等了 40 多秒仍然连不上 ${BASE}。\n日志：${logPath}`, `Still cannot reach ${BASE} after more than 40 seconds.\nLog: ${logPath}`),
    }).then(() => { isShuttingDown = true; app.quit(); });
    return;
  }
  log('服务就绪，载入页面');
  if (win) win.loadURL(BASE);
}

// 单开一个：两个实例抢同一个端口，第二个的页面会连到第一个的后端，状态全乱
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(boot);

  app.on('window-all-closed', () => {
    isShuttingDown = true;
    stopCheckupShell();
    stopServer();
    app.quit();
  });

  app.on('before-quit', () => {
    isShuttingDown = true;
    stopCheckupShell();
    stopServer();
  });
}

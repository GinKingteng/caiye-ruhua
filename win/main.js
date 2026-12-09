// 裁页入画 · Windows 外壳
//
// 和 mac 版（mac/ProtoStudio.swift）做同一件事：
//   1. 拿包里的 node 起 server.mjs（这里用 electron.exe 自身当 node，省一份运行时）；
//   2. 轮询 /api/doctor，等服务真正就绪再把它换成真页面；
//   3. 接住页面里 window.webkit.messageHandlers 的两条消息（选目录、任务数），
//      退出前若还有任务在转，先问一句。
//
// 页面本身（Resources/server/public）不改一行，mac 与 Windows 共用同一份前端。
'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 7788);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_TITLE = '裁页入画';
// --selftest：起完整窗口跑一遍自检（页面是否真的起来了、两条桥通不通），结果落文件并按结果退出。
// CI 和真机排障都用得着；正常启动不受影响。
const SELFTEST = process.argv.includes('--selftest');

let win = null;
let serverProc = null;
let runningTasks = 0;
let isShuttingDown = false;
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

// ---------- 起服务 ----------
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
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(PORT), PROTO_LOCAL: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (b) => log('[srv]', String(b).trimEnd()));
  serverProc.stderr.on('data', (b) => log('[srv:err]', String(b).trimEnd()));
  serverProc.on('exit', (code, signal) => {
    log(`服务退出 code=${code} signal=${signal}`);
    if (!isShuttingDown) {
      // 服务自己没了 = 页面失去后端，留着窗口也没用
      dialog.showMessageBox({
        type: 'error',
        title: APP_TITLE,
        message: '本地引擎意外退出',
        detail: `退出码 ${code}${signal ? ' / ' + signal : ''}。日志：${logPath}`,
      }).catch(() => {});
    }
  });
}

function stopServer() {
  const p = serverProc;
  serverProc = null;
  if (!p || p.killed) return;
  try {
    if (process.platform === 'win32') {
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
  // 服务要先把 python 拉起来才算真就绪，/api/doctor 跑通了页面才能用
  for (let i = 0; i < 60; i++) {
    if (isShuttingDown) return false;
    const code = await probe('/api/doctor');
    if (code === 200) return true;
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

// ---------- 窗口 ----------
function splashHtml() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    html,body{height:100%;margin:0}
    body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;
      font-family:"Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;background:#f7f8f6;color:#1f2328;
      -webkit-user-select:none}
    .t{font-size:19px;font-weight:600;letter-spacing:.08em}
    .dots{display:flex;gap:7px}
    .dots i{width:7px;height:7px;border-radius:50%;background:#8a929b;animation:b 1.1s infinite ease-in-out}
    .dots i:nth-child(2){animation-delay:.16s}.dots i:nth-child(3){animation-delay:.32s}
    @keyframes b{0%,80%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-4px)}}
  </style></head><body><div class="t">${APP_TITLE}</div><div class="dots"><i></i><i></i><i></i></div></body></html>`;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1080,
    minHeight: 720,
    title: APP_TITLE,
    backgroundColor: '#f7f8f6',
    show: false,
    autoHideMenuBar: false,
    icon: path.join(__dirname, 'assets', 'icon.ico'),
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

  // 页面自带的快捷键（重新载入 / 实际大小）在菜单里；这里再兜一层浏览器行为
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    if (mod && (input.key === 'r' || input.key === 'R')) { win.webContents.reloadIgnoringCache(); e.preventDefault(); }
    if (mod && (input.key === '0')) { win.webContents.setZoomFactor(1); e.preventDefault(); }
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

  // 还有任务在转的时候，问一句再关（mac 版同样的文案口径）
  win.on('close', (e) => {
    if (isShuttingDown) return;
    if (runningTasks > 0 && !confirmingClose) {
      e.preventDefault();
      dialog.showMessageBox(win, {
        type: 'warning',
        title: APP_TITLE,
        message: `还有 ${runningTasks} 个任务在转`,
        detail: '关掉就没了——已经拆到一半的页面会白等。要继续关掉吗？',
        buttons: ['先别关', '继续关'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }).then((r) => {
        if (r.response === 1) { confirmingClose = true; win.close(); }
      }).catch(() => {});
    }
  });

  win.on('closed', () => { win = null; });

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
    add('窗口标题', win && win.getTitle().includes('裁页入画'), win ? win.getTitle() : '');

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
  const isMac = process.platform === 'darwin';
  const template = [];
  if (isMac) template.push({ role: 'appMenu' });
  template.push({
    label: '编辑',
    submenu: [
      { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
      { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' },
    ],
  });
  template.push({
    label: '视图',
    submenu: [
      { label: '重新载入', accelerator: 'CmdOrCtrl+R', click: () => win && win.webContents.reloadIgnoringCache() },
      { label: '实际大小', accelerator: 'CmdOrCtrl+0', click: () => win && win.webContents.setZoomFactor(1) },
      { type: 'separator' },
      { role: 'toggleDevTools', label: '开发者工具' },
      { role: 'togglefullscreen', label: '全屏' },
    ],
  });
  template.push({
    label: '窗口',
    submenu: [{ role: 'minimize', label: '最小化' }, { role: 'close', label: '关闭' }],
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- 页面与外壳之间的两条消息 ----------
ipcMain.on('shell:task-state', (_e, payload) => {
  const n = Number(payload && payload.running);
  runningTasks = Number.isFinite(n) ? n : 0;
});

ipcMain.on('shell:pick-dir', async () => {
  if (!win) return;
  try {
    const r = await dialog.showOpenDialog(win, {
      title: '选一个文件夹存产物',
      buttonLabel: '存到这里',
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
  buildMenu();
  createWindow();

  try {
    startServer();
  } catch (e) {
    log('启动服务失败', String(e));
    dialog.showMessageBox({
      type: 'error', title: APP_TITLE, message: '本地引擎没能启动',
      detail: String(e.message || e),
    }).then(() => app.quit());
    return;
  }

  const ready = await waitReadyUntilReady();
  if (isShuttingDown) return;
  if (!ready) {
    log('等待服务就绪超时');
    dialog.showMessageBox({
      type: 'error', title: APP_TITLE, message: '本地引擎没有起来',
      detail: `等了 40 多秒仍然连不上 ${BASE}。\n日志：${logPath}`,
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
    stopServer();
    app.quit();
  });

  app.on('before-quit', () => {
    isShuttingDown = true;
    stopServer();
  });
}

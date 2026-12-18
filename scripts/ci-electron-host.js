/**
 * CI / 本地验证用的「外壳替身」。
 *
 * 裁页入画 Windows 版不再随包携带无头浏览器：外壳是 Electron，本身就是一个
 * Chromium。主进程开一个 DevTools 端口 + 一个隐藏窗口，server 端拿
 * CAIYE_CDP_ENDPOINT 连过来复用这一页完成渲染与测量。
 *
 * 这个脚本把这层壳单独拆出来，好让服务端在没有图形界面的环境里也能验证
 * 那条链路（CI 的 windows runner 就是跑它）。
 *
 * 用法：
 *   electron scripts/ci-electron-host.js [--port 9333]
 * 起来后 stdout 打印 CI_ELECTRON_READY <endpoint>，随后保持运行直到 SIGTERM。
 * 体检外壳复用 win/shell-checkup.js（第二隐藏窗口 caiye-checkup-worker + 控制口
 * /set-out、/print-pdf）；就绪后额外打印约定行（stdout 只在这里打印）：
 *   CAIYE_SHELL_READY {"controlUrl":"http://127.0.0.1:<port>","token":"<hex>"}
 * CI 解析该行写入 CAIYE_SHELL_CONTROL / CAIYE_SHELL_TOKEN 再跑 win-smoke --checkup-shell。
 * 体检外壳起不来时不阻塞原转换链路：stderr 打 CAIYE_SHELL_FAIL 并继续。
 */
const { app, BrowserWindow } = require('electron');
const { createCheckupShell } = require('../win/shell-checkup.js');

let shell = null;

const argPort = (() => {
  const i = process.argv.indexOf('--port');
  const v = i >= 0 ? Number(process.argv[i + 1]) : 0;
  return Number.isFinite(v) && v > 0 ? v : 0;
})();

// 独立 userData（干净子进程用例用）：避免与正在运行的外壳争用 Chromium profile 锁
const argUserData = (() => {
  const i = process.argv.indexOf('--user-data');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : '';
})();
if (argUserData) app.setPath('userData', argUserData);

app.commandLine.appendSwitch('remote-debugging-port', String(argPort));
// 与内置 chrome 的启动参数对齐：dpr 用命令行强制，而不是只靠 CDP 的 Emulation 覆盖
app.commandLine.appendSwitch('force-device-scale-factor', process.env.CI_DPR || '1');
app.commandLine.appendSwitch('hide-scrollbars');
// 探针用：临时追加任意 Chromium 开关，验证行高取整策略
if (process.env.CI_EXTRA_SWITCH) {
  for (const kv of process.env.CI_EXTRA_SWITCH.split(';')) {
    const [k, v] = kv.split('=');
    if (k) app.commandLine.appendSwitch(k, v);
  }
}
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('no-first-run');
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1440,
    height: 900,
    webPreferences: { backgroundThrottling: false, nodeIntegration: false, contextIsolation: true },
  });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><title>caiye-worker</title><body></body>'));

  // 端口是 0 时由 Electron 自己写在 userData/DevToolsActivePort 的首行
  let port = argPort;
  if (!port) {
    const fs = require('fs');
    const path = require('path');
    const file = path.join(app.getPath('userData'), 'DevToolsActivePort');
    for (let i = 0; i < 50 && !port; i++) {
      try {
        const n = Number(String(fs.readFileSync(file, 'utf8')).split(/\r?\n/)[0].trim());
        if (n > 0) port = n;
      } catch {}
      if (!port) await new Promise((r) => setTimeout(r, 100));
    }
  }

  if (!port) {
    console.error('CI_ELECTRON_FAIL 没拿到 DevTools 端口');
    app.exit(1);
    return;
  }
  console.log(`CI_ELECTRON_READY http://127.0.0.1:${port}`);

  // 体检外壳：初始允许根取外部传入的 PROTO_OUT（没有则保持未设置，等 /set-out 同步）
  try {
    shell = createCheckupShell({ BrowserWindow, app, outDir: process.env.PROTO_OUT });
    await shell.ready();
    console.log('CAIYE_SHELL_READY ' + JSON.stringify({ controlUrl: shell.controlUrl, token: shell.token }));
  } catch (e) {
    console.error('CAIYE_SHELL_FAIL ' + String(e && e.message || e));
    shell = null;
  }
});

async function shutdown() {
  try { if (shell) await shell.stop(); } catch {}
  app.exit(0);
}
app.on('window-all-closed', () => {});
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

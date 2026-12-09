# Windows 版交付记录（0.9.0-beta.4）

2026-12-09。首次出 Windows 包，与 macOS 同一份代码、同一个服务、同一套界面。

## 做了什么

| 部分 | 位置 | 说明 |
|---|---|---|
| 外壳 | `win/main.js`、`win/preload.js` | Electron 35。复刻 mac 壳的职责：起服务、轮询 `/api/doctor`、目录选择桥、任务数桥、关窗确认 |
| Node 运行时 | 复用 `electron.exe` | `ELECTRON_RUN_AS_NODE=1` 跑 `server.mjs`，省一份 116 MB 的 node |
| 平台差异 | `server.mjs`、`platform.mjs` | 配置与历史落 `%APPDATA%\裁页入画`；内置 python 用 `python.exe` + `Lib\site-packages`；`PYTHONPATH` 只在非 Windows 注入 |
| 组装 | `scripts/pack-win.mjs` | 把 server / pyenv / chrome 摆成 `resources/` 结构并校验 |
| 打包 | `.github/workflows/windows.yml` 的 `package` job | 先用组装好的资源真转一页，再用 electron-builder 打 zip |

## 产物

- 包名 `caiye-0.9.0-beta.4-win-x64.zip`，304,061,500 字节（290 MB），
  sha256 `da102172d2fd197e2732e749ce6b54e5dc00bcfa20b77bcb96a96736e2882c56`
- 线上：`http://www.jianqingteng.com/qingtengfang/downloads/caiye/caiye-0.9.0-beta.4-win-x64.zip`
- 站点入口：应用页对 Windows 访客显示「下载 Windows 版 0.9.0-beta.4」
- GitHub：仓库 `GinKingteng/caiye-ruhua` 的 Actions artifact `caiye-windows`

## 验证过的

1. 同一份 `main.js` / `preload.js` 在 Electron 35 下跑通 `--selftest`：8 项全过
   （页面载入、标题、`window.webkit` 两条桥、主按钮、桥实际投递 `runningTasks=7`），截图确认界面与 mac 版一致。
2. CI `package` job 全绿：用**包内那份** python 与 chrome 转一页成功（不是 runner 自带的）。
3. 解包检查：`裁页入画.exe`（UTF-8 文件名）、`resources/app.asar`（含 main.js/preload.js/package.json/icon.ico）、
   `resources/server/{server.mjs,public,vendor}`、`resources/pyenv/python/python.exe` + `Lib/site-packages/PIL`、
   `resources/chrome/chrome-headless-shell-win64/chrome-headless-shell.exe` 全在。
4. 线上：下载页 302 → zip，`Content-Length` 304061500 一致；mac 访客仍看到 0.9.0-beta.3，链路未受影响。

## 没验证的（如实记录）

1. **没有在真实 Windows 机器上双击运行过**。壳逻辑在 mac 上的 Electron 35 验过，但 Windows 特有的几处
   （`taskkill /T /F` 收进程树、端口占用、`%APPDATA%` 写入、SmartScreen 表现）只有静态依据。
2. 未做代码签名，SmartScreen 会拦一次，说明页已写明「更多信息 → 仍要运行」。
3. 无自动更新（与 mac 一致的现状）。

## 下一版注意

- **版本号别撞**：站点的下载路由 `/download/caiye/<版本号>` 只按版本号匹配，不区分平台。
  这次 Windows 用 `0.9.0-beta.4` 而 mac 仍在 `0.9.0-beta.3`，所以能命中 Windows 条目。
  下一版 mac 若也要发，请用 `0.9.0-beta.5`，否则 Windows 的下载链接会拿到 mac 包。
- 若要彻底消除，给下载路由加 `?platform=` 并让模板带参即可（改 `index.php` 的 download case 与两处模板）。

## 回滚

- 站点：`data/apps.json` 的上一版在 `/tmp/apps-online.backup-2327.json`（含 9 条版本记录），
  上传回去即恢复；同时 `qingtengfang` 仓库上一个提交 `e7d92c9` 也可回退。
- 包：FTP 删掉 `/htdocs/qingtengfang/downloads/caiye/caiye-0.9.0-beta.4-win-x64.zip` 即可，不影响 mac 包。

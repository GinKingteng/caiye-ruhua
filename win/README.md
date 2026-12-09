# 裁页入画 · Windows 版

把网页读成可在 Axure 里编辑的元件，产物是 `.rp` 文件。转换全程在本机完成，不联网、不需要账号。

## 安装

1. 下载 `caiye-<版本>-win-x64.zip`，解压到任意目录（不要放在 Program Files 里直接运行解压出来的单个 exe，整包解压即可）。
2. 双击目录里的 `裁页入画.exe`。
3. 第一次启动时 Windows 可能弹「Windows 已保护你的电脑」（未签名应用的常规提示）：
   点「更多信息」→「仍要运行」。

不需要装 Node、Python 或 Chrome——这些都随包带着。

## 文件与数据在哪

| 内容 | 位置 |
|---|---|
| 转换产物（`.rp` 与预览图） | `%USERPROFILE%\Documents\青藤原型`（可以在设置里改） |
| 配置（产物目录、模型 Key） | `%APPDATA%\裁页入画\config.json` |
| 任务历史 | `%APPDATA%\裁页入画\history.json` |
| 运行日志 | `%APPDATA%\裁页入画\proto-studio.log` |

配置和历史不放在安装目录里，所以程序目录可以随时替换升级，数据不会跟着丢。

## 卸载

删掉程序目录，再删 `%APPDATA%\裁页入画`（后者含配置与历史，先确认不需要再删）。

## 已知限制

- 只提供 64 位（x64），Windows 10 / 11 可用。
- 安装包未做代码签名，SmartScreen 会提示一次，见上面第 3 步。
- 没有自动更新：新版本需要重新下载解压覆盖程序目录（配置与产物不受影响）。
- 模型 Key 存在本机配置文件里，不上传。

## 排障

启动不了、或者窗口停在启动动画上时，看 `%APPDATA%\裁页入画\proto-studio.log`，里面有服务启动、页面载入与自检记录。

从命令行启动并跑一次自检：

```powershell
.\裁页入画.exe --selftest
```

结果写在 `%APPDATA%\裁页入画\selftest.json`，同时会在同目录留一张 `selftest.png` 截图。

## 从源码构建

Windows 包在 GitHub Actions 的 `Windows / package` job 里产出：

1. 准备一份 CPython 3.12（已装 `pillow numpy jsonschema`）；
2. 下载 `chrome-headless-shell-win64`；
3. `node scripts/pack-win.mjs --python <python目录> --chrome <chrome目录>` 组装运行资源；
4. `cd win && npm install && npx electron-builder --win zip --x64`。

壳代码在 `win/`（Electron），运行资源布局与 macOS 版一致：
`<安装目录>/resources/{server,chrome,pyenv}`。

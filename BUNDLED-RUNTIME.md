# 运行时依赖全部随包携带

目标：用户下载 DMG → 拖进「应用程序」→ 双击就能用，不需要先装任何东西。

## 包里有什么

| 组件 | 位置 | 体积 | 说明 |
|---|---|---|---|
| Node 运行时 | `Contents/Resources/bin/node` | 116 MB | 跑 HTTP 服务和转换流水线 |
| Python 解释器 | `Contents/Resources/pyenv/python` | 62 MB | 跑 `proto_engine` 的排版与渲染 |
| Python 依赖 | `Contents/Resources/pyenv/site` | 15 MB | PIL、jsonschema、attrs（numpy 只在 `trace.py` 里用，不在转换链上，未包含） |
| 浏览器 | `Contents/Resources/chrome/chrome-headless-shell-mac-arm64/` | 205 MB | Chrome for Testing 的无头版本，CDP 驱动网页渲染 |
| 服务与前端 | `Contents/Resources/server` | 28 MB | server.mjs + vendor + prompt + public |

合计 428 MB，DMG（UDZO）后 200 MB。

## 浏览器怎么被找到

`vendor/zee-rp/studio/cdp.mjs` 的 `findChromeExecutable()` 顺序：

1. `BUNDLED_CHROME` —— 包内 `Resources/chrome/...`，按 mac-arm64 / mac-x64 / win64 依次探测
2. `process.env.CHROME_BIN`
3. 系统安装的 Chrome / Chromium

包内排在第一位，所以用户机器上装没装 Chrome 都不影响。

## 验证方式

```bash
# 1. 从 DMG 拷出来，模拟用户拿到的东西
hdiutil attach ~/Documents/青藤原型/裁页入画-<版本>.dmg -mountpoint /tmp/cymount -nobrowse -quiet
cp -R /tmp/cymount/裁页入画.app /tmp/TestInstall/
hdiutil detach /tmp/cymount -quiet

# 2. 清空环境变量，只保留 /usr/bin:/bin，跑转换
cd /tmp/TestInstall/裁页入画.app/Contents/Resources/server
env -i PATH=/usr/bin:/bin HOME=$HOME PORT=7801 PROTO_OUT=/tmp/ti-out \
  ../bin/node server.mjs &
curl -s -m 120 -X POST -H "Content-Type: application/json" \
  --data-binary @<一份 html 请求 json> localhost:7801/api/import-html

# 3. 把系统 Chrome 移走再试一次（验证真的没用到它）
mv /Applications/Google\ Chrome.app /tmp/ChromeHiding.app
# ... 重跑转换 ...
mv /tmp/ChromeHiding.app /Applications/Google\ Chrome.app
```

实测（2026-12-08）：`env -i` 环境下转换成功，27 元件 / 3974 ms；移走系统 Chrome 后仍然成功。

## 还依赖系统的东西

| 依赖 | 是否必须 | 没有会怎样 |
|---|---|---|
| 中文字体 | 是 | mac 用 `/System/Library/Fonts/PingFang.ttc`，Windows 用 `C:\Windows\Fonts\msyh.ttc`，两个系统都自带 |
| Xcode Command Line Tools | 否 | `studio/text-shaping.mjs` 用 `xcrun swiftc` 编译文字测量工具；没有时会降级成估算宽度（`getShapingStatus()` 返回 `degraded-estimate`），转换不失败，只是文字框宽度可能有几像素偏差 |
| Axure RP | 否 | 只影响「GUI 后端」这条路（需要 Axure 在运行）；默认走原生写入，不需要 Axure |

## 缩减体积的可能方向（尚未做）

1. **浏览器** 205 MB 是最大头。headless-shell 已是精简版；进一步只能换更小的内核。
2. **Node** 116 MB。可考虑换 bun / deno 编译版，或做 SEA 单文件，但都要重验整条 CDP 链。
3. **Python** 62 MB。已删 idlelib/ensurepip/lib2to3/pydoc_data/tkinter/turtledemo/unittest 与全部 `__pycache__`（从 67 MB 降到 62 MB，收益有限）。
4. 三样加起来 383 MB，压缩后仍是 200 MB 量级。真正的减法是把 Python 那条链用 JS 重写，属大改。

## Windows 版（0.9.0-beta.4 起）

布局与 mac 一致，都在 `resources/` 下：

| 组件 | 位置 | 来源 |
|---|---|---|
| 外壳 | `resources/app.asar`（`win/main.js` 等） | Electron 35 |
| 服务与前端 | `resources/server` | 与 mac 同一份 `server.mjs` + `vendor` + `public` |
| Python | `resources/pyenv/python/python.exe`，依赖在 `pyenv/python/Lib/site-packages` | CPython 3.12 embeddable + pillow/numpy/jsonschema |
| 浏览器 | `resources/chrome/chrome-headless-shell-win64/chrome-headless-shell.exe` | chrome-headless-shell 131 |

两处平台差异，都由 `platform.mjs` 与 `server.mjs` 里的平台分支处理：

1. **Node 运行时省掉了**：`electron.exe` 用 `ELECTRON_RUN_AS_NODE=1` 直接跑 `server.mjs` 当服务进程，省一份 116 MB 的 node。
2. **数据目录**：Windows 的安装目录不可写，配置与历史落到 `%APPDATA%\裁页入画\`（`config.json`、`history.json`、`proto-studio.log`），产物仍在 `%USERPROFILE%\Documents\青藤原型`。mac 侧仍读写 `Resources/server/` 下的同名文件。

组装脚本 `scripts/pack-win.mjs`，打包在 `.github/workflows/windows.yml` 的 `package` job 里跑：先用组装好的 `resources`（不是 runner 自带的 python/chrome）真转一页，再 `electron-builder --win nsis` 产出安装程序；CI 把安装程序压成外层 `caiye-<版本>-win-x64.zip` 供下载，并静默安装到测试目录后验证资源、app.asar 与转换冒烟。

# scripts/fidelity —— 渲染保真度量（M7b：Axure 官方渲染）

## 这是什么

- 现行 **M7** 的产物侧是引擎自己的 Pillow 离线预览（`vendor/zee-rp/scripts/proto_engine/compiler.py:2481` 把 `preview2x` 复制为 `01-preview.png`），
  **不是 Axure 渲染**。
- **M7b** 的产物侧是 **Axure 官方程序集无头导出的官方 HTML**（`start.html` + `files/…/*.html` + `data/document.js`），
  再用现有 CDP（`vendor/zee-rp/studio/cdp.mjs` 的 `launchChrome`）在浏览器里截图。
- 这里只做 M7b 的**事实采集**：`.rp` → 官方 HTML → 首屏/整页截图 + 结构化 `report.json`。
  与源页做像素/SSIM 对比、写 baseline、加门禁由上层（`scripts/audit-metrics.mjs`，工作包 A）接入。

## 脚本

### 1) `detect-axure-runtime.mjs` —— 只读探测本机可用性

```bash
node scripts/fidelity/detect-axure-runtime.mjs          # 总是输出 JSON，退出码 0
```

探测项（与 `vendor/zee-rp/tools/native-assembly/bridge.mjs` 的 `buildWorker/identify` 对齐）：

| 项 | 要求 |
|---|---|
| 平台 | macOS + Apple Silicon（`process.arch === 'arm64'`；bridge 只在这上面验证过） |
| dotnet | 显式 `ZEE_DOTNET` > PATH > `/opt/homebrew/bin/dotnet` > `/usr/local/share/dotnet/dotnet` > `~/.dotnet/dotnet`；需要本机 **.NET SDK**（用其 Roslyn `csc.dll` 编译 `tools/native-assembly/Worker.cs`），`<sdk>/<ver>/Roslyn/bincore/csc.dll` 存在 |
| Axure RP 9 | `/Applications/Axure RP 9.app`（或 `AXURE_APP_RP9`）下 `Contents/Resources/Client.Mac.exe` 存在且 SHA-256 命中 bridge 白名单（9.0.0.3754）；App 自带 `Contents/Resources/mono-6.8.0.105-s1/bin/mono-sgen`；`Resources/Fonts/NunitoSans-*.ttf` |
| Axure RP 11 | `/Applications/Axure RP 11.app`（或 `AXURE_APP_RP11`）下 `Contents/MacOS/Client.Mac.dll` 存在且 SHA-256 命中 bridge 白名单（11.0.0.4137）；本机 `Microsoft.AspNetCore.App >= 8` 运行时；`Resources/Fonts/Inter-*.ttf` |
| Chrome | `vendor/zee-rp/studio/cdp.mjs` 的 `findChromeExecutable()`（随包 headless shell / `CHROME_BIN` / `CHROME_PATH` / 系统 Chrome） |

输出：`{ platform, dotnet, chrome, axure:{9,11}, usable:{9,11}, anyUsable, notes }`；
每个版本带 `missing[]`（缺什么）与 `sha256/shaMatch`。`usable[v]=true` 只表示理论上可跑，仍需跑一次导出实测。

不探测、不读取 Axure 授权/配置/用户文档；不启动 Axure GUI。

### 2) `axure-official-preview.mjs` —— 官方 HTML 导出 + Chrome 截图

```bash
node scripts/fidelity/axure-official-preview.mjs \
  --rp /tmp/m7b/xxx.rp \
  --out /tmp/m7b/run-v11 \
  [--version 9|11] [--viewport 1280x900] [--dpr 1] [--pages 概览,报表]
```

- `--out` 可不存在（会创建）；其下 `html/` 子目录**必须尚不存在**（避免和旧官方 HTML 混淆）。
- 流程：
  1. 读 `.rp` 文件头（`acef0900`=RP9，`acef0b00`=RP11）。
  2. 调 `detectAxureRuntime()`；不可用 → 写 `not-run` report，**退出码 2**。
  3. 调 `vendor/zee-rp/tools/native-assembly/bridge.mjs` 的 `runAssemblyBridgeAsync({command:'export', version, args:[rp, out/html]})`：
     定位 Axure 程序集 → 校验 SHA-256/MVID → 用 dotnet 编译 `Worker.cs` → 通过反射调用 Axure 自己的 HTML 生成管线
     （**不打开 Axure GUI、不弹浏览器**）→ 校验 `start.html` 与 `data/document.js` 存在。
  4. 起本地静态 HTTP 服务（仅 127.0.0.1 随机端口），`launchChrome({headless:true,width,height,dpr})`，
     每页等 `$axure.internal(...).pageData.page && globalVariableProvider` 就绪 + `document.fonts.ready` + 300ms，
     截 **首屏**（视口 `1280×900`，dpr 1）与 **整页**（宽 = `max(视口宽, 页面 scrollWidth)`，高 = 页面内容高；
     高 > 16000 时分片成 `-full-0.png`、`-full-1.png` …，report 标 `full.segmented:true`）。
- 产物（`--out` 下）：
  - `report.json`（与 stdout 同一份；含 `status`、`exitCode`、`rp{bytes,sha256,magic}`、`version`、
    `runtime` 摘要、`export{htmlDir,entry,elapsedMs,identity{build,mvid,architecture,clr,sha256}}`、
    `pages[].first/full` 截图路径与尺寸、`pages[].info{title,scrollWidth,scrollHeight,bodyScrollHeight,fonts}`）
  - `<页名>-first.png`、`<页名>-full.png`（页名里的空白/路径字符替换为 `_`）
  - `html/` 官方导出目录（`start.html`、`data/document.js`、`files/…` 等）

### 退出码（not-run 绝不能当 pass）

| 退出码 | `status` | 含义 |
|---|---|---|
| 0 | `completed` | 官方 HTML 导出成功 + 所有页面首屏/整页截图成功 |
| 1 | `failed` | 输入错误 / 输出目录冲突 / 导出失败 / 截图失败（`report.error{code,message}`、`report.stage`） |
| 2 | `not-run` | 本机运行时/组件不满足（`report.reason`、`report.requirements.missing[]`）；上层必须记 not-run，**不得计为 pass** |

### 为什么直接调 `bridge.export` 而不是 `exportPrototype()`

`vendor/zee-rp/scripts/authoring-workflow.mjs:137` 在模块加载时就算全部实现文件指纹；
本仓库裁剪掉了 `vendor/zee-rp/examples/`，`authoring-workflow.mjs` 一被 import 就在
`examples/rp-language/native-adaptive-switch.rp1` 上 `ENOENT`。
`exportPrototype`（`authoring-workflow.mjs:523-606`）的核心就是
`runAssemblyBridgeAsync({command:'export', version, args:[rp, target]})`（`:555-560`），
本脚本直接调同一 bridge —— 导出行为相同，只少了 `readNativeWidgetMap`/`scanOfficialInteractions` 的附加诊断。
截图口径参考 `preview-runtime.mjs:938-976 captureOfficialHtmlScreenshot`（静态服务 + launchChrome + 等 `$axure` 就绪）。

## 如何准备 `.rp`（隔离实例，别碰正式实例/正式数据）

`POST /api/import-html` 的隔离实例启动方式（参考 `server.mjs`）：

- env：随机 `PORT`、临时 `PROTO_DATA` / `PROTO_OUT`、临时 `PROTO_API_TOKEN`、`PROTO_USAGE_DISABLED=1`、`PROTO_USAGE_TEST=1`、
  `PROTO_USAGE_ENDPOINT=http://127.0.0.1:1/usage`、`PROTO_OPEN_NOOP=1`、`PROTO_UI_LANG=zh-CN`
- 请求头：`x-caiye-token: <PROTO_API_TOKEN>`
- 请求体：`{ html: <HTML 文本>, name: <名字>, rpVersion: 11|9, jobId: "..." }`
- 响应：`ok`、`rpPath`、`rpVersionUsed`、`rpWarning`、`rpBytes`、`warnings`

注意：dev worktree 里 `server.mjs` 没有随包的 `Resources/pyenv/python`，HTML 导入阶段（`html-import.mjs` 的 Python 步骤）
需要 **Python ≥ 3.10**；`server.mjs` 启动时会用 `effectivePython()` 覆盖 `ZEE_PYTHON`，所以最稳的做法是
**把 ≥3.10 的 `python3` 放到 PATH 前面**（并准备 Pillow），或把该解释器写进隔离实例的 config `python` 字段。
`baseline-full.html` 可分别用 `rpVersion: 11` 与 `rpVersion: 9` 各转一次（实测均未触发 11→9 降级）。

## 当前状态（2026-12-30，本机实测）

- 平台：darwin arm64，node v24.22.3（`/Applications/裁页入画.app/Contents/Resources/bin/node`）
- dotnet：`~/.dotnet/dotnet` 8.0.428（SDK 8.0.428，Roslyn csc OK；`Microsoft.AspNetCore.App 8.0.34`、`Microsoft.NETCore.App 8.0.34`）
- Axure RP 11：`Client.Mac.dll` 存在、SHA-256 与 bridge 白名单一致（build `11.0.0.4137`，MVID `2743c1df-a331-4cd0-9018-a9ef9e36c143`，Arm64），`Inter-*.ttf` 存在 → **usable=true**
- Axure RP 9：`/Applications/Axure RP 9.app` **不存在**，也没有 mono → **usable=false**
  （导出阶段实测报 `E_ASSEMBLY_INSTALL: Axure RP9 assembly or executable missing: /Applications/Axure RP 9.app/Contents/Resources/Client.Mac.exe`）
- **实测通过（RP11）**：`baseline-full.html` → `rpVersionUsed: 11`（258KB 级 `.rp`）→ 官方导出 **约 4.4s**，得到 5 页官方 HTML；
  Chrome 1280×900 首屏 + 整页截图 5/5 成功（整页 1440×{900, 1304, 2465, 906, 900}）。
- **实测 not-run（RP9）**：同一 fixture 选 9 生成的 `.rp` → 脚本输出 `status:"not-run"`、退出码 **2**（缺 Axure RP 9.app / mono / 字体）。
- 官方渲染里能看到源页和 Pillow 预览看不到的缺陷（例如中继器模板残留 `{{Item.订单号}}` 占位文本），说明 M7b 尺子有效。

## M7b 接入 `audit-metrics.mjs`（`--m7b`，工作包 H）

```bash
# 固定样本集，附加真实 Axure 官方渲染评估（默认不开启；不带 --m7b 时旧门禁行为完全不变）
node scripts/audit-metrics.mjs --manifest tests/baseline/manifest.json --m7b [--prev <上一份-m7b-baseline.json>] --out /tmp/audit-m7b.json
```

- 流程（每样本）：`/api/import-html` 转换出的 `.rp`（`rpPath`）→ `axure-official-preview.mjs --viewport 1280x900 --dpr 1`（官方 HTML + 每页首屏/整页 PNG）
  → 按官方 `data/document.js` 的 sitemap 顺序选「首屏页」（注意 `report.pages` 顺序是反转的，首屏页在末尾）
  → `capture-ref.mjs --width 1280 --height 900 --dpr 1` 截源页首屏 → `img.py compare --grid 3` 逐像素 RGB 均值差（与 M7a 同口径）→ `m7b.mean`（越低越好）。
- 输出：`results[i].m7b = { status:'completed'|'not-run'|'failed', mean, worstBlock, page, pageSelection, pages[], source{ref,elementCount}, rpVersion, axureBuild, timings, elapsedMs, reason?/error? }`；
  `total` 增加 `avgM7bMean / m7bCompleted / m7bNotRun / m7bFailed`；顶层 `m7b = { thresholdPct, prevTolerancePp, summary, gate }`。
  证据（官方 HTML、首屏/整页 PNG、ref.json/ref.png）在同一机器 `tmpdir()/cyrh-m7b-audit/m7b-*`，不自动清理，不进 git。
- 门禁：
  - 绝对阈值 `M7B_GATE_PCT` 默认 **3%**（与 M7a 初值同口径，规划目标仍是 `compare.mjs` 的 2%）；
    `--m7b` 时始终生效：`completed` 且 `mean ≤ 阈值` 才 PASS；超阈值 / failed → FAIL；not-run / 缺失 → **未验证（非 pass，exit 1）**，结果另写 `/tmp/p2-m7b-gate.json`。
  - `--prev`：`gates.total.avgM7bMean` 与逐样本 `m7b.mean` 进入退化比较，方向 lower、容差 **+0.5pp**；
    任一 prev/当前为 not-run / failed / 缺 m7b（mean=null）→ 该行 unverified，整体 UNVERIFIED（exit 1）。
    **旧 baseline 两侧都没有 m7b 字段时不产生 m7b 行**（旧 `--manifest --prev` 仍是 51/0 PASS、53 行）；一旦任一侧有 m7b，缺测即未验证。
  - `--m7b` 自身不改变 M7a 行，只看真实渲染。
- 实测（2026-12-30，当前 main 未含中继器/渐变修复，RP11 build 11.0.0.4137）：6/6 completed，均值 4.00%；
  powergrid 5.04% / baseline-full 4.35% / gradient-contrast 3.34% / visual-gradient 8.17% / long-page 0.10% / table-basic 2.98%
  （对应 M7a 为 1.1 / 2.0 / 0.9 / 1.6 / 0.3 / 1.1%）。4 个样本超 3% → `--m7b` 门禁当前 FAIL（真实缺陷，不是门禁误报）。
  单样本 M7b 增时约 5–9s（含官方导出 2.7–4.1s + 截图 0.8–3.4s / 页数）；6 样本 `--m7b` 全跑 95.6s（不带为 45.7s）。
- 已知未覆盖：只比首屏首页（整页 PNG 已留但未对比）；源页/官方 HTML 的远程 Inter 字体未固定，Chrome 回退本机字体时数字会抖；
  官方 HTML 截图里若出现 `document.fonts.status=loaded` 不代表 Inter 真加载（见上）；元素级样式/几何对比未接入 M7b 门禁（`compare.mjs` 另有离线口径）。

## 已知限制与未验证

- **未安装/未验证 RP9 导出**：本机无 Axure RP 9.app，RP9 只有 not-run 证据。
- **未做组件级 crop**、未做 SSIM/RGB 对比、未写 baseline、未接入 `audit-metrics.mjs`（工作包 A）。
- 官方 HTML 头部有 `<link href="https://fonts.googleapis.com/css2?family=Inter…">`：无外网时会回退本机字体，
  截图只等 `document.fonts.ready`，不保证远程 Inter 加载成功 → 真实渲染对比时需固定字体环境（离线或预置字体）。
- 不启动 Axure GUI、不读/不改授权；授权或程序集错误会以 bridge 的原始报错进入 `report.error`（不规避授权）。
- 只在 macOS arm64 实现/验证；Windows/Linux 走 bridge 会被拒绝。
- `exportPrototype` 当前因裁剪仓库缺 `examples/` 不可 import（见上）；若以后补回 examples 可切回。
- 整页截图高度 > 16000 时是分片（没有自动拼图），上层对比前需拼或分段比。

## 示例（成功 / not-run 输出摘要）

```
# RP11 成功
node scripts/fidelity/axure-official-preview.mjs --rp /tmp/m7b/bf-v11.rp --out /tmp/m7b/run-v11
# → stdout JSON: status "completed", exitCode 0, export.identity.build "11.0.0.4137",
#   pages[5] 各带 first{path,width:1280,height:900} / full{width:1440,height,…}

# RP9 not-run
node scripts/fidelity/axure-official-preview.mjs --rp /tmp/m7b/bf-v9.rp --out /tmp/m7b/run-v9
# → stdout JSON: status "not-run", exitCode 2, reason "…Client.Mac.exe…mono…", requirements.missing[…]
# 进程退出码 2
```

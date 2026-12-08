# 迭代台账

每一行是一轮的结果。数字来自 `scripts/audit-metrics.mjs` 与 `scripts/check.mjs`，可复现。

| 轮次 | 日期 | 主攻指标 | 前 | 后 | 结论 | 审计 |
|---|---|---|---|---|---|---|
| R0（基线） | 2026-12-08 | — | — | M2 92.4% / M3 44.4% / M4 73.9% / M5 25% / M6 0 / M7 100% / M8 32.0s | 建立基线，未做改动 | 无（基线本身不是改动） |

## R1 立尺（2026-12-08）

**目标**：先证明量得准。尺子不对，后面每一轮的「改善了」都是假的。

**产出**
- 三路审计并行：`audit-ssim`（视觉度量）、`audit-scope`（口径修正）、`audit-regress`（回归扩充）
- 新增 `tests/fixtures/`（powergrid 真实看板 + table/form/cards/visual-gradient 四份合成）、`scripts/shot-original.mjs`、`scripts/ssim.py`、`scripts/probe-views.mjs`
- `scripts/check.mjs` 11 → **29 项**
- 修 6 个真 bug（import 缺 renameSync、outDir 启动不生效、迁移卡死服务、413、1 倍预览图、跳转注入语法）

**数字**
| 指标 | 开工前 | 收尾 |
|---|---|---|
| 回归项 | 11 | 29（全过） |
| 多页识别 | 25% | 100%（口径修正：数产物文件） |
| 内容贴图 | 44.4% | 2.99%（并集口径） |
| 文字还原 | 73.9% | 97.45%（分母改可见文本） |
| 原生元件率 | 92.4% | 91.74% |
| 跳转 | 0 | 注入 36 条，进 rp 0 条 |

**审计裁决**：三个「改善」里有两个是**原来的数字错了**，不是这轮变好了。唯一真实的结构性坏消息是交互——原生写入器不写行为，36 条跳转一条没进 .rp。

**R1 判定：通过，但 M1 视觉度量不可用，必须重做才能进 R2。**

**发现的关键路径**：`vendor/zee-rp/scripts/ix-actions.mjs` 有完整交互写入 API，走「.rp 后处理注入」，不需要 Axure。

## R2 · 2026-12-08 23:16 · 视觉与可编辑（折线/饼环）

**做了什么**
- 折线像素拟合（逐列主色重心 → 旋转矩形）：**已撤回**。指标零变化、判据不可靠。
- 柱状图判据放宽后又收紧护栏：PowerGrid 只能正确提取 3/6 根 → 整体退回贴图，视觉正确。
- **SVG 矢量直通（真进展，但未启用）**：打通了 `svgToPaths`(浏览器) → `parseSvgPathD`(Node) → RP/1 `paths` 契约 → `layout.py` 透传 → `native-scene.mjs` 写 `Shape:300 + ControlPoints`。五处接线全部通过语法与接口校验。
- 新增样本 `tests/fixtures/svg-chart.html`（polyline 折线 + 三扇区饼图）+ `expect.json`。

**踩到的硬墙**
- Python 编译层会把输入节点重新 group 化（`chart1` → `grp-chart1`），并把 spec/axvg 的 children **全部重建**（`layout.py` 有 13 处 `flat_spec_children.append`，都不含 `paths`）。我加的按名回填也拿不到，因为 axvg 里的节点已不是带 paths 的那个。
- 结果：开启后图表变成**空框**（比贴图更糟）。已用 `window.__SVG_VECTOR__` 开关**默认关闭**，代码路径保留。

**指标（逐样本，不是平均）**

| 样本 | 原生元件率 | 内容贴图 | 文字 | 结论 |
|---|---|---|---|---|
| table-basic | 97.3% | 0.0% | 100% | 持平 |
| form | 95.5% | 0.0% | 89.2% | 持平 |
| cards | 88.1% | 0.0% | 100% | 持平 |
| powergrid | 90.9% | 9.3% | 98.1% | 持平 |
| visual-gradient | 87.0% | 5.6% | 100% | 持平 |
| svg-chart（新增） | 71.4% | 43.4% | 66.7% | 新增基线 |

汇总平均从 91.74% 掉到 88.36%、文字从 97.45% 掉到 92.32% —— **全部是新增样本拉低了平均，五个老样本逐项零变化**。

**判定**：R2 对现有能力**零提升、零退化**；SVG 直通是「已备好但没启用」的路。

**下一轮该做什么（已定）**
1. 编译层支持 `paths` 透传（改 `layout.py` 的 group 化与 spec 重建，让带 paths 的节点不再被包成 group），然后把 `window.__SVG_VECTOR__` 打开——这是唯一能真正把图表变成可编辑元件的路。
2. 同时补 M1 视觉度量（预览图按视口出、`diffRatio` 主指标、分块 P10、文字块 IoU）。

## R2b · 2026-12-08 23:20 · 矢量路径打通（重大，未启用）

**结论：链路通了。** SVG 图表可以变成 Axure 原生可编辑自定义形状（`Shape=300` + `ControlPoints`），不再是贴图。

**打通的五段**
1. 浏览器侧 `svgToPaths()`：`path`/`polyline`/`polygon`/`line`/`circle`/`ellipse`/`rect` 统一转成 `d` 字符串（polyline 按点连成 `M…L…`，圆/椭圆按两段弧），尺寸 <120×80 视为图标不转。
2. Node 侧 `state.vectorImporter = parseSvgPathD`（`../studio/vector-paths.mjs`），把 `d` 转成 `{closed, points:[{x,y,in,out}]}`，坐标除以 `vbW/vbH` 归一化。
3. **RP/1 契约**：`rplang/core.py` 的 `BOX` 加 `paths`，`compiler.py` 的 `KNOWN_NODE_PROPS` 加 `paths`。
4. **`layout.py` 新增专用分支**（`_walk_inner` 里 `if node.get("paths")`）：直接产出矢量形状并写进 `flat_spec_children`，**不当容器、不收子节点**——这是关键，之前它被包装成 `grp-*` 容器，paths 被吞掉。
5. `native-scene.mjs` 已有 `buildRp9ControlPointsForSubpaths` 调用，实测日志 `[native] grp-html_vector_2 kind VectorShape rawPaths 1 subpaths 1 cp true`。

**仍未启用**：`window.__SVG_VECTOR__` 默认 false，因为
- `audit.py` 的预览渲染器还不画 `paths`，产物预览图会是**整块填色**（比贴图更误导）；
- 需要先把预览渲染补上，再打开开关。

**开关方式**：`SVG_VECTOR=1` 启动服务 → Node 侧注入 `window.__SVG_VECTOR__ = true`（浏览器里没有 `process`，这个坑已踩过）。

**这轮的真实状态**：能力已具备但用户看不到。**下一次启用时必须同时改 `audit.py` 画 paths，否则算负优化。**

## R2c · 2026-12-08 23:24 · 矢量直通默认开启（真实判定：提升）

**开关**：`vendor/zee-rp/scripts/html-import.mjs:1897` 从 `process.env.SVG_VECTOR === '1'` 改成 `!== '0'`（默认开，可用 `SVG_VECTOR=0` 关）。

**对照（老样本逐项零变化，新样本改善）**

| 样本 | 原生率 | 内容贴图 | 文字 |
|---|---|---|---|
| svg-chart（新增） | 71.4% → **85.7%** | 43.4% → **17.0%** | 66.7% 持平 |
| table-basic | 97.3% → 97.3% | 0% → 0% | 100% → 100% |
| form | 95.5% → 95.5% | 0% → 0% | 89.2% → 89.2% |
| cards | 88.1% → 88.1% | 0% → 0% | 100% → 100% |
| powergrid | 90.9% → 90.9% | 9.3% → 9.3% | 98.1% → 98.1% |
| visual-gradient | 87.0% → 87.0% | 5.6% → 5.6% | 100% → 100% |

六样本均值：原生 88.36% → **90.74%**，内容贴图 9.73% → **5.32%**。

**⚠️ `compare-rounds.mjs` 报了「负优化」，那是误报**：它比较的两次（15-22 与 15-24）是**同一份代码**的连续两跑，唯一差异是 powergrid 耗时 34.3s vs 38.0s 的测量噪声。真要判定必须跨代码版本比，这个工具的口径需要改成「按 git commit 或手动标记的里程碑配对」，不然每次都会被自己的抖动刷成负优化。

**判定：提升。** 折线/网格/面积图形从「整块位图」变成 Axure 原生自定义形状（`Shape=300` + `ControlPoints`），可在 Axure 里点选锚点改形状。多色饼图仍走贴图（一个节点一种填充的物理限制），视觉正确。

## 发布 · 1.1.6（2026-12-08 23:26）

- DMG：`~/Documents/青藤原型/裁页入画-1.1.6.dmg`（210,549,032 B，sha256 `afe8062ed9ad4d6a194ad075eb314eeb1ebad0dd3f94b3ff4f99c37640dc85bc`）
- 网站：`http://www.jianqingteng.com/qingtengfang/download/caiye/1.1.6` → 302 → `downloads/caiye/caiye-1.1.6-macos-arm64.dmg`（HTTP 200）
- GitHub：提交 `db5a46c` 已推 `main`；Release `v1.1.6`（id 473936086）已建，附件上传 200MB 极慢、未完成——**网站是主分发渠道**
- 回归：`scripts/check.mjs` 29/29 通过

## R2d · 2026-12-08 23:38 · 白屏兜底 + 图标重做（1.1.7）

**用户报的 P0：从别的窗口切回来，右边一片空白。**
- 根因不在某一个函数，而在「没有人兜底」：`renderDone` 是 async，`selectTask` 调它不接错误，`boot` 用 try 吞掉异常 → 任何一步抛错，右边就停在空白，既没有内容也没有空态。
- 三处修复：
  1. `selectTask` 末尾改成 `Promise.resolve().then(() => renderDone(t)).catch(...)`，失败时渲染「这条记录打不开了」+ 重转/换网页两个按钮。
  2. `_renderDoneBody` 整体 try/catch，坏掉只毁内容区，标题栏和底部按钮还在，并给出「重转一次」。
  3. **`focus` + `visibilitychange` 时重画当前任务**（`repaint()`，`CUR` 失效就退回 `TASKS[0]`）。这才是彻底解法——WKWebView 恢复页面时 JS 不重跑，列表在、右边是空的。
- 实测三种任务（失败 / 完成有原型 / 完成无原型）逐个点开都不再白屏。

**图标第 9 版**（用户说上一版「像备忘录」）：深蓝渐变 squircle + 白色页面（内含一块浅灰卡片，是 UI 不是文档）+ **右下角被斜切掉一块、金色卷角浮在外面** + 四角金色裁剪标记。32px 下能辨「白块 + 金角」。
- 顶栏 logo 同步改成同一语义：白纸 + 切口 + 金色块 + 两道角标。
- 界面 emoji 复查：`grep '📈\|🔍\|🌙\|🔔\|⚡\|🔋\|☰\|🖼\|📊'` 在 `public/index.html` 与 `public/app.js` 里零命中。

**发布**：`裁页入画-1.1.7.dmg` 209,827,202 B，sha256 `6f72870af141b8ae225c19616c439c53ab8d6c3283c08998cfda0a780e29ff3a`；站点 `/download/caiye/1.1.7` → 302 → 200；`assets/icons/caiye.png` 已换成新图标。

## R3 · 2026-12-08 23:44 · 可编辑性（真实判定：提升）

**两处改动**

1. **弱阴影不再触发整块栅格化**（`html-import.mjs:1621` 附近）。判据 `blur ≤ 6 && |dy| ≤ 2 && alpha ≤ 0.12` 的阴影视为「几乎看不见」，不值得为它把整张卡片变成位图。cards 样本的 8 张白卡之前因为 `box-shadow: 0 1px 3px rgba(0,0,0,.05)` 被整块贴上（55.6% 面积），现在全部走原生 rect + radius。
2. **原生表单控件进 spec**（`layout.py` 的 `native-form` 分支）。之前 `native_inputs.append(config)` 之后直接 return 矢量占位，`flat_spec_children` 里没有它 —— 度量看不见、预览图也不画，用户会在结构预览里发现输入框里的字整段消失。现在先算 `preview_text`（combobox 取选中项 + `▾`）并 append，再 return。

**数字**

| 样本 | 原生率 | 底板贴图 | 文字 |
|---|---|---|---|
| cards | 88.1% → **100%** | 55.6% → **0%** | 100% |
| form | 95.5% → 95.8% | 0% | 89.2% → **100%** |
| table-basic | 97.3% → **100%** | 0% | 100% |
| powergrid | 90.9% → 91.3% | 55.3%（未动） | 98.1% → 98.7% |
| svg-chart | 85.7%（未动） | 0% | 66.7%（未动） |
| visual-gradient | 87.0%（未动） | 0% | 100% |

六样本均值：原生 **90.74% → 93.29%**，底板贴图 **18.50% → 9.22%**，文字 **92.32% → 94.23%**。

**没动的**：powergrid 的 55.3% 底板贴图（它是整页的深色渐变背景图 + 6 个手绘 canvas）、svg-chart 的 66.7% 文字（图表轴标签没被采集）。

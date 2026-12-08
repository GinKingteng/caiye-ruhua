# R1 立尺 · 审计报告

日期 2026-12-08 · 审计人：主程（独立于施工）

## 一、这一轮要解决的问题

在动手改之前，先证明「量得准」。如果尺子是错的，后面五轮的每一个「改善了」都不可信。

## 二、开工前 vs 现在

| 项 | 开工前 | 现在 | 判定 |
|---|---|---|---|
| 回归项 | 11 项 | **29 项，全过** | ✅ |
| 多页识别 | 25%（1/4 样本） | **10/10 = 100%** | ✅ 但见下 |
| 内容贴图 | 44.4%（口径错） | **2.99%** | ✅ 口径修正后 |
| 文字还原 | 73.9%（分母错） | **97.45%** | ✅ 口径修正后 |
| 原生元件率 | 92.4% | **91.74%** | ⚠️ 略降，见下 |
| 跳转 | 0 | **36 条注入成功，但一条没进 .rp** | ❌ 结构性 |
| 视觉相似度 | 未测 | 0.79–0.91（口径有硬伤） | ⚠️ 需重做 |
| 最慢单页 | 32.0s | 35.3s（6 页 872 元件） | ⚠️ |

## 三、三个「原来的数字是假的」

### 1. 「多页识别 25%」是测量错误，不是转换缺陷
转换器一直能出 6 页（`page_1..page_6.spec.json`，872 个元件），`compile-plan.json` 的 `pageCount: 6`，`import-*.rp1` 里 6 个 `page #page_` 块。错在 `/api/tree`（`server.mjs:653`）固定只读 `page_1.spec.json`、`/api/preview`（`:736`）只给首页图——旧脚本拿这个接口的 `frames.length` 当产物页数，把「接口只暴露 1 页」量成了「产物只有 1 页」。
现在 M5 改成数产物目录里的 `page_*.spec.json`。

### 2. 「内容贴图 44.4%」里有一半是量错的
旧口径把 19 张图的外接矩形直接相加得 1,581,308px（重叠算多次），还有一张 1176×319 的图整块在 900 高画布之外。真并集（含离屏）92.9%，裁掉画布外后回到个位数。
另外拆出 M3b「底板贴图」：cards 样本那 55.6% 是 **8 张纯白圆角卡片底被整块栅格化**（536×308 位图，逐像素只有不透明白 99.68% + 全透明 0.32%），卡里的标题/进度条/标签/按钮全是独立原生元件。这是「不可编辑」的损失，不是「内容丢失」，单独盯。

### 3. 「SSIM 0.91」不能当验收
powergrid 拿 0.9094，但侧边栏图标全丢、tag 底色全丢、标题字重全丢。SSIM 对这些小面积高对比缺陷不敏感。而且口径本身有硬伤：`01-preview.png` 是内容包围盒 ×2，不是视口图；对 1px 整体偏移过敏（form 平移 1px：0.786→0.856）。
**结论：M1 要按「预览图按视口出 + diffRatio 主指标 + 分块 SSIM P10 + 文字块位置 IoU」重做。**

## 四、修掉的真 bug（本轮）

1. `server.mjs:12` import 缺 `renameSync` → 改产物目录时 `html-*` 结构目录搬不走（ENOTSUP），退化后静默失败。
2. `loadConfig()` 早于 `DEFAULT_CONFIG` 定义 → config 里的 outDir 启动时不生效，OUT 永远用默认值。
3. `/api/outdir` 迁移同步 `readdir` → 1237 项时把服务卡死（审计 agent 在生产环境上复现，恢复后 702 项零丢失）。
4. 大 body 返回 500 而不是 413 → 前端分不清「文件太大」和「服务炸了」。
5. 预览图只有 2 倍图 → 和原网页没有同一把尺子；现在另存 1 倍。
6. 跳转注入用 `link=page_N`（不是合法 DSL 属性）+ 正则只认 `button|badge|label|box|image`（**侧边栏菜单项是 `text` 类型**）→ 跳转数恒为 0。

## 五、本轮的坏消息（必须写下来）

**`.rp` 里的交互，当前一条都写不进去。**

`compile-plan.json` 的 `interactions` 有 6 条/页（共 36 条），但：
- `page_1.axvg.json` 的 item 字段表里没有任何 actions/onClick
- `native-scene.mjs` 与 `axvg.mjs` 里 `interaction` 出现 **0 次**

原生写入器只写「图形」，不写「行为」。这不是 bug，是没实现。

**但有解法**：`vendor/zee-rp/scripts/ix-actions.mjs`（2073 行）里有完整的交互写入 API——
`addInteractions(file, target, interactions, opts)`、`addInteractionsBatch(file, items, opts)`、`createInteractionWriter(file, ...)`，
事件表 `EVENTS = { OnClick: 16, OnDoubleClick: 17, ... }`，写 `InteractionMap` / `Axure:InteractionCase`，
target 支持 `'WidgetName'` / `{page}` / `{widget, page}`。
**路径是「生成 .rp 之后后处理注入」**，不需要 Axure。

## 六、R2 的入题条件

M1 度量重构完成（四个口径都换掉），否则 R2 改了什么都是在猜。

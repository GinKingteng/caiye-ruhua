# 裁页入画

把网页转成可编辑的 Axure 原型（macOS / Windows）。

**[官网下载（最新版）](https://www.jianqingteng.com/qingtengfang/app/caiye?c=gh)** · [English](https://www.jianqingteng.com/qingtengfang/en/app/caiye?c=gh) · [更新日志](https://www.jianqingteng.com/qingtengfang/changelog?app=caiye&c=gh) · [完整功能说明](https://www.jianqingteng.com/qingtengfang/guides/caiye-complete-guide?c=gh) · [历史版本](https://github.com/GinKingteng/caiye-ruhua/releases)

![裁页入画主界面](https://www.jianqingteng.com/qingtengfang/assets/shots/caiye-1.png)

裁页入画把已上线的网页、本地 HTML 文件（单个文件或整个网站文件夹），或者用一句话让 AI 起草的网页，转成能在 Axure 里继续编辑的原型——不是只能看的截图。转换时左侧显示原网页，完成后可在 Axure 9 或 Axure 11 里继续编辑。

## 三个入口

- **HTML 转原型**
  - **按页面还原**：整页自动拆成元件；页签、菜单、导航切出的不同页面各自成页；长页面自动拆页。
  - **按操作还原**：先扫描可交互控件并分组列出候选（弹窗、页签、展开收起、筛选、悬停显示、输入 / 聚焦提示等），由你勾选要保留的画面，生成「多页跳转」或「平铺一页」。
  - **AI 增强**：先在本机生成基线，只把适合的静态 / 展示页交给你在设置里配置的模型做受控改写；候选通过审计且不弱于基线才采用，否则自动回退。
- **AI 生成原型**：描述要什么页面，AI 先起草网页，再转成 Axure 原型（需先配置模型）。
- **设计检查**：给已有 `.rp`（或 Axure 导出的 HTML、`.zip`、HTML 文件夹、单页 HTML）做原型体检（34 条规则，分结构 / 视觉 / 交互 / 规范 / 内容五类）；也能从网页或规范文档提炼设计规范（颜色、字体、间距、圆角、组件等）。

## 功能

- **整包上传网页文件夹**：CSS、JS、图片、字体一起带上，多个 HTML 时选择入口页；上限 500 个文件、单文件 8 MB、共 40 MB、12 层目录。
- **按操作还原的新画面**：悬停才出现的菜单 / 浮层、聚焦高亮、输入后弹出的建议或校验提示可单独勾选，默认不勾；密码、验证码、银行卡等敏感输入不采集。
- **按操作还原 · 交互版（可选，默认关）**：勾选「交互版」后，采集到的悬停展开、聚焦提示、输入后建议会写成 Axure 原生交互（mouseover/mouseout、focus/blur、change），不再只是静态画面页。目前覆盖“状态块显隐”这一类效果；没有 DOM id、只有纯样式变化（如仅改边框色）或定位不到的步骤会保留画面页并在结果里说明。关闭时行为与原结果一致。
- **原生可编辑元件**：文字、形状、图片、按钮、链接、表单控件（输入框、下拉、单选、多选等），Axure 9 / Axure 11 格式可选。
- **原生表格、动态面板、中继器、弹窗**：表格可转为可编辑的中继器（每行显示真实数据）；页签可转为动态面板；弹窗生成真实的显示 / 隐藏交互。
- **表格 / 中继器的交互数据（Axure 11）**：含按钮、链接、输入框、下拉的表格不再整表跳过——行内控件转成独立元件并随行绑定；行按钮 / 链接点击跳转，支持展开行（OnItemLoad 条件）、表头排序、筛选、分页（有对应控件时）。还原不了的 JS 点击行为逐条给出提示。Axure 9 不支持这些原生行交互，会明确提示并按形状组还原。
- **语义布局最小版**：把卡片、列表、导航转成 Axure 原生编组并加可读命名（如「卡片-专业版」「列表-3项」「导航-主导航」）。改宽 / 改文案只保持左/上锚定与相对位置，不会自动拉伸子元件或自动重排；未覆盖的区域（绝对定位、带边界但未识别的容器）在生成提醒里说明。
- **表单校验与弹窗行为（Axure 11）**：必填 / 格式校验写成提交按钮的原生条件分支（点击后按空值、长度、格式显示错误提示或成功提示）；弹窗支持多入口打开同一面板、遮罩点击关闭、Esc 关闭与关闭前的输入复位。正则只支持常用子集、未知的自定义 JS 校验不还原，会给出提示。
- **文字样式**：真实字体度量、行高、字重、斜体、下划线、删除线、字距、换行与省略等按源页写入 Axure；一段里多种颜色 / 字重 / 链接的富文本保留为一个元件的多段样式，不拆成多个文本框。
- **原生渐变、阴影、页面底色与对齐**：线性 / 径向渐变按 Axure 原生渐变写入，页面背景色、左对齐、z-index 层叠顺序、旋转、透明度、图片原始分辨率与元素级背景图按源页还原；多阴影 / 光效组合仍为位图。锥形 / 重复渐变、虚线、逐边不同边框与四角独立圆角暂以近似处理，并在生成提醒里说明。
- **图表与图标**：折线 / 柱状 / 饼图 / 环图尽量重建为可编辑图形；SVG 图标矢量化。
- **任务与版本**：任务列表、历史任务、多版本、A|B 并排对比、Axure 9 / 11 已生成版本复用。
- **隐私**：本地转换不联网（按页面还原 / 按操作还原 / 设计检查离线规则）；AI 功能只把页面内容或需求发给你自己配置的模型服务商；无需账号。匿名使用统计可在设置里关闭。

当前版本 **1.1.2**：这一版修的是「真网页转起来」时最容易踩的问题——圆角按钮带阴影与代码块里的 ${...} 不再让转换报错；初始隐藏的弹窗/提示/详情/空态进入原生稿（初始隐藏，可在 Axure 里继续编辑）；结果里新增「交互还原提示」，列出检测到但未转换的交互数量；固定导航/底栏不再被挪到页面中段或页尾，表格转中继器与表头对齐；手机页面按移动尺寸出稿；描边图标、按钮底色等视觉问题一并修正。由 JS 驱动的表单校验、筛选、分页、切换等交互仍不会自动变成 Axure 交互（结果里会提示）。详见[更新日志](https://www.jianqingteng.com/qingtengfang/changelog?app=caiye&c=gh)。

## 下载与系统要求

- 最新版（macOS Apple 芯片 / Windows x64）：[官网下载页](https://www.jianqingteng.com/qingtengfang/app/caiye?c=gh)
- 历史版本 / 备用：[GitHub Releases](https://github.com/GinKingteng/caiye-ruhua/releases)
- macOS：Apple Silicon，macOS 12 及以上；下载 zip 解压后把应用拖入「应用程序」。
- Windows：x64，Windows 10 及以上；下载 zip 解压后运行 `setup.exe`，按向导安装。
- 需要自行安装 Axure RP 9 或 Axure RP 11 才能打开生成的 `.rp` 文件。
- 使用 AI 功能需要先在「设置 → 模型」配置你自己的模型服务商与 Key。

## 使用

1. 打开应用，选择顶部的「HTML 转原型」「AI 生成原型」或「设计检查」。
2. HTML 转原型：选文件或整个网页文件夹；按页面还原会在选好后自动开始；按操作还原扫描后勾选画面再生成。
3. 结果页：左侧原网页、右侧 Axure 原型，可切换对照 / 网页 / 结果图、缩放、切页签、切换 Axure 9|11；完成后点「用 Axure 打开」继续编辑。
4. 设计检查：导入已有 `.rp` 或 HTML 做体检，或上传设计规范 / 网页提炼规范；报告可导出 HTML / Word / PDF。

> 如果页面包含 Axure 11 不支持的原生表单控件，会自动按 Axure 9 生成，并在结果页用红字提示。

## English

**Caiye turns a web page into an editable Axure prototype (macOS / Windows).** Point it at a local HTML file or a whole website folder (CSS, JS, images and fonts included), or describe a page in one sentence for the AI generator. It rebuilds the page with native Axure widgets (text, shapes, images, buttons, form controls, tables / repeaters, dynamic panels) instead of pasting a screenshot, and exports `.rp` for Axure 9 or Axure 11.

- **Page restore** converts the full page including tab / menu / navigation views and long pages.
- **Interaction restore** lists click, hover, focus and input states for you to pick and generates a multi-page or tiled prototype.
- **Interactive states (optional, off by default)** emit captured hover / focus / input states as native Axure events (mouseover/mouseout, focus/blur, change) instead of static state pages; steps that cannot be mapped are kept as static pages and reported.
- **Repeaters with live data (Axure 11)** keep inline controls as row-template widgets, with row links / buttons, expandable rows, table-header sorting, filtering and paging where the page provides those controls; unsupported JS behaviours are reported per item.
- **Form validation and modal behaviour (Axure 11)** become native conditional cases (required / length / common formats → error or success messages), with multiple entry points, overlay click close, Escape close and field reset on close.
- **Design check** audits an existing `.rp` against 34 rules and extracts design tokens / specs from web pages or documents.
- Conversion runs locally and offline; AI features send page content only to the model provider you configure. No account needed.

Download the latest macOS / Windows build from the [official download page](https://www.jianqingteng.com/qingtengfang/en/app/caiye?c=gh); older versions and mirror packages are on [GitHub Releases](https://github.com/GinKingteng/caiye-ruhua/releases). A full feature guide is at [guides/caiye-complete-guide](https://www.jianqingteng.com/qingtengfang/en/guides/caiye-complete-guide?c=gh).

## 许可

本仓库源码采用 **PolyForm Noncommercial License 1.0.0**（全文见 [LICENSE](LICENSE)）：个人学习、研究、爱好等**非商业用途免费**；**商业用途需先获得作者授权**。作者保留另行授予商业许可的权利（付费授权、企业版等）。商业授权联系：<verify@jianqingteng.com>。

第三方组件与素材按其各自许可证分发（详见仓库内相关说明与上游声明）。

## 问题反馈

- [GitHub Issues](https://github.com/GinKingteng/caiye-ruhua/issues)
- 官网：https://www.jianqingteng.com/qingtengfang/app/caiye?c=gh

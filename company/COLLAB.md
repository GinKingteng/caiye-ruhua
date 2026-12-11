# 多窗口协作约定（两个 AI 会话同时改这个项目时）

## 为什么需要约定
两个窗口共用同一个文件夹 `proto-studio`。git 只管「历史存档」，不管「同时编辑」：
A 窗口保存 `server.mjs` 时，会直接覆盖 B 窗口正在改的同一文件，且不会报错。
今天已经撞过一次：一个窗口在发 mac beta.6，另一个在发 beta.7，版本号重复。

## 规则 1：文件分区（谁改什么，互不重叠）
| 区域 | 归属窗口 | 具体文件 |
|---|---|---|
| 生成引擎 | 窗口 A | `server.mjs`、`public/`、`vendor/zee-rp/` |
| 打包发布 | 窗口 B | `scripts/`、`win/`、`.github/`、`company/` |
| 共用（只由一个窗口改） | 发版窗口 | 版本号、`history.json`、`config.json` |

要跨区改，先在对话里说明，由用户转达给另一个窗口。

## 规则 2：发版权收口
打包、签名、上传 FTP、改 `apps.json`、改版本号 —— 只允许一个窗口做。
另一个窗口只提交代码，不发版。否则出现两个 beta 同时在线。

## 规则 3：改动节奏
改完一组就 commit，别攒着。同目录下 git 只有一份索引，两个窗口同时 `git add` 会互相污染。

## 规则 4：真要彻底隔离，用 worktree（独立文件夹 + 独立分支）
```bash
# 在项目根目录执行，给第二个窗口建独立工作区
git worktree add /tmp/proto-studio-b -b work-b
```
- 窗口 B 在 `/tmp/proto-studio-b` 里改，窗口 A 留在原目录
- 各改各的，互不覆盖
- 改完各自 commit，再 `git merge work-b` 合回 main（冲突 git 会报，人工解决）
- 回收：`git worktree remove /tmp/proto-studio-b`

## 结论
默认用「规则 1 + 2」（零成本，靠分工）；需要两个窗口都改同一批文件时，上 worktree。

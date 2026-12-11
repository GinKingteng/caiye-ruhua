# Windows 版构建与发布 · 交接文档

> 写给接手 Windows 构建的任务。读完这一份可以直接从当前状态继续，不需要重新摸索。
> 最后更新：2026-12-11 21:00

---

## 一句话

Windows 外壳（Electron）、资源组装、CI 流水线都已跑通。当前 beta.8 的 Windows 包已经在 GitHub Release 里了，站点 `apps.json` 还差一条 windows 条目；如果你判断需要重打，按第 5 节走，坑都在第 9 节。

---

## 1. 现状（2026-12-11 21:00）

| 项 | 状态 |
|---|---|
| GitHub Release | `v0.9.0-beta.8` 已有 `caiye-0.9.0-beta.8-win-x64.zip`（176.8 MB），2026-12-11 12:31 UTC 由 CI 从提交 `bcdc66e` 构建 |
| 站点 `apps.json` | beta.8 只登记了 `macos/arm64`；windows 最新条目停在 **beta.7（GitHub 直链）** |
| 下载分流 | 站点按 `platform` 分流：Windows 走 GitHub Release 直链，mac 走站内 `downloads/caiye/` |
| mac 现状 | 线上 beta.6，另一窗口正在推进 beta.8，**版本号会撞，见坑 8** |
| 转换引擎 | 默认输出 **Axure RP 11**；页面含表单控件时自动降级 9 并带 warning |
| 渠道参数 | `/api/open-url` 已按平台补 `ch=caiye-mac` / `caiye-win`（本次改动已在 HEAD） |

---

## 2. 流水线全景

```
源码（server.mjs / public / vendor / win/）
   │
   ├─ scripts/pack-win.mjs --python <CPython>
   │      └─ 组装 build-win/stage/{server,pyenv}
   │         （不再带 chrome-headless-shell，复用外壳 Chromium）
   │
   ├─ npx electron-builder --win zip --x64
   │      └─ win/dist/caiye-<version>-win-x64.zip
   │
   ├─ CI 的「bundled runtime smoke」：用包里那份 python + 外壳 CDP 真转一页
   │
   └─ GitHub Release（tag v<version>）+ 站点 apps.json 条目
```

**本地 mac 不能打 Windows 包**（electron-builder 的 zip target 需要 Windows 或 wine）。本地只能做两件事：

1. `node scripts/pack-win.mjs` 组装资源 + 起服务验证转换链路；
2. 用 Electron 35（mac 版）跑 `--selftest` 验证壳逻辑。

**真正的构建在 GitHub Actions**：`.github/workflows/windows.yml`，push 到 `main` 自动跑，或 `workflow_dispatch` 手动。

---

## 3. 关键文件

| 文件 | 作用 |
|---|---|
| `win/main.js` | Electron 主进程：起 server、轮询 `/api/doctor`、目录选择桥、任务数桥、关窗确认、CDP worker 窗口 |
| `win/preload.js` | 渲染层桥（`window.webkit`） |
| `win/package.json` | 壳的版本号、electron / electron-builder 依赖 |
| `win/electron-builder.yml` | 打包配置：`extraResources` 指向 `../build-win/stage`、`electronLanguages` 只留中英、`artifactName` |
| `win/assets/icon.ico` | 图标（从 mac 的 icns 转的，16–256 多尺寸） |
| `win/README.md` | 给最终用户的安装/数据位置/排障说明 |
| `scripts/pack-win.mjs` | 组装 `build-win/stage`，带结构校验，缺文件非零退出 |
| `scripts/ci-electron-host.js` | CI 里的「外壳替身」：隐藏 Electron 窗口 + CDP 9333 |
| `.github/workflows/windows.yml` | 两个 job：`smoke`（服务冒烟）、`package`（组装→真转→打包→Release） |

---

## 4. 版本号：三处必须一致

1. `server.mjs` 的 `const APP_VERSION = '0.9.0-beta.X'`
2. `win/package.json` 的 `"version": "0.9.0-beta.X"`
3. 站点 `qingtengfang/data/apps.json` 里新增条目的 `version`

`win/package.json` 的版本决定 zip 文件名和 release tag；`APP_VERSION` 决定界面「关于」显示；站点条目决定访客看到哪版。

---

## 5. 重打一次 Windows 包

### 5.1 准备

```bash
cd proto-studio
git pull                       # 拿最新
git status                     # 确认工作区干净（history.json 的改动可以不管）
```

确认 `server.mjs` 里 `APP_VERSION` 与 `win/package.json` 的 version 是目标版本。

### 5.2 本地先验一遍转换链路（在 mac 上）

```bash
# 1) 组装资源（需要 CPython 安装目录；CI 用 runner 的，本地随便指一个 3.12 即可）
node scripts/pack-win.mjs --python /path/to/python3.12

# 2) 用组装出来的 server 起服务
cd build-win/stage/server
PORT=7793 PROTO_DATA=/tmp/cyrh-win-check \
  /path/to/electron/Electron.app/Contents/MacOS/Electron \
  ../../win/main.js --selftest        # 壳自检（8 项）
# 或直接用 node 跑服务：
PORT=7793 RAIZEN_DATA=/tmp/cyrh-win-check node server.mjs
```

服务起来后 `/api/doctor` 200、`/` 能打开、转一页能出 `.rp`，就说明资源没缺。

> 端口别用 7788——正式应用占着。测试用 7791/7793/7799。

### 5.3 触发 CI

```bash
git add -A && git commit -m "release(win): 版本 0.9.0-beta.X"
git push origin main
```

push main 会自动跑 `.github/workflows/windows.yml`。看进度：

```bash
# 用仓库 .secrets/gh_token.json 里的 token 调 API（gh CLI 本机没装）
TOKEN=$(python3 -c "import json;print(json.load(open('/Users/jianqingteng/Documents/deepseek-harness/default-workspace/.secrets/gh_token.json'))['access_token'])")
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://api.github.com/repos/GinKingteng/caiye-ruhua/actions/runs?per_page=3" \
  | python3 -c "import json,sys;[print(r['id'],r['head_sha'][:7],r['status'],r['conclusion']) for r in json.load(sys.stdin)['workflow_runs']]"
```

### 5.4 等什么

`package` job 必须全绿，重点看这几步：

- `Assemble runtime resources`（pack-win 结构校验）
- `Smoke with bundled runtime`（**用包内 python + 外壳 CDP 真转一页**，rp 文件头校验接受 `acef0900`/`acef0b00`）
- `Build zip` + `Verify package layout`
- `Publish to GitHub Release`（自动建 tag、上传 zip）

任何一步红，先看 artifact `package-logs` 里的 `bundled-srv.log`。

### 5.5 拿产物

- CI artifact：`caiye-windows`（zip）
- 或从 Release 直取：`https://github.com/GinKingteng/caiye-ruhua/releases/download/v<version>/caiye-<version>-win-x64.zip`

---

## 6. 上架到站点

站点的源码仓库是 `../qingtengfang`（git remote：`github.com/GinKingteng/site-apps`）。

### 6.1 加 apps.json 条目

编辑 `qingtengfang/data/apps.json`，在 `apps.caiye.versions` **数组最前面**插入（新版本排最前）：

```json
{
  "version": "0.9.0-beta.8",
  "platform": "windows",
  "arch": "x64",
  "file": "https://github.com/GinKingteng/caiye-ruhua/releases/download/v0.9.0-beta.8/caiye-0.9.0-beta.8-win-x64.zip",
  "size": 176842445,
  "sha256": "<zip 的真实 sha256>",
  "date": "2026-12-11",
  "notes": "与 mac 同步的修复；转换走外壳自带 Chromium。",
  "mirror": ""
}
```

> 也可以走站点后台：`/admin/app/caiye/versions`（有上传/填写表单），走后台就不必手改 JSON。
> 无论哪条路径，字段必须一致。

字段规矩（照抄现有条目）：

- `file` 可以是站内相对路径（mac 那样）或 **GitHub Release 绝对 URL**（Windows 现在这样，因为站点带宽只有几十 KB/s）
- `size` 是字节数，`sha256` 用 `shasum -a 256 <zip>` 现算
- 不要留重复条目：同 version + platform + arch 只能有一条

### 6.2 提交

```bash
cd ../qingtengfang
git add data/apps.json
git commit -m "release(caiye): 0.9.0-beta.8 Windows 上架"
git push origin main
```

> 站点线上是怎么部署的（FTP 还是仓库直挂）见 `.secrets/青藤坊-基础设施与凭据.md`。
> 历史上是 FTP 上传 `htdocs/qingtengfang/`，改完本地仓库内容后要按那份文档同步。

### 6.3 验证站点

```bash
# 应用页（Windows 访客应看到 Windows 版入口与版本号）
curl -s -m 8 -H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)" \
  "http://www.jianqingteng.com/qingtengfang/app/caiye" | grep -o "0.9.0-beta.8" | head -3

# 下载路由：不传 platform 时按 UA 判；显式指定最稳
curl -sI -m 10 -H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)" \
  "http://www.jianqingteng.com/qingtengfang/download/caiye/0.9.0-beta.8?platform=windows" | head -6
```

期望：页面显示 beta.8；下载请求返回 302/200 且 `Content-Length` 与 zip 大小一致。

---

## 7. 验证清单（别只看 CI 绿）

必做：

- [ ] `package` job 全绿，且 `Smoke with bundled runtime` 那一步有「随包运行时 OK」字样（不是跳过）
- [ ] Release 里 asset 名、大小、sha256 与站点条目一致
- [ ] `win/dist/*.zip` 解包后：`裁页入画.exe`、`resources/app.asar`、`resources/server/server.mjs`、`resources/server/public`、`resources/server/vendor`、`resources/pyenv/python/python.exe`、`resources/pyenv/python/Lib/site-packages/PIL` 都在
- [ ] `resources/app.asar` 内只有 `main.js` / `preload.js` / `package.json` / `assets/icon.ico`（不该有 server/ 或 pyenv/）
- [ ] 站点按 Windows UA 访问看到新版本号和下载按钮
- [ ] 下载链接 302/200，`Content-Length` 一致
- [ ] 若手边有 Windows 机器：双击运行 → 首启 SmartScreen「更多信息 → 仍要运行」→ 主界面起来 → 转一页 → `.rp` 用 Axure 打开
- [ ] 渠道：Windows 上点「关于 → 青藤坊官网」，浏览器地址栏是 `?ch=caiye-win`

**验不到就如实写**：没有真机会话里别声称「真机验证通过」。

---

## 8. 凭据

全部在：

```
/Users/jianqingteng/Documents/deepseek-harness/default-workspace/.secrets/
├── 青藤坊-基础设施与凭据.md   ← 站点 FTP / 域名 / 后台账号
├── gh_token.json              ← GitHub token（Actions 查询、Release 操作）
└── ...
```

规则：**这些内容不进 git、不写进交接文档正文、不发到对话里**。仓库里只出现「去 .secrets 取」。

CI 里的 Release 发布用的是仓库 secrets 的 `GITHUB_TOKEN`，不需要手动配。

---

## 9. 坑（都踩过，照做能省时间）

1. **端口**：正式应用占用 `7788`。任何测试实例用 `7791` / `7793` / `7799`，并用 `PORT=` 指定。
2. **`ELECTRON_RUN_AS_NODE=1` 会污染 shell**：它让 `Electron` 可执行变成 node。在当前 shell 里跑 `node` 或 Electron 前，用 `env -u ELECTRON_RUN_AS_NODE`。
3. **PowerShell 数组行内注释**：`$paths = @('a','b') # 注释` 会把注释当数组元素导致路径校验失败（CI 里已修两次）。改动 workflow 时把注释放独立行。
4. **rp 文件头**：RP9 = `acef0900`，RP11 = `acef0b00`。CI 校验接受两者；引擎默认输出 11，含表单控件的页面自动降级 9。
5. **不随包 chrome-headless-shell**：`CDP` 走外壳 Electron 的隐藏窗口（`CAIYE_CDP_ENDPOINT`）。`pack-win.mjs` 与 `electron-builder.yml` 都不要再加回 chrome 目录，否则包会多 234 MB。
6. **字体度量差异**：mac 和 Windows 的字体渲染不同（同字号在 win 上更宽、换行更多）。同一份 HTML 两边产出不会逐像素一致，这是已知的，不要当成 bug 去改引擎。
7. **`extraResources` 路径**：`win/electron-builder.yml` 里 `../build-win/stage/server` 是相对 `win/` 目录的；CI 的 `working-directory: win` 下执行，本地在根目录跑 `npx electron-builder` 会找不到——必须 `cd win` 再跑。
8. **版本号别撞**：站点下载路由按 `version + platform` 匹配。mac 与 Windows 如果同版本号，路由不会混（有 platform 字段），但**页面展示和 apps.json 条目容易叠**。发之前先看一眼 `apps.json` 里最新几条是什么平台。
9. **`pack-win.mjs` 的 `--python` 必须给绝对路径**，CI 传的是 `$env:PY_PREFIX`（Python 安装前缀，不是 python.exe）。
10. **history.json 会经常脏**：那是运行产物，提交前不要把它混进 release 提交。

---

## 10. 回滚

| 层 | 怎么做 |
|---|---|
| 站点条目 | `apps.json` 删掉新条目 → commit → 同步线上（同 6.2） |
| Release | GitHub 页面删 tag/asset，或 `gh release delete v<version> --yes` |
| 代码 | `git revert <commit>` 或回退到上一个 release 提交 |
| 包 | 站内下载目录删 zip（若放过） |

---

## 11. 协作（两个窗口在同一个目录）

遵守 `company/COLLAB.md`：

- **文件分区**：生成引擎（`server.mjs`/`public/`/`vendor/`）与打包发布（`scripts/`/`win/`/`.github/`/`company/`）分开
- **发版权收口**：版本号、`history.json`、打包上传只由一个窗口做
- 改完一组就 commit；要彻底隔离用 `git worktree add /tmp/proto-studio-b -b work-b`

本次 Windows 任务属于「打包发布」区，**不要动 `server.mjs` / `public/` / `vendor/`**，需要改引擎先和引擎窗口打招呼。

---

## 12. 完成定义

做完了应该能回答这些问题：

1. `v0.9.0-beta.8` 的 Release asset 名、大小、sha256 是多少？
2. 站点 `apps.json` 里 beta.8 的 windows 条目指向哪里？
3. 从 Windows 机器上打开站点，看到的是哪个版本、点下载拿到的是哪个包？
4. 包解开后 `resources/pyenv/python/python.exe` 存在吗？
5. 没有真机的情况下，哪几条是「验过」、哪几条是「只能等真机」？

答不上来就不要说完成。

#!/bin/bash
# 发版唯一入口：先自检，全绿才同步到正式版并打包。
# 任何一项红都直接退出，绝不带着问题发出去。
set -e
set -o pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
DEV="/tmp/cyrh-dev.app"
LIVE="/Applications/裁页入画.app"
NODE="$DEV/Contents/Resources/bin/node"
VER="${1:?用法: scripts/release.sh 1.2.0}"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VER" "$DEV/Contents/Info.plist" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VER" "$DEV/Contents/Info.plist" 2>/dev/null || true

echo "== 1/5 同步源码到开发实例 =="
# 单文件同步不需要 --delete（对目录用 --delete 会误删开发实例里的产物与配置）
rsync -a "$HERE/server.mjs" "$DEV/Contents/Resources/server/"
rsync -a "$HERE/public/" "$DEV/Contents/Resources/server/public/"
rsync -a "$HERE/vendor/" "$DEV/Contents/Resources/server/vendor/"
rsync -a --exclude node_modules --exclude config.json --exclude history.json --exclude 'out' --exclude 'dist' --exclude 'build' --exclude 'tests' --exclude '.git' --exclude '.github' --exclude '.bak-*' --exclude 'shots' --exclude 'mac' --exclude 'win' --exclude 'dbg*.mjs' --exclude '__pycache__' --exclude '*.pyc' --exclude 'checkup/tests' "$HERE/" "$DEV/Contents/Resources/server/" 2>/dev/null || true

echo "== 2/5 重启开发实例（7799）=="
lsof -ti :7799 | xargs kill -9 2>/dev/null || true
sleep 1
# 测试实例必须与正式版隔离数据目录：否则 smoke/check/ui-check 产生的测试任务会写进正式 history.json
( cd "$DEV/Contents/Resources/server" && PROTO_USAGE_DISABLED=1 PORT=7799 PROTO_OUT=/tmp/cyrh-dev-out PROTO_DATA=/tmp/cyrh-dev-data SMOKE=1 \
    nohup "$NODE" server.mjs > /tmp/srvDev.log 2>&1 & )
sleep 4

echo "== 3/5 冒烟 =="
SMOKE_BASE=http://127.0.0.1:7799 "$NODE" "$HERE/scripts/smoke.mjs"

echo "== 4/5 回归 29 项 =="
SMOKE_BASE=http://127.0.0.1:7799 "$NODE" "$HERE/scripts/check.mjs" | tail -3

# 导入回归门禁（评测报告里的 P0 退化点：表单语义 / 浮层综合夹具 / 交互 / 表格）
"$NODE" "$HERE/scripts/import-gate.mjs" | tail -12

echo "== 4.1/5 转换保真度量（manifest 6 样本 + 退化门禁）=="
# 固定样本集（tests/baseline/manifest.json）+ 与最近一份 baseline 比 delta（--prev），退化即 exit 1。
# 为什么这样接：
#   · 只在本机仓库的 tests/baseline/ 里找「最近一份 baseline」（*.json，排除 manifest.json）；
#     该目录下 *.json 基线被 .gitignore 忽略，每台机器各自积累，因此用「最近一份」而不是仓库里的固定路径。
#   · 带 prev 时 audit-metrics 逐指标按 GATES（方向+容差）判退化；退化、缺失/null/unknown/not-run
#     （未验证）都会 exit 1，由 set -e 拦住发布。
#   · 没有 prev（首次建立基线）时：明确打印「未验证（无上一份 baseline）」，只跑旧的 M7a 阈值门禁并写出新基线。
#     这是「未验证」而不是「通过」；跑完这一轮后下一轮就有可比的 baseline。
#   · 如果最近一份 baseline 的样本集/文件名集合与 manifest 不一致（例如某次跑的是 --all），
#     audit-metrics 会把总量指标判为不可比（未验证）并 exit 1 —— 需要先确认它来自同一 6 样本集
#     或跑一次不带 --prev 的 manifest audit 重建基线。
#   · 真实转换 + 截图，耗时约 1 分钟（本机实测 6 样本约 45s），放在 import-gate 之后、UI 走查之前。
PREV_BASELINE="$(ls -t "$HERE/tests/baseline/"*.json 2>/dev/null | grep -v '/manifest\.json$' | head -1 || true)"
if [ -n "$PREV_BASELINE" ]; then
  echo "  上一份 baseline：$PREV_BASELINE"
  PORT=7799 "$NODE" "$HERE/scripts/audit-metrics.mjs" --manifest "$HERE/tests/baseline/manifest.json" --prev "$PREV_BASELINE"
else
  echo "  ！未验证（没有上一份 baseline）：只跑 manifest 6 样本并写新基线，不做 delta 退化门禁"
  PORT=7799 "$NODE" "$HERE/scripts/audit-metrics.mjs" --manifest "$HERE/tests/baseline/manifest.json"
fi

echo "== 4.1b/5 本地 20 真实样本回归 =="
# 真实样本来自 ~/Documents/青藤原型/import-*.html（sha256 去重取最近 20），只在本机读取、不进仓库。
# 本地样本目录/文件不存在时 real-samples.mjs 会明确打印 SKIP 并 exit 0（未验证而非静默通过）。
# 这一步依赖本机真实样本目录、耗时数分钟（20 个样本完整转换）；若本机没有样本或需要提速，
# 可用 CAIYE_SKIP_REAL_SAMPLES=1 明确跳过（会打印 skip，未验证）。
if [ "${CAIYE_SKIP_REAL_SAMPLES:-0}" = "1" ]; then
  echo "  SKIP 20 真实样本回归：CAIYE_SKIP_REAL_SAMPLES=1（未验证）"
else
  PORT=7799 "$NODE" "$HERE/scripts/real-samples.mjs" --count 20
fi

echo "== 4.1c/5 交互结构门禁（ix-gate：rp-read 读 .rp 结构断言）=="
# 自起隔离实例（随机端口 + 临时数据），不依赖 7799 的状态；断言页数/动作数/页面引用/悬空引用/命名可读。
"$NODE" "$HERE/scripts/ix-gate.mjs"

echo "== 4.1d/5 通用性回归门禁（15 用户样例 + 基线对比）=="
# 2027-01-01：整组显隐折叠曾把 u6 表单字段区块误当列表项 → 转换 500（只在批量重转时暴露）。
# 样例 manifest/基线与仓库分开（仓库上一级 qa-evidence）；可用 CAIYE_SAMPLE_MANIFEST / CAIYE_SAMPLE_BASELINE 覆盖。
# 转换失败、converted 下降、rpBytes/actions 增长 >20% 即 exit 1，由 set -e 拦住发布；样例缺文件时明确打印未验证。
SAMPLE_MANIFEST="${CAIYE_SAMPLE_MANIFEST:-$HERE/../qa-evidence/2027-01-01-caiye-recheck/generality-gate-manifest-2027-01-01.json}"
SAMPLE_BASELINE="${CAIYE_SAMPLE_BASELINE:-$HERE/../qa-evidence/2027-01-01-caiye-recheck/generality-gate-baseline-2027-01-01.json}"
if [ -f "$SAMPLE_MANIFEST" ] && [ -f "$SAMPLE_BASELINE" ]; then
  "$NODE" "$HERE/scripts/sample-regression-gate.mjs" --manifest "$SAMPLE_MANIFEST" --prev "$SAMPLE_BASELINE" --json /tmp/caiye-sample-gate.json | tail -8
else
  echo "  ！未验证：缺样例 manifest 或基线（$SAMPLE_MANIFEST）"
fi

echo "== 4.1e/5 全量单测（node --test tests/*.test.mjs）=="
# 与之前手动跑的全量单测同一命令；输出存 /tmp，失败时 tail 出失败详情再退出（set -e 下 if 保护）。
if ! "$NODE" --test --test-force-exit --test-concurrency=2 --test-timeout=240000 "$HERE"/tests/*.test.mjs > /tmp/caiye-full-tests.log 2>&1; then
  tail -60 /tmp/caiye-full-tests.log
  echo "  ！全量单测失败（/tmp/caiye-full-tests.log）"
  exit 1
fi
grep -E "^ℹ (tests|pass|fail|skipped)" /tmp/caiye-full-tests.log | tail -4

# UI 走查：只测「用户一上手会碰、且一碰就能看见」的路径。
# 线上出过的两个 P0（只读输入框、tab 切回像死了）两个接口测试都抓不到，必须靠它。
PORT=7799 "$NODE" "$HERE/scripts/ui-check.mjs" | tail -4

# M0 多档视口 + 选择文件残留/设置文案/无障碍回归（只读，不写数据）
PORT=7799 "$NODE" "$HERE/scripts/ui-m0-ux-widths.mjs" | tail -2
PORT=7799 "$NODE" "$HERE/scripts/ui-m0-a11y-pick.mjs" | tail -2
# 状态一致性与布局：设置页隐藏顶栏/快捷键隔离/返回恢复、三页铺满、结果图放大、英文复数
"$NODE" "$HERE/scripts/ui-m0-state-consistency.mjs" | tail -2

echo "== 4.2/5 原型体检回归 =="
NODE="$NODE" "$NODE" "$HERE/scripts/checkup-size.mjs"
NODE="$NODE" "$NODE" "$HERE/scripts/checkup-check.mjs"
# 体检/规范旧顶栏走查由 M0 新壳替代：旧选择器不再适用，改由 ui-check.mjs 的 M0 分支验证设计检查工作区
# 必须测 7799 新源码实例，不能测 7788 旧正式版（新 UI 断言会在同步前失败）
PORT=7799 "$NODE" "$HERE/scripts/ui-check.mjs" | tail -3

echo "== 4.5/5 重编壳层（Swift）=="
# 壳层二进制不会随源码同步自动更新：不重编会留下旧壳（曾出现旧壳探 /api/doctor 被令牌校验 401 → 卡在启动页）
if [ -f "$HERE/mac/ProtoStudio.swift" ] && command -v swiftc >/dev/null 2>&1; then
  swiftc -O -target arm64-apple-macos12.0 "$HERE/mac/ProtoStudio.swift" -o "$HERE/mac/ProtoStudio.bin.tmp" 2>&1 | tail -3
  cp "$HERE/mac/ProtoStudio.bin.tmp" "$DEV/Contents/MacOS/ProtoStudio"
  rm -f "$HERE/mac/ProtoStudio.bin.tmp"
fi

echo "== 5/5 同步到正式版并打包 =="
# 发布前先清理旧实例与占用 7788 的孤儿进程：否则新 node 会因端口占用启动失败、反复重启
pkill -9 -x ProtoStudio 2>/dev/null || true
lsof -ti :7788 -sTCP:LISTEN 2>/dev/null | xargs -r kill -9 2>/dev/null || true
sleep 1
# 用户数据与安装产物不能被源码覆盖：config.json 含 API Key，history.json 是任务历史
rsync -a --exclude 'config.json' --exclude 'history.json' --exclude 'out' --exclude 'node_modules' --exclude 'checkup/tests' \
  "$DEV/Contents/Resources/server/" "$LIVE/Contents/Resources/server/"
cp "$DEV/Contents/MacOS/ProtoStudio" "$LIVE/Contents/MacOS/ProtoStudio"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VER" "$LIVE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VER" "$LIVE/Contents/Info.plist"
codesign --force --deep --sign - "$LIVE" >/dev/null 2>&1
rm -rf /tmp/dmgrel && mkdir -p /tmp/dmgrel
ditto "$LIVE" /tmp/dmgrel/裁页入画.app
ln -s /Applications /tmp/dmgrel/Applications
rm -f "$HOME/Documents/青藤原型/裁页入画-$VER.dmg"
hdiutil create -volname "裁页入画" -srcfolder /tmp/dmgrel -ov -format UDZO "$HOME/Documents/青藤原型/裁页入画-$VER.dmg" >/dev/null
echo "打包完成：$HOME/Documents/青藤原型/裁页入画-$VER.dmg"

# 第 5 步开头 kill 了客户端，这里把它拉起来 —— 否则发版后用户点图标前，服务是停的
open --env PROTO_USAGE_DISABLED=1 "$LIVE"
sleep 5
echo "客户端已启动：$(curl -s --max-time 5 http://127.0.0.1:7788/api/health | head -80 | head -c 80)"
echo "== 打包干净 macOS zip =="
"$HERE/scripts/pack-mac.sh" "$VER"

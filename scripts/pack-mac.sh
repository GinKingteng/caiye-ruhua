#!/bin/bash
# 从源码白名单 + 当前安装版应用骨架组装干净的 macOS 分发包。
# 绝不直接压缩正式版应用：正式版 server 目录含 config.json / history.json / out / dist 等用户数据。
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
LIVE="/Applications/裁页入画.app"
VER="${1:?用法: scripts/pack-mac.sh <version> [output-zip]}"
OUT="${2:-$HERE/../caiye-dist/caiye-$VER-macos-arm64.zip}"
STAGE="$(mktemp -d /tmp/cyrh-pack.XXXXXX)"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/裁页入画.app"
mkdir -p "$APP"
# 应用骨架与二进制运行时（排除 server 目录，后面按白名单重建）
rsync -a --exclude 'Contents/Resources/server' "$LIVE/" "$APP/"
SRV="$APP/Contents/Resources/server"
mkdir -p "$SRV/scripts" "$SRV/public" "$SRV/prompt" "$SRV/checkup" "$SRV/vendor" "$SRV/lib"
# 与 Windows pack-win.mjs 的 SERVER_ITEMS 保持一致：只拷运行时需要的内容
for f in server.mjs scene-snapshot.mjs platform.mjs rp1parse.mjs i18n-server.mjs usage.mjs README.md; do
  cp "$HERE/$f" "$SRV/$f"
done
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$HERE/public/" "$SRV/public/"
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$HERE/lib/" "$SRV/lib/"
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$HERE/vendor/" "$SRV/vendor/"
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$HERE/prompt/" "$SRV/prompt/"
rsync -a --exclude 'tests' --exclude '__pycache__' --exclude '*.pyc' "$HERE/checkup/" "$SRV/checkup/"
for f in visual-metrics.py checkup-image.py checkup-pdf.py; do
  cp "$HERE/scripts/$f" "$SRV/scripts/$f"
done
# 代码签名保持一致（ad-hoc 重签整个 app）
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
rm -f "$OUT"
mkdir -p "$(dirname "$OUT")"
# 不用 ditto 的 sequesterRsrc：避免产生 __MACOSX 垃圾；--norsrc 不带资源叉/扩展属性
ditto -c -k --keepParent --norsrc "$APP" "$OUT"
# 分发包内容校验：禁止用户数据、旧包、测试、构建缓存进入
python3 - "$OUT" <<'PY'
import sys,zipfile,re
p=sys.argv[1]; z=zipfile.ZipFile(p); names=z.namelist()
bad=[]
for n in names:
    if (n.startswith('__MACOSX') or '/__MACOSX/' in n or n.endswith('.DS_Store') or '/._' in n
        or n.startswith('._') or '/server/config.json' in n or '/server/history.json' in n
        or '/server/out/' in n or '/server/dist/' in n or '/server/tests/' in n
        or '/server/.git' in n or '/server/.github' in n or '/server/.bak' in n
        or '/server/dbg' in n or '/server/__pycache__/' in n or ('/server/' in n and n.endswith('.pyc'))
        or '/server/mac/' in n or '/server/win/' in n or '/server/shots/' in n):
        bad.append(n)
need=['/Contents/MacOS/ProtoStudio','/Contents/Resources/bin/node','/Contents/Resources/server/server.mjs','/Contents/Resources/server/scene-snapshot.mjs','/Contents/Resources/server/lib/task-api.mjs','/Contents/Resources/server/lib/task-store.mjs',
      '/Contents/Resources/server/public/index.html','/Contents/Resources/server/prompt/system.md',
      '/Contents/Resources/server/checkup/run-checkup.mjs','/Contents/Resources/server/scripts/checkup-pdf.py']
missing=[x for x in need if not any(n.endswith(x) for n in names)]
print('zip:',p,'entries:',len(names),'size:',__import__('os').path.getsize(p))
if bad:
    print('FORBIDDEN FILES:',len(bad)); print('\n'.join(bad[:20])); sys.exit(1)
if missing:
    print('MISSING REQUIRED:',missing); sys.exit(1)
print('CLEAN PACKAGE OK')
PY

#!/bin/bash
# 历史 bug 回归用例（L3 端到端）。用法：./tests/e2e-bugs.sh [BASE]
# 依赖：ego-browser（真实浏览器点击，不用接口测）
BASE=${1:-http://127.0.0.1:7788}
cd "$(dirname "$0")/.." || exit 1

check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "  PASS  $1"; else echo "  FAIL  $1  期望=$2 实际=$3"; FAIL=1; fi
}

echo "== 1. 选文件后立刻出现预览（不刷新、不等转换完）"
OUT=$(timeout 90 ego-browser nodejs <<'EOF'
const task = await taskSpace("cyrh-e2e");
const page = await task.page("p1");
await page.goto("http://127.0.0.1:7788", { waitUntil: "domcontentloaded" });
await page.evaluate(() => new Promise(r => setTimeout(r, 1200)));
await page.setInputFiles("#fileIn", "tests/fixtures/baseline-full.html");
await page.evaluate(() => new Promise(r => setTimeout(r, 1200)));
const r = await page.evaluate(() => { const f = document.querySelector('#runPrev'); return { hasSrc: !!f.getAttribute('src'), run: getComputedStyle(document.querySelector('#running')).display }; });
console.log(JSON.stringify(r));
EOF
)
echo "$OUT" | grep -q '"hasSrc":true' && check "预览 iframe 有源" true true || check "预览 iframe 有源" true false

echo "== 2. 结果页三向切换（对照→网页→对照→结果图）"
OUT=$(timeout 90 ego-browser nodejs <<'EOF'
const task = await taskSpace("cyrh-e2e");
const page = await task.page("p1");
await page.goto("http://127.0.0.1:7788", { waitUntil: "domcontentloaded" });
await page.evaluate(() => new Promise(r => setTimeout(r, 1500)));
await page.evaluate(() => { const t = [...document.querySelectorAll('#taskList .task')].find(x => !(x.textContent||'').includes('失败')); if (t) t.click(); });
await page.evaluate(() => new Promise(r => setTimeout(r, 2600)));
const r = { tabs: document.querySelectorAll('#done .seg button, #done [data-vt]').length };
await page.evaluate(() => { const b = [...document.querySelectorAll('#done [data-vt]')]; b[1] && b[1].click(); });
await page.evaluate(() => new Promise(r => setTimeout(r, 500)));
r.web = await page.evaluate(() => !document.querySelector('#cmpBox')?.hidden);
await page.evaluate(() => { const b = [...document.querySelectorAll('#done [data-vt]')]; b[0] && b[0].click(); });
await page.evaluate(() => new Promise(r => setTimeout(r, 500)));
r.back = await page.evaluate(() => !document.querySelector('#cmpBox')?.hidden);
console.log(JSON.stringify(r));
EOF
)
echo "$OUT" | grep -q '"web":true' && echo "$OUT" | grep -q '"back":true' && check "三向切换可回" true true || check "三向切换可回" true false

echo "== 3. 结果页底部按钮数量（有产物任务）"
OUT=$(timeout 60 ego-browser nodejs <<'EOF'
const task = await taskSpace("cyrh-e2e");
const page = await task.page("p1");
await page.evaluate(() => { const t = [...document.querySelectorAll('#taskList .task')][0]; if (t) t.click(); });
await page.evaluate(() => new Promise(r => setTimeout(r, 2600)));
const n = await page.evaluate(() => [...document.querySelectorAll('#ft button')].length);
console.log(JSON.stringify({ buttons: n }));
EOF
)
echo "$OUT" | grep -qE '"buttons":[5-9]' && check "底部按钮≥5" true true || check "底部按钮≥5" true false

echo "== 4. 服务健康 + 版本号"
V=$(curl -s --max-time 3 "$BASE/api/about" | python3 -c "import sys,json;print(json.load(sys.stdin).get('version',''))" 2>/dev/null)
check "关于版本非空" true "$([ -n "$V" ] && echo true || echo false)"

if [ "${FAIL:-0}" = "1" ]; then echo "RESULT: FAIL"; exit 1; fi
echo "RESULT: PASS"

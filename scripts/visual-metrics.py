#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""视觉尺子 v2：源网页 vs Axure 渲染图，3×3 分区差异。

v1 拿 page_1.png 与 01-preview.png 比 —— 两张都是 Axure 渲染图，同源，
只能量「渲染管线自不一致」，量不到「源页差多少」。v2 补上源页一边：

  # 1) 现截源页（优先；无头 Chromium 1440×900 视口）
  python3 scripts/visual-metrics.py \
      --source-html ~/Documents/青藤原型/import-<id>.html \
      --preview     ~/Documents/青藤原型/html-<id>/01-preview.png \
      --out /tmp/src.png --viewport 1440x900

  # 2) 复用已有源页截图
  python3 scripts/visual-metrics.py --src-shot /tmp/src.png --preview <产物>/01-preview.png

  # 3) 旧用法（产物目录里的 page_1.png vs 01-preview.png）
  python3 scripts/visual-metrics.py <产物目录>

口径：
  · 差异率 = 两图逐像素 RGB 差的通道均值 / 255 × 100%，按 3×3 分块各自求均值，
    整体值是 9 块的平均（不是再对整图求一次 —— 保持与分块口径一致）。
  · 对齐（--align）：
      content（默认）两图各自裁掉背景页边（左上角主色，tol=6），再统一到同一尺寸
                  （高度取较小者，宽度取较小者居中裁）。预览图常是「内容包围盒 ×2」
                  出的图，直接拉成 1440×900 会横向变形；内容对内容才比得动。
      viewport     两图都 cover 到视口尺寸（1440×900）。预览图正好是视口的整数倍
                  （如 2880×1800 = 2×）时这个口径最准。
  · 尺寸语义不一致时输出 previewScaled / sizeMismatch，不把差异当成纯视觉差距。

输出一行 JSON（stdout）：
  {"ok":true,"visual":{"mean":..,"blocks":[9],"blockOrder":[..]}, ...}
  {"ok":false,"error":"..."}  —— 截不到图 / 图打不开时明确失败，不编数字。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

try:
    from PIL import Image, ImageChops, ImageStat
except Exception as e:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "PIL 不可用: %s（用内置 python: "
                      "/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12 "
                      "并设 PYTHONPATH=…/pyenv/site）" % e}, ensure_ascii=False))
    sys.exit(1)

BLOCK_ORDER = ["左上", "中上", "右上", "左中", "中中", "右中", "左下", "中下", "右下"]
GRID = 3

# 无头浏览器候选：先环境变量，再 app 内置（与 vendor/zee-rp/studio/cdp.mjs 同源），
# 最后系统 Chrome/Chromium。找不到就报错，不假装截到。
CHROME_CANDIDATES = [
    "/Applications/裁页入画.app/Contents/Resources/chrome/chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "/Applications/裁页入画.app/Contents/Resources/chrome/chrome-headless-shell-mac-x64/chrome-headless-shell",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
]


def find_chrome():
    cands = []
    if os.environ.get("CHROME_BIN"):
        cands.append(os.environ["CHROME_BIN"])
    cands.extend(CHROME_CANDIDATES)
    for name in ("chromium", "chromium-browser", "google-chrome", "chrome"):
        p = shutil.which(name)
        if p:
            cands.append(p)
    for c in cands:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return None


def parse_viewport(s):
    try:
        w, h = str(s).lower().replace("×", "x").split("x")
        w, h = int(w), int(h)
        if w < 320 or h < 240:
            raise ValueError
        return w, h
    except Exception:
        raise SystemExit(json.dumps({"ok": False, "error": f"--viewport 写法不对：{s}（要 1440x900）"}, ensure_ascii=False))


def shot_page(html, out, viewport):
    """用无头 Chromium 截 html 的 1440×900 视口。失败抛 RuntimeError（不返回假图）。"""
    html = os.path.abspath(os.path.expanduser(html))
    if not os.path.isfile(html):
        raise RuntimeError(f"源页不存在：{html}")
    chrome = find_chrome()
    if not chrome:
        raise RuntimeError(
            "找不到可用的无头 Chromium（试过 CHROME_BIN / 裁页入画内置 / Google Chrome / PATH）。"
            "可设 CHROME_BIN 指向可执行文件。")
    w, h = viewport
    out = os.path.abspath(os.path.expanduser(out))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    if os.path.exists(out):
        os.remove(out)
    profile = tempfile.mkdtemp(prefix="vis-shot-")
    args = [chrome]
    # chrome-headless-shell 自带 headless，给 --headless 即可；新版 Chrome 用 --headless=new
    args.append("--headless" if "chrome-headless-shell" in os.path.basename(chrome) else "--headless=new")
    args += [
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
        "--no-first-run",
        "--no-default-browser-check",
        f"--window-size={w},{h}",
        f"--screenshot={out}",
        "--virtual-time-budget=3000",   # 等脚本把动态内容渲染出来（源页常有时钟/异步数据）
        f"--user-data-dir={profile}",
        Path(html).as_uri(),
    ]
    try:
        r = subprocess.run(args, capture_output=True, timeout=60)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"截图超时 60s：{html}")
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    if not os.path.exists(out) or os.path.getsize(out) == 0:
        err = (r.stderr or b"").decode("utf-8", "replace").strip().splitlines()[-3:]
        raise RuntimeError(f"截图没有产出文件（exit {r.returncode}）：{html}\n" + "\n".join(err))
    return out


def content_box(im, tol=6, min_frac=0.02):
    """找与左上角背景色不同的像素范围；整幅纯色就返回整幅。

    两张图必须用同一套判定、各自裁，否则一边裁一边不裁，缩放因子不同，
    内容会被放大错位 —— 差异里全是缩放伪影（实测 table-basic 1.3% → 2.8% 全来自此）。
    min_frac 只挡「只框到一两个噪点」的极端情况，不做「内容太少就不裁」的兜底。
    """
    im = im.convert("RGB")
    bg = im.getpixel((0, 0))
    diff = ImageChops.difference(im, Image.new("RGB", im.size, bg)).convert("L")
    mask = diff.point(lambda v: 255 if v > tol else 0)
    box = mask.getbbox()
    if not box:
        return (0, 0, im.width, im.height)
    w, h = box[2] - box[0], box[3] - box[1]
    if w * h < min_frac * im.width * im.height:
        return (0, 0, im.width, im.height)
    return box


def cover(im, size):
    """等比缩放到至少覆盖 size，再居中裁 —— 不拉伸、不留白。"""
    tw, th = size
    scale = max(tw / im.width, th / im.height)
    nw, nh = max(tw, round(im.width * scale)), max(th, round(im.height * scale))
    im = im.resize((nw, nh), Image.BOX)
    left, top = (nw - tw) // 2, (nh - th) // 2
    return im.crop((left, top, left + tw, top + th))


def align_pair(src, pv, viewport, mode):
    """把两张图对齐成同尺寸，返回 (src', pv', info)。"""
    w, h = viewport
    info = {"align": mode}
    if mode == "viewport":
        a, b = cover(src, (w, h)), cover(pv, (w, h))
        info.update({"size": [w, h]})
        return a, b, info

    # content：各自裁背景页边 → 高度取较小值 → 等比到同高 → 宽度取较小值居中裁
    a, b = src.convert("RGB"), pv.convert("RGB")
    abox, bbox = content_box(a), content_box(b)
    info["contentBox"] = {"src": list(abox), "preview": list(bbox)}
    a, b = a.crop(abox), b.crop(bbox)
    # M7 只比首屏：长页面把整篇正文缩到同高会混入版面范围偏差（baseline-full 18% 就是这个原因），
    # 只取视口高度那一屏做像素比较，首屏以下内容不计入视觉差异。
    height = min(a.height, b.height, viewport[1])
    scaled = []
    for im in (a, b):
        if im.height != height:
            im = im.resize((max(1, round(im.width * height / im.height)), height), Image.BOX)
        scaled.append(im)
    width = min(scaled[0].width, scaled[1].width)
    out = []
    for im in scaled:
        if im.width != width:
            left = (im.width - width) // 2
            im = im.crop((left, 0, left + width, height))
        out.append(im)
    info["size"] = [width, height]
    return out[0], out[1], info


def diff_blocks(a, b):
    """3×3 分块 RGB 差异百分比；整体值是 9 块的算术平均。"""
    w, h = a.size
    diff = ImageChops.difference(a, b)
    blocks = []
    total = 0.0
    bw, bh = w / GRID, h / GRID
    for gy in range(GRID):
        for gx in range(GRID):
            x0, y0 = round(gx * bw), round(gy * bh)
            x1, y1 = round((gx + 1) * bw), round((gy + 1) * bh)
            crop = diff.crop((x0, y0, max(x1, x0 + 1), max(y1, y0 + 1)))
            mean = sum(ImageStat.Stat(crop).mean) / 3.0 / 255.0 * 100.0
            blocks.append(round(mean, 1))
            total += mean
    return {"mean": round(total / (GRID * GRID), 1), "blocks": blocks, "blockOrder": BLOCK_ORDER}


def save_triptych(sa, pa, out_path, viewport):
    """源 / 预览 / 差异 三联竖排图，差异放大 3 倍便于人工复核"""
    d = ImageChops.difference(sa, pa).point(lambda v: min(255, v * 3))
    w, h = sa.size
    gap = 10
    canvas = Image.new("RGB", (w, h * 3 + gap * 2), (60, 60, 60))
    canvas.paste(sa, (0, 0))
    canvas.paste(pa, (0, h + gap))
    canvas.paste(d, (0, h * 2 + gap * 2))
    canvas.save(out_path)
    return {"path": out_path, "size": [canvas.width, canvas.height],
            "order": ["源页", "Axure 渲染", "差异×3"]}


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("dir", nargs="?", help="产物目录（旧用法：page_1.png vs 01-preview.png）")
    ap.add_argument("--source-html", help="源网页 HTML（会现场截图）")
    ap.add_argument("--src-shot", help="已有源页截图（1440×900 视口）")
    ap.add_argument("--preview", help="Axure 渲染图，通常是 <产物>/01-preview.png")
    ap.add_argument("--shot-out", help="--source-html 时源页截图的保存路径（缺省用临时文件）")
    ap.add_argument("--out", help="另存一张「源页 / 预览 / 差异」三联对比图（便于人工复核）")
    ap.add_argument("--viewport", default="1440x900", help="视口，默认 1440x900")
    ap.add_argument("--align", choices=["content", "viewport"], default="content",
                    help="对齐口径：content=内容对内容（默认）；viewport=都铺满视口")
    a = ap.parse_args()

    viewport = parse_viewport(a.viewport)
    d = os.path.expanduser(a.dir) if a.dir else None
    src_path = os.path.expanduser(a.src_shot) if a.src_shot else None
    pv_path = os.path.expanduser(a.preview) if a.preview else None

    # ---- 源页一边 ----
    shot_path = None
    if a.source_html:
        shot_path = os.path.expanduser(a.shot_out) if a.shot_out else os.path.join(
            tempfile.mkdtemp(prefix="vis-metrics-"), "src-shot.png")
        try:
            shot_page(a.source_html, shot_path, viewport)
        except Exception as e:
            print(json.dumps({"ok": False, "error": str(e), "sourceHtml": a.source_html}, ensure_ascii=False))
            return 1
        src_path = shot_path
    elif not src_path and d:
        src_path = os.path.join(d, "page_1.png")

    if not pv_path and d:
        pv_path = os.path.join(d, "01-preview.png")

    if not src_path or not pv_path:
        print(json.dumps({"ok": False, "error": "缺少源页图或预览图：给 --source-html/--src-shot 和 --preview（或产物目录）"}, ensure_ascii=False))
        return 2
    for p in (src_path, pv_path):
        if not os.path.isfile(p):
            print(json.dumps({"ok": False, "error": f"图不存在：{p}"}, ensure_ascii=False))
            return 1

    try:
        src = Image.open(src_path)
        pv = Image.open(pv_path)
        src.load(), pv.load()
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"图打不开：{e}"}, ensure_ascii=False))
        return 1

    src_size, pv_size = [src.width, src.height], [pv.width, pv.height]
    try:
        sa, pa, info = align_pair(src, pv, viewport, a.align)
        visual = diff_blocks(sa, pa)
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"比对失败：{e}"}, ensure_ascii=False))
        return 1

    # 尺寸语义提示：预览图不是视口的整数倍 → 多半是内容包围盒裁剪，差异含版面范围偏差
    k = pv_size[0] / viewport[0]
    size_mismatch = not (abs(k - round(k)) < 0.02 and abs(pv_size[1] / viewport[1] - round(k)) < 0.02)
    out = {
        "ok": True,
        "srcShot": src_path,
        "preview": pv_path,
        "viewport": f"{viewport[0]}x{viewport[1]}",
        "srcSize": src_size,
        "previewSize": pv_size,
        "previewScaled": pv_size != [info["size"][0], info["size"][1]],
        "sizeMismatch": size_mismatch,
        "align": info,
        "visual": visual,
    }
    if size_mismatch:
        out["note"] = ("预览图不是视口的整数倍（%s），多半是内容包围盒裁剪图；"
                       "差异里含版面范围偏差，只宜作同级对比" % ("×".join(map(str, pv_size))))
    if a.source_html:
        out["sourceHtml"] = os.path.abspath(os.path.expanduser(a.source_html))
        out["shotKept"] = bool(a.shot_out)
    if a.out:
        try:
            out["compare"] = save_triptych(sa, pa, os.path.expanduser(a.out), viewport)
        except Exception as e:
            out["compare"] = {"error": f"对比图没写出来：{e}"}
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())

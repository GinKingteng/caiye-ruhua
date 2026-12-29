#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fidelity 图像小工具（Pillow）。

两个子命令：
  firstscreen  把产物侧图片落到首屏视口画布（默认 1280×800，1x CSS 像素）：
               先按 --divisor 去掉 retina 倍数（01-preview.png 是 2x，传 --divisor 2；page_1.png 是 1x），
               然后 1:1 放到画布左上（超出裁掉、不足用左上角底色补齐），不缩放——
               因为源页首屏截图是 1280 视口的 1x CSS 像素，缩放会造出假的几何差。
  compare      两张同尺寸首屏 PNG 的逐像素 RGB 通道均值差（/255×100%），按 grid×grid 分块，
               整体 = 各块均值再平均（与 scripts/visual-metrics.py 的口径一致）。

输出一行 JSON 到 stdout；失败也输出 {"ok":false,"error":...} 并 exit 1。
"""
import argparse
import json
import sys

try:
    from PIL import Image, ImageChops, ImageStat
except Exception as e:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "PIL 不可用: %s" % e}, ensure_ascii=False))
    sys.exit(1)


def cmd_firstscreen(a):
    im = Image.open(a.inp).convert("RGB")
    src = im.size
    div = max(1, int(a.divisor))
    if div > 1:
        im = im.resize((max(1, int(round(src[0] / float(div)))), max(1, int(round(src[1] / float(div))))), Image.LANCZOS)
    css = im.size
    bg = im.getpixel((0, 0)) if css[0] and css[1] else (255, 255, 255)
    canvas = Image.new("RGB", (a.width, a.height), bg)
    crop_w, crop_h = min(css[0], a.width), min(css[1], a.height)
    canvas.paste(im.crop((0, 0, crop_w, crop_h)), (0, 0))
    canvas.save(a.out)
    print(json.dumps({
        "ok": True,
        "srcSize": list(src),
        "divisor": div,
        "cssSize": list(css),
        "outSize": [a.width, a.height],
        "croppedWidth": css[0] > a.width,
        "croppedHeight": css[1] > a.height,
        "padded": css[0] < a.width or css[1] < a.height,
    }))


def _block_mean(diff, box):
    s = ImageStat.Stat(diff.crop(box)).mean
    return round(sum(s) / 3.0 / 255.0 * 100.0, 4)


def cmd_compare(a):
    A = Image.open(a.ref).convert("RGB")
    B = Image.open(a.cur).convert("RGB")
    size_a, size_b = list(A.size), list(B.size)
    w = min(size_a[0], size_b[0])
    h = min(size_a[1], size_b[1])
    if w < 1 or h < 1:
        raise ValueError("图片尺寸无效")
    if (w, h) != A.size:
        A = A.crop((0, 0, w, h))
    if (w, h) != B.size:
        B = B.crop((0, 0, w, h))
    diff = ImageChops.difference(A, B)
    grid = max(1, int(a.grid))
    blocks = []
    for r in range(grid):
        y0 = h * r // grid
        y1 = h * (r + 1) // grid
        for c in range(grid):
            x0 = w * c // grid
            x1 = w * (c + 1) // grid
            blocks.append(_block_mean(diff, (x0, y0, x1, y1)))
    # 与 visual-metrics.py 同口径：整体 = 各块均值再平均
    mean = round(sum(blocks) / len(blocks), 4)
    wi = max(range(len(blocks)), key=lambda i: blocks[i])
    print(json.dumps({
        "ok": True,
        "refSize": size_a,
        "curSize": size_b,
        "alignSize": [w, h],
        "grid": grid,
        "mean": mean,
        "blocks": blocks,
        "worstBlock": {"index": wi, "row": wi // grid, "col": wi % grid, "mean": blocks[wi]},
    }))


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("firstscreen")
    f.add_argument("--in", dest="inp", required=True)
    f.add_argument("--out", required=True)
    f.add_argument("--width", type=int, default=1280)
    f.add_argument("--height", type=int, default=800)
    f.add_argument("--divisor", type=int, default=1, help="源图是几倍图（01-preview.png=2，page_1.png=1）")
    f.set_defaults(func=cmd_firstscreen)
    c = sub.add_parser("compare")
    c.add_argument("--ref", required=True)
    c.add_argument("--cur", required=True)
    c.add_argument("--grid", type=int, default=3)
    c.set_defaults(func=cmd_compare)
    a = p.parse_args()
    try:
        a.func(a)
    except Exception as e:
        print(json.dumps({"ok": False, "error": "%s: %s" % (type(e).__name__, e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()

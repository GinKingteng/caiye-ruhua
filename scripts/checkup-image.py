#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
裁页入画 · 原型体检 —— 证据图裁剪与采样（Pillow）

用法（由 checkup/report/crop.mjs 与 tokens 采样调用；不依赖网络、不依赖第三方服务）：
  python3 -B scripts/checkup-image.py info   --src <图片> [--json]
  python3 -B scripts/checkup-image.py crop   --src <图片> --out <输出.jpg|png> --box x,y,w,h [--max-width N] [--quality Q] [--pad N]
  python3 -B scripts/checkup-image.py sample --src <图片> --out <输出.json> [--regions '<json>'] [--max-colors N] [--max-width N]

约定：
- 成功：stdout 最后一行输出一行 JSON（{ok:true,...}）；退出码 0。
- 失败：stderr 输出中文原因；stdout 不输出 JSON；退出码 1。
- 参数一律数组传参，不拼接 shell。
- 图片缺失/损坏/格式不支持都转为可读错误，不打印堆栈。
"""
import argparse
import json
import os
import sys


def die(msg):
    sys.stderr.write("错误：%s\n" % msg)
    sys.exit(1)


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def open_image(path):
    try:
        from PIL import Image
    except Exception as e:
        die("缺少 Python 图像库 Pillow（PIL）：%s。请安装 Pillow 或配置可用 Python。" % e)
    if not path:
        die("缺少图片路径")
    if not os.path.isfile(path):
        die("图片不存在：%s" % path)
    try:
        img = Image.open(path)
        img.load()
        return img
    except Exception as e:
        die("图片无法解码（%s）：%s" % (path, e))


def parse_box(text):
    parts = [p.strip() for p in str(text or "").split(",")]
    if len(parts) != 4:
        die("--box 必须是 x,y,w,h 四个数字")
    try:
        x, y, w, h = [int(round(float(p))) for p in parts]
    except Exception:
        die("--box 必须是 x,y,w,h 四个数字")
    return x, y, w, h


def clamp_box(box, img_w, img_h):
    x, y, w, h = box
    if w <= 0 or h <= 0:
        die("裁剪框宽高必须大于 0")
    # 允许负偏移（按 padding 溢出），裁剪时再 clamp 到图像内
    nx = max(0, min(x, img_w - 1))
    ny = max(0, min(y, img_h - 1))
    nw = max(1, min(x + w, img_w) - nx)
    nh = max(1, min(y + h, img_h) - ny)
    return nx, ny, nw, nh


def save_image(img, out, quality=78, max_width=0):
    from PIL import Image
    if max_width and img.width > max_width:
        ratio = float(max_width) / float(img.width)
        img = img.resize((int(max_width), max(1, int(round(img.height * ratio)))), Image.LANCZOS)
    try:
        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    except Exception:
        pass
    ext = os.path.splitext(out)[1].lower()
    try:
        if ext in (".png",):
            img.save(out, "PNG", optimize=True)
        elif ext in (".webp",):
            img.save(out, "WEBP", quality=int(quality))
        else:
            if img.mode in ("RGBA", "LA", "P"):
                bg = Image.new("RGB", img.size, (255, 255, 255))
                rgba = img.convert("RGBA")
                try:
                    bg.paste(rgba, mask=rgba.split()[-1])
                except Exception:
                    bg = rgba.convert("RGB")
                img = bg
            else:
                img = img.convert("RGB")
            img.save(out, "JPEG", quality=int(quality), optimize=True, progressive=True)
    except Exception as e:
        die("写入输出失败（%s）：%s" % (out, e))
    if not os.path.isfile(out):
        die("写入输出失败：文件不存在")
    return img


def cmd_info(args):
    img = open_image(args.src)
    emit({"ok": True, "width": int(img.width), "height": int(img.height), "mode": str(img.mode), "format": str(img.format or "")})


def cmd_crop(args):
    img = open_image(args.src)
    x, y, w, h = parse_box(args.box)
    pad = max(0, int(args.pad or 0))
    x -= pad
    y -= pad
    w += pad * 2
    h += pad * 2
    x, y, w, h = clamp_box((x, y, w, h), img.width, img.height)
    try:
        region = img.crop((x, y, x + w, y + h))
    except Exception as e:
        die("裁剪失败：%s" % e)
    saved = save_image(region, args.out, quality=int(args.quality or 78), max_width=int(args.max_width or 0))
    emit({"ok": True, "width": int(saved.width), "height": int(saved.height), "bytes": int(os.path.getsize(args.out)), "box": [x, y, w, h]})


def quantize_colors(img, max_colors=8):
    from PIL import Image
    try:
        small = img.convert("RGB")
        w, h = small.size
        if w > 96:
            small = small.resize((96, max(1, int(round(h * 96.0 / w)))), Image.NEAREST)
        q = small.quantize(colors=max(2, min(64, int(max_colors or 8))), method=Image.MEDIANCUT)
        palette = q.getpalette() or []
        hist = {}
        for idx, cnt in q.getcolors(maxcolors=1 << 20) or []:
            key = idx
            hist[key] = hist.get(key, 0) + cnt
        total = float(sum(hist.values())) or 1.0
        out = []
        for idx, cnt in sorted(hist.items(), key=lambda kv: -kv[1]):
            r, g, b = palette[idx * 3: idx * 3 + 3]
            out.append({"hex": "#%02x%02x%02x" % (r, g, b), "count": int(cnt), "ratio": round(cnt / total, 4)})
        return out
    except Exception:
        return []


def cmd_sample(args):
    img = open_image(args.src)
    max_width = int(args.max_width or 0)
    work = img
    if max_width and work.width > max_width:
        from PIL import Image
        ratio = float(max_width) / float(work.width)
        work = work.resize((int(max_width), max(1, int(round(work.height * ratio)))), Image.LANCZOS)
    regions = []
    raw = getattr(args, "regions", "") or ""
    if raw:
        try:
            parsed = json.loads(raw)
        except Exception:
            die("--regions 不是合法 JSON")
        if isinstance(parsed, dict):
            parsed = [parsed]
        if not isinstance(parsed, list):
            die("--regions 必须是 JSON 数组")
        for r in parsed[:200]:
            if not isinstance(r, dict):
                continue
            bx = int(r.get("x", 0))
            by = int(r.get("y", 0))
            bw = int(r.get("w", work.width))
            bh = int(r.get("h", work.height))
            scale = float(r.get("scale", 1.0) or 1.0)
            bx, by, bw, bh = clamp_box((int(bx * scale), int(by * scale), int(bw * scale), int(bh * scale)), work.width, work.height)
            try:
                sub = work.crop((bx, by, bx + bw, by + bh))
            except Exception:
                continue
            regions.append({"id": str(r.get("id", "")), "width": bw, "height": bh, "colors": quantize_colors(sub, args.max_colors)})
    result = {
        "ok": True,
        "width": int(img.width),
        "height": int(img.height),
        "colors": quantize_colors(work, args.max_colors),
        "regions": regions,
    }
    if getattr(args, "out", ""):
        try:
            os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
            with open(args.out, "w", encoding="utf-8") as f:
                json.dump(result, f, ensure_ascii=False, indent=2)
        except Exception as e:
            die("写入采样结果失败（%s）：%s" % (args.out, e))
    emit(result)


def main(argv):
    ap = argparse.ArgumentParser(add_help=True)
    sub = ap.add_subparsers(dest="cmd")

    p_info = sub.add_parser("info")
    p_info.add_argument("--src", required=True)
    p_info.add_argument("--json", action="store_true")

    p_crop = sub.add_parser("crop")
    p_crop.add_argument("--src", required=True)
    p_crop.add_argument("--out", required=True)
    p_crop.add_argument("--box", required=True)
    p_crop.add_argument("--max-width", default="0")
    p_crop.add_argument("--quality", default="78")
    p_crop.add_argument("--pad", default="0")

    p_sample = sub.add_parser("sample")
    p_sample.add_argument("--src", required=True)
    p_sample.add_argument("--out", default="")
    p_sample.add_argument("--regions", default="")
    p_sample.add_argument("--max-colors", default="8")
    p_sample.add_argument("--max-width", default="0")

    args = ap.parse_args(argv)
    if args.cmd == "info":
        cmd_info(args)
    elif args.cmd == "crop":
        cmd_crop(args)
    elif args.cmd == "sample":
        cmd_sample(args)
    else:
        die("缺少子命令：info | crop | sample")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as exc:  # 兜底：不让堆栈污染输出
        die("脚本异常：%s" % exc)

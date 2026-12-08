#!/usr/bin/env python3
"""算两张 PNG 的结构相似度（SSIM），输出 0~1 的数字。

用法：
    python3.12 scripts/ssim.py a.png b.png
    python3.12 scripts/ssim.py a.png b.png --content
    python3.12 scripts/ssim.py a.png b.png --content --diff compare.png

随包携带的 Python 里没有 numpy，所以局部统计用积分图手写；
灰度 + 11x11 方窗 + 默认常数，跟 Wang et al. 2004 的口径一致。
两张图尺寸不同时，先按较小的高度等比缩放，宽度再居中裁齐。

--content 会先把两张图的背景页边裁掉，只比内容区。转换产物预览图是
按内容包围盒、2 倍尺寸出的图，直接跟 1440x900 视口截图比会因为尺寸
语义不一致而错位；这个开关用来对齐「内容对内容」。
--diff 额外存一张 原图/产物/差异 竖排的对比图，肉眼定位用。
"""
import json
import sys
from array import array
from itertools import accumulate, chain
from operator import add, mul, sub

from PIL import Image, ImageChops

WIN = 11                      # 窗口边长（像素）
C1 = (0.01 * 255) ** 2        # 亮度项常数
C2 = (0.03 * 255) ** 2        # 对比度/结构项常数
BANDS = 20                    # 逐行相似度切成多少段来找最不像的地方
WORST = 5                     # 报几个最不像的段


def load_gray(path):
    """读图并转灰度；带透明通道的先压到白底，免得透明区域全算成黑色。"""
    im = Image.open(path)
    if im.mode in ('RGBA', 'LA', 'P'):
        im = im.convert('RGBA')
        bg = Image.new('RGBA', im.size, (255, 255, 255, 255))
        im = Image.alpha_composite(bg, im)
    return im.convert('L')


def content_box(im, tol=6):
    """找与左上角背景色不同的像素范围；整幅纯色就返回整幅。"""
    bg = im.getpixel((0, 0))
    mask = ImageChops.difference(im, Image.new('L', im.size, bg)).point(
        lambda v: 255 if v > tol else 0)
    return mask.getbbox() or (0, 0, im.width, im.height)


def unify(a, b, content=False):
    """统一尺寸：高度取两者较小值，宽度等比缩放后居中裁齐。"""
    sizes = [f'{a.width}x{a.height}', f'{b.width}x{b.height}']
    if content:
        a, b = a.crop(content_box(a)), b.crop(content_box(b))
    height = min(a.height, b.height)
    scaled = []
    for im in (a, b):
        if im.height != height:
            # BOX：每个输出像素取源像素面积平均值，不引入振铃
            im = im.resize((max(1, round(im.width * height / im.height)), height), Image.BOX)
        scaled.append(im)
    width = min(scaled[0].width, scaled[1].width)
    out = []
    for im in scaled:
        left = (im.width - width) // 2
        out.append(im.crop((left, 0, left + width, height)) if im.width != width else im)
    return out[0], out[1], width, height, sizes


def gray_values(im):
    """灰度像素取成 array('d')，比 list 省一半以上内存。"""
    data = im.get_flattened_data() if hasattr(im, 'get_flattened_data') else im.getdata()
    return array('d', data)


def integral(vals, w, h):
    """积分图：out[y*(w+1)+x] = 左上角 (0,0) 到 (y-1,x-1) 这块的和。"""
    stride = w + 1
    out = array('d')
    prev = array('d', bytes(8 * stride))
    out.extend(prev)
    for y in range(h):
        row = vals[y * w:(y + 1) * w]
        cur = array('d', map(add, prev, accumulate(chain((0.0,), row))))
        out.extend(cur)
        prev = cur
    return out


def window_sums(integ, w, y, win):
    """第 y 行所有窗口的和（长度 w-win+1），用积分图两次差分得到。"""
    stride = w + 1
    top = integ[y * stride:(y + 1) * stride]
    bottom = integ[(y + win) * stride:(y + win + 1) * stride]
    d = list(map(sub, bottom, top))
    return list(map(sub, d[win:], d[:len(d) - win]))


def ssim_row(sx, sy, sxx, syy, sxy, n):
    """逐窗口算 SSIM；窗口和已算好，这里只做均值和方差。"""
    vals = []
    append = vals.append
    for ax, ay, axx, ayy, axy in zip(sx, sy, sxx, syy, sxy):
        mx = ax / n
        my = ay / n
        vx = axx / n - mx * mx
        vy = ayy / n - my * my
        if vx < 0.0:
            vx = 0.0
        if vy < 0.0:
            vy = 0.0
        cov = axy / n - mx * my
        append(((2.0 * mx * my + C1) * (2.0 * cov + C2)) /
               ((mx * mx + my * my + C1) * (vx + vy + C2)))
    return vals


def compare(a, b, win=WIN):
    """返回全局 SSIM、逐行 SSIM、逐行平均绝对差、差异面积占比。"""
    w, h = a.size
    if w < win or h < win:
        raise SystemExit(f'图太小（{w}x{h}），窗口 {win} 放不下')
    n = win * win
    gx = gray_values(a)
    gy = gray_values(b)

    ix = integral(gx, w, h)
    iy = integral(gy, w, h)
    ixx = integral(array('d', map(mul, gx, gx)), w, h)
    iyy = integral(array('d', map(mul, gy, gy)), w, h)
    ixy = integral(array('d', map(mul, gx, gy)), w, h)

    rows = []
    diffs = []
    for y in range(h - win + 1):
        vals = ssim_row(
            window_sums(ix, w, y, win),
            window_sums(iy, w, y, win),
            window_sums(ixx, w, y, win),
            window_sums(iyy, w, y, win),
            window_sums(ixy, w, y, win),
            n,
        )
        rows.append(sum(vals) / len(vals))

    for y in range(h):
        line = slice(y * w, (y + 1) * w)
        diffs.append(sum(map(abs, map(sub, gx[line], gy[line]))) / w)

    # 差异面积占比：差值超过 25 的像素占多少。SSIM 对局部差异不敏感，
    # 这个比例更接近「肉眼一眼能看出不一样的地方有多大」。
    hist = ImageChops.difference(a, b).histogram()
    hot = sum(hist[26:]) / (w * h)

    return sum(rows) / len(rows), rows, diffs, hot


def worst_regions(rows, diffs, win):
    """逐行相似度切段，取最不像的几段；坐标换算回图像像素。"""
    offset = win // 2
    # 用等分的下标切，避免末尾出现只有一两行的碎片段
    cuts = [round(i * len(rows) / BANDS) for i in range(BANDS + 1)]
    bands = []
    for i in range(BANDS):
        part = rows[cuts[i]:cuts[i + 1]]
        if not part:
            continue
        y0 = cuts[i] + offset
        y1 = cuts[i + 1] - 1 + offset
        bands.append({
            'y0': y0,
            'y1': y1,
            'ssim': round(sum(part) / len(part), 4),
            'meanAbsDiff': round(sum(diffs[y0:y1 + 1]) / max(1, len(diffs[y0:y1 + 1])), 2),
        })
    bands.sort(key=lambda b: b['ssim'])
    return bands[:WORST]


def save_compare(a, b, path):
    """把原图、产物、差异竖排存一张，方便肉眼看哪里不像。"""
    w, h = a.size
    # 差值放大 3 倍，否则大片文字级差异在缩略图里几乎全黑
    diff = ImageChops.difference(a, b).point(lambda v: min(255, v * 3))
    canvas = Image.new('L', (w, h * 3 + 16), 40)
    canvas.paste(a, (0, 0))
    canvas.paste(b, (0, h + 8))
    canvas.paste(diff, (0, h * 2 + 16))
    canvas.save(path)


def main(argv):
    paths, flags = [], {'content': False, 'diff': None}
    args = argv[1:]
    i = 0
    while i < len(args):
        x = args[i]
        if x == '--content':
            flags['content'] = True
        elif x == '--diff':
            i += 1
            if i >= len(args):
                print('--diff 后面要跟输出路径', file=sys.stderr)
                return 2
            flags['diff'] = args[i]
        elif x.startswith('--'):
            print(f'不认识的参数 {x}', file=sys.stderr)
            return 2
        else:
            paths.append(x)
        i += 1
    if len(paths) != 2:
        print('用法：python3.12 scripts/ssim.py a.png b.png [--content] [--diff out.png]',
              file=sys.stderr)
        return 2

    content = flags['content']
    a = load_gray(paths[0])
    b = load_gray(paths[1])
    a, b, width, height, sizes = unify(a, b, content)
    if flags['diff']:
        save_compare(a, b, flags['diff'])

    score, rows, diffs, hot = compare(a, b)
    worst = worst_regions(rows, diffs, WIN)
    result = {
        'ssim': round(score, 4),
        'width': width,
        'height': height,
        'meanAbsDiff': round(sum(diffs) / len(diffs), 2),
        'diffRatio': round(hot, 4),
        'compared': f'{sizes[0]} vs {sizes[1]} -> {width}x{height}'
                    + ('（只比内容区）' if content else ''),
        'worstRegions': worst,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))

    print(f'SSIM {result["ssim"]}  ({width}x{height}, 平均像素差 {result["meanAbsDiff"]}, '
          f'明显不同区域 {hot * 100:.1f}%)', file=sys.stderr)
    for r in worst:
        print(f'  y {r["y0"]:>4}-{r["y1"]:<4} ssim {r["ssim"]:.4f}  像素差 {r["meanAbsDiff"]}',
              file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))

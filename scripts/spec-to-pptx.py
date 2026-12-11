#!/usr/bin/env python3
"""spec -> pptx 最小验证：把一个页面 spec 逐元件转成可编辑 PPTX。

用法: python3 scripts/spec-to-pptx.py <产物目录> [起始页 结束页] [输出.pptx]
只做单页/多页按视口切分的验证版；表格按 rect+text 平铺保留。
"""
import json
import os
import sys

from PIL import Image
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN
from pptx.util import Inches, Pt

IN_PER_PX = 0.00926  # 1440px -> 13.333in 附近
PAGE_W, PAGE_H = 13.333, 7.5
VIEW_H = 900


def rgb(h):
    h = (h or '#FFFFFF').strip().lstrip('#')
    if len(h) == 3:
        h = ''.join(c * 2 for c in h)
    try:
        return RGBColor(int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))
    except Exception:
        return RGBColor(255, 255, 255)


def add_page(prs, nodes, offset_y, frame_w, frame_h, img2x):
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    k = min(PAGE_W / (frame_w * IN_PER_PX), PAGE_H / (frame_h * IN_PER_PX))

    def X(v):
        return Inches(v * IN_PER_PX * k)

    def Y(v):
        return Inches((v - offset_y) * IN_PER_PX * k)

    for n in nodes:
        kind = n.get('kind')
        y = n.get('y', 0)
        h = n.get('h', 0)
        if y + h <= offset_y or y >= offset_y + VIEW_H:
            continue
        x, w = n.get('x', 0), n.get('w', 0)
        left, top = X(x), Y(y)
        width, height = X(w), Y(h)
        if kind == 'rect':
            shp = slide.shapes.add_shape(1, left, top, width, height)  # 矩形
            shp.shadow.inherit = False
            shp.line.fill.background()
            if n.get('fill'):
                shp.fill.solid()
                shp.fill.fore_color.rgb = rgb(n.get('fill'))
            else:
                shp.fill.background()
            if n.get('radius'):
                try:
                    shp.adjustments[0] = 0.12
                except Exception:
                    pass
            if n.get('stroke'):
                shp.line.color.rgb = rgb(n.get('stroke'))
                shp.line.width = Pt(0.75)
        elif kind == 'image' and n.get('pngPath') and os.path.exists(n['pngPath']):
            try:
                im = Image.open(n['pngPath'])
                p = '/tmp/pptx-img-%s.png' % abs(hash(n.get('name', '')))
                im.save(p)
                slide.shapes.add_picture(p, left, top, width, height)
            except Exception:
                pass
        elif kind == 'text' and n.get('text'):
            box = slide.shapes.add_textbox(left, top, width, height)
            tf = box.text_frame
            tf.word_wrap = False
            tf.margin_left = 0
            tf.margin_right = 0
            tf.margin_top = 0
            tf.margin_bottom = 0
            p = tf.paragraphs[0]
            p.text = n['text']
            p.alignment = {'center': PP_ALIGN.CENTER, 'right': PP_ALIGN.RIGHT}.get(n.get('align'), PP_ALIGN.LEFT)
            for run in p.runs:
                run.font.size = Pt(max(4, float(n.get('size') or 12) * 0.75 * k))
                run.font.color.rgb = rgb(n.get('color') or '#101828')
                if int(n.get('weight') or 400) >= 600:
                    run.font.bold = True


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser('~/Documents/青藤原型/html-tmxicr4ptb53o')
    out = sys.argv[3] if len(sys.argv) > 3 else '/tmp/verify.pptx'
    spec = json.load(open(os.path.join(src, 'page_1.spec.json')))
    f = spec['frames'][0]
    nodes = f.get('children', [])
    frame_w, frame_h = f.get('w', 1440), f.get('h', 900)
    img2x = os.path.join(src, 'page_1@2x.png')
    prs = Presentation()
    prs.slide_width = Inches(PAGE_W)
    prs.slide_height = Inches(PAGE_H)
    count = 0
    step = VIEW_H
    y = 0
    while y < frame_h:
        add_page(prs, nodes, y, frame_w, frame_h, img2x)
        count += 1
        y += step
        if count >= 20:
            break
    prs.save(out)
    print('ok pages=%d nodes=%d -> %s' % (count, len(nodes), out))


if __name__ == '__main__':
    main()

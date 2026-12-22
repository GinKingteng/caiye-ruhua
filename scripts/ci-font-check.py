# -*- coding: utf-8 -*-
"""CI 用：确认当前平台的 fonts.py 能找到中文字体。

中文找不到时，预览图会画出方框而且不报错，是最容易被漏掉的失败。
"""
import os
import sys

# Windows 的默认控制台编码是 cp1252/cp936，直接 print 中文会 UnicodeEncodeError
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:  # noqa: BLE001
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "vendor", "zee-rp", "scripts"))

from proto_engine import fonts  # noqa: E402

alive = [p for p in fonts.FONT_PATHS if os.path.exists(p)]
print("平台:", "windows" if os.name == "nt" else sys.platform)
print("候选字体:", len(fonts.FONT_PATHS), "| 存在的:", len(alive))
for p in alive[:4]:
    print("  ", p)

if not alive:
    sys.exit("没有找到任何可用字体，中文会变成方框")

for size, weight in ((14, 400), (14, 600), (20, 700)):
    f = fonts.load_font(size, weight)
    if f is None:
        sys.exit(f"load_font({size}, {weight}) 返回 None")

# 真正画一个汉字，看它有没有落到 .notdef（方框）
try:
    from PIL import Image, ImageDraw

    img = Image.new("RGB", (120, 40), "white")
    d = ImageDraw.Draw(img)
    f = fonts.load_font(20, 400)
    d.text((6, 6), "中文测试", font=f, fill="black")
    ink = sum(1 for px in img.getdata() if px != (255, 255, 255))
    print("汉字墨迹像素:", ink)
    if ink < 30:
        sys.exit("画出来几乎没墨，字体可能没生效")
except Exception as e:  # noqa: BLE001
    sys.exit(f"渲染测试失败: {e}")

print("字体检查通过")

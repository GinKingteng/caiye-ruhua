#!/usr/bin/env python3
"""文字审计口径回归（合成夹具，不依赖浏览器/服务）。

覆盖三类判定：
  1) 对比度误报：SVG 折线/圆环/色块（带 paths 的矢量图元）不能当作文字底色。
     深色页面上的浅色文字（#94A3B8 / #A9C4D5）不应因背后有橙色/绿色图形被标成 invisible。
  2) 对比度正例：真正的纯色容器（无 paths 的实心 rect）仍是文字底色，低对比文字必须被标出。
  3) text↔image 压字 gate：图标图片压住文字墨迹必须报 no_text_image_overlap；不相交不报。

用法：python3 tests/audit-grounding.test.py
"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.join(HERE, "..", "vendor", "zee-rp", "scripts")
sys.path.insert(0, SCRIPTS)

from proto_engine import audit  # noqa: E402


ROOT = {"name": "page", "type": "page", "x": 0, "y": 0, "w": 400, "h": 200,
        "layout": "stack", "children": [], "_w": 400, "_h": 200}


def rect(name, x=0, y=0, w=400, h=200, fill="#0D1117", **kw):
    item = {"kind": "rect", "type": "rect", "name": name, "x": x, "y": y, "w": w, "h": h, "fill": fill}
    item.update(kw)
    return item


def text(name, txt, x, y, w=140, h=20, color="#94A3B8", size=13, weight=400):
    return {"kind": "text", "type": "text", "name": name, "text": txt, "x": x, "y": y,
            "w": w, "h": h, "size": size, "weight": weight, "color": color}


def image(name, x, y, w=16, h=16):
    return {"kind": "image", "type": "image", "name": name, "x": x, "y": y, "w": w, "h": h, "src": "x"}


def run_audit(flat):
    emitted = {"flatChildren": flat, "axvg": {"scene": {"items": []}}, "canvas": {"w": 400, "h": 200},
               "w": 400, "h": 200}
    plan = {"language": "rp/1", "pageName": "p", "hostBackground": "#0D1117", "allMainWidgets": flat}
    return audit.audit_prototype(ROOT, emitted, plan)


def gates(report):
    return {f.get("gate") for f in report.get("failures", [])}


class AuditGroundingTest(unittest.TestCase):
    def test_svg_paths_are_not_text_background(self):
        flat = [
            rect("bg-dark"),
            # 图表里的橙色圆环/色块（带 paths）：不能当文字底色
            rect("chart", fill="#F59E0B", paths=["M20 20 L120 20 L120 120 Z"], w=120, h=120),
            text("lbl-a", "新能源/储能", 20, 40, color="#94A3B8"),
            rect("chart-green", fill="#55CDB3", paths=["M0 0 L50 0 L50 50 Z"], x=200, w=50, h=50),
            text("lbl-b", "广州Ⅰ线 99.8%", 200, 60, color="#A9C4D5", size=10, w=90),
        ]
        r = run_audit(flat)
        self.assertEqual(r["metrics"]["invisible_text_count"], 0, gates(r))
        self.assertNotIn("no_invisible_text", gates(r))

    def test_solid_container_still_checked(self):
        flat = [
            rect("bg-dark"),
            # 实心容器（无 paths）：仍是底色，灰字在橙底上必须被判低对比
            rect("badge", fill="#F59E0B", x=20, y=20, w=120, h=24),
            text("lbl-low-contrast", "低对比标签", 30, 23, color="#94A3B8"),
        ]
        r = run_audit(flat)
        self.assertGreaterEqual(r["metrics"]["invisible_text_count"], 1)
        self.assertIn("no_invisible_text", gates(r))

    def test_text_image_overlap_gate(self):
        flat = [
            rect("bg-dark"),
            text("lbl", "128 stars", 22, 43, color="#E6EDF3"),
            # 图片绘制在文字之后（压在上面）才是真压盖
            image("stars-icon", 20, 40, 16, 16),
        ]
        r = run_audit(flat)
        self.assertEqual(r["metrics"]["text_image_overlap_count"], 1)
        self.assertIn("no_text_image_overlap", gates(r))

    def test_image_beneath_text_not_flagged(self):
        # 徽章/盾牌图标上叠字（图在底、字在上，如 shield+安全）是设计内叠加，不算压字
        flat = [
            rect("bg-dark"),
            image("shield-icon", 20, 40, 16, 16),
            text("lbl", "安全", 22, 43, color="#E6EDF3"),
        ]
        r = run_audit(flat)
        self.assertEqual(r["metrics"]["text_image_overlap_count"], 0)
        self.assertNotIn("no_text_image_overlap", gates(r))

    def test_text_image_no_overlap_when_offset(self):
        flat = [
            rect("bg-dark"),
            image("stars-icon", 20, 40, 16, 16),
            text("lbl", "128 stars", 44, 43, color="#E6EDF3"),
        ]
        r = run_audit(flat)
        self.assertEqual(r["metrics"]["text_image_overlap_count"], 0)
        self.assertNotIn("no_text_image_overlap", gates(r))


if __name__ == "__main__":
    unittest.main(verbosity=2)

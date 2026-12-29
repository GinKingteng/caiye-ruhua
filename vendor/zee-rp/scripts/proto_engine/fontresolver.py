"""字体解析与度量层（P0-1）。

职责：
1. 把 CSS font-family 列表（字符串 / list）解析成有序候选字体；
2. 平台别名/通用族映射到本机真实可用的字体
   （mac: System Font(SF Pro 可变轴) / PingFang SC / Menlo …，
     win: Microsoft YaHei / Consolas / Segoe UI …，linux 走 DejaVu 系兜底）；
3. 系统字体索引：扫描平台字体目录，按 family -> faces 建表（磁盘缓存，目录文件 stat 变化即失效）；
4. 字重 / 斜体选 face；可变字体按 weight（SF 另按字号推导 opsz）选 named instance；
5. size 保留小数：用 OVERSAMPLE 倍字号加载再除回，绕开 FreeType 整像素 hinting 的字宽误差；
6. letter-spacing 参与宽度（CSS 规则：每个字符之后都加间距，含最后一个字符）；
7. 逐字符回退链：候选字体按顺序找第一个有真实字形的，连续同字体片段成一个 run 测量（保留 kerning）。

对外接口：
    normalize_family_list(family_list) -> list[str]
    resolve_family(family_list, weight=400, italic=False) -> dict
        {"family": 展示/写入 Axure 的字体族名, "requested": [...], "candidates": [...], "source": ...}
    machine_family(family_list, weight=400, italic=False) -> str
    measure_width(text, size, family_list, weight=400, letter_spacing=0.0, italic=False) -> dict
        {"width", "ascent", "descent", "family", "runs": [{"text","family","width"}]}
    load_face(size, weight, family_list, italic=False) -> (font, scale)  # 过采样字体，度量/诊断用

所有接口对 family_list 为空/None 的情况回退到平台默认字体链，保证旧调用行为不被打断。
不依赖 fonts.py（避免循环 import）。
"""

import glob
import hashlib
import json
import math
import os
import re
import sys
import tempfile
from functools import lru_cache

from PIL import ImageFont

OVERSAMPLE = 16
MAX_LOAD_PX = 2048
_INDEX_VERSION = 5

# ---------------------------------------------------------------------------
# 平台字体目录
# ---------------------------------------------------------------------------

def _mac_font_dirs():
    home = os.path.expanduser("~")
    return [
        "/System/Library/Fonts",
        "/System/Library/Fonts/Supplemental",
        "/Library/Fonts",
        os.path.join(home, "Library", "Fonts"),
    ]


def _win_font_dirs():
    windir = os.environ.get("WINDIR", r"C:\Windows")
    local = os.environ.get("LOCALAPPDATA", "")
    dirs = [os.path.join(windir, "Fonts")]
    if local:
        dirs.append(os.path.join(local, "Microsoft", "Windows", "Fonts"))
    return dirs


def _linux_font_dirs():
    home = os.path.expanduser("~")
    return [
        "/usr/share/fonts",
        "/usr/local/share/fonts",
        os.path.join(home, ".fonts"),
        os.path.join(home, ".local", "share", "fonts"),
    ]


def platform_id():
    if sys.platform == "darwin":
        return "mac"
    if os.name == "nt" or sys.platform.startswith("win"):
        return "win"
    return "linux"


def _font_dirs():
    pid = platform_id()
    dirs = _mac_font_dirs() if pid == "mac" else (_win_font_dirs() if pid == "win" else _linux_font_dirs())
    return [d for d in dirs if d and os.path.isdir(d)]


_FONT_EXTS = (".ttf", ".ttc", ".otf", ".otc")


def _font_files():
    """返回 [(path, mtime_ns, size)]，mac 额外补 PingFang 的 AssetsV2 下载字体。"""
    files = []
    seen = set()

    def add(path):
        rp = os.path.realpath(path)
        if rp in seen or not rp.lower().endswith(_FONT_EXTS):
            return
        try:
            st = os.stat(rp)
        except OSError:
            return
        seen.add(rp)
        files.append((rp, st.st_mtime_ns, st.st_size))

    for d in _font_dirs():
        if platform_id() == "linux":
            for root, _dirs, names in os.walk(d):
                for fn in names:
                    add(os.path.join(root, fn))
        else:
            try:
                for fn in os.listdir(d):
                    add(os.path.join(d, fn))
            except OSError:
                continue
    if platform_id() == "mac":
        for fp in glob.glob("/System/Library/AssetsV2/com_apple_MobileAsset_Font*/**/PingFang.ttc", recursive=True):
            add(fp)
    files.sort()
    return files


# ---------------------------------------------------------------------------
# 系统字体索引
# ---------------------------------------------------------------------------

_WEIGHT_KEYWORDS = (
    ("ultralight", 100), ("extra light", 200), ("extralight", 200),
    ("semibold", 600), ("semi bold", 600), ("demibold", 600), ("demi bold", 600),
    ("extrabold", 800), ("extra bold", 800), ("ultrabold", 800), ("ultra bold", 800),
    ("bold", 700), ("heavy", 800), ("black", 900), ("thin", 200), ("light", 300),
    ("medium", 500), ("book", 400), ("regular", 400), ("normal", 400),
)

W3C_WEIGHT_NAMES = {
    100: ("Ultralight",), 200: ("Thin", "Ultralight"), 300: ("Light",),
    400: ("Regular",), 500: ("Medium",), 600: ("Semibold", "SemiBold", "Semibold"),
    700: ("Bold",), 800: ("Heavy", "ExtraBold", "Bold"), 900: ("Black", "Heavy", "Bold"),
}


def _style_weight(style):
    s = (style or "").lower()
    m = re.search(r"w([0-9])\b", s)
    if m:
        return min(900, max(100, int(m.group(1)) * 100))
    for kw, w in _WEIGHT_KEYWORDS:
        if kw in s:
            return w
    return 400


def _style_italic(style):
    s = (style or "").lower()
    return ("italic" in s) or ("oblique" in s)


def _variation_names(font):
    try:
        names = font.get_variation_names()
    except Exception:
        return []
    out = []
    for n in names or []:
        try:
            out.append(n.decode("utf-8", "ignore") if isinstance(n, (bytes, bytearray)) else str(n))
        except Exception:
            pass
    return out


def _scan_faces(files):
    faces = []
    for fp, _mtime, _size in files:
        idx = 0
        while idx < 64:
            try:
                f = ImageFont.truetype(fp, 12, index=idx)
                fam, sty = f.getname()
            except Exception:
                break
            if not fam:
                break
            names = _variation_names(f)
            variable = len(names) > 1
            faces.append({
                "family": str(fam),
                "style": str(sty or ""),
                "path": fp,
                "index": idx,
                "weight": _style_weight(sty),
                "italic": _style_italic(sty),
                "variable": variable,
            })
            idx += 1
    return faces


_FACES = None
_INDEX_BY_FAMILY = None


def _cache_file(files):
    sig = "|".join(f"{p}:{m}:{s}" for p, m, s in files)
    h = hashlib.sha1((f"{_INDEX_VERSION}|{platform_id()}|{sig}").encode("utf-8", "ignore")).hexdigest()[:16]
    return os.path.join(tempfile.gettempdir(), f"zee-font-index-v{_INDEX_VERSION}-{platform_id()}-{h}.json")


def _load_index():
    global _FACES, _INDEX_BY_FAMILY
    if _FACES is not None:
        return _INDEX_BY_FAMILY
    files = _font_files()
    faces = None
    cache = None
    try:
        cache = _cache_file(files)
        if os.path.exists(cache):
            with open(cache, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, dict) and data.get("version") == _INDEX_VERSION:
                faces = data.get("faces")
    except Exception:
        faces = None
    if not isinstance(faces, list) or not faces:
        faces = _scan_faces(files)
        if cache:
            try:
                tmp = f"{cache}.{os.getpid()}.tmp"
                with open(tmp, "w", encoding="utf-8") as fh:
                    json.dump({"version": _INDEX_VERSION, "faces": faces}, fh, ensure_ascii=False)
                os.replace(tmp, cache)
            except Exception:
                pass
    # 索引里只保留存在文件的 face（缓存可能因删字体而过期——已由 sig hash 保证一般不会）
    by_family = {}
    for face in faces:
        key = _family_key(face.get("family", ""))
        if not key:
            continue
        by_family.setdefault(key, []).append(face)
    _FACES = faces
    _INDEX_BY_FAMILY = by_family
    return by_family


def _family_key(name):
    s = str(name or "").strip().strip("\"'").strip()
    s = re.sub(r"\s+", " ", s)
    return s.lower()


# 同一字体的其它叫法（含中文名/PostScript 风格名/系统字体抽象名）
FAMILY_ALIASES = {
    "pingfang": "pingfang sc",
    "pingfang-sc": "pingfang sc",
    "pingfangsc": "pingfang sc",
    "苹方": "pingfang sc",
    "苹方-简": "pingfang sc",
    "苹方 sc": "pingfang sc",
    "系统字体": "pingfang sc",
    "sf pro": "system font",
    "sf pro text": "system font",
    "sf pro display": "system font",
    "sf ui text": "system font",
    "sf ui display": "system font",
    "sf mono": ".sf ns mono",
    "sfmono-regular": ".sf ns mono",
    "new york": ".new york",
    "微软雅黑": "microsoft yahei",
    "微软雅黑 ui": "microsoft yahei ui",
    "雅黑": "microsoft yahei",
    "宋体": "simsun",
    "黑体": "simhei",
    "等线": "dengxian",
    "theiti": "heiti sc",
    "stheiti": "heiti sc",
    "stheiti medium": "heiti sc",
    "hiragino sans gb w3": "hiragino sans gb",
    "times": "times new roman",
    "courier": "courier new",
}

# 平台别名 / CSS 通用族 -> 本机真实字体名（按优先级）
# "__SYSTEM_FONT__" 是特殊候选：mac 的 SF Pro 可变字体（System Font / SFNS.ttf），按字号推导 opsz。
GENERIC_ALIASES = {
    "mac": {
        "-apple-system": ["pingfang sc"],
        "blinkmacsystemfont": ["pingfang sc"],
        "-webkit-system-font": ["pingfang sc"],
        "system-ui": ["__system_font__", "pingfang sc", "hiragino sans gb"],
        "ui-sans-serif": ["__system_font__", "pingfang sc"],
        "ui-monospace": [".sf ns mono", "menlo", "monaco", "courier new"],
        "ui-serif": [".new york", "new york", "georgia", "times new roman"],
        "ui-rounded": [".sf ns rounded", "arial rounded mt bold"],
        "sans-serif": ["pingfang sc", "helvetica neue", "helvetica", "arial"],
        "serif": ["times new roman", "songti sc", "georgia"],
        "monospace": ["menlo", "monaco", "courier new"],
        "cursive": ["apple chancery", "comic sans ms"],
        "fantasy": ["papyrus", "impact"],
        "math": ["stix two math", "times new roman"],
    },
    "win": {
        "-apple-system": ["microsoft yahei"],
        "blinkmacsystemfont": ["microsoft yahei"],
        "-webkit-system-font": ["microsoft yahei"],
        "system-ui": ["segoe ui", "microsoft yahei ui", "microsoft yahei"],
        "ui-sans-serif": ["segoe ui", "microsoft yahei"],
        "ui-monospace": ["consolas", "cascadia code", "courier new"],
        "ui-serif": ["georgia", "times new roman"],
        "ui-rounded": ["segoe ui", "arial rounded mt bold"],
        "sans-serif": ["microsoft yahei", "arial", "segoe ui"],
        "serif": ["simsun", "times new roman"],
        "monospace": ["consolas", "courier new", "simsun"],
        "cursive": ["comic sans ms"],
        "fantasy": ["impact"],
        "math": ["cambria math", "times new roman"],
    },
    "linux": {
        "-apple-system": ["noto sans cjk sc", "dejavu sans", "liberation sans"],
        "system-ui": ["noto sans cjk sc", "dejavu sans", "liberation sans"],
        "ui-sans-serif": ["dejavu sans", "liberation sans"],
        "ui-monospace": ["dejavu sans mono", "liberation mono", "noto sans mono"],
        "ui-serif": ["dejavu serif", "liberation serif"],
        "ui-rounded": ["dejavu sans"],
        "sans-serif": ["noto sans cjk sc", "dejavu sans", "liberation sans"],
        "serif": ["noto serif cjk sc", "dejavu serif", "liberation serif"],
        "monospace": ["dejavu sans mono", "liberation mono", "noto sans mono"],
        "cursive": ["dejavu serif"],
        "fantasy": ["dejavu serif"],
        "math": ["dejavu serif"],
    },
}

# 跨平台替换表：本机没有该族时按顺序找替身（含 Windows 专有族在 mac 上、mac 专有族在 win 上）
CROSS_PLATFORM_FALLBACK = {
    "microsoft yahei": ["pingfang sc", "hiragino sans gb", "heiti sc", "helvetica neue"],
    "microsoft yahei ui": ["pingfang sc", "hiragino sans gb", "heiti sc"],
    "pingfang sc": ["microsoft yahei", "simhei", "segoe ui"],
    "pingfang tc": ["microsoft yahei", "simhei"],
    "hiragino sans gb": ["microsoft yahei", "simhei"],
    "simsun": ["songti sc", "stsong", "times new roman"],
    "songti sc": ["simsun", "serif"],
    "simhei": ["heiti sc", "hiragino sans gb", "pingfang sc"],
    "heiti sc": ["simhei", "microsoft yahei"],
    "dengxian": ["pingfang sc", "microsoft yahei"],
    "segoe ui": ["helvetica neue", "helvetica", "pingfang sc"],
    "consolas": ["menlo", "monaco", "courier new"],
    "cascadia code": ["menlo", ".sf ns mono", "monaco"],
    "arial": ["helvetica", "helvetica neue", "liberation sans"],
    "helvetica": ["arial", "liberation sans"],
    "helvetica neue": ["arial", "helvetica", "liberation sans"],
    "georgia": ["times new roman", "songti sc"],
    "times new roman": ["georgia", "songti sc"],
    "menlo": ["consolas", "courier new"],
    "monaco": ["consolas", "courier new"],
    "courier new": ["courier", "menlo"],
    "trebuchet ms": ["verdana", "arial"],
    "verdana": ["arial"],
    "noto sans cjk sc": ["pingfang sc", "microsoft yahei"],
    "dejavu sans": ["pingfang sc", "helvetica neue"],
    "dejavu sans mono": ["menlo", "consolas"],
    "liberation sans": ["arial"],
    "liberation serif": ["times new roman"],
}

DEFAULT_CHAIN = {
    "mac": ["pingfang sc", "hiragino sans gb", "heiti sc", "helvetica neue", "helvetica", "arial"],
    "win": ["microsoft yahei", "simhei", "simsun", "segoe ui", "arial"],
    "linux": ["noto sans cjk sc", "dejavu sans", "liberation sans", "dejavu serif"],
}


def normalize_family_list(family_list):
    """把 CSS font-family 字符串 / list 规整为去引号、去空的候选列表。"""
    if family_list is None:
        return []
    if isinstance(family_list, (list, tuple)):
        items = []
        for item in family_list:
            items.extend(normalize_family_list(item))
        return items
    raw = str(family_list)
    raw = re.sub(r"!\s*important", "", raw, flags=re.I)
    out = []
    for part in raw.split(","):
        name = part.strip().strip("\"'").strip()
        if name:
            out.append(name)
    return out


def _pick_face(faces, weight, italic):
    w = int(weight or 400)
    want_italic = bool(italic)
    best = None
    best_key = None
    for face in faces:
        wf = 0 if face.get("variable") else abs(int(face.get("weight") or 400) - w)
        it = 0 if bool(face.get("italic")) == want_italic else 1
        # 同名 family 下优先正体；风格名里带 Condensed/Narrow 的尽量避免（通常其 family 名本身就带 Condensed）
        style = (face.get("style") or "").lower()
        narrow = 1 if ("condensed" in style or "narrow" in style or "compressed" in style) else 0
        key = (it, wf, narrow)
        if best_key is None or key < best_key:
            best_key = key
            best = face
    return best


def _face_entry(face, source):
    return {
        "family": face["family"],
        "path": face["path"],
        "index": face["index"],
        "style": face.get("style", ""),
        "weight": face.get("weight", 400),
        "italic": bool(face.get("italic")),
        "variable": bool(face.get("variable")),
        "system_ui": _family_key(face["family"]) == "system font",
        "source": source,
    }


def _system_font_candidate(by_family, weight, italic):
    faces = by_family.get("system font") or []
    if not faces:
        return None
    face = _pick_face(faces, weight, italic)
    if not face:
        return None
    return _face_entry(face, "-system-ui")


def _lookup_family(name, by_family, weight, italic, pid, depth=0):
    """按名字找候选 face；返回 [candidate, ...]。"""
    key = _family_key(name)
    if not key:
        return []
    if key == "__system_font__":
        cand = _system_font_candidate(by_family, weight, italic)
        return [cand] if cand else []
    generic = GENERIC_ALIASES.get(pid, {})
    if key in generic:
        out = []
        for target in generic[key]:
            out.extend(_lookup_family(target, by_family, weight, italic, pid, depth + 1))
        return out
    alias = FAMILY_ALIASES.get(key)
    if alias and alias != key:
        key = alias
    faces = by_family.get(key)
    if faces:
        face = _pick_face(faces, weight, italic)
        return [_face_entry(face, key)] if face else []
    # 大小写/空格不敏感匹配（索引 key 已 lower+压缩空格）
    if depth < 2:
        for sub in CROSS_PLATFORM_FALLBACK.get(key, []):
            cands = _lookup_family(sub, by_family, weight, italic, pid, depth + 1)
            if cands:
                return cands
    return []


@lru_cache(maxsize=1024)
def resolve_family(family_list, weight=400, italic=False):
    """解析 CSS 字体族列表为候选链。返回 dict（见模块 docstring）。"""
    pid = platform_id()
    by_family = _load_index()
    requested = normalize_family_list(family_list)
    candidates = []
    seen = set()
    requested_hit = False

    def add(cand):
        nonlocal requested_hit
        if not cand:
            return
        k = (cand["path"], cand["index"], cand["system_ui"], cand["variable"])
        if k in seen:
            return
        seen.add(k)
        candidates.append(cand)

    for fam in requested:
        cands = _lookup_family(fam, by_family, weight, italic, pid)
        if cands:
            requested_hit = True
            for c in cands:
                add(c)
    source = "requested" if requested_hit else "default"
    if not candidates:
        for fam in DEFAULT_CHAIN.get(pid, []):
            for c in _lookup_family(fam, by_family, weight, italic, pid, depth=1):
                add(c)
                break
            if candidates:
                break
    if not candidates:
        # 极端情况：索引为空（无系统字体）。保持调用方能用。
        candidates = [{
            "family": "PingFang SC", "path": "", "index": 0, "style": "Regular",
            "weight": 400, "italic": False, "variable": False, "system_ui": False,
            "source": "none",
        }]

    # 写入 Axure 的展示族名：第一个真实（非 . 开头、非抽象 System Font）候选；system-ui 则落到 PingFang。
    display = None
    for c in candidates:
        fam = c.get("family") or ""
        if fam.startswith(".") or _family_key(fam) == "system font":
            continue
        display = fam
        break
    if not display:
        display = candidates[0].get("family") or "PingFang SC"
    return {"family": display, "requested": requested, "candidates": candidates, "source": source}


def machine_family(family_list, weight=400, italic=False):
    """给 Axure / 原生写入用的字体族名（真实平台字体名）。"""
    return resolve_family(family_list, int(weight or 400), bool(italic))["family"]


def _scale_for(size):
    try:
        s = float(size) or 14.0
    except (TypeError, ValueError):
        s = 14.0
    return max(1, min(OVERSAMPLE, int(MAX_LOAD_PX // max(1.0, s))))


def _sf_opsz(size):
    """macOS system-ui (SF Pro) 的 opsz 轴经验值：按 Chrome 159 canvas 实测宽度反推。
    14px → 20、16px → 21、20px → 23、24px+ → 24。"""
    try:
        s = float(size)
    except (TypeError, ValueError):
        s = 14.0
    if s <= 12.5:
        return 18
    if s <= 15:
        return 20
    if s <= 17:
        return 21
    if s <= 21:
        return 23
    return 24


@lru_cache(maxsize=2048)
def _load_oversampled(path, index, px, variable, weight, system_ui, size_bucket):
    font = ImageFont.truetype(path, int(px), index=int(index))
    if variable:
        try:
            if system_ui:
                font.set_variation_by_axes([100, int(_sf_opsz(size_bucket)), 400, int(weight)])
            else:
                for name in W3C_WEIGHT_NAMES.get(int(weight), ("Regular",)):
                    try:
                        font.set_variation_by_name(name)
                        break
                    except Exception:
                        continue
        except Exception:
            pass
    return font


def _face_font(face, size, weight=400, italic=False):
    """返回 (过采样 FreeTypeFont, scale)。"""
    scale = _scale_for(size)
    px = max(1, int(round(float(size) * scale)))
    path = face.get("path") or ""
    if not path:
        return None, scale
    try:
        font = _load_oversampled(
            path, int(face.get("index") or 0), px, bool(face.get("variable")),
            int(weight or 400), bool(face.get("system_ui")), float(size),
        )
        return font, scale
    except Exception:
        return None, scale


@lru_cache(maxsize=4096)
def _glyph_mask_sig(path, index, ch):
    try:
        f = ImageFont.truetype(path, 24, index=int(index))
        mask = f.getmask(ch, mode="L")
        return (mask.size, bytes(mask))
    except Exception:
        return None


@lru_cache(maxsize=4096)
def _notdef_sig(path, index):
    return _glyph_mask_sig(path, index, "\u0378")


@lru_cache(maxsize=65536)
def _has_glyph(path, index, ch):
    if not ch or ch.isspace() or ord(ch) < 32:
        return True
    sig = _glyph_mask_sig(path, index, ch)
    if sig is None:
        return False
    if sig[0] == (0, 0):
        return False
    nd = _notdef_sig(path, index)
    return sig != nd


def has_glyph(face, ch):
    return _has_glyph(face.get("path") or "", int(face.get("index") or 0), ch)


def _fallback_face(weight=400, italic=False):
    pid = platform_id()
    by_family = _load_index()
    for fam in DEFAULT_CHAIN.get(pid, []):
        for c in _lookup_family(fam, by_family, weight, italic, pid, depth=1):
            return c
    return None


def load_face(size, weight=400, family_list=None, italic=False):
    """加载（过采样）主候选字体，用于度量/诊断。返回 (font, scale)；fails → (None, 1)。"""
    res = resolve_family(family_list, int(weight or 400), bool(italic))
    for cand in res["candidates"]:
        font, scale = _face_font(cand, size, weight, italic)
        if font is not None:
            return font, scale
    fb = _fallback_face(weight, italic)
    if fb:
        return _face_font(fb, size, weight, italic)
    return None, 1


@lru_cache(maxsize=512)
def _load_normal(path, index, px, variable, weight, system_ui, size_bucket):
    font = ImageFont.truetype(path, int(px), index=int(index))
    if variable:
        try:
            if system_ui:
                font.set_variation_by_axes([100, int(_sf_opsz(size_bucket)), 400, int(weight)])
            else:
                for name in W3C_WEIGHT_NAMES.get(int(weight), ("Regular",)):
                    try:
                        font.set_variation_by_name(name)
                        break
                    except Exception:
                        continue
        except Exception:
            pass
    return font


def load_draw_font(size, weight=400, family_list=None, italic=False):
    """按实际像素字号加载主候选字体（供 Pillow 绘制/bbox 使用；不做 16x 过采样）。"""
    res = resolve_family(family_list, int(weight or 400), bool(italic))
    px = max(1, int(round(float(size or 14))))
    for cand in res["candidates"]:
        path = cand.get("path") or ""
        if not path:
            continue
        try:
            return _load_normal(path, int(cand.get("index") or 0), px, bool(cand.get("variable")),
                                int(weight or 400), bool(cand.get("system_ui")), float(size or 14))
        except Exception:
            continue
    fb = _fallback_face(weight, italic)
    if fb:
        try:
            return _load_normal(fb["path"], int(fb.get("index") or 0), px, bool(fb.get("variable")),
                                int(weight or 400), bool(fb.get("system_ui")), float(size or 14))
        except Exception:
            pass
    return None


def measure_width(text, size, family_list=None, weight=400, letter_spacing=0.0, italic=False):
    """按候选链测量单行文本宽度（px，未含防裁切余量）。

    返回 {"width", "ascent", "descent", "family", "runs": [{text, family, width}]}。
    逐字符选第一个有字形的候选字体，连续同字体的片段成一个 run，用 run 级 getlength
    保留 kerning；letter-spacing 按 CSS 规则对每个字符（含末字符）都加。
    """
    s = str(text or "")
    try:
        sz = float(size or 14)
    except (TypeError, ValueError):
        sz = 14.0
    try:
        wt = int(round(float(weight or 400)))
    except (TypeError, ValueError):
        wt = 400
    try:
        sp = float(letter_spacing or 0.0)
    except (TypeError, ValueError):
        sp = 0.0
    res = resolve_family(family_list, wt, bool(italic))
    candidates = res["candidates"]
    if not s:
        return {"width": 0.0, "ascent": 0.0, "descent": 0.0, "family": res["family"], "runs": []}

    # 预加载每个候选的过采样字体
    loaded = []
    for cand in candidates:
        font, scale = _face_font(cand, sz, wt, italic)
        loaded.append((cand, font, scale))
    # 兜底候选（所有候选都没有某字形时用它）
    fb = _fallback_face(wt, italic)
    fb_font, fb_scale = (None, 1)
    if fb:
        fb_font, fb_scale = _face_font(fb, sz, wt, italic)

    runs = []  # [(text, cand, font, scale)]
    cur = None

    def choose(ch):
        for cand, font, scale in loaded:
            if font is not None and has_glyph(cand, ch):
                return cand, font, scale
        if fb and fb_font is not None:
            return fb, fb_font, fb_scale
        return None, None, 1

    for ch in s:
        if ch in ("\n", "\r"):
            # 单行接口按空格处理换行符的宽度（宽度由调用方按行拆分）
            ch = " "
        cand, font, scale = choose(ch)
        if cand is None:
            continue
        if cur is not None and cur["cand"] is cand:
            cur["text"] += ch
        else:
            cur = {"cand": cand, "font": font, "scale": scale, "text": ch}
            runs.append(cur)

    total = 0.0
    out_runs = []
    ascent = descent = 0.0
    for i, run in enumerate(runs):
        font = run["font"]
        scale = run["scale"] or 1
        try:
            w = font.getlength(run["text"]) / scale
        except Exception:
            try:
                w = font.getlength(run["text"].encode("utf-8")) / scale
            except Exception:
                w = len(run["text"]) * sz
        total += w
        out_runs.append({"text": run["text"], "family": run["cand"].get("family"), "width": round(w, 3)})
        if i == 0:
            try:
                asc, desc = font.getmetrics()
                ascent = asc / scale
                descent = desc / scale
            except Exception:
                ascent, descent = sz * 0.8, sz * 0.2
    if sp:
        total += sp * len(s)
    return {
        "width": round(total, 4),
        "ascent": round(ascent, 3),
        "descent": round(descent, 3),
        "family": res["family"],
        "runs": out_runs,
    }


def line_metrics(size, family_list=None, weight=400, italic=False):
    """返回主候选字体的 (ascent, descent) px（用于行盒高度）。"""
    font, scale = load_face(size, weight, family_list, italic)
    if font is None:
        return float(size) * 0.8, float(size) * 0.2
    try:
        asc, desc = font.getmetrics()
        return asc / scale, desc / scale
    except Exception:
        return float(size) * 0.8, float(size) * 0.2

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""规范 PDF 文本抽取：vendor/pypdf 逐页 extract_text，输出 JSON。
用法: python3 -B scripts/checkup-pdf.py <pdf 路径>
输出: {"pages":[{"page":1,"text":"..."}],"pageCount":2,"encrypted":false,"textChars":123}
或:   {"error":"E_SPEC_PARSE|E_SPEC_ENCRYPTED","message":"..."}
"""
import json
import sys
from pathlib import Path

MAX_PAGES = 500

# vendor/pypdf 相对脚本位置定位，不依赖 cwd
ROOT = Path(__file__).resolve().parent.parent
VENDOR = ROOT / "vendor" / "pypdf"
if str(VENDOR) not in sys.path:
    sys.path.insert(0, str(VENDOR))


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.write("\n")
    sys.stdout.flush()


def fail(code, message):
    emit({"error": code, "message": message})
    return 0


def looks_encrypted_error(exc):
    name = type(exc).__name__.lower()
    msg = str(exc).lower()
    return ("decrypt" in name or "password" in name or "notdecrypted" in name
            or "encrypt" in msg or "password" in msg or "decrypt" in msg)


def main():
    if len(sys.argv) < 2:
        return fail("E_SPEC_PARSE", "缺少 PDF 文件路径参数")
    path = sys.argv[1]
    try:
        from pypdf import PdfReader
    except Exception as exc:  # pragma: no cover
        return fail("E_SPEC_PARSE", "pypdf 不可用: %s" % exc)

    try:
        reader = PdfReader(path)
    except Exception as exc:
        if looks_encrypted_error(exc):
            return fail("E_SPEC_ENCRYPTED", "PDF 已加密，无法读取：%s" % exc)
        return fail("E_SPEC_PARSE", "PDF 文件无法解析（可能已损坏）：%s" % exc)

    encrypted = False
    try:
        if reader.is_encrypted:
            try:
                ok = reader.decrypt("")
            except Exception:
                ok = 0
            if not ok:
                return fail("E_SPEC_ENCRYPTED", "PDF 已加密，需要密码才能读取")
            encrypted = False
    except Exception as exc:
        if looks_encrypted_error(exc):
            return fail("E_SPEC_ENCRYPTED", "PDF 已加密，无法读取：%s" % exc)
        return fail("E_SPEC_PARSE", "PDF 加密状态检查失败：%s" % exc)

    try:
        page_count = len(reader.pages)
    except Exception as exc:
        if looks_encrypted_error(exc):
            return fail("E_SPEC_ENCRYPTED", "PDF 已加密，无法读取：%s" % exc)
        return fail("E_SPEC_PARSE", "PDF 页数读取失败：%s" % exc)

    if page_count < 1:
        return fail("E_SPEC_PARSE", "PDF 没有可读页面")
    if page_count > MAX_PAGES:
        return fail("E_SPEC_PARSE", "PDF 共 %d 页，超过 %d 页上限，请拆分后重试" % (page_count, MAX_PAGES))

    pages = []
    text_chars = 0
    failed_pages = 0
    for i in range(page_count):
        try:
            page = reader.pages[i]
            txt = page.extract_text() or ""
        except Exception as exc:
            if looks_encrypted_error(exc):
                return fail("E_SPEC_ENCRYPTED", "PDF 已加密，无法读取：%s" % exc)
            failed_pages += 1
            txt = ""
        txt = txt.replace("\r\n", "\n").replace("\r", "\n")
        text_chars += len(txt.strip())
        pages.append({"page": i + 1, "text": txt})

    if failed_pages == page_count:
        return fail("E_SPEC_PARSE", "PDF 全部页面文本抽取失败（可能已损坏）")

    emit({
        "pages": pages,
        "pageCount": page_count,
        "encrypted": encrypted,
        "textChars": text_chars,
    })
    return 0


if __name__ == "__main__":
    sys.exit(main())

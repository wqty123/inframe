#!/usr/bin/env python3
"""Deterministically build the PDFium live-closure fixture.

The generated PDF is intentionally tiny and self-contained.  It exercises
multi-column text, a formula-like text command, a translated filled+stroked
path, hard cubic Bezier curves, an even-odd fill, a stroke-only polyline, a
clipped path, and a 2x2 DeviceRGB image on a rotated page with an offset
CropBox.  A second unrotated page has a star-shaped even-odd path.

The file contains no timestamps, document IDs, or random content.  Run this
script with --check to verify the checked-in fixture is byte-identical.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

FIXTURE_NAME = "pdfium-live-closure.pdf"

PAGE1_STREAM = b"\n".join([
    b"% Page 1: multi-column text, a formula-like text command, and vector objects.",
    b"BT",
    b"/F1 16 Tf",
    b"0.12 0.12 0.12 rg",
    b"42 340 Td",
    b"(Vector live closure) Tj",
    b"ET",
    b"BT",
    b"/F1 11 Tf",
    b"1 0 0 rg",
    b"42 312 Td",
    b"(Left column alpha) Tj",
    b"ET",
    b"BT",
    b"/F1 11 Tf",
    b"0 0 1 rg",
    b"156 312 Td",
    b"(Right column beta) Tj",
    b"ET",
    b"BT",
    b"/F1 12 Tf",
    b"0.1 0.2 0.3 rg",
    b"42 286 Td",
    b"(formula: f\\(x\\) = x^2) Tj",
    b"ET",
    b"% A translated rectangle: the page-object path matrix moves it to (30,40).",
    b"1 0 0 rg",
    b"0 0 1 RG",
    b"1.5 w",
    b"q",
    b"1 0 0 1 30 40 cm",
    b"0 0 80 50 re",
    b"B",
    b"Q",
    b"% Cubic Beziers with even-odd fill and stroke.",
    b"0.2 0.7 0.3 rg",
    b"0.1 0.4 0.6 RG",
    b"2 w",
    b"120 50 m",
    b"140 80 160 20 180 60 c",
    b"200 70 210 50 230 80 c",
    b"h",
    b"f*",
    b"% Stroke-only polyline.",
    b"0.5 0.5 0.5 RG",
    b"1 w",
    b"120 110 m",
    b"160 130 l",
    b"200 135 l",
    b"230 120 l",
    b"S",
    b"% Clipped fill: a producer must expose the clipping gap, not drop it.",
    b"q",
    b"40 220 60 30 re",
    b"W n",
    b"0 0.8 0.8 rg",
    b"40 220 80 60 re",
    b"f",
    b"Q",
    b"% Embedded 2x2 DeviceRGB image: expected image fallback record.",
    b"q",
    b"20 0 0 20 190 150 cm",
    b"/Im1 Do",
    b"Q",
]) + b"\n"

PAGE2_STREAM = b"\n".join([
    b"% Page 2: unrotated text and a self-intersecting even-odd star.",
    b"BT",
    b"/F1 12 Tf",
    b"0.2 0.2 0.5 rg",
    b"30 280 Td",
    b"(Page two: integral x^2 dx) Tj",
    b"ET",
    b"BT",
    b"/F1 10 Tf",
    b"30 260 Td",
    b"(second page) Tj",
    b"ET",
    b"0 0.6 0.2 rg",
    b"40 50 m",
    b"90 140 l",
    b"140 50 l",
    b"90 80 l",
    b"40 50 l",
    b"h",
    b"f*",
    b"0.7 0 0.7 RG",
    b"2 w",
    b"40 190 m",
    b"200 220 l",
    b"S",
]) + b"\n"

# 2x2 DeviceRGB image: red, green / blue, yellow.
IMAGE_PIXELS = bytes([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0])


def _stream(data: bytes) -> bytes:
    return b"<< /Length " + str(len(data)).encode("ascii") + b" >>\nstream\n" + data + b"endstream"


def build_pdf() -> bytes:
    objects: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        (
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] "
            b"/CropBox [20 30 280 380] /Rotate 90 "
            b"/Resources << /Font << /F1 5 0 R >> /XObject << /Im1 8 0 R >> >> "
            b"/Contents 6 0 R >>"
        ),
        (
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 320] "
            b"/Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>"
        ),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        _stream(PAGE1_STREAM),
        _stream(PAGE2_STREAM),
        (
            b"<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB "
            b"/BitsPerComponent 8 /Length 12 >>\nstream\n"
            + IMAGE_PIXELS
            + b"\nendstream"
        ),
    ]
    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode("ascii") + body + b"\nendobj\n"
    xref_offset = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode("ascii")
    out += b"0000000000 65535 f \n"
    for offset in offsets[1:]:
        out += f"{offset:010d} 00000 n \n".encode("ascii")
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref_offset}\n%%EOF\n"
    ).encode("ascii")
    return bytes(out)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path(__file__).with_name("fixtures") / FIXTURE_NAME)
    parser.add_argument("--check", action="store_true", help="verify an existing fixture instead of rewriting it")
    args = parser.parse_args()
    data = build_pdf()
    digest = hashlib.sha256(data).hexdigest()
    if args.check:
        existing = args.out.read_bytes() if args.out.exists() else b""
        if existing != data:
            raise SystemExit(f"fixture mismatch: {args.out} (expected sha256 {digest})")
        print(json.dumps({"check": "ok", "bytes": len(data), "sha256": digest}))
        return 0
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_bytes(data)
    print(json.dumps({"written": str(args.out), "bytes": len(data), "sha256": digest}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

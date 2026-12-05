#!/usr/bin/env python3
"""WCAG contrast of the palette and a legibility check of the small icons.

Text pairs must reach 4.5:1, parts of the interface and the mark 3:1.
Status colours are only ever used together with text or an icon.
Pure standard library.
"""
import json, os, struct, sys, zlib

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
pal = json.load(open(os.path.join(root, "palette.json")))

def lin(c):
    c /= 255
    return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

def lum(rgb):
    r, g, b = rgb
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)

def hexrgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))

def ratio(a, b):
    la, lb = sorted((lum(a), lum(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)

failures, rows = [], []
def check(label, fg, bg, need):
    r = ratio(hexrgb(fg) if isinstance(fg, str) else fg, hexrgb(bg) if isinstance(bg, str) else bg)
    rows.append((label, r, need))
    if r < need:
        failures.append(f"{label}: {r:.2f} < {need}")

d, l = pal["dark"], pal["light"]
for bg_name in ("midnight", "surface"):
    for k in ("text", "text-muted", "blue", "indigo-text", "success", "attention", "denied"):
        check(f"dark {k} on {bg_name}", d[k], d[bg_name], 4.5)
    check(f"dark indigo (fill, border, graphic) on {bg_name}", d["indigo"], d[bg_name], 3.0)
check("dark border on midnight", d["border"], d["midnight"], 1.5)  # a hairline, not text
for bg_name in ("background", "surface"):
    for k in ("text", "text-muted", "blue", "indigo", "success", "attention", "denied"):
        check(f"light {k} on {bg_name}", l[k], l[bg_name], 4.5)
# The mark's own colours against the icon tile and the wallpapers.
for name, col in (("sky", "#7DD3FC"), ("blue", "#3B82F6"), ("indigo", "#6366F1"), ("violet", "#A78BFA")):
    check(f"mark {name} on midnight", col, d["midnight"], 3.0)

def read_png(path):
    data = open(path, "rb").read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos, idat, w = 8, b"", None
    while pos < len(data):
        n, typ = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        if typ == b"IHDR":
            w, h, depth, ctype, _, _, inter = struct.unpack(">IIBBBBB", body)
            assert depth == 8 and ctype in (2, 6) and inter == 0, "icon PNGs must be 8-bit RGB/RGBA"
        elif typ == b"IDAT":
            idat += body
        pos += 12 + n
    bpp = 4 if ctype == 6 else 3
    raw, stride, rows_, prev = zlib.decompress(idat), w * bpp, [], bytearray(w * bpp)
    p = 0
    for _ in range(h):
        f = raw[p]; line = bytearray(raw[p + 1:p + 1 + stride]); p += 1 + stride
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b = prev[i]; c = prev[i - bpp] if i >= bpp else 0
            if f == 1: line[i] = (line[i] + a) & 255
            elif f == 2: line[i] = (line[i] + b) & 255
            elif f == 3: line[i] = (line[i] + (a + b) // 2) & 255
            elif f == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 255
        rows_.append(line); prev = line
    return w, h, bpp, rows_

# Small icons: the bright mark must stand clear of the dark tile at the size it is used.
for size in (16, 32, 128):
    w, h, bpp, px = read_png(os.path.join(root, f"icons/hicolor/{size}x{size}/apps/nogra-os.png"))
    cx = w // 2
    inner = [tuple(px[y][x * bpp:x * bpp + 3]) for y in range(h // 6, h - h // 6) for x in range(w // 6, w - w // 6)]
    inner.sort(key=lum)
    dark, bright = inner[len(inner) // 20], inner[-len(inner) // 4]
    lit = sum(1 for c in inner if ratio(c, dark) >= 3.0) / len(inner)
    rows.append((f"icon {size}px: share of the glyph area that stands out", lit, 0.25))
    if lit < 0.25:
        failures.append(f"icon {size}px: only {lit:.0%} of the glyph area stands out from the tile")

for label, r, need in rows:
    print(f"{'ok  ' if r >= need else 'FAIL'} {label}: {r:.2f} (need {need})")
if failures:
    print("\n".join(failures), file=sys.stderr); sys.exit(1)
print("contrast and legibility checks passed")

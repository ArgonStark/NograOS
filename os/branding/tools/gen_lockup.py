import os, sys
sys.path.insert(0, os.path.dirname(__file__))
from marklib import *
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

font_path, out = sys.argv[1], sys.argv[2]
f = instantiateVariableFont(TTFont(font_path), {"wght": 600})
gs, cmap, upm = f.getGlyphSet(), f.getBestCmap(), f["head"].unitsPerEm
hmtx = f["hmtx"]

def word(text, size, x0=0.0, tracking=0.0):
    """Outlined text. Returns [(char, path_d)], width."""
    s, x, parts = size / upm, x0, []
    for ch in text:
        g = cmap[ord(ch)]
        pen = SVGPathPen(gs)
        gs[g].draw(TransformPen(pen, (s, 0, 0, -s, x, 0)))
        parts.append((ch, pen.getCommands()))
        x += hmtx[g][0] * s + tracking
    return parts, x - x0 - tracking

def lockup(bg_text, uid, stacked):
    size = 150 if stacked else 120
    nogra, w1 = word("Nogra", size, 0, 0)
    os_, w2 = word("OS", size, w1 + 2, 0)
    total = w1 + 2 + w2
    mark_h = BBOX[3]-BBOX[1]
    cx, cy = (BBOX[0]+BBOX[2])/2, (BBOX[1]+BBOX[3])/2
    cap = size * 0.70
    if stacked:
        s = 1.0
        W = max(total, 330) + 120; H = mark_h + 40 + cap + 80
        mx = W/2 - cx; my = 40 - BBOX[1]
        tx = (W - total)/2; ty = 40 + mark_h + 40 + cap
    else:
        s = (cap*1.9) / mark_h
        gap = 40
        W = 40 + (BBOX[2]-BBOX[0])*s + gap + total + 40
        H = cap*1.9 + 80
        mx = None
    if stacked:
        mark_t = f'translate({mx:.1f} {my:.1f})'
        text_t = f'translate({tx:.1f} {ty:.1f})'
    else:
        mark_t = f'translate({40 - BBOX[0]*s:.2f} {40 - BBOX[1]*s:.2f}) scale({s:.4f})'
        tx = 40 + (BBOX[2]-BBOX[0])*s + 40
        ty = 40 + cap*1.9/2 + cap/2
        text_t = f'translate({tx:.1f} {ty:.1f})'
    grad = f'<linearGradient id="{uid}w" gradientUnits="userSpaceOnUse" x1="{w1:.0f}" y1="0" x2="{total:.0f}" y2="0"><stop offset="0" stop-color="{BLUE}"/><stop offset="1" stop-color="{INDIGO if bg_text!="dark" else VIOLET}"/></linearGradient>'
    ink = "#F1F5F9" if bg_text == "dark" else MIDNIGHT
    t1 = "".join(f'<path d="{d}"/>' for _, d in nogra)
    t2 = "".join(f'<path d="{d}"/>' for _, d in os_)
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W:.0f} {H:.0f}" width="{W:.0f}" height="{H:.0f}" role="img" aria-label="NograOS">
<defs>{defs(uid)}{grad}</defs>
<g transform="{mark_t}">{color_mark(uid)}</g>
<g transform="{text_t}"><g fill="{ink}">{t1}</g><g fill="url(#{uid}w)">{t2}</g></g>
</svg>
'''

os.makedirs(out, exist_ok=True)
for name, theme, stacked in (("nogra-logo-stacked-dark.svg","dark",True),("nogra-logo-stacked-light.svg","light",True),
                             ("nogra-logo-horizontal-dark.svg","dark",False),("nogra-logo-horizontal-light.svg","light",False)):
    open(os.path.join(out, name), "w").write(lockup(theme, "l", stacked))

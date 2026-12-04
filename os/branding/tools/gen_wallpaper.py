import os, sys
sys.path.insert(0, os.path.dirname(__file__))
from marklib import *
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
S, OX, OY = 1.6, 1116, 224           # mark placement on the 1920x1080 canvas
TOP = (OX + 310*S, OY + 40*S)          # the two circuit nodes, in canvas space
BOT = (OX + 104*S, OY + 368*S)

def wallpaper(dark):
    if dark:
        bg0, bg1, glowA, glowB = "#0B1130", MIDNIGHT, "#4338CA", "#2563EB"
        mark_op, trace, node = 0.78, "#6366F1", "#818CF8"
        halo = 0.34
    else:
        bg0, bg1, glowA, glowB = "#F8FAFF", "#E6ECFA", "#C7D2FE", "#BFDBFE"
        mark_op, trace, node = 0.62, "#A5B4FC", "#6366F1"
        halo = 0.55
    # Circuit routes leave the two nodes and run to the screen edges, bending at 45 degrees.
    t = TOP; b = BOT
    r_top = f"M{t[0]},{t[1]-30} V{t[1]-70} L{t[0]+70},{t[1]-140} H1920"
    r_bot = f"M{b[0]},{b[1]+30} V{b[1]+70} L{b[0]-70},{b[1]+140} H0"
    nodes = [(t[0]+70+120, t[1]-140), (t[0]+70+230, t[1]-140), (b[0]-70-180, b[1]+140), (b[0]-70-420, b[1]+140), (b[0]-70-700, b[1]+140)]
    ring = "".join(f'<circle cx="{x:.0f}" cy="{y:.0f}" r="8" fill="none" stroke="{node}" stroke-width="3"/>' for x, y in nodes)
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="3840" height="2160">
<defs>{defs("w")}
<linearGradient id="bg" x1="0" y1="0" x2="0.3" y2="1"><stop offset="0" stop-color="{bg0}"/><stop offset="1" stop-color="{bg1}"/></linearGradient>
<radialGradient id="g1" cx="0.72" cy="0.62" r="0.55"><stop offset="0" stop-color="{glowA}" stop-opacity="{halo}"/><stop offset="1" stop-color="{glowA}" stop-opacity="0"/></radialGradient>
<radialGradient id="g2" cx="0.08" cy="0.05" r="0.5"><stop offset="0" stop-color="{glowB}" stop-opacity="{halo*0.8:.2f}"/><stop offset="1" stop-color="{glowB}" stop-opacity="0"/></radialGradient>
</defs>
<rect width="1920" height="1080" fill="url(#bg)"/>
<rect width="1920" height="1080" fill="url(#g1)"/>
<rect width="1920" height="1080" fill="url(#g2)"/>
<g fill="none" stroke="{trace}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" opacity="0.8">
<path d="{r_top}"/><path d="{r_bot}"/>
</g>
<g opacity="0.8">{ring}</g>
<g transform="translate({OX} {OY}) scale({S})" opacity="{mark_op}">{color_mark("w", tail=9, ring_r=19)}</g>
</svg>
'''
for name, dark in (("nogra-dark", True), ("nogra-light", False)):
    open(os.path.join(out, name + ".svg"), "w").write(wallpaper(dark))

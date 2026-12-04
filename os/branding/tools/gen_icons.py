import os, sys
sys.path.insert(0, os.path.dirname(__file__))
from marklib import *
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
cx, cy = (BBOX[0]+BBOX[2])/2, (BBOX[1]+BBOX[3])/2
H = BBOX[3]-BBOX[1]

def tile(size, rx, mark_h, mark_svg, uid):
    s = mark_h / H
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}">
<defs>{defs(uid)}
<linearGradient id="{uid}t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1B2347"/><stop offset="1" stop-color="{MIDNIGHT}"/></linearGradient></defs>
<rect x="0.5" y="0.5" width="{size-1}" height="{size-1}" rx="{rx}" fill="url(#{uid}t)" stroke="{BORDER}" stroke-width="{1 if size>=32 else 0.8}"/>
<g transform="translate({size/2} {size/2}) scale({s:.5f}) translate({-cx} {-cy})">
{mark_svg}
</g>
</svg>
'''

icons = {
  "nogra-os-128.svg": tile(128, 28, 84, color_mark("i", tail=12, ring_r=20), "i"),
  "nogra-os-32.svg":  tile(32, 7.5, 21, color_mark("j", tail=17, ring_r=20, dots=True), "j"),
  "nogra-os-16.svg":  tile(16, 4, 12, color_mark("k", tail=30, ring_r=20, dots=True), "k"),
}
for n, b in icons.items():
    open(os.path.join(out, n), "w").write(b)

# Symbolic icon: GTK recolours any fill in a 16x16 symbolic SVG to the current foreground.
S16 = 15.0 / H
sym = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">
<g transform="translate(8 8) scale({S16:.5f}) translate({-cx} {-cy})">
{mono_mark("#bebebe", uid="s", tail=30, ring_r=20)}
</g>
</svg>
'''
open(os.path.join(out, "nogra-os-symbolic.svg"), "w").write(sym)

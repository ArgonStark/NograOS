"""Geometry of the NograOS mark. Everything is drawn on a 400x400 grid.

The mark is an N made from one folded ribbon, with two circuit tails: one
leaves the diagonal at the top right, one leaves the left stem at the
bottom left. Every file under os/branding is generated from this module.
"""

# Palette (see ../palette.json)
BLUE, INDIGO, MIDNIGHT = "#3B82F6", "#6366F1", "#080C20"
SURFACE, BORDER = "#151B35", "#303B60"
SKY, VIOLET, DEEP = "#7DD3FC", "#A78BFA", "#3730A3"

# Bounding box of the artwork on the 400 grid (circles included).
BBOX = (40.0, 16.5, 366.0, 391.5)

STEM = "M40,118 C40,104 48,96 60,91 L134,60 L134,262 L112,300 L52,336 C44,341 40,335 40,328 Z"
DIAG = ("M62,91 L118,62 C132,54 146,56 158,66 L358,226 C364,231 366,236 366,243 "
        "L366,300 C366,338 336,368 296,368 L280,368 C274,368 270,363 270,358 "
        "L134,196 L134,100 Z")
WEDGE = "M196,262 L270,304 L284,360 C282,364 276,364 272,358 Z"


def defs(uid="n"):
    return f"""<linearGradient id="{uid}a" x1="0" y1="0" x2="0.4" y2="1"><stop offset="0" stop-color="{SKY}"/><stop offset="1" stop-color="{BLUE}"/></linearGradient>
<linearGradient id="{uid}b" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{BLUE}"/><stop offset="0.6" stop-color="#5B6CF2"/><stop offset="1" stop-color="{VIOLET}"/></linearGradient>
<linearGradient id="{uid}c" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{DEEP}"/><stop offset="1" stop-color="#4F46E5"/></linearGradient>
<linearGradient id="{uid}d" gradientUnits="userSpaceOnUse" x1="310" y1="20" x2="310" y2="200"><stop offset="0" stop-color="{VIOLET}"/><stop offset="1" stop-color="{INDIGO}"/></linearGradient>"""


def color_mark(uid="n", tail=9.0, ring_r=19.0, dots=False):
    """Full colour mark. `tail` is the circuit line width; with dots=True the
    node rings become solid dots (used where the rings would close up)."""
    top = (f'<circle cx="310" cy="40" r="{ring_r+4:.1f}" fill="url(#{uid}d)"/>' if dots else
           f'<circle cx="310" cy="40" r="{ring_r}" fill="none" stroke="url(#{uid}d)" stroke-width="{tail}"/>')
    bot = (f'<circle cx="104" cy="368" r="{ring_r+4:.1f}" fill="{BLUE}"/>' if dots else
           f'<circle cx="104" cy="368" r="{ring_r}" fill="none" stroke="{BLUE}" stroke-width="{tail}"/>')
    return f"""<path d="M310,60 V200" stroke="url(#{uid}d)" stroke-width="{tail}" fill="none"/>
{top}
<path d="M104,296 V344" stroke="{BLUE}" stroke-width="{tail}" fill="none"/>
{bot}
<path d="{STEM}" fill="url(#{uid}a)"/>
<path d="{DIAG}" fill="url(#{uid}b)"/>
<path d="{WEDGE}" fill="url(#{uid}c)"/>"""


def mono_mark(color="currentColor", uid="m", tail=9.0, ring_r=19.0):
    """One-colour mark. The creases are cut out of the shape with a mask so the
    fold still reads without any second colour."""
    return f"""<mask id="{uid}k" maskUnits="userSpaceOnUse" x="0" y="0" width="400" height="400">
<rect width="400" height="400" fill="#fff"/>
<path d="M60,91 L134,100 L134,198" stroke="#000" stroke-width="7" fill="none" stroke-linejoin="round"/>
<path d="M194,260 L270,304 L286,362" stroke="#000" stroke-width="7" fill="none" stroke-linejoin="round"/>
</mask>
<g fill="{color}" stroke="none">
<g mask="url(#{uid}k)"><path d="{STEM}"/><path d="{DIAG}"/></g>
</g>
<g stroke="{color}" stroke-width="{tail}" fill="none">
<path d="M310,60 V200"/><circle cx="310" cy="40" r="{ring_r}"/>
<path d="M104,296 V344"/><circle cx="104" cy="368" r="{ring_r}"/>
</g>"""

import os, sys
sys.path.insert(0, os.path.dirname(__file__))
from marklib import *
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
def w(name, body):
    open(os.path.join(out, name), "w").write(body)

w("nogra-mark.svg", f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400" role="img" aria-label="NograOS">
<defs>{defs()}</defs>
{color_mark()}
</svg>
''')
for name, col in (("nogra-mark-mono.svg", "#000000"), ("nogra-mark-mono-white.svg", "#FFFFFF")):
    w(name, f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400" role="img" aria-label="NograOS">
{mono_mark(col)}
</svg>
''')

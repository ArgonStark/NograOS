#!/bin/sh
# Regenerates every file under os/branding from the geometry in marklib.py.
# Needs: python3, fontTools (for the outlined wordmark), node with playwright,
# ImageMagick. The generated files are committed, so this is only for changes.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
PY=${FONTTOOLS_PYTHON:-python3}
export NODE_PATH=${NODE_PATH:-/usr/lib/node_modules}

python3 "$here/gen_logo.py" "$root/logo"
"$PY" "$here/gen_lockup.py" "$here/Outfit-VF.ttf" "$root/logo"
python3 "$here/gen_icons.py" "$root/icons/src"
python3 "$here/gen_wallpaper.py" "$root/wallpapers"

for s in 16 32 128; do
  node "$here/render.mjs" "$root/icons/src/nogra-os-$s.svg" "$root/icons/hicolor/${s}x${s}/apps/nogra-os.png" "$s" "$s" t
done
cp "$root/icons/src/nogra-os-128.svg" "$root/icons/hicolor/scalable/apps/nogra-os.svg"
cp "$root/icons/src/nogra-os-symbolic.svg" "$root/icons/hicolor/symbolic/apps/nogra-os-symbolic.svg"
for t in dark light; do
  node "$here/render.mjs" "$root/wallpapers/nogra-$t.svg" "$root/wallpapers/nogra-$t.png" 3840 2160
done

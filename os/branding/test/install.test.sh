#!/bin/sh
# Checks install-branding.sh in a throw-away staging tree and a fake home.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok   $*"; }

root="$tmp/root"; home="$tmp/home"
mkdir -p "$root/etc/dconf/profile" "$home/.config/dconf"
printf 'user-db:user\nsystem-db:local\n' > "$root/etc/dconf/profile/user"
printf 'MY-WALLPAPER-CHOICE' > "$home/.config/dconf/user"
( cd "$home" && find . -type f | sort | xargs sha256sum ) > "$tmp/home.before"

HOME="$home" "$here/install-branding.sh" --root "$root" >/dev/null
for f in usr/share/icons/hicolor/16x16/apps/nogra-os.png usr/share/icons/hicolor/32x32/apps/nogra-os.png \
         usr/share/icons/hicolor/128x128/apps/nogra-os.png usr/share/icons/hicolor/scalable/apps/nogra-os.svg \
         usr/share/icons/hicolor/symbolic/apps/nogra-os-symbolic.svg usr/share/pixmaps/nogra-os-logo.svg \
         usr/share/backgrounds/nogra/nogra-light.png usr/share/backgrounds/nogra/nogra-dark.png \
         usr/share/gnome-background-properties/nogra-wallpapers.xml etc/dconf/db/nogra.d/00-nogra-branding; do
  [ -s "$root/$f" ] || fail "missing $f"
done
ok "all assets installed"

grep -qx 'system-db:local' "$root/etc/dconf/profile/user" || fail "existing profile line lost"
[ "$(grep -cx 'system-db:nogra' "$root/etc/dconf/profile/user")" = 1 ] || fail "profile line not added once"
ok "existing dconf profile kept, database added"

HOME="$home" "$here/install-branding.sh" --root "$root" >/dev/null
[ "$(grep -cx 'system-db:nogra' "$root/etc/dconf/profile/user")" = 1 ] || fail "second run duplicated the profile line"
ok "second run changes nothing"

( cd "$home" && find . -type f | sort | xargs sha256sum ) > "$tmp/home.after"
cmp -s "$tmp/home.before" "$tmp/home.after" || fail "a file in the home directory changed"
[ ! -e "$root/etc/skel" ] || fail "wrote to /etc/skel"
if grep -q '^\[.*\]$' "$root/etc/dconf/db/nogra.d/00-nogra-branding" && [ -e "$root/etc/dconf/db/nogra.d/locks" ]; then fail "keys are locked"; fi
ok "user settings untouched, nothing locked"

grep -q "color-scheme" "$root/etc/dconf/db/nogra.d/00-nogra-branding" && fail "dark default set without the flag"
HOME="$home" "$here/install-branding.sh" --root "$root" --dark-default >/dev/null
grep -q "color-scheme='prefer-dark'" "$root/etc/dconf/db/nogra.d/00-nogra-branding" || fail "--dark-default ignored"
ok "--dark-default is opt-in"

mkdir -p "$tmp/other"; printf 'keep' > "$root/usr/share/backgrounds/their-own.png"
"$here/install-branding.sh" --root "$root" --uninstall >/dev/null
[ ! -e "$root/usr/share/backgrounds/nogra/nogra-dark.png" ] || fail "uninstall left a wallpaper"
[ "$(cat "$root/usr/share/backgrounds/their-own.png")" = keep ] || fail "uninstall removed a foreign file"
grep -qx 'system-db:local' "$root/etc/dconf/profile/user" || fail "uninstall removed the admin's database"
! grep -qx 'system-db:nogra' "$root/etc/dconf/profile/user" || fail "uninstall left the profile line"
ok "uninstall removes only our files"

"$here/install-branding.sh" 2>/dev/null && fail "ran without --root" || ok "refuses to run without --root"

# A stale manifest must never change which directories this installer owns.
"$here/install-branding.sh" --root "$root" --no-update >/dev/null
printf '/usr/share/backgrounds/their-own.png\n' >> "$root/usr/share/nogra-branding/manifest.txt"
"$here/install-branding.sh" --root "$root" --uninstall >/dev/null
[ "$(cat "$root/usr/share/backgrounds/their-own.png")" = keep ] || fail "stale manifest removed other artwork"
ok "removal is limited to known branding files"

# Preserve an existing administrator-owned profile line even after a reinstall.
printf 'system-db:nogra\n' >> "$root/etc/dconf/profile/user"
cp "$root/etc/dconf/profile/user" "$tmp/profile.before"
"$here/install-branding.sh" --root "$root" --no-update >/dev/null
"$here/install-branding.sh" --root "$root" --no-update >/dev/null
"$here/install-branding.sh" --root "$root" --uninstall >/dev/null
cmp "$tmp/profile.before" "$root/etc/dconf/profile/user" || fail "existing profile entry changed"
ok "existing profile entry survives uninstall"

# Only temporary directories and marker files are used for confinement checks.
src="$tmp/linked-stage"; elsewhere="$tmp/other"; mkdir -p "$src/usr/share"
printf 'keep' > "$elsewhere/marker"
ln -s "$elsewhere" "$src/usr/share/backgrounds"
if "$here/install-branding.sh" --root "$src" --no-update >/dev/null 2>&1; then fail "accepted linked directory"; fi
[ ! -e "$src/usr/share/icons" ] && [ ! -e "$elsewhere/nogra" ] || fail "partial install"
ok "linked directories refused before writes"

src="$tmp/linked-file"; "$here/install-branding.sh" --root "$root" --no-update >/dev/null
mv "$root" "$src"
rm "$src/etc/dconf/db/nogra.d/00-nogra-branding"
ln -s "$elsewhere/marker" "$src/etc/dconf/db/nogra.d/00-nogra-branding"
for op in --no-update --uninstall; do
  if "$here/install-branding.sh" --root "$src" "$op" >/dev/null 2>&1; then fail "accepted linked file"; fi
done
[ "$(cat "$elsewhere/marker")" = keep ] && [ -f "$src/usr/share/pixmaps/nogra-os-logo.svg" ] || fail "partial update"
ok "linked files refused before install and removal"
if "$here/install-branding.sh" --root "$src/usr/share/backgrounds/nogra/../../../.." --dry-run >/dev/null 2>&1; then fail "accepted ambiguous root"; fi
fresh="$tmp/restrictive"; mkdir "$fresh"
( umask 077; "$here/install-branding.sh" --root "$fresh" --no-update >/dev/null )
[ "$(stat -c %a "$fresh/usr/share/pixmaps")" = 755 ] && [ "$(stat -c %a "$fresh/usr/share/pixmaps/nogra-os-logo.svg")" = 644 ] || fail "assets not readable by desktop user"
ok "new desktop assets are readable under a restrictive build umask"
echo "install tests passed"

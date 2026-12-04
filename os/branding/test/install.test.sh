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
echo "install tests passed"

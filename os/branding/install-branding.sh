#!/bin/sh
# Installs the NograOS theme assets into a staging tree (or a live system).
#
#   install-branding.sh --root /path/to/staging [--dark-default] [--no-update]
#   install-branding.sh --root /path/to/staging --uninstall
#
# Only system locations are written: icons, wallpapers, the GNOME wallpaper
# list, and a system dconf database called "nogra". Nothing under a home
# directory or /etc/skel is touched, and no key is locked, so a wallpaper or
# accent colour a user has chosen is never overwritten: user settings always
# win over system dconf defaults.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=""
dark_default=0
update=1
uninstall=0
dry=0

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || { echo "--root needs a directory" >&2; exit 2; }; root=$2; shift 2 ;;
    --dark-default) dark_default=1; shift ;;
    --no-update) update=0; shift ;;
    --uninstall) uninstall=1; shift ;;
    --dry-run) dry=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done
[ -n "$root" ] || { echo "--root is required (use --root / for a live system)" >&2; exit 2; }
[ -d "$root" ] || { echo "not a directory: $root" >&2; exit 2; }
root=${root%/}

share="$root/usr/share"
manifest="$share/nogra-branding/manifest.txt"
profile="$root/etc/dconf/profile/user"
dconf_dir="$root/etc/dconf/db/nogra.d"
dconf_file="$dconf_dir/00-nogra-branding"

run() { if [ "$dry" = 1 ]; then echo "+ $*"; else "$@"; fi; }

if [ "$uninstall" = 1 ]; then
  if [ -f "$manifest" ]; then
    while IFS= read -r f; do [ -n "$f" ] && run rm -f -- "$root$f"; done < "$manifest"
    run rm -f -- "$manifest"
    run rmdir "$share/nogra-branding" "$share/backgrounds/nogra" 2>/dev/null || true
  fi
  run rm -f -- "$dconf_file"
  run rmdir "$dconf_dir" 2>/dev/null || true
  # The profile line is removed only when it is exactly ours.
  if [ -f "$profile" ] && [ "$dry" = 0 ]; then
    tmp=$(mktemp); grep -vx 'system-db:nogra' "$profile" > "$tmp" || true; cat "$tmp" > "$profile"; rm -f "$tmp"
  fi
  echo "removed NograOS branding from $root"
  exit 0
fi

installed=""
put() { # put <mode> <source> <absolute destination under root>
  mode=$1; src=$2; dest=$3
  [ -f "$src" ] || { echo "missing source file: $src" >&2; exit 1; }
  run install -D -m "$mode" "$src" "$root$dest"
  installed="$installed
$dest"
}

for size in 16x16 32x32 128x128; do
  put 0644 "$here/icons/hicolor/$size/apps/nogra-os.png" "/usr/share/icons/hicolor/$size/apps/nogra-os.png"
done
put 0644 "$here/icons/hicolor/scalable/apps/nogra-os.svg" "/usr/share/icons/hicolor/scalable/apps/nogra-os.svg"
put 0644 "$here/icons/hicolor/symbolic/apps/nogra-os-symbolic.svg" "/usr/share/icons/hicolor/symbolic/apps/nogra-os-symbolic.svg"
put 0644 "$here/logo/nogra-mark.svg" "/usr/share/pixmaps/nogra-os-logo.svg"
put 0644 "$here/wallpapers/nogra-light.png" "/usr/share/backgrounds/nogra/nogra-light.png"
put 0644 "$here/wallpapers/nogra-dark.png" "/usr/share/backgrounds/nogra/nogra-dark.png"
put 0644 "$here/gnome/nogra-wallpapers.xml" "/usr/share/gnome-background-properties/nogra-wallpapers.xml"

# System dconf defaults in their own database.
run install -d -m 0755 "$dconf_dir"
if [ "$dry" = 0 ]; then
  cp "$here/dconf/00-nogra-branding" "$dconf_file"
  if [ "$dark_default" = 1 ]; then
    printf "color-scheme='prefer-dark'\n" >> "$dconf_file"
  fi
  chmod 0644 "$dconf_file"
else
  echo "+ write $dconf_file"
fi

# The profile must list the database, after the user's own, and after any
# database an administrator already set up, so theirs keep priority.
if [ "$dry" = 0 ]; then
  if [ -f "$profile" ]; then
    grep -qx 'system-db:nogra' "$profile" || { [ -n "$(tail -c1 "$profile")" ] && echo >> "$profile"; echo 'system-db:nogra' >> "$profile"; }
  else
    mkdir -p "$(dirname "$profile")"
    printf 'user-db:user\nsystem-db:nogra\n' > "$profile"
  fi
else
  echo "+ ensure system-db:nogra in $profile"
fi

if [ "$dry" = 0 ]; then
  mkdir -p "$(dirname "$manifest")"
  printf '%s\n' "$installed" | sed '/^$/d' > "$manifest"
  echo "/usr/share/nogra-branding/manifest.txt" >> "$manifest"
fi

if [ "$update" = 1 ] && [ "$dry" = 0 ]; then
  if [ "$root" = "/" ] || [ -z "$root" ]; then
    command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -f -t /usr/share/icons/hicolor || true
    command -v dconf >/dev/null 2>&1 && dconf update || true
  else
    echo "staging tree: run inside the image after install:"
    echo "  gtk-update-icon-cache -q -f -t /usr/share/icons/hicolor && dconf update"
  fi
fi
echo "installed NograOS branding into $root"

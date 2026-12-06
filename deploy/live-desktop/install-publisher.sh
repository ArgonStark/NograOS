#!/bin/sh
# Install an outbound-only publisher on the guest host.
set -eu
umask 077
test "$#" = 3 || { echo 'Usage: install-publisher.sh EXPECTED_HOST PREPARED_IMAGE PRIVATE_SIGNING_KEY' >&2; exit 2; }
test "$(hostname)" = "$1"
image=$(realpath "$2");key=$(realpath "$3")
test -r "$image/guest.iso" && test -r "$image/guest.initrd" && test -r "$image/kernel"
test -f "$key" && test "$(stat -c %u "$key")" = "$(id -u)" && test "$(stat -c %a "$key")" = 600
src=$(cd "$(dirname "$0")" && pwd)
base="$HOME/.local/share/nograos/desktop-publisher"
mkdir -p "$base" "$HOME/.config/systemd/user"
release=$(mktemp -d "$base/release.XXXXXXXX")
for f in boot.sh vm.py relay.py publisher.py; do cp "$src/$f" "$release/$f"; done
chmod 0700 "$release/boot.sh"
unit="$HOME/.config/systemd/user/nogra-desktop-publisher.service"
tmp=$(mktemp "$HOME/.config/systemd/user/.desktop-publisher.XXXXXX")
if test -f "$unit"; then cp -p "$unit" "$release/previous.service"; fi
cat > "$tmp" <<UNIT
[Unit]
Description=NograOS disposable GNOME desktop publisher
After=network-online.target
[Service]
Type=simple
ExecStart=/usr/bin/python3 -B "$release/publisher.py" --image "$image" --key "$key" --runtime "%t/nogra-desktop-publisher"
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=15
UMask=0077
NoNewPrivileges=yes
MemoryMax=3500M
CPUQuota=200%
[Install]
WantedBy=default.target
UNIT
chmod 0600 "$tmp"
mv -T "$tmp" "$unit"
systemctl --user daemon-reload
systemctl --user enable nogra-desktop-publisher.service
systemctl --user restart nogra-desktop-publisher.service
systemctl --user is-active nogra-desktop-publisher.service
printf 'Publisher release %s\n' "$release"

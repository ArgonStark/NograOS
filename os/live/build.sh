#!/bin/sh
set -eu
umask 022

if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ]; then
    echo "Build on a Debian 13 amd64 host." >&2
    exit 1
fi
. /etc/os-release
if [ "$ID" != debian ] || [ "$VERSION_ID" != 13 ] || [ "$(id -u)" -eq 0 ]; then
    echo "Run as a regular user on Debian 13; live-build will use sudo." >&2
    exit 1
fi
if [ "$#" -lt 1 ] || [ "$#" -gt 3 ]; then
    echo "Usage: os/live/build.sh NEW_BUILD_DIRECTORY [MISSION_CONTROL_DIST [NATIVE_BUYER_DIST]]" >&2
    exit 2
fi
for tool in cargo cc lb sudo sha256sum python3; do
    command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 1; }
done
src=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
os_version=$(cat "$src/os/VERSION")
web="$src/apps/mission-control"
if [ "$#" -ge 2 ]; then
    web_dist=$(CDPATH= cd -- "$2" && pwd)
else
    (cd "$web" && npm ci && npm run build)
    web_dist="$web/dist"
fi
if [ "$#" -eq 3 ]; then
    buyer_dist=$(CDPATH= cd -- "$3" && pwd)
else
    if [ "$#" -eq 2 ]; then (cd "$web" && npm ci); fi
    (cd "$web" && npm run build:native-buyer)
    (cd "$src/packages/payments" && npm ci --no-audit --no-fund --ignore-scripts)
    (cd "$web" && npm run build:native-treasury)
    buyer_dist="$web/native-dist"
fi
test -s "$web_dist/index.html" || { echo "Missing Mission Control build" >&2; exit 1; }
mkdir -- "$1"
cd -- "$1"
work=$(pwd)
cargo build --manifest-path "$src/Cargo.toml" --locked --release --package nogra-intake --target-dir "$work/rust-target"

mirror=https://deb.debian.org/debian/
security=https://deb.debian.org/debian-security/
lb config --ignore-system-defaults --distribution trixie --architectures amd64 \
    --debootstrap-options "--include=ca-certificates" \
    --parent-mirror-bootstrap "$mirror" --mirror-bootstrap "$mirror" \
    --parent-mirror-chroot "$mirror" --mirror-chroot "$mirror" \
    --parent-mirror-binary "$mirror" --mirror-binary "$mirror" \
    --parent-mirror-chroot-security "$security" --mirror-chroot-security "$security" \
    --parent-mirror-binary-security "$security" --mirror-binary-security "$security" \
    --parent-mirror-debian-installer "$mirror" --mirror-debian-installer "$mirror" \
    --debian-installer live --debian-installer-gui true \
    --binary-image iso-hybrid --bootloaders "syslinux grub-efi" \
    --archive-areas "main non-free-firmware" --iso-application "NograOS $os_version" \
    --iso-volume NOGRAOS_LIVE --iso-publisher "NograOS team" \
    --bootappend-live "boot=live components hostname=nogra-live console=tty0 console=ttyS0,115200" \
    --bootappend-live-failsafe "boot=live components hostname=nogra-live nomodeset console=tty0 console=ttyS0,115200"
install -Dm755 "$src/os/live/install-boot-menus.py" config/hooks/live/0990-nogra-boot-menus.hook.binary
install -m 644 "$src/os/live/desktop.list.chroot" config/package-lists/
root=config/includes.chroot
install -Dm755 rust-target/release/nogra-intake "$root/usr/local/bin/nogra-intake"
install -Dm644 "$src/contracts/examples/order.json" "$root/usr/share/nogra/demo-order.json"
install -Dm755 "$src/os/live/boot-check" "$root/usr/local/lib/nogra/boot-check"
units="$root/etc/systemd/system"
install -Dm644 "$src/os/live/nogra-boot-check.service" "$units/nogra-boot-check.service"
mkdir -p "$units/multi-user.target.wants"
ln -s ../nogra-boot-check.service "$units/multi-user.target.wants/nogra-boot-check.service"
"$src/os/live/install-mission-control.sh" "$src" "$root" "$web_dist"
"$src/os/live/install-inference-market.sh" "$src" "$root" "$buyer_dist"
"$src/os/live/install-compute-mesh.sh" "$src" "$root"
"$src/os/live/install-desktop-defaults.sh" "$src" config
sudo lb build
python3 "$src/os/live/install-boot-menus.py" verify binary
sha256sum live-image-amd64.hybrid.iso > SHA256SUMS
echo "Image and SHA256SUMS in $work"

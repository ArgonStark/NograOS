#!/bin/sh
set -eu
umask 077
test "$#" = 4 || { echo 'Usage: prepare-guest.sh ISO KERNEL INITRD OUTPUT' >&2; exit 2; }
iso=$1
kernel=$2
initrd=$3
out=$4
scriptdir=$(cd "$(dirname "$0")" && pwd)
test ! -e "$out"
mkdir -p "$out"
out=$(cd "$out" && pwd)
printf '%s  %s\n' 2f5c13536199982c278b1f5bbfabf80fc21229e3dd166207c6e6a81c61913ca7 "$iso" | sha256sum --check
unmkinitramfs "$initrd" "$out/unpacked"
order=$(find "$out/unpacked" -path '*/scripts/init-bottom/ORDER' -print)
test -f "$order"
stage="$out/additions"
mkdir -p "$stage/scripts/init-bottom" "$stage/nogra-demo"
cp "$order" "$stage/scripts/init-bottom/ORDER"
printf '\n/scripts/init-bottom/nogra-desktop\n' >> "$stage/scripts/init-bottom/ORDER"
install -m 755 "$scriptdir/guest.py" "$stage/nogra-demo/guest.py"
cat > "$stage/scripts/init-bottom/nogra-desktop" <<'GUEST'
#!/bin/sh
set -eu
root=${rootmnt:-/root}
install_dir="$root/usr/local/lib/nogra-desktop-demo"
mkdir -p "$install_dir" "$root/etc/xdg/autostart" "$root/etc/udev/rules.d" "$root/etc/tmpfiles.d" "$root/etc/dconf/db/local.d" "$root/etc/dconf/profile"
cp /nogra-demo/guest.py "$install_dir/guest.py"
chmod 0755 "$install_dir" "$install_dir/guest.py"
cat > "$root/etc/xdg/autostart/nogra-guest.desktop" <<'AUTO'
[Desktop Entry]
Type=Application
Name=NograOS live guest
Exec=/usr/bin/python3 -B /usr/local/lib/nogra-desktop-demo/guest.py
X-GNOME-Autostart-enabled=true
AUTO
echo 'SUBSYSTEM=="virtio-ports", ATTR{name}=="org.nograos.desktop", MODE="0666"' > "$root/etc/udev/rules.d/99-nogra-guest.rules"
echo 'z /dev/vport0p1 0666 root root -' > "$root/etc/tmpfiles.d/nogra-guest.conf"
chmod 0644 "$root/etc/xdg/autostart/nogra-guest.desktop" "$root/etc/udev/rules.d/99-nogra-guest.rules" "$root/etc/tmpfiles.d/nogra-guest.conf"
GUEST
chmod 0755 "$stage/scripts/init-bottom/nogra-desktop"
(cd "$stage"; find . -print0 | cpio --null -o -H newc 2>/dev/null | gzip -1) > "$out/guest.cpio.gz"
cat "$initrd" "$out/guest.cpio.gz" > "$out/guest.initrd"
ln -s "$(realpath "$kernel")" "$out/kernel"
ln -s "$(realpath "$iso")" "$out/guest.iso"

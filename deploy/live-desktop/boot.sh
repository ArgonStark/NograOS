#!/bin/sh
set -eu
umask 077
test "$#" = 2 || { echo 'Usage: boot.sh PREPARED_IMAGE PRIVATE_VM_DIR' >&2; exit 2; }
image=$1
run=$2
test -d "$run"
test -r "$image/kernel" && test -r "$image/guest.initrd" && test -r "$image/guest.iso"
exec /usr/bin/qemu-system-x86_64 \
  -enable-kvm -machine q35,accel=kvm -cpu host -smp 2 -m 2560 -name nogra-disposable-rc9 \
  -nodefaults -no-user-config -no-reboot -display none -nic none \
  -device virtio-vga,xres=1152,yres=768 -device virtio-rng-pci \
  -device virtio-serial-pci -chardev "socket,id=verbs,path=$run/verbs,server=on,wait=off" \
  -device virtserialport,chardev=verbs,name=org.nograos.desktop \
  -qmp "unix:$run/qmp,server=on,wait=off" -serial "file:$run/boot.log" \
  -drive "file=$image/guest.iso,media=cdrom,format=raw,readonly=on" \
  -kernel "$image/kernel" -initrd "$image/guest.initrd" \
  -append 'boot=live components username=user hostname=nogra-demo user-default-groups=audio,video,render,plugdev noswap nopersistence noeject console=tty0 console=ttyS0,115200'

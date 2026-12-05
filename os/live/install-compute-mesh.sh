#!/bin/sh
set -eu
if [ "$#" -ne 2 ]; then
    echo "Usage: $0 SOURCE_ROOT INCLUDES_CHROOT" >&2
    exit 2
fi

src=$1
root=$2
umask 022
lib="$root/usr/local/lib/nogra-compute"
install -d "$lib" "$root/usr/local/bin" "$root/usr/local/share/doc/nogra-compute"
install -m 755 "$src/runtime/compute_market_buyer.py" "$src/runtime/compute_market_seller.py" "$lib/"
install -m 644 "$src/runtime/compute_lease.py" "$src/runtime/compute_native_lease.py" "$src/runtime/compute_probe.py" "$lib/"
install -m 644 "$src/runtime/compute-native-lease.md" "$root/usr/local/share/doc/nogra-compute/README.md"
ln -sfn ../lib/nogra-compute/compute_market_buyer.py "$root/usr/local/bin/nogra-compute"
ln -sfn ../lib/nogra-compute/compute_market_seller.py "$root/usr/local/bin/nogra-compute-seller"

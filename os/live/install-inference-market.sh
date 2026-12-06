#!/bin/sh
set -eu
if [ "$#" -ne 3 ]; then
    echo "Usage: $0 SOURCE_ROOT INCLUDES_CHROOT NATIVE_BUYER_DIST" >&2
    exit 2
fi
src=$1
root=$2
buyer=$3
umask 022
test -s "$buyer/market-buyer.mjs" && test -s "$buyer/jsonc-parser.LICENSE" && test -s "$buyer/hol-search.mjs" &&
test -s "$buyer/native-wallet.mjs" && test -s "$buyer/native-ens-registration.mjs" &&
test -s "$buyer/native-treasury-preview.mjs" &&
test -s "$buyer/viem.LICENSE" && test -s "$buyer/noble-hashes.LICENSE" || {
    echo 'Build the native buyer, HOL search, Wallet and ENS helpers with npm run build:native-buyer in apps/mission-control.' >&2; exit 1;
}
lib=$root/usr/local/lib/nogra-market
mkdir -p "$lib" "$root/usr/local/bin" "$root/usr/share/applications"
mkdir -p "$root/usr/local/lib/nogra"
install -m 644 "$buyer/hol-search.mjs" "$root/usr/local/lib/nogra/hol-search.mjs"
install -m 644 "$buyer/native-wallet.mjs" "$buyer/native-ens-registration.mjs" "$buyer/native-treasury-preview.mjs" "$buyer/viem.LICENSE" "$buyer/noble-hashes.LICENSE" "$root/usr/local/lib/nogra/"
if [ -e "$buyer/native-treasury-transaction.mjs" ]; then
    test -s "$buyer/native-treasury-transaction.mjs" && test -s "$buyer/hiero-sdk.LICENSE" || {
        echo 'Incomplete native Treasury transaction build.' >&2; exit 1;
    }
    install -m 644 "$buyer/native-treasury-transaction.mjs" "$buyer/hiero-sdk.LICENSE" "$root/usr/local/lib/nogra/"
fi
install -m 755 "$src/os/live/marketplace.py" "$lib/marketplace.py"
install -m 644 "$src/os/live/native_style.py" "$src/os/live/native-ui.css" "$lib/"
install -m 644 "$buyer/market-buyer.mjs" "$buyer/jsonc-parser.LICENSE" "$lib/"
install -m 644 "$src/os/live/economic_mission.py" "$src/os/live/market_sellers.py" "$src/os/live/market_hosted.py" "$lib/"
for module in text_inference.py context_fit.py extract.py; do
    install -m 644 "$src/workers/local/$module" "$lib/$module"
done
install -m 644 "$src/contracts/services.json" "$lib/market-services.json"
ln -sfn ../lib/nogra-market/marketplace.py "$root/usr/local/bin/nogra-market"
install -m 644 "$src/os/live/nogra-market.desktop" "$root/usr/share/applications/"

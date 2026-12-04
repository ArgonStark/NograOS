#!/bin/sh
set -eu

if [ "$#" -ne 3 ]; then
    echo "Usage: $0 SOURCE_ROOT INCLUDES_CHROOT WEB_DIST" >&2
    exit 2
fi
src=$1
root=$2
dist=$3
test -s "$dist/index.html"
test -d "$dist/assets"
lib=$root/usr/local/lib/nogra
web=$root/usr/share/nogra/mission-control
units=$root/etc/systemd/system
apps=$root/usr/share/applications
mkdir -p "$lib" "$web" "$units/multi-user.target.wants" "$apps"
cp -R "$dist/." "$web/"
install -m 755 "$src/runtime/local_tool.py" "$lib/local_tool.py"
install -m 644 "$src/runtime/public-contract-files.json" "$lib/public-contract-files.json"
install -m 644 "$src/runtime/serve.py" "$lib/serve.py"
install -m 644 "$src/runtime/context_channel.py" "$lib/context_channel.py"
install -m 644 "$src/os/live/desktop_quote.py" "$lib/desktop_quote.py"
install -m 644 "$src/os/live/mission-control-ready.py" "$lib/mission-control-ready.py"
install -m 644 "$src/os/live/nogra-mission-control.desktop" "$apps/"
install -m 644 "$src/os/live/nogra-new-mission.desktop" "$apps/"
install -m 644 "$src/os/live/nogra-mission-control.service" "$units/"
ln -sf ../nogra-mission-control.service "$units/multi-user.target.wants/nogra-mission-control.service"

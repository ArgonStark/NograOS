#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
    echo "Usage: $0 SOURCE_ROOT LIVE_BUILD_CONFIG" >&2
    exit 2
fi

assets=$1/os/live/branding
config=$2
share=$config/includes.chroot/usr/share
backgrounds=$share/backgrounds/nogra
icons=$share/icons/hicolor/scalable/apps
wallpapers=$share/gnome-background-properties
schemas=$share/glib-2.0/schemas
hooks=$config/hooks/normal
install -d "$backgrounds" "$icons" "$wallpapers" "$schemas" "$hooks"
install -m 644 "$assets/nogra-light.svg" "$assets/nogra-dark.svg" "$assets/nogra-orbit.jpg" "$backgrounds/"
install -m 644 "$assets/nogra-os.svg" "$icons/"
install -m 644 "$assets/nogra-wallpapers.xml" "$wallpapers/"
install -m 644 "$assets/99_nogra.gschema.override" "$schemas/"
install -m 755 "$assets/0950-nogra-desktop-defaults.hook.chroot" "$hooks/"

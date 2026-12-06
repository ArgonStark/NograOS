#!/bin/bash
# New, standalone service. Supply the reviewed archive and its expected SHA-256.
set -euo pipefail
umask 022
test "$(id -u)" -eq 0
test "$#" -eq 2
archive=$(realpath "$1")
digest=$2
[[ "$digest" =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$digest" "$archive" | sha256sum --check
base=/opt/nogra-mission-preview
unit=/etc/systemd/system/nogra-mission-preview.service
conf=/etc/caddy/Caddyfile
service=nogra-mission-preview.service
release="$base/releases/$digest"
test -s "$conf"
test -s /srv/nograos/current/index.html
getent group caddy >/dev/null
test ! -e "$unit" && test ! -L "$unit" || { echo "Existing unit requires review" >&2; exit 1; }
test ! -e "$base/current" && test ! -L "$base/current" || { echo "Existing service requires review" >&2; exit 1; }
if grep -Fq '/api/mission-preview/v1/' "$conf"; then echo "Existing route requires review" >&2; exit 1; fi
mkdir -p "$base/releases"
work=$(mktemp -d "$base/install.XXXXXXXX")
chmod 700 "$work"
mkdir "$work/files"
tar -xzf "$archive" --no-same-owner --no-same-permissions -C "$work/files"
test "$(find "$work/files" -type f | wc -l)" -eq 6
for f in mission_preview.py market_hosted.py market_sellers.py Caddyfile.fragment nogra-mission-preview.service smoke.py; do
    test -f "$work/files/$f" && test ! -L "$work/files/$f"
done
test -z "$(find "$work/files" -mindepth 1 ! -type f -print -quit)"
chmod 0755 "$work/files"
chmod 0644 "$work/files/"*
if test -d "$release"; then diff -qr "$work/files" "$release" >/dev/null; else mv -T "$work/files" "$release"; fi
cp -p "$conf" "$work/Caddyfile.before"
next=$(mktemp /etc/caddy/Caddyfile.mission-preview.XXXXXXXX)
cp -p "$conf" "$next"
python3 - "$next" "$release/Caddyfile.fragment" <<'PY'
from pathlib import Path
import re,sys
path,fragment=map(Path,sys.argv[1:])
s=path.read_text()
anchors=list(re.finditer(r'(?m)^([ \t]*)handle /healthz\s*\{',s))
assert len(anchors)==1, "Expected exactly one existing health handle"
m=anchors[0]
block="\n".join(m[1]+line for line in fragment.read_text().splitlines())+"\n"
path.write_text(s[:m.start()]+block+s[m.start():])
PY
caddy validate --config "$next" --adapter caddyfile
after=$(sha256sum "$next" | cut -d' ' -f1)
before=$(sha256sum "$work/Caddyfile.before" | cut -d' ' -f1)
printf '%s\n' "$after" > "$work/Caddyfile.after.sha256"
rollback() {
    set +e
    if test "$(sha256sum "$conf" | cut -d' ' -f1)" = "$after"; then
        local restore
        restore=$(mktemp /etc/caddy/Caddyfile.preview-restore.XXXXXXXX)
        cp -p "$work/Caddyfile.before" "$restore"
        mv -T "$restore" "$conf"
        systemctl reload caddy
    fi
    if test "$(readlink "$base/current")" = "$release"; then
        systemctl disable --now "$service" >/dev/null 2>&1 || true
        rm -f "$unit" "$base/current"
        systemctl daemon-reload
    fi
}
trap rollback ERR
ln -s "$release" "$base/current"
install -m 0644 "$release/$service" "$unit"
systemctl daemon-reload
systemctl enable --now "$service"
sock=/run/nogra-mission-preview/preview.sock
for i in {1..30}; do test ! -S "$sock" || break; sleep .2; done
test -S "$sock"
python3 -B "$release/smoke.py" "$sock"
test "$(sha256sum "$conf" | cut -d' ' -f1)" = "$before"
mv -T "$next" "$conf"
systemctl reload caddy
python3 -B "$release/smoke.py"
curl --noproxy '*' -fsS --max-time 12 --resolve nograos.com:443:127.0.0.1 https://nograos.com/api/mainnet/inference/offer -o /dev/null
trap - ERR
printf 'Installed %s\nConfig backup %s\n' "$digest" "$work/Caddyfile.before"

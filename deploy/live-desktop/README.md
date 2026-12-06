# Disposable RC9 GNOME desktop

The public desktop opens a private guest session at [Live GNOME desktop](https://nograos.com/?view=desktop). The guided economic tour has a separate [direct link](https://nograos.com/?view=desktop&mode=tour). Frames come from the virtual machine’s current graphics output. Mission Control and Agent graph use the installed GNOME application. The economic action runs the image’s installed intake, Guard and document-byte counter on its bundled sample and displays the actual quote, result and zero spend in GTK.

## Guest host

Use a Linux account with KVM access, QEMU, OpenSSL, Python with GTK 3/GdkPixbuf, initramfs-tools, gzip and cpio. Provide the original RC9 ISO and its original live kernel and initrd. Verify those two files against the ISO’s media checksum manifest. The preparation script verifies the ISO SHA-256, preserves its filesystem and appends a boot hook to the private initrd. The hook installs a GNOME autostart helper and a restricted guest serial channel. The VM boots from read-only media with a RAM overlay and has no network interface, persistent disk, file share, clipboard bridge or forwarded host credential.

```sh
./prepare-guest.sh "$rc9_iso" "$live_kernel" "$live_initrd" "$new_image_dir"
umask 077
openssl genpkey -algorithm ED25519 -out "$new_worker_key"
openssl pkey -in "$new_worker_key" -pubout -out "$worker_public_key"
./install-publisher.sh "$expected_hostname" "$new_image_dir" "$new_worker_key"
```

The host signs short outbound HTTPS requests. Its private key stays outside the guest. The VPS checks the signature over the request path, timestamp, nonce and body digest, rejects replays, and replies with a fixed operation for the assigned guest. UTC clocks must be synchronized.

## VPS relay

Build a private release using `python3 package-relay.py "$worker_public_key" "$new_output_dir"`. Review the generated installer and archive digest, then run that installer as the operator on the existing NograOS Caddy host, with the archive on standard input. It creates a loopback-only Python service with a systemd dynamic user, validates the Caddy configuration, retains a backup and checks the public status route. Caddy forwards only `/api/desktop-demo/*`. Roll back the website symlink before withdrawing the relay. Remove the marked relay handle from the Caddyfile, validate and reload Caddy, then disable its dedicated service. Preserve unrelated Caddy changes.

A warm guest serves one visitor for up to 150 seconds; two visitors may wait in line. Waiting visitors and active sessions expire after 25 seconds without contact. Frames are available only with the current visitor’s in-memory bearer. A new visitor gets a newly booted guest. After five seconds without a current host frame the service stops serving it. A prolonged loss of the host ends its lease and requires a fresh VM epoch. Only Mission Control, Agent graph and the fixed economic mission are allowed. Browser input never carries terminal commands, arbitrary keys, URLs, paths or wallet instructions.

## Verification

Run `python3 -m unittest discover -s deploy/live-desktop` and the Mission Control web test suite. For an isolated browser rehearsal, run `gateway.py --image "$new_image_dir" --runtime "$private_runtime" --origin http://127.0.0.1:5173 --port 18875` on the guest host. Forward that loopback port to the development machine and start Vite with `MISSION_RUNTIME=http://127.0.0.1:18875`. Open the desktop route, compare successive frame digests, inspect the native graph and the measured economic result, disconnect the browser temporarily and verify that the frame clears. Ending the session must revoke the old frame credential.

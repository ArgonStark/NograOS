# First NograOS live boot

The first image combines Debian 13 amd64, XFCE, systemd and the Rust order intake. A local demo order runs at boot with networking disabled for its service. The printed quote and journal marker verify that the guest ran our executable. Verify the graphical session separately.

## Build on Debian 13 amd64

Install live-build, debootstrap, cargo, build-essential and qemu-system-x86 on the Debian build host. The build downloads Debian packages and the Rust crates pinned in Cargo.lock. Run from the repository root as a regular user with sudo access. Pass a new directory on a Linux filesystem with space for the chroot and image.

    os/live/build.sh "$HOME/nogra-live-build-01"
    cd "$HOME/nogra-live-build-01"
    sha256sum -c SHA256SUMS
    qemu-system-x86_64 -m 3072 -boot d -cdrom live-image-amd64.hybrid.iso -nic none -serial stdio

Boot the live entry. In the serial terminal, check the sample order ID, the quoted amount and NOGRA_DEMO_QUOTE_READY. In the VM display, verify the XFCE session. From the guest, inspect the service with `journalctl -b -u nogra-boot-check`. This QEMU command attaches only the ISO. Record the source commit, ISO SHA-256, kernel and boot mode with the test result. The live filesystem is ephemeral. Disk installation is a later milestone.

[Debian Live Manual](https://live-team.pages.debian.net/live-manual/html/live-manual/the-basics.en.html)

For a headless boot test, use the repository's `os/live/test-boot.py ISO NEW_EVIDENCE_DIRECTORY` with Python 3 and QEMU on the build host. It boots a diskless guest, waits up to 15 minutes for the sample order, saves the serial log and captures the VM display. Inspect the screenshot before recording a successful graphical boot. The default test uses PC BIOS. To exercise UEFI with OVMF, supply its code image and matching variable-store template. The test copies the template to a temporary file before booting.

    os/live/test-boot.py --uefi /usr/share/OVMF/OVMF_CODE_4M.fd /usr/share/OVMF/OVMF_VARS_4M.fd IMAGE.iso NEW_EVIDENCE_DIRECTORY

## First verified live image

A 1,831,075,840-byte Debian 13 amd64 image booted under both QEMU PC BIOS and OVMF UEFI with two vCPUs, 3 GiB of RAM, no attached disk and no network device. The guest ran kernel `6.12.118+deb13-amd64`. Both serial logs reported `NOGRA_DEMO_QUOTE_READY` for the local order `sample-001` with a quote of 4,200 tinybar. The [UEFI desktop capture](xfce-uefi.png) shows the XFCE live session.

The image SHA-256 is `a104062eb47716c70ce88ed745967e42ce8cb5aff126fcea86e16518dec73299`. The build started from `635dbaf` and resumed from cached stages after correcting the HTTPS mirror and bootstrap CA configuration. The checksum identifies that specific artifact. Physical UEFI boot and disk installation remain separate milestones.

# First NograOS live boot

The first image combines Debian 13 amd64, XFCE, systemd and the Rust order intake. A local demo order runs at boot with networking disabled for its service. The printed quote and journal marker verify that the guest ran our executable. Verify the graphical session separately.

## Build on Leader

Install live-build, debootstrap, cargo, build-essential and qemu-system-x86 on the Debian build host. The build downloads Debian packages and the Rust crates pinned in Cargo.lock. Run in a checkout of this branch as a regular user with sudo access. Pass a new directory on a Linux filesystem with space for the chroot and image.

    os/live/build.sh "$HOME/nogra-live-build-01"
    cd "$HOME/nogra-live-build-01"
    sha256sum -c SHA256SUMS
    qemu-system-x86_64 -m 3072 -boot d -cdrom live-image-amd64.hybrid.iso -nic none -serial stdio

Boot the live entry. In the serial terminal, check the sample order ID, the quoted amount and NOGRA_DEMO_QUOTE_READY. In the VM display, verify the XFCE session. From the guest, inspect the service with `journalctl -b -u nogra-boot-check`. This QEMU command attaches only the ISO. Save the commit, ISO SHA-256, kernel, boot mode and observations before testing live boot on Acer. The live filesystem is ephemeral. Disk installation is a later milestone.

[Debian Live Manual](https://live-team.pages.debian.net/live-manual/html/live-manual/the-basics.en.html)

For a headless run over SSH, use the repository's `os/live/test-boot.py ISO NEW_EVIDENCE_DIRECTORY` with Python 3 and QEMU on Leader. It boots a diskless guest, waits up to 15 minutes for the sample order, saves the serial log and captures the VM display. Inspect the screenshot before recording a successful graphical boot. This smoke test uses QEMU's default PC firmware; physical UEFI boot is a separate check.

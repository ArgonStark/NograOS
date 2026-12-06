# NograOS live desktop

For new source builds, [the OS version](../VERSION) becomes the ISO application identifier (for example, `NograOS 0.9.0-rc.9`) and is installed at `/usr/share/nogra/os-version`. To verify the published RC9 image, compare its checksum with the [RC9 build record](../../apps/mission-control/public/releases/rc9-01085d2.md).


The live desktop uses GNOME with GDM on Debian 13 amd64. At boot the Rust intake records a local sample quote in SQLite. Open **NograOS Browser Sample** from Activities to inspect the sample through the local read-only runtime. The guest can run this flow offline.

Open **NograOS New Mission Quote** from Activities to quote one document of your own. Enter the question, document text, maximum price in tinybar and delivery window, then select **Get quote**. The Rust intake saves the question, document and Guard decision in your account's `$XDG_STATE_HOME/nograos/desktop-missions/orders.sqlite3` (by default under `~/.local/state`). Select **Open in Mission Control** to inspect the saved decision. Keep the form open while using its read-only viewer. Each new form gets a new order ID. This step requests a quote and incurs no charge. State on a live session lasts for the lifetime of its writable storage.

For an approved quote, select **Count document bytes** to run the local Linux tool on the saved document. Mission Control shows the Guard decision and the UTF-8 byte count under **Local tool activity** when you open or refresh the order. The order retains its quote and its original deadline.

Select **Stop local tools** to prevent further tool runs for this mission. A tool already running can finish before the stop takes effect. Once the form confirms the stop, open or refresh the order in Mission Control to see when it took effect and inspect earlier results.

## Build on Debian 13 amd64

Install live-build, debootstrap, cargo, build-essential, Node.js with npm, and qemu-system-x86 on the Debian build host. The build downloads Debian packages and the Rust crates pinned in Cargo.lock. Run from the repository root as a regular user with sudo access. Pass a new directory on a Linux filesystem with space for the chroot and image.

    os/live/build.sh "$HOME/nogra-live-build-01"
    cd "$HOME/nogra-live-build-01"
    sha256sum -c SHA256SUMS
    qemu-system-x86_64 -m 4096 -vga virtio -boot d -cdrom live-image-amd64.hybrid.iso -nic none -serial stdio

Boot the live entry. In the serial terminal, check the sample order ID, the quoted amount and NOGRA_DEMO_QUOTE_READY. In the VM display, verify the GNOME session, open the Mission Control launcher and check the sample order. From the guest, inspect the service with `journalctl -b -u nogra-boot-check`. This QEMU command attaches only the ISO. Record the source commit, ISO SHA-256, kernel and boot mode with the test result. The live session is ephemeral. To install, choose the Debian Installer entry at the boot menu. Its live-installer copies the GNOME filesystem, including the packaged NograOS applications, to the disk you select. Review the disk and partition changes before confirming. The distribution image uses the installer’s interactive partitioner. [Debian Live installer](https://live-team.pages.debian.net/live-manual/html/live-manual/customizing-installer.en.html)

In a new GNOME session, check the NograOS wallpaper under Appearance and the Start, Missions, Agent Terminal and Inference Market launchers in the Activities dash. Fresh sessions default to dark appearance. Both wallpapers follow the appearance selected in GNOME. Inspect the defaults with `gsettings get org.gnome.desktop.interface color-scheme`, `gsettings get org.gnome.desktop.background picture-uri`, `gsettings get org.gnome.desktop.background picture-uri-dark` and `gsettings get org.gnome.shell favorite-apps`.

New images built with the NograOS menu hook offer **NograOS Live**, **NograOS Live (safe graphics)** and **Install NograOS (manual)** in BIOS and UEFI. Live starts after eight seconds unless you choose another entry. Safe graphics adds `nomodeset`. The interactive Debian Installer retains graphical, text, speech, expert and rescue choices. The build checks the generated menus and referenced files before producing the ISO checksum. The next image requires independent VM tests for the menu choices and an interactive install to a disposable disk. [Debian Live boot menus](https://live-team.pages.debian.net/live-manual/html/live-manual/customizing-binary.en.html)

[Debian Live Manual](https://live-team.pages.debian.net/live-manual/html/live-manual/the-basics.en.html)

On a build host without Node.js, run `npm ci && npm run build` in `apps/mission-control` on a machine with the same source revision. Pass the resulting dist directory as the second argument to `build.sh`.

For a headless boot test, use the repository's `os/live/test-boot.py ISO NEW_EVIDENCE_DIRECTORY` with Python 3 and QEMU on the build host. It boots a diskless guest, waits up to 15 minutes for the sample quote and the local Mission Control HTTP readiness marker, saves the serial log and captures the VM display. Add `--wait-for-menu-default` to test the automatic Live choice on images built with the menu hook. Inspect the screenshot before recording a successful graphical boot. The default test uses PC BIOS. To exercise UEFI with OVMF, supply its code image and matching variable-store template. The test copies the template to a temporary file before booting.

    os/live/test-boot.py --uefi /usr/share/OVMF/OVMF_CODE_4M.fd /usr/share/OVMF/OVMF_VARS_4M.fd IMAGE.iso NEW_EVIDENCE_DIRECTORY

## GNOME release candidate 2

This Debian 13 amd64 image was built from `831732aa1baa0ea86367ad28bf1b52446a11818e`. It contains GNOME Shell 48.7 and the owner-scoped workspace proposal and test commands. The hybrid ISO is 2,301,689,856 bytes. Its SHA-256 is `9a60b9e7d97b6d1dad7c7a539fdc4f7b900e7acb6e78b84cffb2fd199d0caace`.

| QEMU firmware | Live boot | Debian Installer | Boot from installed disk with ISO removed |
| --- | --- | --- | --- |
| PC BIOS | Passed | Passed | Passed |
| OVMF UEFI | Passed | Passed | Passed |

Each live and installed boot produced the local quote and Mission Control readiness markers. The UEFI guest booted the Debian entry from its installed GPT disk. The ISO checksum passed before and after the install tests. In an installed guest, systemd activated the private owner socket with mode `0600`, and `nogra-shell workspace-test` passed the Python sample in Bubblewrap.

The [pinned RC2 Mission Control capture](https://github.com/ArgonStark/NograOS/blob/587e63c43a5514fe569b8cc7adf344ba513212c7/apps/mission-control/src/media/gnome-session.webp) shows the synthetic `sample-001` quote for 6,600 tinybar. The captured order was awaiting payment and delivery. At the time of this capture, physical boot and public ISO download were pending. See [Download](https://nograos.com/#download) for the current public image.

## Verified GNOME live image

The 1,639,350,272-byte amd64 image built from `a0e446c` has SHA-256 `7157e266cdee111f44f7592b6788bcbe2ff89b814c5b9ceefbec16be95fd5c61`. The build reused downloaded Debian packages. Its manifest contains GNOME Shell 48.7, GNOME Session 48.0 and GDM 48.0.

Diskless QEMU guests with 4 GiB RAM booted into the GNOME desktop under both BIOS and UEFI. The guest produced both readiness markers in each boot. A separate UEFI boot opened the installed launcher from the GNOME session. Firefox loaded the local bundle and fetched the SQLite snapshot for `sample-001`. The screenshot shows the 4,200-tinybar quote and the Guard decision. This exercise used a local sample order. [View the GNOME Mission Control capture](gnome-mission-control.png)

To repeat the launcher check, add `--launch` to the headless boot command. Inspect `display.ppm` for the desktop and `mission-control.ppm` for the runtime order.

## Earlier XFCE boot evidence

A 1,831,075,840-byte Debian 13 amd64 image booted under both QEMU PC BIOS and OVMF UEFI with two vCPUs, 3 GiB of RAM, no attached disk and no network device. The guest ran kernel `6.12.118+deb13-amd64`. Both serial logs reported `NOGRA_DEMO_QUOTE_READY` for the local order `sample-001` with a quote of 4,200 tinybar. The [UEFI desktop capture](xfce-uefi.png) shows the XFCE live session.

The image SHA-256 is `a104062eb47716c70ce88ed745967e42ce8cb5aff126fcea86e16518dec73299`. The build started from `635dbaf` and resumed from cached stages after correcting the HTTPS mirror and bootstrap CA configuration. The checksum identifies that specific artifact. Physical UEFI boot and disk installation remain separate milestones.

## Private GNOME missions

Open **NograOS Start** from Activities to check the private supervisor socket and the configured loopback model separately. Use **Open Missions** to inspect saved missions, or **Open Nogra Shell** to use the terminal. The [public Download page](https://nograos.com/#download) identifies the published ISO and its boot report. The [browser desktop](https://nograos.com/?view=desktop) uses its own sample inputs and results.

In **NograOS Mission Control**, choose **New mission** and enter a goal. Select the permitted tools. Document summary requires an explicit UTF-8 attachment. **Create** saves the goal and grants to the private supervisor. **Run / resume** starts the selected mission or continues an interrupted run. While the mission is active, the window refreshes its snapshot. **Cancel mission** revokes further work and displays the supervisor's recorded state.

For a first Disk + Note mission, attach a short UTF-8 note and grant only **Disk** and **Document summary**. The Shell example creates a disposable note, saves the mission ID and opens that exact record in the native viewer.

```sh
work=$(mktemp -d)
printf '%s\n' 'The maintenance window starts at 14:30 on Thursday.' > "$work/notes.txt"
mission=$(nogra-shell create 'Report available disk space and summarize my note.' \
  --allow-tool disk --allow-tool summary --file "$work/notes.txt" |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["mission_id"])')
printf 'Mission #%s\n' "$mission"
nogra-missions --mission-id "$mission" &
nogra-shell resume "$mission"
nogra-shell get "$mission"
nogra-shell timeline "$mission" --after 0
nogra-shell mission-budget "$mission"
```

On a successful two-tool run, **Agent graph** shows a `storage-inspector` child with the disk grant and measured available and total bytes, and a `document-reader` child with the summary grant and a source excerpt from the note. Confirm under the same ID that external data is disabled and the external budget and spend are zero. The supervisor rejects plans requesting an ungranted tool. Select each child to inspect its stored result. **Timeline** reads recorded events from the same owner socket. Use **Load more events** when a page reaches the reply limit. Older saved missions may have an empty history. When the runtime lacks the timeline method, the window still displays the stored graph and result. Market, Wallet and Identity links open their public pages with a fixed URL.

When the desktop build includes **Model tokens**, open it for that mission's recorded Planning and Summary budgets and compare the rows with `nogra-shell mission-budget ID`. The CLI is also the token evidence path on images with the budget RPC and no tab. Input depends on the prompt and profile. A context-limit refusal leaves actual output empty. Unmeasured stages can report unavailable counts.

If **NograOS Start** shows the local model as unavailable, [configure the owner model](../../workers/local/README.md#remember-a-local-model-for-the-installed-desktop) and start its loopback server. Use **Model & Memory → Check model** or `nogra-shell model-status` to recheck readiness. Return to the saved mission and use **Run / resume** before its deadline to recover an interrupted or failed run with the same ID. A cancelled or expired mission requires a new run. If the supervisor itself is unavailable, check the owner's GNOME session and `systemctl --user status nogra-supervisor.socket`.

Open **Model & Memory** in Missions. **Check model** uses the owner socket's `model.status` read on demand to report the measured context and prompt budget or the reason the model is unavailable. Search uses the default owner view of `memory.search` only when submitted. It includes both private and explicitly task-scoped records. Results show the source, mission ID, saved scope when reported, and checkpoint tools and states. A successful empty search and an unavailable search have separate messages. Compare the output with `nogra-shell model-status` and `nogra-shell memory-search 'maintenance'`.

For a staging check, build `apps/mission-control/dist` and run `sh os/live/install-mission-control.sh "$PWD" "$STAGING_ROOT" "$PWD/apps/mission-control/dist"` from the repository root. Start the staged launchers from a Debian GNOME session with the existing `nogra-supervisor.socket` user unit and the model configured in the same user environment. The desktop programs are installed under `/usr/local`. The web dist stages public assets separately.

After installing the staged files, run the private integration check as a disposable Debian QA user with a user systemd instance, GTK3, `xvfb-run`, `xauth` and `xdotool` available.

```sh
NOGRA_DISPOSABLE_DEBIAN_QA=1 xvfb-run -a python3 -B os/live/test-native-missions.py
```

The check uses the installed owner Unix socket and CLI and opens the GTK windows on a virtual display. A deterministic loopback planner makes the Running, Cancelled and recovery states reproducible. The supervisor performs the disk read, checks the supporting excerpt and persists both results and timeline events. Use the normal local model in a GNOME session to check that planner separately.

## Agent Terminal

Open **NograOS Agent Terminal** from GNOME Activities. With the local llama.cpp
server running on port 8080 under the alias `nogra-local`, ask a question such
as “How much RAM and root disk space are available on this computer?” The
planner selects the resources. Linux reports the measurements. The live image
installs the client; the model and its server must be provisioned separately.
For the tested CPU model and server configuration see the [worker guide](../../workers/local/README.md).

    nogra-agent status
    nogra-agent --model nogra-local --model-port 8080 run "How much free disk space do I have?"
    nogra-agent history

Use `/status` in the launcher or `nogra-agent status` in a shell to check whether the
loopback server lists the configured model alias. This reads model metadata without
running inference or opening mission history. A matching alias returns exit code 0.

The terminal sends the request to the model on IPv4 loopback. Each mission
records the request, outcome, and per-resource byte counts in the owner's
`$XDG_STATE_HOME/nograos/agent-terminal/missions.sqlite3`, defaulting to
`~/.local/state`. In interactive mode, use `/history` for the latest 20 missions
and `/quit` to close the terminal.

To select another local llama.cpp alias or port for the GNOME launcher, set
`NOGRA_AGENT_MODEL` and `NOGRA_AGENT_MODEL_PORT` in the desktop session environment.
The CLI options `--model` and `--model-port` override these values. If the planner
is unavailable, start the local server with the alias and port shown by the
terminal, then enter the request again.

For supervised missions on an installed desktop, save the existing measured GGUF and
loopback endpoint once with `nogra-shell configure-model "$gguf" --port "$model_port"`.
The user service loads this private selection after login. The owner shell's `model-status`
command and the GNOME client can request the same `model.status` RPC when needed.
[Owner configuration and readiness](../../workers/local/README.md#remember-a-local-model-for-the-installed-desktop)

Before building the ISO, run the staged installer preflight with the compiled
intake CLI and the production Mission Control bundle:

    python3 os/live/test-mission-control.py target/debug/nogra-intake apps/mission-control/dist

It runs the installed GNOME terminal command with a closed local port and then
with a test planner on loopback. It checks the disk measurement, private history,
and rejection of stray credentials, databases and symlinks in the release bundle.

To check a provisioned release host as well, add `--check-local-agent-model` to
the same command. This submits one disk-space question to the configured
loopback alias and port and checks the resulting measurement. The preflight
uses temporary owner state for both the fixture and the optional model check.

## Native inference market

From a terminal, run `nogra-market offers` to print the currently available Mainnet inference models as JSON, sorted by price. For example, `nogra-market offers --max-tinybar 10000000` selects models priced at or below 0.1 HBAR. The ceiling applies to the service price. The wallet fee is separate. This command makes one public read. An empty `models` list means there are no matching offers. A failed read prints an error on stderr and exits with status 1. Use the model's quote URL while its price is valid. [Buyer API guide](https://nograos.com/market/inference-api.md)

Open **NograOS Inference Market** from GNOME Applications. It reads the service catalog packaged with the image and offers a link to the installed Agent Terminal. For evidence extraction, enter your question, document, tinybar ceiling and delivery window, then choose **Request price** to send that workload to the HTTPS buyer gateway. A quote shows its order ID and price in tinybar and HBAR. An unsigned 402 confirms capacity for the quoted terms. A 409 leaves the price visible and offers a retry. The pilot performs no payment or model execution. The public Market webpage provides API instructions; the GNOME application submits your request.

The shared buyer client generates the order ID and a fresh per-order bearer. It keeps the session and workload in owner-only files under `$XDG_STATE_HOME/nograos/market-orders` (default `~/.local/state/nograos/market-orders`). **Retry last saved request** reuses the saved workload, ID and credential, including after reopening the application.

Select **text-inference** for an economic mission. It measures the exact prompt on the pinned local Qwen slot and reserves the chosen output budget before local execution. The mission records its route, usage, output digest and external spend. If the local slot is unavailable, the optional supplier quote sends the prompt to the v2 inference gateway only for the current authorized call. This pilot offers unsigned quotes for up to 128 UTF-8 bytes and 32 output tokens. A retry sends the saved prompt again only after confirmation and preserves the original order and bearer. When its quote expires, create a new mission to get a new price.

From a terminal, send the prompt through stdin. Use the mission ID from the first line to recover the result or retry. `--allow-quote` authorizes sharing the prompt for that invocation. Local execution uses the loopback model port selected by `NOGRA_AGENT_MODEL_PORT` (default 8080).

```sh
printf '%s\n' 'Summarize this release in one sentence.' | nogra-market mission --max-output-tokens 24
nogra-market mission --id "$mission_id"
```

The image installs Debian's `nodejs` runtime. The image build compiles the unsigned buyer, read-only HOL search CLI, encrypted Wallet helper and ENS registration preflight from their original sources for Node 20. The HOL, Wallet and ENS bundles are installed beside the private owner socket handler. For an offline builder, prepare both artifact directories with `npm ci`, `npm run build` and `npm run build:native-buyer` in `apps/mission-control`, then pass `dist` and `native-dist` as the second and third arguments to `os/live/build.sh`. For the native Treasury transaction helper, install the locked payments dependencies with `npm ci --prefix packages/payments --ignore-scripts` from the repository root and run `npm --prefix apps/mission-control run build:native-treasury`. The normal image build includes it. A prebuilt directory with just the buyer bundle gives the installed image a read-only Treasury preview. To exercise only the installed market, run `os/live/install-inference-market.sh SOURCE_ROOT TEMP_STAGE NATIVE_BUYER_DIST` and `xvfb-run -a python3 os/live/test-inference-market.py TEMP_STAGE` on Debian with GTK 3 and Node 20 or later. Adding `--live-quote` submits the documented synthetic question once to the public quote pilot.

## Native Wallet and ENS

In GNOME, open **Missions → Wallet → Create local wallet**. Confirm and enter a passphrase twice to create a private encrypted key under `$XDG_STATE_HOME/nograos/wallet` or the default user state directory. The passphrase travels only over the local helper's stdin. Later opens display a public EVM address with the key locked. Account registration, funding, recovery and transaction signing are separate actions. To connect an existing single-key Hedera Mainnet ECDSA account, choose **Missions → Wallet → Connect Hedera account** and enter its numeric account ID, 64-digit hexadecimal key, and a new local passphrase in the native dialog. **Restore encrypted wallet** imports a NograOS encrypted backup. The installed helper checks the derived public key against Hedera Mirror before storing it. The attached account reopens locked and its encrypted file is separate from the local EVM key. In **Treasury**, enter a HBAR ceiling and preview the decision for the attached account. An eligible swap opens an owner confirmation with the principal, fee cap, minimum output and recipient. Enter the displayed phrase and the local wallet passphrase to allow one re-quoted and simulated SaucerSwap transaction within those terms. After submission, **Check saved receipt** checks the same transaction against Hedera Mirror and shows its HashScan link when available.

Run `python3 -B -m unittest discover -s os/live -p test_wallet_view.py` after building the helper to verify the local bridge with disposable state and synthetic inputs.

In **Missions → Identity**, choose **Check a new .eth name**. Enter a public recipient address or use the locked local Wallet's public address. The preflight reads current Ethereum Mainnet availability and the registration price at a pinned block. It prepares no registration transaction. Ownership, commit, reveal and live registration require separate evidence and owner action.

## Record the installed GNOME acceptance check

This captures the offline desktop acceptance mission. The product demo requires a separate recording of the economic mission.

Use a new offline QA VM installed from the exact accepted ISO. Boot its test disk after removing the installer ISO. Keep QEMU's display and monitor local and use `-nic none`. Use a fresh GNOME test account and synthetic inputs during capture. Set the display to at least 1280×800 so the graph, permissions and timeline fit. Retain the build provenance, ISO checksum and installed-disk acceptance privately.

Add these arguments to the installed guest's QEMU invocation. The host paths should be in a private directory. The read-only share should contain only `test-native-missions.py` from the QA checkout.

```sh
-qmp "unix:$QA_DIR/monitor.sock,server=on,wait=off" \
-device virtio-serial-pci \
-chardev "file,id=nogra-capture,path=$QA_DIR/native-witness.jsonl" \
-device "virtserialport,chardev=nogra-capture,name=org.nograos.qa.capture" \
-virtfs "local,path=$QA_TOOLS,mount_tag=nogra-qa,security_model=none,readonly=on"
```

Generate a fresh 24-character hexadecimal capture nonce with `openssl rand -hex 12`. Run the following on the host after guest boot, with the full accepted source commit and SHA-256 from the exact ISO build. Wait for the recorder's ready message.

```sh
python3 -B os/live/record-native-demo.py "$ISO" "$QA_DIR/native-capture" \
  --qmp "$QA_DIR/monitor.sock" --witness "$QA_DIR/native-witness.jsonl" \
  --source "$ISO_SOURCE" --sha256 "$ISO_SHA256" --version "$ISO_VERSION" --nonce "$CAPTURE_NONCE"
```

In the disposable GNOME session, use its guest administrator to mount `nogra-qa` read-only under `/mnt/nogra-qa` (`mount -t 9p -o ro,trans=virtio nogra-qa /mnt/nogra-qa`). Give the QA user write access to this run's dedicated virtio capture device with `chown "$QA_UID" "$(readlink -f /dev/virtio-ports/org.nograos.qa.capture)"` from an authorized guest shell, with `QA_UID` set to the QA user's numeric UID. Then run the probe from a GNOME terminal **as the QA user** on the active display, with the same nonce as the host. The fixture runs on guest loopback and exercises the real installed Shell, supervisor, GTK graph, stored results and timeline.

```sh
NOGRA_DISPOSABLE_DEBIAN_QA=1 NOGRA_NATIVE_DEMO_NONCE="$CAPTURE_NONCE" \
  python3 -B /mnt/nogra-qa/test-native-missions.py
```

Check for the `acceptance` marker and inspect both screenshots for the expected mission ID, statuses and guest display boundaries. The host tool makes `nativeDemoCapture.json` only after receiving both screenshots and the final acceptance marker. Its own output records the accepted ISO checksum, git source, mission ID and each PNG checksum. Follow [the recording attachment steps](../../deploy/web/README.md#native-gnome-demo-recording) after review.

# Leader Treasury observer

The collector reads public Mainnet account data, SaucerSwap V1/V2, Bonzo and market-event sources. A trusted publisher delivers the observation JSON to the physical Leader over authenticated SSH. The user service runs the Treasury decision locally against the repository's example policy and a 1.5 USDC working-capital target for simulation. It has no signer, transaction builder, or network socket for Mainnet submission. The independent evidence verifier supports current reviews and recorded decisions.

Build the entry point with the locked payments dependencies and esbuild from Mission Control.

```sh
apps/mission-control/node_modules/.bin/esbuild packages/payments/leader-treasury-observer.ts --bundle --platform=node --format=esm --main-fields=module,main --target=node20 --define:import.meta.main=false --outfile=leader-observer.mjs
```

Install the bundle as `~/.local/share/nograos/defi-observer/leader-observer.mjs`, make the parent and its `state` directory owner-only, and install these three units in the Leader user's `~/.config/systemd/user`. Set the public account in `~/.config/nograos/treasury-observer.env` as `NOGRA_TREASURY_ACCOUNT=0.0.ACCOUNT`. Enable the path and timer units with `systemctl --user enable --now nogra-treasury-observer.path nogra-treasury-observer.timer` after reloading the user manager.

A publisher with access to the official Mainnet Mirror runs `node leader-observer.mjs collect 0.0.ACCOUNT` and atomically renames the completed private SSH upload to `~/.local/share/nograos/defi-observer/input.json`. Treat the publisher and its SSH account as trusted. Its self-computed digest protects against corruption. The timestamp and network checks reject stale inputs. Persist or schedule this publisher separately if ongoing live decisions are required. The timer marks unavailable reviews on expiry. Clients must also check the review's expiry at time of use.

`state/last-verified.json` contains the last evaluated decision and an unsigned wallet-readable review. `state/status.json` gives current availability. An unsigned review includes the exact proposed bounds for a proposal and null transaction bytes and signature. A hold has no proposed transaction. No executable wallet action is created.

For independent verification save the `evidence` member from the last verified result to a JSON file. Run `node packages/payments/verify-leader-treasury.mjs evidence.json 0.0.ACCOUNT` for current observations. For an archived decision, independently retrieve the named block from the official Mainnet Mirror and add `--recorded-block block.json`. The latter verifies its number, hash and consensus end timestamp. The independently obtained block alone does not establish account data, external news or a trade.

## Mac publisher

For the optional 15-second macOS schedule, install `publish.py`, the bundle and the standalone verifier in an owner-only project directory. Register a user LaunchAgent with `RunAtLoad`, `StartInterval=15` and the program arguments `/usr/bin/python3 PUBLISH_SCRIPT ABSOLUTE_NODE ACCOUNT LAN_SOURCE_IP PINNED_HOST_KEY_ALIAS USER@LEADER`. Pre-enroll the expected SSH host key through a trusted channel. The publisher uses strict host verification and disables forwarding. The job starts a new collection when a verified quote has at most 15 seconds left. The existing lock prevents overlapping collections. Consecutive failures back off for 15, 30, 60 and then 120 seconds. Verified market-event context may be reused for fewer than five minutes, with its original scan timestamp. Block, account and venue quotes are always read again. An expired or invalid context triggers a new event scan. The physical consumer and verifier retain the quote policy expiry. Failed reads, network delays and long scans can still leave gaps. `history.json` retains twelve outcomes. If the Mac sleeps or its authenticated network session ends, the physical review expires.

To stop the Mac publisher, run `launchctl bootout gui/$(id -u)/com.nograos.treasury-publisher` and move its plist out of `~/Library/LaunchAgents` before the next login. To stop the physical reviewer, run `systemctl --user disable --now nogra-treasury-observer.path nogra-treasury-observer.timer`. The saved evidence remains available for an archived audit.

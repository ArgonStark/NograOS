# Public Mission Control demo

Build the frontend with the commands below. Publish the contents of `dist/` under `/srv/nograos/current` and load the site in the [Caddyfile](Caddyfile). The web root contains static frontend assets and the public demo contract files.

    cd apps/mission-control
    npm ci
    npm run build

The optional [read-only Wallet view](../../apps/mission-control/README.md#public-wallet) uses two public build settings. Set `VITE_WALLET_NETWORK=hedera:mainnet` and `VITE_WALLET_ACCOUNT_ID` to the owner's confirmed numeric account ID before building to enable balance reads.

Clients can follow the `rel="service-desc"` link on the built homepage to `/contracts/services.json`. It lists the evidence-extraction quote pilot, local CSV conversion and local text inference, with sample inputs for each. Public invocation and purchase are disabled for all three entries. Text-inference quotes require the [separate opt-in](inference-quote-rollout.md). CSV summary uses its own [local worker manifest](../../contracts/csv-summary.service.json). The extraction profile at `/contracts/service-profile/profile.json` links to the order example and contract. Each build copies only the catalog, profiles, contract and examples listed in the [public file manifest](../../runtime/public-contract-files.json). The local Mission Control runtime serves the same files.

After building, run `python3 deploy/web/test_public_contracts.py` from the repository root to verify the files over local HTTP.

## ISO downloads

Stage each verified ISO and its `.iso.sha256` file as regular files under `/srv/nograos/downloads`.
Use the immutable basename `NograOS-RC<version>-<short-source-sha>-amd64.iso` and keep private
staging files outside this directory. Import [release-downloads.caddy](release-downloads.caddy)
inside the site's existing Caddy block, validate the configuration and reload Caddy. Existing
buyer and Agent Card routes use their existing services.

Before enabling the link in `releaseStatus.ts`, verify the origin file with `sha256sum`, check
the public `HEAD` length and checksum file, and require `206 Partial Content` for
`Range: bytes=0-63`. The returned bytes must match the verified ISO. Keep the public checksum
file and the site link on the same release basename.

In `releaseStatus.ts`, the download, verified boot report and screenshot each carry their own
release label. Keep the existing download active while the next file is staged. Change the
screenshot label only when the image file is replaced with evidence from that release.

For a staging comparison, start the A2A directory on loopback with `node packages/a2a-service-directory/server.mjs --port 18771`. From the repository root, compare its reply with the built web catalog and exercise the buyer quote opt-in in disposable SQLite.

```sh
node packages/a2a-service-directory/smoke.mjs http://127.0.0.1:18771 apps/mission-control/dist/contracts/services.json
python3 -B deploy/web/smoke-inference-quotes.py -v
```

The production hostname is `nograos.com`. Caddy obtains and renews its certificate and redirects HTTP to HTTPS. For local testing, set `NOGRA_SITE=http://127.0.0.1:8080` and `NOGRA_WEB_ROOT` to the absolute path of the frontend build before running Caddy.

`GET /healthz` reports the status of the web demo. The public order API returns HTTP 503 until the public runtime is deployed. The built-in samples work offline after the page loads.

## Read-only A2A directory

The Agent Card is published at `/.well-known/agent-card.json`. Caddy serves the same card at
`/.well-known/agent.json`, the discovery path advertised by HOL. Its JSON-RPC endpoint at
`/a2a/v1` supports the catalog query. Caddy forwards these exact paths to a separate
process on `127.0.0.1:8767`. The process reads the catalog bundled with its release.
The card can be cached for 60 seconds with ETag revalidation. RPC replies are marked
`no-store`. The frontend release and the directory release can be updated independently.

Use a Linux service host with systemd and Node 24 LTS. Make an official Node distribution
available at `/opt/nogra-a2a/node`; verify its archive against the official Node release
checksum before extracting it. Build an immutable release from the reviewed commit:

```sh
sha=$(git rev-parse HEAD)
base=/opt/nogra-a2a
release="$base/releases/$sha"
install -d -m 755 "$base/releases"
mkdir -m 755 "$release"
git archive "$sha" contracts/services.json packages/a2a-service-directory deploy/web |
    tar -x -C "$release"
export PATH="$base/node/bin:$PATH"
(cd "$release/packages/a2a-service-directory" && npm ci --omit=dev --ignore-scripts && npm test)
```

Record the previous `current` symlink target before upgrading. Switch releases with
`ln -s "$release" "$base/next" && mv -Tf "$base/next" "$base/current"`. Install
`deploy/web/nogra-a2a-directory.service` in `/etc/systemd/system`, run
`systemctl daemon-reload` and `systemctl enable --now nogra-a2a-directory`. Restart
the unit after updating an existing target. Check the Agent Card with
`curl --fail http://127.0.0.1:8767/.well-known/agent-card.json` before exposing the routes.

Back up the active Caddyfile, add the exact HOL rewrite and directory handler from this repository's Caddyfile
and keep the site's other handlers. Run `caddy validate --config /etc/caddy/Caddyfile`
before `systemctl reload caddy`. From an external client with the directory package
installed, run `npm run smoke -- https://nograos.com`. It checks the exact catalog
rows, rejects a purchase instruction, and checks the card's ETag. Confirm that `/healthz`
still answers 200 and `/api` still answers 503.

Run `node deploy/web/check-agent-cards.mjs https://nograos.com` to check only public
metadata. It compares both response bodies and checks that the legacy path accepts
the canonical ETag for conditional GET.

To roll back the route change, restore the saved Caddyfile, validate it and reload Caddy.
To roll back an upgrade, restore the previous directory release symlink and restart the
unit. On a first installation with the routes rolled back, disable and stop only the
`nogra-a2a-directory` unit.

The [buyer gateway rollout](buyer-gateway.md) describes the separately enabled buyer pilot, public routes, durable quota and rollback.

## Native GNOME demo recording

`?view=desktop` opens the economic mission tour. The desktop walkthrough is linked from the tour and offers a separate GNOME check when a matching recording is available. After the [native recording check](../../os/live/README.md#record-the-installed-gnome-demo), inspect both checkpoints and verify their SHA-256 against the generated manifest. Copy the two named PNGs into `apps/mission-control/src/media/native-demo/` and copy the generated manifest over `apps/mission-control/src/nativeDemoCapture.json`. Commit the PNG pair and manifest together. Include only screenshots of the disposable GNOME guest and keep the raw serial and local build paths private.

The web build checks both PNG hashes against the manifest. Before publishing, verify that the recording and download configuration refer to the same release, source commit, and ISO checksum. The walkthrough hides the GNOME check when the recording and download differ. Build the web app, open `?view=desktop`, choose **Open desktop walkthrough**, then choose **View installed GNOME check** and verify that both checkpoints load. Check the source link, ISO SHA-256, local test planner disclosure and keyboard access. Open the interactive walkthrough from the recording and return with **View installed GNOME check**. The download listing and boot report have independent release evidence.

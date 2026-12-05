# Dedicated inference quote pilot

The buyer gateway routes new v2 orders to a private inference lane. The Acer runs one pinned Qwen3.5 2B slot on `127.0.0.1:18082`. A dedicated SSH forward connects its sampler to the queue host's `127.0.0.1:18876` worker listener. The queue host's v2 intake listens on `127.0.0.1:18877`; it shares the inference database with the worker listener. Extraction keeps its current model, queues, credentials and service arguments. A single buyer ledger preserves existing bearer and lane bindings across gateway restarts.

## Stage the release

1. Build the reviewed revision with `cargo build --locked --release -p nogra-intake`. Install the source tree and release binary in `bin/nogra-intake` under an immutable release directory on the queue host. Point `/opt/nogra-inference/current` there. Confirm Python's SQLite supports `unixepoch('subsec')`. Verify the named loopback ports are unused. Record the current web/A2A release targets, gateway executable and environment, v1 buyer quote/result baseline and available space in the persistent buyer ledger. The gateway's persisted quota is shared by the two lanes. Verify headroom before advertising and monitor 429/503 responses by route.
2. Create a system account and group named `nogra-inference` with no interactive login. Install `nogra-inference-channel.service` and `nogra-inference-intake.service` in `/etc/systemd/system/`. The units create a fresh state directory and database. Keep their root-owned environment files under `/etc/nogra-inference/` with mode 0600. Set `NOGRA_WORKER_TOKEN` in `channel.env`; set `NOGRA_INTAKE_TOKEN` in `intake.env`. Use distinct generated alphanumeric secrets of at least 32 characters and keep both independent of extraction. Use only the dedicated intake credential for the gateway's new variable.
3. On the Acer, confirm at least 4 GiB available memory before loading the additional model. Keep the existing 8080 process and its units intact. Install the three remaining `.service` files under the worker operator's `~/.config/systemd/user/`. Create the files listed below in `~/.config/nogra-inference/` with mode 0600. Check the exact build, model hash and profile from the [Acer benchmark](../../../workers/local/benchmarks/text-inference-acer.json). The checksum manifest must use the absolute path configured as `NOGRA_INFERENCE_GGUF`.

| File | Values |
| --- | --- |
| `model.env` | Absolute paths `NOGRA_INFERENCE_LLAMA_SERVER`, `NOGRA_INFERENCE_GGUF`, `NOGRA_INFERENCE_GGUF_CHECKSUM` and a pinned GGUF SHA-256 manifest at the latter path. |
| `sampler.env` | `NOGRA_INFERENCE_RELEASE` points to the immutable source tree on the Acer. `NOGRA_WORKER_TOKEN` matches the channel credential. |
| `tunnel.env` | `NOGRA_INFERENCE_SSH_HOST` is the dedicated queue-host alias from `ssh.conf`. |
| `ssh.conf` | Dedicated identity, queue-host public key pinned in `UserKnownHostsFile`, `IdentitiesOnly yes` and `ControlMaster no`. |

Use a dedicated forwarding-only SSH account with `AllowTcpForwarding local`, `PermitOpen 127.0.0.1:18876`, `PermitTTY no` and `AllowAgentForwarding no` in its `sshd` match block. For the dedicated key, use `restrict,port-forwarding,permitopen="127.0.0.1:18876",command="/bin/false"`. The server-side local-only setting also blocks reverse forwards. Keep all three listeners on loopback. `systemd-analyze verify` should pass for the staged units before loading them. Start the server-side intake, which requires the channel, and then the Acer sampler, which requires its own model and tunnel.

```sh
sudo systemctl daemon-reload
sudo systemctl start nogra-inference-intake.service
```

```sh
systemctl --user daemon-reload
systemctl --user start nogra-inference-sampler.service
```

Stage the lane-aware gateway from the same revision. Preserve its buyer ledger and original primary intake and checkout settings. Use `NOGRA_BUYER_INFERENCE_INTAKE_PORT=18877` and `NOGRA_BUYER_INFERENCE_INTAKE_TOKEN` with the dedicated intake secret. Set `NOGRA_BUYER_INFERENCE_AVAILABILITY=1` to expose the sanitized observation after staging passes. Keep checkout at `challenge` in staging. Production rollout requires separate owner approval. Do not copy the disposable probe's fixture bindings to production.

## Rehearse on loopback and cut over

With the isolated model reachable on a loopback port, run:

```sh
cargo build --locked --release -p nogra-intake
python3 -B deploy/web/inference-pilot/probe.py --model-port 18082
```

The probe requires the pinned profile, starts disposable buyer gateway, intake and worker processes on separate loopback ports, and generates fresh independent credentials and databases. It sends low and maximum output-cap requests through the same single sampler. A private benchmark occupies the model slot and verifies the live status withdraws and recovers. The probe stops the sampler, waits for expiry and retries both quotes with their original capabilities. Expect identical terms, 503 for v2 payment, and 404 for both readers while no delivery exists. With a remote Acer, use a strict-host-key local forward from the probe host to the isolated Acer model and pass the forward's local port. Use a distinct idle QA model instance for production regression testing.

From the actual staged gateway, use a fresh saved buyer session for the public contract example. Check `GET /api/inference/availability` reports `recent` only with a fresh heartbeat, confirm a quote terms-preserving transition from `unavailable` to `available`, and confirm both signed-fixture and unsigned v2 payment return 503. Recheck a known v1 result using its original reader and with a different reader (404), plus private worker-path rejection. Confirm the stopped sampler's heartbeat expires within 15 seconds and the v2 route returns `unavailable` at its original quote terms. Resume the sampler and verify readiness again. Validate Caddy config and the [paired opt-in Web/A2A catalog](../inference-quote-rollout.md#accept-the-web-and-a2a-catalog-pair) with the pinned release. Use the dedicated renderer flag in place of `--text-inference-quotes`:

```sh
node deploy/web/render-service-catalog.mjs --dedicated-inference-pilot > "$catalog_dir/opt-in.json"
PYTHONDONTWRITEBYTECODE=1 python3 -B deploy/web/rehearse-inference-catalog.py --dedicated-inference-pilot
```

Install the exact rendered bytes on the staged web and A2A releases after the gateway checks pass. The renderer and Rust intake read the same [quote policy](../../../contracts/text-inference-pilot.json). The dedicated profile advertises 128 UTF-8 prompt bytes, 1–32 requested output tokens, 60–120 seconds for the delivery window and a fixed 15,000 tinybar estimate. Keep public purchase and public invocation false. Use the existing buyer route and log filter, keeping the inference listener and worker channel private. Submit production activation after the owner reviews these stage records.

## Back out while keeping reader access

1. Stop `nogra-inference-sampler` on the Acer and wait through its last offer. Verify the heartbeat expires and the same v2 quote reads `unavailable` at its original price. Stop its separate model and tunnel once no staged verification requires them. The v1 services continue running.
2. Restore the exact previous web/A2A releases as a pair and recheck catalog bytes and SDK reply. Remove `NOGRA_BUYER_INFERENCE_AVAILABILITY` and restart the gateway to withdraw the informational route. Keep the inference intake lane and its credential so the original buyer capabilities still resolve to their stored lane. The buyer gateway persists bindings and the private SQLite databases preserve original terms and any delivery history. Once no delivery or recoverable session depends on the lane, remove its gateway variables and stop the v2 intake/channel. Never repoint an existing v2 binding to the v1 database.
3. Verify the v1 baseline with the original bearer and a wrong bearer. Keep the release pointers, credentials under mode 0600 and datastores available until the rollback checks pass. Roll back changes to the site, buyer gateway and the separate unit group independently.

## Measured capacity and quote economics

The isolated Acer used one CPU thread, one model slot and context 4,096. Two buyers requested caps of 1 and 32 tokens together. One sampler measured their 20-token prompts in 1.542 seconds and published a renewable 15-second observation. Both quote responses observed the same single slot. The busy model withdrew its status, returned to `recent` when it recovered and became `unavailable` again when the sampler stopped. On the final probe, generation took 3.042 seconds for 32 output tokens and 24.066 seconds for the private 256-token load case. Peak RSS was 2,017,716 KiB. Both original quotes kept their price and deadline, signed and unsigned v2 payment returned 503, and the Acer's pre-existing service PIDs matched before and after the probe.

The first baseline stage used the legacy estimate of 5,400 tinybar. The 256-token generation took 23.414 seconds against that model's 11-second estimate, so the dedicated pilot limits new public quotes to the measured 32-token range. It allocates 12 estimated seconds, 12,500 tinybar estimated cost and a 15,000 tinybar quote. The 2,500 tinybar difference is an estimate. Before setting a payable price, measure actual wall power and tariffs, count model run and reserved-slot time, and add gateway, networking and settlement fees. For an energy sample, compute kWh as measured incremental watts × active seconds ÷ 3,600,000. Include provisioned idle cost or allocated hosting cost in the full unit cost. Treat any expansion of the input or output caps as a new measured profile. No payment or delivered order occurred in the isolated quote probe.

A future one-order HBAR settlement should reuse the existing verified `exact` Hedera path with an explicit order whitelist and acquisition of the dedicated lane's reservation before a challenge. Pin exact recipient, payer, amount, asset, deadline, request bytes, profile, buyer capability, and allow exactly one associated transaction. Enqueue only after confirmed settlement and preserve the original reader through the existing private result path. Reconcile the canonical chain receipt and final output hash before logging revenue. Keep this route disabled until the separate v2 settlement flow passes restart, lost-response, wrong-reader and double-payment gates. See [market readiness](../market-operator-readiness.md) and [the v2 contract](../../../contracts/text-inference-v2.md).

# Stage the fixed public demo on the queue host and Acer

Use the reviewed source archive and SHA-256 manifest. The same full 40-character source revision goes into both units. These services install a separate demo queue, authenticated worker lane and measured model slot. They use ports `18890` for the queue on both hosts and `18084` for a dedicated model on Acer. Keep the existing buyer, inference, extraction and wallet services running with their existing configuration.

## Prepare the release and SSH lane

Build the distributable from a clean commit. It contains tracked source and operator templates.

```sh
revision=$(git rev-parse HEAD)
bundle="nogra-public-demo-$revision.tar.gz"
git archive --format=tar --prefix=nogra-public-demo/ "$revision" \
  runtime/public_physical_demo.py runtime/private_demo_store.py runtime/test_public_physical_demo.py \
  workers/local deploy/web/physical-demo deploy/web/physical-demo.md deploy/web/physical-demo-routes.caddy \
  | gzip -n > "$bundle"
sha256sum "$bundle" > "$bundle.sha256"
```

On both hosts, verify the SHA-256 before extraction and confirm the selected local ports are unused. Install the reviewed tree into a new immutable release at `/opt/nogra-public-demo/releases/$revision/nogra-public-demo` on the queue host, and `$HOME/.local/share/nogra-public-demo/releases/$revision/nogra-public-demo` on the worker. Point the corresponding `current` symlinks to those trees. The queue service uses a dynamic account and creates its private state directory. Set the env files below before starting the units.

Use a new unprivileged SSH account `nogra-demo-tunnel` on the queue host with no interactive jobs. The restricted authorization key and `sshd.conf.example` limit it to a local forward to `127.0.0.1:18890`. Install a fresh worker-owned key generated for this connection, using a local SSH agent or owner-only file accepted by the user unit. Add its public key only to the new account's `authorized_keys` with the prefix `restrict,port-forwarding,permitopen="127.0.0.1:18890",command="/bin/false"`. The deployed host-key file must use the existing separately verified host key, not an unverified key from a new connection. Inspect the active `sshd` Include location before installing the Match block. Run `sshd -t` and `sshd -T -C user=nogra-demo-tunnel,host=$worker_host,addr=$worker_source` to verify effective settings before reload. Keep the operator's current SSH session open, then confirm ordinary owner SSH still works in another session. The new tunnel account must support pubkey login for `ssh -NT`; a policy that disables its key authentication also disables the task. Configure the `ssh.conf.example` host under `~/.config/nogra-public-demo/ssh.conf` on the Acer and pin the known-host entry to the actual alias target.

| Host | Private mode-0600 file | Required values |
| --- | --- | --- |
| Queue | `/etc/nogra-public-demo/queue.env` | `NOGRA_PUBLIC_DEMO_REVISION` for the reviewed full SHA, `NOGRA_PUBLIC_DEMO_ORIGIN=https://nograos.com`, `NOGRA_PUBLIC_DEMO_WORKER_TOKEN` with a fresh 32-byte random hexadecimal value. |
| Acer | `~/.config/nogra-public-demo/worker.env` | Matching `NOGRA_PUBLIC_DEMO_REVISION` and `NOGRA_PUBLIC_DEMO_WORKER_TOKEN` only. |
| Acer | `~/.config/nogra-public-demo/tunnel.env` | `NOGRA_PUBLIC_DEMO_SSH_HOST=nogra-demo-queue` matching the pinned SSH alias. |
| Acer | `~/.config/nogra-public-demo/model.env` | Absolute paths `NOGRA_PUBLIC_DEMO_LLAMA_SERVER`, `NOGRA_AGENT_GGUF`, and `NOGRA_PUBLIC_DEMO_GGUF_CHECKSUM` from the measured existing Qwen model. The checksum manifest must refer to the same absolute GGUF path. |

Generate the capability once via an owner-controlled secret tool. Install it privately on the two hosts without logging, command arguments, or reusing an existing worker credential. The demo has no wallet or third-party API credentials. Verify the Acer has at least 4 GiB available memory before loading the additional model. Its single slot uses the existing immutable weights and separately limited memory and CPU. Ensure the worker runner's cgroup has adequate measured headroom because its context checks include the caller's cgroup. Start just the queue and worker, leaving the Caddy snippet disabled.

```sh
sudo install -m 0644 /opt/nogra-public-demo/current/deploy/web/physical-demo/nogra-public-demo-queue.service /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/nogra-public-demo-queue.service
sudo systemctl daemon-reload
sudo systemctl start nogra-public-demo-queue.service
```

```sh
install -d -m 0700 ~/.config/systemd/user
install -m 0644 ~/.local/share/nogra-public-demo/current/deploy/web/physical-demo/nogra-public-demo-{model,tunnel,worker}.service ~/.config/systemd/user/
systemd-analyze --user verify ~/.config/systemd/user/nogra-public-demo-{model,tunnel,worker}.service
systemctl --user daemon-reload
systemctl --user start nogra-public-demo-worker.service
```

The SSH session starts from Acer toward the queue. Ensure the deployed listener is IPv4 loopback on both machines. `ss -ltn` and each unit's `is-active` state confirm the listener and clean start. The user unit is sustained only while that account's user manager is running. Use the already approved persistent user manager if required. The model check runs only locally. Save sanitized systemd state and process evidence that identifies this as the reviewed physical Acer.

## Reconcile a staged result before exposing the route

On the queue host, run the focused tests and then run the sanitized end-to-end probe against loopback with the real worker. The probe checks the strict request boundary, rate limit, anonymous result denial, local model usage, worker revision, independent Guard decision, integrity digest and zero spend. It prints no tokens. Sequential cases take at least four minutes because it preserves the real global admission cooldown.

```sh
cd /opt/nogra-public-demo/current
PYTHONPATH=runtime python3 -B -m unittest -v test_public_physical_demo
for offer in mesh bargain premium; do
  python3 -B deploy/web/physical-demo/probe.py --revision "$revision" --offer "$offer" --wait 150 || exit 1
done
```

For reconciliation expect `allow_preview` at 160,000,000 tinybar, `deny` for the unapproved destination at 180,000,000 tinybar and `deny` for the over-budget 490,000,000 tinybar offer. A differing model recommendation is visible and cannot override Guard. Check the original inference quote and buyer routes against their baseline. Replay a previous result capability after one queue restart using a locally retained test token or use the included persisted-state unit test. Stop the worker and confirm readiness becomes unavailable within 20 seconds, then restart it before exposing the route.

Copy only `physical-demo-routes.caddy` from the reviewed release. Import it inside the existing site block before the generic `/api` fallback and preserve the current buyer imports. Validate the complete composed Caddyfile, which is the deployed configuration. Inspect `/internal/demo/poll` and `/internal/demo/complete` from the public origin for 404. After enabling and deploying the corresponding frontend, repeat a public probe with `--base https://nograos.com`. The live client opens from the Guard decision step of the Economic Tour. Account for the cooldown when testing concurrently from the browser. Confirm `https://nograos.com/healthz`, `/api/demo/status`, the buyer quote, and the original inference health are as expected.

Rollback removes that one Caddy import and reloads the validated previous Caddy configuration. Stop `nogra-public-demo-worker.service`, its associated dedicated model/tunnel units and `nogra-public-demo-queue.service`. Revoke the new forwarding key and restore the previous frontend if needed. Leave existing private market and inference units untouched.

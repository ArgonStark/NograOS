# Text-inference quote-only rollout

The pilot adds version 2 inference quotes to the existing buyer gateway. Intake sets the price and original deadline. A private worker measures the submitted prompt and advertises short-lived capacity. An `available` response is an observation of the slot at lookup time. The v2 payment endpoint returns HTTP 503 throughout this rollout.

## Run the offline smoke

Run from the repository root with Node 24, Python and the locked Rust dependencies cached. The smoke creates a disposable SQLite directory and ephemeral loopback listeners. It uses a synthetic llama.cpp response, fixture credentials and a saved v1 result. The real Rust intake, buyer gateway, worker command and HTTP handlers run end to end.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B deploy/web/smoke-inference-quotes.py -v
```

The smoke starts with v1-only intake, enables inference quotes and submits a fresh order based on the [32-token example](../../contracts/examples/text-inference-quote.json). With the default price floor, it verifies `amount_atomic: "5400"` and reports the original `deadline_unix_s`. The output shows `available` with its expiry and then `unavailable` after the real worker heartbeat expires. It verifies the heartbeat expires while the sizing proof is still fresh. Allow about 20 seconds for this part once the Rust build is cached.

The smoke verifies that the buyer gateway rejects worker paths and the private result-binding route. Both unsigned v2 checkout and a v2 request with a fixture signature header return 503 before reaching checkout. The same v1 quote and authorized result load during the opt-in and after rollback. A different bearer receives 404 for the result. The fixture never contacts a payment provider.

## Stage the opt-in

1. Select the reviewed release that includes the v2 Rust intake, private worker and buyer gateway. Run the offline smoke on that release. Record the current release pointers, service arguments and environment-file locations on the intake host, queue host and worker. Retain the admissions database and buyer ledger across service restarts.
2. Keep the existing buyer routes and log filter in place. Validate the existing Caddy configuration and check that its buyer routes point only to the loopback buyer gateway. Keep the intake listener, worker listener and model on loopback. The enrolled worker reaches the queue through its private outbound tunnel. Confirm requests to `/worker/capacity`, `/worker/inference/quote/claim` and `/api/orders/ORDER_ID/result-binding` through the public host fail without exposing worker or buyer data.
3. Keep the gateway in `NOGRA_BUYER_CHECKOUT=challenge`. Keep `--buyer-results`, the existing v1 sizing option and price floor on intake, and add `--text-inference` to the private intake listener. On the worker listener use `--text-inference` with the existing `--capacity-profile-sha256` pin and a `--capacity-window-seconds` of at least 60 for the sample. Preserve the existing v1 recipient and other worker settings where configured. A standalone quote-only listener needs no recipient.
4. On the enrolled worker, use the existing private queue credential and local tunnel port. Use one capacity publisher for the shared slot. A long-running extraction `work-loop` holds a model lock on its port, so an inference quote sampler on that same port needs an explicitly scheduled handoff. Verify the v1 workflow on staging before switching a shared worker. If the starting configuration uses manual capacity, first validate the rollout in an isolated database. Renewable enrollment persists in SQLite and an empty heartbeat table fails closed.

```sh
python3 runtime/worker_channel.py --port "$LOCAL_QUEUE_PORT" check-inference-quotes \
  --model-port "$MODEL_PORT" --watch
```

## Verify the staged buyer path

Use the [buyer CLI](../../packages/payments/README.md#quote-a-text-inference-order) with the staging HTTPS origin. From the repository root, prepare a fresh order and a private session directory. Rerun only the last line to reuse the same input bytes, origin and session file.

```sh
session_dir=$(mktemp -d)
node --input-type=module -e '
  import { randomBytes } from "node:crypto";
  import { readFileSync } from "node:fs";
  const order = JSON.parse(readFileSync("contracts/examples/text-inference-quote.json"));
  order.order_id = "rollout-" + randomBytes(16).toString("hex");
  console.log(JSON.stringify(order));
' > "$session_dir/order.json"
node packages/payments/market-buyer.ts inquire "$STAGING_BUYER_ORIGIN" "$session_dir/order.json" "$session_dir/session.json"
```

1. Submit the sample. Record the price, deadline and capacity state. A configured price floor can raise the price above the sample's default. Check the original ceiling against that price before continuing.
2. Once the worker has measured the request, repeat it. Expect `available` and a future `valid_until_unix_s`. Stop the quote sampler and repeat after that offer expires, within the original quote deadline. Expect `unavailable` and the same price and deadline. Avoid extra polling within the reader's three-quote-per-minute window.
3. Confirm an empty v2 payment request returns 503 in the staging gateway. Use the offline smoke to check rejection of a fixture signature. Replay an existing v1 quote with its original capability and verify retrieval of a staged v1 result with the correct bearer and 404 with another bearer. Confirm any v1 unsigned challenge that was available at baseline behaves as expected after worker handoff.

## Restore the previous configuration

Stop the inference quote sampler and wait through its last offer, up to 15 seconds. Restore the saved intake and worker arguments and release pointers, and restart the previous v1 worker publisher as applicable. Restore the previous gateway settings if they changed. No Caddy route change is required for this feature.

Keep both SQLite databases, the existing result-reader bindings and any delivery history. Removing the intake opt-in disables v2 requests and v2 result reads until it is restored, so check for any outstanding separately settled v2 deliveries before removing it. Leave v1 buyer results enabled. Verify the v2 quote now rejects, the same v1 quote and result still load with the original capability, and the worker endpoints remain private. Retain the original release and recorded settings until these checks pass.

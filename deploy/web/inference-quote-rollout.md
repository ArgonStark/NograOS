# Text-inference quote-only rollout

The pilot adds version 2 inference quotes to the existing buyer gateway. Intake sets the price and original deadline. A private worker measures the submitted prompt and advertises short-lived capacity. An `available` response is an observation of the slot at lookup time. The v2 payment endpoint returns HTTP 503 throughout this rollout.

## Run the offline smoke

Run from the repository root with Node 24, Python and the locked Rust dependencies cached. The smoke creates a disposable SQLite directory and ephemeral loopback listeners. It uses a synthetic llama.cpp response, fixture credentials and a saved v1 result. The real Rust intake, buyer gateway, worker command and HTTP handlers run end to end.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B deploy/web/smoke-inference-quotes.py -v
```

The smoke starts with v1-only intake, enables inference quotes and submits a fresh order based on the [32-token example](../../contracts/examples/text-inference-quote.json). With the default price floor, it verifies `amount_atomic: "5400"` and reports the original `deadline_unix_s`. The output shows `available` with its expiry and then `unavailable` after the real worker heartbeat expires. It verifies the heartbeat expires while the sizing proof is still fresh. Allow about 20 seconds for this part once the Rust build is cached.

The smoke verifies that the buyer gateway rejects worker paths and the private result-binding route. Both unsigned v2 checkout and a v2 request with a fixture signature header return 503 before reaching checkout. The same v1 quote and authorized result load during the opt-in and after rollback. A different bearer receives 404 for the result. The fixture never contacts a payment provider.

## Rehearse a v2 buyer result

Install the locked dependencies for `packages/a2a-service-directory` and `packages/payments`, then run this from the checkout with Node 24, Python 3.9 or later and the Rust dependencies cached.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_inference_buyer_acceptance.py -v
```

The fixture serves the rendered opt-in catalog on separate web and A2A loopback origins. The buyer fills the advertised JSON request form with a new UTF-8 prompt, retaining the model and output cap, then uses the existing buyer CLI to create a private session. The real Rust intake supplies the price, estimated cost and original deadline. Before the worker heartbeat, the quote reports unavailable and a reservation attempt returns 409. After the worker samples the prompt, the buyer retries with the same session and keeps its original quote. Changing the cap under the same ID returns 409.

The real private worker uses the existing settlement fixture. A pending attempt permits no model call. The fixture marks the same attempt settled in disposable SQLite, then the worker runs one generation and checkpoints one result. Unsigned and signed buyer checkout both return 503 with zero checkout upstream calls. After gateway restart, the original CLI session receives the result and another bearer receives 404. The evidence reports the same order ID, the fixture payment scope, model call count, exact stub-reported usage, measured worker milliseconds, Guard cost estimate and the SHA-256 of the UTF-8 output. The sample quote is 5400 tinybar, its Guard cost estimate is 4500 tinybar, and fixture usage is 9 input and 12 output tokens. Treat the settlement and model response as QA evidence.

The existing executor test stub is patched only for the inference subprocess. Short independent commands such as `node deploy/web/render-service-catalog.mjs` use the ordinary subprocess path.

## Check an advertised v2 profile independently

Use the reviewed opt-in catalog file from [the catalog-pair rehearsal](#accept-the-web-and-a2a-catalog-pair), with the web copies of the advertised sample and v2 result schema in place.

```sh
node packages/a2a-service-directory/inference-preflight.mjs \
  "$STAGING_WEB_ORIGIN" "$STAGING_A2A_ORIGIN" "$REVIEWED_OPT_IN_CATALOG"
```

Use explicit `http://127.0.0.1:PORT` origins. The command checks the web catalog byte-for-byte, the SDK catalog against the same reference, and the staged sample and result schema against the checked-in contracts. A passing `profile_ready` reports the quote-only profile, model, sample token ceiling, per-order bearer contract and result route. It checks publication and contract consistency. Use the buyer rehearsal separately for the worker offer and delivery gates.

The preflight stops if v2 is unadvertised, web and A2A disagree, the sample or result schema changes, or the descriptor advertises purchase, invocation or payment signatures. The default release still renders its original catalog. Stage the reviewed opt-in profile only after the actual runtime and capacity checks for that deployment.

## Check concurrency on two model ports

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B deploy/web/smoke-inference-quotes.py -v ParallelModelSlotSmoke
```

Both cases hold a v1 extraction open with a real worker lease while a v2 sampler measures a prompt on a different loopback model port. The v1 result uses a synthetic paid-delivery link in the disposable SQLite database. With one queue database, the v2 quote keeps its original price and deadline but stays `unavailable` until v1 completes because capacity and worker leases are checked against the shared slot. With separate queue databases, v2 is `available` during the v1 lease and becomes `unavailable` when its heartbeat expires, even while the prompt measurement is fresh. In both cases the original v1 quote and authorized result remain readable, a different buyer receives 404 for the result, and v2 payment returns 503 before checkout.

The worker concurrency smoke uses one loopback gateway in each case. With separate queues it restarts the gateway with the v2 port removed, verifies that the pinned v2 quote returns 503 while the v1 result remains readable, and restores the v2 port to recover the original quote. The gateway integration suite also withholds the response of an offline settled checkout until the buyer times out. After a restart it recovers the same receipt and private v1 result with one mock settlement and one delivery.

## Stage a separate v2 intake

Leave `NOGRA_BUYER_INFERENCE_INTAKE_PORT` unset for the existing shared-intake behavior. In staging, prepare a second `runtime/quote_http.py` listener on a distinct loopback port with `--buyer-results --text-inference`, its own admission and worker database, and the same dedicated intake credential. Point its quote sampler at that database's worker listener and use a separate model port. Set `NOGRA_BUYER_INFERENCE_INTAKE_PORT` to the new intake port and restart the gateway against its existing buyer ledger. Keep checkout in `challenge` mode. The same buyer API paths serve both lanes.

The ledger adds a routing enum beside the bearer digest and approval flag. Upgrading keeps existing rows on their original intake. New v1 orders use the primary intake. New v2 `text-inference` orders use the dedicated intake when configured, or the primary intake when it already accepts v2. Each order's retries and result reads use its saved lane across gateway restarts. An existing order cannot switch type by resubmitting its ID. A different bearer receives the existing quote conflict or result 404. V2 checkout returns 503 in either lane before contacting the checkout service.

Run the one-listener loopback checks with Node 24 and the locked Rust dependencies and payment packages cached.

```sh
node --test runtime/buyer-gateway.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_buyer_gateway.py -v
```

## Stage the opt-in

1. Select the reviewed release that includes the v2 Rust intake, private worker and buyer gateway. Run the offline smoke on that release and verify the [default catalog pair](#accept-the-web-and-a2a-catalog-pair) before enabling text inference. Record the current release pointers, service arguments and environment-file locations on the intake host, queue host and worker. Retain the admissions database and buyer ledger across service restarts.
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

## Trace quote economics to the delivered order

Run the [read-only quote export and contribution preview](../../packages/payments/README.md#preview-the-contribution-of-a-saved-guard-quote) against the order's original intake database while the quote remains actionable. Keep the buyer ceiling and deadline from the saved Guard snapshot. Use a reviewed cost file and record its provenance separately. An `accept` or `reprice` recommendation leaves the stored quote and capacity decision intact.

```sh
node packages/payments/quote-economics-export.ts "$ORDERS_DB" "$ORDER_ID" > "$PRIVATE_DIR/admission.json" &&
  node packages/payments/contribution-quote-preview.ts "$PRIVATE_DIR/admission.json" "$COSTS_JSON"
python3 -B packages/payments/realized-revenue.py "$ORDERS_DB" --evidence "$SALES_EVIDENCE_JSON"
```

For a delivered v1 order, the report matches the exact order ID, settled transaction, receipt and completed result. Independent revenue requires independent buyer and settlement evidence. In the rehearsal, costs are estimates from the sample file and the matching receipt is classified as `fixture`. Its realized gross and net profit are null. The v2 preview can recommend a price while its payment gate remains 503. It contributes no sale.

The operator handoff contains the tested SHA, the catalog hashes, stage results and rollback settings. Keep the private ledger on the intake host and omit buyer text, capabilities and signed payloads from shared evidence. Keep the staging checkout at `challenge` while the owner reviews production credentials, verifier configuration and real settlement evidence. The test-only signed v1 path uses disposable keys and an injected facilitator on loopback.

## Accept the web and A2A catalog pair

Run the disposable acceptance rehearsal from the repository root with Node 24, the locked A2A and payments packages installed, and the locked Rust dependencies cached.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B deploy/web/rehearse-inference-catalog.py
```

For a release candidate, add `--web-dist apps/mission-control/dist` after the [web build](README.md). The rehearsal works on a disposable copy of that build. It verifies the default pair, requires the live-worker and lost-checkout fixtures to pass before staging opt-in, checks the served web bytes and SDK reply, detects a stale reference, and restores and rechecks the default pair. Capture the three stage records and their SHA-256 values with the tested Git SHA. A mismatch or failed buyer gate exits nonzero and blocks promotion.

Use the [web and A2A release layout](README.md) with fresh staging directories and staging origins. Save the pre-rollout catalog bytes with the current release pointers. Set `STAGED_WEB_DIST` and `STAGED_A2A_RELEASE` to the staging directories. In the rehearsal, set `STAGING_WEB_ORIGIN` and `STAGING_A2A_ORIGIN` to the loopback listeners. Stage the default catalog first, after the web build.

```sh
catalog_dir=$(mktemp -d) || exit 1
stage_catalog() {
  install -m 0644 "$1" "$STAGED_WEB_DIST/contracts/services.json" &&
  install -m 0644 "$1" "$STAGED_A2A_RELEASE/contracts/services.json" &&
  cmp "$STAGED_WEB_DIST/contracts/services.json" "$STAGED_A2A_RELEASE/contracts/services.json" &&
  sha256sum "$1"
}
smoke_catalog() {
  curl --fail --silent --show-error --max-time 10 "$STAGING_WEB_ORIGIN/contracts/services.json" \
    --output "$catalog_dir/web.json" &&
  cmp "$1" "$catalog_dir/web.json" &&
  node packages/a2a-service-directory/smoke.mjs "$STAGING_A2A_ORIGIN" "$1"
}
node deploy/web/render-service-catalog.mjs > "$catalog_dir/default.json" &&
  stage_catalog "$catalog_dir/default.json"
```

Start the staged A2A release and run `smoke_catalog "$catalog_dir/default.json"`. The directory reads its catalog at startup, so restart it after each staged copy. The staged buyer gate must pass before advertising v2. Record a successful quote with capacity and expiry evidence, the v2 payment 503, and the v1 replay and authorized result.

```sh
node deploy/web/render-service-catalog.mjs --text-inference-quotes > "$catalog_dir/opt-in.json" &&
  stage_catalog "$catalog_dir/opt-in.json"
```

Restart the staged A2A release, then check the opt-in pair and exercise a stale reference.

```sh
smoke_catalog "$catalog_dir/opt-in.json" &&
  node packages/a2a-service-directory/smoke.mjs "$STAGING_A2A_ORIGIN" "$catalog_dir/default.json"
```

The stale-reference command must exit 1 with `A2A catalog differs from the staged Mission Control catalog`. Record the reviewed Git SHA, both catalog hashes, the served web byte comparison, the SDK results and the exact stale error. Promote the reviewed pair only after these checks pass. Verify the served web bytes and A2A reply again on the promoted pair before opening the buyer pilot.

Monitor status codes and latency by route, along with the sampler's last heartbeat and deadline. Exclude order IDs, request text, headers and result bodies from health records. A v2 payment status other than 503 or a catalog mismatch blocks the opt-in. Distinguish an unavailable v2 capacity observation from a quote transport 503 and a rate limit 429. If a heartbeat stops, confirm the next quote reports `unavailable` at its original price and deadline. Remove the opt-in catalog on a persistent readiness failure and preserve the intake data and buyer ledger for recovery.

## Restore the previous configuration

Restore the previous web and A2A release pointers as a pair and restart the directory. Verify the served catalogs against the saved pre-rollout bytes. For a disposable rehearsal, restore the default catalog with the following commands.

```sh
node deploy/web/render-service-catalog.mjs > "$catalog_dir/rollback.json" &&
  cmp "$catalog_dir/default.json" "$catalog_dir/rollback.json" &&
  stage_catalog "$catalog_dir/rollback.json"
```

Restart the staged directory and repeat `smoke_catalog "$catalog_dir/default.json"`. Confirm matching served bytes and a passing SDK smoke before restoring the v1 runtime configuration.

Stop the inference quote sampler and wait through its last offer, up to 15 seconds. Restore the saved intake and worker arguments and release pointers, and restart the previous v1 worker publisher as applicable. Restore the previous gateway settings if they changed. No Caddy route change is required for this feature.

Keep both SQLite databases, the existing result-reader bindings and any delivery history. Removing the intake opt-in disables v2 requests and v2 result reads until it is restored, so check for any outstanding separately settled v2 deliveries before removing it. Leave v1 buyer results enabled. Verify the v2 quote now rejects, the same v1 quote and result still load with the original capability, and the worker endpoints remain private. Retain the original release and recorded settings until these checks pass.

For a separate v2 intake, preserve its database and keep using a lane-aware gateway while any bound order still needs a result. Removing `NOGRA_BUYER_INFERENCE_INTAKE_PORT` makes authorized quotes and result reads on the dedicated lane return 503 until the port is restored. The saved lane remains pinned. To withdraw capacity while preserving result reads, stop the quote sampler and keep the gateway and dedicated intake connected until existing orders are accounted for.

## Loopback rehearsal record

At `91546f2` with Node 24.1.0, Caddy served the staged catalog bytes and the A2A SDK returned the matching catalog at default, opt-in and rollback. The stale reference failed with the expected catalog mismatch. The gateway smoke quoted 5,400 tinybar, observed `available` and then `unavailable` after the heartbeat expired, returned 503 for v2 payment and preserved the v1 quote and authorized result through rollback.

## Inference Market browser preflight

The Inference Market reads the same-origin `GET /contracts/services.json`. With the default catalog, the local profile and pinned Acer benchmark are visible. With the opt-in catalog, the browser adds a v2 quote form and private result reader. Check that the quote form appears only after staging the opt-in pair above. Use the same price and deadline across refreshes, and remove the sampler to observe capacity expiry. The browser has no payment action. It keeps the original per-order bearer in memory through retries and filter changes. Use the [buyer CLI](../../packages/payments/README.md#quote-a-text-inference-order) when recovery must survive closing the tab.

The Acer measurement recorded 306 ms, with 19 prompt tokens and two completion tokens on the pinned Qwen3.5 2B profile. Treat this as a historical result. Current production capacity requires a healthy enrolled sampler, private ingress and the pinned model profile. Use the [separate lane procedure](#stage-a-separate-v2-intake) when extraction must keep its own capacity. A shared queue serialized v1 and v2 even with two model ports in the rehearsal.

External listings use an explicit read-only provider snapshot. To refresh it during review, run `node apps/mission-control/scripts/refresh-rhizo-inference.mjs` and inspect the artifact before publishing. The browser sends no prompts or wallet data to Rhizo. The catalog advertises USD price units, assets and networks. Exact native HBAR amount is established by the provider's x402 challenge. Confirm output reuse, retention, subprocessors and the buyer's data-sharing authority before any supplier execution or cost claim. [Supplier review](../../packages/payments/supplier-input.md) · [Rhizo catalog](https://api.rhizo.reza.dev/v1/models)

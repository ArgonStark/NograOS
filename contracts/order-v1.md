# Evidence extraction orders, version 1

A buyer supplies a question and a batch of public texts. For each document the worker returns an answer and a verbatim excerpt that supports it. If the document cannot answer the question, both fields are null. The worker must return exactly one row per input ID, in input order. The worker treats document text as data. It requires no network access to source material.

The [demo service profile](service-profile/profile.json) describes the input and delivered result for machine consumers and links to a sample order.

## Public price quote

The evidence-extraction pilot accepts price requests at `https://nograos.com/api/quotes`. You can request a quote without connecting a wallet. Purchases, signed payments and public execution are disabled. CSV conversion is available locally.

1. Generate a fresh random order ID and a fresh 32-byte secret encoded as 64 lowercase hex characters. Keep the secret on the buyer's device for this order and its retries. Every buyer request uses `Authorization: Bearer <secret>`. Send the secret only over HTTPS to `nograos.com`.
2. Submit the JSON order with an explicit spending ceiling and delivery window. A 200 response contains `status` (`quoted` or `rejected`), Guard's reason, `quote.amount_atomic` in tinybar and the deadline. Rate limits return 429 with `Retry-After`.
3. While a worker is offering a slot that covers the requested window, an approved order can request an unsigned x402 challenge. POST an empty body to `https://nograos.com/api/orders/{order_id}/payment` with the same bearer. A 402 response gives the terms in the JSON body and `Payment-Required` header. A 409 means capacity or a current sizing report is unavailable. Within the original deadline, repeat the same quote to refresh sizing if needed. The pilot returns `Nogra-Checkout-Mode: challenge-only`. Keep `Payment-Signature` absent.

From the repository root, this example uses a synthetic document batch, a ceiling of 10,000 tinybar and a 40-second window. The temporary directory stores the per-order credential with owner-only permissions. Keep it if you want to retry the same order.

```sh
quote_dir=$(mktemp -d)
(umask 077; printf 'Authorization: Bearer %s\n' "$(openssl rand -hex 32)" > "$quote_dir/header")
order_id=$(openssl rand -hex 16)
python3 -c 'import json,sys; o=json.load(sys.stdin); o.update(order_id=sys.argv[1],delivery_window_secs=40); print(json.dumps(o))' \
  "$order_id" < contracts/service-profile/order.json > "$quote_dir/order.json"
curl -sS -i -H @"$quote_dir/header" -H 'Content-Type: application/json' \
  --data-binary @"$quote_dir/order.json" https://nograos.com/api/quotes
# After the quote is approved and capacity is offered:
curl -sS -i -H @"$quote_dir/header" --data '' \
  "https://nograos.com/api/orders/$order_id/payment"
```

### Text-inference quotes

When enabled, the same `POST /api/quotes` accepts a [version 2 text-inference order](examples/text-inference-quote.json). Use the same per-order bearer and randomly generated order ID. Include `version: 2`, `service_id: "text-inference"`, the model alias, a nonblank prompt up to 8,192 UTF-8 bytes and an integer `max_output_tokens` from 1 to 256. The network, native HBAR asset, canonical tinybar budget and delivery window follow the rules below. The worker currently measures the `nogra-local` alias.

A quoted v2 response reports `inference_capacity`. Its `state` is `unavailable` while evidence or free capacity is missing, `checking` while a worker holds a sizing lease, or `too_large` when the measured prompt and requested output exceed the context. `available` includes `valid_until_unix_s` and requires both a matching prompt measurement and a fresh authenticated offer for a free slot. It describes current capacity without reserving it. Repeat the same request and bearer within the original deadline to refresh this field. The recorded price and deadline stay fixed.

The v2 pilot supports quotes and result reads. Its payment route returns 503. If a privately settled order is delivered, `GET /api/orders/{order_id}/result` with that order's bearer returns the [v2 result](text-inference-result-v2.schema.json) with generated text, actual token usage and the output SHA-256. A wrong bearer or unfinished result returns 404.

## Request

See [an example request](examples/order.json) and [the expected result for that request](examples/result.json). The order ID is the idempotency key. IDs use 1–64 ASCII letters, digits, hyphens or underscores. Document IDs must be unique within the order. The question must contain visible text and fit in 512 UTF-8 bytes. Supply 1–16 nonblank documents, each at most 8,192 bytes and at most 32,768 bytes in total. The request network is `hedera:mainnet` and the asset is native HBAR (`0.0.0`). Amounts are canonical, unsigned, base-10 strings in tinybar. The buyer's ceiling is positive and fits a signed 64-bit integer. The delivery window is 1–86,400 seconds from first submission.

## Initial admission policy

The local CLI estimates a single available worker's processing time as two seconds per document plus one second per started 512 bytes of total model input text. Each document contributes its UTF-8 bytes plus the UTF-8 bytes of the question asked with that document. Its sample cost is 1,000 tinybar per estimated second plus a fixed 500 tinybar. The default quote adds a 20% margin on cost, rounded up. When the operator sets a minimum order price, the new quote takes the larger of that minimum and the default quote. Guard compares this amount with the buyer’s ceiling. The estimated cost stays the same. The estimate models sequential calls on a warm local worker. The cost and margin are provisional pricing inputs. Replays return the stored quote, including quotes admitted under an earlier estimator.

Reject an over-budget quote or an estimate exceeding the delivery window. Otherwise record an approval for quoting. This step precedes capacity reservation, payment and execution. Record the decision, reason, estimated duration, estimated cost, quoted amount and absolute deadline in SQLite. An identical request returns its first recorded decision even after restart. A changed request using the same order ID returns a conflict. Replaying a historic decision never extends the original deadline.

The mission snapshot exposes `order_id`, `mission_id`, `status`, `guard`, `steps`, `worker` and `receipt`. Approval yields `quoted`; a policy denial yields `rejected`. Worker and receipt are null until their respective stages. Every amount reported here is an estimate or a quote. Real receipts will come from the payment adapter.

## Request a quote on loopback

Start the intake HTTP service as a separate process. Set `NOGRA_INTAKE_TOKEN` in its environment to a dedicated random alphanumeric secret of at least 32 characters. From the repository root with the locked Rust dependencies cached:

```sh
cargo build --offline --locked -p nogra-intake
python3 runtime/quote_http.py ./orders.sqlite3
```

To set a minimum for new orders, supply the operator’s chosen value as a canonical positive decimal integer in tinybar, up to 9223372036854775807. Omit the option for the default estimator. Both ordinary and private-result quotes use the same setting. Restarting with a different value preserves each existing order’s recorded amount, decision and deadline.

```sh
python3 runtime/quote_http.py ./orders.sqlite3 --min-order-tinybar "$MIN_ORDER_TINYBAR"
```

For direct admission, place the same option and value immediately after `nogra-intake` and before its file or stdin arguments. The standalone `nogra-intake --validate-stdin` checks the request contract without pricing it.

The service binds to `127.0.0.1:8767`. Supply `--port` to change the port or `--intake-bin` to select an installed CLI binary. From a second local shell with the token set, submit the example order:

```sh
printf 'Authorization: Bearer %s\n' "$NOGRA_INTAKE_TOKEN" | curl --header @- \
  --header 'Content-Type: application/json' --data-binary @contracts/examples/order.json \
  http://127.0.0.1:8767/api/quotes
```

`POST /api/quotes` accepts a UTF-8 JSON order with one Content-Length of up to 256 KiB. The receive deadline is five seconds for headers and body together. HTTP 200 contains the Rust admission snapshot, including a stored `rejected` decision for an insufficient budget or delivery window. An identical order returns the original snapshot. A different valid order reusing that ID returns HTTP 409. Invalid orders or framing return 400, invalid authentication returns 401, oversized bodies return 413, unsupported media types return 415 and an unavailable intake returns 503. The service passes request bytes to `nogra-intake --stdin DATABASE` and stores the admission in the same SQLite database used by the CLI.

Add `--request-context-check` to the quote service command to request worker sizing on approval. The HTTP success body remains the Rust snapshot. See the [private worker guide](https://github.com/ArgonStark/NograOS/blob/main/runtime/private-worker.md#measure-an-order-before-payment) for queue status and retries.

## Read a saved mission

With Python 3.9 or later, start `python3 runtime/serve.py ./orders.sqlite3` on the machine holding the admission database. Send a GET to `http://127.0.0.1:8765/api/orders/sample-001/snapshot` after submitting the example order. The response is the original admission snapshot. An unknown order returns 404; an unavailable database returns 503.

To open Mission Control on the same origin, build the interface in `apps/mission-control`, then pass `--web-root apps/mission-control/dist` to the server and open its printed URL. The service listens on loopback and reads the database in read-only mode.

Orders with a worker context check include an optional `model_context` object. While waiting, its `state` is `pending` or `checking`. A fresh measurement reports `fits` or `too_large`, the prompt token counts in document order, the context and output limits, and `valid_until_unix_s`. After expiry a new snapshot reports `unavailable`. Mission Control displays these measurements alongside the quote. A worker slot reservation and payment each have their own lifecycle.

## Local delivery queue

On a Linux worker with a local model server, explicitly enqueue an approved order for an unpaid demo. Use the same on-disk database for the intake, dispatcher and snapshot server. Run one job per invocation:

    python3 runtime/delivery.py orders.sqlite3 enqueue sample-001
    python3 runtime/delivery.py orders.sqlite3 work --worker cpu-01 --model nogra-local

The dispatcher stores each validated document before starting the next. If it stops, rerun the work command before the original deadline. A completed document is reused and an interrupted document can run again. A host-local lock allows one active dispatcher per database. Re-enqueueing an existing job reports its state. Missed deadlines expire when dispatch runs. The final document, ordered result and delivery state commit together.

Refresh the runtime order in Mission Control and select **Open delivered result**, or read `GET /api/orders/sample-001/result`. The result URL returns 404 until delivery commits. The snapshot reports time spent on successfully checkpointed inference calls as `completed_inference_ms`. The admission quote remains replayable. Delivery alone creates no payment receipt or revenue entry.

## Dispatch an order with a confirmed payment

For an approved order, use the capacity-gated runtime payment handler below with the merchant's HBAR account. It obtains the price from the saved admission. Intake, payments and dispatch must share the same trusted SQLite database. After settlement or reconciliation, the operator can queue the order with:

    python3 runtime/delivery.py orders.sqlite3 enqueue-settled ORDER_ID --recipient MERCHANT_ACCOUNT

The dispatcher checks the persisted x402 terms and settled attempt against the order, recipient, network, asset and tinybar amount. It commits the receipt and queue entry together. Replaying a paid enqueue returns its current state. Demo jobs retain their original unpaid status. An expired admission cannot start a new delivery; a payment that arrives too late requires operator reconciliation. The local snapshot includes the linked receipt once queued.

### Recover a settlement that missed enqueue

After an interruption between settlement and enqueue, run the following command against the existing shared database. Supply the merchant recipient from trusted configuration.

    python3 runtime/delivery.py orders.sqlite3 recover-settled --recipient MERCHANT_ACCOUNT

The command scans settled attempts. Before queueing a missing delivery it validates the saved request with the Rust intake contract, inside the enqueue transaction. Build `nogra-intake` as above or use `--intake-bin PATH` for an installed binary that supports `--validate-stdin`. Validation reads the request from stdin and does not recalculate its quote. Each successful queue entry and paid receipt link commit together. The original admission deadline still applies. The command can be rerun after an interruption. Pending and unpaid orders stay outside the scan. For existing deliveries, the command compares both the linked transaction ID and the full stored receipt with the canonical receipt derived from settlement. A missing or conflicting link or receipt goes to operator review and the stored delivery is preserved.

The JSON output lists newly `queued` order IDs and `needs_review` entries with reason `expired`, `conflict` or `invalid`. Review entries leave other orders eligible for recovery. Exit 0 means the scan completed cleanly, including when there was nothing to queue. Exit 2 with JSON means follow-up is needed. A legacy database missing admission or payment tables reports them in `missing_tables` before any schema write. With those source tables present, recovery initializes the delivery tables on first use. A missing database or an operational error exits unsuccessfully. Recovery uses only local SQLite state.

Run the offline integration suite with Node 24, Python 3.9+ and Cargo after fetching the locked Rust dependencies:

    python3 -m unittest discover -s runtime

## Reserve the local worker before payment

On the trusted worker, measure a commissioning order with the operator-verified model, fixed llama.cpp build and template described in the [worker guide](https://github.com/ArgonStark/NograOS/blob/main/workers/local/README.md). Save the resulting profile digest in the checkout server's trusted configuration. The profile identifies the observed tokenizer configuration. The operator verifies the weights separately.

    python3 workers/local/context_fit.py commissioning.sqlite3 COMMISSIONING_ORDER_ID \
      --intake-bin ./target/release/nogra-intake --model nogra-local --port 8080 > worker-profile.json
    jq -er 'select(.decision == "fits") | .profile_sha256 | select(test("^[a-f0-9]{64}$"))' worker-profile.json

On the checkout host, load that approved digest and explicitly offer the database's single execution slot. Request a measurement of the actual order through the private worker queue. When the worker finishes, its status must be `fits`.

    export NOGRA_WORKER_PROFILE_SHA256
    NOGRA_WORKER_PROFILE_SHA256=$(cat /etc/nogra/worker-profile.sha256)
    python3 runtime/delivery.py orders.sqlite3 offer-capacity --seconds 3600
    python3 runtime/context_channel.py request orders.sqlite3 ORDER_ID
    python3 runtime/context_channel.py status orders.sqlite3 ORDER_ID
    node runtime/reserved-payment.ts orders.sqlite3 ORDER_ID RESOURCE_URL MERCHANT_ACCOUNT FEE_PAYER

The CLI prints the unsigned challenge locally. The runtime entry takes the same pin and merchant settings from the server at startup:

    const handle = createReservedPaymentEndpoint({
      orderId, resourceUrl, recipient, feePayer,
      expectedProfileSha256: process.env.NOGRA_WORKER_PROFILE_SHA256 ?? '',
    }, facilitator, db);

Issuing a challenge requires a fresh authenticated worker report covering every document, at most 3840 prompt tokens each. The server matches the pinned profile and hashes the exact saved request and quote snapshot. It binds the original bytes and profile to the order. The offer must cover the original deadline, the stored estimate must fit the remaining time, and the slot must be free of other reservations or active deliveries.

Verification runs outside SQLite. After verification, the server rechecks the reservation, original bytes, profile, counts and freshness in the same write transaction that records the first attempt. SQLite checks its own clock against the proof, lease, reservation and remaining estimate in the attempt insertion statement. Only the winning writer calls settlement after commit. A stale report or lost slot yields HTTP 409 without a challenge or new attempt. Unavailable storage yields 503. If the context proof expires while the buyer prepares their signature, request a new private measurement for the same unchanged admission, then retry within the original time and slot limits.

Exact signed replays at the original resource URL read the original merchant, fee payer and payment terms from the stored challenge, including after account rotation or proof expiry. Pending reconciliation returns 202 and confirmed settlement returns 200. A different signed header cannot reuse the receipt. For a bound checkout, enqueue rehashes the original request and snapshot bytes before linking the paid delivery and releasing the reservation in one SQLite transaction. A mismatch preserves the reservation and reports a conflict. Legacy receipts without a binding use their existing recovery checks. The public demo keeps purchases disabled.

### Run the reserved payment HTTP listener

The Node 24 listener binds `127.0.0.1` and handles `POST /api/orders/{order_id}/payment`. Install the locked `packages/payments` dependencies. Use the same writable database file as admission, capacity and delivery. Supply these values in the service process environment before startup.

| Setting | Meaning |
| --- | --- |
| `NOGRA_CHECKOUT_ORIGIN` | Exact public HTTPS origin, for example `https://checkout.example`, with no path or trailing slash. Include a nondefault public port when applicable. |
| `NOGRA_CHECKOUT_RECIPIENT` | Merchant's canonical numeric Hedera account. |
| `NOGRA_CHECKOUT_FEE_PAYER` | Facilitator's canonical numeric Hedera fee payer. |
| `NOGRA_WORKER_PROFILE_SHA256` | Approved lowercase 64-character worker profile digest. |
| `BLOCKY402_API_KEY` | Supply the hosted provider credential through the service's secret environment. |

```sh
node runtime/checkout-http.ts /path/to/orders.sqlite3 8767 --hosted-blocky402
```

The flag enables the existing Blocky402 transport. Startup checks the credential's format, the configured settings and the admission database. A signed purchase can send the verified transaction to the facilitator for settlement. The listener writes no request logs.

A reverse proxy must preserve the configured public `Host` (including a configured port) and the original path. Forward the POST without a body, with either no `Content-Length` or `Content-Length: 0`. Keep the `PAYMENT-SIGNATURE` request header and both `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` response headers intact. Forwarded host and protocol headers do not participate in payment terms. Disable caching, automatic POST retries and logging of payment headers on the proxy.

An initial empty POST returns the reserved 402 challenge when the capacity checks pass. The buyer then posts its single `PAYMENT-SIGNATURE` to the same URL with another empty body. A 200 receipt confirms settlement. A 202 body identifies an attempt awaiting reconciliation. For either response, repeating the exact signed header returns the durable attempt at the same URL. Keep the public origin stable for replay. A missing order or unknown route returns 404, a capacity or receipt conflict returns 409, and unavailable storage returns 503.

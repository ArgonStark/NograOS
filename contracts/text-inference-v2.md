# Text inference orders, version 2

The local intake contract accepts a single free-form prompt and an explicit model alias. The [example request](examples/text-inference-order.json) specifies all required fields.

| Field | Requirement |
| --- | --- |
| `version`, `service_id` | `2` and `text-inference` |
| `order_id`, `model` | 1–64 ASCII letters, digits, hyphens or underscores. The model is a worker alias. |
| `network`, `asset` | `hedera:mainnet` and native HBAR (`0.0.0`) |
| `max_amount_atomic` | Positive signed-64-bit ceiling in canonical decimal tinybar, encoded as a string |
| `delivery_window_secs` | Integer from 1 to 86,400, measured from first admission |
| `prompt` | Nonblank text of at most 8,192 UTF-8 bytes |
| `max_output_tokens` | Integer from 1 to 256 |

Intake accepts one UTF-8 JSON object at most 256 KiB. Unknown and duplicate fields are invalid. The order ID is shared across services as an idempotency key. Identical replay returns the original snapshot, price and deadline. Changing the service or any term under the same ID conflicts.

```sh
cargo build --locked --offline -p nogra-intake
target/debug/nogra-intake --validate-text-inference-stdin < contracts/examples/text-inference-order.json
target/debug/nogra-intake --stdin-text-inference orders.sqlite3 < contracts/examples/text-inference-order.json
```

The provisional estimate is two seconds of overhead, plus one second per started 512 prompt bytes and one second per started 32 requested output tokens. The existing cost, margin, optional operator floor, budget and deadline rules apply. The snapshot adds the version, service, model and output cap. The approved quote is stored locally. The extraction queue rejects this service before inserting a delivery.

Dedicated quote-only releases set `--inference-pilot` on the isolated intake and attach [the current pilot quote limits](text-inference-pilot.json) as `inference_quote_limits` in the catalog. For new requests, the pin fixes the model alias, UTF-8 byte limit, output cap, delivery window, estimate and quoted price. The buyer's ceiling can still reject the quote. An out-of-profile request returns `400 outside_inference_pilot` without binding the order. Replays always return the original persisted quote and deadline for the original reader. Payment and public inference execution remain disabled under this pilot.

A delivered result follows the [version 2 result schema](text-inference-result-v2.schema.json). It carries `output_text`, its UTF-8 SHA-256 as `output_sha256` and the model invocation's actual `usage`. Its order ID and model match the admitted request, completion tokens fit the buyer's cap, and total tokens equal prompt plus completion tokens. If actual usage cannot be established, the worker cannot produce a result under this schema. The quoted estimate and budget are admission terms and never populate usage.

## Private dispatch

Start the private intake on loopback with `--buyer-results --text-inference` and its dedicated operator token. Send the v2 order to `POST /api/quotes`, with the buyer's independent 64-hex capability in `Nogra-Result-Token`. The priced admission and buyer binding commit together. The original CLI quote without a buyer token remains a local estimate. `--request-context-check` can still schedule v1 extraction checks on the same intake.

For the [public quote pilot](order-v1.md#text-inference-quotes), start the worker listener with `--text-inference`, a pinned profile and a capacity window. Leave the settled recipient unset for quote-only operation. Run the authenticated worker on the dedicated model port to measure pending prompts and publish idle offers.

```sh
python3 runtime/worker_channel.py check-inference-quotes --model-port 8080 --watch
```

For settlement handoff, serve the same database with the private worker credential and the configured recipient.

```sh
python3 runtime/worker_channel.py serve orders.sqlite3 --text-inference \
  --settled-recipient "$MERCHANT" --capacity-window-seconds 120 --capacity-profile-sha256 "$PROFILE"
```

From the authenticated worker on the private tunnel, measure one admitted order against its dedicated loopback model slot and reserve capacity.

```sh
python3 runtime/worker_channel.py reserve-inference ORDER_ID --model-port 8080
python3 runtime/worker_channel.py work-inference-once --model-port 8080
```

The payment integration consumes the shared `worker_capacity` slot and matching `checkout_bindings` and `inference_reservations` rows. It must check the original deadline, current authenticated offer, request and snapshot digests, and buyer binding at attempt insertion, then independently verify settlement. This worker slice consumes the resulting durable `payment_orders` and `payment_attempts` records. The existing public checkout remains scoped to extraction. A pending attempt is ineligible for execution.

The worker can reclaim a job after a lost lease while the order deadline is still open. Reclaiming can rerun generation if the prior worker disconnected before committing the result. Result and completed lease commit together. A replay of that completed lease returns success for the same result. After delivery, the buyer presents the same capability as `Authorization: Bearer …` to `GET /api/orders/ORDER_ID/result` on the private intake. Wrong buyer, unfinished delivery and missing result return 404.

# First sale and buyer recovery

The rehearsal follows one v1 evidence-extraction order from A2A discovery through a private buyer result. It uses the release interfaces on loopback with a disposable SQLite pair, an offline verifier and settlement fixture, and a fixture model response. The buyer CLI retains its session through gateway and checkout restarts.

For an operator report covering extraction, v2 inference and private CSV together, follow [Market operator readiness](market-operator-readiness.md).

## Run the rehearsal

Use Node 24, Python 3.9 or later, and the locked Rust dependencies. Install the two Node packages before the offline run. Add `--offline` to `npm ci` when the cache is warm.

```sh
npm ci --prefix packages/payments --no-audit --no-fund
npm ci --prefix packages/a2a-service-directory --no-audit --no-fund
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_first_sale_recovery.py -v
```

The test starts the A2A SDK service and checks its catalog through the SDK client. The buyer CLI admits a Rust quote through the gateway. Checkout returns 409 until context sizing and an authenticated worker heartbeat are present. The same buyer session then receives the unsigned 402 and its original deadline. The challenge-only listener refuses signed submission. The fixture verify-only command records evidence for that order and the guarded checkout reports all eight gates ready after simulated owner approval.

The harness closes the loopback verifier connection before returning its first checkout response. The gateway returns 503, the existing reservation survives, and SQLite contains zero payment attempts. The CLI repeats inquiry with the original session. The next signed attempt settles in the fixture, and the front proxy drops the first 200 receipt before sending any bytes to the buyer. After restarting gateway and checkout with new checkout closed, retrying the identical proof returns the stored receipt. Different proof returns 409 and a different bearer returns 404. The private worker channel checkpoints the result, restarts, and completes the second document. The buyer CLI then reads the same order result in challenge-only mode.

The summary prints the disposable order ID, gate codes, original deadline, **one** reservation, **one** mock settle and **one** delivery. The Rust snapshot quotes **6600 tinybar** and estimates **5500 tinybar** in cost. The replayed fixture receipt leaves realized profit null. The finance report checks the actual fixture databases used by the gateway and worker.

## Check v2 cost estimation offline

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_inference_dispatch.py -v
```

The fixture runs the real worker checkpoint against a controlled clock, reads 1250 elapsed milliseconds for the same order, and applies an illustrative 901 tinybar per second. It rounds the inference estimate up to 1127 tinybar. The existing contribution preview uses the saved Rust v2 quote and reports 1927 tinybar estimated total cost and 3473 tinybar estimated contribution. This is a fixture rate and timing sample. The v2 gateway tests still require 503 for checkout, including with a payment signature.

## Inspect public readiness

These are public reads. The two 405 responses expose the checkout-mode header without admitting an order.

```sh
curl -fsS --max-time 8 https://nograos.com/healthz
curl -fsS --max-time 8 https://nograos.com/contracts/services.json
curl -fsS --max-time 8 https://nograos.com/.well-known/agent-card.json
curl -sS --max-time 8 -D - -o /dev/null https://nograos.com/api/quotes
curl -sS --max-time 8 -D - -o /dev/null https://nograos.com/api/orders/fixture-probe/payment
node packages/payments/provider-readiness-report.ts blocky402 0.0.10571514
node packages/payments/provider-readiness-report.ts amnt
```

On 2026-12-05 at 13:00 Tehran time, health, web catalog and A2A card returned 200. Both buyer route headers reported `challenge-only`. The catalog listed `purchase_enabled: false` and `accepts_payment_signatures: false` for extraction. Both facilitators returned `advertised` (exit 3), with no same-order hosted verify or Mirror settlement observation. The order's real worker capacity and deadline require an operator-selected admission. [Public catalog](https://nograos.com/contracts/services.json) · [Buyer API pilot](buyer-gateway.md)

## Roll out or close checkout

1. Stage the reviewed revision with both SQLite files retained. Confirm the release marker and catalog hash, the enrolled worker's heartbeat and sizing window, the same saved order, and its original deadline. Start from the unsigned pilot and obtain real same-order hosted verification through the owner-approved verify-only procedure. Require the exact asset, amount, fee payer, recipient and deadline. [Mainnet extraction readiness](extraction-mainnet-readiness.md)
2. The independent buyer saves and reuses their original CLI session. After a lost settled response, preserve the original order, bearer and signed proof. The buyer can poll the private result while the operator checks the original attempt. Route pending reconciliation to the read-only Mirror check for that attempt. Never generate a second signed transfer for an attempted order.

   ```sh
   node packages/payments/market-buyer.ts inquire "$BUYER_ORIGIN" "$ORDER_JSON" "$BUYER_SESSION"
   node packages/payments/market-buyer.ts result "$BUYER_SESSION"
   ```

3. If acceptance must close, set `allowNewCheckout` to false atomically. Keep the original origin, intake and buyer ledger databases, worker and guarded checkout available for receipt replay and delivery. Keep guarded ingress for any order that needs signed replay. Challenge-only ingress preserves private result reads and refuses signed submissions. After in-flight reconciliation and receipt retrieval, restore the previous route and release together and repeat the existing result read with the same session.
4. For judging, qualify the actual sale against the admitted order, its private completed delivery, the independent buyer and the matching successful Mirror HBAR transfer. Link a separate actual supplier debit to the useful input and its receipt. Realized profit requires those records plus reviewed costs and refunds for the same scope. A saved quote, advertised provider profile and this rehearsal each cover a stage before that evidence. [Sale qualification and market ledger](../../packages/payments/README.md#qualify-one-externally-paid-invoice) · [Hedera judging criteria](https://ethglobal.com/events/agenticmarkets/prizes#hedera)

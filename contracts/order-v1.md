# Evidence extraction orders, version 1

A buyer supplies a question and a batch of public texts. For each document the worker returns an answer and a verbatim excerpt that supports it. If the document cannot answer the question, both fields are null. The worker must return exactly one row per input ID, in input order. The worker treats document text as data. It requires no network access to source material.

The [demo service profile](service-profile/profile.json) describes the input and delivered result for machine consumers and links to a sample order.

## Request

See [an example request](examples/order.json) and [the expected result for that request](examples/result.json). The order ID is the idempotency key. IDs use 1–64 ASCII letters, digits, hyphens or underscores. Document IDs must be unique within the order. The question must contain visible text and fit in 512 UTF-8 bytes. Supply 1–16 nonblank documents, each at most 8,192 bytes and at most 32,768 bytes in total. The request network is `hedera:mainnet` and the asset is native HBAR (`0.0.0`). Amounts are canonical, unsigned, base-10 strings in tinybar. The buyer's ceiling is positive and fits a signed 64-bit integer. The delivery window is 1–86,400 seconds from first submission.

## Initial admission policy

The local CLI estimates a single available worker's processing time as 2 seconds plus one second per started 512 bytes of document and question text. Its sample cost is 1,000 tinybar per estimated second plus a fixed 500 tinybar. The quote adds a 20% margin on cost, rounded up. These constants are for local integration and require measurement before opening live orders.

Reject an over-budget quote or an estimate exceeding the delivery window. Otherwise record an approval for quoting. This step precedes capacity reservation, payment and execution. Record the decision, reason, estimated duration, estimated cost, quoted amount and absolute deadline in SQLite. An identical request returns its first recorded decision even after restart. A changed request using the same order ID returns a conflict. Replaying a historic decision never extends the original deadline.

The mission snapshot exposes `order_id`, `mission_id`, `status`, `guard`, `steps`, `worker` and `receipt`. Approval yields `quoted`; a policy denial yields `rejected`. Worker and receipt are null until their respective stages. Every amount reported here is an estimate or a quote. Real receipts will come from the payment adapter.

## Read a saved mission

With Python 3.9 or later, start `python3 runtime/serve.py ./orders.sqlite3` on the machine holding the admission database. Send a GET to `http://127.0.0.1:8765/api/orders/sample-001/snapshot` after submitting the example order. The response is the original admission snapshot. An unknown order returns 404; an unavailable database returns 503.

To open Mission Control on the same origin, build the interface in `apps/mission-control`, then pass `--web-root apps/mission-control/dist` to the server and open its printed URL. The service listens on loopback and reads the database in read-only mode.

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

Run the offline integration suite with Node 24, Python 3.9+ and Cargo after fetching the locked Rust dependencies:

    python3 -m unittest discover -s runtime

## Reserve the local worker before payment

A worker operator explicitly offers the database's single execution slot for a bounded window, for example:

    python3 runtime/delivery.py orders.sqlite3 offer-capacity --seconds 3600

To issue the local unsigned x402 challenge, supply a saved order and the server's resource URL, merchant account and facilitator fee-payer account:

    node runtime/reserved-payment.ts orders.sqlite3 ORDER_ID RESOURCE_URL MERCHANT_ACCOUNT FEE_PAYER

The CLI prints a JSON challenge only after obtaining the reservation. It exits unsuccessfully for unavailable capacity and makes no network requests. The offer applies to the host-local dispatcher sharing that database. Set the window to the interval the worker can actually serve. For paid runtime integration, construct `createReservedPaymentEndpoint({orderId, resourceUrl, recipient, feePayer}, facilitator, db)` from `runtime/reserved-payment.ts` and pass the incoming Fetch Request to the returned handler. The route and merchant accounts come from server configuration. The handler reads the approved price and deadline from intake and uses the existing payment adapter. The published demo keeps purchases disabled.

A challenge reserves the single slot through the original delivery deadline. The worker's offer must cover that deadline and the remaining time must cover the stored processing estimate. A competing order or a queued/running delivery blocks the challenge. A repeat challenge keeps the original deadline. A signed request requires the same reservation, including after verification. An unavailable slot returns HTTP 409, and unavailable storage returns 503. Both omit the payment challenge. An existing payment attempt remains replayable with its original signed header.

Enqueuing the matching confirmed payment transfers capacity to the delivery queue in one SQLite transaction. Unpaid demo enqueues respect an active reservation. An unused reservation expires at the admission deadline. The operator offer is a local commitment; remote worker health and public purchase routing remain separate deployment steps.

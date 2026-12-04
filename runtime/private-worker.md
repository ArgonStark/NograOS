# Private outbound worker channel

For a single enrolled worker, run `python3 runtime/worker_channel.py serve orders.sqlite3` on the queue host. Set `NOGRA_WORKER_TOKEN` to the same independently generated, high-entropy alphanumeric secret (at least 32 characters) in the server and worker environments. The server requires an existing queue database and binds only to IPv4 loopback on port 8766. The operator can forward that port through an authenticated SSH connection initiated from the worker LAN. The worker's model server remains on its own loopback port.

To hand off a paid reservation on the next authenticated worker claim, start the queue server with `serve orders.sqlite3 --settled-recipient 0.0.1234 --intake-bin /path/to/nogra-intake`, substituting the configured checkout recipient and built validator. The claim checks the current slot, original checkout binding, settled receipt and validated request before issuing a lease. An unconfirmed, expired or mismatched reservation creates no delivery. The default server consumes the existing queue. Use `delivery.py recover-settled` to reconcile historical or expired reservations separately.

Run `python3 runtime/worker_channel.py work-once --model MODEL_ALIAS --require-ready-slot` for the measured llama.cpp profile on the worker side of the tunnel. After a successful check it processes at most one document and prints `checkpointed` or `idle`. Use `--port PORT` before the subcommand to select a different local tunnel port. The public web server continues serving its demo and has no worker, order, status or result proxy.

With `--require-ready-slot`, the worker reads the model alias from `/v1/models` and the current slot state from `/slots` on its local model port before contacting the queue. A busy slot prints `model_busy` and exits successfully so a polling operator can try again. An unreachable server, mismatched model or unexpected slot configuration exits with status 1. In both cases the order stays available to another worker. This measures availability at poll time; a separate process can still start inference afterward. Omit the option for compatible inference servers without llama.cpp slot telemetry.

To pick up new orders automatically, run the foreground worker on the model host:

    python3 runtime/worker_channel.py work-loop --model MODEL_ALIAS

The loop checks the warm slot before each claim and requests the next document immediately after a checkpoint. An empty queue or busy model is checked once per second. When the model or queue is unavailable, the retry delay grows from one to fifteen seconds. Queue authentication rejection stops the process. It logs changes in worker state. Press Ctrl+C or send SIGTERM to finish the current poll or document and stop. Restart the same command to continue from the queue's durable checkpoints. Starting the worker does not start the model, provision a tunnel or accept a payment.

All channel operations require the bearer credential and a JSON POST. A claim returns 204 when busy or empty. Otherwise the worker receives one document, its question, order ID, position and opaque lease. Only explicitly queued, approved orders are eligible.

Upgrade the queue host before the worker. The current `work-once` sends `{"renewable":true}` to `/worker/claim`. Its `expires_unix_s` is the current liveness cutoff. Its `attempt_deadline_unix_s` is fixed at the earlier of the order deadline and 120 seconds after claim. The worker may run its model until that fixed deadline. During inference it sends `{"lease":"…"}` to `/worker/renew` every five seconds until the liveness window covers the rest of the attempt. A successful renewal returns the new `expires_unix_s`, at most 20 seconds from renewal and bounded by the fixed deadline. When a worker disappears, another claim can take the same unfinished document after the last liveness window expires if time remains on the order. The server rejects a late renewal or completion from the superseded claim. If a heartbeat fails or its reply is lost, the worker discards the inference result.

An empty claim body (`{}`) still grants a fixed, nonrenewable lease with the earlier of the order deadline and the 120-second limit. Existing database leases retain their expiration and replay semantics on upgrade.

A completion carries the lease, the extraction object with answer and evidence, and integer inference time in milliseconds. An identical result returns 200 on replay by the same enrolled worker. A stale lease, changed job or conflicting replay returns 409. Invalid evidence returns 400. Requests have a ten-second total connection deadline and a 128 KiB body limit.

The server stores the lease digest, credential digest, admitted request digest and document position in the queue database. It validates evidence against the stored document and commits each row and its lease outcome together. The final row and delivered result share that commit. After a lost claim response the worker can poll again after expiry. After losing a completion response, a new poll resumes at the first uncommitted document after any outstanding lease expires. Credential rotation invalidates previous leases for the replacement credential. Local and remote dispatch share the database's single execution slot. This channel runs independently of worker capacity offers and payment settlement.

## Measure an order before payment

To request sizing automatically after Rust approves a quote, start the private quote service on the queue host with the same orders database and its dedicated intake token:

    python3 runtime/quote_http.py orders.sqlite3 --request-context-check

`POST /api/quotes` returns the original Rust snapshot as soon as the sizing request is stored or an existing check is reused. Repeating the quote preserves an active worker lease and reuses a fresh result. Invalid, conflicting and denied orders create no sizing work. Requesting a check creates no payment or delivery.

If the queue write fails or the approved quote has expired, the service returns HTTP 503 with `{"error":"context_check_unavailable"}`. After a storage failure, repeat the same quote request before its original deadline. Rust replays the saved quote, and the queue keeps one check for that order. Replaying a quote cannot extend its deadline.

The option is off by default. To request a context check manually after approval, run:

    python3 runtime/context_channel.py request orders.sqlite3 ORDER_ID

The enrolled worker uses its existing tunnel and credential to measure the next requested order:

    python3 runtime/worker_channel.py check-once --model nogra-local --intake-bin ./target/release/nogra-intake

For continuous operation, add `--context-intake-bin ./target/release/nogra-intake` to `work-loop`. The worker gives queued deliveries priority and checks for sizing requests when its inference slot and the delivery queue are idle.

Read the result on the queue host:

    python3 runtime/context_channel.py status orders.sqlite3 ORDER_ID

`pending` and `checking` indicate work in progress. A completed check returns `fits` or `too_large`, the prompt token count for each document, the request and model-profile digests, and an expiration time. The queue checks the original quote and request again when accepting and reading the result. Reports expire at the earliest of 20 seconds after completion, the end of the 40-second worker lease, or the quote deadline. To refresh an expired report while the quote remains valid, request another check. A worker that cannot measure the request releases its lease for retry. If the worker disconnects, another worker can reclaim unfinished work after lease expiry.

This channel measures prompt size. A purchase implementation must match the expected profile, obtain a capacity reservation, and verify both at the point it accepts a first payment attempt. The context check itself never creates a delivery or payment.

## Renewable availability for one private worker

Upgrade the reserved checkout listener first. Then start the queue with its existing worker credential, merchant and validator settings, plus the operator-approved profile and maximum original delivery window. For the pilot, a 60-second window admits the standard 60-second example and shorter orders.

    python3 runtime/worker_channel.py --port 18766 serve orders.sqlite3 \
      --settled-recipient "$NOGRA_CHECKOUT_RECIPIENT" --intake-bin ./target/release/nogra-intake \
      --capacity-profile-sha256 "$NOGRA_WORKER_PROFILE_SHA256" --capacity-window-seconds 60

On the enrolled worker, use its existing local SSH tunnel port and model alias.

    python3 runtime/worker_channel.py --port "$LOCAL_QUEUE_PORT" work-loop --model nogra-local \
      --context-intake-bin ./target/release/nogra-intake --publish-capacity

The idle polling loop measures the pinned llama.cpp alias, build, template, reasoning settings and one idle 4096-token slot. It sends its measured profile through the authenticated queue at most once per five seconds. The queue checks its configured pin and local delivery state. Checkout also matches the worker that measured the order to the worker that published capacity. A busy or unavailable model withdraws its advertisement. A disconnect expires the last observation within 15 seconds of receipt. Queued and running deliveries occupy the slot independently.

The server accepts delivery windows from 1 to 300 seconds. Each heartbeat covers the configured window plus one polling interval, so a newly admitted order at the configured maximum can fit between polls. The original request window remains capped. Checkout checks worker liveness, reservation, original deadline and document fit when issuing a challenge and when recording the first payment attempt. Keeping or withdrawing an offer preserves any order already holding the slot.

Stopping the publisher pauses new checkouts after the freshness interval. Restarting the enrolled queue clears its last observation and waits for a new one. Enrollment persists in SQLite, so a manual offer alone cannot reopen checkout. Existing databases retain manual behavior until first enrolled. To roll back to an older checkout binary, stop the publisher, wait through the last advertised availability horizon and any existing reservation, then restore the previous service configuration. Historical payment replays retain their original terms.

## Private buyer result reads

Start the private quote service with the rebuilt `nogra-intake` binary and `--buyer-results`
to support order-specific result reads. A buyer generates 32 random bytes with a cryptographic
random source and keeps their 64-character lowercase hex encoding. Use a fresh secret for
each order and retain it across retries.

| Request | Credentials | Response |
| --- | --- | --- |
| `POST /api/quotes` | Existing intake bearer plus `Nogra-Result-Token: <buyer secret>` | The original admission snapshot. An approved quote also includes `Link: </api/orders/ORDER_ID/result>; rel="result"`. |
| `GET /api/orders/ORDER_ID/result` on the same quote listener | `Authorization: Bearer <buyer secret>` | The existing order result JSON once a paid delivery has completed. |

Admission and the SHA-256 digest of the decoded secret commit in one SQLite transaction.
A retry must present the original order content and secret. A conflicting request returns
409. Orders created without a buyer token keep their original quote workflow and cannot
acquire one later. Losing the secret also loses access to this reader. Send the secret
only in the named headers over the private tunnel or a trusted TLS connection.

Result responses use `Cache-Control: no-store`. Missing or malformed credentials return 401.
Unknown orders, mismatched credentials and undelivered results share a 404 response.
The option is off by default. This listener binds to loopback; the public Caddy routes keep
the order API disabled.

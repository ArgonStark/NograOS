# Testnet JSON market

The Testnet lane normalizes a bounded JSON document with the existing offline Linux worker. It uses no LLM, provider account, or paid upstream execution. The buyer price is 100,000 Testnet tinybar. The service records Testnet settlements in a dedicated database and does not expose them as Mainnet revenue.

## Operator

Run the service on Linux with the worker's Python and libseccomp dependencies and Node 24 after installing the dependencies in `packages/payments`. Use a new owner-only state directory and a dedicated SQLite path. Configure a Hedera Testnet recipient, an exact HTTPS origin, and the expected Blocky402 Testnet fee payer. The process verifies the fee-payer pin using the public `/supported` endpoint and the recipient key type using the Testnet Mirror Node before listening on loopback. The Testnet facilitator does not use a Blocky402 API key.

```sh
umask 077
mkdir -p "$NOGRA_TESTNET_DIRECTORY"
export NOGRA_TESTNET_MARKET_ORIGIN NOGRA_TESTNET_MARKET_RECIPIENT NOGRA_TESTNET_MARKET_FEE_PAYER
node runtime/testnet-market.ts "$NOGRA_TESTNET_DIRECTORY/orders.sqlite" 4297
```

For external testing, the HTTPS proxy must preserve the configured host and map only `/api/testnet/json/*` to this listener. Mainnet gateway and ledger settings stay separate. There is no public Testnet route configured by this change. Use a disposable Testnet buyer and synthetic input for the checkout rehearsal. The dedicated journal admits up to 128 order IDs; one ID cannot be reused with changed inputs or bearer. Reconcile pending payments before archiving the Testnet database. The result is retrievable for one day after quote expiry and stays in the private SQLite file until the operator archives or removes it.

## Buyer

1. Read `GET /api/testnet/json/offer` for current public terms.
2. Generate a fresh 32-byte random bearer, lowercase hex encoded. Send it as `Authorization: Bearer <value>` on every quote, challenge, payment, and result request. Do not share the bearer with the facilitator.
3. POST JSON to `/api/testnet/json/quotes`.

   ```json
   {
     "version": 1,
     "service_id": "json-normalize",
     "network": "hedera:testnet",
     "asset": "0.0.0",
     "order_id": "tn_example_001",
     "max_amount_atomic": "100000",
     "document": "{\"z\":1,\"a\":2}"
   }
   ```

4. Empty POST the returned `payment_url` with that bearer. Read the base64 x402 v2 `Payment-Required` header. The offer is valid for two minutes. Verify origin, order ID, the configured Testnet recipient, amount, fee payer, and native `cryptoTransfer` method. The local `prepareBuyerPaymentDraft` helper in `packages/payments/buyer-draft.ts` accepts explicit `network: 'hedera:testnet'` independently of the challenge. Supply trusted Testnet node IDs and a buyer distinct from the recipient and fee payer. The signed transfer must carry the order ID as memo.
5. The buyer’s owner-controlled wallet produces the signed payload. Send the v2 base64 envelope as the `Payment-Signature` header in an empty POST to the same payment URL. The application stores a one-time pending claim before asking Blocky402 Testnet to settle. It never blindly retries a settlement if the result is ambiguous.
6. Read `GET` at the quoted `result_url` with the original bearer. The result remains private until the Testnet Mirror Node confirms a successful native transfer matching the stored transaction, order ID, recipient and amount. `202 pending_reconciliation` means repeat GET later. `200` returns the canonical JSON and Testnet receipt. A different bearer cannot read either.

The [Blocky402 Testnet guide](https://blocky402.com/docs/testnet/) and [API reference](https://blocky402.com/docs/api-reference/) describe the x402 wire format. Testnet ledger entries are rehearsal evidence. Mainnet launch still requires a separately configured Mainnet facilitator, authorized funded accounts, live receipt verification, and buyer consent.

## Serve from an enrolled Leader machine

The default market runs the JSON worker locally. To deliver Leader capacity through the same public Testnet checkout, install the same release on the VPS and Leader. Add `NOGRA_TESTNET_JSON_EXECUTOR=leader` to the VPS market service's private environment. Supply a separate, random 32–128 character URL-safe `NOGRA_TESTNET_WORKER_TOKEN` to the VPS market and the enrolled Leader worker through their existing private enrollment channel. The VPS process adds a private listener on `127.0.0.1:18877`. Its existing public quote, payment and result paths stay intact. The worker channel is never a public proxy route.

On Leader, configure the existing dedicated SSH identity and verified host pin in `~/.config/nogra-testnet/ssh.conf`. Authorize that identity for local forwarding to the single VPS loopback destination `127.0.0.1:18877`. In a mode-0600 `~/.config/nogra-testnet/leader.env`, set the Testnet worker token, `NOGRA_TESTNET_SSH_HOST` (the enrolled SSH host alias), and `NOGRA_TESTNET_RELEASE` (the absolute release directory). Install the supplied user units and start the worker.

```sh
install -d -m 700 ~/.config/systemd/user
install -m 644 deploy/leader-testnet/*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now nogra-leader-json-worker.service
```

The worker checks the Linux-sandboxed executable before it advertises availability. A quote requires a fresh authenticated worker, the SHA-256 of the buyer's input and a completed canonical output. Only that private output is saved with the order. The buyer's result includes `execution.executor = "enrolled-leader"` and the input digest after Testnet Mirror verification. Existing orders keep their saved results. If the machine or tunnel goes offline, new quotes return 503 and existing paid outputs remain recoverable.

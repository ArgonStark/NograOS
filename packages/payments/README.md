# Hedera x402 payment adapter

## Mainnet capability check

An unauthenticated GET to [Blocky402 mainnet /supported](https://api.blocky402.com/supported) returned HTTP 200 on 2026-12-03 at 21:53:14 Tehran time (18:23:14 UTC). The response advertised x402 v2, scheme `exact`, network `hedera:mainnet`, fee payer `0.0.10571514`, the same account as the sole `hedera:*` signer, and the `bazaar` extension.

This verifies public capability discovery. The [API reference](https://blocky402.com/docs/api-reference/) documents an `X-Api-Key` for hosted mainnet. Hosted verify and settle access, supported assets in practice, and consensus settlement remain pending. The [networks page](https://blocky402.com/docs/networks/) lists native HBAR and HTS tokens. The [Hedera reference demo](https://github.com/hedera-dev/x402-inference-pay-per-request-poc) uses testnet.

## Run the mocked endpoint

Use Node.js 24 or newer with native TypeScript stripping and SQLite. No dependencies or network access are required. From the repository root, run:

```sh
node packages/payments/adapter.test.ts
```

The example calls the Fetch-style handler with an empty `POST https://worker.example/jobs/job-001`. Expect HTTP 402 with a base64 `PAYMENT-REQUIRED` header and a JSON x402 v2 challenge. The mock echoes the challenge's resource and accepted terms in `PAYMENT-SIGNATURE` with a simulated signed order memo. Expected paid response:

```json
{"order_id":"job-001","network":"hedera:mainnet","asset":"0.0.0","amount_atomic":"9007199254740993","recipient":"0.0.1234","status":"settled","transaction_id":"0.0.10571514@1796323950.000000001"}
```

## Integration contract

Create a server-side quote once per order and keep its terms stable. The example uses HBAR (`0.0.0`) and expresses its price in tinybars as a decimal string. The client must sign a Hedera transaction with the stable order ID in its memo. The injected verifier must validate the signed transfer against the server requirements, read the memo from the signed transaction, and provide its canonical Hedera transaction ID. An echoed `accepted.extra.orderId` alone is insufficient. See the [Hedera exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md) for wire and transfer validation rules.

Share one persistent SQLite database across endpoint workers. The order and canonical transaction ID are recorded before settle is called. Clients should replay the original header verbatim. Pending attempts return HTTP 202 and the normalized receipt. The example includes no hosted facilitator client.

## Reconcile a pending native HBAR payment

Call `reconcilePayment(db, orderId, readMirror)` from the worker or an internal reconciliation job. Use the same initialized database as the endpoint. The injected reader accepts a GET Request for the public mainnet Mirror Node and returns a Response. For integration it can delegate to Fetch; tests return in-memory responses. The caller needs only the order ID. The adapter loads the saved quote and transaction ID. An order without a recorded attempt returns null.

The [official Mirror Node OpenAPI](https://github.com/hiero-ledger/hiero-mirror-node/blob/main/rest/api/v1/openapi.yml) specifies a transaction list with a Mirror-formatted `transaction_id`, `nonce`, `scheduled`, `name`, `result`, `consensus_timestamp`, `memo_base64` and native `transfers` containing `account` and signed 64-bit `amount`. Reconciliation requires a single matching successful top-level crypto transfer with the signed order memo and the quoted net recipient credit in tinybars. It reads integer values from the original JSON tokens and sums them with BigInt.

A 404, malformed or ambiguous result, failed transaction, or mismatched quote keeps the attempt pending. Duplicate-submission fee records, scheduled records and child records cannot count as payment. A confirmed match persists the settled state. Subsequent reconciliation returns the saved receipt without another Mirror Node read, and a replay of the original payment returns it with HTTP 200. This path makes no facilitator call. The worker must schedule retries for pending orders. Native HBAR is the supported reconciliation asset.

## Hosted Blocky402 binding gap

The [Blocky402 API reference](https://blocky402.com/docs/api-reference/) uses the JSON body `{paymentPayload, paymentRequirements}` for both v2 calls. A successful `/verify` documents `isValid` and `payer`. Optional `extra` and `extensions` do not specify a signed memo or pre-settlement transaction ID. Blocky402 exposes the Hedera ID as `transaction` in the `/settle` response, after submission. The [Hedera exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md) puts the partially signed transfer in base64 `paymentPayload.payload.transaction`.

Before calling settle, a production verifier must obtain the canonical transaction ID and the order memo from the signed body of those same transaction bytes, and establish that the payer signature covers both. If the serialization carries multiple transaction bodies, verify that every eligible body binds the same memo and canonical ID. The client must set the order memo before signing. An echoed `accepted.extra.orderId` is unsigned. Waiting for the hosted settlement response to learn the ID would leave an unanswered submission without a durable ID to reconcile.

A hosted verify response on its own therefore returns HTTP 402 with no settlement claim or settlement call. Production still needs either signature-covered local Hedera decoding combined with hosted verification of the **same bytes** against the server quote, or a facilitator with an explicit authenticated pre-settlement attestation for both fields. The fixture uses placeholder transaction bytes and does not send anything to the hosted API. If a hosted client is integrated, load its API key from the process environment.

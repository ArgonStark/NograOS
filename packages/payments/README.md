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

Share one persistent SQLite database across endpoint workers. The order and canonical transaction ID are recorded before settle is called. Clients should replay the original header verbatim. Pending attempts return HTTP 202 and the normalized receipt. If a timeout, crash, or ambiguous response leaves an attempt pending, an operator needs to look up that transaction ID on Hedera and reconcile the record before releasing work. The example leaves pending rows intact and includes no operator workflow or hosted facilitator client.

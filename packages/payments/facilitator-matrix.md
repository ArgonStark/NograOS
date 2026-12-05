# Native HBAR on hedera:mainnet: facilitator matrix

Read on 2026-12-05. Every request was a public read (`GET /supported` and documentation pages). No transaction was signed, no `/verify` with a signed payment and no `/settle` was sent, and nothing was spent.

## What the NograOS challenge asks for

NograOS prices in native HBAR (asset `0.0.0`, tinybar as a decimal string) on `hedera:mainnet`, x402 v2 `exact`. The public directory (A2A `list available services`, read today from `https://nograos.com/a2a/v1`) offers a quote at `POST https://nograos.com/api/quotes` with a per-order bearer, then an unsigned challenge at `POST https://nograos.com/api/orders/{order_id}/payment` when worker capacity is available. Today every service has `purchase_enabled: false` and the challenge `accepts_payment_signatures: false`. The challenge fee payer must equal the one the facilitator advertises (`runtime/delivery.py` rejects a transaction whose id is not under `extra.feePayer`). The quote endpoint creates an order, so it was not called for this report.

## Matrix

| | Blocky402 (hosted) | AMNT |
|---|---|---|
| Network | `hedera:mainnet`, x402 v2, scheme `exact` (`/supported`) | `hedera:mainnet`, x402 v2, scheme `exact` (`/supported`) |
| Fee payer advertised today | `0.0.10571514` | `0.0.10774954` |
| Matches our pin | yes | yes |
| Asset | HBAR (native) and HTS tokens, per the [Networks page](https://blocky402.com/docs/networks/) | The [documentation](https://x402directory.com/docs/facilitator) describes USDC payments. Native HBAR is not mentioned in it nor in the [source README](https://github.com/BelgacemElbar/amnt-x402-facilitator). |
| Verify path | `POST https://api.blocky402.com/verify`, body `{x402Version: 2, paymentPayload, paymentRequirements}` ([API reference](https://blocky402.com/docs/api-reference/)) | `POST https://facilitator.amnt.io/verify`; checks signature, amount, recipient and payer balance, moves no money |
| Settle path | `POST https://api.blocky402.com/settle` | `POST https://facilitator.amnt.io/settle` (adds its fee-payer signature and sends) |
| Access prerequisite for mainnet | `X-Api-Key: b402_<64 hex>` on mainnet ([API reference](https://blocky402.com/docs/api-reference/)); quota 10 requests/s, 10,000 settlements/day, 300,000/month per key ([Authentication](https://blocky402.com/docs/authentication/)) | none: "No API key, no fee" |
| Public `/supported` | HTTP 200 without a key | HTTP 200 without a key |
| Native HBAR verify proven | no | no |

## Blockers, each with its evidence

1. **Blocky402 mainnet key.** The API reference requires `X-Api-Key` for mainnet verify and settle. The [Authentication page](https://blocky402.com/docs/authentication/) still says "Mainnet (Coming Soon)" and "API key management will be available when mainnet launches", while the [Networks page](https://blocky402.com/docs/networks/) says hosted mainnet is "Operational". The documentation does not say how to obtain a key. `/supported` answers without one, so discovery is proven but hosted verification is not. Owner of the action: the Lead (request a key from Blocky402).
2. **AMNT and native HBAR.** The advertised kind is `hedera:mainnet` `exact`, but its public documentation and source README describe USDC and never name native HBAR (`0.0.0`). Whether `/verify` accepts a native HBAR transfer is unconfirmed. Only a hosted `/verify` answer for a signed native HBAR payment of one order can settle this; that needs the funded test, which is not approved.
3. **No real hosted verifier answer exists** for native HBAR on either facilitator, so the readiness report cannot reach `native_hbar_verified` from real evidence. It reaches `advertised`.
4. **Mirror settlement** is out of scope of the readiness report (`proof_levels.mirror_settlement` is `not_checked`); `reconcile-order` covers it after a real settlement.

Repeat the discovery check without a key or a wallet:

```
curl -s https://api.blocky402.com/supported
curl -s https://facilitator.amnt.io/supported
node packages/payments/provider-readiness-report.ts blocky402 0.0.10571514
node packages/payments/provider-readiness-report.ts amnt
```

Expected: both exit 3 (`advertised`), `financial.transactions_submitted` 0, `proof_levels.hosted_verify` `none`.

See the [refreshed discovery evidence and official SDK self-host plan](../../deploy/web/native-hbar-self-host.md) for a path independent of hosted Blocky402 credentials.

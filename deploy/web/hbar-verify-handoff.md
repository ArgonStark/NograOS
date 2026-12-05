# Hosted HBAR verify: operator command and handoff

One order, native HBAR on `hedera:mainnet`, from the public quote to a saved hosted `/verify` answer. Nothing here settles, and nothing in this file is a secret. The wallet signature, the Blocky402 key and the evidence file stay in private files on the operator's machine and never go into a PR or a chat. Written 2026-12-05 from the code on `main`.

## What the path is, from the code and the provider pages

| Item | Value | Source |
|---|---|---|
| Network and asset | `hedera:mainnet`, asset `0.0.0` (native HBAR, tinybar) | order terms in `runtime/extraction-verify-preflight.ts` |
| Blocky402 verify | `POST https://api.blocky402.com/verify`, body `{x402Version: 2, paymentPayload, paymentRequirements}` | [API reference](https://blocky402.com/docs/api-reference/), `packages/payments/hosted-facilitator.ts` |
| Blocky402 fee payer | `0.0.10571514`, from `GET /supported` and pinned in the checkout | [Networks](https://blocky402.com/docs/networks/) |
| Blocky402 access | mainnet needs `X-Api-Key`; the client reads it from the environment variable `BLOCKY402_API_KEY` | API reference; `hosted-facilitator.ts` |
| AMNT verify | `POST https://facilitator.amnt.io/verify`, fee payer `0.0.10774954`, no key; documentation describes USDC, native HBAR unconfirmed | [AMNT documentation](https://x402directory.com/docs/facilitator) |
| Amount, recipient, ceiling, expiry, order id | taken from the admitted order and its saved challenge; the preflight compares each with what the wallet signed | `recordExtractionVerifyEvidence` |

## Operator sequence (one approved order)

Run from the repository root. `ORDERS_DB`, `ORDER_ID`, `BUYER_ORIGIN`, `ORDER_JSON`, `BUYER_SESSION` and the private paths are the operator's own.

1. **Readiness before anything:** `node runtime/extraction-readiness-cli.ts "$ORDERS_DB" "$ORDER_ID" blocky402 "$READINESS_FILE"`. Exit 1 with `waiting_for_verify_evidence` is the expected state at this point.
2. **Quote and unsigned challenge** (the buyer, with their own bearer in their private session file): `node packages/payments/market-buyer.ts inquire "$BUYER_ORIGIN" "$ORDER_JSON" "$BUYER_SESSION"`. This returns the order id, the deadline and the unsigned 402. If the answer is 409, refresh sizing and retry with the same input and session before the deadline.
3. **Signature** (the wallet holder, privately): sign the exact saved challenge with the wallet flow and save the single base64 `Payment-Signature` value in a new file with mode `0600`. This step needs the wallet holder's explicit authorization for this order. The assistant does not sign.
4. **Hosted verify only:** `BLOCKY402_API_KEY=... node runtime/extraction-verify-preflight-cli.ts "$ORDERS_DB" "$ORDER_ID" blocky402 "$PRIVATE_SIGNATURE_FILE" "$PRIVATE_EVIDENCE_FILE" --hosted-verify` (the key from the operator's environment). Exit 0 and `{"scope":"hosted_verify_only","status":"evidence_saved"}` mean the provider's `isValid: true` answer was saved. Other statuses name the failure without provider text: `challenge_unavailable`, `quote_expired`, `challenge_mismatch`, `proof_mismatch`, `evidence_output_unavailable`, `verifier_unavailable`, `verifier_rejected`, `challenge_changed`.
5. **Readiness again** with `verifyEvidenceFile` pointing at the evidence. The provider gate can turn ready; `checkout_closed` stays until the owner approves checkout.

`/verify` moves no money. `/settle` is a different call and is not run by any command above.

## Handoff package for Argon and the wallet holder

Send privately, never through GitHub or chat: `ORDER_ID`, the deadline (unix seconds) from the quote, the unsigned challenge for that order, the exact command of step 4 with the private paths left empty, and this file. Expect back only a status line (`evidence_saved` or the failure code). The signature file and the evidence file are not returned; the evidence file is read by the readiness command on the operator's machine.

Report fields to record next to the status: network `hedera:mainnet`; fee payer and verify path from the table above; deadline and the time of the observation (UTC); the documentation page that names the path.

## Question for Blocky402 (to be sent by the Lead or the owner)

> Does the hosted mainnet API at https://api.blocky402.com accept native HBAR (asset 0.0.0) payments on hedera:mainnet in `/verify` and `/settle` today, with fee payer 0.0.10571514 as advertised by `/supported`? The Authentication page still says mainnet is "Coming Soon" while the Networks page lists hosted mainnet as operational. How is a mainnet `X-Api-Key` issued, and are there limits that matter for a first single-order test?

## Where the gate stands

| Gate | State |
|---|---|
| Public discovery of the network and fee payer | open to read; both providers advertise `hedera:mainnet` `exact` with the pinned fee payers |
| Blocky402 confirmation that native HBAR is accepted in production | **not obtained**; needs an answer to the question above |
| A mainnet `BLOCKY402_API_KEY` | **not available to the assistant**; held by the Lead or the owner |
| A wallet-holder signature for this order | **not available**; needs explicit authorization for one order |
| Hosted `/verify` evidence for the order | **none**; produced only by step 4 |
| Mirror settlement and delivery | out of scope until a real settlement exists; the site stays quote-only |

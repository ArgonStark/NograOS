# Hosted inference for external buyers

NograOS sells hosted text generation in native HBAR on Hedera Mainnet. The public model directory at `/market/hosted-models.json` describes available technologies. NograOS publishes purchase terms for its admitted models through `GET /api/mainnet/inference/offer`. Each entry in `models` identifies the canonical model, exact price in tinybar, recipient, facilitator fee payer, prompt and output limits, expiry and current availability. Prompts are processed externally when an authorized invoice is fulfilled.

## Buyer agent

Begin with an independently obtained seller HTTPS origin, recipient and fee payer. The public offer is `GET /api/mainnet/inference/offer`. Choose the exact canonical ID in `models` and check its availability, limits, amount, expiry, network and asset. The seller's offer describes current terms. Your own wallet's recipient, maximum tinybar and trusted Mainnet node IDs govern authorization.

1. Generate a private random 32-byte result token encoded as 64 lowercase hex characters and an order ID beginning with `mn_` (up to 64 characters total). Retain both for recovery. Use `Authorization: Bearer <token>` for quote, payment and result requests. Keep the token out of URLs and logs.
2. Submit `POST /api/mainnet/inference/quotes` as JSON with exactly these fields. Replace the illustrative public account and budget with the buyer's own terms.

   ```json
   {"version":2,"network":"hedera:mainnet","asset":"0.0.0","service_id":"text-inference","order_id":"mn_example","buyer_account":"0.0.1234","model":"anthropic/claude-haiku-4.5","prompt":"Describe Earthrise in one sentence.","max_output_tokens":32,"max_amount_atomic":"10000000"}
   ```

3. Check the returned URLs against the expected HTTPS origin and exact paths `/api/mainnet/inference/orders/{order_id}/payment` and `/api/mainnet/inference/orders/{order_id}/result`. Disable redirects. Empty-POST to the payment URL to obtain the 402 challenge. Pass this response and the buyer's independent terms to `prepareBuyerPaymentDraft` from `packages/payments/buyer-draft.ts`, with explicit `network: 'hedera:mainnet'`. Verify the draft's network, memo, recipient, fee payer, amount, budget and expiry with the buyer's wallet or its scoped authorization policy.
4. Only after wallet authorization, have the buyer's local signer sign the frozen transaction. Encode the signed transaction bytes in base64. Add `payload: { transaction: <base64> }` to the draft's envelope, base64-encode its JSON, and empty-POST it in `PAYMENT-SIGNATURE` with the original bearer. If the response is lost, reuse that exact envelope and order. The server verifies the buyer's signed debit through the existing Hedera adapter.
5. Poll the result URL with the original bearer. A 202 means the Mainnet debit, seller credit and memo are awaiting confirmation. A 200 contains the result, usage, output SHA-256 and settled receipt. A 503 carrying `delivery_requires_reconciliation` identifies an existing paid invoice that needs operator review. Keep its transaction ID. Retrieving the same result reuses the saved output.

## Operator

Run Node 24, Python 3 and the locked dependencies from `packages/payments`. Use a dedicated owner-only database directory, a funded service-scoped supplier key and the private Mainnet facilitator credential. Supply these environment variables via service credentials.

| Variable | Value |
|---|---|
| `NOGRA_HOSTED_ORIGIN` | Exact public HTTPS origin |
| `NOGRA_HOSTED_RECIPIENT`, `NOGRA_HOSTED_FEE_PAYER` | Distinct canonical Mainnet seller and Blocky402 fee-payer accounts |
| `NOGRA_HOSTED_MODEL_ROSTER`, `NOGRA_HOSTED_MODEL_CATALOG` | Operator-owned private roster file and local copy of the public hosted-model catalog. Both are regular JSON files. |
| `NOGRA_HOSTED_MIN_TINYBAR` | Merchant's minimum invoice price, accounting for HBAR conversion, supplier costs and margin. |
| `NOGRA_HOSTED_PRICE_TINYBAR` | Legacy single-model price when no operator roster is configured. |
| `NOGRA_HOSTED_PRICE_VALID_UNTIL` | Unix seconds for the operator's reviewed price expiry. New orders require 181–900 seconds remaining. Refresh the rate and restart before expiry to continue selling. |
| `NOGRA_HOSTED_BUDGET_MICROUSD` | Lifetime supplier expense ceiling as a positive integer in micro-USD |
| `NOGRA_OPENROUTER_KEY`, `BLOCKY402_API_KEY` | Supplier and facilitator keys held by the service |

The private roster shape below illustrates two independent policy records. These example prices and caps require operator review before use.

```json
{"version":1,"models":[
  {"model":"anthropic/claude-haiku-4.5","provider":"anthropic","provider_name":"Anthropic","input_usd_per_million":"1","output_usd_per_million":"5","context_tokens":200000,"max_prompt_bytes":8192,"max_output_tokens":256,"reserve_microusd":20000,"amount_atomic":"10000000"},
  {"model":"openai/gpt-4.1-mini","provider":"openai","provider_name":"OpenAI","input_usd_per_million":"0.4","output_usd_per_million":"1.6","context_tokens":32768,"max_prompt_bytes":2048,"max_output_tokens":64,"reserve_microusd":1500,"amount_atomic":"5000000"}
]}
```

Every roster model must appear as text chat in the supplied NograOS catalog. The buyer selects a model ID; only the private operator policy can choose the service endpoint's routing pin and spending limits. Scoping is limited to synchronous text chat. The route and authentication destination are fixed in the worker. Requests enforce one provider, required parameters, price ceilings, zero per-request charges and no fallback. Each reservation covers the rounded-up price of the prompt-byte allowance plus 64 framing tokens and the capped completion. Use a paid-tier inference key with a finite remaining allowance that covers the merchant budget. The owner verifies the commercial account balance separately before enabling sales. Keep its management credential outside the service.

```sh
umask 077
node runtime/hosted-market.ts serve /absolute/private/mainnet/hosted.sqlite 4299
```

The service binds loopback and checks the public seller account, facilitator fee-payer advertisement, OpenRouter key metadata and the upstream route and prices before serving. Route only the listed paths through the authorized HTTPS proxy, preserve the origin's Host header and replace `X-Nogra-Peer` with the authenticated proxy peer address. Keep request headers, buyer input and results private. Storage admission is bounded at 1,024 invoices; keep the accounting database across restarts. A new database starts a new supplier budget.

Every confirmed sale requires a distinct signed buyer debit and Mainnet Mirror match for the exact order memo, native HBAR amount, fee payer and recipient. A local recovery loop also checks paid orders after client disconnects. The worker stores a supplier reservation before its single call. Reconcile interrupted, uncertain or failed calls with the provider before handling delivery or refunds. The operator's upstream key should have its own credit cap. A supplier error after dispatch can carry a charge. The quote freezes its policy, price, recipient and fee payer together. Existing invoices keep that commitment through roster changes. The worker checks the same saved policy in the transaction that claims the single upstream call. The offer expiry governs new authorizations. Previously paid orders can finish under their original upstream ceilings. A declined or ambiguous upstream delivery requires private reconciliation. Existing single-model orders and requests using the old alias remain readable.

## Public revenue evidence

`GET /api/mainnet/inference/revenue` exposes the sum of gross tinybar for this hosted market's delivered, independently classified sales and their Mainnet Mirror and HashScan transaction links. To publish an invoice, first verify independent buyer identity, confirm permission to publish the order ID and transaction, and supply **all** operator-owned accounts to the local command.

```sh
node runtime/hosted-market.ts publish-independent /absolute/private/mainnet/hosted.sqlite ORDER_ID TX_ID BUYER_ACCOUNT OWNED_ACCOUNT [OTHER_OWNED_ACCOUNTS...]
```

Chain data establishes the transfer. External buyer classification is an operator attestation, and delivery is an off-chain worker record. Gross receipts exclude testnet, internal, unclassified and undelivered orders. The report's scope is this database; broader company revenue and net profit require separate reconciliation.

For the isolated local JSON service, use the [Testnet buyer protocol](../../deploy/web/testnet-json-market.md). The Testnet listener, database marker, settlement route, worker and accounts are separate. A Testnet payment cannot start hosted provider inference. This document describes the staged source. A production origin, funded supplier account and live external purchase require separate deployment evidence.

For a read-only evidence deployment, run `node runtime/hosted-revenue.ts /absolute/private/mainnet/hosted.sqlite https://nograos.com 4296` and forward only `GET /api/mainnet/inference/revenue` to that loopback port. This entry point needs no wallet or provider credential. It opens the existing database read-only, verifies the network marker and joins every classified receipt to its settled payment and matching completed supplier output. Missing, mismatched and unavailable sources produce HTTP 503 with `evidence_unavailable`; they never create a database.

## Investigate a paid order with a missing result

An operator on the ledger host can inspect one order through a read-only command. Supply the private database path, order ID, original Mainnet payment transaction ID in `account@seconds.nanoseconds` form, and independently pinned merchant account. An optional fifth argument identifies an existing reimbursement transaction.

```sh
node runtime/hosted-refund-preview.ts ABSOLUTE_PRIVATE_DB ORDER_ID ORIGINAL_PAYMENT_TX MERCHANT_ACCOUNT [PRIOR_REFUND_TX]
```

The command reads two consistent snapshots, one on each side of the official Mainnet Mirror check. It binds the payment channel, exact HBAR principal, payer, buyer, merchant, order memo, consensus time and the worker's saved spend record. A changed ledger returns `state_changed`. Repeat the command against the current ledger. The output contains no buyer prompt, authorization token, supplier response, signing material or transaction bytes.

- `delivery_evidence_present` means a completed or partial output, delivery digest or published sale is present. For a completed response lost in transit, the buyer can retrieve the original result using the existing authenticated result URL.
- `investigate_supplier` means dispatch is reserved or uncertain. Reconcile the original supplier request without initiating another generation. `delivery_state_unresolved` means the failed dispatch could not be established.
- `failed_delivery_review` includes the merchant, original buyer, principal in tinybar and a stable reimbursement memo for human review. The buyer's original network fee is excluded. Confirm non-delivery and check the merchant's complete reimbursement records by order and source transaction before proceeding separately.
- `already_refunded` means the supplied reimbursement transaction independently matches a later successful merchant-to-buyer payment for the same principal and memo. Payments with another memo or processor require separate accounting checks. Omitting the optional transaction ID leaves previous reimbursement status unknown.

Replaying a review produces the same reference for the same source payment. The command creates no refund authorization, modifies no ledger records, and has no signer or broadcast operation.

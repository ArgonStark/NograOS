# Hosted inference for external buyers

The staged Mainnet market serves the `openrouter-haiku45` alias through OpenRouter's Anthropic endpoint for `anthropic/claude-haiku-4.5`. The seller pins the origin, receiving account, facilitator fee payer, gross HBAR price, minimum acceptable HBAR price and aggregate supplier budget. One call accepts up to 8,192 UTF-8 bytes and 256 output tokens. Each call reserves 20,000 micro-USD against the lifetime budget. OpenRouter requests carry price ceilings of $1 per million input tokens, $5 per million output tokens and $0 per request. A paid prompt goes to OpenRouter and its Anthropic provider.

## Buyer agent

Begin with an independently obtained seller HTTPS origin, recipient and fee payer. The public offer is `GET /api/mainnet/inference/offer`. Check `available`, `network`, `asset`, `upstream_model`, the amount and the expiry. The seller's offer describes current terms. Your own wallet's recipient, maximum tinybar and trusted Mainnet node IDs govern authorization.

1. Generate a private random 32-byte result token encoded as 64 lowercase hex characters and an order ID beginning with `mn_` (up to 64 characters total). Retain both for recovery. Use `Authorization: Bearer <token>` for quote, payment and result requests. Keep the token out of URLs and logs.
2. Submit `POST /api/mainnet/inference/quotes` as JSON with exactly these fields. Replace the illustrative public account and budget with the buyer's own terms.

   ```json
   {"version":2,"network":"hedera:mainnet","asset":"0.0.0","service_id":"text-inference","order_id":"mn_example","buyer_account":"0.0.1234","model":"openrouter-haiku45","prompt":"Describe Earthrise in one sentence.","max_output_tokens":32,"max_amount_atomic":"10000000"}
   ```

3. Check the returned URLs against the expected HTTPS origin and exact paths `/api/mainnet/inference/orders/{order_id}/payment` and `/api/mainnet/inference/orders/{order_id}/result`. Disable redirects. Empty-POST to the payment URL to obtain the 402 challenge. Pass this response and the buyer's independent terms to `prepareBuyerPaymentDraft` from `packages/payments/buyer-draft.ts`, with explicit `network: 'hedera:mainnet'`. Verify the draft's network, memo, recipient, fee payer, amount, budget and expiry with the buyer's wallet or its scoped authorization policy.
4. Only after wallet authorization, have the buyer's local signer sign the frozen transaction. Encode the signed transaction bytes in base64. Add `payload: { transaction: <base64> }` to the draft's envelope, base64-encode its JSON, and empty-POST it in `PAYMENT-SIGNATURE` with the original bearer. If the response is lost, reuse that exact envelope and order. The server verifies the buyer's signed debit through the existing Hedera adapter.
5. Poll the result URL with the original bearer. A 202 means the Mainnet debit, seller credit and memo are awaiting confirmation. A 200 contains the result, usage, output SHA-256 and settled receipt. A 503 carrying `delivery_requires_reconciliation` identifies an existing paid invoice that needs operator review. Keep its transaction ID. Retrieving the same result reuses the saved output.

## Operator

Run Node 24, Python 3 and the locked dependencies from `packages/payments`. Use a dedicated owner-only database directory, a service-scoped OpenRouter key and the private Blocky402 Mainnet API credential. Supply these environment variables via service credentials.

| Variable | Value |
|---|---|
| `NOGRA_HOSTED_ORIGIN` | Exact public HTTPS origin |
| `NOGRA_HOSTED_RECIPIENT`, `NOGRA_HOSTED_FEE_PAYER` | Distinct canonical Mainnet seller and Blocky402 fee-payer accounts |
| `NOGRA_HOSTED_PRICE_TINYBAR`, `NOGRA_HOSTED_MIN_TINYBAR` | Approved invoice amount and merchant floor, accounting for HBAR/USD conversion, costs and margin |
| `NOGRA_HOSTED_PRICE_VALID_UNTIL` | Unix seconds for the operator's reviewed price expiry. New orders require 181–900 seconds remaining. Refresh the rate and restart before expiry to continue selling. |
| `NOGRA_HOSTED_BUDGET_MICROUSD` | Lifetime supplier expense ceiling as a positive integer in micro-USD |
| `NOGRA_OPENROUTER_KEY`, `BLOCKY402_API_KEY` | Supplier and facilitator keys held by the service |

```sh
umask 077
node runtime/hosted-market.ts serve /absolute/private/mainnet/hosted.sqlite 4299
```

The service binds loopback and checks the public seller account, facilitator fee-payer advertisement, OpenRouter key metadata and the upstream route and prices before serving. Route only the listed paths through the authorized HTTPS proxy, preserve the origin's Host header and replace `X-Nogra-Peer` with the authenticated proxy peer address. Keep request headers, buyer input and results private. Storage admission is bounded at 1,024 invoices; keep the accounting database across restarts. A new database starts a new supplier budget.

Every confirmed sale requires a distinct signed buyer debit and Mainnet Mirror match for the exact order memo, native HBAR amount, fee payer and recipient. A local recovery loop also checks paid orders after client disconnects. The worker stores a supplier reservation before its single call. Reconcile interrupted, uncertain or failed calls with the provider before handling delivery or refunds. The operator's upstream key should have its own credit cap. A supplier error after dispatch can carry a charge. An expired rate on an already paid invoice may be refreshed at the same buyer price.

## Public revenue evidence

`GET /api/mainnet/inference/revenue` exposes the sum of gross tinybar for this hosted market's delivered, independently classified sales and their Mainnet Mirror and HashScan transaction links. To publish an invoice, first verify independent buyer identity, confirm permission to publish the order ID and transaction, and supply **all** operator-owned accounts to the local command.

```sh
node runtime/hosted-market.ts publish-independent /absolute/private/mainnet/hosted.sqlite ORDER_ID TX_ID BUYER_ACCOUNT OWNED_ACCOUNT [OTHER_OWNED_ACCOUNTS...]
```

Chain data establishes the transfer. External buyer classification is an operator attestation, and delivery is an off-chain worker record. Gross receipts exclude testnet, internal, unclassified and undelivered orders. The report's scope is this database; broader company revenue and net profit require separate reconciliation.

For the isolated local JSON service, use the [Testnet buyer protocol](../../deploy/web/testnet-json-market.md). The Testnet listener, database marker, settlement route, worker and accounts are separate. A Testnet payment cannot start hosted provider inference. This document describes the staged source. A production origin, funded supplier account and live external purchase require separate deployment evidence.

For a read-only evidence deployment, run `node runtime/hosted-revenue.ts /absolute/private/mainnet/hosted.sqlite https://nograos.com 4296` and forward only `GET /api/mainnet/inference/revenue` to that loopback port. This entry point needs no wallet or provider credential. It opens the existing database read-only, verifies the network marker and joins every classified receipt to its settled payment and matching completed supplier output. Missing, mismatched and unavailable sources produce HTTP 503 with `evidence_unavailable`; they never create a database.

# Hedera x402 payment adapter

## Mainnet capability check

An unauthenticated GET to [Blocky402 mainnet /supported](https://api.blocky402.com/supported) returned HTTP 200 on 2026-12-03 at 21:53:14 Tehran time (18:23:14 UTC). The response advertised x402 v2, scheme `exact`, network `hedera:mainnet`, fee payer `0.0.10571514`, the same account as the sole `hedera:*` signer, and the `bazaar` extension.

This verifies public capability discovery. The [API reference](https://blocky402.com/docs/api-reference/) documents an `X-Api-Key` for hosted mainnet. Hosted verify and settle access, supported assets in practice, and consensus settlement remain pending. The [networks page](https://blocky402.com/docs/networks/) lists native HBAR and HTS tokens. The [Hedera reference demo](https://github.com/hedera-dev/x402-inference-pay-per-request-poc) uses testnet.

Before opening an order, run the preflight from the repository root with the fee payer pinned in your deployment. This example uses the pin from the observation above.

```sh
node packages/payments/facilitator-preflight.ts 0.0.10571514
```

The command sends one unauthenticated GET with a five-second deadline for headers and body. Exit 0 (`matched`) requires exactly one v2 `exact` kind on `hedera:mainnet` whose `extra.feePayer` matches the pin and is the sole advertised `hedera:*` signer. Exit 1 means discovery failed or disagreed with the pin. A consistent new account reports `fee_payer_changed` with expected and advertised IDs. Conflicting signer evidence reports `ambiguous_signers`, duplicate matching kinds report `ambiguous_kind`, and an expired deadline reports `timeout`. Exit 2 means invalid arguments. A match establishes only the public advertisement at lookup time. Asset acceptance, hosted authorization and settlement require separate evidence.

## Run the mocked endpoint

Use Node.js 24 or newer with native TypeScript stripping and SQLite. From the repository root, install the pinned protobuf and SDK dependencies, then run the offline suite:

```sh
npm --prefix packages/payments ci --ignore-scripts --no-audit --no-fund && npm --prefix packages/payments test
```

The example calls the Fetch-style handler with an empty `POST https://worker.example/jobs/job-001`. Expect HTTP 402 with a base64 `PAYMENT-REQUIRED` header and a JSON x402 v2 challenge. The mock echoes the challenge's resource and accepted terms in `PAYMENT-SIGNATURE` with a simulated signed order memo. Expected paid response:

```json
{"order_id":"job-001","network":"hedera:mainnet","asset":"0.0.0","amount_atomic":"9007199254740993","recipient":"0.0.1234","status":"settled","transaction_id":"0.0.10571514@1796323950.000000001"}
```

## Prepare a buyer payment draft offline

### Inquire and retrieve results

On Linux or macOS with Node 24, install the locked package dependencies and run the buyer CLI from the repository root. Start with the [example order](../../contracts/examples/order.json) and set `max_amount_atomic` to your own ceiling in tinybar.

```sh
npm --prefix packages/payments ci
session_dir=$(mktemp -d)
node packages/payments/market-buyer.ts inquire https://nograos.com ./order.json "$session_dir/session.json"
node packages/payments/market-buyer.ts result "$session_dir/session.json"
```

`inquire` assigns a fresh order ID and saves the bearer in a mode-0600 session file before sending the quote. Repeat with the same origin, input file bytes and session file after a timeout or capacity conflict. Use a fresh session file for each new order. Keep the file private and retain it to read the result. The CLI accepts HTTPS and permits HTTP on literal IPv4 loopback for local fixtures. It uses fixed paths at the saved origin and rejects redirects.

The CLI checks the quote against the ceiling and checks a 402 challenge against the quote amount, resource URL and order ID. It shows the advertised `checkout_mode` and terms. `challenge-only` means the gateway is offering an unsigned preview. `result` checks once per invocation. Its 404 covers a missing, pending or inaccessible result. Exit 0 means a valid challenge or delivered result, exit 1 means an unavailable or rejected operation, and exit 2 means invalid command usage. The client uses unsigned requests throughout. [Buyer gateway contract](../../deploy/web/buyer-gateway.md)

### Quote a text-inference order

Use the [version 2 quote example](../../contracts/examples/text-inference-quote.json) with the same CLI. Replace its prompt and tinybar ceiling with your own. The example uses `nogra-local` and a cap of 32 output tokens.

```sh
session_dir=$(mktemp -d)
node packages/payments/market-buyer.ts inquire https://nograos.com contracts/examples/text-inference-quote.json "$session_dir/session.json"
node packages/payments/market-buyer.ts result "$session_dir/session.json"
```

In v2, `inquire` returns the price and `inference_capacity` without requesting checkout. A quote within budget exits 0 even when capacity is unavailable. Retry with the same input bytes, origin and session file. `result` verifies the typed output, reported usage and UTF-8 SHA-256 before printing them. [Public inference quote contract](../../contracts/order-v1.md#text-inference-quotes)

### Prepare an unsigned payment draft

Use `prepareBuyerPaymentDraft` from `buyer-draft.ts` with the actual HTTP 402 response. It reads the base64 x402 v2 `PAYMENT-REQUIRED` header. The caller must independently obtain the exact resource URL and order ID from its admission, the merchant recipient and facilitator fee-payer account IDs from trusted configuration, the buyer's own numeric debit account, a positive tinybar spending ceiling as a decimal string, and the intended mainnet node account IDs. Copying these expectations from the challenge would let the sender choose both sides of the comparison.

```ts
import { prepareBuyerPaymentDraft } from './buyer-draft.ts';

const draft = prepareBuyerPaymentDraft(response, {
  resourceUrl: admission.resourceUrl,
  orderId: admission.orderId,
  payTo: merchantAccount,
  feePayer: facilitatorAccount,
  maxTinybar: buyerBudget,
  buyerAccount,
  nodeAccountIds: trustedMainnetNodes,
});
const unsignedBytes = draft.transaction.toBytes();
```

The supported quote is a single `exact` native HBAR payment on `hedera:mainnet`. The amount debited is the quoted amount, up to the ceiling. The SDK generates a fresh transaction ID under the facilitator fee payer and freezes a transfer for the specified nodes. Review `draft.review` before passing the unsigned bytes to an external signer. It includes the order memo, debit and credit accounts, amount, budget, fee payer, transaction ID, duration and nodes.

After an external signer returns the partially signed SDK transaction bytes, the x402 payment object is `{ ...draft.envelope, payload: { transaction: Buffer.from(signedBytes).toString('base64') } }`. The `PAYMENT-SIGNATURE` header is the base64 encoding of that object's UTF-8 JSON. Preserve that exact header for retries. Each new draft has a fresh transaction ID. The draft builder accepts no keys and performs no network I/O.

## Verify an outgoing buyer payment for the Ledger

Keep the original `draft.review` created from the buyer's independently checked admission and pinned accounts. Pass it and the specific transaction ID under review to the read-only verifier.

```ts
import { verifyBuyerExpense } from './buyer-expense.ts';

const result = await verifyBuyerExpense(draft.review, transactionId);
```

A confirmed result contains `evidence.kind = "buyer_payment"`, the network, asset, order ID, canonical transaction ID, buyer, recipient, facilitator fee payer, principal in `amount_atomic` as a decimal tinybar string, consensus timestamp and public Mirror Node `ref`. The same confirmed result supplies a ready-to-use `cost_item` for the revenue report. Service delivery, supplier independence and profit each require separate evidence. Calling the verifier writes no ledger entry.

After the operator selects the local sale by its own `order_id` and incoming `transaction_id`, append `result.cost_item` to that sale’s `costs.items` in the evidence manifest. The item contains the observed buyer debit as a positive decimal tinybar string, the Mirror Node URL as `ref`, and the stable ID `buyer-payment:<network>:<outgoing transaction ID>`. Before adding the item, check existing allocations for the same Mirror transaction ID, nonce and scheduled flag. If the debit was recorded manually, reconcile its attribution and use either the existing allocations or the verifier item. The report rejects a mix of both across the manifest. Replaying the verifier item counts once within that sale. The report rejects assignment of the same item to another sale. An unverified result has no cost item. Use `costs.complete: false` until the operator separately attests full coverage.

The verifier uses one credential-free mainnet GET. It binds a single successful parent crypto transfer to the draft ID and order memo and requires one exact buyer debit and one equal seller credit. The separate facilitator account in the transaction ID must cover the reported transaction fee. Remaining credits must sum to that fee. Outgoing proof requires explicit `is_approval: false` on every HBAR leg and an explicit empty `staking_reward_transfers` array. The official detail query includes the assessed-fee table. When it finds zero rows the serializer omits `assessed_custom_fees` from the single-key `transactions` response. This detail shape or an explicitly empty assessed-fee array establishes zero assessed fees. A missing fee field on a list response, a null value or a nonempty array leaves the transfer unverified. [Detail query](https://github.com/hiero-ledger/hiero-mirror-node/blob/066381d44dc65f705f7a38dded439151667b8c08/rest/transactions.js#L735-L753) · [Serializer](https://github.com/hiero-ledger/hiero-mirror-node/blob/066381d44dc65f705f7a38dded439151667b8c08/rest/transactions.js#L103-L111) · [Detail response](https://github.com/hiero-ledger/hiero-mirror-node/blob/066381d44dc65f705f7a38dded439151667b8c08/rest/transactions.js#L964-L975). Split buyer or seller legs, overlapping account roles, approvals, staking rewards, assessed custom fees and paginated responses fall outside this verifier's evidence rules. Missing, ambiguous or mismatched proof returns `{ status: 'unverified', evidence: null }`. The response fields follow the [Mirror Node transaction schema](https://github.com/hiero-ledger/hiero-mirror-node/blob/main/rest/api/v1/openapi.yml).

Run the buyer evidence tests with the fixture reader from the repository root:

```sh
node --test --test-isolation=none packages/payments/buyer-expense.test.ts
python3 -B packages/payments/test_realized_revenue.py RevenueCLI.test_verified_buyer_debit_flows_once_to_operator_selected_sale -v
```

## Integration contract

Create a server-side quote once per order and keep its terms stable. The example uses HBAR (`0.0.0`) and expresses its price in tinybars as a decimal string. The client must sign a Hedera transaction with the stable order ID in its memo. The injected verifier must validate the signed transfer against the server requirements, read the memo from the signed transaction, and provide its canonical Hedera transaction ID. An echoed `accepted.extra.orderId` alone is insufficient. See the [Hedera exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md) for wire and transfer validation rules.

Share one persistent SQLite database across endpoint workers. The order, canonical transaction ID, and independently authenticated signed buyer debit account are recorded together before settle is called. Clients should replay the original header verbatim. Pending attempts return HTTP 202 and the normalized receipt.

## Independent confirmation for hosted checkout

The existing `--hosted-blocky402` and `--hosted-amnt` modes in `runtime/checkout-http.ts` require independent confirmation from the pinned Hedera Mainnet Mirror Node before a new order can settle or reach delivery. The merchant and provider fee payer, worker profile pin, and existing capacity and readiness conditions still apply. The challenge-only listener still rejects signed payment requests. Embedded offline fixtures pass an injected Mirror reader to exercise the production behavior, or omit it to exercise the original fixture response.

For each new hosted payment, the same database transaction stores the signed buyer binding and a matching `payment_mirror_receipts` row. `provider_success` records an exact, authenticated provider response as a submission hint. The receipt's `consensus_timestamp` starts empty and is persisted atomically with settlement after the independent Mirror match. Delivery requires both the matching transaction and its consensus timestamp when the order has this record. Neither field changes the public receipt schema or establishes an independent buyer or realized profit on its own.

An unindexed or mismatched transaction returns HTTP 202 without `PAYMENT-RESPONSE`. Retrying the identical signed header checks only the saved transaction with Mirror and never resubmits it to the facilitator. A mismatched replay cannot start a Mirror read. Once the receipt is stored, later retries return it without external calls. This works even if the provider is unavailable on retry. Older rows retain their existing replay status and do not gain retroactive evidence.

## Reconcile a pending native HBAR payment

Call `reconcilePayment(db, orderId, readMirror)` from the worker or an internal reconciliation job. Use the same initialized database as the endpoint. The injected reader accepts a GET Request for the public mainnet Mirror Node and returns a Response. For integration it can delegate to Fetch; tests return in-memory responses. The caller needs only the order ID. The adapter loads the saved quote, transaction ID, and buyer binding. An order without a recorded attempt returns null.

The [official Mirror Node OpenAPI](https://github.com/hiero-ledger/hiero-mirror-node/blob/main/rest/api/v1/openapi.yml) specifies a transaction list with a Mirror-formatted `transaction_id`, `nonce`, `scheduled`, `name`, `result`, `consensus_timestamp`, `memo_base64` and native `transfers` containing `account` and signed 64-bit `amount`. Reconciliation requires a single matching successful top-level crypto transfer with the signed order memo, exact direct debit from the authenticated buyer, and matching direct credit to the seller. The fee payer is distinct and covers exactly the network fees in the same record. Amounts are read as signed 64-bit integers from the original JSON tokens.

A 404, malformed or ambiguous result, failed transaction, or mismatched quote keeps the attempt pending. Duplicate-submission fee records, scheduled records and child records cannot count as payment. A confirmed match persists the settled state. Subsequent reconciliation returns the saved receipt without another Mirror Node read, and a replay of the original payment returns it with HTTP 200. This path makes no facilitator call. The worker must schedule retries for pending orders. Native HBAR is the supported reconciliation asset.

## Reconcile one known order

From the repository root with Node.js 24+, run:

```sh
node packages/payments/reconcile-order.ts /path/to/orders.sqlite3 sample-001
```

Supply the existing shared payment database and the admission order ID. The command opens SQLite in read-write, existing-file-only mode. For a pending native HBAR attempt it makes one public mainnet Mirror Node GET for the stored transaction ID. The request has a five-second deadline, rejects redirects, and reads at most 256 KiB. A matching consensus record updates that attempt's status to settled. An outage, timeout, or inconclusive record leaves it pending for a later invocation. Already-settled and unknown orders require no lookup. Older attempts without a persisted buyer binding retain their existing replay status. Older pending attempts remain pending and are flagged for manual review.

Standard output is a JSON object with `order_id`, `status`, and `transaction_id` (null when unavailable). The optional `buyer_binding` field identifies `legacy_unbound` attempts and `conflict` when the persisted binding disagrees with the attempt or changes during recovery. The buyer account is excluded from output. Exit 0 means the saved status is settled, including an idempotent rerun. Exit 3 means pending reconciliation. Exit 4 means there is no recorded attempt for the order. Exit 2 indicates invalid arguments and exit 1 indicates a database or stored-data error. Errors go to standard error. This command neither submits transactions nor queues deliveries.

## Provider readiness report

`provider-readiness.ts` builds a timed, read-only report for one official facilitator. It keeps three states apart:

| State | Meaning |
|---|---|
| `unavailable` | Discovery failed or disagrees with the pin, including after the bounded retries. |
| `advertised` | Public `/supported` names `hedera:mainnet`, `exact`, x402 v2 and the pinned fee payer. Nothing about acceptance is proven. |
| `native_hbar_verified` | Advertised **and** a saved hosted `/verify` answer (`isValid: true`) accepted a native HBAR payment whose terms match the contract. Only a supplied evidence record can reach this state. |

```sh
node packages/payments/provider-readiness-report.ts blocky402 0.0.10571514
node packages/payments/provider-readiness-report.ts amnt
node packages/payments/provider-readiness-report.ts blocky402 0.0.10571514 --terms terms.json --evidence evidence.json
```

Exit 0 means `native_hbar_verified`, 3 means `advertised` only, 1 means `unavailable`, 2 means invalid arguments. Each attempt is one anonymous GET with a five-second deadline and no credential. Timeouts, read errors, 429 and 5xx answers are retried up to three times with 250 ms, then 500 ms of backoff. A definitive answer (changed fee payer, ambiguous signers, missing kind, 404) is never retried.

`--terms` is a JSON object with `network`, `asset`, `recipient`, `feePayer`, `amount`, `ceiling`, `orderId`, `expiresAtUnixS` and `resultPath`. The report names every mismatch with the contract: network `hedera:mainnet`, asset `0.0.0`, canonical recipient and fee payer (different accounts, fee payer equal to the advertised one), positive int64 tinybar strings with amount not above the ceiling, an order ID of 1-64 `A-Za-z0-9_-`, an unexpired deadline, and the result path `/api/orders/{order_id}/result`. A mismatch is reported but does not change the discovery state.

`--evidence` is a record saved from a real hosted `/verify` answer: `provider`, `basis`, `observedAtUnixS`, `terms`, `response` and a `source` reference. It reaches `native_hbar_verified` (exit 0) only when all of these hold:

- `basis` is `hosted_verify_response` and `response.isValid` is the literal `true` with a canonical `payer` that differs from the recipient and the fee payer. An `operator_reported` note is shown in the report but can never raise the state above `advertised`.
- `response` has no `invalidReason` or `invalidMessage`: a "valid" answer that also reports a reason is a conflict.
- `observedAtUnixS` is not in the future, and its `terms` satisfied the contract at that time (including expiry).
- `--terms` is given and the evidence's `orderId`, `network`, `asset`, `recipient`, `feePayer`, `amount` and `resultPath` equal the order under review. Evidence without order terms cannot be bound and is not accepted.
- The order terms themselves match the contract, the provider is the one under review, and discovery is `advertised`.

The report states in `evidence.provenance` that the record was supplied by the operator: this tool cannot prove a saved answer was really fetched. Evidence cannot lift an `unavailable` provider. The report states `financial.test_budget_tinybar: "0"`: it signs nothing, sends no payment, requests no key and never reads `BLOCKY402_API_KEY`.

`--supported-file FILE` replays a saved `/supported` body instead of calling the provider and marks the report `discovery_source: saved_file`. It exists for offline QA and the command-level tests; a live report says `live`.

Observed on 2026-12-04 at 18:38 UTC with the command above: `advertised`, fee payer `0.0.10571514`, one attempt, about one second. This does not show hosted verify or settle access, native HBAR acceptance in practice, or consensus settlement. For Blocky402 the open item is a mainnet API key accepted by `/verify`; its [networks page](https://blocky402.com/docs/networks/) lists HBAR and HTS tokens, and its [API reference](https://blocky402.com/docs/api-reference/) requires `X-Api-Key` for hosted mainnet. For AMNT the open item is hosted acceptance of an HBAR quote, because its public page describes USDC.

### Proposal for the first funded test (owner: Argon)

Not run and not authorised by this report. Suggested limits for one real native HBAR purchase of a real service, after #88 to #92 deliver a paid evidence-extraction result:

- Per order: ceiling 10,000 tinybar, the contract example. The facilitator pays the transaction fee, so the buyer's debit is the principal only; confirm that on the first transaction before a second.
- Total: 50,000 tinybar across at most five orders, fee and refunds counted separately.
- Stop at the first of: any mismatch of network, asset, recipient, fee payer or amount; a changed advertised fee payer; a `pending_reconciliation` older than ten minutes; two failed orders in a row; any debit above the ceiling; a result that is not delivered to the order's own bearer.
- No key or seed is needed from this branch. The buyer's signer stays with its owner.

## Handoff of the readiness report to Titanium

Titanium (the buyer-side verifier owner) consumes one JSON document from `node provider-readiness-report.ts (blocky402 FEE_PAYER | amnt) --terms ORDER.json [--evidence VERIFY.json]`. The contract is fixed here so both sides can test against it:

| Field | Meaning |
|---|---|
| `state` | `unavailable`, `advertised` or `native_hbar_verified`; never merged. |
| `contract.mismatches` | Order terms against the NograOS contract: network `hedera:mainnet`, asset `0.0.0`, recipient, fee payer, tinybar amount and ceiling, order id, expiry, result path. Empty means every checked field matches. |
| `evidence.accepted` and `evidence.mismatches` | The saved `/verify` answer is bound field by field to the same order (order id, network, asset, recipient, fee payer, amount, ceiling, expiry, result path). |
| `proof_levels` | `public_discovery`, `hosted_verify` and `mirror_settlement`, kept apart. `mirror_settlement` is always `not_checked` here. |
| `financial` | `signed: false`, `spent_tinybar: "0"`, `transactions_submitted: 0`. |

Exit codes: 0 verified, 3 advertised only, 1 unavailable, 2 usage.

Three kinds of proof are never the same thing:

1. A **saved test document** (a fixture or a note) can only be replayed. It is labeled `provenance: saved record supplied by the operator`.
2. A **hosted verifier answer** is the facilitator's own `/verify` response for a signed payment of this order. This report cannot prove a saved file was really fetched; it only checks that the answer is bound to the order.
3. A **Mirror settlement** is the on-ledger result after `/settle`. Reconciliation of it is done by `reconcile-order`, not by this report.

Handoff criteria for Titanium: accept a quote only when `state` is `native_hbar_verified`, `contract.mismatches` is empty, the evidence is bound to the same `order_id`, and the verifier's own response (not this report) is stored with the order. Retry and timeout behaviour is bounded: at most 5 attempts, 5 s per read, doubling delay; transient failures end as `unavailable`, never as verified.

Open gates (not closed by this repository): a Blocky402 mainnet API key accepted by `/verify`, a real hosted `/verify` answer for a native HBAR payment of one order, and the funded test approval described above. Until they exist, the best reachable state is `advertised`.

## Hosted Blocky402 binding gap

The [Blocky402 API reference](https://blocky402.com/docs/api-reference/) uses the JSON body `{x402Version: 2, paymentPayload, paymentRequirements}` for both v2 calls. A successful `/verify` documents `isValid` and `payer`. Optional `extra` and `extensions` do not specify a signed memo or pre-settlement transaction ID. Blocky402 exposes the Hedera ID as `transaction` in the `/settle` response, after submission. The [Hedera exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md) puts the partially signed transfer in base64 `paymentPayload.payload.transaction`.

Before calling settle, a production verifier must obtain the canonical transaction ID and the order memo from the signed body of those same transaction bytes, and establish that the payer signature covers both. If the serialization carries multiple transaction bodies, verify that every eligible body binds the same memo and canonical ID. The client must set the order memo before signing. An echoed `accepted.extra.orderId` is unsigned. Waiting for the hosted settlement response to learn the ID would leave an unanswered submission without a durable ID to reconcile.

A hosted verify response on its own returns HTTP 402 with no settlement claim or settlement call. Use `createSignedBodyVerifier(resolveKey, verifyHosted)` as the endpoint's `verify` callback. The resolver must return the independently trusted current public account key for the debited account on mainnet, or null if unavailable or unsupported. The hosted callback receives the serialized v2 JSON request. It must POST that body unchanged to `/verify` and return the parsed response. Load any API key from the process environment. The local adapter fixture injects the hosted response and sends no signed bytes over the network.

The binding accepts the [Hiero SDK's TransactionList format](https://github.com/hiero-ledger/hiero-sdk-js/blob/main/src/transaction/Transaction.js) with canonical `SignedTransaction` entries for distinct nodes. Every body must match apart from its node account. Each body contains one exact native HBAR debit from one numeric buyer account and one matching credit to the quoted numeric recipient. The transaction ID account is the configured facilitator fee payer. Each node body must carry exactly one 64-byte signature and the full trusted buyer key. Ed25519 uses its 32-byte public key. ECDSA uses a 33-byte compressed secp256k1 point and the compact `r || s` signature over the Keccak-256 digest of the original body bytes. The pinned Hiero SDK verifies that signature. Hosted verification must also report the same buyer account. The endpoint stores the locally proven ID before issuing its settlement call.

Unsupported inputs include legacy wire envelopes, noncanonical or ambiguous variants, other ECDSA curves, threshold or key lists, contract keys, partial key prefixes, multiple signers or debit accounts, aliases, allowances, scheduled or batch operations, HTS transfers and transfer executors. Hosted access and mainnet operation require lead-side validation. The fixtures generate disposable local keys and exercise hosted verification and settlement through mocks only.

Offline interoperability tests use disposable Ed25519 and secp256k1 keys with the Hiero SDK. The ECDSA buyer test signs the frozen multi-node transaction from `prepareBuyerPaymentDraft` and checks that the original bytes reach the injected hosted verifier and settlement transport. Settlement confirmation requires the literal JSON boolean `true`; malformed flags leave an existing attempt pending for reconciliation.

The Blocky402 quickstart demonstrates an ECDSA buyer and facilitator-funded transaction ID. For this checkout, use `prepareBuyerPaymentDraft` with your signer or an equivalent integration that sets the exact order ID as the transaction memo before freezing and signing. A generic x402 client needs that order-aware capability. The signed transaction ID must belong to the fee payer advertised for the challenge and the buyer must be the separate HBAR debit account. [Blocky402 quickstart](https://blocky402.com/docs/quickstart/) · [Hedera exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md)

## Mainnet buyer account keys

Pass `createMainnetAccountKeyResolver(fetchAccount)` from `account-key.ts` as the key resolver for `createSignedBodyVerifier`. The caller supplies Fetch or an offline fixture. The resolver uses one credential-free GET to `https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/{accountId}?transactions=false`, with redirects disabled and a five-second timeout covering headers and body. It accepts a matching canonical numeric account ID, explicit `deleted: false`, and a single documented `key` object. `ED25519` carries 32 raw bytes in hex. `ECDSA_SECP256K1` carries 33 compressed bytes in hex beginning with `02` or `03`. The resolver checks that the point is on secp256k1. See the [official account and key schema](https://github.com/hiero-ledger/hiero-mirror-node/blob/main/rest/api/v1/openapi.yml).

Missing, deleted, mismatched, ambiguous or malformed records return null. Aliases, other curves, `ProtobufEncoded` keys, composite keys, transport errors, timeouts, redirects, and non-200 responses also fail closed. The provider requests no-store and makes a fresh lookup for each verification. HTTPS protects the query in transit. Mirror Node remains an indexed view that can lag account deletion or key rotation, and this endpoint supplies no consensus proof or freshness bound for the key. Account creation, expiry, and balance timestamps do not establish when the account key was last verified.

Treat the key lookup as preflight evidence for checking the signed body. The upstream facilitator's `/verify` must authenticate the buyer against its current on-ledger key for the same transaction bytes, report that buyer, and return literal `isValid: true`. The adapter requires separate settlement confirmation before issuing a settled receipt. The offline integration test demonstrates that a valid local signature and a matching Mirror Node key cannot create a payment claim when the hosted verifier rejects the buyer.

## Opt in to hosted Blocky402

The worker must explicitly construct the transport. Configure the worker's secret environment with `BLOCKY402_API_KEY` and use the following wiring with its server quote and persistent SQLite database. Importing the package or setting the variable alone makes no request.

```ts
import { createPaymentEndpoint } from './adapter.ts';
import { createMainnetAccountKeyResolver } from './account-key.ts';
import { createBlocky402Facilitator } from './blocky402.ts';

const resolveBuyerKey = createMainnetAccountKeyResolver(fetch);
const facilitator = createBlocky402Facilitator(resolveBuyerKey, fetch);
const handlePayment = createPaymentEndpoint(quote, facilitator, db);
```

The example above uses a standalone payment ledger. For the shared admission and delivery database, pass the facilitator to `createReservedPaymentEndpoint` and configure the expected worker profile on the server. [Reserved checkout procedure](../../contracts/order-v1.md#reserve-the-local-worker-before-payment)

The two fixed HTTPS endpoints are `https://api.blocky402.com/verify` and `https://api.blocky402.com/settle`. Both accept a JSON POST with the top-level version, payment payload, and server requirements. The transport sends the credential in `X-Api-Key`. Verification requires a literal `isValid: true` and the inferred buyer in `payer`. The facilitator must authenticate the signature against the buyer's current on-ledger key. Settlement reuses the saved verification body byte for byte and confirms only literal `success: true` with the expected `network` and canonical `transaction`. When Blocky402 returns a `payer`, it must match the verified buyer. A conflicting or malformed payer leaves the original attempt pending for reconciliation. [Blocky402 API reference](https://blocky402.com/docs/api-reference/)

Requests reject redirects. Each POST has a five-second default deadline covering headers and body and a 64 KiB response limit. Use a single-attempt fetch implementation. An uncertain settlement returns HTTP 202 with the stored transaction ID. Route that order to `reconcilePayment` with the same database. Retries reuse the durable attempt after restart.

## Opt in to the AMNT mainnet facilitator

AMNT advertises x402 v2 `exact` on `hedera:mainnet` with fee payer `0.0.10774954`. Its public page documents access without an API key and describes USDC payments. Its published implementation uses the Hedera exact facilitator and permits operators to configure a minimum atomic amount and a recipient allowlist. Hosted acceptance of a particular HBAR quote, recipient and memo remains unverified. [AMNT service](https://amnt.io/facilitators/hedera-x402-facilitator) · [Public discovery](https://facilitator.amnt.io/supported) · [Provider implementation](https://github.com/BelgacemElbar/amnt-x402-facilitator/blob/80d0f7852cae33136cbf778744e53ea37d8364ed/src/app.ts)

From the repository root, `node packages/payments/facilitator-preflight.ts --amnt` checks the pinned fee payer and its matching signer with one unauthenticated GET. A changed pin requires operator review. To explicitly select this transport for new orders on a configured loopback checkout, pass `--hosted-amnt` as the listener's sole provider flag and set `NOGRA_CHECKOUT_FEE_PAYER=0.0.10774954`. The origin, merchant, worker profile, capacity and database requirements in the reserved checkout procedure also apply. The adapter sends only JSON headers to the fixed AMNT origin. [Reserved checkout procedure](../../contracts/order-v1.md#reserve-the-local-worker-before-payment)

The transport verifies the original buyer signature, signed memo and exact HBAR transfer. AMNT's verify response must name the same buyer. Confirmation requires literal success, the same buyer, mainnet and the original transaction ID. An uncertain submission stays pending. Use the same SQLite database through a provider change. Exact signed replays read the existing attempt, and a different signed transaction for that attempted order is refused. Reconciliation uses its original transaction ID.

To reproduce the offline interoperability check, install the version used by AMNT into a separate temporary npm prefix. The fixture runs the provider's actual signature and HBAR preflight code against a synthetic Mirror response, and replaces consensus submission with an in-memory counter. [AMNT dependency lock](https://github.com/BelgacemElbar/amnt-x402-facilitator/blob/80d0f7852cae33136cbf778744e53ea37d8364ed/package-lock.json)

```sh
npm ci --prefix packages/payments
amnt_test_prefix=$(mktemp -d)
npm install --prefix "$amnt_test_prefix" --ignore-scripts --no-audit --no-fund @x402/hedera@2.25.0
node packages/payments/fixtures/amnt-sdk-interop.mjs "$amnt_test_prefix"
```

## Audit settlements without a paid delivery link

From the repository root, run the following command against the shared intake, payments and dispatch database. The audit requires Node.js 24+ and uses only built-in modules.

```sh
node packages/payments/settlement-audit.ts /path/to/orders.sqlite3
```

The command opens an existing SQLite file read-only and prints a JSON report from one database snapshot. Each pending attempt appears in `pending_reconciliation`, even if its admission has expired. Settled attempts are excluded when a `paid_deliveries` row matches both their order ID and transaction ID. An unpaid demo delivery alone cannot satisfy that link.

Unlinked settlements with an approved admission at or beyond its deadline appear in `expired_admission`. Missing or unreadable admission data goes in `unknown_admission`. Other unlinked settlements appear in `settled_unlinked` with their admission state. Expiry is evaluated at `as_of_unix_s`, the audit time. The database does not record when the attempt settled.

Each row contains only the order ID, transaction ID, admission state and `amount_atomic`. Amounts come from the stored native HBAR payment quote and use decimal tinybar strings. An unavailable amount or invalid identifier is null. `missing_tables` identifies legacy or partially initialized databases so operators can interpret empty categories. The command exits with status 1 for an unreadable or nonexistent path or an incompatible schema. It performs no payment, refund or dispatch action.

## Estimate contribution before buying an input

Run with Node 24 and the locked payments dependencies from the repository root. The command reads one local JSON file up to 16 KiB and prints one estimate to stdout. [Sample input](fixtures/contribution-estimate.json)

```sh
node packages/payments/market-contribution-estimate.ts packages/payments/fixtures/contribution-estimate.json
node --test packages/payments/market-contribution-estimate.test.ts
```

Use the proposed native HBAR price as `proposed_amount_atomic` and the buyer's ceiling as `max_amount_atomic`. Both must be positive canonical tinybar strings within the signed 64-bit range. Enter `inference`, `compute`, `fees` and `supplier` under `costs`. A decimal string contributes that exact nonnegative number of tinybars. Use `"0"` for a known zero. An omitted or null cost remains unknown.

A cost in another unit can carry its asset label, its canonical `amount_atomic` and the operator-supplied rate in tinybar per source atom. For example, `{"asset":"USD-cent","amount_atomic":"3","tinybar_per_atomic":{"numerator":"5","denominator":"2"}}` contributes 8 tinybar after rounding up. Rate terms are positive canonical decimal strings. A missing or null rate on a foreign amount is `missing_rate`. Missing costs and rates leave total and contribution null and the margin band `unknown`. Aggregates and signed contributions remain exact decimal strings even beyond the signed 64-bit range.

`minimum_margin_bps` is an integer from 0 to 10,000 and measures contribution as a share of the sale price. Require at least `ceil(price * minimum_margin_bps / 10,000)` tinybar of contribution. The sample price of 6,600 minus 5,500 in costs yields 1,100 and meets the 1,500-bps minimum of 990. The margin band is `meets_minimum`, `below_minimum` or `unknown`. `decision` carries that band when inside budget and `over_budget` when price exceeds the ceiling, even if some costs are unknown. Exit 0 means the estimate was produced. Exit 2 means invalid input or an unreadable file.

For operator or agent use, take `quote.amount_atomic` from the saved [admission snapshot](../../contracts/order-v1.md#initial-admission-policy) and retain the buyer's original `max_amount_atomic`. Add current local expense assumptions before committing to a supplier. Treat the admission's `estimated_cost_atomic` as one provisional cost input if its scope matches. Allocate each expense once, including any facilitator fee borne by the merchant. Keep the existing Guard decision, deadline and capacity checks in force. Save the input assumptions with the estimate if later review is needed. The estimate reads neither the order database nor any rate service, and realized revenue continues to use completed deliveries and recorded expense evidence.

## Preview contribution for a saved Guard quote

Export one explicit order from the trusted local intake database and pass its JSON to the preview with a [cost-only file](fixtures/contribution-quote-costs.json). The exporter opens the database read-only and uses one parameterized lookup. The JSON uses the existing `order_id`, `request` and `snapshot` envelope with only the validated pricing, service and Guard fields needed by the preview. It preserves the buyer ceiling and the first Guard step. Customer content and private delivery data stay in the local database. A missing order or conflicting facts produce exit 2 with no export.

```sh
node packages/payments/quote-economics-export.ts DATABASE ORDER_ID > ADMISSION.json &&
  node packages/payments/contribution-quote-preview.ts ADMISSION.json COSTS.json
```

The preview validates the bound order IDs, service, Guard approval, native HBAR terms, buyer ceiling and original deadline. At least the saved `estimated_seconds` must remain before the deadline. The export can preserve a consistent Guard denial for review. A rejected or expired quote, insufficient time, contradictory facts or extra fields in the cost file produce exit 2 with no preview decision. The cost file accepts `minimum_margin_bps` and `costs`. Missing cost evidence produces `decision: "unknown"`. An adequate margin produces `decision: "meets_minimum"` for the bound `order_id`. Checkout remains subject to its existing capacity and settlement requirements.

`pricing_guidance` reports a separate read-only recommendation. At positive cost and a margin below 100%, it rounds `total_cost * 10000 / (10000 - minimum_margin_bps)` up to a whole tinybar. At zero cost the floor is one tinybar, including at a 100% margin. The action is `accept` if the saved price is sufficient, `reprice` if the minimum is higher and still within the buyer ceiling, or `reject` if the minimum exceeds the ceiling or native HBAR range. A 100% margin with positive costs is unattainable. `minimum_price_atomic` is null for an unrepresentable or unattainable minimum. Incomplete costs produce `unknown` with a null minimum. The existing quote and preview `decision` fields retain their original meanings.

To reproduce the 6,600-tinybar example from the repository root, create a disposable admission and export its pricing facts from one read-only SQLite query. Run the preview while at least five seconds remain in the original 60-second order window.

```sh
preview_dir=$(mktemp -d)
cargo run --offline --locked --quiet -p nogra-intake -- "$preview_dir/orders.sqlite3" contracts/examples/order.json >/dev/null
node packages/payments/quote-economics-export.ts "$preview_dir/orders.sqlite3" sample-001 > "$preview_dir/admission.json" &&
  node packages/payments/contribution-quote-preview.ts "$preview_dir/admission.json" packages/payments/fixtures/contribution-quote-costs.json
```

Expect `order_id: "sample-001"`, `proposed_amount_atomic: "6600"`, `max_amount_atomic: "10000"`, `estimated_total_cost_atomic: "5500"`, `estimated_contribution_atomic: "1100"` and `decision: "meets_minimum"`. Pricing guidance reports `accept` with a minimum of `6471` tinybar.

Run the integration tests with Node 24 and the locked Rust dependencies cached. The tests create their own intake databases.

```sh
python3 -B -m unittest discover -s packages/payments -p test_quote_economics_export.py -v
```

## Review a Treasury conversion

The [Treasury liquidity guard](treasury-liquidity-guard.md) reads a pinned SaucerSwap V1 Mainnet quote and checks whether converting surplus HBAR to native USDC preserves the market's fee reserve and meets an operator's minimum proceeds.

## Report independent sales and realized profit

Use the [supplier input preview](supplier-input.md) for a Rhizo catalog observation, indicative costing and an offline receipt rehearsal linked to a saved Guard quote.

Run from the repository root with Python 3.9+:

```sh
python3 -B packages/payments/realized-revenue.py /path/to/orders.sqlite3 --evidence /path/to/sales-evidence.json
```

The operator report opens the existing shared SQLite database read-only and evaluates one snapshot. It checks the admitted order, completed result rows in document order, settled attempt, paid delivery link, x402 quote and receipt. Each included order and transaction appears once. The diagnostic `gross_atomic` field records the matched native HBAR transfer in decimal tinybars for every classification. Quoted and queued work, pending attempts and inconsistent records contribute nothing. A missing database or required table produces an error.

Supply a local JSON manifest with one record per order ID and canonical transaction ID. An example with illustrative references follows.

```json
{
  "version": 1,
  "sales": [{
    "order_id": "sample-001",
    "transaction_id": "0.0.93@100.000000001",
    "classification": "independent",
    "classification_ref": "customer-review/sample-001",
    "costs": {
      "complete": true,
      "coverage_ref": "expense-review/sample-001",
      "items": [
        {"id": "sample-001-energy", "amount_atomic": "800", "ref": "meter-ledger/entry-17"}
      ]
    },
    "refunds": {
      "complete": true,
      "coverage_ref": "refund-register/sample-001",
      "items": []
    }
  }]
}
```

Use `independent`, `fixture`, `internal`, `test`, or `unknown`. Only the `independent` group represents realized external sales. Omit the manifest to see all matched orders as unknown. An absent classification or classification reference also yields unknown. Classification and expense coverage are operator attestations. Provide reviewable reference labels that can safely appear in the report. The CLI echoes the manifest path and the references and never opens those references.

For each cost or refund, record a stable, globally unique allocation ID, its actual nonnegative tinybar amount, and a supporting reference. Split shared costs into separately documented allocations. Set `complete` only after reviewing the corresponding ledger for that sale. A complete category requires a coverage reference and an explicit item list. A reviewed empty list or a recorded zero can establish zero expense. Omitted or partial categories retain incomplete status. Repeated identical evidence records and items contribute once. Conflicting records and reused allocation IDs across orders or categories fail the report.

Only an independently attested sale has a `realized_gross_atomic` value. Its net revenue is realized gross less recorded refunds. Net profit further subtracts actual costs and may be positive, zero or negative. Missing refund coverage makes net revenue and profit null. Missing cost coverage makes profit null. The independent total for each measure is null until at least one sale qualifies and every included sale has the required coverage.

For fixture, internal, test and unknown classifications, realized gross, net revenue and net profit are always null at both the order and aggregate levels. Their observed transfers, itemized expenses and coverage remain visible for diagnosis. Each group's `matched_orders` counts all qualifying database matches. Only the independent group contributes to `sales`. Counts of invalid joined rows and unused evidence records expose discrepancies for review.

Run the offline CLI fixtures with:

```sh
python3 -B packages/payments/test_realized_revenue.py -v
```

### Market operating profit

Run the local summary over an existing orders database and its version 1 sales evidence manifest:

```sh
python3 -B packages/payments/realized-revenue.py /path/to/orders.sqlite3 --market-summary --evidence /path/to/sales-evidence.json
```

The reporting scope is the independent, delivered and settled sales matched in this database, their refunds and costs, and the market's recorded unallocated costs over the same activity. Profit in tinybar equals gross independent receipts less refunds, verified input purchases and operating costs. Incoming internal, fixture, test and unclassified transfers have separate diagnostic totals. Confirmed transfers to other operator-owned accounts appear under `verified_internal_outgoing`. An internal transfer visible in both directions can appear in both diagnostics. Neither direction contributes to profit.

Keep the existing `sales` classifications, coverage and cost items. Add a top-level `market` object to the same manifest:

| Field | Local evidence |
| --- | --- |
| `unallocated_costs` | Same `{complete, coverage_ref, items}` contract as a sale's costs. Include recorded shared overhead and input purchases not already allocated to a sale. A reviewed empty list establishes zero shared costs. |
| `operating_cost_ids` | Array of existing cost item IDs the operator has reviewed as actual operating expenses, such as a metered energy charge. Each ID identifies one allocation in either a sale or shared costs. Untyped legacy allocations require review. |
| `buyer_account` | Independently known debit account for outgoing payment evidence. Required when reporting purchases or internal outgoing transfers. |
| `purchase_proofs` | Array of archives. Each contains the original buyer draft's `review` and the saved transaction-detail response as a UTF-8 JSON string in `mirror_json`. Preserve the response text so int64 transfers retain their exact digits. For an external purchase, include `supplier_ref` attesting supplier independence and `input_ref` identifying the useful input received. |
| `internal_recipients` | Optional object mapping other operator-owned recipient accounts to ownership evidence references. Supply an archive for each outgoing internal transfer and keep it out of cost and refund allocations. A supplier independence reference for a recipient listed here is a validation error. |

When both sides of an internal transaction are present, the settled receipt must also be classified as internal and match the verified outgoing order memo, recipient and exact tinybar amount. A mismatch makes profit unknown. A refund item that cites the same Mirror detail record as a verified internal transfer makes both refunds and profit unknown, regardless of its allocation ID. The CLI matches official mainnet transaction detail references by transaction ID and the values of `nonce` and `scheduled` in either query order. Missing, repeated or unexpected selectors produce a validation error. Other evidence labels retain their original text.

For each external input, include the original buyer verifier's `cost_item` once in the appropriate `items` list. Using the package's Node runtime and dependencies, the CLI reruns `verifyBuyerExpense` with the archived response injected locally. It checks the resulting ID, amount and Mirror reference against that allocation. Only the buyer's principal is an expense. The separate facilitator pays the transaction fee. Exclude that fee from manual allocations. This check depends on the provenance of the saved draft and Mirror response. The operator supplies the ownership, independence, delivery and coverage attestations. Market-summary mode makes no network requests.

All amounts are decimal strings. Incomplete evidence yields `status: "unknown"`, a null profit and reason codes. Each cost subtotal requires complete coverage of sale and shared costs. Identical records count once. Conflicting allocation IDs or a manual alias for the same verified transfer require correction. An empty database with the payment and order tables yields unknown profit. Missing database files or required tables produce a read error. The CLI never creates a database or supplies sample records.

### Qualify one externally paid invoice

Use the admitted order ID as the invoice identifier. After a successful delivery, add an `independent` sale entry for that exact order and settled transaction to the version 1 evidence manifest. Keep a reviewable `classification_ref` for the buyer's independence. Obtain the expected debit account from the customer or agreed invoice terms. Supply the merchant and every other operator-controlled account in the inventory.

```sh
python3 -B packages/payments/realized-revenue.py "$ORDERS_DB" \
  --evidence "$SALES_MANIFEST" --qualify-sale "$ORDER_ID" \
  --buyer "$CUSTOMER_HEDERA_ACCOUNT" --owned-account "$MERCHANT_HEDERA_ACCOUNT"
```

Repeat `--owned-account` for additional operator accounts. Accounts already identified in `market.buyer_account` or `market.internal_recipients` also exclude a buyer. The command checks the saved admission, quote, completed delivery, receipt and unique transaction in read-only SQLite. A matching purchase archive or a cost/refund allocation with the same buyer-payment ID or canonical Mirror reference disqualifies the transaction. Operator-supplied classification and inventory establish who controls the accounts.

A locally eligible invoice triggers one credential-free Hedera mainnet Mirror GET. The verifier checks the successful parent HBAR transfer, invoice memo, exact customer debit and merchant credit, and separate facilitator fee. A qualified report includes gross tinybars, consensus timestamp and links to the transaction in Mirror and HashScan. The report omits source documents, results and private classification references. Querying the same invoice again produces the same evidence for the same transaction. Use `--market-summary` separately to account for refunds and operating costs.

Exit 0 means the invoice qualified. Exit 3 returns an unqualified JSON result with a reason and a null external gross, including when Mirror cannot confirm the transfer. Invalid inputs or unreadable local evidence produce a nonzero error. The command can verify an existing sale after delivery. The [public catalog](https://nograos.com/contracts/services.json) declares whether buyers may currently invoke or purchase a service.

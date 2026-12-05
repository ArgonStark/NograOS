# Preview a purchased input for one service order

This slice evaluates one Rhizo text-completion input for a NograOS order. The intended input is a generic extraction rubric derived from public material. Apply it locally to the order. The buyer's document, prompt, credentials and billing details stay in the local order system.

## Provider and downstream terms

Rhizo's public catalog currently lists `nvidia/nemotron-3.5-bolt` as a text-capable chat model and advertises a Mainnet price of USD `0.003` per request, HBAR and USDC, and an HBAR markup of `0.02`. Its Quickstart shows that the exact payable amount is returned with the x402 response to an inference request and that the HBAR price uses a live rate. The Quickstart describes a payment receipt header and public Hedera payment records. [Rhizo Quickstart](https://rhizo.reza.dev/#quickstart) · [Rhizo model catalog](https://api.rhizo.reza.dev/v1/models)

The provider's public guidance reviewed on 2026-12-05 establishes API and payment mechanics. Commercial reuse in a downstream paid deliverable, retention and upstream handling of customer documents need provider confirmation. Record the applicable provider and model terms and the buyer's data-sharing authority before expanding the data scope. The live preview returns `downstream_terms_unconfirmed`, with the exact native payable amount unset. [Rhizo model guide](https://rhizo.reza.dev/models)

The ETHGlobal profitability track counts a real payment for a useful input and independent sales, with verifiable ledger records. The staged evidence below exercises those boundaries with synthetic amounts. [Hedera prize requirements](https://ethglobal.com/events/agenticmarkets/prizes#hedera)

## Public catalog and optional cost screen

Run with Node 24 and the locked payments dependencies. The outbound request is a bounded anonymous GET to the single public catalog URL with `Accept: application/json`. The adapter filters for the selected model locally. The saved order and cost inputs are local files.

```sh
node packages/payments/supplier-input-cli.ts catalog
node packages/payments/quote-economics-export.ts "$ORDERS_DB" "$ORDER_ID" > admission.json
node packages/payments/supplier-input-cli.ts catalog admission.json local-costs.json usd-rate.json
```

`local-costs.json` uses the contribution preview's `minimum_margin_bps` and `costs` fields. Supply `inference`, `compute` and locally incurred `fees`. The supplier component already includes the supplier's advertised markup or the synthetic buyer fee estimate. `usd-rate.json` uses `unit: "tinybar_per_usd_micro"`, positive integer strings `numerator` and `denominator`, and integer `observed_at_unix_s` and `valid_until_unix_s`. Supply an independently sourced rate and keep its evidence locally. The screen rounds the advertised USD plus markup up to microdollars, then applies the supplied conversion and existing tinybar margin arithmetic. An absent, expired, future or invalid rate leaves the estimate unset. Treat any estimate as indicative and keep the original buyer ceiling and deadline in force. [Contribution preview](README.md#preview-the-contribution-of-a-saved-guard-quote)

## Offline quote and receipt acceptance

```sh
node --test packages/payments/supplier-input-preview.test.ts
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s packages/payments -p test_supplier_input_preview.py -v
```

The acceptance test admits a real Rust order, exports its saved quote and supplies a synthetic native-HBAR offer. The fixture binds the model, separate supplier purchase and quote IDs, principal, buyer-paid fee estimate, buyer and supplier accounts, original quote window, and expected transaction. `accept`, `reprice` and `deny` use the existing margin floor. A stale offer or incomplete cost estimate denies the plan. The supplier fee estimate contributes to projected costs. The facilitator's network fee on the fixture transaction plays a separate role in verification.

The fixture receipt matches the offer IDs, expected transaction and local artifact digest. The existing buyer expense verifier reads the archived Mirror response and checks the native HBAR debit, credit, memo and fee payer. The separate journal stores a single record per supplier purchase, quote and transaction. A lost acknowledgment after commit can be replayed after restart, including after the offer expires. The public catalog command has no journal or fulfillment argument.

An example from the acceptance test follows. All amounts are tinybar strings.

```json
{
  "scope": "fixture",
  "sale_price_atomic": "6600",
  "supplier_principal_atomic": "400",
  "buyer_fee_estimate_atomic": "100",
  "minimum_sale_atomic": "6471",
  "estimated_contribution_atomic": "1100",
  "receipt": "replayed",
  "fixture_receipts": 1,
  "realized_independent_sales": 0,
  "realized_profit_atomic": null
}
```

The fixture CLI also accepts `fixture ADMISSION COSTS OFFER RECEIPT ARTIFACT MIRROR FIXTURE_JOURNAL` for local rehearsal. Use a disposable journal. Keep the receipt and artifact private. The fixture report has no realized cost-item export, and the acceptance test verifies that the original orders database and real profit report stay unchanged. Actual supplier selection, permission to use data, signing and spending remain Lead and owner decisions.

## Compare local and external offers

Use the decision command for a v1 extraction order whose useful input is a rubric derived from public material. It compares a measured local path with up to two independently reviewed supplier offers. It reads local files, prints version 1 JSON for the owner, and leaves the admission and ledger untouched.

```sh
node packages/payments/supplier-input-cli.ts discover
node packages/payments/quote-economics-export.ts "$ORDERS_DB" "$ORDER_ID" > admission.json
node packages/payments/supplier-input-cli.ts decide admission.json downstream-costs.json owner-policy.json rhizo-offer.json other-offer.json
```

Use `discover` without order files. It sends one anonymous GET to each official catalog and returns dated advertisement records. At **2026-12-05 14:35:02 Tehran**, Rhizo advertised USD `0.003` per request and a `0.02` HBAR markup. The two HOL search hits omitted price, settlement network and asset. Neither read produced an exact payable HBAR amount or verified downstream permission. The [Rhizo Quickstart](https://rhizo.reza.dev/#quickstart) describes live-rate pricing and the inference challenge and receipt flow. The [HOL search documentation](https://hol.org/docs/registry-broker/search/#example-agents-with-x402-payments) describes x402 metadata as a discovery surface. [Rhizo catalog](https://api.rhizo.reza.dev/v1/models) · [Bounded HOL search](https://hol.org/registry/api/v1/search?q=evidence+extraction&limit=2&includeAggregations=false)

The decision uses the saved Rust sale amount, buyer ceiling, original deadline and the existing margin arithmetic. Supply `minimum_margin_bps` and `inference`, `compute` and `fees` costs in `downstream-costs.json` using the [existing cost policy](#public-catalog-and-optional-cost-screen). These three estimates cover work shared by every option. The local input cost is the extra cost of preparing the rubric locally. For an external input, the buyer's principal plus quoted buyer-paid fee is the extra cost and must fit the owner's supplier budget. Keep a separate facilitator-paid network fee outside this buyer total.

The independent owner policy pins `sha256sum admission.json`. Give it `version: 1`, `scope: "operator_reviewed"`, `admission_sha256` and `supplier_budget_atomic` as a decimal tinybar string. Its optional `local` object requires `basis: "measured"`, `observed_at_unix_s`, `valid_until_unix_s`, `delivery_seconds` and `input_cost_atomic`. Measure local capacity and cost using the same intended input. Omit external files to evaluate only the local path.

Keep each exact offer and its review private. For one file per provider, record these fields:

| Fields | Required evidence |
| --- | --- |
| `version`, `basis`, `provider`, `supplier` | Version `1`, `provider_exact_quote`, and `rhizo` or `hol`. Use `nvidia/nemotron-3.5-bolt` for Rhizo and the selected published UAID for HOL. |
| `purpose`, `data_scope`, `admission_sha256` | `public_extraction_rubric`, `public_only` and the digest of the same original Rust export. The owner attaches this digest locally. |
| `network`, `asset`, `amount_atomic`, `buyer_fee_atomic` | `hedera:mainnet`, `0.0.0`, and exact decimal tinybar strings. An explicit `0` records a zero buyer fee. |
| `recipient`, `fee_payer`, `source_url` | Separate canonical Hedera account IDs and a credential-free HTTPS reference to the provider source. Keep the original exact quote or challenge with the correspondence and an audit reference in the private handoff. |
| `offered_at_unix_s`, `expires_at_unix_s`, `delivery_seconds` | Original offer window and bounded lead time, in integer seconds. |

For each offer under review, add an entry under `approvals` in the independent policy. Supply `provider`, `offer_sha256` from `sha256sum` on the exact archived UTF-8 bytes, `valid_until_unix_s` and literal `purchase_allowed: true`. Record `data_scope: "public_only"` and `data_consent_ref`, `commercial_use_allowed: true` and `commercial_terms_url`, then `native_hbar_accepted: true` and `hbar_acceptance_url`. Use controlled HTTPS references to reviewable evidence. Keep terms that include a paid downstream deliverable and permitted public-data handling with the review. Fixture runs use `scope: "fixture"`, `basis: "fixture"` for the offer and local observation, and can use `provider: "fixture"` with a `fixture-` supplier label for the alternative. An operator-reviewed run rejects fixture offers.

The decision checks the owner pin and current offer and approval windows, then verifies enough time remains for both supplier lead time and the quoted NograOS work. The selected candidate is the eligible option with the lowest exact estimated cost. Ties prefer local, then Rhizo, then HOL, then the fixture alternative. When no eligible option meets the current margin, `reprice` identifies a possible new sale quote under the original buyer ceiling; it leaves `selected` null. `valid_until_unix_s` is the exclusive integer-second cutoff for reusing a checked candidate. An offer with mismatched bytes, asset, admission or permissions leaves the local option available if its own checks pass. Exit 0 means an option met the current price, 1 means reprice or deny, and 2 means invalid input. `spend_authorized` is always false and `realized_profit_atomic` remains null.

### Compare a fixed quantity

The same `decide` command accepts two additional owner policy fields together, `units` (1–1,000,000) and `max_age_seconds` (1–3,600). The local route records `capacity_units` and `unit_cost_atomic` in place of its flat `input_cost_atomic`. An external exact offer includes `pricing` with `units`, `capacity_units`, `unit_price_atomic`, `fee_bps` and `fixed_fee_atomic`, alongside its existing `amount_atomic` and `buyer_fee_atomic`. The latter two must match the quantity multiplied by the per-unit price and the percentage fee on the full principal rounded up once, plus any fixed fee.

Both routes must cover the quantity. The external principal and buyer fee together must fit the supplier budget. Among eligible alternatives with the same estimated cost, the shorter delivery wins, followed by the existing local and provider ordering. The reported cutoff includes measurement or offer freshness as well as expiry, approval and the original order deadline. Evaluate the same files again before using a decision. A fresh catalog advertisement still needs an exact reviewed offer and permission for the public rubric. The review stays local and produces estimates.

### Reproduce the comparison

```sh
node --test packages/payments/supplier-offer-decision.test.ts
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s packages/payments -p test_supplier_input_preview.py -v
```

Before this change the fixture preview priced one Rhizo input; the HOL assessment only reported advertised terms. The new acceptance test starts with one real Rust quote for `6600` tinybar. The cheaper Rhizo fixture is denied without approval. The approved HOL-shaped fixture has `400` tinybar principal and `100` tinybar buyer fee, for `5500` total estimated order cost and `1100` estimated contribution. A change to the exact offer's bytes invalidates its pin, and the same order selects the local option. The tests also cover refusal with no profitable option and check the orders database is byte-identical across decision calls. Public discovery tests use two synthetic HTTP responses on loopback.

### Owner handoff before and after a purchase

1. Select the intended public rubric and record how the order will use it locally. Obtain the actual supplier's written output reuse and commercial terms, applicable model terms, and retention and subprocessors for the permitted scope. The Rhizo catalog and public quickstart document price and payment mechanics; commercial reuse and retention remain open. A HOL listing still requires an independent quote and terms from the identified supplier. Keep customer documents, buyer tokens and private prompts in the local order system.
2. The owner obtains a current exact native-HBAR challenge for that public input through a separately authorized process. Preserve its original bytes, amount, fee, recipient, fee payer, expiry, provider reference and verification evidence. Pin the exact offer and admission in the owner policy. Repeat `decide` before the cutoff. Any changed amount, data scope, owner ceiling or order needs another review. The anonymous observations above leave this gate open and provide no exact live HBAR amount.
3. If the owner spends, retain the original buyer review, provider receipt, canonical outgoing transaction and artifact digest together. After a lost response check the same attempt and receipt before considering another purchase. Verify the one exact native-HBAR debit, credit, separate fee payer and memo with the existing [outgoing buyer verifier](README.md#verify-an-outgoing-buyer-payment-for-the-ledger). Confirm the supplier delivered the useful input and link its evidence to the intended sale. Add the independently verified principal as a cost item once. Establish real seller receipt, independence, delivery and cost coverage through the separate [first-sale recovery and qualification process](../../deploy/web/first-sale-recovery.md). Quote estimates and fixture receipts stay outside realized revenue and profit.

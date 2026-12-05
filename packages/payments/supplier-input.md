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

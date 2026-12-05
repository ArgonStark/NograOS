# Market operator readiness

Run the read-only operator report from the reviewed checkout. It emits version 1 JSON for Mission Control or a terminal, with an independent entry for each order type. The default describes the repository contracts and reports missing observations. Run the combined rehearsal to fill in observations from disposable orders, real local interfaces and explicit fixtures.

```sh
node runtime/market-operator-readiness.mjs
node --test runtime/market-operator-readiness.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 -B deploy/web/rehearse-market-operator.py
```

Use Node 24, Python 3.9 or later and the locked Rust dependencies. Install the two locked Node dependency sets before the rehearsal. Use `--offline` when the cache is warm. The rehearsal builds the existing Rust intake offline and runs the services on loopback.

```sh
npm ci --prefix packages/payments --no-audit --no-fund
npm ci --prefix packages/a2a-service-directory --no-audit --no-fund
```

| Service | Quote and execution in the rehearsal | Recovery | Public purchase gate |
| --- | --- | --- | --- |
| Evidence extraction, order v1 | Rust quote and enrolled worker capacity. Challenge-only returns an unsigned 402 and rejects a signed submission. | Original session retrieves one completed delivery after verification and receipt loss. The replay uses one fixture settle. | Owner approval, current release and worker lease, same-order hosted verify and guarded checkout. |
| Text inference, order v2 | Staged A2A/web quote-only profile. The measured slot becomes unavailable after heartbeat expiry. The repository catalog defaults to local. | Original session retrieves one private result after gateway restart. The staged buyer route returns 503 for checkout. | v2 checkout is disabled. |
| CSV summary, private order v2 | Loopback offer at 100 illustrative tinybar; the fixed worker handles a small UTF-8 sample. The external catalog omits this service. | Original bearer gets the committed result after restart; replay runs no extra worker. | Private unpaid demo. |

## Walk through each service

**Extraction.** Run the first-sale recovery suite on loopback. It discovers the A2A catalog, admits the Rust order, sees capacity unavailable before the worker heartbeat, and obtains an unsigned HTTP 402 with the original deadline. The fixture loses the first verification response and then the first settlement receipt. After restart, the existing buyer CLI recovers the original receipt and result. A different bearer gets 404. See [the first-sale rehearsal](first-sale-recovery.md) for running the existing buyer client against an explicitly staged gateway.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_first_sale_recovery.py -v
```

**Text inference.** Run the rollout smoke for the real quote and heartbeat expiry, then the buyer acceptance for discovery, same-session retry and delivery. A down or expired worker returns `unavailable`; after capacity recovers the same buyer keeps the original quote. The acceptance uses a seeded settlement fixture to exercise the worker and reads the private result after gateway restart. Checkout stays at 503 throughout. See [the staged profile and buyer commands](inference-quote-rollout.md).

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B deploy/web/smoke-inference-quotes.py -v InferenceQuoteRolloutSmoke
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_inference_buyer_acceptance.py -v
```

**CSV summary.** Launch the dedicated private listener and use the small UTF-8 example in [the CSV runbook](../../contracts/csv-private-delivery.md). Read the offer first, submit with the quoted illustrative amount and deadline, then read the result with the original bearer. The fixture exercises a killed worker, a single successful execution and a byte-identical result after restart. The public application has no CSV offer or submission route.

```sh
demo_dir=$(mktemp -d)
python3 -B runtime/csv_private_delivery.py "$demo_dir/csv.sqlite3"
# From a second terminal at the repository root:
node runtime/market-operator-readiness.mjs --csv-origin http://127.0.0.1:18770
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_csv_private_delivery.py -v
```

## Supply existing observations

Use `node runtime/market-operator-readiness.mjs --evidence "$OPERATOR_EVIDENCE"` with an operator-owned file. Add `--csv-origin http://127.0.0.1:PORT` for the optional credential-free offer GET. It checks the CSV limits against the existing worker manifest. The loopback offer describes a fixed executor and price; worker execution evidence comes from the rehearsal. A loopback failure reports `error` and leaves the other entries readable.

Add `--compute-evidence "$COMPUTE_ARCHIVE"` to show the private fixed-workload Compute Exchange rehearsal in a separate `compute` section. The fixture and KVM archive sources stay distinct. The option never changes the three `services` entries or the public catalog. [Native Compute archive and owner handoff](../../runtime/compute-native-lease.md#project-a-private-archive-into-the-operator-report)

The file is one JSON object with `version: 1`, `scope: "fixture"` or `scope: "operator_archive"`, and the optional entries below. For each entry record `observed_at_unix_s` at observation time and put the existing command's JSON object in `report`. When a command fails without its report format, save `{ "observed_at_unix_s": 1796467800, "error": true }` using the failure's real Unix time. Omit an input to show missing evidence. The combined rehearsal assembles this format automatically.

| Entry | Producer | Interpretation |
| --- | --- | --- |
| `extraction` | `runtime/extraction-readiness-cli.ts` | Existing order-specific worker, approval, transport and verifier gates. An archived positive capacity check is shown for at most 15 seconds from observation. It is not a reservation. The archive can also show the local attempt and delivery states for an existing order. |
| `inference_profile` | `packages/a2a-service-directory/inference-preflight.mjs` | Staged loopback web and A2A contract consistency. |
| `inference_quote` | `packages/payments/market-buyer.ts inquire` from an authorized staged session | The response's `inference_capacity` and `quote.deadline_unix_s`. Report the quote's original capacity expiry. The rollout smoke also records the change to unavailable after stopping the worker. |
| `extraction_recovery`, `inference_recovery`, `csv_recovery` | The three rehearsal suites above | Fixture-only private recovery checks. Their success is independent of the current capacity. |
| `provider` | `packages/payments/provider-readiness-report.ts` | Public advertisement or a saved, order-bound hosted `/verify` observation. The report expires five minutes after the source check. Errors and unavailability stay closed. |
| `sale_qualification` | `packages/payments/realized-revenue.py --qualify-sale`, using the separate owner-approved process | The saved result of matching a delivered sale against an independent Mainnet Mirror observation. A qualified archive records evidence of that completed sale. The operator report itself does not query Mainnet or certify an archive's origin. |

The report includes only fixed reason codes, public paths represented by their modes, limit values, status and provenance. It omits order input, order IDs, result contents, bearer, account and transaction IDs, source URLs and machine details. `production_capacity` and `mainnet_settlement` are `not_checked` for this command. A `present` observation carries its source and cannot enable purchase. Exit 0 means the report was generated without a source error and can still include closed, missing or expired gates. Exit 1 means at least one source failed and other entries are still usable. Exit 2 means invalid arguments, an unreadable evidence file or an unexpected repository contract.

## Checklist for the first public extraction purchase

1. **Match the release.** Record the reviewed revision, confirm health and identical reviewed catalog bytes across staged web and A2A. Confirm the extraction quote, unsigned 402 and exclusive per-order buyer result. Preserve the v2 503 and private CSV behavior.
2. **Check the exact admission and worker.** The original Rust quote must be approved and unexpired. Its enrolled worker must have a matching profile, fresh heartbeat, valid sizing for every document and enough time before the saved deadline. Obtain the challenge for that exact order through the existing guarded capacity path. Rerun the same-order readiness check immediately before activation.
3. **Complete the provider handoff.** The Lead and wallet owner use the existing private verify-only procedure. Require `native_hbar_verified` through the PR #94 interface with no term mismatches and accepted same-order evidence. Check Mainnet/native HBAR, canonical amount and ceiling, recipient, fee payer, order and memo, signed bytes, buyer and original expiry through the existing verifier. A provider advertisement only establishes the discovery gate. The adapter's configured transport and signed-body verifier still apply. [Provider report contract](../../packages/payments/README.md#handoff-of-the-readiness-report-to-titanium) · [First Mainnet order](extraction-mainnet-readiness.md)
4. **Approve one order and retain recovery.** The owner explicitly approves the order in guarded checkout. Preserve the same buyer session, gateway ledger, orders database and worker across restart. When acceptance closes, keep the same resource/origin and authenticated result and receipt reads. On an uncertain settle, reconcile the original pending transaction using the existing Mirror command. Retry against the same recorded attempt and exact proof. [Recovery and rollback](first-sale-recovery.md) · [Reconcile one order](../../packages/payments/README.md#reconcile-one-known-order)
5. **Record what completed.** Qualify the completed private result against a unique Mainnet successful HBAR transfer with exact buyer debit and merchant credit. Keep operator-attested buyer independence, the receipt, delivery and actual costs/refunds linked to the original order. Report fixture executions and estimates as rehearsal evidence. [Qualify one externally paid invoice](../../packages/payments/README.md#qualify-one-externally-paid-invoice)

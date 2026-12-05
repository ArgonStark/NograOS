# First Mainnet extraction order

Use the reviewed [market rehearsal](https://github.com/ArgonStark/NograOS/pull/129) for the buyer gateway, web and A2A release. The first-order gate applies to one existing, approved v1 extraction order. The v2 lane remains quote-only. The ordinary challenge-only pilot continues to use its existing configuration.

## Read-only readiness check

Use the checkout's existing public origin, recipient, fee payer and worker profile settings. The command opens the original intake SQLite read-only and performs bounded public GETs for `/healthz` and `/contracts/services.json`. It reads the local release marker, checks the approved Rust quote, and tests the live worker heartbeat, correctly bound sizing lease and slot availability without reserving it. It then uses the provider report interface from [PR #94](https://github.com/ArgonStark/NograOS/pull/94) with this order's original terms. A ready observation is time-limited. The adapter checks capacity again at challenge and settlement claim.

```sh
node runtime/extraction-readiness-cli.ts "$ORDERS_DB" "$ORDER_ID" blocky402 "$READINESS_FILE"
```

Use `amnt` if selected for that deployment. Output contains `scope`, overall `ready` and `reason`, individual `gates` codes, and aggregate states for the selected order's payment and delivery. It contains no customer text, account details, receipts, hashes of buyer capabilities, configuration paths or provider response text. Exit 0 means ready, 1 means a gate is closed, and 2 means invalid inputs or an unavailable database.

Keep the operator-owned JSON file private. Write it atomically, starting with approval false. `releaseRevisionFile` contains the exact deployed Git SHA from the release process. Pin `catalogSha256` to the reviewed catalog bytes also staged and checked through A2A. Supply only the order selected by the owner.

```json
{
  "version": 1,
  "allowNewCheckout": false,
  "approvedOrderId": "sample-001",
  "reviewedRevision": "1111111111111111111111111111111111111111",
  "releaseRevisionFile": "/path/to/deployed-revision",
  "catalogSha256": "2222222222222222222222222222222222222222222222222222222222222222",
  "verifyEvidenceFile": "/path/to/private-provider-evidence.json"
}
```

| Gate | Relevant closed states |
| --- | --- |
| Approval | `config_unavailable`, `checkout_closed`, `order_not_approved_for_rollout` |
| Release, catalog and public health | `release_mismatch`, `catalog_mismatch`, `health_unready` or the respective `*_unavailable` |
| Order | `order_unavailable`, `order_invalid`, `not_extraction`, `guard_denied`, `payment_already_recorded` |
| Capacity | `worker_not_enrolled`, `worker_heartbeat_unavailable`, `worker_offer_mismatch`, `order_capacity_unavailable` |
| Provider | `waiting_for_pr94`, `waiting_for_verify_evidence`, `verify_evidence_unreadable`, `verify_evidence_mismatch`, `verifier_mismatch`, `verifier_timeout`, `verifier_unavailable` |
| Transport | `provider_transport_unavailable` |

PR #94 requires an operator-supplied hosted `/verify` record bound to the same order, original deadline and payment terms. A first order without its matching verification record remains closed, including when obtaining that record requires a separately approved private preflight. The archived response establishes provider acceptance for the terms. The live adapter still verifies the actual proof and the settled attempt still needs independent receipt and delivery evidence. The local client configuration check and the anonymous discovery GET are separate gates, and the report emits only their fixed status codes.

## Rollout and rollback

1. Rehearse on loopback with the tests below, then check the exact release and both catalog copies in staging. Keep the buyer gateway and both intake databases on the reviewed release. Confirm the v1 renewable worker is actively publishing capacity and that the per-order sizing proof covers the approved window.
2. Keep the new gate closed while reviewing the release and provider observations. Start the optional guarded listener with the regular hosted provider choice and the `--readiness CONFIG` argument. New requests are rejected as `503 checkout_not_ready` with a safe reason before the 402 challenge or an initial signed attempt. `provider_transport_unavailable` means the hosted client could not be initialized. Keep the existing buyer and resource binding on the original origin.
3. The owner reviews the same-order provider evidence and live controls before approving the first order. Repeat the read-only check after approval and immediately before the buyer requests the challenge. A ready observation never reserves capacity or moves funds. Keep receipt and buyer proof handling within the existing authenticated flow.
4. To close new checkout, atomically set `allowNewCheckout` to false. Keep the authenticated gateway, guarded listener, original public origin, worker delivery and databases available for pending reconciliation, exact receipt replay and private results. This closes new admissions to checkout while keeping already accepted attempts recoverable. Drain in-flight requests and account for any pending attempt before further service changes. Keep both catalog copies consistent when restoring the previous release. Never reset a pending attempt to make a new settlement possible.

## Offline acceptance

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_extraction_readiness.py -v
```

The test command creates a disposable Rust order, enrolls a loopback worker with synthetic observations, invokes the actual read-only CLI with `--fixture`, and exercises the guarded HTTP checkout. It drives a live and expired heartbeat, absent, mismatched and timed-out verifier, and exact replay through a restarted checkout without a payment transport. It checks the buyer-only result and counts one mock settlement and one delivery.

For a manual offline check, add `--fixture FILE` to the read-only command. The fixture file supplies `catalogFile`, a `health` object with `service` and `status`, and `providerState` of `verified`, `advertised`, `mismatch`, `timeout` or `absent`. Use a separate disposable admission and config with a synthetic evidence file. The report marks its scope as `fixture`. This flag is unavailable on the hosted listener.

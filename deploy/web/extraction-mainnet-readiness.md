# First Mainnet extraction order

Use the reviewed [market rehearsal](https://github.com/ArgonStark/NograOS/pull/129) for the buyer gateway, web and A2A release. The first-order gate applies to one existing, approved v1 extraction order. The v2 lane remains quote-only. The ordinary challenge-only pilot continues to use its existing configuration.

The [first-sale recovery rehearsal](first-sale-recovery.md) runs A2A discovery, buyer CLI inquiry, lost verification and receipt responses, and private worker delivery on loopback.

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

PR #94 requires an operator-supplied hosted `/verify` record bound to the same order, original deadline and payment terms. A first order without its matching verification record remains closed, including when obtaining that record requires a separately approved private preflight. The private artifact records the operator’s hosted observation for the stored challenge and terms. Its digests check consistency with local inputs; trust in the observation comes from the approved verifier call and private artifact handling. The live adapter still verifies the actual proof and the settled attempt still needs independent receipt and delivery evidence. The local client configuration check and the anonymous discovery GET are separate gates, and the report emits only their fixed status codes.

## Obtain the first order's verification evidence

1. Keep `allowNewCheckout` false and the buyer gateway in `challenge` mode. On staging, point it at the private unsigned-only checkout listener on the original intake database. Use the same public origin, merchant pins and worker profile as the guarded listener. The preview listener has rejection paths for signed submissions and can issue only the existing reserved unsigned challenge.

   ```sh
   node runtime/checkout-http.ts "$ORDERS_DB" "$CHECKOUT_PORT" --challenge-only
   ```

2. The buyer obtains the order and its unsigned 402 through the usual gateway, with their own bearer in their private session file. Keep that session for the original order and result. The public quote output supplies the order ID and original deadline for the operator. If capacity returns 409, refresh sizing and retry with the same input and session within that deadline.

   ```sh
   node packages/payments/market-buyer.ts inquire "$BUYER_ORIGIN" "$ORDER_JSON" "$BUYER_SESSION"
   ```

3. With the wallet holder's authorization, the Lead prepares the verification input privately. The signature file contains the single base64 `Payment-Signature` value produced by the wallet flow and is owned by the operator with mode `0600`. The designated evidence output is a new path in a private directory. The explicit `--hosted-verify` step belongs to the Lead and wallet holder. It authenticates buyer proof against the exact saved challenge and calls the selected provider's `/verify` endpoint. The command compares that challenge with the admitted order, native HBAR network, amount, buyer ceiling, merchant recipient, fee payer, canonical payment URL and original deadline. Verification writes a private observation with the exact resource URL, the SHA-256 of the stored challenge, and the SHA-256 of the submitted header. It keeps the original signature and raw response out of the artifact. Its stdout contains only a scope and status code.

   ```sh
   node runtime/extraction-verify-preflight-cli.ts "$ORDERS_DB" "$ORDER_ID" blocky402 \
     "$PRIVATE_SIGNATURE_FILE" "$PRIVATE_EVIDENCE_FILE" --hosted-verify
   ```

4. Point `verifyEvidenceFile` and `approvedOrderId` at that evidence and order. The read-only report can show the provider ready while the overall gate remains `checkout_closed`. The Lead and owner decide when to permit checkout. Replace the preview listener with the guarded one, preserving the original origin, database, buyer ledger and resource path. Keep the buyer gateway in `challenge` while testing the gated unsigned 402. The live gate requires an explicit `hosted_verify_only` artifact and compares it with the current stored challenge and canonical payment resource. A legacy artifact, changed challenge, changed terms or expired admission requires a fresh authorized preflight on an eligible order.

The operator-only verifier has a `/verify` transport and writes a private observation, with no checkout or settlement action. The challenge-only listener and buyer gateway both reject a signed submission. The rollout stays in challenge-only until the owner deliberately authorizes live checkout. The live readiness check rejects fixture and unscoped archives. Its report contains gate codes and keeps the URL and both digests private. It does not check the actual checkout signature or settlement; those checks belong to the separate payment and reconciliation paths.

The original admission deadline covers verification, owner review, listener change and checkout. Confirm enough time remains for that workflow and the worker’s published capacity window before requesting an order.

## Rollout and rollback

1. Rehearse on loopback with the tests below, then check the exact release and both catalog copies in staging. Keep the buyer gateway and both intake databases on the reviewed release. Confirm the v1 renewable worker is actively publishing capacity and that the per-order sizing proof covers the approved window.
2. Keep the new gate closed while reviewing the release and provider observations. Start the optional guarded listener with the regular hosted provider choice and the `--readiness CONFIG` argument. New requests are rejected as `503 checkout_not_ready` with a safe reason before the 402 challenge or an initial signed attempt. `provider_transport_unavailable` means the hosted client could not be initialized. Keep the existing buyer and resource binding on the original origin.
3. The owner reviews the same-order provider evidence and live controls before approving the first order. Repeat the read-only check after approval and immediately before the buyer requests the challenge. A ready observation never reserves capacity or moves funds. Keep receipt and buyer proof handling within the existing authenticated flow.
4. To close new checkout, atomically set `allowNewCheckout` to false. Keep the authenticated gateway, guarded listener, original public origin, worker delivery and databases available for pending reconciliation, exact receipt replay and private results. This closes new admissions to checkout while keeping already accepted attempts recoverable. Drain in-flight requests and account for any pending attempt before further service changes. Keep both catalog copies consistent when restoring the previous release. Never reset a pending attempt to make a new settlement possible.

## Offline acceptance

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_extraction_readiness.py -v
```

The test command exercises both paths. The buyer preflight fixture uses the real buyer gateway and the unsigned-only listener, a disposable SDK signature and a loopback `/verify` response. It obtains the same 402 after an explicit fixture approval, rejects evidence for another order and an expired admission, and counts zero settlements. The separate replay fixture drives a live and expired heartbeat, absent, mismatched and timed-out verifier, and exact replay through a restarted checkout. It checks the buyer-only result and counts one mock settlement and one delivery.

For a manual offline check, add `--fixture FILE` to the read-only command. The fixture file supplies `catalogFile`, a `health` object with `service` and `status`, and `providerState` of `verified`, `advertised`, `mismatch`, `timeout` or `absent`. Use a disposable admission and a synthetic evidence record with `scope` set to `fixture` and matching order terms. The report marks its scope as `fixture`. The hosted listener reads only live observations.

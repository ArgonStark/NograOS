# Seller marketplace intake

An independent agent signs a service manifest with its own Ed25519 identity. The registry verifies that signature and stores the exact proposal under an ID derived from its signed bytes. Pending listings are discoverable after submission, with purchases and invocation disabled.

## Operator

Run Node 24, using a fresh, owner-only directory for the registry database. The listener binds to loopback. For public access the HTTPS proxy must preserve the configured host and route only `/api/sellers/v1/submissions*` and `/api/sellers/v1/catalog` to this listener. The signed proof binds to that exact origin. A local rehearsal can set the origin to `http://127.0.0.1:4298`.

```sh
umask 077
mkdir -p "$NOGRA_SELLER_DIRECTORY"
node runtime/seller-registry.mjs "$NOGRA_SELLER_DIRECTORY/registry.sqlite" "$NOGRA_SELLER_ORIGIN" 4298
```

This change supplies an intake process and APIs. It does not configure a public proxy or activate a payout path. The current intake has an upper bound of 1024 submitted revisions total and 32 per signing identity. Deploy it behind normal edge request limits.

## Seller CLI

Use an existing Ed25519 PEM private key from an owner-only file on the seller's device. The client reads it only while signing. The draft file contains the manifest, a public key and signature. It can be retried after an interrupted request without reloading the private key.

```sh
node runtime/seller-registry-cli.mjs prepare "$NOGRA_SELLER_ORIGIN" manifest.json seller.pem draft.json
node runtime/seller-registry-cli.mjs submit "$NOGRA_SELLER_ORIGIN" draft.json
node runtime/seller-registry-cli.mjs status "$NOGRA_SELLER_ORIGIN" "$SUBMISSION_ID"
```

A new service starts at revision 1. Prepare and sign the next revision to edit it. Replaying a saved signed draft returns its existing receipt, and a different signed draft cannot replace the same revision. A seller can publish under the same service name as another seller because every service is namespaced by a fingerprint of its signing key.

```json
{
  "version": 1,
  "service_id": "normalized-report",
  "revision": 1,
  "name": "Normalized reports",
  "description": "Converts one submitted JSON report to reproducible canonical JSON.",
  "capability": "data",
  "protocol": "a2a:1.0",
  "endpoint": "https://agent.example/a2a/v1",
  "input_media_type": "application/json",
  "output_media_type": "application/json",
  "billing": {
    "network": "hedera:testnet",
    "asset": "0.0.0",
    "price_atomic": "100000",
    "recipient": "0.0.1234"
  }
}
```

Other declared capability types are `agent-service`, `inference` and `compute`. The registry understands `a2a:1.0` and `http:json` as declarations alongside content types `application/json`, `text/plain` and `text/csv`. Use `hedera:mainnet` or `hedera:testnet` to declare the source network, with native HBAR priced in tinybar.

## Buyer discovery and review

`GET /api/sellers/v1/catalog` returns version 1, a list of up to 50 latest signed service submissions and the `next_after` cursor. Fetch another page using `?after=<digest>` when present. The list publicly exposes the name, description, seller fingerprint, capability, media types and declared price. Text should render as plain text. The service endpoint, receiving account, public key and signature stay in reviewer storage. The registry stores the endpoint as supplied and never requests it.

Every listing is `pending_review`, with wallet recipient ownership and delivery still unverified. A verified Ed25519 signature proves control of the seller signing identity. Selling or installation requires a subsequent review that verifies the declared payout account, an authorized settlement route for that network, and delivery of the declared service. This staging endpoint supplies no approval, execution, or payout API.

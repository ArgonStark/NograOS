# Paid remote inference (first iteration, not deployed)

`paid_inference.run_paid` is a worker-internal adapter; it is not an HTTP route and does not by
itself enable public checkout. It calls a vendor only after a finalized MAINNET native-HBAR receipt
matches the existing `delivery.settled_receipt` contract and exact recipient, order and quote (integer tinybar). The caller must take that receipt from the trusted delivery database. Testnet receipts fail before any key lookup
or call. A durable SQLite reservation precedes each call; timeouts are marked `uncertain` with no
retry or fallback. A vendor-reported cost that is unknown or above the pinned quote marks delivery
failed, but it cannot reverse a charge the vendor already incurred. Vendor prices, model IDs and the
HBAR margin must be verified by the operator and bound to a price expiry at most 15 minutes away. The supplier result is an internal executor result. Public worker adaptation, a fresh approved rate, configured key, spending cap and live acceptance are required before exposing checkout. Tests make no real
requests.

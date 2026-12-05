# Native HBAR facilitator decision

Public observations refreshed 2026-12-05. NograOS requires x402 v2 `exact`, `hedera:mainnet`, native HBAR asset `0.0.0`, and decimal tinybar amounts. A discovery response establishes the protocol kind and fee-payer identity. It does not expose a hosted asset allowlist, minimum payment, authorization capability or result for an NograOS order.

| Candidate | Public evidence | Checkout gate |
| --- | --- | --- |
| Blocky402 | Anonymous `/supported` returned 200 with one `hedera:mainnet` `exact` kind and matching signer `0.0.10571514`. The Networks page lists native HBAR. | The API reference documents `X-Api-Key` for Mainnet `/verify` and `/settle`, including 401 for a missing or invalid key. The Authentication page labels Mainnet key issuance “Coming Soon” while the Networks page calls hosted Mainnet operational. The observed GET is evidence about discovery alone. [Discovery](https://api.blocky402.com/supported) · [API reference](https://blocky402.com/docs/api-reference/) · [Authentication](https://blocky402.com/docs/authentication/) · [Networks](https://blocky402.com/docs/networks/) |
| AMNT | Anonymous `/supported` returned 200 with the same Mainnet scheme and matching signer `0.0.10774954`. The provider describes keyless USDC and sponsorship of the network fee. Its documented public feed returned 30 recent settled `hedera:mainnet` rows with asset `0.0.456858`. | A fee payer using HBAR does not establish support for HBAR as the payment principal. The recent feed provides no native HBAR settlement for the sample. It cannot establish a global rejection or prove that our amount, merchant or order memo are admitted. The existing NograOS AMNT adapter already speaks this transport. [Discovery](https://facilitator.amnt.io/supported) · [Provider docs](https://amnt.io/facilitators/hedera-x402-facilitator) · [Public feed](https://facilitator.amnt.io/transactions?status=settled&network=hedera%3Amainnet&limit=30) · [Adapter](../../packages/payments/hosted-facilitator.ts) |
| x402.org and Coinbase CDP | Public `x402.org` discovery lists Hedera Testnet only. CDP documents EVM and Solana for seller checkout. | Neither provides the required Hedera Mainnet native-HBAR route. [Default discovery](https://x402.org/facilitator/supported) · [CDP facilitator](https://docs.cdp.coinbase.com/x402/seller/facilitator) |

## Bring the official facilitator into an isolated lane

The official scheme supports native HBAR through `cryptoTransfer`. Open the self-hosted lane with a funded **fee-sponsor** account under the owner's control and a separate numeric merchant recipient. Use a single signer pinned to its canonical account ID. The buyer remains a separate debit account. The same sponsor public ID must appear in `/supported`, `extra.feePayer` and the transaction ID. Leave `transferExecutor` unconfigured and use alias policy `reject`. [Hedera exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md) · [Official Hedera SDK integration](https://github.com/x402-foundation/x402/tree/main/typescript/packages/mechanisms/hedera)

1. Install Node 24 and lock `@x402/core` and `@x402/hedera` to the independently checked `2.33.0` pair in their own deployment directory. Register only `hedera:mainnet` with `x402Facilitator` and `ExactHederaScheme`. The Hedera package pins Hiero SDK `2.90.1`, while NograOS currently pins `2.91.0`. Keep SDK instances separate and exchange the existing JSON envelope with original base64 transaction bytes. Use primitives exported by the mechanism within its own process. [Core release](https://www.npmjs.com/package/@x402/core/v/2.33.0) · [Hedera release](https://www.npmjs.com/package/@x402/hedera/v/2.33.0) · [Dependency and SDK instance notes](https://github.com/x402-foundation/x402/blob/main/typescript/packages/mechanisms/hedera/README.md)
2. Start the new service on a dedicated loopback listener or private socket. Restrict its callers to the checkout service. Publish its sanitized `/supported` locally first. Use `createHederaVerifyPayerSignature` and `createHederaPreflightTransfer` against the pinned Mainnet Mirror origin. Verification rechecks current buyer-key possession and funds. The SDK's `createHederaSignAndSubmitTransaction` waits for a successful consensus receipt. Keep the signer callback disabled through the verify-only exercise. When the owner provisions a funded signer locally, keep its key outside the web, quote, buyer-gateway and worker processes. [Official signer](https://github.com/x402-foundation/x402/blob/main/typescript/packages/mechanisms/hedera/src/signer.ts) · [Official facilitator implementation](https://github.com/x402-foundation/x402/tree/main/typescript/packages/mechanisms/hedera/src/exact/facilitator)
3. Add a separate provider identifier before using the self-hosted service in checkout. Reuse the contract of [`hosted-facilitator.ts`](../../packages/payments/hosted-facilitator.ts) behind a fixed loopback transport. Send `{x402Version: 2, paymentPayload, paymentRequirements}` with bounded JSON, fail-closed timeout, TLS protection if ever off-host, and no redirects. Keep `createSignedBodyVerifier` as NograOS's stricter order boundary. It checks canonical single-debit/single-credit native HBAR, exact amount and recipient, node set, validated duration, sponsor transaction ID, buyer signature and exact order memo before any provider result can authorize checkout. Verify replies must contain literal `isValid: true` and that same buyer. Settle may reuse that exact verified envelope only once after the existing durable claim. Accept success only with the original canonical transaction ID, Mainnet and the same buyer. On uncertain outcome, retain the original pending transaction and reconcile with the Mirror reader. [Signed body verifier](../../packages/payments/signed-body.ts) · [Durable checkout adapter](../../packages/payments/adapter.ts)
4. Extend the hosted evidence report and guarded checkout for the distinct provider identifier. Preserve original terms in every existing `payment_orders` and `payment_attempts` row. Use a new order under the new fee payer for the verify-only check. Keep old challenges and pending receipts tied to their saved sponsor, transaction bytes and reader. Before accepting a payment, require a current worker reservation, an exact-order approval and the separately authorized verify-only evidence. The first paid launch should reuse the one-order extraction gate. Any future inference checkout needs its own typed settlement and recoverable dispatch path. [Verify-only handoff](hbar-verify-handoff.md) · [First-sale recovery](first-sale-recovery.md)

## Metadata and malformed-input rehearsal

Run from the repository root with the pinned SDK pair in a disposable prefix:

```sh
sdk_dir=$(mktemp -d)
npm install --prefix "$sdk_dir" --ignore-scripts --no-audit --no-fund --save-exact @x402/core@2.33.0 @x402/hedera@2.33.0
node packages/payments/fixtures/hedera-self-host-discovery.mjs "$sdk_dir"
```

The fixture checks the official runtime exposes Mainnet `exact` v2 with one matching signer, confirms the package's native HBAR asset constant and rejects a missing transaction without calling signer or Mirror callbacks. It does not construct a Hedera transaction. Before installing a provider adapter or opening its settlement gate, exercise a separate owner-authorized order with a current reserved worker, verify-only positive and rejection paths, recovery across repeated or ambiguous settlement responses, and an independently matching successful Mirror receipt. Public discovery, SDK registration and an anonymous provider feed remain below that gate.

## Run the private implementation

The implementation is in `packages/payments/self-hosted-x402`. Install the locked SDK beside the existing payments dependencies. The source branch adds no system units, service activation or public gateway changes.

```sh
npm ci --prefix packages/payments --ignore-scripts
npm ci --prefix packages/payments/self-hosted-x402 --ignore-scripts
npm test --prefix packages/payments/self-hosted-x402
```

Configure the existing `NOGRA_CHECKOUT_ORIGIN`, `NOGRA_CHECKOUT_RECIPIENT`, `NOGRA_CHECKOUT_FEE_PAYER` and `NOGRA_WORKER_PROFILE_SHA256` consistently across checkout and the facilitator. Set `NOGRA_PRIVATE_FACILITATOR_ORIGIN` to an explicit `http://127.0.0.1:PORT`, and provide the same private `NOGRA_PRIVATE_FACILITATOR_TOKEN` to both processes as 64 lowercase hex characters. The token authenticates all three private routes. Never proxy these routes through the public host.

In `verify-only` mode, with an existing reviewed readiness file and the one order already approved for private verification, start the service:

```sh
NOGRA_PRIVATE_FACILITATOR_MODE=verify-only \
  node packages/payments/self-hosted-x402/main.ts "$ORDERS_DB" "$READINESS_CONFIG"
```

Use the existing reserved extraction challenge in the original order database. The verify-only preflight accepts the wallet holder's saved proof file and writes a separate evidence file. The recorder retains the original proof and challenge fingerprints while keeping the underlying proof private:

```sh
node runtime/extraction-verify-preflight-cli.ts "$ORDERS_DB" "$ORDER_ID" self-hosted-hedera \
  "$SIGNATURE_FILE" "$EVIDENCE_FILE" --private-verify
```

In a later owner-approved settlement phase, use `NOGRA_PRIVATE_FACILITATOR_MODE=settle-approved`, an owner-readable-only `NOGRA_PRIVATE_FACILITATOR_KEY_FILE` matching the pinned sponsor, and a distinct `NOGRA_PRIVATE_FACILITATOR_SETTLEMENT_DB` in a directory restricted to the service owner. Set `allowNewCheckout` and `verifyEvidenceFile` in the same reviewed readiness file, and select the new provider for the existing checkout service:

```sh
node runtime/checkout-http.ts "$ORDERS_DB" "$CHECKOUT_PORT" --self-hosted-hedera --readiness "$READINESS_CONFIG"
```

The listener reads the checkout database read-only. New settlement requires the original saved challenge, exact buyer proof, active worker reservation, approved order, verification evidence and original checkout claim. The private journal records the handoff immediately before invoking the SDK's sign-and-submit helper. An unmarked claim is released if that request finishes without reaching the helper. An exact private retry then needs the original live approval and reservation. The outer checkout keeps its original claim and returns its existing pending receipt. An ambiguous response after handoff leaves the marked claim pending and uses the existing independent Mirror reconciliation command. Old pending journal rows without a marker are treated as uncertain.

Turning off `allowNewCheckout` or allowing the reservation to expire blocks new submission. The outer checkout can still read the original receipt before checking the gate. The private listener can read an existing journal entry using the exact saved buyer proof, checkout challenge and transaction ID. An outer checkout receipt confirmed through reconciliation also establishes success for that private replay. Keep both ledgers for recovery.

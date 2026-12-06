# NograOS Treasury on Hedera Mainnet

One owner-approved mission acquires 1.50 USDC of working capital in account 0.0.10976483. The local model can hold or allocate capital. The guard checks fresh on-chain state, compares protected execution across SaucerSwap V1 and V2 and requires the same treasury account as recipient. The model sees market posture, estimated costs, venue liquidity, protected output and cash remaining after the maximum fee.

The limits for this mission are 31 HBAR principal, 1.40 HBAR aggregate fees, 32.40 HBAR maximum total and 10 HBAR of protected cash for the newly authorized attempt. The native transaction fee field is further capped at 0.90 HBAR. The guard checks even an additive reading of gas and the native allowance. An independent one-time USDC token association was completed on Mainnet. Its [receipt](https://hashscan.io/mainnet/transaction/1796554267.143478398) records the 1.02639194 HBAR fee. It is a wallet prerequisite.

## Local review

Use Node 24. From this directory, install both lockfiles and run the offline tests.

```sh
npm ci --prefix .. --ignore-scripts
npm ci --prefix client --ignore-scripts
node --test signer.test.mjs
node server.mjs
```

Open http://127.0.0.1:19076. The model provider is the owner's Qwen service at 127.0.0.1:18097 with the model alias nogra-local, exposed to the Mac through the team's existing authenticated SSH tunnel. The local web interface reads only the electronic record it creates and the public Mirror Node.

Review live market refreshes the account, public on-chain pool data, event-sensitive guard and Qwen allocation decision. A published block and hash bind the evidence. The model may hold. When it allocates, the venue with the best eligible protected net output is selected by the existing NograOS guard. The adapter imports the existing parent treasury implementation.

## HashPack signature and consensus

Use the application's public Reown project ID, connect HashPack, and select the account above on Hedera Mainnet. The owner pastes the pairing URI directly into HashPack. Keep the URI and client session database private. [HashPack pairing guide](https://hashpackapp.zendesk.com/hc/en-us/articles/35674226251281-How-to-connect-a-dApp-using-its-Pairing-String)

When the proposal and wallet are both ready, Ask HashPack to sign the agent’s swap obtains a fresh venue quote, rechecks the approved market and account state and simulates the exact calldata and payable input with Hedera Mirror. It passes one original node-specific frozen transaction body to HashPack using the sign-only hedera_signTransaction method. The wallet owner checks the displayed Mainnet account, principal, official router, bounded fee and deadline and signs in HashPack. [Hedera native signing protocol](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-820.md)

The local app verifies the returned signature using the payer's public key and matches the literal body to the prepared intent. It then reserves the one-shot mission, submits the signed transaction to one consensus node and looks up the original transaction. An ambiguous response is resolved using the stored ID. The execution journal and exclusive mission claim prevent another spend after an ambiguous submission. The UI can request another read of the same receipt. The wallet may review for up to 95 seconds, within Hedera native validity and any earlier event or owner deadline. The signed USDC floor is tightened halfway between the higher of the original approved and newly guarded floor and the fresh quote. The quote must cover that higher floor and the exact calldata must simulate successfully. After the wallet returns a signature, Nogra fetches a new market/account observation and simulates the exact signed calldata again. It requires the signed floor to cover the latest slippage-protected minimum, the current output to cover the signed floor, and both deadlines to remain live. A mismatch prevents broadcast.

The independent reconciliation compares consensus status, router, calldata, actual USDC transferred to the treasury, input, net debit and charged fee. A completed swap requires a reconciled receipt with actual output and a HashScan link. Initial decision snapshots and the unsigned preflight are demonstration evidence of the decision and simulation only.

## Implementation and tests

review.mjs drives Qwen and the existing NograOS guard. signer.mjs prepares the exact native Hedera payload, verifies the signature and performs one-shot submission and reconciliation. server.mjs is restricted to IPv4 loopback, the exact host and same-origin JSON mutations. signer.test.mjs contains isolated tests with a synthetic payer only. The model receives separately computed remaining cash and delegates venue selection to the best-execution guard.

The original NograOS market event and expiry logic is preserved. In a cautious posture the market quote used at broadcast must still pass the original 30-second freshness/expiry rules. The separately bounded wallet review period allows the owner to inspect calldata. The signed contract deadline can persist beyond the initial quote’s validity, while a second fresh quote and exact simulation independently gate broadcast.

The [recorded read-only run](evidence/unsigned-mainnet.json) contains the actual model choice, venue comparison, bound intent and two distinct Mirror simulations. [Read the wallet-adapter tests](evidence/signer-tests.txt).

## Consensus transport and retry authority

The first owner-signed ID, `0.0.10976483@1796555143.520000000`, timed out on raw gRPC. Its claim remains permanently recorded. The operator approved one new mission only after the canonical Mirror indexed beyond the original 120-second native validity and both the transaction and contract result were absent. Three official Mainnet node-specific receipt queries independently returned RECEIPT_NOT_FOUND. The new mission checks these conditions again before signing, requires the original claim with its exact approval digest, and uses a separate exclusive claim. The original signed bytes are never reused.

The retry uses the official Hiero SDK WebClient with its configured HTTPS port 443 nodes. A local owner-run retry is possible only with the original claim present. Judges can inspect the published guard, recorded evidence and tests without a live wallet.

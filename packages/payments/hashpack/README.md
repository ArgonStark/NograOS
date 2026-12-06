# NograOS Treasury on Hedera Mainnet

One owner-approved mission acquires 1.50 USDC of working capital in account 0.0.10976483. The local model can hold or allocate capital. The guard checks fresh on-chain state, compares protected execution across SaucerSwap V1 and V2 and requires the same treasury account as recipient. The model sees market posture, estimated costs, venue liquidity, protected output and cash remaining after the maximum fee.

The limits for this mission are 31 HBAR principal, 1 HBAR maximum network fee, 32 HBAR maximum total and 10 HBAR of protected cash. An independent one-time USDC token association was completed on Mainnet. Its [receipt](https://hashscan.io/mainnet/transaction/1796554267.143478398) records the 1.02639194 HBAR fee. It is a wallet prerequisite.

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

The local app verifies the returned signature using the payer's public key and matches the literal body to the prepared intent. It then reserves the one-shot mission, submits the signed transaction to one consensus node and looks up the original transaction. An ambiguous response is resolved using the stored ID. The execution journal and exclusive mission claim prevent another spend after an ambiguous submission. The UI can request another read of the same receipt. If market terms or the short on-chain deadline change before submission, an unsigned fresh review can be requested.

The independent reconciliation compares consensus status, router, calldata, actual USDC transferred to the treasury, input, net debit and charged fee. A completed swap requires a reconciled receipt with actual output and a HashScan link. Initial decision snapshots and the unsigned preflight are demonstration evidence of the decision and simulation only.

## Implementation and tests

review.mjs drives Qwen and the existing NograOS guard. signer.mjs prepares the exact native Hedera payload, verifies the signature and performs one-shot submission and reconciliation. server.mjs is restricted to IPv4 loopback, the exact host and same-origin JSON mutations. signer.test.mjs contains isolated tests with a synthetic payer only. The model receives separately computed remaining cash and delegates venue selection to the best-execution guard.

The original NograOS market event and expiry logic is preserved. Its 30-second cautious window requires deciding the market allocation before starting the final wallet approval request.

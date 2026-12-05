# A short path for a judge: no account, no key, no wallet

Needs Node 22.6 or newer with TypeScript stripping (`node --version`) and `npm ci` inside `packages/provider-discovery` and `packages/identity`. Everything below only reads.

1. **The service is public.** `curl -s https://nograos.com/.well-known/agent-card.json` shows the Agent Card. A call to `https://nograos.com/a2a/v1` with `list available services` returns the services and their `purchase_enabled` state (all false today).
2. **The name and its owner, on chain.** `node packages/provider-discovery/explorer-cli.ts nograos.eth` prints a proof for one fixed block: resolver, address, records, and the card as a separate, dated HTTP observation. Exit 3 means "incomplete": the ENS records that would point to the service are not published yet. `samples/nograos-eth-proof.json` is a saved copy.
3. **Who owns it.** `node packages/provider-discovery/ens-ownership.ts nograos.eth` (saved copy: `samples/nograos-eth-ownership.json`).
4. **Same result again.** `node packages/provider-discovery/explorer-cli.ts --replay packages/provider-discovery/samples/nograos-eth-proof.json` replays the saved block; `match` and exit 0 means the chain data are unchanged. An old block needs an archive RPC (`ENS_RPC_URL`), otherwise it ends as `unknown`.
5. **Payment readiness.** `node packages/payments/provider-readiness-report.ts blocky402 0.0.10571514` and `... amnt` give `advertised` (exit 3): both facilitators announce native-capable `hedera:mainnet` `exact`, but no hosted verification of a native HBAR payment exists yet. `packages/payments/facilitator-matrix.md` lists the blockers.

What is proven: the card is valid and served over HTTPS; the name resolves and has an owner; both facilitators advertise the network and the pinned fee payer. What is not: the ENS records pointing to the service, a hosted native HBAR verify, and any settlement.

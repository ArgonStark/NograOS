# Identity evidence for nograos.eth

Read-only. Ethereum mainnet, no wallet, no signature, no write; nothing on the name or its records was changed. Read on 2026-12-05 with the public RPC `https://ethereum-rpc.publicnode.com` (or `ENS_RPC_URL`). The three sections below are kept apart on purpose: what the chain says, what an HTTPS request saw, and what is still missing.

Pinned block for every on-chain line: **26563982**, hash `0xdb858d1f31a75e00c81369457cb83aafa0fc7ce70ff1ef6aa9856cbde8b0031f`, 2026-12-05T12:29:47Z, canonical after all reads. The proof (`samples/nograos-eth-proof.json`) and the ownership read (`samples/nograos-eth-ownership.json`) are both at this block and this hash.

## 1. On chain: resolver and ownership

ENSv2 is the live default on Ethereum mainnet ([deployments](https://docs.ens.domains/learn/deployments)), so ownership comes from the ENSv2 ETHRegistry. The ENSv1 registry is read as a separate legacy check.

| Field | Value | Source |
|---|---|---|
| Universal Resolver | `0xeeeeeeee14d718c2b47d9923deab1335e144eeee` | `samples/nograos-eth-proof.json` `onchain.resolver` |
| Resolver of the name | `0x0be51AaFB425AA1747cDDe84aa3ad01E0b493277` | proof and ownership sample (ETHRegistry `getResolver`) |
| Address record | `0xdC848f8Ce25BFAdD7105DD902BcB162f656Cf044` | proof `onchain.address` |
| Owner (ENSv2 ETHRegistry `0xf60aba43e1f7f3dab1186ff03b561401c9df85e2`) | `0xdC848f8Ce25BFAdD7105DD902BcB162f656Cf044` | `samples/nograos-eth-ownership.json` |
| Expiry | 2027-12-04T19:29:35Z | same |
| ENSv1 registry owner, resolver, registrar holder | zero, zero, unreadable | same (`legacy_v1`): the name does not live in ENSv1 |

The owner and the address record are the same account. That is a fact about two records; it does not say who controls that account.

Reproduce: `node packages/provider-discovery/ens-ownership.ts nograos.eth [--block N]` and `node packages/provider-discovery/explorer-cli.ts nograos.eth [--block N]`. The ownership command fails closed: exit 0 only for a completely read owner on a stable block whose term has not ended at that block's own time. An unreadable ENSv2 read is never treated as "ENSv2 has no owner", so the legacy ENSv1 owner is consulted only after ENSv2 was read completely and empty. Exit codes: 0 owned, 3 when the name is read completely and has no owner, 4 when any essential call is unreadable, the chain is not mainnet or the block hash moved, 2 for usage. A block the RPC no longer serves (for example 26563571 on the default public RPC) gives exit 4, not an owner.

## 2. Off chain: HTTPS and A2A card (one dated observation)

| Field | Value |
|---|---|
| URL | `https://nograos.com/.well-known/agent-card.json` |
| HTTP status, observed | 200, JSON, A2A v1.0 structure valid (`validation_errors: []`) |
| sha256 | `9112a0f180b7122010fe9c2499ddd01b812c40a7be44c77d0eed7e5824b5b3c7` |
| Interface | `https://nograos.com/a2a/v1`, `JSONRPC`, protocol `1.0` |
| Live A2A call | `list available services` answers with three services, all `purchase_enabled: false` |

The card is an HTTP observation at its own time (`offchain.agent_card.fetched_at`); it can change without any chain event. It is not evidence of on-chain state.

## 3. Status of the records (what is still missing)

| Record | State at the pinned block | Meaning |
|---|---|---|
| `agent-context` | absent | no ENSIP-26 context is published |
| `agent-endpoint[a2a]` | absent | ENS does not point to the card, so `endpoint_card_match` is `no_record` |
| `agent-endpoint[mcp]` | absent | correct for now: the MCP server is not deployed publicly |
| `agent-endpoint[web]` | absent | |
| ENSIP-25 `agent-registration[...]` | missing | no independent registry and agent id were supplied; nothing is claimed |

Overall: `status: incomplete`, exit 3, `missing_fields`: `agent-context`, `agent-endpoint[a2a|mcp|web]`, `endpoint_card_match`, `ensip-25`. A judge following `nograos.eth` today reaches the owner and the address, but not the service; the service is reached through the Agent Card URL directly. Publishing the records is the owner's action; the values to publish are in `E2E.md` section 4. Nothing was written here.

## Replay and its limit

`node packages/provider-discovery/explorer-cli.ts --replay packages/provider-discovery/samples/nograos-eth-proof.json` re-reads block 26563982 and exits 0 with `replay: match` when the block is still canonical and the chain data are the same. The default public RPC is not an archive node: asking it for an older block (tried: `--block 26562992`) ends as `unknown` with exit 4, never as a match. To replay an old block, set `ENS_RPC_URL` to an archive endpoint.

## Setup and tests

```
npm ci --prefix packages/provider-discovery
npm ci --prefix packages/identity
npm ci --prefix packages/payments
npm test --prefix packages/provider-discovery
```

The commands use `import.meta.main` and run TypeScript directly, which needs Node 22.18 or newer, or Node 24.2 or newer. The explorer imports `packages/identity`, so its dependencies must be installed too.

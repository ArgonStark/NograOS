# E2E: from discovering NograOS to payment verification and identity status

Read-only. Budget 0 HBAR, nothing is signed or sent. Data marked QA is synthetic. Test commands run from the repository root.
Heads at the time of writing: #94 `beeee01`, #97 `182ef82`, #105 this branch, #106 `2c4f505`. Each PR is merged with the latest `main`.

## 1. Discovery

| Step | Command | Result |
|---|---|---|
| Agent Card | `curl https://nograos.com/.well-known/agent-card.json` | A2A v1.0 card, one JSON-RPC interface `https://nograos.com/a2a/v1`, skill `list-available-services`. |
| Same card, validated | `node packages/provider-discovery/explorer-cli.ts nograos.eth` | `offchain.agent_card.state = present`; `validation_errors = []`. Reference copy: `samples/nograos-agent-card.json`. |
| Same services over MCP | `cd packages/mcp-service-directory && npm test` (#106) | 8 of 8 pass; catalog, A2A and MCP give the same id, status and `purchase_enabled`. |

## 2. Payment verification (#94)

`node packages/payments/provider-readiness-report.ts blocky402 0.0.10571514 --terms ORDER.json [--evidence VERIFY.json]`

| Case | Expected | Covered by |
|---|---|---|
| Matching terms and a bound saved hosted answer | exit 0, `native_hbar_verified` | `provider-readiness.test.ts` (positive control, real CLI) |
| Another order, asset, network, recipient, amount, ceiling, expiry, fee payer | exit 3, `advertised` | unit and real CLI |
| Observation in the future, operator note only, no terms | exit 3 | unit and real CLI |
| Timeout, 429, 5xx | bounded retries (at most 5, doubling delay), then `unavailable` exit 1 | unit |
| Extra transaction | `financial.transactions_submitted = 0`, `signed = false` | unit |

`proof_levels` keeps the three proofs apart: public discovery, a saved hosted `/verify` answer, and Mirror settlement (`not_checked` here).

Open gates (not closable from this repository): a Blocky402 mainnet API key accepted by `/verify`; a real hosted `/verify` answer for one native HBAR order; the funded test approval. Until then the best state is `advertised`. The output contract and the handoff criteria for Titanium are in `packages/payments/README.md`.

## 3. Identity (#97, #105)

Live read of Ethereum mainnet at a fixed block, then one replay (read 2026-12-05; full evidence in `IDENTITY-EVIDENCE.md`):

```
node packages/provider-discovery/explorer-cli.ts nograos.eth --out packages/provider-discovery/samples/nograos-eth-proof.json   # exit 3
node packages/provider-discovery/explorer-cli.ts --replay packages/provider-discovery/samples/nograos-eth-proof.json         # exit 0, "replay": "match"
```

The saved samples are block 26563850 (2026-12-05T12:03:23Z), one fixed block for both the proof and the ownership read, canonical after all reads. The name has a resolver, an address record and an owner. `agent-context`, `agent-endpoint[a2a|mcp|web]` and ENSIP-25 are absent, so the proof is `incomplete` (exit 3). The ENS records have not been published yet; nothing here claims they are. An earlier sample at block 26562126 was replaced by this one.

Controls: a moved canonical hash gives `unknown` (exit 4) for the build and for the replay of the same data; an invalid Agent Card (empty JSON, array-wrapped URL, mode without a media type, unsupported version) is `invalid` and keeps the link incomplete; a short or chain-only ERC-7930 registry is `inconsistent` with exit 1 and no lookup.

## 4. ENS records preflight (to publish; the name owner writes them)

Values for `nograos.eth` that match the Agent Card, and that HOL should point to as well:

| Record | Value |
|---|---|
| `agent-endpoint[a2a]` | `https://nograos.com/.well-known/agent-card.json` |
| `agent-context` | a short public description of the NograOS service directory (ENSIP-26) |

Do not set `agent-endpoint[mcp]` until the MCP server is deployed at a public HTTPS URL. HOL registration must name the same Agent Card URL.

Read-only preflight before writing (no wallet, no fee): `node packages/provider-discovery/ens-report.ts nograos.eth --a2a https://nograos.com/.well-known/agent-card.json`. Today it exits 5 (`missing`: `agent-endpoint[a2a]`).

Observation after publication, from a fresh read:

1. `ens-report.ts ... --a2a <card URL>` exits 0 with `summary: consistent`.
2. `explorer-cli.ts nograos.eth` gives a proof whose `onchain.endpoints.a2a.state` is `present` and `offchain.endpoint_card_match.state` is `matches_card_url`; `status` is `complete` only when `ensip-25` is also verified from an independent registry (`--agent-id`), otherwise it stays `incomplete` with `ensip-25` in `missing_fields`.
3. `explorer-cli.ts --replay <saved proof>` exits 0 at the same block.

On-chain confirmation is recorded only after the records are read from mainnet and match. Wallet access, signing, spending and public deployment of MCP or the treasury belong to the owner and the Lead.

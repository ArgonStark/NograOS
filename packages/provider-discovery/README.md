# NograOS provider discovery

Read-only discovery of a NograOS provider. This first slice reads the provider's ENS name; HOL, A2A and MCP discovery follow in separate changes. Nothing here writes to a network, signs or needs a key.

## ENS records

`ens-discovery.ts` reads a `.eth` name through an injected reader. `ens-viem.ts` binds it to [viem](https://viem.sh)'s official Universal Resolver client on Ethereum mainnet or Sepolia. The [ENSv2 app-developer guide](https://docs.ens.domains/ensv2/tutorial-app-developers/) states that the Universal Resolver sits at the same address on both networks and serves migrated and unmigrated names, so one read path covers ENSv1 and ENSv2 names. The report copies the chain, chain ID and resolver address it used.

It reads the name's address and the [ENSIP-26](https://docs.ens.domains/ensip/26/) keys `agent-context`, `agent-endpoint[a2a]`, `agent-endpoint[mcp]` and `agent-endpoint[web]`. Pass registry and agent ID pairs to also read [ENSIP-25](https://docs.ens.domains/ensip/25/) `agent-registration[<registry>][<agentId>]` attestations. Each record is in exactly one state:

| State | Meaning |
|---|---|
| `present` | A value that passes its check (and the expected value, when supplied). |
| `absent` | The resolver answered with no value. |
| `inconsistent` | A value exists but is malformed or disagrees: an endpoint that is not `https`, carries credentials, a query or a fragment, or differs from the endpoint this deployment serves; an address that is not an EVM address or not the expected account. |
| `unreadable` | The lookup failed or timed out after bounded retries. Nothing is known. |

Before any record is read the adapter asks the endpoint for `eth_chainId` and requires the chain it was configured for (1 for mainnet). A different chain reports `wrong_network` and reads nothing; an unreadable chain ID reads nothing and is `partial`. `--a2a`, `--mcp`, `--web` and `--address` make that record required: if it is absent it is listed under `missing` and the summary is `missing`, even when other records such as `agent-endpoint[web]` are present.

The summary is `wrong_network`, else `partial` when any lookup was unreadable, then `inconsistent` when any record is inconsistent, then `missing` when a requested record is absent, then `consistent` only when at least one agent record is present. A name with an address and no agent records is `address_only`, and a name with nothing is `no_records`. Each lookup has an 8 s deadline and up to three attempts with 250 ms then 500 ms backoff.

```sh
cd packages/provider-discovery
npm ci
npm test
node ens-report.ts nograos.eth --a2a https://nograos.com/.well-known/agent-card.json
```

Exit 0 is `consistent`, 1 `inconsistent`, 3 `address_only` or `no_records`, 4 `partial`, 5 a requested record is `missing`, 6 `wrong_network`, 2 invalid arguments. Options: `--network mainnet|sepolia`, `--rpc URL`, `--a2a`, `--mcp`, `--web`, `--address`, and `--records-file FILE`, which replays saved records for offline QA (the report says `not a live read`).

Observed on 2026-12-04 at 18:47 UTC against Ethereum mainnet through a public RPC: `nograos.eth` resolves to the address `0xdC848f8Ce25BFAdD7105DD902BcB162f656Cf044`, and `agent-context` and all three `agent-endpoint` records are `absent`. The summary is `address_only`. On Sepolia the name has no address and no records. With `--a2a` given, the same read exits 5 and lists `agent-endpoint[a2a]` under `missing`. The name therefore does not yet advertise an A2A, MCP or web endpoint, and this adapter reports no endpoint as advertisable. Setting those records is a write on the name owner's side and is handed to Argon; this package does not perform it.

Tests use an injected reader with synthetic values, a saved-records replay through the real command, and a local JSON-RPC server that reports chain 5 to prove the command stops after `eth_chainId`. They do not call the public network.

## Explorer proof

`explorer-cli.ts` builds a public, reproducible JSON proof of what Ethereum mainnet says about a name at one fixed block. It is read-only with a budget of 0. It reuses the checks in `packages/identity` (chain ID 1, block pinning with a canonical-hash recheck, Universal Resolver implementation evidence and the ENSIP-25 registration verifier) and the record states above. The identity package needs its own dependencies: run `npm ci --prefix packages/identity` first.

```sh
node explorer-cli.ts nograos.eth --out samples/nograos-eth-proof.json
node explorer-cli.ts nograos.eth --block 26559157
node explorer-cli.ts --replay samples/nograos-eth-proof.json
```

The RPC comes from `ENS_RPC_URL` (default: a public RPC). Its address is never printed, so a proof is safe to publish. The contract is `schema: "nograos.ens-explorer-proof/v1"`:

| Section | Content |
|---|---|
| `status` | `complete`, `incomplete` (something required is missing), `conflict` (a record disagrees with the card or the registry), `unknown` (unreadable, wrong chain or the block stopped being canonical). |
| `onchain` | `chain`; `block` with `number`, `hash`, `timestamp_unix_s`, `timestamp_utc`, `still_canonical`; `resolver` (address, Universal Resolver version and implementation); `address`, `agent_context` and `endpoints` with a state per field; `ensip25`. It depends only on the name and the block. |
| `offchain` | One dated HTTP observation of the Agent Card: `url`, `fetched_at`, `http_status`, `bytes`, `sha256`, a short `summary`, and `endpoint_card_match`: `matches_card_url`, `matches_interface`, `mismatch`, `no_record` or `card_unavailable`/`card_invalid`. The card is fetched over HTTPS without redirects, credentials or more than 256 KiB. |
| `missing_fields` | Every field that is not present, sorted. |

`ensip25` is `verified` only when an independent registry check passes for the `--agent-id` you give (the canonical Ethereum Identity Registry used by `packages/identity`): the registry's registration file must name the ENS name and the name must carry the `agent-registration[registry][agentId]` record. Without an agent ID it is `missing`; unreadable evidence is `unknown`; disagreement is `mismatch`.

Exit 0 `complete`, 3 `incomplete`, 1 `conflict` or a replay that differs, 4 `unknown` or unavailable, 2 usage. `--replay` re-reads the saved block and compares `onchain` only, so a changed card does not break it. `--chain-file` and `--card-file` replay saved data with no network for QA; the proof is then marked `input: saved_files`.

[`samples/nograos-eth-proof.json`](samples/nograos-eth-proof.json) was produced against Ethereum mainnet on 2026-12-04 at 20:23 UTC (block 26559157). It is `incomplete`: `nograos.eth` has an address and a Universal Resolver v2 resolver, but `agent-context` and every `agent-endpoint` record are absent, so there is nothing to match against the card, which itself loads and has a stable `sha256`. `--replay` of that file reports `match`. The sample holds public data only.

Agent Card validation: the card must follow A2A v1.0 structure (name, description, version, https supportedInterfaces with protocolBinding and protocolVersion, capabilities, default modes, skills with id, name, description and tags) before the A2A link can be complete. An empty JSON or broken card is invalid with alidation_errors, the proof is incomplete and the command exits 3. The reference card is in samples/nograos-agent-card.json.
Replay: a match needs both proofs to have a canonical block after all reads. If the canonical hash changed, building ends as unknown (exit 4) and a replay of the same data is unknown too (exit 4); a saved proof that was never canonical reports saved.proof_not_canonical (exit 1).
ENSIP-25: --registry 0x.. --agent-id ID requires one attestation. The registry must be a structurally valid ERC-7930 interoperable address (version 0x0001, exact lengths, EVM address 20 bytes); a short value such as 0x12 is reported as inconsistent and the command exits 1.

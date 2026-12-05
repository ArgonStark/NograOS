# Publishing the ENS records for nograos.eth: preflight for the owner

Nothing here signs or sends. The owner signs from their own wallet. Read on 2026-12-05.

## What would be written

| Field | Value |
|---|---|
| Network | Ethereum mainnet (chain id 1) |
| Name | `nograos.eth` (ENSv2 ETHRegistry `0xf60aba43e1f7f3dab1186ff03b561401c9df85e2`) |
| Owner, the account that must sign | `0xdC848f8Ce25BFAdD7105DD902BcB162f656Cf044` (read from the registry) |
| Resolver, the contract that receives the call | `0x0be51AaFB425AA1747cDDe84aa3ad01E0b493277` (ENSv2 PermissionedResolver) |
| Call | `setText(bytes name, string key, string value)`, name DNS-encoded `0x076e6f6772616f730365746800` |
| Record 1 | `agent-endpoint[a2a]` = `https://nograos.com/a2a/v1` (the card interface, not the card URL) |
| Record 2 | `agent-context` = the NograOS profile in HOL. **Value not set:** the HOL profile address is not in the repository and is not invented here. It is needed from the Lead. |

The A2A endpoint is the JSON-RPC interface the Agent Card declares. The card URL (`https://nograos.com/.well-known/agent-card.json`) is a different thing; the explorer proof accepts either and reports which one matched.

## Preflight (simulation from the owner address, not a transaction)

Command: `node packages/provider-discovery/ens-records-preflight.ts nograos.eth "agent-endpoint[a2a]" "https://nograos.com/a2a/v1"`

Every read and the simulation are pinned to one block and the block hash is checked again at the end. Before any estimate it rejects a zero owner (`name_not_registered`), an expired name (`name_expired`), a zero resolver (`resolver_missing`) and a resolver without code (`resolver_has_no_code`). A failure prints a fixed code, never the raw RPC text or its address. Exit: 0 every simulation ok, 3 rejected or reverted, 4 unavailable or block moved, 2 usage.

Result at block 26564003 (hash `0x148a2435bbe2c9740dc4573eee4917c25d593f311bbdac09179be96e1326347a`): the simulation succeeds, so the owner holds the permission to set this key. Estimated gas 70,592 units. The fee is volatile: at that block the cap was 36.4 gwei (twice the base fee plus the node's priority suggestion), an upper bound of about 0.0026 ETH, where a few minutes earlier it was about 1.3 gwei. Re-run the command right before signing.

The report contains the exact transaction fields to sign (`payload`: from, to, value 0, calldata) and the read-back commands. For record 1 the calldata is:

```
0xc7279f88000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000000d076e6f6772616f7303657468000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000136167656e742d656e64706f696e745b6132615d00000000000000000000000000000000000000000000000000000000000000000000000000000000000000001a68747470733a2f2f6e6f6772616f732e636f6d2f6132612f7631000000000000
```

Record 2 (`agent-context`) has no payload until its value is known.

## After the owner signs (what gets recorded)

1. The transaction hash and the finalized receipt: status success, block number, link.
2. A read-back of each record at that block or later (the `readback` list of the report): `node packages/provider-discovery/ens-report.ts nograos.eth --a2a https://nograos.com/a2a/v1` exits 0, and `node packages/provider-discovery/explorer-cli.ts nograos.eth` shows `onchain.endpoints.a2a.state: present`.
3. ENSIP-25 is verified apart: it needs an independent registry and an agent id, and a two-way check (the ENS record names the registry and the registry names the name). Until both exist, `ensip-25` stays in `missing_fields`. Nothing is claimed from the ENS record alone.

On-chain confirmation is recorded only after the records are read from mainnet and match.

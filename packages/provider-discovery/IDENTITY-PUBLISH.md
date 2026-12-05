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

## Fresh estimate (simulation from the owner address, not a transaction)

Command: `node packages/provider-discovery/ens-records-preflight.ts nograos.eth "agent-endpoint[a2a]" "https://nograos.com/a2a/v1"`

Result at block 26563862 (hash `0x23a105b65ef26d52f8fcc2c0ad06ef52dc887f6fd9ddbce3eceaf0aca71375a8`): the simulation succeeds, so the owner holds the permission to set this text key. Estimated gas 70,592 units; max fee 1.27 gwei; upper bound about 0.00009 ETH for this record. A second record is a second call and its gas depends on the value length; re-run the command with both values before signing, because the fee moves.

## After the owner signs (what gets recorded)

1. The transaction hash and the finalized receipt: status success, block number, link.
2. A read-back of each record at that block or later: `node packages/provider-discovery/ens-report.ts nograos.eth --a2a https://nograos.com/a2a/v1` exits 0, and `node packages/provider-discovery/explorer-cli.ts nograos.eth` shows `onchain.endpoints.a2a.state: present`.
3. ENSIP-25 is verified apart: it needs an independent registry and an agent id, and a two-way check (the ENS record names the registry and the registry names the name). Until both exist, `ensip-25` stays in `missing_fields`. Nothing is claimed from the ENS record alone.

On-chain confirmation is recorded only after the records are read from mainnet and match.

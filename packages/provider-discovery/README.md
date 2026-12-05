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

ENSIP-25: --registry 0x.. --agent-id ID requires one attestation. The registry must be a structurally valid ERC-7930 interoperable address (version 0x0001, exact lengths, EVM address 20 bytes); a short value such as 0x12 is reported as inconsistent and the command exits 1.

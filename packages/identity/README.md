# ENS agent identity

Use Node.js 24 and run these commands from the repository root.

```sh
npm ci --prefix packages/identity
npm test --prefix packages/identity
node packages/identity/example.ts worker.example.eth 1
```

The fixture returns `worker.example.eth`, chain ID `1`, resolver `0x1111111111111111111111111111111111111111`, the context `NograOS fixture worker for metered jobs.`, and endpoint `https://worker.example.com/a2a`.

## Ethereum mainnet

Set `ENS_RPC_URL` in the environment to your Ethereum mainnet JSON-RPC endpoint. Pass the ENS name as a positional argument or set `ENS_NAME`. The project demo needs a confirmed NograOS name with both `agent-context` and `agent-endpoint[a2a]` populated.

```sh
node packages/identity/cli.ts
node packages/identity/cli.ts --probe-text url ens.eth
```

The first command reads the configured project name. The second reads a public control text record without requiring ENSIP-26 records. Use `--block NUMBER` with either command to reproduce a read against an RPC that serves the selected block.

The provider checks `eth_chainId` and pins resolver discovery, proxy implementation evidence, and record reads to one block number. `evidence.universal_resolver_version` reports a match against the official Universal Resolver implementation addresses as `v1`, `v2`, or `unknown`. It identifies the Universal Resolver implementation at that block. Custom record resolvers have their own implementations. CCIP Read is disabled, so records that require an off-chain gateway fail the read. The CLI keeps the configured RPC URL out of output and never contacts the A2A endpoint.

[ENS deployments](https://docs.ens.domains/learn/deployments/) · [ENSIP-26](https://docs.ens.domains/ensip/26/) · [viem](https://viem.sh/)

## ENSv2 publishing permissions

See the [subname delegation plan](delegation.md) for operator inputs, scoped publication rights, revocation, and the local ABI-based fixture.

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

## Verify an agent’s ENS registration on mainnet

With `ENS_RPC_URL` set, supply the ENS name and decimal ERC-8004 agent ID you intend to verify. Set `BLOCK` to a mainnet block height served by your RPC to reproduce a result. Omit `--block "$BLOCK"` to inspect the latest height.

```sh
npm run inspect-registration --prefix packages/identity -- --block "$BLOCK" "$ENS_NAME" "$AGENT_ID"
```

The command reads `tokenURI(agentId)` from the canonical Ethereum mainnet Identity Registry. It checks the registration file for the named ENS service and reads the corresponding `agent-registration[registry][agentId]` ENS text record at the same block height. It checks the block hash before and after the reads. The JSON reports each side separately without printing registration file contents. [ENSIP-25](https://docs.ens.domains/ensip/25/) · [ERC-8004 registration format](https://eips.ethereum.org/EIPS/eip-8004) · [Registry deployments](https://github.com/erc-8004/erc-8004-contracts#ethereum-mainnet)

| Status | Exit code | Evidence |
| --- | --- | --- |
| `verified` | 0 | The inline registration claims the name and its ENS attestation is nonempty. |
| `mismatch` | 1 | At least one required side is demonstrably absent. |
| `unknown` | 2 | Evidence is incomplete or unreadable, the canonical hash changed, or the input is invalid. |

Supported registration files are inline `data:application/json;base64,` JSON with at most 128 KiB of base64 payload. HTTPS and IPFS metadata produce `unsupported_uri` for the registry side. Reads use only the operator’s RPC. This checks a name association. Endpoint availability, control of a signing key and authority to publish records each require separate evidence.

A public negative control using `ens.eth` and agent `167` at Ethereum block `26556996` returned `mismatch` with both sides absent. The Universal Resolver at that block reported the managed proxy and the documented v2 implementation `0x06Fdd07F007ADaC667177b46aB2EB9A75132Cfd5`. The block hash was `0x3eab1dbd96e440fab7d0009dd77617c8969625448f5996319c5f4635afa9aebf`. The ENS deployment page describes registration and resolution during the launch transition. Recheck the relevant contract at a pinned height for each deployment claim. [Ethereum block](https://etherscan.io/block/26556996) · [ENS deployments](https://docs.ens.domains/learn/deployments/)

## Public demo evidence

| Draft | Current scope |
| --- | --- |
| [ENSIP-25](https://docs.ens.domains/ensip/25/) | The inspection command checks a registry entry and the matching ENS attestation. A project demonstration needs the operator’s registered agent ID and actual name. |
| [ENSIP-26](https://docs.ens.domains/ensip/26/) | Discovery reads `agent-context` and `agent-endpoint[a2a]`. A live demonstration needs the published records and a reachable service. |
| [ENSIP-28](https://docs.ens.domains/ensip/28/) | The package does not verify signed ENS name-owned account associations. |
| [ENSIP-31](https://docs.ens.domains/ensip/31/) | The package does not read or publish ordered ENS payment preferences. |

The ETHGlobal Agentic Markets ENS track requests a functional live URL, meaningful ENSv2 usage and a registered name that resolves. The package supplies reproducible mainnet reads for the identity portion of that demonstration. Run the existing permission preflight separately for any publishing grant. [ETHGlobal ENS track](https://ethglobal.com/events/agenticmarkets/prizes) · [Permission preflight](delegation.md)

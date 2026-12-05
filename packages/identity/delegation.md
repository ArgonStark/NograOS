# ENSv2 subname delegation plan

## Inputs

| Input | Local example | Mainnet operator input |
| --- | --- | --- |
| Chain ID | `1`, identifying the ABI used by the fixture | `1`, verified with `eth_chainId` |
| Parent ENS name | `example.eth` | The ENSv2 parent the team controls |
| Full subname | `worker.example.eth` | A normalized direct child of the parent |
| Accounts | Synthetic admin and service addresses | Team resolver admin and separate service address |
| Resolver | Local object per instance | The dedicated Permissioned Resolver proxy for the subname |

The service edits `agent-endpoint[a2a]`. The team retains control of `agent-context`. A service that only reads the records needs no grant.

## Operator procedure

1. Verify the chain ID and the parent's ENSv2 registry path. Reuse its child registry or have the authorized parent operator attach one through `setSubregistry`. Use an authorized `ROLE_REGISTRAR` holder to register the child label with the team owner, resolver proxy, expiry, and intended registry roles. Keep all registry permissions with the team. [Issuing subnames](https://docs.ens.domains/ensv2/subnames/)
2. Deploy a dedicated Permissioned Resolver instance through the Verifiable Factory or verify the instance already assigned to the child. Check that the parent and sibling names have separate resolvers. The mainnet deployment artifact describes the implementation ABI. Call the subname's proxy address. Have the team's authorized resolver writer publish the initial context and endpoint. [ENS deployments](https://docs.ens.domains/learn/deployments/) · [Pinned PermissionedResolverImpl ABI](https://github.com/ensdomains/contracts-v2/blob/4f47cbcc11462fb413196e6b5c0f8090247a6c08/contracts/deployments/mainnet/PermissionedResolverImpl.json)
3. Use the team account with effective `ROLE_SET_TEXT_ADMIN` to call `grantSetterRoles(setter, service)`. Encode `setter` as `setText(dnsEncodedSubname, "agent-endpoint[a2a]", "")`. The resolver uses the setter selector and text key. The name and placeholder value do not constrain the resulting grant. The service receives `ROLE_SET_TEXT` (`1 << 4`) at `uint256(keccak256(bytes("agent-endpoint[a2a]")))`. [Permissioned Resolver](https://docs.ens.domains/ensv2/permissioned-resolver/)
4. Verify the service's effective roles with `hasRoles(resource, 16, service)` for the endpoint and context resources and `hasRootRoles(16, service)` for resolver-wide access. Expect `true` for the endpoint and `false` for context and root when this is the service's only grant. The endpoint edit is allowed for every name served by this resolver instance. The dedicated instance limits the effect to the team's child while it serves that child alone. The grant refuses the context edit and confers no role administration. [Enhanced Access Control](https://docs.ens.domains/ensv2/enhanced-access-control/)
5. To rotate or remove the service, have the team admin call `revokeRoles(endpointResource, 16, service)` on the same proxy. Recheck effective access with `hasRoles`. An independent root grant would still allow the write and requires separate revocation. A revoked writer's previously published endpoint remains until an authorized writer replaces or clears it. [Enhanced Access Control](https://docs.ens.domains/ensv2/enhanced-access-control/)

## Local verification

From the repository root after installing the identity package dependencies, run:

```sh
node --test packages/identity/delegation.test.ts
```

To exercise different synthetic inputs in PowerShell:

```powershell
$env:ENS_DELEGATION_PARENT = 'demo.eth'
$env:ENS_DELEGATION_NAME = 'publisher.demo.eth'
$env:ENS_DELEGATION_CHAIN_ID = '1'
node --test packages/identity/delegation.test.ts
```

The fixture encodes and decodes `grantSetterRoles`, `revokeRoles`, and `setText` using the pinned ABI signatures. It models permissions in memory. It observed refusal before the grant, an allowed endpoint edit after the admin grant, refusal of a context edit and of service-led role changes, and refusal after the admin revokes the grant. It also observed that a sibling sharing the resolver would be editable for the same key, while the separate resolver refused that write. The run uses no RPC, wallet, transactions, deployed bytecode, or ENS registrations. It supplies local policy evidence only.

## Read-only owner preflight

From the repository root, set `ENS_RPC_URL` to an Ethereum mainnet RPC in your environment. Use the actual subname and its expected resolver proxy, plus the service's public address. The name can also come from `ENS_NAME`. The following command uses synthetic addresses and a fixture block to illustrate the syntax. Omit `--block` to inspect the latest block returned by your RPC.

```sh
npm run preflight --prefix packages/identity -- --resolver 0x1111111111111111111111111111111111111111 --service 0x2222222222222222222222222222222222222222 --state after-grant --block 291 worker.example.eth
```

An excerpt of the matching `after-grant` report from the synthetic RPC test is shown below. The full report includes the input subname, service, resolver address, and Universal Resolver deployment evidence.

```json
{
  "status": "verified",
  "expected_state": "after-grant",
  "assignment": {
    "status": "match",
    "expected": "0x1111111111111111111111111111111111111111",
    "actual": "0x1111111111111111111111111111111111111111"
  },
  "roles": {
    "endpoint": { "expected": "0x10", "actual": "0x10", "matches": true },
    "context": { "expected": "0x0", "actual": "0x0", "matches": true },
    "root": { "expected": "0x0", "actual": "0x0", "matches": true }
  }
}
```

`before-grant` and `after-revoke` both expect zero for all three bitmaps. `after-grant` expects only `ROLE_SET_TEXT` (`0x10`) on `agent-endpoint[a2a]`, including any inherited root roles when computing the effective bitmap. A nonzero root bitmap is an excess permission in every phase. The CLI checks the canonical hash at the selected height before and after the assignment and role reads. A changed or unavailable hash discards those observations and returns `unknown`. A stable hash appears as `evidence.block_hash`. This inspection is limited to the endpoint, context, and root resources. [Enhanced Access Control](https://docs.ens.domains/ensv2/enhanced-access-control/)

| Result | Exit | Meaning |
| --- | --- | --- |
| `verified` | `0` | A direct resolver assignment and all inspected bitmaps match. |
| `mismatch` | `1` | The assignment is missing, inherited, or points elsewhere, or a readable permission check differs. The CLI skips role reads when it cannot confirm the expected assignment. |
| `unknown` | `2` | The RPC could not be verified, or the available reads leave the result undetermined. An unreadable or dependent `actual` bitmap and its `matches` value are `null`. Invalid arguments also exit `2` with usage feedback. |

The operator must independently verify that the expected proxy serves only this subname. The preflight checks this name's assignment and the listed resolver resources. It cannot prove exclusivity or audit unrelated key-scoped grants. [Permissioned Resolver](https://docs.ens.domains/ensv2/permissioned-resolver/)

## Mainnet owner previews for an owned agent subname

The owner CLI checks the current `.eth` token controller and requested child against Ethereum Mainnet. Its inspection distinguishes a resolver inherited from the parent from an entry registered in an attached child registry.

```sh
npm run owner-action --prefix packages/identity -- inspect treasury.nograos.eth
```

If the CLI reports an unavailable RPC, rerun with `--diagnose`. It prints the failed phase and a bounded failure code to stderr with credentials and RPC addresses omitted. You can set `ENS_RPC_URL` to an HTTPS Ethereum Mainnet node. Each public fallback makes its own fresh observation and checks the same numbered block after simulation.

If an HTTPS RPC responds to system curl but Node's HTTP client times out, add `--rpc-via-curl` on a system with `/usr/bin/curl` installed. This changes only the HTTP transport and retains the same pinned block, owner and simulation checks.

For a parent without a subregistry, run one action at a time. Set `owner` to the verified public Ethereum address. After inspecting a draft, the owner can copy its `to`, `data` and zero ETH `value_wei` to their Ethereum wallet's transaction review. Confirm the network, call, gas and destination in the wallet. Wait for a successful receipt and rerun inspection before the next action. These commands do not connect to a wallet or broadcast. [Issuing ENSv2 subnames](https://docs.ens.domains/ensv2/subnames/) · [Mainnet deployments](https://docs.ens.domains/learn/deployments/)

```sh
npm run owner-action --prefix packages/identity -- deploy-registry treasury.nograos.eth --owner "$owner"
npm run owner-action --prefix packages/identity -- set-registry-parent treasury.nograos.eth --owner "$owner"
npm run owner-action --prefix packages/identity -- attach-registry treasury.nograos.eth --owner "$owner"
npm run owner-action --prefix packages/identity -- deploy-resolver treasury.nograos.eth --owner "$owner"
npm run owner-action --prefix packages/identity -- register-child treasury.nograos.eth --owner "$owner" --expiry-unix "$child_expiry"
```

The registry proxy uses the official per-parent UserRegistry salt and its own factory. The resolver proxy uses a separate NograOS salt derived from the exact child's namehash and the registered owner. The CLI verifies the active factory implementations, parent link, signer and relevant roles. Each preview is validated by `eth_call` at the pinned block where its prerequisites were read. Deployment simulation must return the predicted CREATE2 address. The child expiry must be within its active parent's term and at least one day in the future. [Verifiable Factory](https://docs.ens.domains/ensv2/verifiable-factory/) · [Pinned registry source](https://github.com/ensdomains/contracts-v2/blob/241fa261ebece028d908610f7c1a306efa947a89/contracts/src/registry/PermissionedRegistry.sol)

Publish the child's initial records from the owner wallet. Before delegating, independently verify this child is the only name served by the resolver instance. The CLI checks direct assignment and rejects a resolver shared with the parent or the nominated sibling. It cannot enumerate assignments by addresses that independently choose the same resolver. Use the independent service's public address for `delegate`. [Permissioned Resolver](https://docs.ens.domains/ensv2/permissioned-resolver/)

```sh
npm run owner-action --prefix packages/identity -- grant treasury.nograos.eth --owner "$owner" --delegate "$delegate" --confirm-isolated-resolver
npm run preflight --prefix packages/identity -- --resolver "$child_resolver" --service "$delegate" --state after-grant treasury.nograos.eth
npm run owner-action --prefix packages/identity -- revoke treasury.nograos.eth --owner "$owner" --delegate "$delegate" --confirm-isolated-resolver
npm run preflight --prefix packages/identity -- --resolver "$child_resolver" --service "$delegate" --state after-revoke treasury.nograos.eth
```

Grant and revoke previews cover only the `agent-endpoint[a2a]` text key. The before/after proof checks that the delegate gains and loses that bit and has neither root nor agent-context roles. Use real grant and revoke receipts alongside the readback when presenting an on-chain demonstration. [Enhanced Access Control](https://docs.ens.domains/ensv2/enhanced-access-control/)

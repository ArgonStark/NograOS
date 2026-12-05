import {
  createPublicClient, decodeAbiParameters, encodeFunctionData, getAddress,
  http, parseAbi, toHex, zeroAddress, type Address,
} from 'viem';
import { mainnet } from 'viem/chains';
import { normalize, packetToBytes } from 'viem/ens';
import { EnsDiscoveryError, type EnsProvider } from './index.ts';

// Canonical Ethereum mainnet deployment in the ENS deployments table.
export const universalResolver = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe';
export const ethRegistryV2 = '0xf60aba43e1f7f3dab1186ff03b561401c9df85e2';
const managedProxy = '0xcffd2ae680cd110d28739a70922636b5937b022b';
const v1Implementation = '0x804bf0d289c8353a0bafdaaf9069ab14c92b2099';
const v2Implementation = '0x06fdd07f007adac667177b46ab2eb9a75132cfd5';
const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

const universalAbi = parseAbi([
  'function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 resolverOffset)',
  'function resolve(bytes name, bytes data) view returns (bytes result, address resolver)',
]);
const textAbi = parseAbi(['function text(bytes32 node, string key) view returns (string)']);
const agentAbi = parseAbi(['function tokenURI(uint256 agentId) view returns (string)']);
// PermissionedResolverImpl ABI pinned in delegation.md.
const rolesAbi = parseAbi(['function roles(uint256 resource, address account) view returns (uint256)']);

export async function connectMainnetEns(rpcUrl: string, requestedBlock?: bigint, pinBlockHash = false) {
  const url = URL.canParse(rpcUrl) ? new URL(rpcUrl) : null;
  if (!url || !['https:', 'http:'].includes(url.protocol)) throw new Error('Set ENS_RPC_URL to an HTTP(S) RPC URL');

  const client = createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl, { timeout: 12_000, retryCount: 0 }),
    ccipRead: false,
  });
  let blockNumber: bigint;
  let initialBlockHash: string | null = null;
  async function readCanonicalBlockHash() {
    const { hash, number } = await client.getBlock({ blockNumber });
    if (number !== blockNumber || !hash || !/^0x[0-9a-f]{64}$/i.test(hash) || /^0x0{64}$/i.test(hash)) {
      throw new Error('RPC did not return a canonical block hash for the selected height');
    }
    return hash.toLowerCase();
  }
  let implementation: Address;
  let intermediary: Address | undefined;
  try {
    if (await client.getChainId() !== mainnet.id) {
      throw new EnsDiscoveryError('rpc_failure', 'ENS RPC must report Ethereum mainnet chain ID 1');
    }
    blockNumber = requestedBlock ?? await client.getBlockNumber();
    if (pinBlockHash) initialBlockHash = await readCanonicalBlockHash();
    async function readImplementation(address: Address) {
      const word = await client.getStorageAt({ address, slot: implementationSlot, blockNumber });
      return word && word !== '0x' ? getAddress(`0x${word.slice(-40)}`) : zeroAddress;
    }
    implementation = await readImplementation(universalResolver);
    if (implementation.toLowerCase() === managedProxy) {
      intermediary = implementation;
      implementation = await readImplementation(intermediary);
    }
  } catch (error) {
    if (error instanceof EnsDiscoveryError) throw error;
    // Transport errors can include the configured RPC URL and credentials.
    throw new EnsDiscoveryError('rpc_failure', 'Could not verify the mainnet RPC and ENS deployment');
  }

  const version = implementation.toLowerCase() === v1Implementation ? 'v1'
    : implementation.toLowerCase() === v2Implementation ? 'v2' : 'unknown';
  async function findResolver(name: string) {
    const dnsName = toHex(packetToBytes(normalize(name)));
    const [resolver, node, offset] = await client.readContract({
      address: universalResolver, abi: universalAbi, functionName: 'findResolver',
      args: [dnsName], blockNumber,
    });
    return resolver === zeroAddress ? null : { dnsName, resolver, node, offset };
  }
  const provider: EnsProvider = {
    async getResolver(name, chainId) {
      if (chainId !== mainnet.id) throw new RangeError('Provider supports only Ethereum mainnet');
      const match = await findResolver(name);
      if (!match) return null;
      const { dnsName, resolver, node } = match;

      return {
        resolver,
        async getText(key) {
          const data = encodeFunctionData({ abi: textAbi, functionName: 'text', args: [node, key] });
          const [result, recordResolver] = await client.readContract({
            address: universalResolver, abi: universalAbi, functionName: 'resolve',
            args: [dnsName, data], blockNumber,
          });
          if (recordResolver !== resolver) throw new Error('ENS resolver differs from the lookup result');
          const [value] = decodeAbiParameters([{ type: 'string' }], result);
          return value || null;
        },
      };
    },
  };

  return {
    provider,
    initialBlockHash,
    readCanonicalBlockHash,
    readAgentURI(registry: Address, agentId: bigint) {
      return client.readContract({address: registry, abi: agentAbi, functionName: 'tokenURI', args: [agentId], blockNumber});
    },
    async readAssignment(name: string) {
      const match = await findResolver(name);
      return match && { resolver: match.resolver, inherited: match.offset !== 0n };
    },
    readRoleBitmap(resolver: Address, resource: bigint, account: Address) {
      return client.readContract({
        address: resolver, abi: rolesAbi, functionName: 'roles', args: [resource, account], blockNumber,
      });
    },
    evidence: {
      chain_id: mainnet.id,
      block: blockNumber.toString(),
      universal_resolver: universalResolver,
      managed_proxy: intermediary,
      implementation,
      universal_resolver_version: version,
    },
  };
}

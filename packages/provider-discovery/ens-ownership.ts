import { createPublicClient, http, labelhash, namehash, parseAbi, type Address } from 'viem';
import { mainnet } from 'viem/chains';

/**
 * Read-only ownership of a .eth name on Ethereum mainnet at one block. ENSv2 is the live default deployment
 * (https://docs.ens.domains/learn/deployments): the ETHRegistry (a PermissionedRegistry) holds the owner, expiry and
 * resolver of a second-level name. The ENSv1 registry, NameWrapper and .eth registrar are read as a separate legacy
 * check, because an unmigrated name still lives there. No wallet and no writes. Each source is reported on its own;
 * a failed read is `unreadable`, never guessed.
 */
export const contracts = {
  ethRegistryV2: '0xf60aba43e1f7f3dab1186ff03b561401c9df85e2' as Address,
  registry: '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e' as Address,
  nameWrapper: '0xD4416b13d2b3a9aBae7AcD5D6C2BbDBE25686401' as Address,
  baseRegistrar: '0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85' as Address,
};
const abi = parseAbi([
  'function getTokenId(uint256 anyId) view returns (uint256)',
  'function getExpiry(uint256 anyId) view returns (uint256)',
  'function getResolver(string label) view returns (address)',
  'function owner(bytes32 node) view returns (address)',
  'function resolver(bytes32 node) view returns (address)',
  'function ownerOf(uint256 id) view returns (address)',
  'function nameExpires(uint256 id) view returns (uint256)',
]);

export interface Reader { readContract(args: any): Promise<unknown> }
type Value<T> = { state: 'present'; value: T } | { state: 'unreadable' };

/**
 * `owned` only when the controlling source was read completely. `unowned` when every essential read worked and
 * no source names a live owner. Anything else is `unknown`: an unreadable call is never turned into an answer.
 */
function ownershipStatus(r: { tokenId: Value<bigint>; v2Owner: Value<string>; v2Expiry: Value<bigint>; v2Resolver: Value<string>;
  registryOwner: Value<string>; source: string; live: (v: Value<string>) => boolean }): 'owned' | 'unowned' | 'unknown' {
  const v2Complete = [r.tokenId, r.v2Owner, r.v2Expiry, r.v2Resolver].every(v => v.state === 'present');
  if (r.source === 'ensv2') return v2Complete ? 'owned' : 'unknown';
  if (r.source === 'ensv1') return 'owned';
  return v2Complete && r.registryOwner.state === 'present' ? 'unowned' : 'unknown';
}

export async function readOwnership(client: Reader, name: string, blockNumber: bigint) {
  const match = /^([a-z0-9-]+)\.eth$/.exec(name);
  if (!match) throw new RangeError('name must be a second-level .eth name');
  const node = namehash(name);
  const label = BigInt(labelhash(match[1]));
  const read = async <T>(address: Address, functionName: string, arg: unknown): Promise<Value<T>> => {
    try { return { state: 'present', value: (await client.readContract({ address, abi, functionName, args: [arg], blockNumber })) as T }; }
    catch { return { state: 'unreadable' }; }
  };
  const zero = '0x0000000000000000000000000000000000000000';
  const live = (v: Value<string>) => v.state === 'present' && v.value.toLowerCase() !== zero;
  // ENSv2: owner of the current token for this label, its expiry and resolver, all from the ETHRegistry.
  const tokenId = await read<bigint>(contracts.ethRegistryV2, 'getTokenId', label);
  const v2Owner = tokenId.state === 'present' ? await read<string>(contracts.ethRegistryV2, 'ownerOf', tokenId.value) : { state: 'unreadable' } as Value<string>;
  const v2Expiry = await read<bigint>(contracts.ethRegistryV2, 'getExpiry', label);
  const v2Resolver = await read<string>(contracts.ethRegistryV2, 'getResolver', match[1]);
  // ENSv1 legacy sources, for names that were never migrated.
  const registryOwner = await read<string>(contracts.registry, 'owner', node);
  const resolver = await read<string>(contracts.registry, 'resolver', node);
  const wrapped = registryOwner.state === 'present' && registryOwner.value.toLowerCase() === contracts.nameWrapper.toLowerCase();
  const wrapperOwner = wrapped ? await read<string>(contracts.nameWrapper, 'ownerOf', BigInt(node)) : null;
  const registrant = await read<string>(contracts.baseRegistrar, 'ownerOf', label);
  const expires = await read<bigint>(contracts.baseRegistrar, 'nameExpires', label);
  const utc = (v: Value<bigint>) => v.state === 'present' && v.value > 0n ? new Date(Number(v.value) * 1000).toISOString() : null;
  const legacyController = wrapped ? wrapperOwner! : registryOwner;
  const source = live(v2Owner) ? 'ensv2' : live(legacyController) ? 'ensv1' : 'none';
  return {
    name, node, block: blockNumber.toString(),
    ensv2: { eth_registry: contracts.ethRegistryV2, owner: v2Owner, expires_utc: utc(v2Expiry), resolver: v2Resolver },
    legacy_v1: {
      registry: { address: contracts.registry, owner: registryOwner, resolver },
      wrapped,
      name_wrapper: wrapperOwner ? { address: contracts.nameWrapper, owner: wrapperOwner } : null,
      eth_registrar: { address: contracts.baseRegistrar, registrant, expires_utc: utc(expires) },
    },
    // The controlling account comes from ENSv2 when it holds the name, else from the legacy sources.
    controller_source: source,
    controller: source === 'ensv2' ? v2Owner : source === 'ensv1' ? legacyController : { state: 'unreadable' } as Value<string>,
    status: ownershipStatus({ tokenId, v2Owner, v2Expiry, v2Resolver, registryOwner, source, live }),
  };
}

if (import.meta.main) {
  // Exit: 0 owned and canonical, 3 unowned (read completely), 4 unknown (unreadable call, wrong chain, unstable block), 2 usage.
  const [name, ...rest] = process.argv.slice(2);
  const blockFlag = rest[0] === '--block' ? rest[1] : undefined;
  if (!name || (rest.length > 0 && (rest.length !== 2 || blockFlag === undefined || !/^\d+$/.test(blockFlag)))) {
    console.error('Usage: node ens-ownership.ts NAME.eth [--block NUMBER]  (RPC: ENS_RPC_URL, default public RPC)');
    process.exitCode = 2;
  } else {
    try {
      const client = createPublicClient({ chain: mainnet, transport: http(process.env.ENS_RPC_URL || 'https://ethereum-rpc.publicnode.com', { timeout: 10_000, retryCount: 0 }) });
      if (await client.getChainId() !== 1) throw new Error('wrong chain');
      const number = blockFlag === undefined ? await client.getBlockNumber() : BigInt(blockFlag);
      const block = await client.getBlock({ blockNumber: number });
      const report = await readOwnership(client as unknown as Reader, name, number);
      const again = await client.getBlock({ blockNumber: number });
      const stable = again.hash === block.hash;
      const status = stable ? report.status : 'unknown';
      console.log(JSON.stringify({ ...report, status, block_hash: block.hash, block_timestamp_utc: new Date(Number(block.timestamp) * 1000).toISOString(),
        still_canonical: stable, budget: { spent_tinybar: '0', writes: false } }, null, 2));
      process.exitCode = ({ owned: 0, unowned: 3, unknown: 4 } as const)[status];
    } catch {
      // Transport errors can carry the RPC address, so none of the error text is printed.
      console.log(JSON.stringify({ status: 'unknown', reason: 'Canonical mainnet evidence unavailable. Check ENS_RPC_URL and the block.' }));
      process.exitCode = 4;
    }
  }
}

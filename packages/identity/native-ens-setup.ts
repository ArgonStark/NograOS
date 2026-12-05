import { isIP } from 'node:net';
import { encodeFunctionData, getAddress, isAddress, keccak256, labelhash, namehash, parseAbi, toHex,
  zeroAddress, type Address, type Hex } from 'viem';
import { normalize, packetToBytes } from 'viem/ens';
import { ethRegistryV2, universalResolver } from './mainnet.ts';

/**
 * Read-only ENSv2 owner setup for the NograOS wallet/identity shell. `readNativeEnsStatus` observes one pinned
 * mainnet block; `draftNativeEnsSetup` derives one unsigned, scoped `setText` proposal from the pinned
 * PermissionedResolver ABI. Nothing here holds keys, signs, broadcasts, quotes fees or writes records.
 * Failures carry fixed codes so RPC URLs or credentials never leak.
 */
export const CHAIN_ID = 1;
export const allowedKeys = ['agent-endpoint[a2a]', 'url'] as const;
const textRole = 1n << 4n;
const maxObservationAge = 120n;
const hash32 = /^0x[0-9a-f]{64}$/i;
const uint256 = (value: unknown): value is bigint => typeof value === 'bigint' && value >= 0n && value < 1n << 256n;

type Block = { number: bigint; hash: Hex; timestamp: bigint };
export interface NativeEnsReadClient {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getBlock(args: { blockNumber: bigint }): Promise<Block>;
  readContract(args: { address: Address; abi: unknown; functionName: string; args: unknown[]; blockNumber: bigint }): Promise<unknown>;
  getCode(args: { address: Address; blockNumber: bigint }): Promise<Hex | undefined>;
}
export interface NativeEnsClient extends NativeEnsReadClient {
  estimateGas(args: { account: Address; to: Address; data: Hex; blockNumber: bigint }): Promise<bigint>;
}

const universalAbi = parseAbi(['function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 resolverOffset)']);
const registryAbi = parseAbi([
  'function ownerOf(uint256 id) view returns (address)', 'function getTokenId(uint256 anyId) view returns (uint256)',
  'function getExpiry(uint256 anyId) view returns (uint256)', 'function getResolver(string label) view returns (address)',
]);
// PermissionedResolverImpl ABI pinned in delegation.md.
const resolverAbi = parseAbi([
  'function roles(uint256 resource, address account) view returns (uint256)',
  'function text(bytes32 node, string key) view returns (string)',
  'function setText(bytes name, string key, string value)',
]);

export type SetupCode = 'wrong_network' | 'invalid_name' | 'wrong_extension' | 'rpc_unavailable' | 'block_moved'
  | 'stale_observation' | 'name_not_registered' | 'name_expired' | 'resolver_missing' | 'resolver_dead'
  | 'resolver_unsupported' | 'resolver_mismatch' | 'subname_policy' | 'scope_denied' | 'record_not_allowlisted'
  | 'wrong_owner' | 'simulation_reverted';
export class NativeEnsSetupError extends Error {
  code: SetupCode;
  constructor(code: SetupCode) { super(code); this.code = code; }
}

export interface StatusOptions { now: bigint; maxAgeSeconds?: bigint }
export interface SetupRequest {
  name: string; chainId: number; key: string; value: string;
  expectedOwner: string; expectedResolver: string; allowedHosts: readonly string[];
}
export type NameKind = 'parent-registration' | 'direct-subname-resolver' | 'inherited-subname-resolver' | 'unmapped-subname';

export function setupName(input: string, chainId: number) {
  if (chainId !== CHAIN_ID) throw new NativeEnsSetupError('wrong_network');
  let name: string;
  try { name = normalize(input); } catch { throw new NativeEnsSetupError('invalid_name'); }
  if (name !== input || !name) throw new NativeEnsSetupError('invalid_name');
  const labels = name.split('.');
  if (labels.length < 2 || labels.at(-1) !== 'eth' || labels.some((l) => !l)) throw new NativeEnsSetupError('wrong_extension');
  // The DNS encoding is required for the ENSv2 ABI and rejects overlong labels.
  try { packetToBytes(name); } catch { throw new NativeEnsSetupError('invalid_name'); }
  return { name, label: labels.at(-2)!, parent: labels.slice(-2).join('.'), depth: labels.length };
}

async function guard<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch { throw new NativeEnsSetupError('rpc_unavailable'); }
}

function isPinned(block: Block, height: bigint) {
  return block && block.number === height && typeof block.hash === 'string' && hash32.test(block.hash)
    && !/^0x0{64}$/.test(block.hash) && uint256(block.timestamp);
}

export async function recheckNativeEnsBlock(client: NativeEnsReadClient, block: Block) {
  if (await guard(() => client.getChainId()) !== CHAIN_ID) throw new NativeEnsSetupError('wrong_network');
  const after = await guard(() => client.getBlock({ blockNumber: block.number }));
  if (!isPinned(after, block.number) || after.hash.toLowerCase() !== block.hash.toLowerCase()
      || after.timestamp !== block.timestamp) throw new NativeEnsSetupError('block_moved');
}

function checkedAddress(value: unknown, bad: SetupCode = 'rpc_unavailable'): Address {
  if (typeof value !== 'string' || !isAddress(value)) throw new NativeEnsSetupError(bad);
  return getAddress(value);
}

function roleBitmap(value: unknown) {
  if (!uint256(value)) throw new NativeEnsSetupError('resolver_unsupported');
  return value;
}

export async function pinNativeEnsBlock(client: NativeEnsReadClient, options: StatusOptions) {
  if (await guard(() => client.getChainId()) !== CHAIN_ID) throw new NativeEnsSetupError('wrong_network');
  const blockNumber = await guard(() => client.getBlockNumber());
  if (!uint256(blockNumber) || blockNumber === 0n) throw new NativeEnsSetupError('rpc_unavailable');
  const block = await guard(() => client.getBlock({ blockNumber }));
  if (!isPinned(block, blockNumber)) throw new NativeEnsSetupError('block_moved');
  const limit = options.maxAgeSeconds ?? maxObservationAge;
  if (!uint256(options.now) || typeof limit !== 'bigint' || limit < 1n || limit > maxObservationAge) {
    throw new NativeEnsSetupError('stale_observation');
  }
  const age = options.now - block.timestamp;
  if (age < 0n || age > limit) throw new NativeEnsSetupError('stale_observation');
  return { block, age, limit };
}

async function observeStatus(client: NativeEnsClient, target: { name: string; chainId: number }, options: StatusOptions) {
  const parsed = setupName(target.name, target.chainId);
  const { block, age, limit } = await pinNativeEnsBlock(client, options);
  const blockNumber = block.number;
  const read = (address: Address, abi: unknown, functionName: string, args: unknown[]) =>
    guard(() => client.readContract({ address, abi, functionName, args, blockNumber }));

  const labelId = BigInt(labelhash(parsed.label));
  const tokenId = await read(ethRegistryV2, registryAbi, 'getTokenId', [labelId]);
  if (!uint256(tokenId)) throw new NativeEnsSetupError('rpc_unavailable');
  const owner = checkedAddress(await read(ethRegistryV2, registryAbi, 'ownerOf', [tokenId]));
  if (owner === zeroAddress) throw new NativeEnsSetupError('name_not_registered');
  const expiry = await read(ethRegistryV2, registryAbi, 'getExpiry', [labelId]);
  if (!uint256(expiry)) throw new NativeEnsSetupError('rpc_unavailable');
  if (expiry <= options.now) throw new NativeEnsSetupError('name_expired');

  const dnsName = toHex(packetToBytes(parsed.name)) as Hex;
  let kind: NameKind = 'parent-registration';
  let resolver: Address;
  if (parsed.depth === 2) {
    resolver = checkedAddress(await read(ethRegistryV2, registryAbi, 'getResolver', [parsed.label]));
  } else {
    const found = await read(universalResolver, universalAbi, 'findResolver', [dnsName]);
    if (!Array.isArray(found) || found.length !== 3 || !uint256(found[2])) throw new NativeEnsSetupError('rpc_unavailable');
    resolver = checkedAddress(found[0]);
    kind = resolver === zeroAddress ? 'unmapped-subname'
      : found[2] === 0n ? 'direct-subname-resolver' : 'inherited-subname-resolver';
  }
  if (resolver === zeroAddress && parsed.depth === 2) throw new NativeEnsSetupError('resolver_missing');
  const code = resolver === zeroAddress ? undefined : await guard(() => client.getCode({ address: resolver, blockNumber }));
  const hasCode = typeof code === 'string' && /^0x(?:[a-f0-9]{2})+$/i.test(code);

  await recheckNativeEnsBlock(client, block);
  const owned = kind === 'parent-registration';
  return {
    name: parsed.name, parent: parsed.parent, kind, chain_id: CHAIN_ID, dns_encoded_name: dnsName,
    block: blockNumber.toString(), block_hash: block.hash, observation_age_seconds: age.toString(),
    valid_until_unix_s: (expiry < block.timestamp + limit ? expiry : block.timestamp + limit).toString(),
    registration: { owner: owned ? owner : null, parent_owner: owner,
      parent_expiry_utc: expiry <= 8_640_000_000_000n ? new Date(Number(expiry) * 1000).toISOString() : null,
      parent_registry: ethRegistryV2 },
    resolver: { address: resolver === zeroAddress ? null : resolver, has_code: hasCode,
      inherited: kind === 'inherited-subname-resolver' },
    owner_action_reason: owned ? 'A draft requires confirmation of the registered owner and its effective role.'
      : 'The resolver observation does not establish subname ownership or authorize a write.',
    pinnedBlock: block,
  };
}

export async function readNativeEnsStatus(client: NativeEnsClient, target: { name: string; chainId: number }, options: StatusOptions) {
  const { pinnedBlock: _pinned, ...status } = await observeStatus(client, target, options);
  return status;
}

function endpoint(value: string, hosts: readonly string[]) {
  if (typeof value !== 'string' || value.length > 512 || /[\s\u0000-\u001f\u007f]/u.test(value)) return null;
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port
    || !url.hostname.includes('.') || isIP(url.hostname) || /\.(localhost|local)$/i.test(url.hostname)
    || !Array.isArray(hosts) || hosts.length > 32
    || !hosts.some((h) => typeof h === 'string' && h.toLowerCase() === url.hostname)) return null;
  return url.href;
}

function validRecord(key: string, value: string, hosts: readonly string[]) {
  if (!(allowedKeys as readonly string[]).includes(key)) throw new NativeEnsSetupError('scope_denied');
  const clean = endpoint(value, hosts);
  if (!clean) throw new NativeEnsSetupError('record_not_allowlisted');
  return clean;
}

export async function draftNativeEnsSetup(client: NativeEnsClient, request: SetupRequest, options: StatusOptions) {
  setupName(request.name, request.chainId);
  const value = validRecord(request.key, request.value, request.allowedHosts);
  const expectedResolver = checkedAddress(request.expectedResolver, 'resolver_mismatch');
  const expectedOwner = checkedAddress(request.expectedOwner, 'wrong_owner');
  if (expectedResolver === zeroAddress) throw new NativeEnsSetupError('resolver_mismatch');
  if (expectedOwner === zeroAddress) throw new NativeEnsSetupError('wrong_owner');
  const status = await observeStatus(client, request, options);
  if (status.kind !== 'parent-registration') throw new NativeEnsSetupError('subname_policy');
  if (status.registration.owner !== expectedOwner) throw new NativeEnsSetupError('wrong_owner');
  if (status.resolver.address !== expectedResolver) throw new NativeEnsSetupError('resolver_mismatch');
  if (!status.resolver.has_code) throw new NativeEnsSetupError('resolver_dead');
  const { pinnedBlock, ...shown } = status;
  const read = (functionName: string, args: unknown[]) => client.readContract({
    address: expectedResolver, abi: resolverAbi, functionName, args, blockNumber: pinnedBlock.number,
  });
  let current: unknown;
  let effectiveRoles: bigint;
  try {
    const scope = BigInt(keccak256(toHex(request.key)));
    const root = roleBitmap(await read('roles', [0n, expectedOwner]));
    const scoped = roleBitmap(await read('roles', [scope, expectedOwner]));
    effectiveRoles = root | scoped;
    current = await read('text', [namehash(status.name), request.key]);
    if (typeof current !== 'string') throw new NativeEnsSetupError('resolver_unsupported');
  } catch { throw new NativeEnsSetupError('resolver_unsupported'); }
  if ((effectiveRoles & textRole) !== textRole) throw new NativeEnsSetupError('scope_denied');
  const previous = endpoint(current, request.allowedHosts);
  const readback = { key: request.key, expected: value, current: previous,
    current_state: previous ? 'allowlisted' : current ? 'untrusted' : 'absent' };
  const base = { status: shown, policy: { name: 'scoped-text-record', grants: [] as never[], all_operator: false } };
  if (current === value) {
    await recheckNativeEnsBlock(client, pinnedBlock);
    return { ...base, change: null, proposal: null, readback, note: 'Record already matches.' };
  }
  const data = encodeFunctionData({
    abi: resolverAbi, functionName: 'setText', args: [status.dns_encoded_name, request.key, value],
  });
  try {
    const gas = await client.estimateGas({ account: expectedOwner, to: expectedResolver, data, blockNumber: pinnedBlock.number });
    if (!uint256(gas) || gas === 0n) throw new NativeEnsSetupError('simulation_reverted');
  } catch { throw new NativeEnsSetupError('simulation_reverted'); }
  await recheckNativeEnsBlock(client, pinnedBlock);
  return {
    ...base,
    change: { method: 'setText' as const, key: request.key, from: readback.current, to: value },
    proposal: {
      type: 'unsigned-ens-application' as const, chain_id: CHAIN_ID, from: expectedOwner,
      to: expectedResolver, value_wei: '0', data, pinned_block: status.block, pinned_block_hash: status.block_hash,
      valid_until_unix_s: status.valid_until_unix_s,
      signed: false, broadcast: false,
    },
    readback,
    note: 'Run a new read-only preflight before using this draft.',
  };
}

import { concatHex, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, getCreate2Address,
  isAddress, keccak256, labelhash, namehash, parseAbi, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { packetToBytes } from 'viem/ens';
import { ethRegistryV2, universalResolver } from './mainnet.ts';
import { pinNativeEnsBlock, recheckNativeEnsBlock, setupName, type NativeEnsReadClient, type StatusOptions } from './native-ens-setup.ts';

// Official Ethereum Mainnet deployments, ENS contracts-v2 241fa261. See delegation.md.
export const deployments = {
  registryFactory: '0x6b9bcaad92b05ed24d3e01950048b73e8633053f',
  registryImplementation: '0x3269b830b61b3186dc6d2f57cab118e2fbc3e2df',
  resolverFactory: '0x77510ba162dfea3d8989e3f0928a691b345730d2',
  resolverImplementation: '0x565b0f456a04ac9b48758190e90030623cff57c5',
} as const;
export const endpointKey = 'agent-endpoint[a2a]';
const endpointResource = BigInt(keccak256(toHex(endpointKey)));
const contextResource = BigInt(keccak256(toHex('agent-context')));
const textRole = 1n << 4n;
const admin = (role: bigint) => role << 128n;
const registrarRole = 1n;
const setParentRole = 1n << 8n;
const setSubregistryRole = 1n << 20n;
const setResolverRole = 1n << 24n;
const registryOwnerRoles = registrarRole | admin(registrarRole) | setParentRole | admin(setParentRole);
const resolverOwnerRoles = 1n | admin(1n) | textRole | admin(textRole);
const childOwnerRoles = setResolverRole | admin(setResolverRole) | admin(1n << 28n);
const minLifetime = 86_400n;

const registryAbi = parseAbi([
  'function findOwner(string label) view returns (address)',
  'function getExpiry(uint256 anyId) view returns (uint64)',
  'function getSubregistry(string label) view returns (address)',
  'function getResolver(string label) view returns (address)',
  'function getParent() view returns (address registry, string label)',
  'function hasRoles(uint256 anyId, uint256 roleBitmap, address account) view returns (bool)',
  'function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)',
  'function setParent(address parent, string label)',
  'function setSubregistry(uint256 anyId, address registry)',
  'function register(string label, address owner, address subregistry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)',
]);
const universalAbi = parseAbi(['function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 resolverOffset)']);
const factoryAbi = parseAbi([
  'function proxyLogic() view returns (address)',
  'function verifyContract(address proxy) view returns (address implementation)',
  'function deployProxy(address implementation, uint256 salt, bytes data) returns (address proxy)',
]);
const registryInitAbi = parseAbi(['function initialize((address account, uint256 roleBitmap)[] grants)']);
const resolverAbi = parseAbi([
  'function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)',
  'function roles(uint256 resource, address account) view returns (uint256)',
  'function setText(bytes name, string key, string value)',
  'function grantSetterRoles(bytes setter, address account)',
  'function revokeRoles(uint256 resource, uint256 roleBitmap, address account)',
]);
export const operations = ['deploy-registry', 'set-registry-parent', 'attach-registry', 'deploy-resolver', 'register-child', 'grant', 'revoke'] as const;
export type Operation = typeof operations[number];
export interface EnsOwnerReader extends NativeEnsReadClient {
  simulate(args: { account: Address; to: Address; data: Hex; blockNumber: bigint }): Promise<Hex | undefined>;
}
export interface EnsOwnerRequest {
  name: string; expectedOwner: Address; operation: Operation; delegate?: Address;
  dedicatedResolverChecked?: boolean; expiry?: bigint;
}
export class EnsOwnerError extends Error {}
export class EnsOwnerRpcError extends EnsOwnerError {}

function address(value: unknown): Address {
  if (typeof value !== 'string' || !isAddress(value)) throw new EnsOwnerError('invalid_address');
  return getAddress(value);
}

function nonzero(value: unknown): Address {
  const parsed = address(value);
  if (parsed === zeroAddress) throw new EnsOwnerError('zero_address');
  return parsed;
}

function uint(value: unknown): bigint {
  if (typeof value !== 'bigint' || value < 0n || value >= (1n << 256n)) throw new EnsOwnerError('invalid_chain_reply');
  return value;
}

function subname(name: string) {
  const parsed = setupName(name, 1);
  if (parsed.depth !== 3 || !name.split('.').slice(0, 2).every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new EnsOwnerError('expected_direct_ascii_eth_subname');
  }
  return { ...parsed, child: name.split('.')[0], dns: toHex(packetToBytes(name)) };
}

async function stateAt(client: EnsOwnerReader, name: string, options: StatusOptions) {
  const input = subname(name);
  const { block, limit } = await pinNativeEnsBlock(client, options);
  const read = (address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi, functionName, args, blockNumber: block.number });
  const registryRead = (registry: Address, method: string, args: unknown[]) => read(registry, registryAbi, method, args);
  const parentId = BigInt(labelhash(input.label));
  const [ownerWord, expiryWord, registryWord, parentResolverWord, match] = await Promise.all([
    registryRead(ethRegistryV2, 'findOwner', [input.label]), registryRead(ethRegistryV2, 'getExpiry', [parentId]),
    registryRead(ethRegistryV2, 'getSubregistry', [input.label]), registryRead(ethRegistryV2, 'getResolver', [input.label]),
    read(universalResolver, universalAbi, 'findResolver', [input.dns]),
  ]);
  const owner = address(ownerWord), expiry = uint(expiryWord), registry = address(registryWord);
  const parentResolver = address(parentResolverWord);
  if (!Array.isArray(match) || match.length !== 3) throw new EnsOwnerError('invalid_resolver_reply');
  const resolution = { resolver: address(match[0]), offset: uint(match[2]) };
  const canAttach = owner !== zeroAddress && expiry > block.timestamp &&
    await registryRead(ethRegistryV2, 'hasRoles', [parentId, setSubregistryRole, owner]) === true;
  const childId = BigInt(labelhash(input.child));
  const child = registry === zeroAddress ? null : await Promise.all([
    registryRead(registry, 'findOwner', [input.child]), registryRead(registry, 'getExpiry', [childId]),
    registryRead(registry, 'getResolver', [input.child]),
  ]).then(([owner, expiry, resolver]) => ({ owner: address(owner), expiry: uint(expiry), resolver: address(resolver) }));
  return { input, block, limit, read, registryRead, parentId, owner, expiry, registry, parentResolver, canAttach, child, resolution };
}

type State = Awaited<ReturnType<typeof stateAt>>;
function brief(s: State) {
  const { input, block, parentResolver, canAttach, child, resolution, owner, expiry, registry } = s;
  return { chain_id: 1, block: block.number.toString(), block_hash: block.hash, block_timestamp: block.timestamp.toString(),
    name: input.name, parent: input.parent,
    parent_owner: owner === zeroAddress ? null : owner, parent_expiry: expiry.toString(), parent_can_attach: canAttach,
    parent_resolver: parentResolver === zeroAddress ? null : parentResolver,
    subregistry: registry === zeroAddress ? null : registry,
    child_owner: child && child.owner !== zeroAddress && child.expiry > block.timestamp ? child.owner : null,
    child_expiry: child?.expiry.toString() ?? null, resolver: resolution.resolver === zeroAddress ? null : resolution.resolver,
    assignment: resolution.resolver === zeroAddress ? 'absent' : resolution.offset === 0n ? 'direct' : 'inherited',
    actions: { signed: false, broadcast: false } };
}

export async function inspectAgentSubname(client: EnsOwnerReader, name: string, options: StatusOptions) {
  const state = await stateAt(client, name, options);
  await recheckNativeEnsBlock(client, state.block);
  return brief(state);
}

// Custom, deliberately separate salt per NograOS child instead of the usual per-account resolver salt.
function proxySalt(kind: 'registry' | 'resolver', name: string) {
  return BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }],
    [keccak256(toHex(kind === 'registry' ? 'UserRegistry' : 'NograOSChildResolver')), namehash(name), 0n])));
}

type Kind = Parameters<typeof proxySalt>[0];
async function proxyInfo(s: State, kind: Kind, owner: Address) {
  const factory = kind === 'registry' ? deployments.registryFactory : deployments.resolverFactory;
  const implementation = kind === 'registry' ? deployments.registryImplementation : deployments.resolverImplementation;
  const salt = proxySalt(kind, kind === 'registry' ? s.input.parent : s.input.name);
  const logic = nonzero(await s.read(factory, factoryAbi, 'proxyLogic'));
  const outerSalt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, salt]));
  const code = concatHex(['0x3d604d80600a3d3981f3363d3d373d3d3d363d73', logic, '0x5af43d82803e903d91602b57fd5bf3', outerSalt]);
  return { factory, implementation, salt, proxy: getCreate2Address({ from: factory, salt: outerSalt, bytecodeHash: keccak256(code) }) };
}

async function deployedProxy(s: State, kind: Kind, owner: Address) {
  const info = await proxyInfo(s, kind, owner);
  let verified: unknown;
  try { verified = await s.read(info.factory, factoryAbi, 'verifyContract', [info.proxy]); }
  catch (error) {
    if (error instanceof EnsOwnerRpcError) throw error;
    throw new EnsOwnerError(kind === 'registry' ? 'registry_proxy_unverified' : 'resolver_proxy_unverified');
  }
  if (address(verified) !== address(info.implementation)) throw new EnsOwnerError('unexpected_proxy_implementation');
  return info.proxy;
}

async function ownerRegistry(s: State, owner: Address) {
  if (s.registry === zeroAddress) throw new EnsOwnerError('subregistry_not_attached');
  if (s.registry !== await deployedProxy(s, 'registry', owner)) throw new EnsOwnerError('unexpected_subregistry');
  const back = await s.registryRead(s.registry, 'getParent', []);
  if (!Array.isArray(back) || address(back[0]) !== address(ethRegistryV2) || back[1] !== s.input.label) {
    throw new EnsOwnerError('subregistry_parent_unset');
  }
  return s.registry;
}

async function resolverOwned(s: State, owner: Address) {
  const resolver = await deployedProxy(s, 'resolver', owner);
  if (resolver === s.parentResolver) throw new EnsOwnerError('shared_parent_resolver');
  const sibling = s.input.child === 'treasury' ? 'compute' : 'treasury';
  if (s.registry !== zeroAddress && resolver === address(await s.registryRead(s.registry, 'getResolver', [sibling]))) {
    throw new EnsOwnerError('shared_sibling_resolver');
  }
  const roles = uint(await s.read(resolver, resolverAbi, 'roles', [0n, owner]));
  if ((roles & resolverOwnerRoles) !== resolverOwnerRoles) throw new EnsOwnerError('owner_resolver_roles_missing');
  return resolver;
}

export async function draftAgentOwnerAction(client: EnsOwnerReader, request: EnsOwnerRequest, options: StatusOptions) {
  const owner = nonzero(request.expectedOwner);
  const action = request.operation;
  if (!operations.includes(action)) throw new EnsOwnerError('invalid_operation');
  const s = await stateAt(client, request.name, options);
  if (owner !== s.owner || s.expiry <= options.now) throw new EnsOwnerError('parent_owner_or_term_mismatch');
  const ctx = { blockNumber: s.block.number };
  const code = async (target: Address) => /^(?:0x)(?:[\da-f]{2})+$/i.test((await client.getCode({address: target, ...ctx})) ?? '');
  let to: Address, data: Hex;
  let expectedProxy: ReturnType<typeof getCreate2Address> | null = null;

  if (action === 'deploy-registry' || action === 'deploy-resolver') {
    if (!s.canAttach && action === 'deploy-registry') throw new EnsOwnerError('parent_attach_permission_missing');
    if (s.registry !== zeroAddress && action === 'deploy-registry') throw new EnsOwnerError('subregistry_already_attached');
    if (action === 'deploy-resolver') await ownerRegistry(s, owner);
    const kind = action === 'deploy-registry' ? 'registry' : 'resolver';
    const info = await proxyInfo(s, kind, owner);
    // proxyInfo already read proxyLogic from the official factory at this same block.
    const [implementationPresent, proxyExists] = await Promise.all([code(info.implementation), code(info.proxy)]);
    if (!implementationPresent) throw new EnsOwnerError('factory_implementation_missing');
    if (proxyExists) throw new EnsOwnerError('predicted_proxy_already_deployed');
    const init = kind === 'registry'
      ? encodeFunctionData({ abi: registryInitAbi, functionName: 'initialize', args: [[{ account: owner, roleBitmap: registryOwnerRoles }]] })
      : encodeFunctionData({ abi: resolverAbi, functionName: 'initialize', args: [[{ account: owner, roleBitmap: resolverOwnerRoles }], []] });
    to = info.factory;
    data = encodeFunctionData({ abi: factoryAbi, functionName: 'deployProxy', args: [info.implementation, info.salt, init] });
    expectedProxy = info.proxy;
  } else if (action === 'set-registry-parent' || action === 'attach-registry') {
    if (!s.canAttach || s.registry !== zeroAddress) throw new EnsOwnerError('parent_missing_authority_or_already_attached');
    const registry = await deployedProxy(s, 'registry', owner);
    if (await s.registryRead(registry, 'hasRootRoles', [registryOwnerRoles, owner]) !== true) {
      throw new EnsOwnerError('owner_registry_roles_missing');
    }
    const back = await s.registryRead(registry, 'getParent', []);
    if (!Array.isArray(back)) throw new EnsOwnerError('invalid_parent_link');
    if (action === 'set-registry-parent') {
      if (address(back[0]) !== zeroAddress || back[1] !== '') throw new EnsOwnerError('registry_already_has_parent');
      to = registry;
      data = encodeFunctionData({ abi: registryAbi, functionName: 'setParent', args: [ethRegistryV2, s.input.label] });
    } else {
      if (address(back[0]) !== address(ethRegistryV2) || back[1] !== s.input.label) throw new EnsOwnerError('set_registry_parent_first');
      to = ethRegistryV2;
      data = encodeFunctionData({ abi: registryAbi, functionName: 'setSubregistry', args: [s.parentId, registry] });
    }
  } else if (action === 'register-child') {
    to = await ownerRegistry(s, owner);
    const expiry = uint(request.expiry);
    if (expiry < options.now + minLifetime || expiry > s.expiry || s.child === null || s.child.expiry > s.block.timestamp) {
      throw new EnsOwnerError('invalid_child_expiry_or_existing_entry');
    }
    if (await s.registryRead(to, 'hasRootRoles', [registrarRole, owner]) !== true) throw new EnsOwnerError('registrar_role_missing');
    const resolver = await resolverOwned(s, owner);
    data = encodeFunctionData({ abi: registryAbi, functionName: 'register',
      args: [s.input.child, owner, zeroAddress, resolver, childOwnerRoles, expiry] });
  } else {
    const delegate = nonzero(request.delegate);
    if (delegate === owner || !request.dedicatedResolverChecked) throw new EnsOwnerError('separate_delegate_and_dedicated_resolver_confirmation_required');
    await ownerRegistry(s, owner);
    const resolver = await resolverOwned(s, owner);
    if (s.child?.owner !== owner || s.child.expiry <= options.now || s.child.resolver !== resolver ||
      s.resolution.resolver !== resolver || s.resolution.offset !== 0n) throw new EnsOwnerError('dedicated_child_resolver_not_assigned');
    const [root, scoped, context] = await Promise.all([0n, endpointResource, contextResource]
      .map(scope => s.read(resolver, resolverAbi, 'roles', [scope, delegate]).then(uint)));
    if (root !== 0n || context !== 0n || scoped !== (action === 'grant' ? 0n : textRole)) {
      throw new EnsOwnerError('delegate_role_state_mismatch');
    }
    to = resolver;
    const setter = encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: [s.input.dns, endpointKey, ''] });
    data = action === 'grant' ? encodeFunctionData({ abi: resolverAbi, functionName: 'grantSetterRoles', args: [setter, delegate] })
      : encodeFunctionData({ abi: resolverAbi, functionName: 'revokeRoles', args: [endpointResource, textRole, delegate] });
  }

  let result: Hex | undefined;
  try { result = await client.simulate({ account: owner, to, data, ...ctx }); }
  catch (error) {
    if (error instanceof EnsOwnerRpcError) throw error;
    throw new EnsOwnerError('simulation_reverted');
  }
  if (expectedProxy && (!result || expectedProxy !== address(decodeFunctionResult({abi: factoryAbi, functionName: 'deployProxy', data: result})))) {
    throw new EnsOwnerError('deployment_simulation_address_mismatch');
  }
  await recheckNativeEnsBlock(client, s.block);
  const freshnessEnd = s.block.timestamp + s.limit;
  const validUntil = s.expiry < freshnessEnd ? s.expiry : freshnessEnd;
  return { ...brief(s), operation: action, expected_proxy: expectedProxy, simulated: true,
    proposal: { chain_id: 1, from: owner, to, value_wei: '0', data, pinned_block: s.block.number.toString(),
      pinned_block_hash: s.block.hash, valid_until_unix_s: validUntil.toString(), signed: false, broadcast: false },
    ...(action === 'grant' || action === 'revoke' ? { permission: { key: endpointKey, scope: 'one text key across the dedicated resolver instance',
      after: action === 'grant' ? textRole.toString() : '0', owner_confirmation: true } } : {}) };
}

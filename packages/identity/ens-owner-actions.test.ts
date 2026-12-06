import assert from 'node:assert/strict';
import test from 'node:test';
import { concatHex, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, getCreate2Address, keccak256,
  namehash, parseAbi, toHex, zeroAddress, type Hex } from 'viem';
import { draftAgentOwnerAction, deployments, EnsOwnerRpcError, inspectAgentSubname,
  type EnsOwnerReader } from './ens-owner-actions.ts';
import { ethRegistryV2, universalResolver } from './mainnet.ts';

const owner = '0x1111111111111111111111111111111111111111';
const delegate = '0x2222222222222222222222222222222222222222';
const parentResolver = '0x3333333333333333333333333333333333333333';
const logic = '0x4444444444444444444444444444444444444444';
const name = 'treasury.nograos.eth', now = 1_800_000_000n;
const block = { number: 10n, timestamp: now - 7n, hash: ('0x' + '1'.repeat(64)) as Hex };
const factoryAbi = parseAbi(['function deployProxy(address implementation, uint256 salt, bytes data) returns (address)']);
const actionsAbi = parseAbi(['function setParent(address parent, string label)', 'function setSubregistry(uint256 id, address registry)',
  'function register(string label, address owner, address subregistry, address resolver, uint256 roleBitmap, uint64 expiry)',
  'function setText(bytes name, string key, string value)', 'function grantSetterRoles(bytes setter, address account)',
  'function revokeRoles(uint256 resource, uint256 roleBitmap, address account)']);
const scope = BigInt(keccak256(toHex('agent-endpoint[a2a]')));

function proxyAddress(kind: 'registry' | 'resolver') {
  const tag = kind === 'registry' ? 'UserRegistry' : 'NograOSChildResolver';
  const factory = kind === 'registry' ? deployments.registryFactory : deployments.resolverFactory;
  const leaf = namehash(kind === 'registry' ? 'nograos.eth' : name);
  const salt = BigInt(keccak256(encodeAbiParameters([{type:'bytes32'},{type:'bytes32'},{type:'uint256'}],
    [keccak256(toHex(tag)), leaf, 0n])));
  const outer = keccak256(encodeAbiParameters([{type:'address'},{type:'uint256'}], [owner, salt]));
  return getCreate2Address({ from: factory, salt: outer, bytecodeHash: keccak256(concatHex([
    '0x3d604d80600a3d3981f3363d3d373d3d3d363d73', logic, '0x5af43d82803e903d91602b57fd5bf3', outer,
  ])) });
}
const registry = proxyAddress('registry'), resolver = proxyAddress('resolver');

type Fixture = { attach?: boolean; registered?: boolean; reserved?: boolean; back?: boolean; inheritance?: boolean;
  sibling?: boolean; delegateRole?: bigint; rootRole?: bigint; badImpl?: boolean; wrongChain?: boolean;
  moved?: boolean; revert?: boolean; badDeploymentResult?: boolean };

function fixture(flags: Fixture = {}) {
  const prepared: Array<Parameters<EnsOwnerReader['simulate']>[0]> = [];
  let blocks = 0;
  const client: EnsOwnerReader = {
    async getChainId() { return flags.wrongChain ? 11155111 : 1; },
    async getBlockNumber() { return block.number; },
    async getBlock() {
      blocks += 1;
      return flags.moved && blocks > 1 ? { ...block, hash: ('0x' + '2'.repeat(64)) as Hex } : block;
    },
    async getCode({ address }) {
      return [deployments.registryFactory, deployments.registryImplementation, deployments.resolverFactory,
        deployments.resolverImplementation].includes(address.toLowerCase() as never) ? '0x6080' : undefined;
    },
    async readContract({ address, functionName: f, args, blockNumber }) {
      assert.equal(blockNumber, block.number);
      if (address.toLowerCase() === ethRegistryV2) {
        switch (f) {
          case 'findOwner': return owner;
          case 'getExpiry': return now + 1000000n;
          case 'getSubregistry': return flags.attach ? registry : zeroAddress;
          case 'getResolver': return parentResolver;
          case 'hasRoles': return true;
        }
      }
      if (address === registry) {
        switch (f) {
          case 'findOwner': return flags.registered ? owner : zeroAddress;
          case 'getExpiry': return flags.registered || flags.reserved ? now + 200000n : 0n;
          case 'getResolver': return args[0] === 'compute' ? flags.sibling ? resolver : zeroAddress : flags.registered ? resolver : zeroAddress;
          case 'getParent': return flags.back || flags.attach ? [ethRegistryV2, 'nograos'] : [zeroAddress, ''];
          case 'hasRootRoles': return true;
        }
      }
      if (address === universalResolver && f === 'findResolver') {
        const direct = flags.registered && !flags.inheritance;
        return [direct ? resolver : parentResolver, namehash(name), direct ? 0n : 9n];
      }
      if (address === resolver && f === 'roles') {
        if (args[1] === owner) return 17n | (17n << 128n);
        if (args[0] === 0n) return flags.rootRole ?? 0n;
        return args[0] === scope ? flags.delegateRole ?? 0n : 0n;
      }
      if (address === deployments.registryFactory || address === deployments.resolverFactory) {
        if (f === 'proxyLogic') return logic;
        if (f === 'verifyContract') return flags.badImpl ? owner : address === deployments.registryFactory
          ? deployments.registryImplementation : deployments.resolverImplementation;
      }
      assert.fail('Unexpected chain call ' + f);
    },
    async simulate(input) {
      if (flags.revert) throw Error('revert');
      prepared.push(input);
      if (input.to === deployments.registryFactory || input.to === deployments.resolverFactory) {
        const result = flags.badDeploymentResult ? parentResolver : input.to === deployments.registryFactory ? registry : resolver;
        return encodeFunctionResult({ abi: factoryAbi, functionName: 'deployProxy', result });
      }
      return '0x';
    },
  };
  return { client, prepared };
}

const opts = { now };

test('inspect distinguishes inherited resolution from a minted child', async () => {
  const result = await inspectAgentSubname(fixture().client, name, opts);
  assert.equal(result.parent_owner, owner);
  assert.equal(result.parent_can_attach, true);
  assert.equal(result.subregistry, null);
  assert.equal(result.child_owner, null);
  assert.equal(result.assignment, 'inherited');
  assert.equal(result.actions.broadcast, false);
});

test('owner can simulate official registry deployment and verify the deterministic result', async () => {
  const { client, prepared } = fixture();
  const result = await draftAgentOwnerAction(client, { name, operation: 'deploy-registry', expectedOwner: owner }, opts);
  assert.equal(result.expected_proxy, registry);
  assert.equal(result.proposal.value_wei, '0');
  assert.equal(result.proposal.broadcast, false);
  assert.deepEqual(decodeFunctionData({ abi: factoryAbi, data: prepared[0].data }).args[0].toLowerCase(),
    deployments.registryImplementation);
  await assert.rejects(draftAgentOwnerAction(fixture({badDeploymentResult:true}).client,
    { name, operation: 'deploy-registry', expectedOwner: owner }, opts), /deployment_simulation_address_mismatch/);
});

test('permanent parent link precedes attachment and registration uses the independent resolver', async () => {
  const setParent = await draftAgentOwnerAction(fixture().client,
    { name, operation: 'set-registry-parent', expectedOwner: owner }, opts);
  assert.equal(decodeFunctionData({ abi: actionsAbi, data: setParent.proposal.data }).functionName, 'setParent');
  const attach = await draftAgentOwnerAction(fixture({back:true}).client,
    { name, operation: 'attach-registry', expectedOwner: owner }, opts);
  assert.equal(decodeFunctionData({ abi: actionsAbi, data: attach.proposal.data }).args[1], registry);
  await assert.rejects(draftAgentOwnerAction(fixture().client,
    { name, operation: 'attach-registry', expectedOwner: owner }, opts), /set_registry_parent_first/);
  const register = await draftAgentOwnerAction(fixture({attach:true}).client,
    { name, operation: 'register-child', expectedOwner: owner, expiry: now + 100000n }, opts);
  assert.deepEqual(decodeFunctionData({ abi: actionsAbi, data: register.proposal.data }).args.slice(0,4),
    ['treasury', owner, zeroAddress, resolver]);
  await assert.rejects(draftAgentOwnerAction(fixture({attach:true,reserved:true}).client,
    { name, operation: 'register-child', expectedOwner: owner, expiry: now + 100000n }, opts), /existing_entry/);
});

test('explicit separate delegate, direct child assignment and confined text bit govern grant and revoke', async () => {
  const request = { name, expectedOwner: owner, delegate, dedicatedResolverChecked: true };
  const grant = await draftAgentOwnerAction(fixture({attach:true,registered:true}).client, { ...request, operation:'grant' }, opts);
  const grantCall = decodeFunctionData({ abi: actionsAbi, data: grant.proposal.data });
  assert.equal(grantCall.functionName, 'grantSetterRoles');
  assert.equal(grantCall.args[1], delegate);
  assert.equal(decodeFunctionData({abi:actionsAbi, data:grantCall.args[0]}).args[1], 'agent-endpoint[a2a]');
  const revoke = await draftAgentOwnerAction(fixture({attach:true,registered:true,delegateRole:16n}).client,
    { ...request, operation:'revoke' }, opts);
  assert.deepEqual(decodeFunctionData({abi:actionsAbi, data:revoke.proposal.data}).args, [scope, 16n, delegate]);
  for (const [flags, message] of [[{inheritance:true}, 'dedicated_child_resolver_not_assigned'],
    [{sibling:true},'shared_sibling_resolver'], [{rootRole:16n},'delegate_role_state_mismatch'],
    [{badImpl:true},'unexpected_proxy_implementation']] as const) {
    const { client, prepared } = fixture({attach:true,registered:true,...flags});
    await assert.rejects(draftAgentOwnerAction(client, { ...request, operation:'grant' }, opts), {message});
    assert.equal(prepared.length, 0);
  }
  await assert.rejects(draftAgentOwnerAction(fixture({attach:true,registered:true}).client,
    {...request, operation:'grant', delegate:owner}, opts), /separate_delegate/);
});

test('wrong chain, owner, reorg and simulation failure cannot produce a proposal', async () => {
  for (const [flags, message] of [[{wrongChain:true},'wrong_network'],[{moved:true},'block_moved'],
    [{revert:true},'simulation_reverted']] as const) {
    await assert.rejects(draftAgentOwnerAction(fixture(flags).client, { name, expectedOwner:owner, operation:'deploy-registry' }, opts), {message});
  }
  await assert.rejects(draftAgentOwnerAction(fixture().client, {name, expectedOwner:delegate, operation:'deploy-registry'}, opts), /parent_owner_or_term_mismatch/);
});

test('transient transport error remains distinguishable from a contract revert', async () => {
  const {client} = fixture();
  client.simulate = async () => { throw new EnsOwnerRpcError('provider_unavailable'); };
  await assert.rejects(draftAgentOwnerAction(client, {name, expectedOwner:owner, operation:'deploy-registry'}, opts),
    EnsOwnerRpcError);
});

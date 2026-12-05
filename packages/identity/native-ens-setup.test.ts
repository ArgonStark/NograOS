import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, parseAbi } from 'viem';
import { draftNativeEnsSetup, readNativeEnsStatus, type SetupRequest } from '@nograos/identity/native-ens-setup';

const owner = '0x2222222222222222222222222222222222222222';
const resolver = '0x1111111111111111111111111111111111111111';
const now = 1_700_000_060n;
const h = (pair: string) => `0x${pair.repeat(32)}` as `0x${string}`;

function fixture(over: Partial<Record<string, unknown>> = {}) {
  const o = { chain: 1, code: '0x60', offset: 0n, text: '', rolesThrows: false, root: 0n, scoped: 16n,
    expiry: 1_800_000_000n, gasThrows: false, hashes: [h('aa'), h('aa'), h('aa')], ...over };
  let blocks = 0;
  return {
    getChainId: async () => o.chain as number,
    getBlockNumber: async () => 100n,
    getBlock: async () => ({ number: 100n, hash: (o.hashes as `0x${string}`[])[blocks++], timestamp: 1_700_000_000n }),
    getCode: async () => o.code as `0x${string}`,
    async estimateGas({ account, to, blockNumber }: { account: string; to: string; blockNumber: bigint }) {
      if (o.gasThrows || account !== owner || to !== resolver || blockNumber !== 100n) throw new Error('simulate failed');
      return 25_000n;
    },
    async readContract({ functionName, args }: { functionName: string; args: unknown[] }) {
      switch (functionName) {
        case 'getTokenId': return 7n;
        case 'ownerOf': return owner;
        case 'getExpiry': return o.expiry;
        case 'getResolver': return resolver;
        case 'findResolver': return [resolver, '0x' + '00'.repeat(32), o.offset];
        case 'roles': if (o.rolesThrows) throw new Error('revert'); return args[0] === 0n ? o.root : o.scoped;
        case 'text': return o.text;
      }
      throw new Error('unexpected ' + functionName);
    },
  };
}

const req = (over: Partial<SetupRequest> = {}): SetupRequest => ({
  name: 'alice.eth', chainId: 1, key: 'agent-endpoint[a2a]', value: 'https://agent.example.org/a2a',
  expectedOwner: owner, expectedResolver: resolver, allowedHosts: ['agent.example.org'], ...over,
});
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

test('status never claims parent owner controls a subname based on the resolver alone', async () => {
  const parent = await readNativeEnsStatus(fixture(), { name: 'alice.eth', chainId: 1 }, { now });
  assert.equal(parent.kind, 'parent-registration');
  assert.equal(parent.registration.owner, owner);
  assert.equal(parent.block_hash, h('aa'));
  assert.doesNotThrow(() => JSON.stringify(parent));
  const sub = await readNativeEnsStatus(fixture(), { name: 'bot.alice.eth', chainId: 1 }, { now });
  assert.equal(sub.kind, 'direct-subname-resolver');
  assert.equal(sub.registration.owner, null);
  assert.equal(sub.registration.parent_owner, owner);
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ name: 'bot.alice.eth' }), { now }), code('subname_policy'));
});

test('draft is a typed unsigned scoped setText with readback', async () => {
  const draft = await draftNativeEnsSetup(fixture(), req(), { now });
  assert.ok(draft.proposal);
  assert.equal(draft.proposal.signed, false);
  assert.equal(draft.proposal.broadcast, false);
  assert.equal(draft.proposal.to, resolver);
  assert.equal(draft.proposal.pinned_block_hash, h('aa'));
  assert.equal(draft.proposal.valid_until_unix_s, '1700000120');
  assert.equal(draft.policy.all_operator, false);
  assert.deepEqual(draft.policy.grants, []);
  const decoded = decodeFunctionData({ abi: parseAbi(['function setText(bytes name, string key, string value)']), data: draft.proposal.data });
  assert.equal(decoded.functionName, 'setText');
  assert.equal(decoded.args[1], 'agent-endpoint[a2a]');
  assert.equal(draft.readback.expected, 'https://agent.example.org/a2a');
});

test('already-matching record proposes no change', async () => {
  const draft = await draftNativeEnsSetup(fixture({ text: 'https://agent.example.org/a2a' }), req(), { now });
  assert.equal(draft.proposal, null);
  assert.equal(draft.change, null);
});

test('unsupported and dead resolvers fail closed', async () => {
  await assert.rejects(draftNativeEnsSetup(fixture({ rolesThrows: true }), req(), { now }), code('resolver_unsupported'));
  await assert.rejects(draftNativeEnsSetup(fixture({ code: '0x' }), req(), { now }), code('resolver_dead'));
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ expectedResolver: '0x3333333333333333333333333333333333333333' }), { now }), code('resolver_mismatch'));
});

test('wrong name, network and extension fail closed', async () => {
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ name: 'Alice.eth' }), { now }), code('invalid_name'));
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ chainId: 5 }), { now }), code('wrong_network'));
  await assert.rejects(draftNativeEnsSetup(fixture({ chain: 10 }), req(), { now }), code('wrong_network'));
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ name: 'alice.com' }), { now }), code('wrong_extension'));
});

test('stale or moved observation fails closed during reads and after simulation', async () => {
  await assert.rejects(draftNativeEnsSetup(fixture(), req(), { now: now + 10_000n }), code('stale_observation'));
  await assert.rejects(draftNativeEnsSetup(fixture(), req(), { now, maxAgeSeconds: 1000n }), code('stale_observation'));
  await assert.rejects(draftNativeEnsSetup(fixture({ expiry: now }), req(), { now }), code('name_expired'));
  await assert.rejects(draftNativeEnsSetup(fixture({ hashes: [h('aa'), h('bb')] }), req(), { now }), code('block_moved'));
  await assert.rejects(draftNativeEnsSetup(fixture({ hashes: [h('aa'), h('aa'), h('bb')] }), req(), { now }), code('block_moved'));
});

test('wrong owner, wrong role, or failed eth_estimateGas cannot yield a draft', async () => {
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ expectedOwner: resolver }), { now }), code('wrong_owner'));
  await assert.rejects(draftNativeEnsSetup(fixture({ scoped: 0n, root: 0n }), req(), { now }), code('scope_denied'));
  await assert.rejects(draftNativeEnsSetup(fixture({ scoped: '16' }), req(), { now }), code('resolver_unsupported'));
  await assert.rejects(draftNativeEnsSetup(fixture({ gasThrows: true }), req(), { now }), code('simulation_reverted'));
});

test('new subname policy is closed', async () => {
  const status = await readNativeEnsStatus(fixture({ offset: 4n }), { name: 'new.alice.eth', chainId: 1 }, { now });
  assert.equal(status.kind, 'inherited-subname-resolver');
  assert.match(status.owner_action_reason, /does not establish subname ownership/);
  await assert.rejects(draftNativeEnsSetup(fixture({ offset: 4n }), req({ name: 'new.alice.eth' }), { now }), code('subname_policy'));
});

test('record scope and HTTPS allowlist enforced', async () => {
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ key: 'avatar' }), { now }), code('scope_denied'));
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ value: 'http://agent.example.org/a2a' }), { now }), code('record_not_allowlisted'));
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ value: 'https://evil.example/a2a' }), { now }), code('record_not_allowlisted'));
  await assert.rejects(draftNativeEnsSetup(fixture(), req({ value: 'https://agent.example.org/a2a?secret=hidden' }), { now }), code('record_not_allowlisted'));
  const u = await draftNativeEnsSetup(fixture({ text: 'https://agent.example.org/a2a?private=PRIVATE_FIXTURE_DIAGNOSTIC' }), req(), { now });
  assert.equal(u.readback.current_state, 'untrusted');
  assert.equal(u.readback.current, null);
  assert.ok(!JSON.stringify(u).includes('PRIVATE_FIXTURE_DIAGNOSTIC'));
});

test('raw RPC diagnostic is discarded', async () => {
  const client = {
    ...fixture(), async getBlock() { throw new Error('https://rpc.example/PRIVATE_FIXTURE_DIAGNOSTIC'); },
  };
  await assert.rejects(draftNativeEnsSetup(client, req(), { now }), (e: unknown) =>
    e instanceof Error && e.message === 'rpc_unavailable' && e.cause === undefined);
});

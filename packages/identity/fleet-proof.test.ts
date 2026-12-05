import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namehash } from 'viem/ens';
import { assembleFleetProof, endpointKey, readEndpoint, type FleetScenario } from './fleet-proof.ts';

const name = 'worker.example.eth';
const resolver = '0x1111111111111111111111111111111111111111';
const service = '0x2222222222222222222222222222222222222222';
const owner = '0x4444444444444444444444444444444444444444';
const h = (b: string) => `0x${b.repeat(32)}`;
const evidence = (block: string, hash: string | null, chain = 1) => ({
  chain_id: chain, block, universal_resolver: '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe',
  managed_proxy: undefined, implementation: resolver, universal_resolver_version: 'v2', block_hash: hash,
}) as never;
const role = (expected: string, actual: string | null) => ({ expected, actual, matches: actual === null ? null : actual === expected });

function preflight(state: 'after-grant' | 'after-revoke', endpoint: string | null, over: Record<string, unknown> = {}) {
  const expected = state === 'after-grant' ? '0x10' : '0x0';
  return {
    status: endpoint === expected ? 'verified' : endpoint === null ? 'unknown' : 'mismatch',
    subname: name, service, expected_state: state,
    assignment: { status: 'match', expected: resolver, actual: resolver },
    roles: { endpoint: role(expected, endpoint), context: role('0x0', '0x0'), root: role('0x0', '0x0') },
    evidence: evidence(state === 'after-grant' ? '100' : '200', state === 'after-grant' ? h('aa') : h('bb')),
    exclusivity: '', ...over,
  } as never;
}

function scenario(over: Partial<FleetScenario> = {}): FleetScenario {
  return {
    name, owner, service, resolver,
    grant: preflight('after-grant', '0x10'),
    revoke: preflight('after-revoke', '0x0'),
    registration: {
      status: 'verified', ens_name: name, agent_id: '7', registry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
      record_key: 'k', registry_name_claim: 'matches', ens_attestation: 'present', evidence: evidence('200', h('bb')),
    } as never,
    readback: { name, node: namehash(name), key: endpointKey, value: 'https://agent.example/a2a', chain_id: 1, block: '200', block_hash: h('bb') },
    revokeReceipt: {
      chain_id: 1, tx_hash: h('cc'), block_hash: h('dd'), block_number: '150', status: 'success',
      from: owner, to: resolver, logs: [{ address: resolver, topics: [h('ee')] }], canonical_block_hash: h('dd'),
    },
    resolverNames: [name],
    modeledWriteAfterRevoke: false,
    ...over,
  };
}

test('projects a structurally consistent scenario without certifying a submitted receipt', () => {
  const report = assembleFleetProof(scenario());
  assert.equal(report.status, 'incomplete');
  assert.equal(report.scope, 'read_only_preflight');
  assert.deepEqual(report.failures, []);
  assert.equal(report.explorer?.identity_status, 'reported');
  assert.equal(report.explorer?.endpoint_status, 'reported');
  assert.equal(report.explorer?.a2a_reachability, 'not_checked');
  assert.match(report.explorer?.reachability_note ?? '', /not ENS attestation/);
  assert.deepEqual(report.explorer?.tx_links, {});
  assert.ok(report.missing.includes('canonical revocation transaction with decoded scoped role evidence and verified owner'));
});

test('rejects shared resolver scope', () => {
  const r = assembleFleetProof(scenario({ resolverNames: [name, 'sibling.example.eth'] }));
  assert.equal(r.status, 'rejected');
  assert.ok(r.failures.includes('shared-resolver-scope'));
});

test('rejects wrong owner and wrong node', () => {
  const base = scenario();
  const wrongOwner = assembleFleetProof({ ...base, revokeReceipt: { ...base.revokeReceipt!, from: service } });
  assert.ok(wrongOwner.failures.includes('wrong-owner'));
  assert.deepEqual(wrongOwner.explorer?.tx_links, {});
  const wrongNode = assembleFleetProof({ ...base, readback: { ...base.readback!, node: namehash('other.example.eth') } });
  assert.ok(wrongNode.failures.includes('wrong-node:readback'));
});

test('rejects RPC reorg on preflight and receipt', () => {
  const a = assembleFleetProof(scenario({ revoke: preflight('after-revoke', null, { evidence: evidence('200', null) }) }));
  assert.ok(a.failures.includes('rpc-reorg-or-unpinned:after-revoke'));
  const base = scenario();
  const b = assembleFleetProof({ ...base, revokeReceipt: { ...base.revokeReceipt!, canonical_block_hash: h('ff') } });
  assert.ok(b.failures.includes('rpc-reorg:receipt'));
});

test('rejects wrong chain', () => {
  const r = assembleFleetProof(scenario({ grant: preflight('after-grant', '0x10', { evidence: evidence('100', h('aa'), 5) }) }));
  assert.ok(r.failures.includes('wrong-chain:after-grant'));
});

test('rejects unproven ERC-8004 registration and reports missing evidence', () => {
  const base = scenario();
  const r = assembleFleetProof({ ...base, registration: { ...base.registration!, status: 'mismatch', ens_attestation: 'absent' } as never });
  assert.ok(r.failures.some((f) => f.startsWith('erc8004-unproven')));
  const m = assembleFleetProof(scenario({ registration: null, resolverNames: null }));
  assert.equal(m.status, 'incomplete');
  assert.equal(m.explorer?.identity_status, 'missing');
  assert.ok(m.missing.includes('ERC-8004/ENSIP-25 registration evidence'));
});

test('rejects invalid receipts', () => {
  const base = scenario();
  for (const [patch, code] of [
    [{ status: 'reverted' }, 'invalid-receipt:status'],
    [{ to: service }, 'invalid-receipt:target'],
    [{ logs: [] }, 'invalid-receipt:no-resolver-log'],
    [{ tx_hash: '0x12' }, 'invalid-receipt:format'],
    [{ block_number: '250' }, 'invalid-receipt:ordering'],
  ] as const) {
    const r = assembleFleetProof({ ...base, revokeReceipt: { ...base.revokeReceipt!, ...patch } });
    assert.equal(r.status, 'rejected');
    assert.ok(r.failures.includes(code), code);
  }
});

test('rejects actual and modeled readback permission after revoke', () => {
  const actual = assembleFleetProof(scenario({ revoke: preflight('after-revoke', '0x10') }));
  assert.ok(actual.failures.includes('readback-permission-after-revoke'));
  const modeled = assembleFleetProof(scenario({ modeledWriteAfterRevoke: true }));
  assert.ok(modeled.failures.includes('modeled-permission-after-revoke'));
});

test('rejects stale endpoints and identity readbacks, and suppresses unsafe endpoint URLs', () => {
  const s = scenario();
  const drift = assembleFleetProof({
    ...s,
    registration: { ...s.registration!, evidence: evidence('100', h('aa')) },
    readback: { ...s.readback!, block: '100', block_hash: h('aa') },
  });
  assert.ok(drift.failures.includes('wrong-block:registration'));
  assert.ok(drift.failures.includes('wrong-block:readback'));
  const unsafe = assembleFleetProof({ ...s, readback: { ...s.readback!, value: 'https://owner:secret@agent.example/a2a' } });
  assert.ok(unsafe.failures.includes('endpoint-absent'));
  assert.equal(unsafe.explorer?.endpoint, null);
});

test('a replaced block removes URL data from the readback itself', async () => {
  const rb = await readEndpoint({
    provider: { getResolver: async () => ({ getText: async () => 'https://agent.example/a2a' }) },
    initialBlockHash: h('bb'),
    readCanonicalBlockHash: async () => h('cc'),
    evidence: evidence('200', h('bb')),
  } as never, name);
  assert.equal(rb.block_hash, null);
  assert.equal(rb.value, null);
});

test('deterministic no-broadcast walkthrough', (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network'); });
  const pending = scenario({ revokeReceipt: null });
  const first = assembleFleetProof(pending);
  assert.deepEqual(assembleFleetProof(pending), first);
  assert.equal(first.status, 'incomplete');
  assert.deepEqual(first.explorer?.tx_links, {});
  assert.equal(fetch.mock.callCount(), 0);
});

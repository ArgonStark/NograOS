import assert from 'node:assert/strict';
import test from 'node:test';
import { contracts, readOwnership, type Reader } from './ens-ownership.ts';

// Synthetic fixtures: addresses and values are made up for QA, not read from Ethereum.
const alice = '0x1111111111111111111111111111111111111111';
const bob = '0x2222222222222222222222222222222222222222';
const resolver = '0x3333333333333333333333333333333333333333';
const fake = (values: Record<string, unknown>): Reader => ({
  readContract: async ({ address, functionName }: any) => {
    const key = `${address.toLowerCase()}:${functionName}`;
    if (!(key in values)) throw new Error('revert');
    return values[key];
  },
});
const zero = '0x0000000000000000000000000000000000000000';
const k = (address: string, fn: string) => `${address.toLowerCase()}:${fn}`;

test('an ENSv2 name reports the ETHRegistry owner as controller and keeps the legacy check separate', async () => {
  const report = await readOwnership(fake({
    [k(contracts.ethRegistryV2, 'getTokenId')]: 7n, [k(contracts.ethRegistryV2, 'ownerOf')]: alice,
    [k(contracts.ethRegistryV2, 'getExpiry')]: 1_900_000_000n, [k(contracts.ethRegistryV2, 'getResolver')]: resolver,
    [k(contracts.registry, 'owner')]: zero, [k(contracts.registry, 'resolver')]: zero,
    [k(contracts.baseRegistrar, 'ownerOf')]: bob, [k(contracts.baseRegistrar, 'nameExpires')]: 0n,
  }), 'nograos.eth', 21_000_000n);
  assert.equal(report.controller_source, 'ensv2');
  assert.deepEqual(report.controller, {state: 'present', value: alice});
  assert.deepEqual(report.ensv2.resolver, {state: 'present', value: resolver});
  assert.equal(report.ensv2.expires_utc, '2030-03-17T17:46:40.000Z');
  assert.equal(report.legacy_v1.wrapped, false);
  assert.equal(report.legacy_v1.eth_registrar.expires_utc, null);
  assert.equal(report.block, '21000000');
});

test('an unmigrated wrapped name reports the NameWrapper owner as controller', async () => {
  const report = await readOwnership(fake({
    [k(contracts.registry, 'owner')]: contracts.nameWrapper, [k(contracts.registry, 'resolver')]: resolver,
    [k(contracts.nameWrapper, 'ownerOf')]: alice,
  }), 'nograos.eth', 1n);
  assert.equal(report.legacy_v1.wrapped, true);
  assert.equal(report.controller_source, 'ensv1');
  assert.deepEqual(report.controller, {state: 'present', value: alice});
});

test('a failed read is unreadable, never guessed, and bad names are refused', async () => {
  const report = await readOwnership(fake({}), 'nograos.eth', 1n);
  assert.equal(report.controller_source, 'none');
  assert.deepEqual(report.controller, {state: 'unreadable'});
  assert.deepEqual(report.ensv2.owner, {state: 'unreadable'});
  await assert.rejects(readOwnership(fake({}), 'sub.nograos.eth', 1n), RangeError);
  await assert.rejects(readOwnership(fake({}), 'nograos.com', 1n), RangeError);
});

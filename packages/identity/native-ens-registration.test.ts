import assert from 'node:assert/strict';
import test from 'node:test';
import { ethRegistryV2 } from './mainnet.ts';
import { ETH_REGISTRAR, registrationPreflight, USDC } from './native-ens-registration.ts';
import type { NativeEnsReadClient } from './native-ens-setup.ts';

const now = 1765000000n;
const block = { number: 24500000n, hash: `0x${'1'.repeat(64)}` as const, timestamp: now - 4n };
const owner = `0x${'3'.repeat(40)}`;
const input = { name: 'host-example.eth', owner, years: 1 };

function fixture(override: Partial<Record<string, unknown>> = {}) {
  const reads: Parameters<NativeEnsReadClient['readContract']>[0][] = [];
  const values: Record<string, unknown> = {
    ETH_REGISTRY: ethRegistryV2, isAvailable: true, MIN_COMMITMENT_AGE: 60n,
    MAX_COMMITMENT_AGE: 86400n, MIN_REGISTER_DURATION: 604800n, decimals: 6,
    getRegisterPrice: [8000000n, 1234567n], ...override,
  };
  const client: NativeEnsReadClient = {
    async getChainId() { return 1; },
    async getBlockNumber() { return block.number; },
    async getBlock() { return block; },
    async getCode(args) {
      assert.deepEqual(args, { address: ETH_REGISTRAR, blockNumber: block.number });
      return '0x1234';
    },
    async readContract(args) {
      reads.push(args);
      assert.equal(args.blockNumber, block.number);
      assert.equal(args.address, args.functionName === 'decimals' ? USDC : ETH_REGISTRAR);
      return values[args.functionName];
    },
  };
  return { client, reads };
}

test('pinned read-only preflight binds network, recipient, actual USDC quote and timing', async () => {
  const { client, reads } = fixture();
  const result = await registrationPreflight(client, input, now);
  if ('error' in result) assert.fail(result.error);
  assert.equal(result.name, input.name);
  assert.equal(result.owner, owner);
  assert.equal(result.chain_id, 1);
  assert.equal(result.registrar, ETH_REGISTRAR);
  assert.equal(result.payment_token, USDC);
  assert.equal(result.valid_until_unix_s, (block.timestamp + 120n).toString());
  assert.deepEqual(result.price, { base: '8000000', premium: '1234567', total: '9234567' });
  assert.equal(result.minimum_commitment_age_seconds, '60');
  assert.equal(result.maximum_commitment_age_seconds, '86400');
  assert.deepEqual(reads.find(item => item.functionName === 'getRegisterPrice')?.args,
    ['host-example', 31536000n, USDC]);
  assert.ok(reads.every(item => !item.args.includes(owner)));
});

test('unavailable names get no payable quote or token calls', async () => {
  const { client, reads } = fixture({ isAvailable: false });
  const result = await registrationPreflight(client, input, now);
  if ('error' in result) assert.fail(result.error);
  assert.equal(result.state, 'unavailable');
  assert.equal(result.price, null);
  assert.ok(reads.every(item => item.functionName !== 'getRegisterPrice' && item.functionName !== 'decimals'));
});

test('invalid inputs never reach RPC', async () => {
  const { client, reads } = fixture();
  for (const [invalid, error] of [
    [{ ...input, name: 'child.host-example.eth' }, 'invalid_name'],
    [{ ...input, name: 'Bad.eth' }, 'invalid_name'],
    [{ ...input, name: 'ab.eth' }, 'invalid_name'],
    [{ ...input, owner: `0x${'0'.repeat(40)}` }, 'invalid_owner'],
    [{ ...input, years: 100 }, 'invalid_term'],
    [{ ...input, secret: 'unused' }, 'invalid_request'],
  ] as const) {
    assert.deepEqual(await registrationPreflight(client, invalid, now), { error });
  }
  assert.equal(reads.length, 0);
});

test('wrong chain, stale response and moved pinned block fail closed', async () => {
  const { client } = fixture();
  assert.deepEqual(await registrationPreflight({ ...client, getChainId: async () => 11155111 }, input, now),
    { error: 'wrong_network' });
  assert.deepEqual(await registrationPreflight(client, input, now + 121n), { error: 'stale_observation' });
  let observed = 0;
  assert.deepEqual(await registrationPreflight({ ...client, getBlock: async () => observed++ === 0
    ? block : { ...block, hash: `0x${'2'.repeat(64)}` } }, input, now), { error: 'block_moved' });
});

test('unverified registrar code, terms, token decimals, amounts and transport errors expose fixed errors', async () => {
  for (const [changes, error] of [
    [{ ETH_REGISTRY: owner }, 'registrar_unverified'],
    [{ MAX_COMMITMENT_AGE: 50n }, 'registrar_unverified'],
    [{ MIN_REGISTER_DURATION: 31536001n }, 'invalid_term'],
    [{ decimals: 18 }, 'price_unavailable'],
    [{ getRegisterPrice: ['8', '0'] }, 'price_unavailable'],
  ] as const) {
    assert.deepEqual(await registrationPreflight(fixture(changes).client, input, now), { error });
  }
  const { client } = fixture();
  assert.deepEqual(await registrationPreflight({ ...client, getCode: async () => '0x' }, input, now),
    { error: 'registrar_unverified' });
  assert.deepEqual(await registrationPreflight({ ...client, getChainId: async () => {
    throw new Error('RPC fixture must stay private');
  } }, input, now), { error: 'rpc_unavailable' });
});

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  decodeFunctionData, encodeAbiParameters, keccak256, parseAbi, toHex, zeroAddress,
  type Address,
} from 'viem';
import { fixtureName, fixtureResolver } from './fixture.ts';
import { connectMainnetEns } from './mainnet.ts';
import { inspectDelegation, preflightInput } from './preflight.ts';

const rpc = 'https://rpc.example.test/private-path';
const service = '0x2222222222222222222222222222222222222222';
const otherResolver = '0x3333333333333333333333333333333333333333';
const proxy = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';
const blockHash = `0x${'aa'.repeat(32)}`;
const endpointResource = BigInt(keccak256(toHex('agent-endpoint[a2a]')));
const contextResource = BigInt(keccak256(toHex('agent-context')));
const abi = parseAbi([
  'function findResolver(bytes name) view returns (address, bytes32, uint256)',
  'function roles(uint256 resource, address account) view returns (uint256)',
]);

function mockRpc(t: TestContext, options: {
  resolver?: Address;
  offset?: bigint;
  roles?: Map<bigint, bigint | null>;
  unreadableAssignment?: boolean;
  blockHashes?: readonly (string | null)[];
} = {}) {
  const reads: bigint[] = [];
  let hashReads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, rpc);
    const { id, method, params } = JSON.parse(String(init.body));
    let result: string;
    if (method === 'eth_chainId') result = '0x1';
    else if (method === 'eth_getBlockByNumber') {
      assert.deepEqual(params, ['0x123', false]);
      const hash = options.blockHashes ? options.blockHashes[hashReads++] : blockHash;
      if (options.blockHashes) assert.equal(reads.length, hashReads === 1 ? 0 : 3);
      return Response.json({ jsonrpc: '2.0', id, result: hash ? { number: '0x123', hash } : null });
    } else if (method === 'eth_getStorageAt') {
      assert.equal(params[0].toLowerCase(), proxy);
      assert.equal(params[2], '0x123');
      result = '0x00000000000000000000000006fdd07f007adac667177b46ab2eb9a75132cfd5';
    } else {
      assert.equal(method, 'eth_call');
      assert.equal(params[1], '0x123');
      const call = decodeFunctionData({ abi, data: params[0].data });
      if (call.functionName === 'findResolver') {
        assert.equal(params[0].to.toLowerCase(), proxy);
        assert.equal(call.args[0], '0x06776f726b6572076578616d706c650365746800');
        result = options.unreadableAssignment ? '0x' : encodeAbiParameters(abi[0].outputs, [
          options.resolver ?? fixtureResolver, `0x${'11'.repeat(32)}`, options.offset ?? 0n,
        ]);
      } else {
        assert.equal(params[0].to, fixtureResolver);
        const [resource, queriedAccount] = call.args;
        assert.equal(queriedAccount, service);
        reads.push(resource);
        const roles = options.roles?.get(resource);
        result = roles === null ? '0x' : encodeAbiParameters(abi[1].outputs, [roles ?? 0n]);
      }
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  return reads;
}

async function inspect(state: string) {
  const session = await connectMainnetEns(rpc, 291n);
  return inspectDelegation(session, preflightInput(fixtureName, fixtureResolver, service, state));
}

test('preflight verifies the expected endpoint-only grant at a single mainnet block', async (t) => {
  const reads = mockRpc(t, { roles: new Map([[endpointResource, 16n]]) });
  const report = await inspect('after-grant');
  assert.equal(report.status, 'verified');
  assert.equal(report.evidence.block, '291');
  assert.equal(report.evidence.block_hash, blockHash);
  assert.deepEqual(report.roles, {
    endpoint: { actual: '0x10', expected: '0x10', matches: true },
    context: { actual: '0x0', expected: '0x0', matches: true },
    root: { actual: '0x0', expected: '0x0', matches: true },
  });
  assert.deepEqual(new Set(reads), new Set([endpointResource, contextResource, 0n]));
});

test('preflight verifies zero effective roles before grant and after revoke', async (t) => {
  mockRpc(t);
  for (const state of ['before-grant', 'after-revoke']) assert.equal((await inspect(state)).status, 'verified');
  assert.equal((await inspect('after-grant')).status, 'mismatch');
});

test('preflight distinguishes wrong, inherited, missing and unreadable assignments', async (t) => {
  for (const [options, expected, status] of [
    [{ resolver: otherResolver }, 'wrong-resolver', 'mismatch'],
    [{ offset: 7n }, 'inherited', 'mismatch'],
    [{ resolver: zeroAddress }, 'missing', 'mismatch'],
    [{ unreadableAssignment: true }, 'unreadable', 'unknown'],
  ] as const) {
    const reads = mockRpc(t, options);
    const report = await inspect('after-grant');
    assert.equal(report.status, status);
    assert.equal(report.assignment.status, expected);
    assert.equal(report.roles.endpoint.actual, null);
    assert.deepEqual(reads, []);
    t.mock.restoreAll();
  }
});

test('preflight detects context and root permissions and computes effective bitmaps', async (t) => {
  mockRpc(t, { roles: new Map([[contextResource, 16n], [0n, 1n]]) });
  const report = await inspect('after-grant');
  assert.equal(report.status, 'mismatch');
  assert.equal(report.roles.context.actual, '0x11');
  assert.equal(report.roles.endpoint.actual, '0x1');
  assert.equal(report.roles.root.actual, '0x1');
});

test('preflight leaves unreadable roles unknown even when other reads succeed', async (t) => {
  mockRpc(t, { roles: new Map([[contextResource, null], [endpointResource, 16n]]) });
  const report = await inspect('after-grant');
  assert.equal(report.status, 'unknown');
  assert.equal(report.roles.endpoint.matches, true);
  assert.deepEqual(report.roles.context, { actual: null, expected: '0x0', matches: null });
});

test('preflight discards apparently passing role reads when the block is replaced', async (t) => {
  const reads = mockRpc(t, {
    blockHashes: [blockHash, `0x${'bb'.repeat(32)}`],
    roles: new Map([[endpointResource, 16n]]),
  });
  const report = await inspect('after-grant');
  assert.equal(reads.length, 3);
  assert.equal(report.status, 'unknown');
  assert.match(report.reason ?? '', /hash changed/);
  assert.equal(report.evidence.block_hash, null);
  assert.equal(report.assignment.actual, null);
  assert.equal(report.roles.endpoint.matches, null);
});

test('preflight fails closed when either canonical hash lookup is unavailable', async (t) => {
  for (const [hashes, roleReadCount] of [[[null], 0], [[blockHash, null], 3]] as const) {
    const reads = mockRpc(t, { blockHashes: hashes });
    const report = await inspect('before-grant');
    assert.equal(reads.length, roleReadCount);
    assert.equal(report.status, 'unknown');
    assert.match(report.reason ?? '', /Could not verify the canonical block hash/);
    assert.equal(report.roles.root.matches, null);
    t.mock.restoreAll();
  }
});

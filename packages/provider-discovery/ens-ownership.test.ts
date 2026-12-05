import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { encodeFunctionResult, parseAbi, toFunctionSelector, type Hex } from 'viem';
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
const T = 1_800_000_000n; // the block's own time in these fixtures, before the 1_900_000_000 expiries
const zero = '0x0000000000000000000000000000000000000000';
const k = (address: string, fn: string) => `${address.toLowerCase()}:${fn}`;

test('an ENSv2 name reports the ETHRegistry owner as controller and keeps the legacy check separate', async () => {
  const report = await readOwnership(fake({
    [k(contracts.ethRegistryV2, 'getTokenId')]: 7n, [k(contracts.ethRegistryV2, 'ownerOf')]: alice,
    [k(contracts.ethRegistryV2, 'getExpiry')]: 1_900_000_000n, [k(contracts.ethRegistryV2, 'getResolver')]: resolver,
    [k(contracts.registry, 'owner')]: zero, [k(contracts.registry, 'resolver')]: zero,
    [k(contracts.baseRegistrar, 'ownerOf')]: bob, [k(contracts.baseRegistrar, 'nameExpires')]: 0n,
  }), 'nograos.eth', 21_000_000n, T);
  assert.equal(report.controller_source, 'ensv2');
  assert.deepEqual(report.controller, {state: 'present', value: alice});
  assert.deepEqual(report.ensv2.resolver, {state: 'present', value: resolver});
  assert.equal(report.ensv2.expires_utc, '2030-03-17T17:46:40.000Z');
  assert.equal(report.legacy_v1.wrapped, false);
  assert.equal(report.legacy_v1.eth_registrar.expires_utc, null);
  assert.equal(report.block, '21000000');
});

const v2None = {
  [k(contracts.ethRegistryV2, 'getTokenId')]: 7n, [k(contracts.ethRegistryV2, 'ownerOf')]: zero,
  [k(contracts.ethRegistryV2, 'getExpiry')]: 0n, [k(contracts.ethRegistryV2, 'getResolver')]: zero,
};
test('an unmigrated wrapped name reports the NameWrapper owner only after ENSv2 was read as having no owner', async () => {
  const report = await readOwnership(fake({
    ...v2None, [k(contracts.registry, 'owner')]: contracts.nameWrapper, [k(contracts.registry, 'resolver')]: resolver,
    [k(contracts.nameWrapper, 'ownerOf')]: alice, [k(contracts.baseRegistrar, 'nameExpires')]: 1_900_000_000n,
  }), 'nograos.eth', 1n, T);
  assert.equal(report.legacy_v1.wrapped, true);
  assert.equal(report.controller_source, 'ensv1');
  assert.equal(report.status, 'owned');
  assert.deepEqual(report.controller, {state: 'present', value: alice});
});

test('an unreadable ENSv2 owner is not "ENSv2 has no owner": a visible ENSv1 owner must not make it owned', async () => {
  const v1Only = {
    [k(contracts.registry, 'owner')]: alice, [k(contracts.registry, 'resolver')]: resolver, [k(contracts.baseRegistrar, 'nameExpires')]: 1_900_000_000n,
  };
  for (const [name, broken] of [['owner', 'ownerOf'], ['token id', 'getTokenId'], ['expiry', 'getExpiry'], ['resolver', 'getResolver']] as const) {
    const values: Record<string, unknown> = {...v2None, ...v1Only};
    delete values[k(contracts.ethRegistryV2, broken)];
    const report = await readOwnership(fake(values), 'nograos.eth', 1n, T);
    assert.equal(report.status, 'unknown', name);
    assert.equal(report.controller_source, 'none', name);
    assert.deepEqual(report.controller, {state: 'unreadable'}, name);
  }
  // control: ENSv2 read completely with no owner, ENSv1 owner visible and unexpired
  const control = await readOwnership(fake({...v2None, ...v1Only}), 'nograos.eth', 1n, T);
  assert.equal(control.status, 'owned');
  assert.equal(control.controller_source, 'ensv1');
  // the ENSv1 expiry unreadable is unknown too
  const noExpiry = {...v2None, ...v1Only}; delete (noExpiry as Record<string, unknown>)[k(contracts.baseRegistrar, 'nameExpires')];
  assert.equal((await readOwnership(fake(noExpiry), 'nograos.eth', 1n, T)).status, 'unknown');
});

test('expiry is judged at the time of the pinned block, not the clock of the machine', async () => {
  const live = {
    [k(contracts.ethRegistryV2, 'getTokenId')]: 7n, [k(contracts.ethRegistryV2, 'ownerOf')]: alice,
    [k(contracts.ethRegistryV2, 'getExpiry')]: 1_900_000_000n, [k(contracts.ethRegistryV2, 'getResolver')]: resolver,
    [k(contracts.registry, 'owner')]: zero,
  };
  assert.equal((await readOwnership(fake(live), 'nograos.eth', 1n, 1_899_999_999n)).status, 'owned');
  const atExpiry = await readOwnership(fake(live), 'nograos.eth', 1n, 1_900_000_000n);
  assert.equal(atExpiry.status, 'unowned');
  assert.equal(atExpiry.controller_source, 'none');
  assert.match(atExpiry.reason, /ended/);
  assert.equal((await readOwnership(fake(live), 'nograos.eth', 1n, 2_000_000_000n)).status, 'unowned');
  // an ENSv1 name whose registrar term ended is unowned as well
  const v1Expired = {...v2None, [k(contracts.registry, 'owner')]: alice, [k(contracts.baseRegistrar, 'nameExpires')]: 1_000_000_000n};
  assert.equal((await readOwnership(fake(v1Expired), 'nograos.eth', 1n, T)).status, 'unowned');
});

test('a failed read is unreadable, never guessed, and bad names are refused', async () => {
  const report = await readOwnership(fake({}), 'nograos.eth', 1n, T);
  assert.equal(report.controller_source, 'none');
  assert.deepEqual(report.controller, {state: 'unreadable'});
  assert.deepEqual(report.ensv2.owner, {state: 'unreadable'});
  await assert.rejects(readOwnership(fake({}), 'sub.nograos.eth', 1n, T), RangeError);
  await assert.rejects(readOwnership(fake({}), 'nograos.com', 1n, T), RangeError);
});

test('status is owned only for a completely read owner; unreadable calls are unknown, never an answer', async () => {
  const full = {
    [k(contracts.ethRegistryV2, 'getTokenId')]: 7n, [k(contracts.ethRegistryV2, 'ownerOf')]: alice,
    [k(contracts.ethRegistryV2, 'getExpiry')]: 1_900_000_000n, [k(contracts.ethRegistryV2, 'getResolver')]: resolver,
    [k(contracts.registry, 'owner')]: zero,
  };
  assert.equal((await readOwnership(fake(full), 'nograos.eth', 1n, T)).status, 'owned');
  const { [k(contracts.ethRegistryV2, 'getResolver')]: _drop, ...noResolver } = full;
  assert.equal((await readOwnership(fake(noResolver), 'nograos.eth', 1n, T)).status, 'unknown');
  assert.equal((await readOwnership(fake({}), 'nograos.eth', 1n, T)).status, 'unknown');
  const unowned = {...full, [k(contracts.ethRegistryV2, 'ownerOf')]: zero};
  assert.equal((await readOwnership(fake(unowned), 'nograos.eth', 1n, T)).status, 'unowned');
});

// ---- the real command against a loopback JSON-RPC server ----
const contractAbi = parseAbi([
  'function getTokenId(uint256 anyId) view returns (uint256)', 'function getExpiry(uint256 anyId) view returns (uint256)',
  'function getResolver(string label) view returns (address)', 'function owner(bytes32 node) view returns (address)',
  'function resolver(bytes32 node) view returns (address)', 'function ownerOf(uint256 id) view returns (address)',
  'function nameExpires(uint256 id) view returns (uint256)',
]);
const selector = (signature: string) => toFunctionSelector(signature).toLowerCase();
let v1Owner: string | null = null;
const answers: Record<string, (to: string) => Hex> = {
  [selector('getTokenId(uint256)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'getTokenId', result: 7n}),
  [selector('getExpiry(uint256)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'getExpiry', result: 1_900_000_000n}),
  [selector('getResolver(string)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'getResolver', result: resolver}),
  [selector('owner(bytes32)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'owner', result: v1Owner ?? zero}),
  [selector('resolver(bytes32)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'resolver', result: zero}),
  [selector('ownerOf(uint256)')]: to => to.toLowerCase() === contracts.ethRegistryV2.toLowerCase()
    ? encodeFunctionResult({abi: contractAbi, functionName: 'ownerOf', result: alice}) : '0x',
  [selector('nameExpires(uint256)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'nameExpires', result: v1Owner ? 1_900_000_000n : 0n}),
};

async function withRpc(options: {chain?: string; failCalls?: boolean; failV2?: boolean; moveBlock?: boolean}, run: (url: string) => void | Promise<void>) {
  let blockReads = 0;
  const server = createServer((request, response) => {
    let data = '';
    request.on('data', chunk => { data += chunk; });
    request.on('end', () => {
      const call = JSON.parse(data);
      const reply = (result: unknown, error?: unknown) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({jsonrpc: '2.0', id: call.id, ...(error ? {error} : {result})})); };
      if (call.method === 'eth_chainId') return reply(options.chain ?? '0x1');
      if (call.method === 'eth_blockNumber') return reply('0x1406a6b');
      if (call.method === 'eth_getBlockByNumber') {
        const hash = options.moveBlock && ++blockReads > 1 ? '0x' + 'cd'.repeat(32) : '0x' + 'ab'.repeat(32);
        return reply({number: '0x1406a6b', hash, parentHash: '0x' + '00'.repeat(32), timestamp: '0x6932d4a3', nonce: '0x0000000000000000', sha3Uncles: '0x' + '00'.repeat(32),
          logsBloom: '0x' + '00'.repeat(256), transactionsRoot: '0x' + '00'.repeat(32), stateRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32),
          miner: zero, difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', size: '0x1', gasLimit: '0x1', gasUsed: '0x0', transactions: [], uncles: []});
      }
      if (call.method === 'eth_call') {
        if (options.failCalls) return reply(null, {code: -32000, message: 'execution reverted'});
        const {to, data: input} = call.params[0];
        if (options.failV2 && String(to).toLowerCase() === contracts.ethRegistryV2.toLowerCase()) return reply(null, {code: -32000, message: 'execution reverted'});
        const answer = answers[String(input).slice(0, 10).toLowerCase()];
        return answer ? reply(answer(to)) : reply(null, {code: -32000, message: 'unknown call'});
      }
      return reply(null, {code: -32601, message: 'method not found'});
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run(`http://127.0.0.1:${(server.address() as {port: number}).port}`); } finally { server.close(); }
}
const script = fileURLToPath(new URL('./ens-ownership.ts', import.meta.url));
const command = (url: string, ...args: string[]) => new Promise<{status: number | null; json: any; text: string}>(resolve => {
  const child = spawn(process.execPath, [script, 'nograos.eth', ...args], {env: {...process.env, ENS_RPC_URL: url}});
  let out = '';
  child.stdout.on('data', c => { out += c; });
  child.on('close', status => resolve({status, text: out, json: out.trim().startsWith('{') ? JSON.parse(out) : null}));
});

test('the real command against a loopback RPC: complete reads exit 0 and name the owner', async () => {
  await withRpc({}, async url => {
    const result = await command(url);
    assert.equal(result.status, 0);
    assert.equal(result.json.status, 'owned');
    assert.equal(result.json.controller_source, 'ensv2');
    assert.deepEqual(result.json.controller, {state: 'present', value: alice});
    assert.equal(result.json.still_canonical, true);
  });
});

test('the real command fails closed: every eth_call erroring, another chain or a moved block never exits 0', async () => {
  await withRpc({failCalls: true}, async url => {
    const result = await command(url);
    assert.equal(result.status, 4);
    assert.equal(result.json.status, 'unknown');
    assert.deepEqual(result.json.controller, {state: 'unreadable'});
    assert.ok(!result.text.includes('127.0.0.1'), 'the RPC address is never printed');
  });
  await withRpc({chain: '0x5'}, async url => {
    const result = await command(url);
    assert.equal(result.status, 4);
    assert.equal(result.json.status, 'unknown');
  });
  await withRpc({moveBlock: true}, async url => {
    const result = await command(url);
    assert.equal(result.status, 4);
    assert.equal(result.json.still_canonical, false);
    assert.equal(result.json.status, 'unknown');
  });
});

test('the real command: ENSv2 unreadable while ENSv1 shows an owner exits 4, never 0', async () => {
  v1Owner = alice;
  try {
    await withRpc({failV2: true}, async url => {
      const result = await command(url);
      assert.equal(result.status, 4);
      assert.equal(result.json.status, 'unknown');
      assert.equal(result.json.controller_source, 'none');
      assert.deepEqual(result.json.controller, {state: 'unreadable'});
    });
    // control: the same ENSv1 owner with ENSv2 read completely and empty is owned through ENSv1
    await withRpc({}, async url => {
      const answersBefore = answers[selector('ownerOf(uint256)')];
      answers[selector('ownerOf(uint256)')] = () => encodeFunctionResult({abi: contractAbi, functionName: 'ownerOf', result: zero});
      try {
        const result = await command(url);
        assert.equal(result.status, 0);
        assert.equal(result.json.controller_source, 'ensv1');
      } finally { answers[selector('ownerOf(uint256)')] = answersBefore; }
    });
  } finally { v1Owner = null; }
});

test('the real command rejects bad arguments before any network call', () => {
  for (const args of [[], ['nograos.eth', '--block'], ['nograos.eth', '--block', 'x'], ['nograos.eth', '--bogus', '1']]) {
    const result = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', env: {...process.env, ENS_RPC_URL: 'http://127.0.0.1:9'}});
    assert.equal(result.status, 2, args.join(' '));
  }
});

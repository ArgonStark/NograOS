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

test('status is owned only for a completely read owner; unreadable calls are unknown, never an answer', async () => {
  const full = {
    [k(contracts.ethRegistryV2, 'getTokenId')]: 7n, [k(contracts.ethRegistryV2, 'ownerOf')]: alice,
    [k(contracts.ethRegistryV2, 'getExpiry')]: 1_900_000_000n, [k(contracts.ethRegistryV2, 'getResolver')]: resolver,
    [k(contracts.registry, 'owner')]: zero,
  };
  assert.equal((await readOwnership(fake(full), 'nograos.eth', 1n)).status, 'owned');
  const { [k(contracts.ethRegistryV2, 'getResolver')]: _drop, ...noResolver } = full;
  assert.equal((await readOwnership(fake(noResolver), 'nograos.eth', 1n)).status, 'unknown');
  assert.equal((await readOwnership(fake({}), 'nograos.eth', 1n)).status, 'unknown');
  const unowned = {...full, [k(contracts.ethRegistryV2, 'ownerOf')]: zero};
  assert.equal((await readOwnership(fake(unowned), 'nograos.eth', 1n)).status, 'unowned');
});

// ---- the real command against a loopback JSON-RPC server ----
const contractAbi = parseAbi([
  'function getTokenId(uint256 anyId) view returns (uint256)', 'function getExpiry(uint256 anyId) view returns (uint256)',
  'function getResolver(string label) view returns (address)', 'function owner(bytes32 node) view returns (address)',
  'function resolver(bytes32 node) view returns (address)', 'function ownerOf(uint256 id) view returns (address)',
  'function nameExpires(uint256 id) view returns (uint256)',
]);
const selector = (signature: string) => toFunctionSelector(signature).toLowerCase();
const answers: Record<string, (to: string) => Hex> = {
  [selector('getTokenId(uint256)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'getTokenId', result: 7n}),
  [selector('getExpiry(uint256)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'getExpiry', result: 1_900_000_000n}),
  [selector('getResolver(string)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'getResolver', result: resolver}),
  [selector('owner(bytes32)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'owner', result: zero}),
  [selector('resolver(bytes32)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'resolver', result: zero}),
  [selector('ownerOf(uint256)')]: to => to.toLowerCase() === contracts.ethRegistryV2.toLowerCase()
    ? encodeFunctionResult({abi: contractAbi, functionName: 'ownerOf', result: alice}) : '0x',
  [selector('nameExpires(uint256)')]: () => encodeFunctionResult({abi: contractAbi, functionName: 'nameExpires', result: 0n}),
};

async function withRpc(options: {chain?: string; failCalls?: boolean; moveBlock?: boolean}, run: (url: string) => void | Promise<void>) {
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

test('the real command rejects bad arguments before any network call', () => {
  for (const args of [[], ['nograos.eth', '--block'], ['nograos.eth', '--block', 'x'], ['nograos.eth', '--bogus', '1']]) {
    const result = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', env: {...process.env, ENS_RPC_URL: 'http://127.0.0.1:9'}});
    assert.equal(result.status, 2, args.join(' '));
  }
});

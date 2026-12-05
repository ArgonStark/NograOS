import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeFunctionResult, parseAbi, toFunctionSelector, type Hex } from 'viem';

// Synthetic fixtures: addresses, block and fees are made up for QA, not read from Ethereum.
const script = fileURLToPath(new URL('./ens-records-preflight.ts', import.meta.url));
const owner = '0x1111111111111111111111111111111111111111';
const resolver = '0x3333333333333333333333333333333333333333';
const zero = '0x0000000000000000000000000000000000000000';
const registry = '0xf60aba43e1f7f3dab1186ff03b561401c9df85e2';
const pinned = '0x1406a6b';
const abi = parseAbi(['function getTokenId(uint256) view returns (uint256)', 'function ownerOf(uint256) view returns (address)', 'function getExpiry(uint256) view returns (uint256)', 'function getResolver(string) view returns (address)']);
const sel = (s: string) => toFunctionSelector(s).toLowerCase();

interface Options { chain?: string; moveBlock?: boolean; owner?: string; expiry?: bigint; resolver?: string; code?: string; revertEstimate?: boolean; leakInError?: boolean; down?: boolean }
async function withRpc(options: Options, run: (url: string, seen: Array<{method: string; block: unknown}>) => void | Promise<void>) {
  let blockReads = 0;
  const seen: Array<{method: string; block: unknown}> = [];
  const server = createServer((request, response) => {
    let data = '';
    request.on('data', chunk => { data += chunk; });
    request.on('end', () => {
      const call = JSON.parse(data);
      const reply = (result: unknown, error?: unknown) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({jsonrpc: '2.0', id: call.id, ...(error ? {error} : {result})})); };
      if (options.down) { response.statusCode = 503; return response.end(); }
      seen.push({method: call.method, block: call.method === 'eth_call' || call.method === 'eth_estimateGas' || call.method === 'eth_getCode' ? call.params[1] : undefined});
      if (call.method === 'eth_chainId') return reply(options.chain ?? '0x1');
      if (call.method === 'eth_blockNumber') return reply(pinned);
      if (call.method === 'eth_maxPriorityFeePerGas') return reply('0x3b9aca00');
      if (call.method === 'eth_getBlockByNumber') {
        const hash = options.moveBlock && ++blockReads > 1 ? '0x' + 'cd'.repeat(32) : '0x' + 'ab'.repeat(32);
        return reply({number: pinned, hash, parentHash: '0x' + '00'.repeat(32), timestamp: '0x6932d4a3', nonce: '0x0000000000000000', sha3Uncles: '0x' + '00'.repeat(32),
          logsBloom: '0x' + '00'.repeat(256), transactionsRoot: '0x' + '00'.repeat(32), stateRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32),
          miner: zero, difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', size: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', baseFeePerGas: '0x3b9aca00', transactions: [], uncles: []});
      }
      if (call.method === 'eth_getCode') return reply(options.code ?? '0x6001');
      if (call.method === 'eth_estimateGas') {
        if (options.leakInError) return reply(null, {code: -32000, message: 'failed at http://user:secret@rpc.internal.example/key123'});
        return options.revertEstimate ? reply(null, {code: 3, message: 'execution reverted'}) : reply('0x113c0');
      }
      if (call.method === 'eth_call') {
        const input = String(call.params[0].data).slice(0, 10).toLowerCase();
        const results: Record<string, Hex> = {
          [sel('getTokenId(uint256)')]: encodeFunctionResult({abi, functionName: 'getTokenId', result: 7n}),
          [sel('ownerOf(uint256)')]: encodeFunctionResult({abi, functionName: 'ownerOf', result: (options.owner ?? owner) as Hex}),
          [sel('getExpiry(uint256)')]: encodeFunctionResult({abi, functionName: 'getExpiry', result: options.expiry ?? 1_900_000_000n}),
          [sel('getResolver(string)')]: encodeFunctionResult({abi, functionName: 'getResolver', result: (options.resolver ?? resolver) as Hex}),
        };
        return results[input] ? reply(results[input]) : reply(null, {code: -32000, message: 'unknown call'});
      }
      return reply(null, {code: -32601, message: 'method not found'});
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run(`http://127.0.0.1:${(server.address() as {port: number}).port}`, seen); } finally { server.close(); }
}
const command = (url: string, ...args: string[]) => new Promise<{status: number | null; json: any; text: string}>(resolve => {
  const child = spawn(process.execPath, [script, 'nograos.eth', ...(args.length ? args : ['agent-endpoint[a2a]', 'https://nograos.com/a2a/v1'])], {env: {...process.env, ENS_RPC_URL: url}});
  let out = '';
  child.stdout.on('data', c => { out += c; });
  child.on('close', status => resolve({status, text: out, json: out.trim().startsWith('{') ? JSON.parse(out) : null}));
});

test('the real command: a successful simulation exits 0, pins every read to one block and prepares the exact payload', async () => {
  await withRpc({}, async (url, seen) => {
    const result = await command(url);
    assert.equal(result.status, 0);
    assert.equal(result.json.owner, owner);
    assert.equal(result.json.resolver, resolver);
    assert.equal(result.json.block, '20998763');
    assert.equal(result.json.estimates[0].gas_units, '70592');
    assert.equal(result.json.signing.signed, false);
    assert.equal(result.json.payload[0].to, resolver);
    assert.match(result.json.payload[0].data, /^0x/);
    assert.equal(result.json.readback[0].command, 'node packages/provider-discovery/ens-report.ts nograos.eth --a2a https://nograos.com/a2a/v1');
    // every state read and the simulation carry the same pinned block
    const pinnedCalls = seen.filter(call => call.block !== undefined);
    assert.ok(pinnedCalls.length >= 6);
    assert.ok(pinnedCalls.every(call => call.block === pinned), JSON.stringify(pinnedCalls));
    assert.ok(pinnedCalls.some(call => call.method === 'eth_estimateGas'));
  });
});

test('the real command: a block hash that changed during the preflight is unknown with exit 4', async () => {
  await withRpc({moveBlock: true}, async url => {
    const result = await command(url);
    assert.equal(result.status, 4);
    assert.deepEqual(result.json, {status: 'unknown', code: 'block_moved'});
  });
});

test('the real command rejects a resolver without code, a zero resolver, a zero owner and an expired name before estimating', async () => {
  const cases: Array<[string, Options, string]> = [
    ['resolver without code', {code: '0x'}, 'resolver_has_no_code'],
    ['zero resolver', {resolver: zero}, 'resolver_missing'],
    ['zero owner', {owner: zero}, 'name_not_registered'],
    ['expired name', {expiry: 1_700_000_000n}, 'name_expired'],
  ];
  for (const [name, options, code] of cases) {
    await withRpc(options, async (url, seen) => {
      const result = await command(url);
      assert.equal(result.status, 3, name);
      assert.deepEqual(result.json, {status: 'rejected', code}, name);
      assert.ok(!seen.some(call => call.method === 'eth_estimateGas'), `${name}: no simulation was run`);
    });
  }
});

test('the real command: a reverting simulation exits 3 with a fixed code, and another chain or a dead RPC exit 4', async () => {
  await withRpc({revertEstimate: true}, async url => {
    const result = await command(url);
    assert.equal(result.status, 3);
    assert.equal(result.json.all_simulations_ok, false);
    assert.equal(result.json.estimates[0].outcome, 'simulation_reverted');
  });
  await withRpc({chain: '0x5'}, async url => { const r = await command(url); assert.equal(r.status, 4); assert.deepEqual(r.json, {status: 'unknown', code: 'wrong_chain'}); });
  await withRpc({down: true}, async url => { const r = await command(url); assert.equal(r.status, 4); assert.deepEqual(r.json, {status: 'unknown', code: 'rpc_unavailable'}); });
});

test('an RPC error that contains a URL or a credential is never printed', async () => {
  await withRpc({leakInError: true}, async url => {
    const result = await command(url);
    assert.equal(result.status, 3);
    assert.equal(result.json.estimates[0].outcome, 'simulation_reverted');
    for (const secret of ['secret', 'rpc.internal.example', 'key123', '127.0.0.1', 'http://']) assert.ok(!result.text.includes(secret), secret);
  });
});

test('the preflight rejects bad arguments before any network call', () => {
  for (const args of [[], ['nograos.eth'], ['nograos.eth', 'agent-endpoint[a2a]'], ['nograos.com', 'k', 'v'], ['nograos.eth', 'bad key!', 'v'], ['nograos.eth', 'k', '']]) {
    const result = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', env: {...process.env, ENS_RPC_URL: 'http://127.0.0.1:9'}});
    assert.equal(result.status, 2, args.join(' '));
  }
});

test('the preflight has no signing or sending path', async () => {
  const source = await readFile(script, 'utf8');
  for (const forbidden of ['privateKey', 'sendTransaction', 'sendRawTransaction', 'writeContract', 'signMessage', 'createWalletClient', 'privateKeyToAccount']) {
    assert.ok(!source.includes(forbidden), forbidden);
  }
});

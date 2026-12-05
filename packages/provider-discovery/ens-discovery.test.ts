import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { httpsEndpoint, isEvmRegistryAddress, isInteroperableAddress, readEnsDiscovery, registrationKey, type EnsReader } from './ens-discovery.ts';

const deployment = {chain: 'mainnet', chain_id: 1, resolver: '0xeeeeeeee14d718c2b47d9923deab1335e144eeee', source: 'test fixture'};
const t0 = Date.parse('2026-12-04T19:00:00Z');
const clock = () => { let t = t0; return {now: () => t, sleep: async (ms: number) => { t += ms; }}; };
// Synthetic QA values, not records read from the live name.
const account = '0xdC848f8Ce25BFAdD7105DD902BcB162f656Cf044';
const records: Record<string, string | null> = {
  'agent-context': 'NograOS provider (QA fixture)',
  'agent-endpoint[a2a]': 'https://nograos.com/.well-known/agent-card.json',
  'agent-endpoint[mcp]': null, 'agent-endpoint[web]': 'https://nograos.com/',
};
const reader = (over: Record<string, string | null | Error> = {}, addr: string | null | Error = account, chain = 1): EnsReader => ({
  chainId: async () => chain,
  address: async () => { if (addr instanceof Error) throw addr; return addr; },
  text: async (_name, key) => {
    const value = key in over ? over[key] : records[key] ?? null;
    if (value instanceof Error) throw value;
    return value;
  },
});
const run = (r: EnsReader, extra = {}) => readEnsDiscovery({name: 'nograos.eth', reader: r, deployment, ...clock(), ...extra});

test('present records are consistent and the report names the network and resolver', async () => {
  const report = await run(reader());
  assert.equal(report.summary, 'consistent');
  assert.equal(report.address.state, 'present');
  assert.equal(report.endpoints.a2a.state, 'present');
  assert.equal(report.endpoints.mcp.state, 'absent');
  assert.deepEqual(report.deployment, deployment);
  assert.equal(report.checked_at, '2026-12-04T19:00:00.000Z');
  assert.equal(report.writes.performed, false);
});

test('absent, inconsistent and unreadable are never confused', async () => {
  const boom = new Error('rpc down');
  const report = await run(reader({
    'agent-context': null,
    'agent-endpoint[a2a]': 'http://nograos.com/agent-card.json',
    'agent-endpoint[web]': boom,
  }));
  assert.equal(report.agent_context.state, 'absent');
  assert.equal(report.endpoints.a2a.state, 'inconsistent');
  assert.match(report.endpoints.a2a.reason!, /https/);
  assert.equal(report.endpoints.web.state, 'unreadable');
  assert.equal(report.endpoints.web.value, null);
  assert.equal(report.summary, 'partial');
});

test('a name with nothing set reports no_records, not an error', async () => {
  const empty = {'agent-context': null, 'agent-endpoint[a2a]': null, 'agent-endpoint[mcp]': null, 'agent-endpoint[web]': null};
  assert.equal((await run(reader(empty, null))).summary, 'no_records');
});

test('an address with no agent records is address_only, never consistent', async () => {
  const empty = {'agent-context': null, 'agent-endpoint[a2a]': null, 'agent-endpoint[mcp]': null, 'agent-endpoint[web]': null};
  const report = await run(reader(empty));
  assert.equal(report.summary, 'address_only');
  assert.equal(report.address.state, 'present');
  assert.equal((await run(reader({...empty, 'agent-context': 'hello'}))).summary, 'consistent');
});

test('endpoints that disagree with this deployment are inconsistent', async () => {
  const expect = {a2a: 'https://nograos.com/.well-known/agent-card.json', web: 'https://nograos.com/'};
  assert.equal((await run(reader(), {expect})).summary, 'consistent');
  const other = await run(reader({'agent-endpoint[a2a]': 'https://example.org/.well-known/agent-card.json'}), {expect});
  assert.equal(other.endpoints.a2a.state, 'inconsistent');
  assert.match(other.endpoints.a2a.reason!, /differs/);
  assert.equal(other.summary, 'inconsistent');
});

test('endpoint URLs with credentials, query, fragment, wrong scheme or junk are rejected', () => {
  assert.equal(httpsEndpoint('https://nograos.com/a'), 'https://nograos.com/a');
  for (const bad of ['http://nograos.com/', 'https://u:p@nograos.com/', 'https://nograos.com/?x=1', 'https://nograos.com/#a',
    'javascript:alert(1)', 'nograos.com', '']) assert.equal(httpsEndpoint(bad), null, bad);
});

test('the address record must be an EVM address and match the expected account', async () => {
  assert.equal((await run(reader({}, '0x123'))).address.state, 'inconsistent');
  assert.equal((await run(reader(), {expect: {address: account.toLowerCase()}})).address.state, 'present');
  const wrong = await run(reader(), {expect: {address: '0x0000000000000000000000000000000000000001'}});
  assert.equal(wrong.address.state, 'inconsistent');
  assert.equal(wrong.summary, 'inconsistent');
});

test('failed lookups retry with doubling backoff and then become unreadable', async () => {
  const c = clock();
  const delays: number[] = [];
  let calls = 0;
  const failing: EnsReader = {chainId: async () => 1, address: async () => { calls++; throw new Error('x'); }, text: async () => null};
  const report = await readEnsDiscovery({
    name: 'nograos.eth', reader: failing, deployment, now: c.now, retryDelayMs: 100,
    sleep: async ms => { delays.push(ms); await c.sleep(ms); },
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [100, 200]);
  assert.equal(report.address.state, 'unreadable');
  assert.equal(report.summary, 'partial');
});

test('a lookup that stalls is cut off by the timeout and retried within the bound', async () => {
  let calls = 0;
  const slow: EnsReader = {chainId: async () => 1, address: () => { calls++; return new Promise(() => {}); }, text: async () => null};
  const report = await readEnsDiscovery({
    name: 'nograos.eth', reader: slow, deployment, timeoutMs: 5, maxAttempts: 2, retryDelayMs: 0,
  });
  assert.equal(calls, 2);
  assert.equal(report.address.state, 'unreadable');
});

test('a transient failure recovers on the next attempt', async () => {
  let calls = 0;
  const flaky: EnsReader = {chainId: async () => 1, address: async () => { if (++calls === 1) throw new Error('once'); return account; }, text: async () => null};
  const report = await run(flaky);
  assert.equal(report.address.state, 'present');
});

test('ENSIP-25 registration keys are built only from a valid registry and agent id', async () => {
  const registry = '0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045';
  assert.equal(registrationKey(registry, '42'), `agent-registration[${registry}][42]`);
  for (const [r, id] of [['not-hex', '1'], ['0x', '1'], ['0x12', '1'], ['0x0001', '1'], [registry, ''], [registry, 'a[b'], [registry, 'a]'], [registry, 'x'.repeat(129)]]) {
    assert.equal(registrationKey(r, id), null, `${r} ${id}`);
  }
  const key = `agent-registration[${registry}][42]`;
  const report = await run(reader({[key]: '1'}), {expect: {registrations: [{registry, agentId: '42'}, {registry: 'bad', agentId: '1'}]}});
  assert.equal(report.registrations[0].state, 'present');
  assert.equal(report.registrations[0].key, key);
  assert.equal(report.registrations[1].state, 'inconsistent');
  assert.equal(report.summary, 'inconsistent');
});

test('ERC-7930 structure: the valid vector passes; short, wrong-version, truncated, trailing and wrong-length values fail', () => {
  const valid = '0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045';
  assert.equal(isInteroperableAddress(valid), true);
  const bad: Record<string, string> = {
    short: '0x12', header_only: '0x000100000101', wrong_version: valid.replace('0x0001', '0x0002'),
    truncated: valid.slice(0, -2), trailing: valid + '00', odd_length: valid + '0',
    evm_address_19_bytes: '0x00010000010113' + 'ab'.repeat(19), empty: '0x00010000' + '0000',
    leading_zero_chain: '0x0001000002' + '0001' + '14' + 'ab'.repeat(20),
  };
  for (const [name, value] of Object.entries(bad)) assert.equal(isInteroperableAddress(value), false, name);
});

test('a chain-only ERC-7930 address is valid generally but never an ENSIP-25 registry, and nothing is looked up for it', async () => {
  const chainOnly = '0x00010000010100';
  const valid = '0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045';
  assert.equal(isInteroperableAddress(chainOnly), true);
  assert.equal(isEvmRegistryAddress(chainOnly), false);
  assert.equal(isEvmRegistryAddress(valid), true);
  assert.equal(registrationKey(chainOnly, '42'), null);
  const asked: string[] = [];
  const base = reader();
  const spy: EnsReader = {...base, text: async (n, key) => { asked.push(key); return base.text(n, key); }};
  const report = await run(spy, {expect: {registrations: [{registry: chainOnly, agentId: '42'}]}});
  assert.equal(report.summary, 'inconsistent');
  assert.equal(report.registrations[0].state, 'inconsistent');
  assert.deepEqual(asked.filter(key => key.startsWith('agent-registration')), []);
});

test('the real command: a short 0x12 registry is invalid and exits non-zero; the valid vector exits 0', () => {
  const script = fileURLToPath(new URL('./ens-report.ts', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'ens-reg-'));
  const registry = '0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045';
  const file = join(dir, 'records.json');
  writeFileSync(file, JSON.stringify({chainId: 1, address: account, text: {
    'agent-endpoint[web]': 'https://nograos.com/', [`agent-registration[${registry}][42]`]: '1', 'agent-registration[0x12][42]': '1'}}));
  const go = (...args: string[]) => {
    const result = spawnSync(process.execPath, [script, 'nograos.eth', '--records-file', file, ...args], {encoding: 'utf8'});
    return {status: result.status, report: result.stdout ? JSON.parse(result.stdout) : null};
  };
  const short = go('--registry', '0x12', '--agent-id', '42');
  assert.equal(short.status, 1);
  assert.equal(short.report.summary, 'inconsistent');
  assert.equal(short.report.registrations[0].state, 'inconsistent');
  assert.match(short.report.registrations[0].reason, /invalid registry/);
  const ok = go('--registry', registry, '--agent-id', '42');
  assert.equal(ok.status, 0);
  assert.equal(ok.report.registrations[0].state, 'present');
  const chainOnly = go('--registry', '0x00010000010100', '--agent-id', '42');
  assert.equal(chainOnly.status, 1);
  assert.match(chainOnly.report.registrations[0].reason, /invalid registry/);
  assert.equal(go('--registry', registry).status, 2);
});

test('names, attempts and timeouts are validated before any lookup', async () => {
  let calls = 0;
  const counting: EnsReader = {chainId: async () => 1, address: async () => { calls++; return null; }, text: async () => { calls++; return null; }};
  for (const name of ['nograos', 'NOGRAOS.eth', 'a b.eth', '.eth', 'nograos.com']) {
    await assert.rejects(readEnsDiscovery({name, reader: counting, deployment}), RangeError, name);
  }
  await assert.rejects(readEnsDiscovery({name: 'nograos.eth', reader: counting, deployment, maxAttempts: 6}), RangeError);
  await assert.rejects(readEnsDiscovery({name: 'nograos.eth', reader: counting, deployment, timeoutMs: 0}), RangeError);
  assert.equal(calls, 0);
});

test('the report command rejects bad arguments before any network call', () => {
  const script = fileURLToPath(new URL('./ens-report.ts', import.meta.url));
  for (const args of [[], ['--network'], ['nograos.eth', '--bogus', 'x'], ['nograos.eth', '--network', 'goerli'], ['nograos.eth', '--rpc']]) {
    const result = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8'});
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Usage/);
  }
});

test('a wrong chain stops every record read and reports wrong_network', async () => {
  let reads = 0;
  const counted: EnsReader = {
    chainId: async () => 5, address: async () => { reads++; return account; }, text: async () => { reads++; return 'x'; },
  };
  const report = await run(counted);
  assert.equal(reads, 0);
  assert.equal(report.summary, 'wrong_network');
  assert.deepEqual(report.network, {expected_chain_id: 1, observed_chain_id: 5, state: 'wrong_network'});
  assert.equal(report.address.state, 'unreadable');
});

test('an unreadable chain ID reads nothing and is partial, not a match', async () => {
  let reads = 0;
  const down: EnsReader = {
    chainId: async () => { throw new Error('rpc down'); }, address: async () => { reads++; return account; }, text: async () => { reads++; return null; },
  };
  const report = await run(down);
  assert.equal(reads, 0);
  assert.equal(report.summary, 'partial');
  assert.equal(report.network.state, 'unreadable');
  const odd = await run({...reader(), chainId: async () => Number.NaN});
  assert.equal(odd.network.state, 'unreadable');
});

test('chain 1 is asked once and matches before any record is read', async () => {
  const order: string[] = [];
  const traced: EnsReader = {
    chainId: async () => { order.push('chain'); return 1; },
    address: async () => { order.push('address'); return account; }, text: async (_n, key) => { order.push(key); return null; },
  };
  const report = await run(traced);
  assert.equal(order[0], 'chain');
  assert.equal(order.filter(x => x === 'chain').length, 1);
  assert.equal(report.network.state, 'matched');
});

test('a requested endpoint that is absent is missing even when another record is present', async () => {
  const expect = {a2a: 'https://nograos.com/.well-known/agent-card.json'};
  const report = await run(reader({'agent-endpoint[a2a]': null, 'agent-endpoint[web]': 'https://nograos.com/'}), {expect});
  assert.equal(report.summary, 'missing');
  assert.deepEqual(report.missing, ['agent-endpoint[a2a]']);
  assert.deepEqual(report.required, ['agent-endpoint[a2a]']);
  assert.equal(report.endpoints.web.state, 'present');
  // Nothing was requested: the same data is consistent and lists no missing record.
  const plain = await run(reader({'agent-endpoint[a2a]': null, 'agent-endpoint[web]': 'https://nograos.com/'}));
  assert.equal(plain.summary, 'consistent');
  assert.deepEqual(plain.missing, []);
});

test('required address and registrations are checked the same way', async () => {
  const registry = '0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045';
  const report = await run(reader({}, null), {expect: {address: account, registrations: [{registry, agentId: '42'}]}});
  assert.deepEqual(report.missing.sort(), ['address', `agent-registration[${registry}][42]`].sort());
  assert.equal(report.summary, 'missing');
});

test('the real command: a saved-records replay exits 5 for a missing requested A2A record and 0 when it is present', () => {
  const script = fileURLToPath(new URL('./ens-report.ts', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'ens-'));
  const save = (name: string, value: unknown) => { const path = join(dir, name); writeFileSync(path, JSON.stringify(value)); return path; };
  const card = 'https://nograos.com/.well-known/agent-card.json';
  const webOnly = save('web.json', {chainId: 1, address: account, text: {'agent-endpoint[web]': 'https://nograos.com/'}});
  const withA2a = save('a2a.json', {chainId: 1, address: account, text: {'agent-endpoint[a2a]': card, 'agent-endpoint[web]': 'https://nograos.com/'}});
  const go = (file: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [script, 'nograos.eth', '--records-file', file, ...args], {encoding: 'utf8'});
    return {status: result.status, report: JSON.parse(result.stdout)};
  };

  const missing = go(webOnly, '--a2a', card);
  assert.equal(missing.status, 5);
  assert.deepEqual(missing.report.missing, ['agent-endpoint[a2a]']);
  assert.equal(missing.report.endpoints.web.state, 'present');
  assert.match(missing.report.deployment.source, /not a live read/);

  const found = go(withA2a, '--a2a', card);
  assert.equal(found.status, 0);
  assert.deepEqual(found.report.missing, []);

  assert.equal(go(webOnly).status, 0);
  const mismatch = go(withA2a, '--a2a', 'https://example.org/agent-card.json');
  assert.equal(mismatch.status, 1);
  assert.equal(go(save('chain.json', {chainId: 5, address: account, text: {}}), '--a2a', card).status, 6);
});

test('the real command against an RPC that reports another chain stops after eth_chainId', async () => {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    let data = '';
    request.on('data', chunk => { data += chunk; });
    request.on('end', () => {
      const call = JSON.parse(data);
      methods.push(call.method);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({jsonrpc: '2.0', id: call.id, result: call.method === 'eth_chainId' ? '0x5' : '0x0'}));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const script = fileURLToPath(new URL('./ens-report.ts', import.meta.url));
  try {
    const child = spawn(process.execPath, [script, 'nograos.eth', '--rpc', `http://127.0.0.1:${port}`, '--a2a', 'https://nograos.com/.well-known/agent-card.json'], {stdio: ['ignore', 'pipe', 'pipe']});
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    const status = await new Promise<number | null>(resolve => child.on('close', resolve));
    const report = JSON.parse(out);
    assert.equal(status, 6);
    assert.equal(report.summary, 'wrong_network');
    assert.equal(report.network.observed_chain_id, 5);
    assert.deepEqual(methods, ['eth_chainId']);
  } finally {
    server.close();
  }
});

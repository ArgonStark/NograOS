import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { httpsEndpoint, readEnsDiscovery, registrationKey, type EnsReader } from './ens-discovery.ts';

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
const reader = (over: Record<string, string | null | Error> = {}, addr: string | null | Error = account): EnsReader => ({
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
  const failing: EnsReader = {address: async () => { calls++; throw new Error('x'); }, text: async () => null};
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
  const slow: EnsReader = {address: () => { calls++; return new Promise(() => {}); }, text: async () => null};
  const report = await readEnsDiscovery({
    name: 'nograos.eth', reader: slow, deployment, timeoutMs: 5, maxAttempts: 2, retryDelayMs: 0,
  });
  assert.equal(calls, 2);
  assert.equal(report.address.state, 'unreadable');
});

test('a transient failure recovers on the next attempt', async () => {
  let calls = 0;
  const flaky: EnsReader = {address: async () => { if (++calls === 1) throw new Error('once'); return account; }, text: async () => null};
  const report = await run(flaky);
  assert.equal(report.address.state, 'present');
});

test('ENSIP-25 registration keys are built only from a valid registry and agent id', async () => {
  const registry = '0x00010000010114d8da6bf26964af9d7eed9e03e53415d37aa96045';
  assert.equal(registrationKey(registry, '42'), `agent-registration[${registry}][42]`);
  for (const [r, id] of [['not-hex', '1'], ['0x', '1'], [registry, ''], [registry, 'a[b'], [registry, 'a]'], [registry, 'x'.repeat(129)]]) {
    assert.equal(registrationKey(r, id), null, `${r} ${id}`);
  }
  const key = `agent-registration[${registry}][42]`;
  const report = await run(reader({[key]: '1'}), {expect: {registrations: [{registry, agentId: '42'}, {registry: 'bad', agentId: '1'}]}});
  assert.equal(report.registrations[0].state, 'present');
  assert.equal(report.registrations[0].key, key);
  assert.equal(report.registrations[1].state, 'inconsistent');
  assert.equal(report.summary, 'inconsistent');
});

test('names, attempts and timeouts are validated before any lookup', async () => {
  let calls = 0;
  const counting: EnsReader = {address: async () => { calls++; return null; }, text: async () => { calls++; return null; }};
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

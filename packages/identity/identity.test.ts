import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureName, fixtureProvider, fixtureRecords, fixtureResolver } from './fixture.ts';
import { resolveAgentIdentity } from './index.ts';

test('reads the ENSIP-26 records and returns the resolver and chain', async () => {
  assert.deepEqual(await resolveAgentIdentity(fixtureProvider(), fixtureName, 1), {
    name: fixtureName,
    chain_id: 1,
    resolver: fixtureResolver,
    agent_context: fixtureRecords['agent-context'],
    endpoint: fixtureRecords['agent-endpoint[a2a]'],
  });
});

test('reports an unresolved name', async () => {
  await assert.rejects(resolveAgentIdentity(fixtureProvider(), 'unknown.example.eth', 1), {
    code: 'missing_name',
  });
});

test('identifies each missing record', async () => {
  for (const key of Object.keys(fixtureRecords)) {
    const records: Record<string, string> = { ...fixtureRecords };
    delete records[key];
    await assert.rejects(resolveAgentIdentity(fixtureProvider(records), fixtureName, 1), {
      code: 'missing_record', message: `Missing ${key} for ${fixtureName}`,
    });
  }
});

test('preserves failures from resolver lookup and record lookup', async () => {
  const cause = new Error('RPC unavailable');
  for (const getResolver of [
    async () => { throw cause; },
    async () => ({ resolver: fixtureResolver, async getText() { throw cause; } }),
  ]) {
    await assert.rejects(resolveAgentIdentity({ getResolver }, fixtureName, 1), {
      code: 'rpc_failure', cause,
    });
  }
});

test('rejects malformed, non-HTTPS and credential-bearing endpoints', async () => {
  for (const endpoint of ['https://[broken', 'https:example.com', 'https:///example.com',
    'http://example.com', 'https://user:pass@example.com', 'https://example.com/in valid']) {
    const provider = fixtureProvider({ ...fixtureRecords, 'agent-endpoint[a2a]': endpoint });
    await assert.rejects(resolveAgentIdentity(provider, fixtureName, 1), { code: 'invalid_endpoint' });
  }
});

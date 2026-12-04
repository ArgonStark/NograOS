import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchBroker } from './search.ts';

const first = {
  uaid: 'uaid:aid:fixture-worker;uid=worker;registry=fixture;proto=a2a',
  profile: { display_name: 'Evidence worker' },
  registry: 'fixture',
  capabilities: ['document-extraction', 'document-extraction', null],
  protocols: ['a2a'],
  endpoints: {
    primary: 'https://worker.example.com/a2a',
    rest: 'https://user:secret@worker.example.com/api',
    api: 'javascript:example()',
  },
  metadata: { payments: { protocols: { x402: { priceUsdc: 0, paymentNetwork: 'base' } } } },
};
const second = { uaid: 'uaid:aid:fixture-other', metadata: { nativeNetwork: 'hedera:mainnet' }, verified: true };
const fixedRequest = 'https://hol.org/registry/api/v1/search?q=evidence+extraction&limit=5&includeAggregations=false';

test('returns a deduplicated, bounded shortlist and uses only the official anonymous GET', async () => {
  const calls: string[] = [];
  const result = await searchBroker('evidence extraction&limit=500', 2, async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.method, 'GET');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'manual');
    assert.equal(new Headers(init?.headers).get('authorization'), null);
    return Response.json({ total: 5, hits: [null, first, first, second, { uaid: 'uaid:aid:extra' }] });
  });
  assert.deepEqual(calls, ['https://hol.org/registry/api/v1/search?q=evidence+extraction%26limit%3D500&limit=2&includeAggregations=false']);
  assert.equal(result.returned, 2);
  assert.equal(result.broker_returned, 5);
  assert.deepEqual(result.shortlist[0], {
    uaid: first.uaid, name: 'Evidence worker', registry: 'fixture',
    capabilities: ['document-extraction'], protocols: ['a2a'],
    endpoints: [{ kind: 'primary', url: first.endpoints.primary }],
    payment: { price_usdc: { status: 'advertised', value: 0 }, network: { status: 'advertised', value: 'base' } },
  });
  assert.deepEqual(result.shortlist[1].payment, {
    price_usdc: { status: 'missing', value: null }, network: { status: 'missing', value: null },
  });
});

test('returns an empty shortlist for a valid empty broker page', async () => {
  const result = await searchBroker(undefined, undefined, async (url) => {
    assert.equal(String(url), fixedRequest);
    return Response.json({ total: 0, hits: [] });
  });
  assert.equal(result.returned, 0);
  assert.deepEqual(result.shortlist, []);
});

test('preserves an explicitly advertised x402 payment token for offline assessment', async () => {
  const hit = { ...first, metadata: { payments: { protocols: { x402: { paymentToken: 'USDC' } } } } };
  const result = await searchBroker(undefined, undefined, async () => Response.json({ total: 1, hits: [hit] }));
  assert.deepEqual(result.shortlist[0].payment.asset, { status: 'advertised', value: 'USDC' });
  assert.deepEqual(result.shortlist[0].payment.price_usdc, { status: 'missing', value: null });
});

test('rejects malformed JSON, envelope, or a wholly unusable nonempty page', async () => {
  for (const body of ['{', '{"hits":[]}', '{"hits":[{"uaid":"bad"}],"total":1}']) {
    await assert.rejects(searchBroker(undefined, undefined, async () => new Response(body)), { code: 'malformed_response' });
  }
});

test('rejects an oversized response body', async () => {
  await assert.rejects(searchBroker(undefined, undefined, async () => new Response(' '.repeat(2 * 1024 * 1024 + 1))), {
    code: 'malformed_response', message: /exceeded/,
  });
});

test('reports HTTP, redirect and transport failures without following other URLs', async () => {
  for (const status of [302, 401, 402, 429, 503]) {
    await assert.rejects(searchBroker(undefined, undefined, async (url) => {
      assert.equal(String(url), fixedRequest);
      return new Response(null, { status, headers: { Location: 'https://worker.example.com' } });
    }), { code: 'http_error', status });
  }
  await assert.rejects(searchBroker(undefined, undefined, async () => { throw new Error('offline'); }), { code: 'transport_error' });
});

test('rejects invalid input before calling fetch', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return new Response(); };
  await assert.rejects(searchBroker('  ', 1, fetchImpl), { code: 'invalid_query' });
  await assert.rejects(searchBroker('evidence extraction', 11, fetchImpl), { code: 'invalid_limit' });
  assert.equal(called, false);
});

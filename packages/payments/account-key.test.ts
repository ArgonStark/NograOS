import assert from 'node:assert/strict';
import { ECDH, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { createMainnetAccountKeyResolver } from './account-key.ts';

const id = '0.0.91';
const network = 'hedera:mainnet';
const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
const hex = Buffer.from(publicKey.x!, 'base64url').toString('hex');
const account = { account: id, deleted: false, key: { _type: 'ED25519', key: hex } };
const json = (body: string) => new Response(body, { headers: { 'content-type': 'application/json' } });

test('resolves a raw Ed25519 key through the fixed read-only mainnet endpoint without caching', async () => {
  const requests: Request[] = [];
  const resolver = createMainnetAccountKeyResolver(async request => {
    requests.push(request);
    return Response.json(account);
  });
  assert.deepEqual((await resolver(id, network))?.export({ format: 'jwk' }), publicKey);
  assert.deepEqual((await resolver(id, network))?.export({ format: 'jwk' }), publicKey);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, 'https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.91?transactions=false');
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'error');
    assert.equal(request.cache, 'no-store');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.headers.get('accept'), 'application/json');
  }
});

test('accepts a full compressed secp256k1 point only for a matching ECDSA Mirror key type', async () => {
  const expected = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(expected.x!, 'base64url'), Buffer.from(expected.y!, 'base64url')]);
  const compressed = ECDH.convertKey(raw, 'secp256k1', undefined, 'hex', 'compressed') as string;
  const resolve = (type: string, key: string) => createMainnetAccountKeyResolver(async () =>
    Response.json({ ...account, key: { _type: type, key } }))(id, network);
  assert.deepEqual((await resolve('ECDSA_SECP256K1', compressed))?.export({ format: 'jwk' }), expected);
  for (const bad of [compressed.slice(2), raw.toString('hex'), '02' + 'ff'.repeat(32), '04' + compressed.slice(2)]) {
    assert.equal(await resolve('ECDSA_SECP256K1', bad), null);
  }
  assert.equal(await resolve('ED25519', compressed), null);
});

test('rejects aliases, paths, noncanonical account IDs and non-mainnet before fetch', async () => {
  let fetches = 0;
  const resolver = createMainnetAccountKeyResolver(async () => {
    fetches++;
    return Response.json(account);
  });
  for (const invalid of ['0.0.091', '0.0.0', '0.0.-1', id + '\n', id + '?transactions=true',
    '0.0.9223372036854775808', '0x1234', '../../transactions', '001.0.4']) {
    assert.equal(await resolver(invalid, network), null, invalid);
  }
  assert.equal(await Reflect.apply(resolver, null, [id, 'hedera:testnet']), null);
  assert.equal(fetches, 0);
});

test('rejects absent, ambiguous, deleted, unsupported and malformed account keys', async () => {
  const bad = [
    null, [account], { accounts: [account] }, { ...account, account: '0.0.92' },
    { ...account, deleted: true }, { ...account, deleted: null }, { ...account, deleted: 'false' },
    { ...account, deleted: undefined }, { ...account, key: null }, { ...account, key: undefined },
    { ...account, key: [account.key] }, { ...account, key: { key: hex } },
    { ...account, key: { _type: 'ECDSA_SECP256K1', key: hex } },
    { ...account, key: { _type: 'ProtobufEncoded', key: hex } },
    { ...account, key: { ...account.key, additional_key: hex } },
    ...[hex.slice(2), hex + 'aa', hex + '\n', 'x'.repeat(64), 123].map(key => ({
      ...account, key: { _type: 'ED25519', key },
    })),
  ];
  for (const body of bad) {
    const resolver = createMainnetAccountKeyResolver(async () => Response.json(body));
    assert.equal(await resolver(id, network), null, JSON.stringify(body));
  }
  for (const body of [
    `{"account":"0.0.99",${JSON.stringify(account).slice(1)}`,
    `{"deleted":true,${JSON.stringify(account).slice(1)}`,
    `{"account":"${id}","deleted":false,"key":{"_type":"ProtobufEncoded","_type":"ED25519","key":"${hex}"}}`,
    `{"account":"${id}","deleted":false,"key":{"_type":"ED25519","key":"invalid","\\u006bey":"${hex}"}}`,
    '/* invalid JSON */' + JSON.stringify(account),
    '{"account":',
    JSON.stringify({ ...account, memo: 'x'.repeat(256 * 1024) }),
  ]) {
    const resolver = createMainnetAccountKeyResolver(async () => json(body));
    assert.equal(await resolver(id, network), null, body.slice(0, 100));
  }
});

test('HTTP errors, unexpected media type, redirects, and transport failures fail closed', async () => {
  for (const status of [301, 404, 429, 500, 503]) {
    const resolver = createMainnetAccountKeyResolver(async () => Response.json(account, { status }));
    assert.equal(await resolver(id, network), null, `HTTP ${status}`);
  }
  assert.equal(await createMainnetAccountKeyResolver(async () => new Response(JSON.stringify(account)))(id, network), null);
  assert.equal(await createMainnetAccountKeyResolver(async () => {
    throw new TypeError('network unavailable');
  })(id, network), null);
});

test('bounds both fetch and response-body stalls and aborts their request', async () => {
  // Keep the mock request alive until its timeout, as an in-flight fetch would.
  let pendingRequest: Request | undefined;
  const fetchStall = createMainnetAccountKeyResolver(request => {
    pendingRequest = request;
    return new Promise(() => {});
  }, 10);
  assert.equal(await fetchStall(id, network), null);
  assert.equal(pendingRequest?.signal.aborted, true);

  const bodyStall = createMainnetAccountKeyResolver(async request => {
    pendingRequest = request;
    return new Response(new ReadableStream({
      start(controller) {
        request.signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
      },
    }), { headers: { 'content-type': 'application/json' } });
  }, 10);
  assert.equal(await bodyStall(id, network), null);
  assert.equal(pendingRequest?.signal.aborted, true);
});

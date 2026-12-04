import assert from 'node:assert/strict';

if (process.argv.length !== 3) throw new Error('Usage: node check-agent-cards.mjs ORIGIN');
const origin = new URL(process.argv[2]).origin;
const canonical = new URL('/.well-known/agent-card.json', origin);
const legacy = new URL('/.well-known/agent.json', origin);

function get(url, headers = {}) {
  return fetch(url, { headers, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10_000) });
}

const [card, alias] = await Promise.all([get(canonical), get(legacy)]);
for (const response of [card, alias]) {
  assert.equal(response.status, 200, response.url);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json(?:;|$)/i);
}
const etag = card.headers.get('etag');
assert.ok(etag, 'Missing canonical ETag');
assert.equal(alias.headers.get('etag'), etag);
assert.equal(alias.headers.get('cache-control'), card.headers.get('cache-control'));
const [body, aliasBody] = await Promise.all([card.arrayBuffer(), alias.arrayBuffer()]);
assert.deepEqual(Buffer.from(aliasBody), Buffer.from(body));
const directory = JSON.parse(new TextDecoder().decode(body));
assert.ok(directory.supportedInterfaces.some(i => i.protocolBinding === 'JSONRPC' && i.protocolVersion === '1.0'));
const conditional = await get(legacy, { 'If-None-Match': etag });
assert.equal(conditional.status, 304);
assert.equal(conditional.headers.get('etag'), etag);
console.log('Both Agent Card URLs returned identical JSON and the legacy URL revalidated the canonical ETag.');

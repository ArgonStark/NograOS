import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Message, SendMessageRequest } from '@a2a-js/sdk';
import { ClientFactory } from '@a2a-js/sdk/client';

const origin = new URL(process.argv[2] ?? 'http://127.0.0.1:8767').origin;
const stagedPath = process.argv[3];
const catalogPath = stagedPath ?? new URL('../../contracts/services.json', import.meta.url);
const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
const client = await new ClientFactory().createFromUrl(origin);
const card = await client.getAgentCard();
assert.deepEqual(card.supportedInterfaces.map(({ url, protocolBinding, protocolVersion }) =>
  [url, protocolBinding, protocolVersion]), [[origin + '/a2a/v1', 'JSONRPC', '1.0']]);

assert.deepEqual(card.skills.map(skill => skill.id), ['list-available-services']);
assert.match(card.description, /unsigned x402 challenge when worker capacity is available/i);
assert.match(card.description, /purchases and payment signatures are disabled/i);
const reply = await client.sendMessage(SendMessageRequest.fromJSON({
  message: { role: 'ROLE_USER', messageId: randomUUID(), parts: [{ text: 'list available services' }] },
  configuration: { acceptedOutputModes: ['application/json'] },
}));
const message = Message.toJSON(reply);
assert.equal(message.role, 'ROLE_AGENT');
assert.equal(message.parts.length, 1);
const [part] = message.parts;
assert.equal(part.mediaType, 'application/json');
assert.deepEqual(part.data, catalog, stagedPath === undefined ? 'A2A catalog differs from the checked-in catalog' :
  'A2A catalog differs from the staged Mission Control catalog');
assert.equal(part.data.version, 1);
const { services } = part.data;
assert.deepEqual(services.map(service => service.id), ['evidence-extraction', 'csv-to-records', 'text-inference']);
const [extraction, csv, inference] = services;
const quoteTransport = {
  mode: 'quote-only', method: 'POST', url: 'https://nograos.com/api/quotes',
  authorization: 'per-order-bearer', bearer_encoding: '32 random bytes as 64 lowercase hex characters',
};
assert.deepEqual(extraction.public_quote, {
  ...quoteTransport,
  instructions: 'order-v1.md#public-price-quote',
  unsigned_challenge: {
    method: 'POST', url_template: 'https://nograos.com/api/orders/{order_id}/payment',
    requires_available_capacity: true, accepts_payment_signatures: false,
  },
}, 'Invalid evidence-extraction quote profile');
assert.equal(csv.public_quote, undefined);
assert.equal(inference.public_quote, undefined);
assert.equal(extraction.public_quote_v2, undefined);
assert.equal(csv.public_quote_v2, undefined);
if (inference.public_quote_v2 !== undefined) {
  assert.deepEqual(inference.public_quote_v2, {
    ...quoteTransport, order_version: 2,
    sample_order: 'examples/text-inference-quote.json', instructions: 'order-v1.md#text-inference-quotes',
  }, 'Invalid text-inference quote-only profile');
}
for (const service of services) {
  assert.equal(service.purchase_enabled, false, `${service.id} must disable purchase`);
  assert.equal(service.public_invoke_enabled, false, `${service.id} must disable public invocation`);
}

const unsupported = SendMessageRequest.fromJSON({
  message: { role: 'ROLE_USER', messageId: randomUUID(), parts: [{ text: 'buy csv-to-records' }] },
});
await assert.rejects(client.sendMessage(unsupported), { envelopeCode: -32004 });

const cardUrl = origin + '/.well-known/agent-card.json';
const response = await fetch(cardUrl);
assert.equal(response.status, 200);
assert.match(response.headers.get('cache-control') ?? '', /\bmax-age=60\b/);
const etag = response.headers.get('etag');
assert.ok(etag);
const revalidated = await fetch(cardUrl, { headers: { 'If-None-Match': etag } });
assert.equal(revalidated.status, 304);
for (const service of services) {
  console.log(service.id + ' purchase_enabled=' + service.purchase_enabled);
}

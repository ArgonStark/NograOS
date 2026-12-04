import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Message, SendMessageRequest } from '@a2a-js/sdk';
import { ClientFactory } from '@a2a-js/sdk/client';

const origin = new URL(process.argv[2] ?? 'http://127.0.0.1:8767').origin;
const client = await new ClientFactory().createFromUrl(origin);
const card = await client.getAgentCard();
assert.deepEqual(card.supportedInterfaces.map(({ url, protocolBinding, protocolVersion }) =>
  [url, protocolBinding, protocolVersion]), [[origin + '/a2a/v1', 'JSONRPC', '1.0']]);

assert.deepEqual(card.skills.map(skill => skill.id), ['list-available-services']);
assert.match(card.description, /unsigned x402 challenge when worker capacity is available/i);
assert.match(card.description, /purchases and payment signatures are disabled/i);
const catalog = JSON.parse(await readFile(new URL('../../contracts/services.json', import.meta.url), 'utf8'));
const reply = await client.sendMessage(SendMessageRequest.fromJSON({
  message: { role: 'ROLE_USER', messageId: randomUUID(), parts: [{ text: 'list available services' }] },
  configuration: { acceptedOutputModes: ['application/json'] },
}));
const message = Message.toJSON(reply);
assert.equal(message.role, 'ROLE_AGENT');
assert.equal(message.parts.length, 1);
const [part] = message.parts;
assert.equal(part.mediaType, 'application/json');
assert.deepEqual(part.data, catalog);
if (process.argv[3]) {
  const stagedCatalog = JSON.parse(await readFile(process.argv[3], 'utf8'));
  assert.deepEqual(part.data, stagedCatalog, 'A2A catalog differs from the staged Mission Control catalog');
}
assert.deepEqual(part.data.services.map(service => service.id), ['evidence-extraction', 'csv-to-records', 'text-inference']);
const [extraction, csv, inference] = part.data.services;
assert.equal(extraction.public_quote.mode, 'quote-only');
assert.equal(extraction.public_quote.url, 'https://nograos.com/api/quotes');
assert.equal(extraction.public_quote.authorization, 'per-order-bearer');
assert.equal(extraction.public_quote.unsigned_challenge.requires_available_capacity, true);
assert.equal(extraction.public_quote.unsigned_challenge.accepts_payment_signatures, false);
assert.equal(csv.public_quote, undefined);
assert.equal(inference.public_quote, undefined);
for (const service of part.data.services) {
  assert.equal(service.purchase_enabled, false);
  assert.equal(service.public_invoke_enabled, false);
  console.log(service.id + ' purchase_enabled=' + service.purchase_enabled);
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

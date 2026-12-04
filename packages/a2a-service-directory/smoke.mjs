import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Message, SendMessageRequest } from '@a2a-js/sdk';
import { ClientFactory } from '@a2a-js/sdk/client';

const origin = new URL(process.argv[2] ?? 'http://127.0.0.1:8767').origin;
const client = await new ClientFactory().createFromUrl(origin);
const card = await client.getAgentCard();
assert.deepEqual(card.supportedInterfaces.map(({ url, protocolBinding, protocolVersion }) =>
  [url, protocolBinding, protocolVersion]), [[origin + '/a2a/v1', 'JSONRPC', '1.0']]);

const reply = await client.sendMessage(SendMessageRequest.fromJSON({
  message: { role: 'ROLE_USER', messageId: randomUUID(), parts: [{ text: 'list available services' }] },
  configuration: { acceptedOutputModes: ['application/json'] },
}));
const message = Message.toJSON(reply);
assert.equal(message.role, 'ROLE_AGENT');
assert.equal(message.parts.length, 1);
const [part] = message.parts;
assert.equal(part.mediaType, 'application/json');
for (const service of part.data.services) {
  assert.equal(typeof service.purchase_enabled, 'boolean');
  console.log(service.id + ' purchase_enabled=' + service.purchase_enabled);
}

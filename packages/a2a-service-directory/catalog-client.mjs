import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Message, SendMessageRequest } from '@a2a-js/sdk';
import { ClientFactory } from '@a2a-js/sdk/client';
import inferencePilotPolicy from '../../contracts/text-inference-pilot.json' with { type: 'json' };

export const quoteTransport = Object.freeze({
  mode: 'quote-only', method: 'POST', url: 'https://nograos.com/api/quotes',
  authorization: 'per-order-bearer', bearer_encoding: '32 random bytes as 64 lowercase hex characters',
});

export const inferenceQuote = Object.freeze({
  ...quoteTransport, order_version: 2,
  sample_order: 'examples/text-inference-quote.json', instructions: 'order-v1.md#text-inference-quotes',
});
export const inferencePilotLimits = Object.freeze(inferencePilotPolicy);

export async function fetchDirectoryCatalog(origin, factory = new ClientFactory()) {
  const client = await factory.createFromUrl(origin);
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
  return { client, catalog: part.data };
}

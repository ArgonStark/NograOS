import { randomUUID } from 'node:crypto';
import { Message } from '@a2a-js/sdk';
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, ServerCallContext, validateVersion } from '@a2a-js/sdk/server';
import { A2A_ERROR_CODE as codes, JsonRpcContentTypeNotSupportedError, JsonRpcPushNotificationNotSupportedError,
  JsonRpcRequestMalformedError, JsonRpcUnsupportedOperationError, toJsonRpcError } from '@a2a-js/sdk/errors';

const offersCommand = 'list marketplace offers';
const buyerGuide = '/?view=market&catalog=buyers';
function marketplaceDirectory(origin) {
  return {
    version: 1,
    buyer_guide: origin + buyerGuide,
    offers: [
      {
        id: 'hosted-text-inference', network: 'hedera:mainnet', kind: 'text-inference',
        offer_url: origin + '/api/mainnet/inference/offer', availability: 'check_offer',
        openapi_url: origin + '/market/inference-openapi.json',
        buyer_guide_url: origin + '/market/inference-api.md',
      },
      {
        id: 'json-normalize', network: 'hedera:testnet', kind: 'json-normalize',
        offer_url: origin + '/api/testnet/json/offer', availability: 'check_offer',
      },
    ],
  };
}

const command = 'list available services';

export function agentCard(origin) {
  return {
    name: 'NograOS service directory',
    description: 'Discover local services and marketplace offer links for Hedera Mainnet and Testnet. The evidence-extraction pilot offers an unsigned x402 challenge when worker capacity is available. For that quote pilot, purchases and payment signatures are disabled. Check each separate marketplace offer for current availability and payment terms.',
    version: '1.2.0',
    supportedInterfaces: [{ url: origin + '/a2a/v1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['application/json'],
    skills: [{
      id: 'list-available-services', name: 'List available services',
      description: 'Return the local and quote-only catalog, or list the live Mainnet and Testnet offer endpoints and buyer guide. The directory does not place orders.',
      tags: ['catalog', 'discovery'], examples: [command, offersCommand],
    }],
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringList(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function checkMessage(params) {
  const { message, configuration } = params;
  if (!isObject(message) || typeof message.messageId !== 'string' || !message.messageId.trim()
      || !['ROLE_USER', 1].includes(message.role) || !Array.isArray(message.parts) || !message.parts.length) {
    throw new JsonRpcRequestMalformedError({ message: 'Expected a user message with messageId and parts.' });
  }
  for (const key of ['taskId', 'contextId']) {
    if (message[key] !== undefined && typeof message[key] !== 'string') {
      throw new JsonRpcRequestMalformedError({ message: key + ' must be a string.' });
    }
  }
  for (const key of ['referenceTaskIds', 'extensions']) {
    if (message[key] !== undefined && !stringList(message[key])) throw new JsonRpcRequestMalformedError();
  }
  if ([message.metadata, params.metadata].some(value => value !== undefined && !isObject(value))) {
    throw new JsonRpcRequestMalformedError({ message: 'Metadata must be an object.' });
  }
  if (configuration !== undefined && !isObject(configuration)) throw new JsonRpcRequestMalformedError();
  if (configuration?.taskPushNotificationConfig != null) throw new JsonRpcPushNotificationNotSupportedError();
  if (configuration?.returnImmediately !== undefined && typeof configuration.returnImmediately !== 'boolean') {
    throw new JsonRpcRequestMalformedError();
  }
  if (configuration?.historyLength !== undefined && (!Number.isSafeInteger(configuration.historyLength) || configuration.historyLength < 0)) {
    throw new JsonRpcRequestMalformedError();
  }
  const modes = configuration?.acceptedOutputModes;
  if (modes !== undefined && !stringList(modes)) {
    throw new JsonRpcRequestMalformedError({ message: 'acceptedOutputModes must be a list of media types.' });
  }
  if (modes?.length && !modes.some(mode => ['application/json', 'application/*', '*/*'].includes(mode))) {
    throw new JsonRpcContentTypeNotSupportedError({ message: 'The catalog uses application/json.' });
  }
  for (const part of message.parts) {
    if (!isObject(part) || ['text', 'data', 'url', 'raw'].filter(key => key in part).length !== 1) {
      throw new JsonRpcRequestMalformedError({ message: 'Each part must have exactly one content field.' });
    }
    if ((part.metadata !== undefined && !isObject(part.metadata))
        || [part.mediaType, part.filename].some(value => value !== undefined && typeof value !== 'string')) {
      throw new JsonRpcRequestMalformedError();
    }
    if (!('text' in part) || (part.mediaType && part.mediaType !== 'text/plain')) {
      throw new JsonRpcContentTypeNotSupportedError({ message: 'This skill takes a text/plain command.' });
    }
    if (typeof part.text !== 'string') throw new JsonRpcRequestMalformedError({ message: 'Expected a text string.' });
  }
  if (message.parts.length !== 1 || ![command, offersCommand].includes(message.parts[0].text.trim().toLowerCase())) {
    throw new JsonRpcUnsupportedOperationError({ message: 'Supported commands: ' + command + '; ' + offersCommand });
  }
}

export function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function directoryHandler(card, catalog) {
  const market = marketplaceDirectory(new URL(card.supportedInterfaces[0].url).origin);
  const executor = {
    async execute(context, bus) {
      const { parts } = Message.toJSON(context.userMessage);
      const requestText = parts[0].text.trim().toLowerCase();
      const reply = Message.fromJSON({
        messageId: randomUUID(), contextId: context.contextId, role: 'ROLE_AGENT',
        parts: [{ mediaType: 'application/json',
          data: requestText === offersCommand ? market : catalog }],
      });
      bus.publish(AgentEvent.message(reply));
    },
  };
  const transport = new JsonRpcTransportHandler(new DefaultRequestHandler(card, new InMemoryTaskStore(), executor));

  return async function dispatch(request, version) {
    if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string'
        || ('id' in request && !(request.id === null || typeof request.id === 'string' || Number.isSafeInteger(request.id)))) {
      return rpcError(null, codes.INVALID_REQUEST, 'Invalid JSON-RPC request.');
    }
    const { id, method, params } = request;
    try {
      const context = new ServerCallContext({ requestedVersion: version?.replace(/^(\d+\.\d+)\.\d+$/, '$1') });
      validateVersion(context.requestedVersion, card, 'JSONRPC');
      if (params !== undefined && !isObject(params)) throw new JsonRpcRequestMalformedError();
      if (params?.tenant !== undefined && params.tenant !== '') throw new JsonRpcRequestMalformedError({ message: 'This interface has no tenant.' });
      if (method === 'SendMessage') checkMessage(params ?? {});
      if (method === 'SendStreamingMessage' || method === 'SubscribeToTask') throw new JsonRpcUnsupportedOperationError();
      const reply = await transport.handle({ ...request, params: params ?? {} }, context);
      return id === undefined ? undefined : reply;
    } catch (error) {
      return id === undefined ? undefined : { jsonrpc: '2.0', id, error: toJsonRpcError(error) };
    }
  };
}

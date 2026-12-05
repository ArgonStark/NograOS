// Operator preflight for an independently staged web and A2A catalog pair.
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import { fetchDirectoryCatalog, inferencePilotLimits, inferenceQuote } from './catalog-client.mjs';

const ROOT = new URL('../../contracts/', import.meta.url);
const RESULT = 'text-inference-result-v2.schema.json';
const CONTRACT_PATHS = ['services.json', inferenceQuote.sample_order, RESULT];
const MAX_BYTES = 64 * 1024;
const SCOPE = 'loopback_profile_preflight';

class PreflightError extends Error {}

function loopbackOrigin(input) {
  const url = URL.canParse(input) && new URL(input);
  if (!url || url.origin !== input || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new PreflightError('invalid_loopback_origin');
  }
  return url.origin;
}

function boundFetch(routes) {
  return async (input, init) => {
    const request = new Request(input, { ...init, redirect: 'error', credentials: 'omit',
      signal: AbortSignal.any([AbortSignal.timeout(5_000), init?.signal, input?.signal].filter(Boolean)) });
    if (routes.get(request.url) !== request.method) throw new PreflightError('unexpected_route');
    const response = await fetch(request);
    if (response.status !== 200 || !response.body ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => {});
      throw new PreflightError('contract_read_failed');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BYTES) throw new PreflightError('contract_read_failed');
        chunks.push(value);
      }
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    // Both the staged web reader and SDK consume the same bounded JSON path.
    return new Response(Buffer.concat(chunks, size), { headers: { 'content-type': 'application/json' } });
  };
}

async function preflight(webOrigin, a2aOrigin, reference) {
  const web = loopbackOrigin(webOrigin);
  const a2a = loopbackOrigin(a2aOrigin);
  const urls = CONTRACT_PATHS.map(path => web + '/contracts/' + path);
  const get = boundFetch(new Map(urls.map(url => [url, 'GET'])));
  const [catalog, sample, schema] = await Promise.all(urls.map(async url => Buffer.from(await (await get(url)).arrayBuffer())));
  const [expected, checkedSample, checkedSchema] = await Promise.all([
    readFile(reference), readFile(new URL(inferenceQuote.sample_order, ROOT)), readFile(new URL(RESULT, ROOT)),
  ]);
  if (!catalog.equals(expected)) throw new PreflightError('web_catalog_mismatch');
  if (!sample.equals(checkedSample) || !schema.equals(checkedSchema)) throw new PreflightError('buyer_contract_mismatch');
  const parsed = JSON.parse(catalog);
  const rows = parsed.version === 1 && Array.isArray(parsed.services)
    ? parsed.services.filter(row => row?.id === 'text-inference') : [];
  const [service] = rows;
  if (rows.length !== 1 || service.status !== 'local' || !service.public_quote_v2) {
    throw new PreflightError('inference_profile_unavailable');
  }
  const form = JSON.parse(sample);
  const limits = service.inference_quote_limits;
  if (limits !== undefined && (!isDeepStrictEqual(limits, inferencePilotLimits) || form.model !== limits.model ||
      Buffer.byteLength(form.prompt) > limits.max_prompt_bytes || form.max_output_tokens > limits.max_output_tokens ||
      form.delivery_window_secs < limits.min_delivery_window_secs || form.delivery_window_secs > limits.max_delivery_window_secs ||
      BigInt(form.max_amount_atomic) < BigInt(limits.quote_amount_atomic))) {
    throw new PreflightError('inference_profile_invalid');
  }
  if (!isDeepStrictEqual(service.public_quote_v2, inferenceQuote) || service.purchase_enabled !== false ||
      service.public_invoke_enabled !== false || 'public_quote' in service || form.version !== 2 ||
      form.service_id !== service.id || service.input?.model !== form.model ||
      service.input?.max_output_tokens !== 'Integer from 1 to 256' ||
      !Number.isInteger(form.max_output_tokens) || form.max_output_tokens < 1 || form.max_output_tokens > 256) {
    throw new PreflightError('inference_profile_invalid');
  }
  const fetchImpl = boundFetch(new Map([[a2a + '/.well-known/agent-card.json', 'GET'], [a2a + '/a2a/v1', 'POST']]));
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl })],
    cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
  });
  const advertised = await fetchDirectoryCatalog(a2a, factory);
  if (!isDeepStrictEqual(advertised.catalog, parsed)) throw new PreflightError('a2a_catalog_mismatch');
  return {
    scope: SCOPE, status: 'profile_ready', catalog_sha256: createHash('sha256').update(catalog).digest('hex'),
    service_id: service.id, mode: inferenceQuote.mode, purchase_enabled: false, public_invoke_enabled: false,
    model: form.model, sample_max_output_tokens: form.max_output_tokens, max_output_tokens: limits?.max_output_tokens ?? 256,
    ...(limits && { limits }),
    quote_path: new URL(inferenceQuote.url).pathname, authorization: inferenceQuote.authorization,
    sample_order_path: '/contracts/' + inferenceQuote.sample_order, result_schema_path: '/contracts/' + RESULT,
    result_path_template: '/api/orders/{order_id}/result',
  };
}

if (process.argv.length !== 5) {
  console.error('Usage: node inference-preflight.mjs WEB_LOOPBACK A2A_LOOPBACK REVIEWED_CATALOG.json');
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(await preflight(...process.argv.slice(2))));
  } catch (error) {
    console.log(JSON.stringify({ scope: SCOPE, status: 'blocked',
      reason: error instanceof PreflightError ? error.message : 'profile_read_failed' }));
    process.exitCode = 1;
  }
}

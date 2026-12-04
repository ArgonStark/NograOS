export const defaultQuery = 'evidence extraction';
export const defaultLimit = 5;
export const maxLimit = 10;
const brokerSearch = 'https://hol.org/registry/api/v1/search';
const maxResponseBytes = 2 * 1024 * 1024;

export class DiscoveryError extends Error {
  readonly code: 'invalid_query' | 'invalid_limit' | 'transport_error' | 'http_error' | 'malformed_response';
  readonly status?: number;

  constructor(code: DiscoveryError['code'], message: string, status?: number) {
    super(message);
    this.name = 'DiscoveryError';
    this.code = code;
    this.status = status;
  }
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value.trim() || null;
}

function labels(value: unknown) {
  if (!Array.isArray(value)) return [];
  const result = new Set<string>();
  for (const item of value) {
    const text = boundedText(item, 100);
    if (text) result.add(text);
    if (result.size === 12) break;
  }
  return [...result];
}

export function advertisedEndpoint(value: unknown) {
  const endpoint = boundedText(value, 2048);
  if (!endpoint || /[\s\\]/u.test(endpoint) || !/^(?:https?|wss?|grpcs?):\/\/[^/]/i.test(endpoint)) return null;
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  return url?.hostname && !url.username && !url.password ? endpoint : null;
}

function advertised<T>(value: T | null) {
  return value === null ? { status: 'missing' as const, value: null } : { status: 'advertised' as const, value };
}

function shortlistHit(value: unknown) {
  const hit = object(value);
  const uaid = boundedText(hit?.uaid, 2048);
  if (!hit || !uaid || !/^uaid:[^\s]+$/u.test(uaid)) return null;

  const endpoints = object(hit.endpoints);
  const payments = object(object(hit.metadata)?.payments);
  const x402 = object(object(payments?.protocols)?.x402);
  const price = x402?.priceUsdc;
  const asset = boundedText(x402?.paymentToken, 100);
  return {
    uaid,
    name: boundedText(hit.name, 240) ?? boundedText(object(hit.profile)?.display_name, 240),
    registry: boundedText(hit.registry, 100),
    capabilities: labels(hit.capabilities),
    protocols: labels(hit.protocols),
    endpoints: ['primary', 'a2a', 'mcp', 'api', 'rest', 'websocket', 'grpc'].flatMap((kind) => {
      const url = advertisedEndpoint(endpoints?.[kind]);
      return url ? [{ kind, url }] : [];
    }),
    payment: {
      price_usdc: advertised(typeof price === 'number' && Number.isFinite(price) && price >= 0 ? price : null),
      network: advertised(boundedText(x402?.paymentNetwork, 100)),
      ...(asset === null ? {} : { asset: advertised(asset) }),
    },
  };
}

async function readJson(response: Response): Promise<unknown> {
  const stream = response.body?.getReader();
  if (!stream) throw new DiscoveryError('malformed_response', 'HOL search returned an empty body');

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) {
        await stream.cancel();
        throw new DiscoveryError('malformed_response', 'HOL search response exceeded 2 MiB');
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch (error) {
    if (error instanceof DiscoveryError) throw error;
    throw new DiscoveryError('malformed_response', 'Could not read HOL search JSON');
  } finally {
    stream.releaseLock();
  }
}

export async function searchBroker(query = defaultQuery, limit = defaultLimit, fetchImpl: typeof fetch = fetch) {
  const term = boundedText(query, 200);
  if (!term) throw new DiscoveryError('invalid_query', 'Query must be 1–200 characters with no control characters');
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new DiscoveryError('invalid_limit', `Limit must be an integer from 1 to ${maxLimit}`);
  }
  const url = new URL(brokerSearch);
  url.search = new URLSearchParams({ q: term, limit: String(limit), includeAggregations: 'false' }).toString();

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit',
      redirect: 'manual', signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new DiscoveryError('transport_error', 'Could not reach the HOL search endpoint');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new DiscoveryError('http_error', `HOL search returned HTTP ${response.status}`, response.status);
  }

  const payload = object(await readJson(response));
  const hits = payload?.hits;
  const total = payload?.total;
  if (!Array.isArray(hits) || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
    throw new DiscoveryError('malformed_response', 'HOL search response must contain hits and a nonnegative integer total');
  }
  const rows = new Map<string, NonNullable<ReturnType<typeof shortlistHit>>>();
  for (const raw of hits) {
    const row = shortlistHit(raw);
    if (row && !rows.has(row.uaid)) rows.set(row.uaid, row);
    if (rows.size === limit) break;
  }
  if (hits.length && !rows.size) throw new DiscoveryError('malformed_response', 'HOL returned no usable UAIDs in a nonempty page');

  return {
    query: term, request_url: url.href, broker_total: total, broker_returned: hits.length,
    returned: rows.size, shortlist: [...rows.values()],
  };
}

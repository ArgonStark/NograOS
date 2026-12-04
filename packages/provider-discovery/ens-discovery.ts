/**
 * Read-only ENS discovery of a NograOS provider name through an injected reader.
 *
 * Every record lands in exactly one state, so a missing record is never confused with a broken one:
 * - `present`      a value that passes its own check (and the expected value, when one is supplied)
 * - `absent`       the resolver answered with no value
 * - `inconsistent` a value exists but is malformed or disagrees with what we expect
 * - `unreadable`   the lookup failed or timed out after bounded retries; nothing is known
 */
export type RecordState = 'present' | 'absent' | 'inconsistent' | 'unreadable';

export interface EnsReader {
  address(name: string): Promise<string | null>;
  text(name: string, key: string): Promise<string | null>;
}

export interface EnsRecord { state: RecordState; value: string | null; reason?: string }

export interface EnsExpectation {
  /** Canonical URL the name's `agent-endpoint[a2a]` should point at. */
  a2a?: string;
  mcp?: string;
  web?: string;
  /** Account the name's ETH address record should name, lowercase compared. */
  address?: string;
  /** Registry/agent pairs whose `agent-registration[...]` attestations to read (ENSIP-25). */
  registrations?: Array<{ registry: string; agentId: string }>;
}

export interface EnsOptions {
  name: string;
  reader: EnsReader;
  expect?: EnsExpectation;
  /** Network and deployment the reader is bound to, copied into the report. */
  deployment: { chain: string; chain_id: number; resolver: string; source: string };
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const namePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+eth$/;
const registryPattern = /^0x[0-9a-fA-F]{2,128}$/;

export function httpsEndpoint(value: string): string | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search || !url.hostname) return null;
  return url.href;
}

const sameUrl = (a: string, b: string) => httpsEndpoint(a) !== null && httpsEndpoint(a) === httpsEndpoint(b);

export function registrationKey(registry: string, agentId: string): string | null {
  if (!registryPattern.test(registry) || agentId === '' || /[\[\]]/.test(agentId) || agentId.length > 128) return null;
  return `agent-registration[${registry}][${agentId}]`;
}

export async function readEnsDiscovery(options: EnsOptions) {
  const {
    name, reader, expect = {}, deployment, timeoutMs = 8000, maxAttempts = 3, retryDelayMs = 250,
    now = Date.now, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  } = options;
  if (!namePattern.test(name)) throw new RangeError('name must be a lowercase ASCII .eth name');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw new RangeError('maxAttempts must be 1-5');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new RangeError('timeoutMs must be 1-30000');
  const started = now();
  let lookups = 0;

  async function lookup(read: () => Promise<string | null>): Promise<{ ok: true; value: string | null } | { ok: false }> {
    for (let n = 1; n <= maxAttempts; n++) {
      lookups++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const value = await Promise.race([
          read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
        ]);
        return { ok: true, value: typeof value === 'string' && value !== '' ? value : null };
      } catch {
        if (n < maxAttempts) await sleep(retryDelayMs * 2 ** (n - 1));
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false };
  }

  const classify = (found: Awaited<ReturnType<typeof lookup>>, check: (value: string) => string | null): EnsRecord => {
    if (!found.ok) return { state: 'unreadable', value: null, reason: 'lookup failed after retries' };
    if (found.value === null) return { state: 'absent', value: null };
    const problem = check(found.value);
    return problem ? { state: 'inconsistent', value: found.value, reason: problem } : { state: 'present', value: found.value };
  };

  const endpoint = (expected?: string) => (value: string) => {
    if (httpsEndpoint(value) === null) return 'must be an https URL without credentials, query or fragment';
    if (expected !== undefined && !sameUrl(value, expected)) return 'differs from the endpoint this deployment serves';
    return null;
  };

  const address = classify(await lookup(() => reader.address(name)), value => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(value)) return 'not an EVM address';
    if (expect.address !== undefined && value.toLowerCase() !== expect.address.toLowerCase()) return 'differs from the expected account';
    return null;
  });
  const context = classify(await lookup(() => reader.text(name, 'agent-context')), () => null);
  const endpoints = {
    a2a: classify(await lookup(() => reader.text(name, 'agent-endpoint[a2a]')), endpoint(expect.a2a)),
    mcp: classify(await lookup(() => reader.text(name, 'agent-endpoint[mcp]')), endpoint(expect.mcp)),
    web: classify(await lookup(() => reader.text(name, 'agent-endpoint[web]')), endpoint(expect.web)),
  };
  const registrations: Array<EnsRecord & { key: string }> = [];
  for (const { registry, agentId } of expect.registrations ?? []) {
    const key = registrationKey(registry, agentId);
    if (key === null) { registrations.push({ key: `agent-registration[${registry}][${agentId}]`, state: 'inconsistent', value: null, reason: 'invalid registry or agent id' }); continue; }
    registrations.push({ key, ...classify(await lookup(() => reader.text(name, key)), () => null) });
  }

  const agentRecords = [context, ...Object.values(endpoints), ...registrations];
  const everything = [address, ...agentRecords];
  // `consistent` needs at least one agent record that is present; an address alone is not discoverable.
  const summary = everything.some(r => r.state === 'unreadable') ? 'partial'
    : everything.some(r => r.state === 'inconsistent') ? 'inconsistent'
    : agentRecords.some(r => r.state === 'present') ? 'consistent'
    : address.state === 'present' ? 'address_only' : 'no_records';
  return {
    name, checked_at: new Date(started).toISOString(), checked_at_unix_s: Math.floor(started / 1000),
    duration_ms: now() - started, lookups, deployment,
    summary, address, agent_context: context, endpoints, registrations,
    writes: { performed: false, note: 'read-only; registration and record writes are not part of this adapter' },
  };
}

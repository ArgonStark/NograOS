import { createHash } from 'node:crypto';
import { httpsEndpoint, readEnsDiscovery, type EnsReader, type EnsRecord } from './ens-discovery.ts';

/**
 * Public, reproducible proof of what Ethereum mainnet says about an ENS name at one fixed block,
 * kept apart from what an HTTP request observed off-chain.
 *
 * `onchain` is a function of (name, block) only. `offchain` records one HTTP observation with its own
 * time and hash. Replaying the same block must give the same `onchain`; the card may change.
 */
export const schema = 'nograos.ens-explorer-proof/v1';
export const defaultCardUrl = 'https://nograos.com/.well-known/agent-card.json';

export interface ExplorerSession {
  chain_id: number;
  block: { number: bigint; hash: string; timestamp: bigint };
  evidence: { universal_resolver: string; implementation: string; universal_resolver_version: string; managed_proxy?: string };
  readAddress(name: string): Promise<string | null>;
  getResolver(name: string): Promise<{ resolver: string; getText(key: string): Promise<string | null> } | null>;
  readCanonicalBlockHash(): Promise<string>;
}

export interface CardResponse { status: number; contentType: string | null; body: Uint8Array | null; error?: string }

export interface Registration { status: 'verified' | 'mismatch' | 'unknown'; registry: string; record_key: string; agent_id: string }

export interface ProofOptions {
  name: string;
  session: ExplorerSession;
  cardUrl?: string;
  fetchCard: (url: string) => Promise<CardResponse>;
  /** ENSIP-25 check against an independent registry and agent ID. Omit both to record `missing`. */
  agentId?: string;
  inspectRegistration?: (agentId: string) => Promise<Registration>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const hex32 = /^0x[0-9a-fA-F]{64}$/;
const utc = (seconds: bigint | number) => new Date(Number(seconds) * 1000).toISOString();

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const mediaType = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const isMediaTypeList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(m => typeof m === 'string' && mediaType.test(m));
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
/** Interface bindings and protocol versions this proof accepts for a complete A2A link (A2A v1.0). */
export const supportedBindings = ['JSONRPC', 'GRPC', 'HTTP+JSON'];
export const supportedProtocolVersions = ['1.0'];

/** Structure required by A2A v1.0 for an Agent Card. Types are checked as given, never coerced. Empty result means valid. */
export function agentCardProblems(card: any): string[] {
  const out: string[] = [];
  if (card === null || typeof card !== 'object' || Array.isArray(card)) return ['card is not a JSON object'];
  for (const field of ['name', 'description', 'version']) if (!isText(card[field])) out.push(`${field} must be a non-empty string`);
  if (!Array.isArray(card.supportedInterfaces) || card.supportedInterfaces.length === 0) out.push('supportedInterfaces must be a non-empty array');
  else card.supportedInterfaces.forEach((i: any, n: number) => {
    if (i === null || typeof i !== 'object' || Array.isArray(i)) { out.push(`supportedInterfaces[${n}] must be an object`); return; }
    if (typeof i.url !== 'string' || httpsEndpoint(i.url) === null) out.push(`supportedInterfaces[${n}].url must be an https URL string`);
    if (!supportedBindings.includes(i.protocolBinding)) out.push(`supportedInterfaces[${n}].protocolBinding must be one of ${supportedBindings.join(', ')}`);
    if (!supportedProtocolVersions.includes(i.protocolVersion)) out.push(`supportedInterfaces[${n}].protocolVersion must be one of ${supportedProtocolVersions.join(', ')}`);
  });
  if (card.capabilities === null || typeof card.capabilities !== 'object' || Array.isArray(card.capabilities)) out.push('capabilities must be an object');
  if (!isMediaTypeList(card.defaultInputModes)) out.push('defaultInputModes must be a non-empty list of media types (type/subtype)');
  if (!isMediaTypeList(card.defaultOutputModes)) out.push('defaultOutputModes must be a non-empty list of media types (type/subtype)');
  if (!Array.isArray(card.skills)) out.push('skills must be an array');
  else card.skills.forEach((s: any, n: number) => {
    for (const field of ['id', 'name', 'description']) if (!isText(s?.[field])) out.push(`skills[${n}].${field} must be a non-empty string`);
    if (!isTextList(s?.tags)) out.push(`skills[${n}].tags must be a list of strings`);
  });
  return out;
}

function summarizeCard(bytes: Uint8Array) {
  let card: any;
  try { card = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return { summary: null, problems: ['body is not UTF-8 JSON'] }; }
  const problems = agentCardProblems(card);
  if (problems.length > 0) return { summary: null, problems };
  return {
    problems,
    summary: {
      name: card.name as string,
      version: card.version as string,
      interfaces: (card.supportedInterfaces as any[]).map(i => httpsEndpoint(i.url) ?? i.url as string),
      skills: (card.skills as any[]).map(s => s.id as string),
    },
  };
}

export async function buildExplorerProof(options: ProofOptions) {
  const { name, session, cardUrl = defaultCardUrl, fetchCard, agentId, now = Date.now } = options;
  const normalizedCard = httpsEndpoint(cardUrl);
  if (normalizedCard === null) throw new RangeError('card URL must be https without credentials, query or fragment');
  const hash = session.block.hash;
  if (!hex32.test(hash)) throw new RangeError('block hash must be 32 bytes');

  // Records go through the same verifier as `ens-report` (states, bounded retries), pinned to the block.
  const reader: EnsReader = {
    chainId: async () => session.chain_id,
    address: name => session.readAddress(name),
    text: async (n, key) => (await session.getResolver(n))?.getText(key) ?? null,
  };
  const deployment = {
    chain: 'mainnet', chain_id: 1, resolver: session.evidence.universal_resolver,
    source: `Universal Resolver ${session.evidence.universal_resolver_version} at block ${session.block.number}`,
  };
  const discovery = await readEnsDiscovery({ name, reader, deployment, sleep: options.sleep });

  let resolver: string | null = null;
  let resolverState: 'present' | 'absent' | 'unreadable' = 'absent';
  try {
    resolver = (await session.getResolver(name))?.resolver ?? null;
    resolverState = resolver ? 'present' : 'absent';
  } catch { resolverState = 'unreadable'; }

  let registration: { state: 'verified' | 'mismatch' | 'unknown' | 'missing'; registry: string | null; record_key: string | null; agent_id: string | null; reason?: string };
  if (agentId === undefined || options.inspectRegistration === undefined) {
    registration = { state: 'missing', registry: null, record_key: null, agent_id: null, reason: 'no independent registry and agent ID supplied' };
  } else {
    try {
      const r = await options.inspectRegistration(agentId);
      registration = { state: r.status, registry: r.registry, record_key: r.record_key, agent_id: r.agent_id };
    } catch {
      registration = { state: 'unknown', registry: null, record_key: null, agent_id: agentId, reason: 'registration evidence unavailable' };
    }
  }

  // The off-chain observation is separate: its own URL, time, status and hash.
  const fetchedAt = now();
  let http: CardResponse;
  try { http = await fetchCard(normalizedCard); } catch { http = { status: 0, contentType: null, body: null, error: 'request failed' }; }
  const checked = http.status === 200 && http.body ? summarizeCard(http.body) : null;
  const summary = checked?.summary ?? null;
  const sha256 = http.body ? createHash('sha256').update(http.body).digest('hex') : null;
  const card = {
    url: normalizedCard, fetched_at: new Date(fetchedAt).toISOString(), fetched_at_unix_s: Math.floor(fetchedAt / 1000),
    http_status: http.status, content_type: http.contentType, bytes: http.body?.length ?? null, sha256,
    state: summary ? 'present' : http.status === 200 ? 'invalid' : 'unavailable', summary,
    validation_errors: checked?.problems ?? [] as string[],
  } as const;

  // ENS endpoint against the card: the record must be the card URL itself or one of its declared interfaces.
  const a2a: EnsRecord = discovery.endpoints.a2a;
  let endpointMatch: { state: string; matched?: string };
  if (a2a.state === 'unreadable') endpointMatch = { state: 'unknown' };
  else if (a2a.state !== 'present') endpointMatch = { state: 'no_record' };
  else if (card.state !== 'present') endpointMatch = { state: 'card_' + card.state };
  else if (httpsEndpoint(a2a.value!) === normalizedCard) endpointMatch = { state: 'matches_card_url', matched: normalizedCard };
  else {
    const hit = card.summary!.interfaces.find(url => httpsEndpoint(url) === httpsEndpoint(a2a.value!));
    endpointMatch = hit ? { state: 'matches_interface', matched: hit } : { state: 'mismatch' };
  }

  // Chain integrity: the pinned block must still be the canonical block after every read.
  let blockStill = false;
  try { blockStill = (await session.readCanonicalBlockHash()).toLowerCase() === hash.toLowerCase(); } catch { /* unknown */ }

  const missing = new Set<string>();
  if (resolverState !== 'present') missing.add('resolver');
  if (discovery.address.state !== 'present') missing.add('address');
  if (discovery.agent_context.state !== 'present') missing.add('agent-context');
  for (const [protocol, record] of Object.entries(discovery.endpoints)) if (record.state !== 'present') missing.add(`agent-endpoint[${protocol}]`);
  if (registration.state !== 'verified') missing.add('ensip-25');
  if (card.state !== 'present') missing.add('agent_card');
  if (!['matches_card_url', 'matches_interface'].includes(endpointMatch.state)) missing.add('endpoint_card_match');

  const unreadable = [discovery.address, discovery.agent_context, ...Object.values(discovery.endpoints)].some(r => r.state === 'unreadable')
    || resolverState === 'unreadable';
  const conflict = endpointMatch.state === 'mismatch' || registration.state === 'mismatch' ||
    [discovery.address, discovery.agent_context, ...Object.values(discovery.endpoints)].some(r => r.state === 'inconsistent');
  const coreMissing = ['resolver', 'address', 'agent-endpoint[a2a]', 'endpoint_card_match'].some(f => missing.has(f));
  const status = !blockStill || unreadable ? 'unknown' : conflict ? 'conflict' : coreMissing ? 'incomplete' : 'complete';

  return {
    schema, name, status,
    onchain: {
      chain: { network: 'ethereum-mainnet', chain_id: session.chain_id },
      block: { number: session.block.number.toString(), hash, timestamp_unix_s: Number(session.block.timestamp), timestamp_utc: utc(session.block.timestamp), still_canonical: blockStill },
      resolver: { address: resolver, state: resolverState, universal_resolver: session.evidence.universal_resolver,
        universal_resolver_version: session.evidence.universal_resolver_version, implementation: session.evidence.implementation,
        managed_proxy: session.evidence.managed_proxy ?? null },
      address: discovery.address,
      agent_context: discovery.agent_context,
      endpoints: discovery.endpoints,
      ensip25: registration,
    },
    offchain: { agent_card: card, endpoint_card_match: endpointMatch },
    missing_fields: [...missing].sort(),
    replay: { block_number: session.block.number.toString(),
      note: 'Re-reading the same block must give the same onchain section; offchain is one dated HTTP observation.' },
    budget: { spent_tinybar: '0', writes: false },
  };
}

export type ExplorerProof = Awaited<ReturnType<typeof buildExplorerProof>>;

/** Compare the chain-derived sections of two proofs. Returns the list of differing fields. */
export function replayDifferences(saved: ExplorerProof, again: ExplorerProof): string[] {
  const out: string[] = [];
  // A replay may only claim a match between two proofs whose block was still canonical after all reads.
  if (saved.onchain.block.still_canonical !== true || saved.status === 'unknown') out.push('saved.proof_not_canonical');
  if (again.onchain.block.still_canonical !== true || again.status === 'unknown') out.push('replay.proof_unknown');
  const same = (path: string, a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) out.push(path); };
  same('onchain.block.number', saved.onchain.block.number, again.onchain.block.number);
  same('onchain.block.hash', saved.onchain.block.hash, again.onchain.block.hash);
  same('onchain.block.timestamp_unix_s', saved.onchain.block.timestamp_unix_s, again.onchain.block.timestamp_unix_s);
  same('onchain.resolver', saved.onchain.resolver, again.onchain.resolver);
  same('onchain.address', saved.onchain.address, again.onchain.address);
  same('onchain.agent_context', saved.onchain.agent_context, again.onchain.agent_context);
  same('onchain.endpoints', saved.onchain.endpoints, again.onchain.endpoints);
  same('onchain.ensip25', saved.onchain.ensip25, again.onchain.ensip25);
  return out;
}

import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { getAddress, isAddress, zeroAddress } from 'viem';
import { namehash, normalize } from 'viem/ens';
import { connectMainnetEns } from './mainnet.ts';
import { inspectDelegation, preflightInput } from './preflight.ts';
import { inspectRegistration } from './registration.ts';

type Preflight = Awaited<ReturnType<typeof inspectDelegation>>;
type Registration = Awaited<ReturnType<typeof inspectRegistration>>;
type Session = Awaited<ReturnType<typeof connectMainnetEns>>;

export const endpointKey = 'agent-endpoint[a2a]';
const hash32 = /^0x[0-9a-f]{64}$/i;
const blockNumber = /^[1-9][0-9]{0,18}$/;
const validHash = (hash: string | null) => !!hash && hash32.test(hash) && !/^0x0{64}$/.test(hash);

/** Confirmed ENSIP-26 text readback at a pinned mainnet block. */
export type EndpointReadback = {
  name: string; node: string; key: string; value: string | null; chain_id: number; block: string; block_hash: string | null;
};
/** Staging shape for submitted receipt metadata. This is not a chain observation. */
export type RevokeReceipt = {
  chain_id: number; tx_hash: string; block_hash: string; block_number: string; status: string;
  from: string; to: string; logs: readonly { address: string; topics: readonly string[] }[];
  canonical_block_hash: string | null;
};
export type FleetScenario = {
  name: string; owner: string; service: string; resolver: string;
  grant: Preflight; revoke: Preflight;
  registration: Registration | null;
  readback: EndpointReadback | null;
  revokeReceipt: RevokeReceipt | null;
  resolverNames: readonly string[] | null;
  modeledWriteAfterRevoke: boolean | null;
};

const address = (value: string | null) => typeof value === 'string' && isAddress(value) && getAddress(value) !== zeroAddress;
const same = (a: string | null, b: string) => address(a) && address(b) && a?.toLowerCase() === b.toLowerCase();

function normalizedName(value: string) {
  try { return normalize(value); } catch { return ''; }
}

function sameBlock(a: { block: string; block_hash: string | null }, b: typeof a) {
  return validHash(a.block_hash) && validHash(b.block_hash)
    && a.block === b.block && a.block_hash?.toLowerCase() === b.block_hash?.toLowerCase();
}

function endpointUrl(value: string | null) {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* Invalid ENS records are evidence of absence. */ }
  return null;
}

function checkPreflight(p: Preflight, phase: 'after-grant' | 'after-revoke', s: FleetScenario, name: string, fail: (c: string) => void) {
  if (p.evidence.chain_id !== 1) fail(`wrong-chain:${phase}`);
  if (!validHash(p.evidence.block_hash) || !blockNumber.test(p.evidence.block)) fail(`rpc-reorg-or-unpinned:${phase}`);
  if (p.evidence.universal_resolver_version !== 'v2') fail(`wrong-deployment:${phase}`);
  if (p.subname !== name) fail(`wrong-node:${phase}`);
  if (!same(p.assignment.expected, s.resolver) || !same(p.assignment.actual, s.resolver)) fail(`resolver-pin:${phase}`);
  if (!same(p.service, s.service)) fail(`wrong-service:${phase}`);
  if (p.expected_state !== phase) fail(`wrong-phase:${phase}`);
  if (phase === 'after-revoke' && p.roles.endpoint.actual !== null && p.roles.endpoint.actual !== '0x0') {
    fail('readback-permission-after-revoke');
  } else if (p.status !== 'verified') fail(`${phase === 'after-grant' ? 'grant' : 'revoke'}-not-verified:${p.assignment.status}`);
}

function checkReceipt(r: RevokeReceipt, s: FleetScenario, fail: (c: string) => void) {
  if (r.chain_id !== 1) fail('wrong-chain:receipt');
  if (!validHash(r.tx_hash) || !validHash(r.block_hash) || !blockNumber.test(r.block_number)) fail('invalid-receipt:format');
  if (r.status !== 'success') fail('invalid-receipt:status');
  if (!same(r.to, s.resolver)) fail('invalid-receipt:target');
  if (!same(r.from, s.owner)) fail('wrong-owner');
  if (!Array.isArray(r.logs) || !r.logs.some((log) => log && same(log.address, s.resolver))) fail('invalid-receipt:no-resolver-log');
  if (!validHash(r.canonical_block_hash) || r.canonical_block_hash?.toLowerCase() !== r.block_hash.toLowerCase()) fail('rpc-reorg:receipt');
  else if ([r.block_number, s.grant.evidence.block, s.revoke.evidence.block].every((n) => blockNumber.test(n))) {
    const n = BigInt(r.block_number);
    if (n <= BigInt(s.grant.evidence.block) || n > BigInt(s.revoke.evidence.block)) fail('invalid-receipt:ordering');
  }
}

export function assembleFleetProof(s: FleetScenario) {
  const failures: string[] = [];
  const missing: string[] = [];
  const fail = (c: string) => { if (!failures.includes(c)) failures.push(c); };
  const name = normalizedName(s.name);
  if (!name.endsWith('.eth') || name.split('.').length < 3) fail('invalid-subname');
  for (const a of [s.owner, s.service, s.resolver]) if (!address(a)) fail('invalid-address');
  if (failures.length) return { scope: 'read_only_preflight', status: 'rejected' as const, failures, missing, explorer: null };
  const node = namehash(name);
  if (same(s.owner, s.service)) fail('owner-is-service');

  checkPreflight(s.grant, 'after-grant', s, name, fail);
  checkPreflight(s.revoke, 'after-revoke', s, name, fail);
  if ([s.grant.evidence.block, s.revoke.evidence.block].every((n) => blockNumber.test(n))
      && BigInt(s.grant.evidence.block) >= BigInt(s.revoke.evidence.block)) fail('phase-ordering');
  if (s.modeledWriteAfterRevoke === true) fail('modeled-permission-after-revoke');
  if (s.modeledWriteAfterRevoke === null) missing.push('modeled post-revoke permission check');

  missing.push('independently verified dedicated resolver scope');
  if (s.resolverNames && (s.resolverNames.length !== 1 || normalizedName(s.resolverNames[0]) !== name)) fail('shared-resolver-scope');

  const reg = s.registration;
  if (!reg) missing.push('ERC-8004/ENSIP-25 registration evidence');
  else {
    if (reg.evidence.chain_id !== 1) fail('wrong-chain:registration');
    if (reg.ens_name !== name) fail('wrong-node:registration');
    if (!sameBlock(reg.evidence, s.revoke.evidence)) fail('wrong-block:registration');
    if (reg.status !== 'verified') fail(`erc8004-unproven:${reg.registry_name_claim}/${reg.ens_attestation}`);
  }

  const rb = s.readback;
  let endpointStatus = 'missing';
  let endpoint: string | null = null;
  if (!rb) missing.push('ENSIP-26 endpoint readback');
  else {
    if (rb.chain_id !== 1) fail('wrong-chain:readback');
    if (rb.node !== node || rb.name !== name) fail('wrong-node:readback');
    if (rb.key !== endpointKey) fail('wrong-key:readback');
    const pinned = sameBlock(rb, s.revoke.evidence);
    if (!pinned) fail('wrong-block:readback');
    endpoint = pinned ? endpointUrl(rb.value) : null;
    endpointStatus = endpoint ? 'reported' : pinned ? 'absent' : 'unknown';
    if (endpointStatus === 'absent') fail('endpoint-absent');
  }

  const r = s.revokeReceipt;
  missing.push('canonical revocation transaction with decoded scoped role evidence and verified owner');
  if (r) checkReceipt(r, s, fail);

  const status = failures.length ? 'rejected' as const : 'incomplete' as const;
  return {
    scope: 'read_only_preflight', status, failures, missing,
    limitations: [
      'Submitted transaction metadata and name lists cannot certify revocation or resolver exclusivity.',
    ],
    explorer: {
      ens_name: name, node, chain_id: 1,
      resolver: getAddress(s.resolver), owner: getAddress(s.owner), service: getAddress(s.service),
      identity_status: reg?.status === 'verified' ? 'reported' : reg?.status ?? 'missing',
      ens_attestation: reg?.ens_attestation ?? 'missing',
      erc8004_agent_id: reg?.agent_id ?? null,
      endpoint_status: endpointStatus,
      endpoint,
      grant: { status: s.grant.status, block: s.grant.evidence.block, block_hash: s.grant.evidence.block_hash },
      revoke: { status: s.revoke.status, block: s.revoke.evidence.block, block_hash: s.revoke.evidence.block_hash },
      tx_links: {},
      a2a_reachability: 'not_checked',
      reachability_note: 'Public HOL/A2A reachability is a separate liveness check; it is not ENS attestation.',
    },
  };
}

/** Reads the ENSIP-26 endpoint at the session's pinned block and rechecks the canonical hash. */
export async function readEndpoint(session: Pick<Session, 'provider' | 'initialBlockHash' | 'readCanonicalBlockHash' | 'evidence'>, name: string): Promise<EndpointReadback> {
  const n = normalize(name);
  let value: string | null = null;
  let blockHash = session.initialBlockHash;
  try {
    const res = await session.provider.getResolver(n, 1);
    value = res ? await res.getText(endpointKey) : null;
    if (!blockHash || await session.readCanonicalBlockHash() !== blockHash) {
      blockHash = null;
      value = null;
    }
  } catch { blockHash = null; value = null; }
  return { name: n, node: namehash(n), key: endpointKey, value, chain_id: session.evidence.chain_id, block: session.evidence.block, block_hash: blockHash };
}

export async function main(args: string[], env = process.env) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    resolver: { type: 'string' }, service: { type: 'string' }, owner: { type: 'string' },
    'agent-id': { type: 'string' }, 'grant-block': { type: 'string' }, 'revoke-block': { type: 'string' },
  } });
  const name = normalizedName(positionals[0] ?? env.ENS_NAME ?? '');
  const { resolver, service, owner, 'agent-id': agentId, 'grant-block': grantBlock, 'revoke-block': revokeBlock } = values;
  if (positionals.length > 1 || !name.endsWith('.eth') || name.split('.').length < 3
    || !resolver || !address(resolver) || !service || !address(service) || !owner || !address(owner)
    || same(owner, service)
    || !grantBlock || !blockNumber.test(grantBlock) || !revokeBlock || !blockNumber.test(revokeBlock)
    || BigInt(grantBlock) >= BigInt(revokeBlock) || !env.ENS_RPC_URL) {
    console.error('Usage: ENS_RPC_URL=... fleet-proof --resolver A --service A --owner A --grant-block N --revoke-block N [--agent-id ID] name');
    return 2;
  }
  const g = await connectMainnetEns(env.ENS_RPC_URL, BigInt(grantBlock), true);
  const v = await connectMainnetEns(env.ENS_RPC_URL, BigInt(revokeBlock), true);
  const report = assembleFleetProof({
    name, owner, service, resolver,
    grant: await inspectDelegation(g, preflightInput(name, resolver, service, 'after-grant')),
    revoke: await inspectDelegation(v, preflightInput(name, resolver, service, 'after-revoke')),
    registration: agentId ? await inspectRegistration(v, { name, id: agentId }).catch(() => null) : null,
    readback: await readEndpoint(v, name),
    revokeReceipt: null,
    resolverNames: null,
    modeledWriteAfterRevoke: null,
  });
  console.log(JSON.stringify(report, null, 2));
  return report.status === 'rejected' ? 1 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => {
    console.error('Could not inspect fleet evidence. Check the arguments and RPC connection.');
    process.exitCode = 2;
  });
}

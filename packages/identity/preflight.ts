import { getAddress, isAddress, keccak256, toHex, zeroAddress, type Address } from 'viem';
import { normalize } from 'viem/ens';
import { connectMainnetEns } from './mainnet.ts';

const expectedStates = ['before-grant', 'after-grant', 'after-revoke'] as const;
type MainnetSession = Awaited<ReturnType<typeof connectMainnetEns>>;
type AssignmentStatus = 'match' | 'wrong-resolver' | 'inherited' | 'missing' | 'unreadable';

const endpointResource = BigInt(keccak256(toHex('agent-endpoint[a2a]')));
const contextResource = BigInt(keccak256(toHex('agent-context')));
const textRole = 1n << 4n;
const exclusivity = 'Independent operator check required: verify the proxy serves only this subname.';

export function preflightInput(name: string, resolver: string, service: string, state: string) {
  const subname = normalize(name);
  if (!subname.includes('.')) throw new Error('Provide a full ENS subname');
  if (!isAddress(resolver) || getAddress(resolver) === zeroAddress) throw new Error('Provide a valid nonzero resolver proxy address');
  if (!isAddress(service) || getAddress(service) === zeroAddress) throw new Error('Provide a valid nonzero service address');
  const expectedState = expectedStates.find((option) => option === state);
  if (!expectedState) throw new Error('Expected state must be before-grant, after-grant, or after-revoke');
  return { subname, resolver: getAddress(resolver), service: getAddress(service), expectedState };
}

function roleCheck(expected: bigint, actual: bigint | null) {
  return {
    expected: toHex(expected),
    actual: actual === null ? null : toHex(actual),
    matches: actual === null ? null : actual === expected,
  };
}

export async function inspectDelegation(session: MainnetSession, input: ReturnType<typeof preflightInput>) {
  const initialHash = await session.readCanonicalBlockHash().catch(() => null);
  let assigned: Address | null = null;
  let assignment: AssignmentStatus = 'unreadable';
  if (initialHash) {
    try {
      const observed = await session.readAssignment(input.subname);
      assigned = observed?.resolver ?? null;
      if (!observed) assignment = 'missing';
      else if (getAddress(observed.resolver) !== input.resolver) assignment = 'wrong-resolver';
      else assignment = observed.inherited ? 'inherited' : 'match';
    } catch {
      // Transport errors can disclose the configured RPC URL.
    }
  }

  let endpoint: bigint | null = null;
  let context: bigint | null = null;
  let root: bigint | null = null;
  if (assignment === 'match') {
    const reads = await Promise.allSettled([endpointResource, contextResource, 0n].map(
      (resource) => session.readRoleBitmap(input.resolver, resource, input.service),
    ));
    [endpoint, context, root] = reads.map((read) => read.status === 'fulfilled' ? read.value : null);
  }

  const finalHash = initialHash ? await session.readCanonicalBlockHash().catch(() => null) : null;
  const blockHash = initialHash === finalHash ? initialHash : null;
  if (!blockHash) {
    assigned = null;
    assignment = 'unreadable';
    endpoint = context = root = null;
  }

  // EAC effective resource permissions include the roles at ROOT_RESOURCE.
  const effective = (scoped: bigint | null) => root === null || scoped === null ? null : scoped | root;
  const expectedEndpoint = input.expectedState === 'after-grant' ? textRole : 0n;
  const roles = {
    endpoint: roleCheck(expectedEndpoint, effective(endpoint)),
    context: roleCheck(0n, effective(context)),
    root: roleCheck(0n, root),
  };
  let status: 'verified' | 'mismatch' | 'unknown' = 'unknown';
  if (assignment !== 'match' && assignment !== 'unreadable') status = 'mismatch';
  if (Object.values(roles).some(({ matches }) => matches === false)) status = 'mismatch';
  if (assignment === 'match' && Object.values(roles).every(({ matches }) => matches === true)) status = 'verified';

  return {
    status,
    subname: input.subname,
    service: input.service,
    expected_state: input.expectedState,
    assignment: { status: assignment, expected: input.resolver, actual: assigned },
    roles,
    evidence: { ...session.evidence, block_hash: blockHash },
    ...(!blockHash && {
      reason: initialHash && finalHash ? 'Canonical block hash changed during preflight.'
        : 'Could not verify the canonical block hash for the selected height.',
    }),
    exclusivity,
  };
}

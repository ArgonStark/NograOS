import { normalize } from 'viem/ens';
import type { connectMainnetEns } from './mainnet.ts';

// Ethereum mainnet Identity Registry in the ENSIP-25 reference example.
export const registry = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';
type Session = Pick<Awaited<ReturnType<typeof connectMainnetEns>>,
  'provider' | 'initialBlockHash' | 'readCanonicalBlockHash' | 'readAgentURI' | 'evidence'>;

export function registrationInput(name: string, id: string) {
  if (!name || !/^(?:0|[1-9][0-9]{0,77})$/.test(id) || BigInt(id) >= (1n << 256n)) {
    throw new Error('Expected an ENS name and a canonical ERC-8004 uint256 agent ID.');
  }
  // ERC-7930 v1, EIP-155, one chain-reference byte (chain 1), 20 address bytes.
  const key = `agent-registration[0x00010000010114${registry.slice(2).toLowerCase()}][${id}]`;
  return { name: normalize(name), id, key };
}

function claimedName(uri: string, expected: string) {
  if (!uri) return 'absent';
  const prefix = 'data:application/json;base64,';
  if (!uri.startsWith(prefix)) return 'unsupported_uri';
  const data = uri.slice(prefix.length);
  if (!data || data.length > 131072) return 'unknown';
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) return 'unknown';
  const card = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (card?.type !== 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1' || !Array.isArray(card.services)) return 'unknown';
  const names = card.services.filter((s: {name?: string} | null) => s?.name === 'ENS');
  return names.some((s: {endpoint: string}) => normalize(s.endpoint) === expected) ? 'matches' : 'absent';
}

export async function inspectRegistration(session: Session, target: { name: string; id: string }) {
  const input = registrationInput(target.name, target.id);
  const blockHash = session.initialBlockHash;
  if (!blockHash || session.evidence.chain_id !== 1) throw new Error('A pinned Ethereum mainnet block is required.');
  const [claim, attestation] = await Promise.all([
    session.readAgentURI(registry, BigInt(input.id)).then(uri => claimedName(uri, input.name)).catch(() => 'unknown'),
    (async () => {
      const records = await session.provider.getResolver(input.name, 1);
      const value = records && await records.getText(input.key);
      return value ? 'present' : 'absent';
    })().catch(() => 'unknown'),
  ]);
  if (await session.readCanonicalBlockHash() !== blockHash) throw new Error('The selected block changed.');
  const status = claim === 'matches' && attestation === 'present' ? 'verified'
    : claim === 'absent' || attestation === 'absent' ? 'mismatch' : 'unknown';
  return { status, ens_name: input.name, agent_id: input.id, registry, record_key: input.key,
    registry_name_claim: claim, ens_attestation: attestation, evidence: { ...session.evidence, block_hash: blockHash } };
}

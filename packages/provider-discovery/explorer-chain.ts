import { createPublicClient, http } from 'viem';
import { mainnet } from 'viem/chains';
import { connectMainnetEns } from '../identity/mainnet.ts';
import { inspectRegistration, registrationInput } from '../identity/registration.ts';
import type { CardResponse, ExplorerSession, Registration } from './explorer-proof.ts';

/**
 * Live Ethereum mainnet session pinned to one block. Reuses packages/identity for the chain ID check,
 * block pinning, Universal Resolver evidence and the ENSIP-25 registration verifier; only the address
 * record and the block timestamp are read here, at the same block, with CCIP-Read off.
 */
export async function connectExplorerSession(rpcUrl: string, requestedBlock?: bigint) {
  const identity = await connectMainnetEns(rpcUrl, requestedBlock, true);
  const blockNumber = BigInt(identity.evidence.block);
  const client = createPublicClient({ chain: mainnet, transport: http(rpcUrl, { timeout: 12_000, retryCount: 0 }), ccipRead: false });
  const block = await client.getBlock({ blockNumber });
  const session: ExplorerSession = {
    chain_id: identity.evidence.chain_id,
    block: { number: blockNumber, hash: identity.initialBlockHash!, timestamp: block.timestamp },
    evidence: {
      universal_resolver: identity.evidence.universal_resolver, implementation: identity.evidence.implementation,
      universal_resolver_version: identity.evidence.universal_resolver_version, managed_proxy: identity.evidence.managed_proxy,
    },
    readAddress: async name => (await client.getEnsAddress({ name, blockNumber })) ?? null,
    getResolver: name => identity.provider.getResolver(name, 1),
    readCanonicalBlockHash: identity.readCanonicalBlockHash,
  };
  return {
    session,
    inspectRegistration: async (name: string, agentId: string): Promise<Registration> => {
      const input = registrationInput(name, agentId);
      const result = await inspectRegistration(identity, { name: input.name, id: input.id });
      return { status: result.status as Registration['status'], registry: result.registry, record_key: result.record_key, agent_id: result.agent_id };
    },
  };
}

/** One bounded, credential-free HTTPS read of the Agent Card. */
export async function fetchCardOverHttp(url: string, timeoutMs = 5000, maxBytes = 262_144): Promise<CardResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new Request(url, {
      method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
    }));
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) { controller.abort(); return { status: response.status, contentType: response.headers.get('content-type'), body: null, error: 'too large' }; }
      chunks.push(value);
    }
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
    return { status: response.status, contentType: response.headers.get('content-type'), body };
  } catch {
    return { status: 0, contentType: null, body: null, error: 'request failed' };
  } finally {
    clearTimeout(timer);
  }
}

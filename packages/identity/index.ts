export interface EnsNameRecords {
  resolver: string;
  getText(key: string): Promise<string | null>;
}

export interface EnsProvider {
  // Return null for an unresolved name and reject on RPC failure.
  getResolver(name: string, chainId: number): Promise<EnsNameRecords | null>;
}

export interface AgentIdentity {
  name: string;
  chain_id: number;
  resolver: string;
  agent_context: string;
  endpoint: string;
}

export class EnsDiscoveryError extends Error {
  readonly code: 'missing_name' | 'missing_record' | 'rpc_failure' | 'invalid_endpoint';

  constructor(code: EnsDiscoveryError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'EnsDiscoveryError';
    this.code = code;
  }
}

const contextKey = 'agent-context';
const endpointKey = 'agent-endpoint[a2a]';

export async function resolveAgentIdentity(
  provider: EnsProvider,
  name: string,
  chainId: number,
): Promise<AgentIdentity> {
  if (!name.trim()) throw new EnsDiscoveryError('missing_name', 'An ENS name is required');
  if (!Number.isSafeInteger(chainId) || chainId < 1) {
    throw new RangeError('Chain ID must be a positive safe integer');
  }

  let records: EnsNameRecords | null;
  let context: string | null = null;
  let endpoint: string | null = null;
  try {
    records = await provider.getResolver(name, chainId);
    if (records) {
      [context, endpoint] = await Promise.all([
        records.getText(contextKey),
        records.getText(endpointKey),
      ]);
    }
  } catch (cause) {
    throw new EnsDiscoveryError('rpc_failure', `ENS read failed for ${name} on chain ${chainId}`, { cause });
  }

  if (!records) throw new EnsDiscoveryError('missing_name', `No ENS resolver found for ${name}`);
  if (!context?.trim()) throw new EnsDiscoveryError('missing_record', `Missing ${contextKey} for ${name}`);
  if (!endpoint?.trim()) throw new EnsDiscoveryError('missing_record', `Missing ${endpointKey} for ${name}`);

  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (!url || !/^https:\/\/[^/]/i.test(endpoint) || /[\s\\\u0000-\u001f\u007f]/u.test(endpoint)
    || url.protocol !== 'https:' || url.username || url.password) {
    throw new EnsDiscoveryError('invalid_endpoint', `Invalid HTTPS ${endpointKey} for ${name}`);
  }

  return { name, chain_id: chainId, resolver: records.resolver, agent_context: context, endpoint };
}

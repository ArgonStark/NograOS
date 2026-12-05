import { createPublicClient, http } from 'viem';
import { mainnet, sepolia } from 'viem/chains';
import type { EnsReader } from './ens-discovery.ts';

const chains = { mainnet, sepolia } as const;
export type EnsNetwork = keyof typeof chains;
export const defaultRpc: Record<EnsNetwork, string> = {
  mainnet: 'https://ethereum-rpc.publicnode.com', sepolia: 'https://ethereum-sepolia-rpc.publicnode.com',
};

/** Reads through viem's official Universal Resolver client. No wallet, no signer, no writes. */
export function viemEnsReader(network: EnsNetwork, rpcUrl = defaultRpc[network]) {
  const chain = chains[network];
  const client = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 8000, retryCount: 0 }) });
  const resolver = chain.contracts.ensUniversalResolver.address;
  const reader: EnsReader = {
    chainId: () => client.getChainId(),
    address: name => client.getEnsAddress({ name }),
    text: (name, key) => client.getEnsText({ name, key }),
  };
  return {
    reader,
    deployment: {
      chain: network, chain_id: chain.id, resolver,
      source: 'viem ' + chain.name + ' ensUniversalResolver (the same Universal Resolver address serves ENSv1 and ENSv2 names)',
    },
  };
}

import { createPublicClient, http, type Abi } from 'viem';
import { mainnet } from 'viem/chains';
import { registrationPreflight } from '../../../packages/identity/native-ens-registration.ts';
import type { NativeEnsReadClient } from '../../../packages/identity/native-ens-setup.ts';

async function main() {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const part = Buffer.from(chunk);
    bytes += part.length;
    if (bytes > 1024) return { error: 'invalid_request' };
    chunks.push(part);
  }
  let input: unknown;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { return { error: 'invalid_request' }; }

  const publicClient = createPublicClient({
    chain: mainnet,
    transport: http('https://ethereum.publicnode.com', {
      retryCount: 0, timeout: 3500, fetchOptions: { redirect: 'error' },
    }),
    ccipRead: false,
  });
  const reader: NativeEnsReadClient = {
    getChainId: () => publicClient.getChainId(),
    getBlockNumber: () => publicClient.getBlockNumber(),
    async getBlock({ blockNumber }) {
      const { number, hash, timestamp } = await publicClient.getBlock({ blockNumber });
      if (number === null || hash === null) throw new Error('incomplete_block');
      return { number, hash, timestamp };
    },
    getCode: args => publicClient.getCode(args),
    readContract: args => publicClient.readContract({ ...args, abi: args.abi as Abi }),
  };
  return registrationPreflight(reader, input, BigInt(Math.floor(Date.now() / 1000)));
}

main().then(result => console.log(JSON.stringify(result)), () => console.log('{"error":"rpc_unavailable"}'));

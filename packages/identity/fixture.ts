import type { EnsProvider } from './index.ts';

export const fixtureName = 'worker.example.eth';
export const fixtureResolver = '0x1111111111111111111111111111111111111111';
export const fixtureRecords = {
  'agent-context': 'NograOS fixture worker for metered jobs.',
  'agent-endpoint[a2a]': 'https://worker.example.com/a2a',
};

export function fixtureProvider(records: Record<string, string> = fixtureRecords): EnsProvider {
  return {
    async getResolver(name, chainId) {
      if (chainId !== 1) throw new Error('Fixture supports chain 1');
      if (name !== fixtureName) return null;
      return {
        resolver: fixtureResolver,
        async getText(key) { return records[key] ?? null; },
      };
    },
  };
}

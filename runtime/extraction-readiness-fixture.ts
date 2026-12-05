// Synthetic observations for the offline acceptance command. Hosted checkout never loads this module.
import { readEstimateFile } from '../packages/payments/read-estimate-file.ts';
import type { Provider } from './extraction-readiness.ts';

export function fixtureReadinessDependencies(file: string, provider: Provider) {
  const fixture = JSON.parse(readEstimateFile(file));
  if (!fixture || typeof fixture.catalogFile !== 'string' ||
      !['verified', 'mismatch', 'timeout', 'advertised', 'absent'].includes(fixture.providerState)) {
    throw new Error('Invalid readiness fixture');
  }
  return {
    fixture: true,
    timeoutMs: 100,
    read: async (url: string | Request | URL) => new Response(String(url).endsWith('/healthz') ? JSON.stringify(fixture.health) :
      readEstimateFile(fixture.catalogFile)),
    providerCheck: fixture.providerState === 'absent' ? undefined : async () => {
      if (fixture.providerState === 'timeout') return await new Promise(() => {});
      return {
        provider, discovery_source: 'saved_file',
        discovery_status: fixture.providerState === 'mismatch' ? 'fee_payer_changed' : 'matched',
        state: fixture.providerState === 'verified' ? 'native_hbar_verified' :
          fixture.providerState === 'advertised' ? 'advertised' : 'unavailable',
        contract: { checked: true, mismatches: [] }, evidence: { accepted: fixture.providerState === 'verified' },
      };
    },
  };
}

// Synthetic observations for the offline acceptance command. Hosted checkout never loads this module.
import { readEstimateFile } from '../packages/payments/read-estimate-file.ts';
import type { Provider, ProviderTerms } from './extraction-readiness.ts';

function verifiesFixture(evidence: unknown, terms: ProviderTerms, provider: Provider) {
  if (!evidence || typeof evidence !== 'object') return false;
  const record = evidence as { scope?: unknown; provider?: unknown; basis?: unknown; observedAtUnixS?: number;
    terms?: Partial<ProviderTerms>; response?: { isValid?: unknown } };
  const observed = record.observedAtUnixS;
  const now = Math.floor(Date.now() / 1000);
  return record.scope === 'fixture' && record.provider === provider && record.basis === 'hosted_verify_response' &&
    record.response?.isValid === true && typeof observed === 'number' && Number.isSafeInteger(observed) &&
    observed <= now && now < terms.expiresAtUnixS &&
    Object.entries(terms).every(([key, value]) => record.terms?.[key as keyof ProviderTerms] === value);
}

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
    providerCheck: fixture.providerState === 'absent' ? undefined : async ({ evidence, terms }: {
      evidence: unknown; terms: ProviderTerms;
    }) => {
      if (fixture.providerState === 'timeout') return await new Promise(() => {});
      const verified = fixture.providerState === 'verified' && verifiesFixture(evidence, terms, provider);
      return {
        provider, discovery_source: 'saved_file',
        discovery_status: fixture.providerState === 'mismatch' ? 'fee_payer_changed' : 'matched',
        state: fixture.providerState === 'mismatch' ? 'unavailable' : verified ? 'native_hbar_verified' : 'advertised',
        contract: { checked: true, mismatches: [] }, evidence: { accepted: verified },
      };
    },
  };
}

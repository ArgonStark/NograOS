import { isCanonicalAccountId } from './account-key.ts';
import { amntFeePayer, amntPreflight, facilitatorPreflight } from './facilitator-discovery.ts';
import { positiveTinybar } from './tinybar.ts';

/**
 * Timed, read-only readiness of one official facilitator for native HBAR on hedera:mainnet.
 *
 * Three states, never merged:
 * - `unavailable`: discovery failed or disagrees with the pin, even after bounded retries.
 * - `advertised`: public /supported names this network, scheme and fee payer. Nothing more is proven.
 * - `native_hbar_verified`: advertised AND a saved hosted /verify answer accepted a native HBAR payment
 *   that matches our terms. Only a supplied evidence record can reach this state; this module never
 *   signs, spends or sends a payment, and its financial test budget is 0 HBAR.
 */
export type ReadinessState = 'unavailable' | 'advertised' | 'native_hbar_verified';
export type Provider = 'blocky402' | 'amnt';

export interface OrderTerms {
  network?: unknown; asset?: unknown; recipient?: unknown; feePayer?: unknown;
  amount?: unknown; ceiling?: unknown; orderId?: unknown; expiresAtUnixS?: unknown; resultPath?: unknown;
}

/** A saved hosted /verify outcome for a native HBAR payment. Supplied by an operator, never fabricated. */
export interface VerifyEvidence {
  provider: Provider;
  observedAtUnixS: number;
  terms: OrderTerms;
  isValid: unknown;
  source: string;
}

export interface Attempt { attempt: number; status: string; elapsed_ms: number }

export interface ReadinessOptions {
  provider: Provider;
  /** Pinned fee payer. Fixed for AMNT. Required for Blocky402. */
  expectedFeePayer?: string;
  terms?: OrderTerms;
  evidence?: VerifyEvidence;
  read?: (request: Request) => Promise<Response>;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const orderIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const transient = new Set(['timeout', 'read_error']);

function isTransient(result: { status: string; http_status?: number }) {
  if (transient.has(result.status)) return true;
  return result.status === 'http_error' && (result.http_status === 429 || (result.http_status ?? 0) >= 500);
}

/** Mismatches between order terms and the NograOS contract. Empty means every checked field matches. */
export function termsMismatches(terms: OrderTerms, nowUnixS: number, feePayer?: string): string[] {
  const out: string[] = [];
  if (terms.network !== 'hedera:mainnet') out.push('network must be hedera:mainnet');
  if (terms.asset !== '0.0.0') out.push('asset must be native HBAR (0.0.0)');
  if (!isCanonicalAccountId(terms.recipient)) out.push('recipient must be a canonical numeric account');
  if (!isCanonicalAccountId(terms.feePayer)) out.push('fee payer must be a canonical numeric account');
  else if (feePayer !== undefined && terms.feePayer !== feePayer) out.push('fee payer differs from the advertised one');
  if (terms.recipient !== undefined && terms.recipient === terms.feePayer) out.push('recipient and fee payer must differ');
  if (!positiveTinybar(terms.amount)) out.push('amount must be positive tinybar (decimal string, int64)');
  if (!positiveTinybar(terms.ceiling)) out.push('ceiling must be positive tinybar (decimal string, int64)');
  if (positiveTinybar(terms.amount) && positiveTinybar(terms.ceiling) && BigInt(terms.amount) > BigInt(terms.ceiling)) {
    out.push('amount exceeds the buyer ceiling');
  }
  if (typeof terms.orderId !== 'string' || !orderIdPattern.test(terms.orderId)) out.push('order id must be 1-64 of A-Z a-z 0-9 - _');
  if (!Number.isSafeInteger(terms.expiresAtUnixS)) out.push('expiry must be unix seconds');
  else if ((terms.expiresAtUnixS as number) <= nowUnixS) out.push('terms are expired');
  if (typeof terms.orderId === 'string' && orderIdPattern.test(terms.orderId) &&
      terms.resultPath !== `/api/orders/${terms.orderId}/result`) {
    out.push('result path must be /api/orders/{order_id}/result');
  }
  return out;
}

export async function providerReadiness(options: ReadinessOptions) {
  const {
    provider, read = fetch, timeoutMs = 5000, maxAttempts = 3, retryDelayMs = 250,
    now = Date.now, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  } = options;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw new RangeError('maxAttempts must be 1-5');
  if (!Number.isInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 5000) throw new RangeError('retryDelayMs must be 0-5000');
  const expected = provider === 'amnt' ? amntFeePayer : options.expectedFeePayer;
  const endpoint = provider === 'amnt' ? 'https://facilitator.amnt.io/supported' : 'https://api.blocky402.com/supported';
  const started = now();

  const attempts: Attempt[] = [];
  let discovery: { status: string; http_status?: number; advertised_fee_payer?: string } = { status: 'invalid_expected_fee_payer' };
  if (isCanonicalAccountId(expected)) {
    for (let n = 1; n <= maxAttempts; n++) {
      const at = now();
      discovery = provider === 'amnt'
        ? await amntPreflight(read, timeoutMs) : await facilitatorPreflight(expected, read, timeoutMs);
      attempts.push({ attempt: n, status: discovery.status, elapsed_ms: now() - at });
      if (!isTransient(discovery) || n === maxAttempts) break;
      await sleep(retryDelayMs * 2 ** (n - 1));
    }
  }

  const advertised = discovery.status === 'matched';
  const nowS = Math.floor(now() / 1000);
  const contract = options.terms
    ? { checked: true, mismatches: termsMismatches(options.terms, nowS, discovery.advertised_fee_payer) }
    : { checked: false, mismatches: [] as string[] };

  // Evidence counts only when it comes from the same provider, says isValid === true, and its own terms
  // satisfy the contract (checked at the time it was observed, so its expiry is judged then).
  let evidenceMismatches: string[] | null = null;
  if (options.evidence) {
    const e = options.evidence;
    evidenceMismatches = e.provider !== provider ? ['evidence belongs to another provider'] : [];
    if (e.isValid !== true) evidenceMismatches.push('hosted verify did not answer isValid: true');
    if (!Number.isSafeInteger(e.observedAtUnixS)) evidenceMismatches.push('evidence has no observation time');
    else evidenceMismatches.push(...termsMismatches(e.terms, e.observedAtUnixS, discovery.advertised_fee_payer));
    if (typeof e.source !== 'string' || e.source === '') evidenceMismatches.push('evidence has no source');
  }
  const verified = advertised && evidenceMismatches !== null && evidenceMismatches.length === 0;

  const state: ReadinessState = verified ? 'native_hbar_verified' : advertised ? 'advertised' : 'unavailable';
  const follow_up: string[] = [];
  if (!advertised) follow_up.push(`Discovery ended as ${discovery.status}; rerun later or review the pin before any order.`);
  if (advertised && !verified) {
    follow_up.push(provider === 'blocky402'
      ? 'Prove hosted access: a Blocky402 mainnet API key must be accepted by /verify (not requested here).'
      : 'Prove hosted acceptance of a native HBAR quote, recipient and memo by AMNT /verify (its public page describes USDC).');
    follow_up.push('Native HBAR acceptance needs one saved hosted /verify answer for a signed payment; this report spends 0 HBAR and signs nothing.');
  }
  if (evidenceMismatches?.length) follow_up.push('Supplied verify evidence was not accepted: ' + evidenceMismatches.join('; '));
  if (contract.mismatches.length) follow_up.push('Order terms do not match the contract: ' + contract.mismatches.join('; '));

  return {
    provider, endpoint, state,
    checked_at: new Date(started).toISOString(), checked_at_unix_s: Math.floor(started / 1000),
    duration_ms: now() - started,
    network: 'hedera:mainnet', asset: '0.0.0',
    expected_fee_payer: isCanonicalAccountId(expected) ? expected : null,
    advertised_fee_payer: discovery.advertised_fee_payer ?? null,
    discovery_status: discovery.status,
    attempts,
    contract,
    evidence: options.evidence
      ? { accepted: verified, source: options.evidence.source, mismatches: evidenceMismatches }
      : null,
    financial: { test_budget_tinybar: '0', signed: false, spent_tinybar: '0' },
    follow_up,
  };
}

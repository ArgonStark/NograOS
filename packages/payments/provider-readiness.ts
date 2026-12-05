import { isCanonicalAccountId } from './account-key.ts';
import { amntFeePayer, amntPreflight, facilitatorPreflight, privateFacilitatorPreflight } from './facilitator-discovery.ts';
import { privateFacilitatorConfig } from './private-facilitator-config.ts';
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
export type Provider = 'blocky402' | 'amnt' | 'self-hosted-hedera';

export interface OrderTerms {
  network?: unknown; asset?: unknown; recipient?: unknown; feePayer?: unknown;
  amount?: unknown; ceiling?: unknown; orderId?: unknown; expiresAtUnixS?: unknown; resultPath?: unknown;
}

/**
 * A saved hosted /verify outcome for a native HBAR payment, bound to the order it was obtained for.
 *
 * `hosted_verify_response` carries the facilitator's own answer in `response`. `operator_reported` is a
 * human note: it is shown in the report but can never raise the state above `advertised`.
 * This module cannot prove that a saved response was really fetched; the report says so (`provenance`).
 */
export interface VerifyEvidence {
  provider: Provider;
  basis: 'hosted_verify_response' | 'operator_reported';
  observedAtUnixS: number;
  /** The order terms the verified payment was built for. Must equal the order under review. */
  terms: OrderTerms;
  /** The facilitator's /verify answer. Required for `hosted_verify_response`. */
  response?: { isValid?: unknown; payer?: unknown; invalidReason?: unknown; invalidMessage?: unknown };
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
  /** `live` for the network, `saved_file` when discovery replays a saved /supported body (QA only). */
  discoverySource?: 'live' | 'saved_file';
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  privateFacilitator?: { origin: string; token: string };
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
  const local = provider === 'self-hosted-hedera';
  let privateConfig: ReturnType<typeof privateFacilitatorConfig> | undefined;
  if (local && isCanonicalAccountId(expected)) {
    const config = options.privateFacilitator ? { NOGRA_PRIVATE_FACILITATOR_ORIGIN: options.privateFacilitator.origin,
      NOGRA_PRIVATE_FACILITATOR_TOKEN: options.privateFacilitator.token } : process.env;
    try { privateConfig = privateFacilitatorConfig(config, expected); } catch { /* Missing credentials fail closed. */ }
  }
  const endpoint = local ? (privateConfig ? privateConfig.origin + '/supported' : null)
    : provider === 'amnt' ? 'https://facilitator.amnt.io/supported' : 'https://api.blocky402.com/supported';
  const started = now();

  const attempts: Attempt[] = [];
  let discovery: { status: string; http_status?: number; advertised_fee_payer?: string } = { status: 'invalid_expected_fee_payer' };
  if (isCanonicalAccountId(expected)) {
    for (let n = 1; n <= maxAttempts; n++) {
      const at = now();
      discovery = local ? (privateConfig ? await privateFacilitatorPreflight(privateConfig, read, timeoutMs)
        : { status: 'private_facilitator_unconfigured' }) : provider === 'amnt'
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

  // Evidence reaches `native_hbar_verified` only when every line below holds. Anything else keeps the
  // provider at `advertised` and names why.
  let evidenceMismatches: string[] | null = null;
  if (options.evidence) {
    const e = options.evidence;
    evidenceMismatches = [];
    if (e.provider !== provider) evidenceMismatches.push('evidence belongs to another provider');
    if (e.basis !== 'hosted_verify_response') {
      evidenceMismatches.push(e.basis === 'operator_reported'
        ? 'operator-reported note only; it cannot establish hosted verification'
        : 'evidence basis is unknown');
    }
    if (typeof e.source !== 'string' || e.source === '') evidenceMismatches.push('evidence has no source');
    if (!Number.isSafeInteger(e.observedAtUnixS)) evidenceMismatches.push('evidence has no observation time');
    else if (e.observedAtUnixS > nowS) evidenceMismatches.push('evidence is observed in the future');
    else evidenceMismatches.push(...termsMismatches(e.terms, e.observedAtUnixS, discovery.advertised_fee_payer));

    const r = e.response;
    if (e.basis === 'hosted_verify_response') {
      if (!r || typeof r !== 'object') evidenceMismatches.push('hosted verify response is missing');
      else {
        if (r.isValid !== true) evidenceMismatches.push('hosted verify did not answer isValid: true');
        if (!isCanonicalAccountId(r.payer)) evidenceMismatches.push('hosted verify names no canonical payer');
        else if (r.payer === e.terms.recipient || r.payer === e.terms.feePayer) {
          evidenceMismatches.push('payer must be a buyer account distinct from the recipient and the fee payer');
        }
        for (const key of ['invalidReason', 'invalidMessage'] as const) {
          if (r[key] !== undefined && r[key] !== null && r[key] !== '') {
            evidenceMismatches.push(`hosted verify is valid but also reports ${key}; the answer conflicts`);
          }
        }
      }
    }

    // The saved answer must be about the order under review, field by field.
    if (!options.terms) evidenceMismatches.push('no order terms were given, so the evidence cannot be bound to an order');
    else {
      for (const field of ['orderId', 'network', 'asset', 'recipient', 'feePayer', 'amount', 'ceiling', 'expiresAtUnixS', 'resultPath'] as const) {
        if (e.terms[field] !== options.terms[field]) {
          evidenceMismatches.push(`evidence ${field} does not match the order under review`);
        }
      }
    }
  }
  const verified = advertised && evidenceMismatches !== null && evidenceMismatches.length === 0 &&
    contract.mismatches.length === 0;

  const state: ReadinessState = verified ? 'native_hbar_verified' : advertised ? 'advertised' : 'unavailable';
  const follow_up: string[] = [];
  if (!advertised) follow_up.push(`Discovery ended as ${discovery.status}; rerun later or review the pin before any order.`);
  if (advertised && !verified) {
    follow_up.push(local ? 'Verify the exact approved order through the authenticated loopback facilitator.' : provider === 'blocky402'
      ? 'Prove hosted access: a Blocky402 mainnet API key must be accepted by /verify (not requested here).'
      : 'Prove hosted acceptance of a native HBAR quote, recipient and memo by AMNT /verify (its public page describes USDC).');
    follow_up.push('Native HBAR acceptance needs one saved hosted /verify answer for a signed payment of this order; this report spends 0 HBAR and signs nothing.');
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
    discovery_source: options.discoverySource ?? 'live',
    discovery_status: discovery.status,
    attempts,
    contract,
    evidence: options.evidence
      ? {
        accepted: verified, basis: options.evidence.basis, source: options.evidence.source,
        provenance: 'saved record supplied by the operator; this report did not fetch or sign it',
        mismatches: evidenceMismatches,
      }
      : null,
    // What each kind of proof is, kept apart: this report reads public discovery, may replay one saved /verify
    // answer, and never queries settlement. A saved file is not the hosted verifier and not a Mirror Node receipt.
    proof_levels: {
      public_discovery: discovery.status === 'matched' ? 'observed' : 'not_observed',
      hosted_verify: evidenceMismatches === null ? 'none' : verified ? 'saved_response_accepted' : 'saved_response_rejected',
      mirror_settlement: 'not_checked',
    },
    financial: { test_budget_tinybar: '0', signed: false, spent_tinybar: '0', transactions_submitted: 0 },
    follow_up,
  };
}

import { createHash } from 'node:crypto';
import type { Node } from 'jsonc-parser';
import { httpsEndpoint } from '../provider-discovery/ens-discovery.ts';
import { isCanonicalAccountId } from './account-key.ts';
import { estimateFields, InputError, parseEstimateJson } from './contribution-estimate.ts';
import { readQuoteAdmission } from './quote-admission.ts';
import { rhizoModel } from './rhizo-catalog.ts';
import { estimateSupplierPrice } from './supplier-input-preview.ts';
import { positiveTinybar } from './tinybar.ts';

const INTENT = 'public_extraction_rubric';
const providers = ['rhizo', 'hol', 'fixture'] as const;
type Provider = typeof providers[number];
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const second = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const duration = (value: unknown): value is number => second(value) && value <= 3600;
const unitCount = (value: unknown): value is number => second(value) && value <= 1_000_000;
const basisPoints = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10_000;
const tinybar = (value: unknown): value is string => value === '0' || positiveTinybar(value);
const providerName = (value: unknown): value is Provider => providers.some(name => name === value);

function reference(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 512 && httpsEndpoint(value) !== null;
}

function readPolicy(text: string) {
  const policy = estimateFields(parseEstimateJson(text),
    ['version', 'scope', 'admission_sha256', 'supplier_budget_atomic', 'units', 'max_age_seconds', 'local', 'approvals'],
    'supplier review policy');
  const scope = policy.get('scope')?.value;
  const admission = policy.get('admission_sha256')?.value;
  const budget = policy.get('supplier_budget_atomic')?.value;
  const approvals = policy.get('approvals');
  const units = policy.get('units')?.value;
  const maxAge = policy.get('max_age_seconds')?.value;
  const metered = unitCount(units) && duration(maxAge) ? { units, maxAge } : null;
  if (policy.get('version')?.value !== 1 || (scope !== 'fixture' && scope !== 'operator_reviewed') ||
      !digest(admission) || !tinybar(budget) || ((policy.has('units') || policy.has('max_age_seconds')) && !metered) ||
      (approvals && (approvals.type !== 'array' || (approvals.children?.length ?? 0) > 2))) {
    throw new InputError('Invalid supplier review policy.');
  }
  const byProvider = new Map<Provider, Map<string, Node>>();
  for (const entry of approvals?.children ?? []) {
    const approval = estimateFields(entry, ['provider', 'offer_sha256', 'valid_until_unix_s', 'purchase_allowed',
      'data_scope', 'data_consent_ref', 'commercial_use_allowed', 'commercial_terms_url', 'native_hbar_accepted',
      'hbar_acceptance_url'], 'supplier approval');
    const provider = approval.get('provider')?.value;
    if (!providerName(provider) || byProvider.has(provider)) throw new InputError('Ambiguous supplier approval.');
    byProvider.set(provider, approval);
  }
  return { scope, admission, budget, approvals: byProvider, local: policy.get('local'), metered };
}

function readOffer(text: string) {
  return estimateFields(parseEstimateJson(text), ['version', 'basis', 'provider', 'supplier', 'purpose', 'data_scope',
    'admission_sha256', 'network', 'asset', 'amount_atomic', 'buyer_fee_atomic', 'offered_at_unix_s', 'expires_at_unix_s',
    'delivery_seconds', 'recipient', 'fee_payer', 'source_url', 'pricing'], 'supplier offer');
}

type Candidate = 'local' | Provider | 'unknown';
const deny = (candidate: Candidate, reason: string) => ({ candidate, decision: 'deny' as const, reason, estimate: null });
type PricedInput = { principal_atomic: string; buyer_fee_atomic: string; delivery_seconds: number; valid_until_unix_s: number };
type Sale = { price: string; buyerCeiling: string; deadline: number; executionSeconds: number };

function freshnessCutoff(observed: number, maxAge: number) {
  return Math.min(Number.MAX_SAFE_INTEGER, observed + maxAge + 1);
}

function checkUnitPricing(node: Node | undefined, units: number, principal: string, buyerFee: string) {
  let pricing: ReturnType<typeof estimateFields>;
  try {
    pricing = estimateFields(node, ['units', 'capacity_units', 'unit_price_atomic', 'fee_bps', 'fixed_fee_atomic'],
      'supplier unit pricing');
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return 'invalid_unit_pricing';
  }
  const offeredUnits = pricing.get('units')?.value;
  const capacity = pricing.get('capacity_units')?.value;
  const price = pricing.get('unit_price_atomic')?.value;
  const feeBps = pricing.get('fee_bps')?.value;
  const fixed = pricing.get('fixed_fee_atomic')?.value;
  if (!unitCount(offeredUnits) || !(capacity === 0 || unitCount(capacity)) ||
      !positiveTinybar(price) || !basisPoints(feeBps) || !tinybar(fixed)) return 'invalid_unit_pricing';
  if (offeredUnits !== units) return 'quote_quantity_mismatch';
  if (capacity < units) return 'insufficient_supplier_capacity';
  const expectedPrincipal = BigInt(price) * BigInt(units);
  const expectedFee = (expectedPrincipal * BigInt(feeBps) + 9999n) / 10000n + BigInt(fixed);
  if (expectedPrincipal.toString() !== principal || expectedFee.toString() !== buyerFee) return 'quote_unit_price_mismatch';
  return null;
}

function priceCandidate(candidate: Candidate, input: PricedInput, sale: Sale, costs: string, now: number) {
  if (sale.deadline - now - input.delivery_seconds < sale.executionSeconds) return deny(candidate, 'insufficient_delivery_time');
  const total = (BigInt(input.principal_atomic) + BigInt(input.buyer_fee_atomic)).toString();
  const { estimate, guidance } = estimateSupplierPrice(sale.price, sale.buyerCeiling, costs, total);
  const decision = guidance.action === 'accept' || guidance.action === 'reprice' ? guidance.action : 'deny';
  return { candidate, decision, reason: guidance.reason, estimate: {
    ...input, input_cost_atomic: total, total_cost_atomic: estimate.estimated_total_cost_atomic,
    minimum_sale_atomic: guidance.minimum_price_atomic, estimated_contribution_atomic: estimate.estimated_contribution_atomic,
  } } as const;
}

function localCandidate(policy: ReturnType<typeof readPolicy>, sale: Sale, costs: string, now: number) {
  if (!policy.local) return deny('local', 'local_capacity_missing');
  let local: ReturnType<typeof estimateFields>;
  try {
    local = estimateFields(policy.local, ['basis', 'observed_at_unix_s', 'valid_until_unix_s',
      'delivery_seconds', 'input_cost_atomic', 'unit_cost_atomic', 'capacity_units'], 'local candidate');
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return deny('local', 'local_evidence_invalid');
  }
  const observed = local.get('observed_at_unix_s')?.value;
  const expires = local.get('valid_until_unix_s')?.value;
  const delivery = local.get('delivery_seconds')?.value;
  if (local.get('basis')?.value !== (policy.scope === 'fixture' ? 'fixture' : 'measured') || !second(observed) || observed > now ||
      !second(expires) || expires <= observed || !duration(delivery)) return deny('local', 'local_evidence_invalid');
  if (expires - now < delivery) return deny('local', 'local_capacity_expired_or_too_short');
  let cost = local.get('input_cost_atomic')?.value;
  let freshUntil = expires - delivery + 1;
  if (policy.metered) {
    const unitCost = local.get('unit_cost_atomic')?.value;
    const capacity = local.get('capacity_units')?.value;
    if (local.has('input_cost_atomic') || !tinybar(unitCost) || !(capacity === 0 || unitCount(capacity))) {
      return deny('local', 'local_evidence_invalid');
    }
    freshUntil = Math.min(freshUntil, freshnessCutoff(observed, policy.metered.maxAge));
    if (freshUntil <= now) return deny('local', 'stale_local_measurement');
    if (capacity < policy.metered.units) return deny('local', 'insufficient_local_capacity');
    cost = (BigInt(unitCost) * BigInt(policy.metered.units)).toString();
  } else if (local.has('unit_cost_atomic') || local.has('capacity_units')) {
    return deny('local', 'local_evidence_invalid');
  }
  if (!tinybar(cost)) return deny('local', 'local_evidence_invalid');
  return priceCandidate('local', { principal_atomic: cost, buyer_fee_atomic: '0', delivery_seconds: delivery,
    valid_until_unix_s: Math.min(freshUntil, sale.deadline - sale.executionSeconds - delivery + 1) }, sale, costs, now);
}

function externalCandidate(offer: ReturnType<typeof readOffer>, text: string, provider: Provider,
                           policy: ReturnType<typeof readPolicy>, sale: Sale, costs: string, now: number) {
  const field = (name: string) => offer.get(name)?.value;
  const supplier = field('supplier');
  if (field('version') !== 1 || field('basis') !== (policy.scope === 'fixture' ? 'fixture' : 'provider_exact_quote') ||
      (provider === 'fixture' && policy.scope !== 'fixture') || typeof supplier !== 'string' ||
      (provider === 'rhizo' ? supplier !== rhizoModel : provider === 'hol' ? !/^uaid:[^\s]{1,250}$/.test(supplier) :
        !/^fixture-[a-z0-9-]{1,50}$/.test(supplier)) ||
      !reference(field('source_url'))) return deny(provider, 'exact_quote_unavailable');
  if (field('network') !== 'hedera:mainnet' || field('asset') !== '0.0.0') return deny(provider, 'wrong_network_or_asset');
  if (field('admission_sha256') !== policy.admission) return deny(provider, 'quote_admission_mismatch');
  if (field('purpose') !== INTENT || field('data_scope') !== 'public_only') return deny(provider, 'data_scope_not_permitted');
  const offered = field('offered_at_unix_s'), expires = field('expires_at_unix_s'), delivery = field('delivery_seconds');
  const principal = field('amount_atomic'), fee = field('buyer_fee_atomic');
  if (!second(offered) || offered > now || !second(expires) || expires <= offered || !duration(delivery) ||
      !positiveTinybar(principal) || !tinybar(fee) || !isCanonicalAccountId(field('recipient')) ||
      !isCanonicalAccountId(field('fee_payer')) || field('recipient') === field('fee_payer')) return deny(provider, 'invalid_exact_quote');
  if (expires <= now) return deny(provider, 'supplier_quote_expired');
  const approval = policy.approvals.get(provider);
  if (!approval || approval.get('purchase_allowed')?.value !== true) return deny(provider, 'owner_approval_missing');
  if (approval.get('offer_sha256')?.value !== sha256(text)) return deny(provider, 'quote_digest_mismatch');
  const approvedUntil = approval.get('valid_until_unix_s')?.value;
  if (!second(approvedUntil) || approvedUntil <= now) return deny(provider, 'owner_approval_expired');
  if (approval.get('data_scope')?.value !== 'public_only' || !reference(approval.get('data_consent_ref')?.value)) {
    return deny(provider, 'data_consent_missing');
  }
  if (approval.get('commercial_use_allowed')?.value !== true || !reference(approval.get('commercial_terms_url')?.value)) {
    return deny(provider, 'commercial_terms_missing');
  }
  if (approval.get('native_hbar_accepted')?.value !== true || !reference(approval.get('hbar_acceptance_url')?.value)) {
    return deny(provider, 'native_hbar_acceptance_missing');
  }
  let freshUntil = expires;
  if (policy.metered) {
    const mismatch = checkUnitPricing(offer.get('pricing'), policy.metered.units, principal, fee);
    if (mismatch) return deny(provider, mismatch);
    freshUntil = Math.min(freshUntil, freshnessCutoff(offered, policy.metered.maxAge));
    if (freshUntil <= now) return deny(provider, 'stale_supplier_quote');
  } else if (offer.has('pricing')) {
    return deny(provider, 'unexpected_unit_pricing');
  }
  if (BigInt(principal) + BigInt(fee) > BigInt(policy.budget)) return deny(provider, 'above_owner_budget');
  return priceCandidate(provider, { principal_atomic: principal, buyer_fee_atomic: fee, delivery_seconds: delivery,
    valid_until_unix_s: Math.min(freshUntil, approvedUntil, sale.deadline - sale.executionSeconds - delivery + 1) }, sale, costs, now);
}

const priority: Candidate[] = ['local', ...providers, 'unknown'];

export function decideSupplierOffers(admissionText: string, costs: string, policyText: string, offers: (string | null)[],
                                     now = Math.floor(Date.now() / 1000)) {
  const { request, snapshot } = readQuoteAdmission(admissionText);
  const policy = readPolicy(policyText);
  const base = { version: 1, scope: policy.scope, purpose: INTENT, observed_at_unix_s: now,
    spend_authorized: false, settlement: 'not_checked', realized_profit_atomic: null,
    ...(policy.metered ? { units: policy.metered.units } : {}) };
  const reject = (reason: string) => ({ ...base, decision: 'deny', reason, selected: null, candidates: [] });
  if (offers.length > 2 || !second(now)) return reject('invalid_decision_input');
  if (sha256(admissionText) !== policy.admission) return reject('admission_digest_mismatch');
  if (request.version !== 1) return reject('unsupported_input_purpose');
  if (snapshot.status !== 'quoted' || snapshot.steps[0].at_unix_s > now) return reject('guard_quote_ineligible');
  const sale = { price: snapshot.quote.amount_atomic, buyerCeiling: request.max_amount_atomic,
    deadline: snapshot.quote.deadline_unix_s, executionSeconds: snapshot.quote.estimated_seconds };
  if (sale.deadline <= now || sale.deadline - now < sale.executionSeconds) return reject('guard_deadline_exhausted');

  // Validate the shared policy once, before a cheap candidate can mask a missing minimum margin.
  let baseline: ReturnType<typeof estimateSupplierPrice>['estimate'];
  try { ({ estimate: baseline } = estimateSupplierPrice(sale.price, sale.buyerCeiling, costs, '0')); }
  catch (error) {
    if (!(error instanceof InputError)) throw error;
    return reject('invalid_margin_or_cost_policy');
  }
  const candidates = [localCandidate(policy, sale, costs, now)];
  const parsed = offers.map(text => {
    try { return text === null ? null : { text, fields: readOffer(text) }; }
    catch (error) { if (error instanceof InputError) return null; throw error; }
  });
  for (const offer of parsed) {
    const name = offer?.fields.get('provider')?.value;
    if (!offer || !providerName(name)) candidates.push(deny('unknown', 'invalid_candidate'));
    else if (parsed.filter(item => item?.fields.get('provider')?.value === name).length > 1) {
      if (!candidates.some(item => item.candidate === name)) candidates.push(deny(name, 'duplicate_supplier_offers'));
    } else candidates.push(externalCandidate(offer.fields, offer.text, name, policy, sale, costs, now));
  }
  candidates.sort((a, b) => priority.indexOf(a.candidate) - priority.indexOf(b.candidate));
  const rank = (action: 'accept' | 'reprice') => candidates.filter(entry => entry.decision === action).sort((a, b) => {
    const left = BigInt(a.estimate!.total_cost_atomic!), right = BigInt(b.estimate!.total_cost_atomic!);
    if (left !== right) return left < right ? -1 : 1;
    return policy.metered ? a.estimate!.delivery_seconds - b.estimate!.delivery_seconds : 0;
  })[0];
  const selected = rank('accept');
  const reprice = selected ? undefined : rank('reprice');
  return { ...base, denomination: { network: 'hedera:mainnet', asset: '0.0.0', unit: 'tinybar' },
    guard_deadline_unix_s: sale.deadline, sale_price_atomic: sale.price, buyer_ceiling_atomic: sale.buyerCeiling,
    supplier_budget_atomic: policy.budget, minimum_margin_bps: baseline.minimum_margin_bps,
    decision: selected ? 'accept' : reprice ? 'reprice' : 'deny',
    reason: selected ? 'lowest_cost_eligible_input' : reprice ? 'new_sale_quote_required' : 'no_profitable_option',
    selected: selected?.candidate ?? null, reprice_candidate: reprice?.candidate ?? null, candidates };
}

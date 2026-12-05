import { createHash } from 'node:crypto';
import { isCanonicalAccountId } from './account-key.ts';
import { estimateFields, estimateQuoteContribution, InputError, parseEstimateJson, quotePricingGuidance } from './contribution-estimate.ts';
import { mirrorTransactionId } from './mirror.ts';
import { isQuoteOrderId, readQuoteAdmission } from './quote-admission.ts';
import { rhizoModel, type readRhizoCatalog } from './rhizo-catalog.ts';
import { positiveTinybar } from './tinybar.ts';

const estimateKeys = ['inference', 'compute', 'fees'] as const;
const offerKeys = ['scope', 'provider', 'model', 'quote_id', 'purchase_id', 'network', 'asset', 'buyer',
  'recipient', 'fee_payer', 'amount_atomic', 'buyer_fee_estimate_atomic', 'offered_at_unix_s', 'expires_at_unix_s',
  'delivery_seconds', 'transaction_id'] as const;

const second = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

export function readFixtureSupplierOffer(input: string) {
  const entries = estimateFields(parseEstimateJson(input), offerKeys, 'fixture supplier offer');
  const scope = entries.get('scope')?.value;
  const provider = entries.get('provider')?.value;
  const model = entries.get('model')?.value;
  const network = entries.get('network')?.value;
  const asset = entries.get('asset')?.value;
  const quoteId = entries.get('quote_id')?.value;
  const purchaseId = entries.get('purchase_id')?.value;
  const buyer = entries.get('buyer')?.value;
  const recipient = entries.get('recipient')?.value;
  const feePayer = entries.get('fee_payer')?.value;
  const principal = entries.get('amount_atomic')?.value;
  const buyerFee = entries.get('buyer_fee_estimate_atomic')?.value;
  const offeredAt = entries.get('offered_at_unix_s')?.value;
  const expiresAt = entries.get('expires_at_unix_s')?.value;
  const deliverySeconds = entries.get('delivery_seconds')?.value;
  const transactionId = entries.get('transaction_id')?.value;
  if (scope !== 'fixture' || provider !== 'rhizo' || model !== rhizoModel || network !== 'hedera:mainnet' || asset !== '0.0.0' ||
      !isQuoteOrderId(quoteId) || !isQuoteOrderId(purchaseId) || !isCanonicalAccountId(buyer) ||
      !isCanonicalAccountId(recipient) || !isCanonicalAccountId(feePayer) || new Set([buyer, recipient, feePayer]).size !== 3 ||
      !positiveTinybar(principal) || !(buyerFee === '0' || positiveTinybar(buyerFee)) || !second(offeredAt) ||
      !second(expiresAt) || offeredAt >= expiresAt || !second(deliverySeconds) || deliverySeconds > 3600 ||
      typeof transactionId !== 'string' || !mirrorTransactionId(transactionId) || !transactionId.startsWith(feePayer + '@')) {
    throw new InputError('Invalid fixture supplier offer.');
  }
  return { scope, provider, model, network, asset, quoteId, purchaseId, buyer, recipient, feePayer,
    principal, buyerFee, offeredAt, expiresAt, deliverySeconds, transactionId };
}

export type SupplierOffer = ReturnType<typeof readFixtureSupplierOffer>;

export function fixtureOfferDigest(offer: SupplierOffer) {
  return createHash('sha256').update(JSON.stringify(offer)).digest('hex');
}

export function estimateSupplierPrice(price: string, budget: string, costText: string, supplier: string | {
  asset: string; amount_atomic: string; tinybar_per_atomic: { numerator: string; denominator: string };
}) {
  const policy = estimateFields(parseEstimateJson(costText), ['minimum_margin_bps', 'costs'], 'cost policy');
  const costs = estimateFields(policy.get('costs'), estimateKeys, 'local costs');
  const margin = policy.get('minimum_margin_bps');
  if (!margin) throw new InputError('Missing minimum margin.');
  const literal = ({ offset, length }: { offset: number; length: number }) => costText.slice(offset, offset + length);
  const estimateCosts = [...costs].map(([key, value]) => `${JSON.stringify(key)}:${literal(value)}`);
  estimateCosts.push(`"supplier":${JSON.stringify(supplier)}`);
  const estimate = estimateQuoteContribution(price, budget,
    `{"minimum_margin_bps":${literal(margin)},"costs":{${estimateCosts.join(',')}}}`);
  return { estimate, guidance: quotePricingGuidance(estimate) };
}

export function previewFixtureSupplier(admissionText: string, costText: string, offer: SupplierOffer,
                                       now = Math.floor(Date.now() / 1000)) {
  const { order_id: orderId, request, snapshot } = readQuoteAdmission(admissionText);
  const base = { scope: 'fixture' as const, order_id: orderId, supplier_purchase_id: offer.purchaseId,
    supplier_quote_id: offer.quoteId, offer_sha256: fixtureOfferDigest(offer), model: offer.model,
    observed_at_unix_s: now, supplier_expires_at_unix_s: offer.expiresAt,
    buyer_fee_estimate_atomic: offer.buyerFee, supplier_principal_atomic: offer.principal };
  const deny = (reason: string) => ({ ...base, decision: 'deny' as const, reason, estimate: null });
  if (!second(now) || snapshot.steps[0].at_unix_s > now) return deny('invalid_observation_time');
  if (orderId === offer.purchaseId) return deny('supplier_id_conflicts_with_sale');
  if (snapshot.status !== 'quoted') return deny('guard_denied');
  if (offer.offeredAt > now) return deny('supplier_quote_not_yet_valid');
  if (offer.expiresAt <= now) return deny('supplier_quote_expired');
  if (snapshot.quote.deadline_unix_s - now < snapshot.quote.estimated_seconds + offer.deliverySeconds) {
    return deny('insufficient_delivery_time');
  }

  const combined = (BigInt(offer.principal) + BigInt(offer.buyerFee)).toString();
  if (!positiveTinybar(combined)) return deny('supplier_total_outside_native_hbar_range');
  const { estimate, guidance } = estimateSupplierPrice(snapshot.quote.amount_atomic, request.max_amount_atomic, costText, combined);
  const decision = guidance.action === 'accept' || guidance.action === 'reprice' ? guidance.action : 'deny';
  return { ...base, decision, reason: guidance.reason, estimate: {
    minimum_sale_atomic: guidance.minimum_price_atomic, total_cost_atomic: estimate.estimated_total_cost_atomic,
    estimated_contribution_atomic: estimate.estimated_contribution_atomic, sale_price_atomic: estimate.proposed_amount_atomic,
    sale_ceiling_atomic: estimate.max_amount_atomic,
  } } as const;
}

export type SupplierPreview = ReturnType<typeof previewFixtureSupplier>;

const usdScale = 1_000_000n;
function decimalMicros(text: string) {
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * usdScale + BigInt(fraction.padEnd(6, '0'));
}

export function screenRhizoAdvertisement(admissionText: string, costText: string, rateText: string,
    catalog: Awaited<ReturnType<typeof readRhizoCatalog>>, now = Math.floor(Date.now() / 1000)) {
  const { order_id: orderId, request, snapshot } = readQuoteAdmission(admissionText);
  const base = { ...catalog, order_id: orderId, decision: 'deny' as const };
  const hold = (reason: string) => ({ ...base, reason, indicative_estimate: null });
  if (!catalog.price) return hold('catalog_unavailable');
  if (!second(now) || snapshot.steps[0].at_unix_s > now) return hold('invalid_observation_time');
  if (snapshot.status !== 'quoted') return hold('guard_denied');
  if (snapshot.quote.deadline_unix_s - now < snapshot.quote.estimated_seconds) return hold('insufficient_delivery_time');
  const rate = estimateFields(parseEstimateJson(rateText),
    ['unit', 'numerator', 'denominator', 'observed_at_unix_s', 'valid_until_unix_s'], 'USD rate');
  const observed = rate.get('observed_at_unix_s')?.value;
  const expires = rate.get('valid_until_unix_s')?.value;
  const numerator = rate.get('numerator')?.value;
  const denominator = rate.get('denominator')?.value;
  if (rate.get('unit')?.value !== 'tinybar_per_usd_micro' || !positiveTinybar(numerator) ||
      !positiveTinybar(denominator) || !second(observed) || !second(expires) || observed > now || expires <= now) {
    return hold('conversion_rate_unavailable');
  }
  const price = decimalMicros(catalog.price.advertised_usd_per_request);
  const markup = decimalMicros(catalog.price.advertised_hbar_markup);
  const usdMicros = ((price * (usdScale + markup) + usdScale - 1n) / usdScale).toString();
  if (usdMicros !== '0' && !positiveTinybar(usdMicros)) return hold('supplier_total_outside_native_hbar_range');
  const { estimate, guidance } = estimateSupplierPrice(snapshot.quote.amount_atomic, request.max_amount_atomic, costText, {
    asset: 'USD-micro', amount_atomic: usdMicros, tinybar_per_atomic: { numerator, denominator },
  });
  return { ...base, reason: 'downstream_terms_unconfirmed', indicative_estimate: {
    supplier_atomic: estimate.costs_atomic.supplier, total_cost_atomic: estimate.estimated_total_cost_atomic,
    minimum_sale_atomic: guidance.minimum_price_atomic, pricing_guidance: guidance.action,
    rate_valid_until_unix_s: expires,
  } } as const;
}

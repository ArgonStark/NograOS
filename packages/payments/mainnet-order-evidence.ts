// Rehearse native HBAR quote, payment, input expense and delivery binding using fixtures.
// This module never accepts live receipts, enables checkout, initiates payment or certifies revenue.
import { createHash } from 'node:crypto';

export const REHEARSAL_SCOPE = 'mainnet_hbar_fixture' as const;
const NETWORK = 'hedera:mainnet';
const ASSET = '0.0.0';
const ORDER = /^[a-zA-Z0-9_-]{1,64}$/;
const SERVICE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ACCOUNT = /^0\.0\.[1-9][0-9]{0,15}$/;
const TX = /^0\.0\.[1-9][0-9]{0,15}@[1-9][0-9]{0,11}\.[0-9]{9}$/;
const TIMESTAMP = /^([1-9][0-9]{0,11})\.[0-9]{9}$/;
const MAX_TINYBAR = 9223372036854775807n;

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const account = (v: unknown): v is string => typeof v === 'string' && ACCOUNT.test(v);
const tinybar = (v: unknown): v is string =>
  typeof v === 'string' && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) <= MAX_TINYBAR;
const safeSecond = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (record(v)) return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  const json = JSON.stringify(v);
  if (json === undefined) throw new TypeError('Expected JSON evidence');
  return json;
}
export const quoteSha256 = (quote: unknown) => createHash('sha256').update(canonical(quote)).digest('hex');

export type PinnedOffer = {
  index: number; orderId: string; serviceId: string; payTo: string; feePayer: string; amountAtomic: string;
  expiresUnixS: number; requiresInput: boolean; maxInputAtomic: string | null; quoteSha256: string;
};

// Each x402 offer must carry quote metadata whose hash, order, service, recipient and amount agree.
function pinnedOffer(term: unknown, index: number, orderId: string): PinnedOffer | null {
  if (!record(term) || term.scheme !== 'exact' || term.network !== NETWORK || term.asset !== ASSET ||
      !tinybar(term.amount) || !account(term.payTo) || !record(term.extra)) return null;
  const { extra } = term;
  const quote = extra.quote;
  if (extra.orderId !== orderId || !account(extra.feePayer) || !digest(extra.quoteSha256) || !record(quote)) return null;
  if (quote.order_id !== orderId || typeof quote.service_id !== 'string' || !SERVICE.test(quote.service_id) ||
      extra.serviceId !== quote.service_id || quote.network !== NETWORK || quote.asset !== ASSET ||
      quote.pay_to !== term.payTo || quote.fee_payer !== extra.feePayer ||
      quote.amount_atomic !== term.amount || !safeSecond(quote.expires_unix_s) ||
      typeof quote.requires_input !== 'boolean') return null;
  const maxInput = quote.max_input_atomic;
  if (quote.requires_input ? !tinybar(maxInput) : Object.hasOwn(quote, 'max_input_atomic')) return null;
  if (Object.keys(quote).length !== (quote.requires_input ? 10 : 9) || quoteSha256(quote) !== extra.quoteSha256) return null;
  return { index, orderId, serviceId: quote.service_id, payTo: term.payTo, feePayer: extra.feePayer, amountAtomic: term.amount,
    expiresUnixS: quote.expires_unix_s, requiresInput: quote.requires_input,
    maxInputAtomic: quote.requires_input ? maxInput as string : null, quoteSha256: extra.quoteSha256 };
}

export type BuyerBinding = {
  orderId: string; buyerAccount: string; feePayer: string; serviceId: string; quoteSha256: string;
};

function validBinding(b: unknown): b is BuyerBinding {
  return record(b) && typeof b.orderId === 'string' && ORDER.test(b.orderId) && account(b.buyerAccount) &&
    account(b.feePayer) && typeof b.serviceId === 'string' && SERVICE.test(b.serviceId) && digest(b.quoteSha256);
}

export type Readiness =
  | { status: 'quote_consistent'; purchase_enabled: false; offer: PinnedOffer }
  | { status: 'not_ready'; purchase_enabled: false; reason: string };

const notReady = (reason: string): Readiness => ({ status: 'not_ready', purchase_enabled: false, reason });

// Readiness never enables purchasing. It only reports whether an external buyer's binding
// selects exactly one internally consistent native HBAR offer that has not expired.
export function mainnetOrderReadiness(challenge: unknown, binding: unknown, nowUnixS: number): Readiness {
  if (!validBinding(binding)) return notReady('invalid_binding');
  if (!safeSecond(nowUnixS)) return notReady('invalid_clock');
  if (!record(challenge) || challenge.x402Version !== 2 || !Array.isArray(challenge.accepts) ||
      challenge.accepts.length < 1 || challenge.accepts.length > 8) return notReady('invalid_challenge');
  const offers: PinnedOffer[] = [];
  for (let i = 0; i < challenge.accepts.length; i++) {
    const offer = pinnedOffer(challenge.accepts[i], i, binding.orderId);
    if (!offer) return notReady('unpinned_offer');
    offers.push(offer);
  }
  if (new Set(offers.map(o => o.serviceId)).size !== offers.length) return notReady('ambiguous_offers');
  const offer = offers.find(o => o.serviceId === binding.serviceId);
  if (!offer || offer.quoteSha256 !== binding.quoteSha256 || offer.feePayer !== binding.feePayer) return notReady('binding_mismatch');
  if (binding.buyerAccount === offer.payTo || binding.feePayer === offer.payTo) return notReady('buyer_not_external');
  if (nowUnixS >= offer.expiresUnixS) return notReady('expired');
  return { status: 'quote_consistent', purchase_enabled: false, offer };
}

export type FixtureReceipt = {
  source: 'mirror_node_fixture'; authenticated: false; simulated: true; status: 'confirmed'; result: 'SUCCESS';
  network: typeof NETWORK; asset: typeof ASSET; transactionId: string; feePayer: string; payer: string;
  recipient: string; amountAtomic: string; memo: string; consensusTimestamp: string; ref: string;
};
export type FixtureFulfillment = {
  authenticated: false; simulated: true; orderId: string; serviceId: string;
  outputSha256: string; deliveredUnixS: number;
};
export type RehearsedRecord = {
  order_id: string; service_id: string; quote_sha256: string; network: typeof NETWORK; asset: typeof ASSET;
  amount_atomic: string;
  seller_reference_sha256: string; input_reference_sha256: string | null;
  reported_input_cost_atomic: string; modeled_margin_atomic: string; realized_margin_atomic: null; output_sha256: string;
  delivered_unix_s: number;
};
export type ResultStore = {
  byOrder(orderId: string): RehearsedRecord | undefined | Promise<RehearsedRecord | undefined>;
  byReference(receiptHash: string): RehearsedRecord | undefined | Promise<RehearsedRecord | undefined>;
  /** Atomic insert, rejecting reused order IDs or receipt hashes. */
  insertOnce(entry: RehearsedRecord): boolean | Promise<boolean>;
};
export type EvidenceDeps = {
  readReceiptFixture(observation: unknown): unknown | Promise<unknown>;
  readFulfillmentFixture(proof: unknown): unknown | Promise<unknown>;
  store: ResultStore;
};
export type RehearsalInput = {
  challenge: unknown; binding: unknown; sellerReceipt: unknown; inputReceipt?: unknown; scope: typeof REHEARSAL_SCOPE;
  fulfillment: unknown; quotedAtUnixS: number; builderAccounts: readonly string[];
};
export type Rehearsal =
  | { status: 'fixture_consistent'; replay: boolean; record: RehearsedRecord; scope: typeof REHEARSAL_SCOPE; purchase_enabled: false }
  | { status: 'rejected'; reason: string };

const reject = (reason: string): Rehearsal => ({ status: 'rejected', reason });

function consensusSecond(ts: string) {
  const m = TIMESTAMP.exec(ts);
  return m ? Number(m[1]) : null;
}

// The rehearsal only accepts explicitly simulated receipt fixtures.
function receipt(v: unknown): FixtureReceipt | null {
  if (!record(v) || v.source !== 'mirror_node_fixture' || v.authenticated !== false || v.simulated !== true ||
      v.status !== 'confirmed' || v.result !== 'SUCCESS' || v.network !== NETWORK || v.asset !== ASSET ||
      typeof v.transactionId !== 'string' || !TX.test(v.transactionId) || !account(v.feePayer) ||
      !v.transactionId.startsWith(v.feePayer + '@') || !account(v.payer) || !account(v.recipient) ||
      v.payer === v.recipient || !tinybar(v.amountAtomic) || typeof v.memo !== 'string' ||
      typeof v.consensusTimestamp !== 'string' || consensusSecond(v.consensusTimestamp) === null ||
      typeof v.ref !== 'string' || !v.ref.startsWith('https://')) return null;
  return v as FixtureReceipt;
}

function fulfillment(v: unknown): FixtureFulfillment | null {
  if (!record(v) || v.authenticated !== false || v.simulated !== true || typeof v.orderId !== 'string' ||
      typeof v.serviceId !== 'string' || !digest(v.outputSha256) || !safeSecond(v.deliveredUnixS)) return null;
  return v as FixtureFulfillment;
}

function sameRecord(a: RehearsedRecord, b: RehearsedRecord) {
  return canonical(a) === canonical(b);
}

// Check that the supplied receipt and delivery fixtures match the pinned quote.
export async function rehearseMainnetOrder(input: RehearsalInput, deps: EvidenceDeps): Promise<Rehearsal> {
  if (!record(input) || input.scope !== REHEARSAL_SCOPE || !deps || typeof deps.readReceiptFixture !== 'function' ||
      typeof deps.readFulfillmentFixture !== 'function' || !deps.store ||
      !Array.isArray(input.builderAccounts) || input.builderAccounts.length > 128 ||
      !input.builderAccounts.every(account)) return reject('invalid_request');
  const ready = mainnetOrderReadiness(input.challenge, input.binding, input.quotedAtUnixS);
  if (ready.status !== 'quote_consistent') return reject(ready.reason);
  const { offer } = ready;
  const binding = input.binding as BuyerBinding;
  if (input.builderAccounts.includes(binding.buyerAccount)) return reject('buyer_is_builder');

  let seller: FixtureReceipt | null;
  let expense: FixtureReceipt | null = null;
  let delivery: FixtureFulfillment | null;
  try {
    seller = receipt(await deps.readReceiptFixture(input.sellerReceipt));
    if (input.inputReceipt !== undefined) {
      expense = receipt(await deps.readReceiptFixture(input.inputReceipt));
      if (!expense) return reject('input_receipt_unverified');
    }
    delivery = fulfillment(await deps.readFulfillmentFixture(input.fulfillment));
  } catch { return reject('verifier_unavailable'); }
  if (!seller) return reject('seller_receipt_unverified');
  if (seller.payer !== binding.buyerAccount || seller.feePayer !== binding.feePayer ||
      seller.recipient !== offer.payTo || seller.amountAtomic !== offer.amountAtomic ||
      seller.memo !== offer.orderId) return reject('seller_receipt_mismatch');
  const paidAt = consensusSecond(seller.consensusTimestamp)!;
  if (paidAt < input.quotedAtUnixS || paidAt >= offer.expiresUnixS) return reject('payment_outside_quote');

  if (offer.requiresInput !== (expense !== null)) return reject('service_requirement_unmet');
  if (!delivery) return reject('fulfillment_unverified');
  if (delivery.orderId !== offer.orderId || delivery.serviceId !== offer.serviceId) return reject('fulfillment_mismatch');
  if (delivery.deliveredUnixS < paidAt || delivery.deliveredUnixS > offer.expiresUnixS) return reject('delivery_expired');

  let inputCost = 0n;
  if (expense) {
    if (expense.transactionId === seller.transactionId || expense.ref === seller.ref) return reject('receipt_not_distinct');
    if (expense.payer !== offer.payTo || expense.recipient === offer.payTo ||
        expense.recipient === binding.buyerAccount || input.builderAccounts.includes(expense.recipient) ||
        expense.memo !== offer.orderId ||
        BigInt(expense.amountAtomic) > BigInt(offer.maxInputAtomic!)) return reject('input_receipt_mismatch');
    const spentAt = consensusSecond(expense.consensusTimestamp)!;
    if (spentAt < input.quotedAtUnixS || spentAt >= offer.expiresUnixS ||
        spentAt > delivery.deliveredUnixS) return reject('input_outside_quote');
    inputCost = BigInt(expense.amountAtomic);
  }

  const entry: RehearsedRecord = {
    order_id: offer.orderId, service_id: offer.serviceId, quote_sha256: offer.quoteSha256,
    network: NETWORK, asset: ASSET,
    amount_atomic: offer.amountAtomic,
    seller_reference_sha256: quoteSha256(seller.transactionId),
    input_reference_sha256: expense ? quoteSha256(expense.transactionId) : null,
    reported_input_cost_atomic: inputCost.toString(),
    modeled_margin_atomic: (BigInt(offer.amountAtomic) - inputCost).toString(),
    realized_margin_atomic: null,
    output_sha256: delivery.outputSha256, delivered_unix_s: delivery.deliveredUnixS,
  };

  const consistent = (replay: boolean, record: RehearsedRecord): Rehearsal =>
    ({ status: 'fixture_consistent', scope: REHEARSAL_SCOPE, purchase_enabled: false, replay, record });
  const replay = async (): Promise<Rehearsal | null> => {
    const prior = await deps.store.byOrder(entry.order_id);
    if (prior) return sameRecord(prior, entry) ? consistent(true, prior)
      : reject('order_fixture_conflict');
    for (const tx of [entry.seller_reference_sha256, entry.input_reference_sha256]) {
      if (tx && await deps.store.byReference(tx)) return reject('receipt_fixture_replayed');
    }
    return null;
  };
  try {
    const earlier = await replay();
    if (earlier) return earlier;
    if (await deps.store.insertOnce(entry)) return consistent(false, entry);
    return (await replay()) ?? reject('store_conflict');
  } catch { return reject('store_unavailable'); }
}

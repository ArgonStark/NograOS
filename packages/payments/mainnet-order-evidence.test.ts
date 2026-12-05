import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  rehearseMainnetOrder, mainnetOrderReadiness, quoteSha256, REHEARSAL_SCOPE,
  type RehearsedRecord, type ResultStore, type RehearsalInput,
} from './mainnet-order-evidence.ts';

const SELLER = '0.0.5005';
const BUYER = '0.0.7007';
const FEE = '0.0.8008';
const VENDOR = '0.0.9009';
const NOW = 1_800_000_000;

function offer(serviceId: string, amount: string, requiresInput: boolean, extraQuote: object = {}) {
  const quote: Record<string, unknown> = { order_id: 'order-1', service_id: serviceId, network: 'hedera:mainnet',
    asset: '0.0.0', pay_to: SELLER, fee_payer: FEE, amount_atomic: amount, expires_unix_s: NOW + 120,
    requires_input: requiresInput, ...(requiresInput ? { max_input_atomic: '12500' } : {}), ...extraQuote };
  return { scheme: 'exact', network: 'hedera:mainnet', asset: '0.0.0', amount, payTo: SELLER,
    extra: { orderId: 'order-1', serviceId, feePayer: FEE, quote, quoteSha256: quoteSha256(quote) } };
}

const challenge = () => ({ x402Version: 2, accepts: [offer('text-inference', '15000', true), offer('summary', '9000', false)] });
const binding = (serviceId = 'text-inference') => ({ orderId: 'order-1', buyerAccount: BUYER, feePayer: FEE, serviceId,
  quoteSha256: challenge().accepts.find(o => o.extra.serviceId === serviceId)!.extra.quoteSha256 });

const receipt = (o: Record<string, unknown> = {}) => ({ source: 'mirror_node_fixture', authenticated: false, simulated: true,
  status: 'confirmed', result: 'SUCCESS', network: 'hedera:mainnet', asset: '0.0.0',
  transactionId: `${FEE}@${NOW + 5}.000000001`, feePayer: FEE, payer: BUYER, recipient: SELLER,
  amountAtomic: '15000', memo: 'order-1', consensusTimestamp: `${NOW + 6}.000000002`,
  ref: 'https://mainnet.mirrornode.hedera.com/api/v1/transactions/a', ...o });
const expense = (o: Record<string, unknown> = {}) => receipt({ transactionId: `${SELLER}@${NOW + 7}.000000003`,
  feePayer: SELLER, payer: SELLER, recipient: VENDOR, amountAtomic: '12500',
  consensusTimestamp: `${NOW + 8}.000000004`, ref: 'https://mainnet.mirrornode.hedera.com/api/v1/transactions/b', ...o });
const proof = (o: Record<string, unknown> = {}) => ({ authenticated: false, simulated: true, orderId: 'order-1',
  serviceId: 'text-inference', outputSha256: 'a'.repeat(64), deliveredUnixS: NOW + 30, ...o });

function memoryStore(): ResultStore & { rows: RehearsedRecord[] } {
  const rows: RehearsedRecord[] = [];
  return {
    rows,
    byOrder: id => rows.find(r => r.order_id === id),
    byReference: tx => rows.find(r => r.seller_reference_sha256 === tx || r.input_reference_sha256 === tx),
    insertOnce(entry) {
      if (rows.some(r => r.order_id === entry.order_id || r.seller_reference_sha256 === entry.seller_reference_sha256 ||
          (entry.input_reference_sha256 && r.input_reference_sha256 === entry.input_reference_sha256))) return false;
      rows.push(entry);
      return true;
    },
  };
}

// Fixture readers return the supplied observations without contacting a network.
const deps = (store = memoryStore()) => ({ store, readReceiptFixture: (o: unknown) => o, readFulfillmentFixture: (p: unknown) => p });

const input = (o: Partial<RehearsalInput> = {}): RehearsalInput => ({ scope: REHEARSAL_SCOPE, challenge: challenge(), binding: binding(),
  sellerReceipt: receipt(), inputReceipt: expense(), fulfillment: proof(), quotedAtUnixS: NOW,
  builderAccounts: [SELLER], ...o });

test('readiness selects a pinned multi-offer service and never enables purchase', () => {
  const r = mainnetOrderReadiness(challenge(), binding('summary'), NOW);
  assert.equal(r.status, 'quote_consistent');
  assert.equal(r.purchase_enabled, false);
  assert.equal(r.status === 'quote_consistent' && r.offer.amountAtomic, '9000');
});

test('readiness rejects unpinned, tampered, non-native or expired offers', () => {
  const tampered = challenge();
  tampered.accepts[0].amount = '1';
  assert.equal(mainnetOrderReadiness(tampered, binding(), NOW).status, 'not_ready');
  const metadata = challenge();
  (metadata.accepts[1].extra.quote as Record<string, unknown>).amount_atomic = '1';
  assert.deepEqual(mainnetOrderReadiness(metadata, binding(), NOW), { status: 'not_ready', purchase_enabled: false, reason: 'unpinned_offer' });
  const token = challenge();
  token.accepts[0].asset = '0.0.456858';
  assert.equal(mainnetOrderReadiness(token, binding(), NOW).status, 'not_ready');
  const testnet = challenge();
  testnet.accepts[0].network = 'hedera:testnet';
  assert.equal(mainnetOrderReadiness(testnet, binding(), NOW).status, 'not_ready');
  assert.deepEqual(mainnetOrderReadiness(challenge(), binding(), NOW + 120),
    { status: 'not_ready', purchase_enabled: false, reason: 'expired' });
  assert.equal(mainnetOrderReadiness(challenge(), { ...binding(), quoteSha256: 'b'.repeat(64) }, NOW).status, 'not_ready');
  assert.equal(mainnetOrderReadiness(challenge(), { ...binding(), feePayer: BUYER }, NOW).status, 'not_ready');
  assert.deepEqual(mainnetOrderReadiness(challenge(), { ...binding(), buyerAccount: SELLER }, NOW),
    { status: 'not_ready', purchase_enabled: false, reason: 'buyer_not_external' });
});

test('native HBAR receipt fixtures bind delivery and expose only a modeled margin', async () => {
  const d = deps();
  const r = await rehearseMainnetOrder(input(), d);
  assert.equal(r.status, 'fixture_consistent');
  if (r.status !== 'fixture_consistent') return;
  assert.equal(r.replay, false);
  assert.equal(r.purchase_enabled, false);
  assert.equal(r.scope, REHEARSAL_SCOPE);
  assert.equal(r.record.realized_margin_atomic, null);
  assert.ok(!JSON.stringify(r.record).includes(BUYER));
  assert.equal(r.record.amount_atomic, '15000');
  assert.equal(r.record.reported_input_cost_atomic, '12500');
  assert.equal(r.record.modeled_margin_atomic, '2500');
  assert.equal(r.record.output_sha256, 'a'.repeat(64));
  assert.equal(d.store.rows.length, 1);
});

test('replay is idempotent and conflicting evidence cannot rebill', async () => {
  const d = deps();
  const first = await rehearseMainnetOrder(input(), d);
  const again = await rehearseMainnetOrder(input(), d);
  assert.equal(again.status, 'fixture_consistent');
  assert.equal(again.status === 'fixture_consistent' && again.replay, true);
  assert.deepEqual(again.status === 'fixture_consistent' && again.record, first.status === 'fixture_consistent' && first.record);
  assert.deepEqual(await rehearseMainnetOrder(input({ fulfillment: proof({ outputSha256: 'c'.repeat(64) }) }), d),
    { status: 'rejected', reason: 'order_fixture_conflict' });
  assert.equal(d.store.rows.length, 1);
});

test('a receipt already used for another order is refused', async () => {
  const store = memoryStore();
  await rehearseMainnetOrder(input(), deps(store));
  store.rows[0] = { ...store.rows[0], order_id: 'other' };
  assert.deepEqual(await rehearseMainnetOrder(input(), deps(store)), { status: 'rejected', reason: 'receipt_fixture_replayed' });
});

test('no-input fixture excludes expense from the modeled margin', async () => {
  const r = await rehearseMainnetOrder(input({ binding: binding('summary'), inputReceipt: undefined,
    sellerReceipt: receipt({ amountAtomic: '9000' }), fulfillment: proof({ serviceId: 'summary' }) }), deps());
  assert.equal(r.status === 'fixture_consistent' && r.record.modeled_margin_atomic, '9000');
  assert.equal(r.status === 'fixture_consistent' && r.record.input_reference_sha256, null);
});

test('arbitrary evidence claiming to be live or authenticated is rejected', async () => {
  const cases: Array<[Partial<RehearsalInput>, string]> = [
    [{ sellerReceipt: receipt({ simulated: false }) }, 'seller_receipt_unverified'],
    [{ sellerReceipt: receipt({ authenticated: true }) }, 'seller_receipt_unverified'],
    [{ sellerReceipt: receipt({ status: 'pending' }) }, 'seller_receipt_unverified'],
    [{ sellerReceipt: receipt({ source: 'local' }) }, 'seller_receipt_unverified'],
    [{ inputReceipt: expense({ simulated: false }) }, 'input_receipt_unverified'],
    [{ fulfillment: proof({ authenticated: true }) }, 'fulfillment_unverified'],
    [{ fulfillment: proof({ simulated: false }) }, 'fulfillment_unverified'],
    [{ fulfillment: proof({ outputSha256: 'nothex' }) }, 'fulfillment_unverified'],
  ];
  for (const [o, reason] of cases) assert.deepEqual(await rehearseMainnetOrder(input(o), deps()), { status: 'rejected', reason });
});

test('fixture rejects builder wallets and payment inputs after delivery', async () => {
  const cases: Array<[Partial<RehearsalInput>, string]> = [
    [{ builderAccounts: [SELLER, BUYER] }, 'buyer_is_builder'],
    [{ builderAccounts: [SELLER, VENDOR] }, 'input_receipt_mismatch'],
    [{ inputReceipt: expense({ consensusTimestamp: `${NOW + 31}.000000004` }) }, 'input_outside_quote'],
    [{ scope: 'live' as never }, 'invalid_request'],
  ];
  for (const [o, reason] of cases) assert.deepEqual(await rehearseMainnetOrder(input(o), deps()), { status: 'rejected', reason });
});

test('original network, fee payer, amount, recipient, buyer and order are pinned', async () => {
  const cases: Array<[Partial<RehearsalInput>, string]> = [
    [{ sellerReceipt: receipt({ network: 'hedera:testnet' }) }, 'seller_receipt_unverified'],
    [{ sellerReceipt: receipt({ asset: '0.0.456858' }) }, 'seller_receipt_unverified'],
    [{ sellerReceipt: receipt({ feePayer: BUYER, transactionId: `${BUYER}@${NOW + 5}.000000001` }) }, 'seller_receipt_mismatch'],
    [{ sellerReceipt: receipt({ amountAtomic: '14999' }) }, 'seller_receipt_mismatch'],
    [{ sellerReceipt: receipt({ recipient: VENDOR }) }, 'seller_receipt_mismatch'],
    [{ sellerReceipt: receipt({ payer: '0.0.1234' }) }, 'seller_receipt_mismatch'],
    [{ sellerReceipt: receipt({ memo: 'order-2' }) }, 'seller_receipt_mismatch'],
    [{ sellerReceipt: receipt({ consensusTimestamp: `${NOW + 120}.000000000` }) }, 'payment_outside_quote'],
    [{ fulfillment: proof({ orderId: 'order-2' }) }, 'fulfillment_mismatch'],
    [{ fulfillment: proof({ serviceId: 'summary' }) }, 'fulfillment_mismatch'],
    [{ fulfillment: proof({ deliveredUnixS: NOW + 121 }) }, 'delivery_expired'],
  ];
  for (const [o, reason] of cases) assert.deepEqual(await rehearseMainnetOrder(input(o), deps()), { status: 'rejected', reason });
});

test('input expense must be distinct, seller-paid and match the service requirement', async () => {
  const cases: Array<[Partial<RehearsalInput>, string]> = [
    [{ inputReceipt: undefined }, 'service_requirement_unmet'],
    [{ inputReceipt: receipt() }, 'receipt_not_distinct'],
    [{ inputReceipt: expense({ payer: BUYER }) }, 'input_receipt_mismatch'],
    [{ inputReceipt: expense({ recipient: BUYER }) }, 'input_receipt_mismatch'],
    [{ inputReceipt: expense({ amountAtomic: '12501' }) }, 'input_receipt_mismatch'],
    [{ binding: binding('summary'), sellerReceipt: receipt({ amountAtomic: '9000' }),
      fulfillment: proof({ serviceId: 'summary' }) }, 'service_requirement_unmet'],
  ];
  for (const [o, reason] of cases) assert.deepEqual(await rehearseMainnetOrder(input(o), deps()), { status: 'rejected', reason });
});

test('verifier and store failures fail closed', async () => {
  const throwing = { ...deps(), readReceiptFixture: () => { throw Error('down'); } };
  assert.deepEqual(await rehearseMainnetOrder(input(), throwing), { status: 'rejected', reason: 'verifier_unavailable' });
  const broken = deps({ byOrder: () => { throw Error('x'); }, byReference: () => undefined, insertOnce: () => true } as never);
  assert.deepEqual(await rehearseMainnetOrder(input(), broken), { status: 'rejected', reason: 'store_unavailable' });
});

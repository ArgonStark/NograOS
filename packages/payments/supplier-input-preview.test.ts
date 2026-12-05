import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readRhizoCatalog, rhizoModel } from './rhizo-catalog.ts';
import { openSupplierFixtureJournal, recordSupplierFixtureReceipt } from './supplier-fixture-receipt.ts';
import { previewFixtureSupplier, readFixtureSupplierOffer, screenRhizoAdvertisement } from './supplier-input-preview.ts';

const now = 1796323954;
const native = { network: 'hedera:mainnet', asset: '0.0.0' };
const order = {
  order_id: 'sale-1', request: { ...native, order_id: 'sale-1', version: 1, max_amount_atomic: '10000', delivery_window_secs: 60 },
  snapshot: { mission_id: 'mission-sale-1', order_id: 'sale-1', status: 'quoted',
    guard: { decision: 'approved', reason: 'within_budget_and_deadline' }, steps: [{ status: 'quoted', at_unix_s: now - 4 }],
    quote: { ...native, amount_atomic: '6600', estimated_cost_atomic: '5500', estimated_seconds: 5, deadline_unix_s: now + 56 } },
};
const offerInput = {
  ...native, scope: 'fixture', provider: 'rhizo', model: rhizoModel, quote_id: 'quote-1', purchase_id: 'purchase-1',
  buyer: '0.0.91', recipient: '0.0.92', fee_payer: '0.0.93', amount_atomic: '400', buyer_fee_estimate_atomic: '100',
  offered_at_unix_s: now - 4, expires_at_unix_s: now + 30, delivery_seconds: 5, transaction_id: '0.0.93@1796323950.000000001',
};
const costs = { minimum_margin_bps: 1500, costs: { inference: '3800', compute: '900', fees: '300' } };
const makeOffer = (extra = {}) => readFixtureSupplierOffer(JSON.stringify({ ...offerInput, ...extra }));
const preview = (offer = makeOffer(), time = now, policy = costs) =>
  previewFixtureSupplier(JSON.stringify(order), JSON.stringify(policy), offer, time);

const rhizoEntry = { id: rhizoModel, pricing: { request: '0.003' }, architecture: { input_modalities: ['text', 'image'] },
  rhizo: { kind: 'chat', networks: ['testnet', 'mainnet'], payment_assets: ['USDC', 'HBAR'], hbar_margin: '0.02',
    request_by_network: { testnet: '0.001', mainnet: '0.003' } } };

test('only the fixed public Rhizo catalog receives a GET with an empty body and no credential', async () => {
  const calls: Request[] = [];
  const result = await readRhizoCatalog(async request => {
    calls.push(request);
    return Response.json({ object: 'list', data: [rhizoEntry] });
  });
  assert.equal(calls.length, 1);
  const request = calls[0];
  assert.equal(request.url, 'https://api.rhizo.reza.dev/v1/models');
  assert.equal(request.method, 'GET');
  assert.equal(request.body, null);
  assert.equal(request.credentials, 'omit');
  assert.equal(request.redirect, 'error');
  assert.deepEqual([...request.headers], [['accept', 'application/json']]);
  assert.equal(result.status, 'advertised');
  assert.deepEqual(result.price, { advertised_usd_per_request: '0.003', advertised_hbar_markup: '0.02' });
  assert.equal(result.amount_atomic, null);
  assert.equal(result.downstream_use, 'unconfirmed');
});

test('catalog rejects redirects, oversized and stalled responses, duplicates and incompatible payment metadata', async () => {
  const list = (data: unknown[]) => Response.json({ object: 'list', data });
  for (const read of [
    async () => Response.redirect('https://fixture.invalid'),
    async () => new Response(' '.repeat(256 * 1024 + 1), { headers: { 'Content-Type': 'application/json' } }),
    async () => new Promise<Response>(() => {}),
    async () => list([rhizoEntry, rhizoEntry]),
    async () => list([{ ...rhizoEntry, rhizo: { ...rhizoEntry.rhizo, payment_assets: ['USDC'] } }]),
  ]) {
    assert.equal((await readRhizoCatalog(read, 25)).status, 'unavailable');
  }
});

test('principal, buyer fee, delivery time and the existing margin floor produce accept, reprice and deny', () => {
  assert.deepEqual(preview().estimate, { minimum_sale_atomic: '6471', total_cost_atomic: '5500',
    estimated_contribution_atomic: '1100', sale_price_atomic: '6600', sale_ceiling_atomic: '10000' });
  assert.equal(preview().decision, 'accept');
  assert.equal(preview(makeOffer({ amount_atomic: '600', buyer_fee_estimate_atomic: '0' })).decision, 'accept');
  assert.equal(preview(makeOffer({ amount_atomic: '600' })).decision, 'reprice');
  assert.equal(preview(makeOffer({ amount_atomic: '3900' })).reason, 'above_buyer_ceiling');
  assert.equal(preview(makeOffer({ expires_at_unix_s: now })).reason, 'supplier_quote_expired');
  assert.equal(preview(makeOffer({ offered_at_unix_s: now + 1 })).reason, 'supplier_quote_not_yet_valid');
  assert.equal(preview(makeOffer({ delivery_seconds: 52 })).reason, 'insufficient_delivery_time');
  assert.equal(preview(makeOffer({ purchase_id: 'sale-1' })).reason, 'supplier_id_conflicts_with_sale');
  assert.equal(preview(makeOffer({ amount_atomic: '9223372036854775807' })).reason, 'supplier_total_outside_native_hbar_range');
  assert.equal(preview(makeOffer(), now, { ...costs, costs: { ...costs.costs, fees: null } }).decision, 'deny');
  assert.throws(() => makeOffer({ customer_payload: 'private fixture text' }), /Invalid fixture supplier offer/);
  assert.throws(() => makeOffer({ scope: 'live' }), /Invalid fixture supplier offer/);
});

test('nominal USD and HBAR markup can screen the sale using independent FX while the live supplier stays closed', async () => {
  const catalog = await readRhizoCatalog(async () => Response.json({ object: 'list', data: [rhizoEntry] }));
  const rate = { unit: 'tinybar_per_usd_micro', numerator: '2000', denominator: '1',
    observed_at_unix_s: now - 1, valid_until_unix_s: now + 30 };
  const screen = (value: object) => screenRhizoAdvertisement(JSON.stringify(order), JSON.stringify(costs),
    JSON.stringify(value), catalog, now);
  assert.deepEqual(screen(rate).indicative_estimate, { supplier_atomic: '6120000', total_cost_atomic: '6125000',
    minimum_sale_atomic: '7205883', pricing_guidance: 'reject', rate_valid_until_unix_s: now + 30 });
  assert.equal(screen({ ...rate, numerator: '1' }).indicative_estimate?.pricing_guidance, 'reprice');
  assert.equal(screen({ ...rate, numerator: '1' }).decision, 'deny');
  assert.equal(screen({ ...rate, valid_until_unix_s: now }).reason, 'conversion_rate_unavailable');
});

const artifact = Buffer.from('Synthetic categorization rubric for a public sample.');
const digest = createHash('sha256').update(artifact).digest('hex');
const receipt = JSON.stringify({ scope: 'fixture', quote_id: offerInput.quote_id, purchase_id: offerInput.purchase_id,
  transaction_id: offerInput.transaction_id, artifact_sha256: digest });
const row = { transaction_id: '0.0.93-1796323950-000000001', consensus_timestamp: '1796323951.000000001',
  result: 'SUCCESS', name: 'CRYPTOTRANSFER', nonce: 0, scheduled: false, parent_consensus_timestamp: null,
  memo_base64: Buffer.from(offerInput.purchase_id).toString('base64'), charged_tx_fee: 7,
  token_transfers: [], nft_transfers: [], staking_reward_transfers: [], assessed_custom_fees: [], transfers: [
    { account: offerInput.buyer, is_approval: false, amount: -400 },
    { account: offerInput.recipient, is_approval: false, amount: 400 },
    { account: offerInput.fee_payer, is_approval: false, amount: -7 },
    { account: '0.0.98', is_approval: false, amount: 7 },
  ] };
const mirror = (overrides = {}) => JSON.stringify({ transactions: [{ ...row, ...overrides }] });

test('receipt import checks exact input and principal, then recovers a committed receipt after timeout and restart', async t => {
  const work = mkdtempSync(join(tmpdir(), 'supplier-fixture-receipt-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const path = join(work, 'receipts.sqlite3');
  const journal = openSupplierFixtureJournal(path);
  const offer = makeOffer();
  const firstPreview = preview(offer);
  try {
    assert.equal((await recordSupplierFixtureReceipt(journal, firstPreview, offer, receipt, Buffer.from('modified'), mirror())).status,
      'receipt_mismatch');
    assert.equal((await recordSupplierFixtureReceipt(journal, firstPreview, offer, receipt, artifact,
      mirror({ memo_base64: Buffer.from('another').toString('base64') }))).status, 'receipt_unverified');
    assert.equal((await recordSupplierFixtureReceipt(journal, firstPreview, offer, receipt, artifact,
      mirror({ consensus_timestamp: `${offer.expiresAt}.000000001` }))).status, 'receipt_outside_offer_window');
    const underfunded = makeOffer({ buyer_fee_estimate_atomic: '900' });
    assert.equal((await recordSupplierFixtureReceipt(journal, firstPreview, underfunded, receipt, artifact, mirror())).status,
      'receipt_mismatch');
    assert.equal((await recordSupplierFixtureReceipt(journal, preview(underfunded), underfunded, receipt, artifact, mirror())).status,
      'purchase_not_accepted');
    await assert.rejects(async () => {
      const saved = await recordSupplierFixtureReceipt(journal, firstPreview, offer, receipt, artifact, mirror());
      assert.equal(saved.status, 'recorded');
      throw new Error('simulated timeout after durable write');
    }, /timeout after durable write/);
  } finally { journal.close(); }
  const restarted = openSupplierFixtureJournal(path);
  try {
    const recovered = await recordSupplierFixtureReceipt(restarted, preview(offer, offer.expiresAt), offer, receipt, artifact, '');
    assert.equal(recovered.status, 'replayed');
    assert.equal(recovered.receipt.principal_atomic, '400');
    assert.equal(recovered.receipt.classification, 'fixture');
    assert.equal(recovered.receipt.cost_item, undefined);
    assert.ok(!JSON.stringify(recovered).includes(artifact.toString()));
    const changed = makeOffer({ buyer_fee_estimate_atomic: '0' });
    assert.equal((await recordSupplierFixtureReceipt(restarted, preview(changed), changed, receipt, artifact, mirror())).status,
      'receipt_conflict');
    const alias = makeOffer({ purchase_id: 'alias' });
    const aliasedReceipt = JSON.stringify({ ...JSON.parse(receipt), purchase_id: alias.purchaseId });
    assert.equal((await recordSupplierFixtureReceipt(restarted, preview(alias), alias, aliasedReceipt, artifact,
      mirror({ memo_base64: Buffer.from('alias').toString('base64') }))).status, 'receipt_conflict');
    const sameQuote = makeOffer({ purchase_id: 'another-purchase', transaction_id: '0.0.93@1796323950.000000002' });
    const secondReceipt = JSON.stringify({ ...JSON.parse(receipt), purchase_id: sameQuote.purchaseId,
      transaction_id: sameQuote.transactionId });
    assert.equal((await recordSupplierFixtureReceipt(restarted, preview(sameQuote), sameQuote, secondReceipt, artifact,
      mirror({ memo_base64: Buffer.from(sameQuote.purchaseId).toString('base64'),
        transaction_id: '0.0.93-1796323950-000000002' }))).status, 'receipt_conflict');
    assert.equal(restarted.prepare('SELECT count(*) AS count FROM fixture_supplier_receipts').get()?.count, 1);
  } finally { restarted.close(); }
  const ordersPath = join(work, 'orders.sqlite3');
  const orders = new DatabaseSync(ordersPath);
  orders.exec('CREATE TABLE admissions(order_id TEXT PRIMARY KEY)');
  orders.close();
  assert.throws(() => openSupplierFixtureJournal(ordersPath), /dedicated supplier fixture journal/);
});

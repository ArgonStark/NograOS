import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rhizoModel } from './rhizo-catalog.ts';
import { decideSupplierOffers } from './supplier-offer-decision.ts';
import { discoverSupplierOffers } from './supplier-offer-discovery.ts';

const now = 1796323954;
const native = { network: 'hedera:mainnet', asset: '0.0.0' };
const orderId = 'private-sale-354';
const order = {
  order_id: orderId, request: { ...native, order_id: orderId, version: 1, max_amount_atomic: '10000', delivery_window_secs: 60 },
  snapshot: { mission_id: `mission-${orderId}`, order_id: orderId, status: 'quoted',
    guard: { decision: 'approved', reason: 'within_budget_and_deadline' }, steps: [{ status: 'quoted', at_unix_s: now - 4 }],
    quote: { ...native, amount_atomic: '6600', estimated_cost_atomic: '5500', estimated_seconds: 5, deadline_unix_s: now + 56 } },
};
const admission = JSON.stringify(order);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const baseCosts = { minimum_margin_bps: 1500, costs: { inference: '3800', compute: '900', fees: '300' } };
const basePolicy = { version: 1, scope: 'fixture', admission_sha256: digest(admission), supplier_budget_atomic: '600',
  local: { basis: 'fixture', observed_at_unix_s: now - 5, valid_until_unix_s: now + 40,
    input_cost_atomic: '550', delivery_seconds: 10 } };
const quote = (provider: 'rhizo' | 'hol', overrides: Record<string, unknown> = {}) => JSON.stringify({
  ...native, version: 1, basis: 'fixture', provider,
  supplier: provider === 'rhizo' ? rhizoModel : 'uaid:aid:private-supplier-id', purpose: 'public_extraction_rubric',
  data_scope: 'public_only', admission_sha256: digest(admission), amount_atomic: '400', buyer_fee_atomic: '100',
  offered_at_unix_s: now - 2, expires_at_unix_s: now + 30, delivery_seconds: 5,
  recipient: '0.0.392', fee_payer: '0.0.393', source_url: 'https://fixture.invalid/private-offer', ...overrides,
});
const permit = (provider: 'rhizo' | 'hol', text: string, overrides: Record<string, unknown> = {}) => ({
  provider, offer_sha256: digest(text), valid_until_unix_s: now + 20, purchase_allowed: true,
  data_scope: 'public_only', data_consent_ref: 'https://fixture.invalid/private-consent', commercial_use_allowed: true,
  commercial_terms_url: 'https://fixture.invalid/private-terms', native_hbar_accepted: true,
  hbar_acceptance_url: 'https://fixture.invalid/private-hbar-review', ...overrides,
});
const decide = (offers: (string | null)[], overrides: Record<string, unknown> = {}, cost: object = baseCosts, at = now) =>
  decideSupplierOffers(admission, JSON.stringify(cost), JSON.stringify({ ...basePolicy, ...overrides }), offers, at);

test('chooses the eligible alternative over a discounted unapproved quote and the higher local cost', () => {
  const discount = quote('rhizo', { amount_atomic: '1' });
  const valid = quote('hol');
  const policy = { approvals: [permit('hol', valid), permit('rhizo', discount, { purchase_allowed: false })] };
  const result = decide([valid, discount], policy);
  assert.deepEqual(result, decide([discount, valid], policy));
  assert.equal(result.selected, 'hol');
  assert.deepEqual(result.candidates.map(item => [item.candidate, item.decision, item.reason]), [
    ['local', 'accept', 'price_meets_minimum'], ['rhizo', 'deny', 'owner_approval_missing'], ['hol', 'accept', 'price_meets_minimum'],
  ]);
  assert.deepEqual(result.candidates[2].estimate, { principal_atomic: '400', buyer_fee_atomic: '100', delivery_seconds: 5,
    valid_until_unix_s: now + 20, input_cost_atomic: '500', total_cost_atomic: '5500', minimum_sale_atomic: '6471',
    estimated_contribution_atomic: '1100' });
  assert.equal(result.spend_authorized, false);
  assert.equal(result.settlement, 'not_checked');
  assert.equal(result.realized_profit_atomic, null);
  for (const privateValue of [orderId, 'private-supplier-id', '0.0.392', 'fixture.invalid', digest(valid)]) {
    assert.ok(!JSON.stringify(result).includes(privateValue));
  }
});

test('local fallback survives missing, malformed, duplicate or purely advertised external options', () => {
  const valid = quote('rhizo');
  const ad = JSON.stringify({ provider: 'hol', version: 1, basis: 'advertisement' });
  for (const offered of [[], [null, ad], [valid, valid], [valid, ad]]) {
    assert.equal(decide(offered).selected, 'local');
  }
  assert.equal(decide([valid, valid], { approvals: [permit('rhizo', valid)] }).candidates[1].reason, 'duplicate_supplier_offers');
  assert.equal(decide([valid], { ...basePolicy, scope: 'operator_reviewed', approvals: [permit('rhizo', valid)] })
    .candidates[1].reason, 'exact_quote_unavailable');
  const tie = quote('rhizo', { amount_atomic: '450' });
  assert.equal(decide([tie], { approvals: [permit('rhizo', tie)] }).selected, 'local');
});

test('operator-reviewed evidence yields a handoff without spend permission or fixture promotion', () => {
  const archived = quote('rhizo', { basis: 'provider_exact_quote', source_url: 'https://api.rhizo.reza.dev/v1/chat/completions' });
  const reviewed = decide([archived], { scope: 'operator_reviewed', local: { bad: true },
    approvals: [permit('rhizo', archived)] });
  assert.equal(reviewed.scope, 'operator_reviewed');
  assert.equal(reviewed.candidates[0].reason, 'local_evidence_invalid');
  assert.equal(reviewed.selected, 'rhizo');
  assert.equal(reviewed.spend_authorized, false);
  assert.equal(reviewed.realized_profit_atomic, null);
});

test('network, asset, admission digest, exact bytes and original deadlines all gate a quote', () => {
  const base = quote('rhizo');
  const cases: [string, string, string, number?][] = [
    [quote('rhizo', { network: 'hedera:testnet' }), 'same', 'wrong_network_or_asset'],
    [quote('rhizo', { asset: '0.0.81' }), 'same', 'wrong_network_or_asset'],
    [quote('rhizo', { admission_sha256: digest('another sale') }), 'same', 'quote_admission_mismatch'],
    [quote('rhizo', { expires_at_unix_s: now }), 'same', 'supplier_quote_expired'],
    [quote('rhizo', { delivery_seconds: 52 }), 'same', 'insufficient_delivery_time'],
    [base + '\n', base, 'quote_digest_mismatch'],
    [base, base, 'owner_approval_expired', now + 20],
  ];
  for (const [offer, approved, reason, time] of cases) {
    assert.equal(decide([offer], { approvals: [permit('rhizo', approved === 'same' ? offer : approved)] }, baseCosts, time)
      .candidates[1].reason, reason);
  }
  const staleAdmission = decideSupplierOffers(admission + '\n', JSON.stringify(baseCosts), JSON.stringify(basePolicy), [base], now);
  assert.equal(staleAdmission.reason, 'admission_digest_mismatch');
  assert.equal(decide([base], {}, baseCosts, now + 56).reason, 'guard_deadline_exhausted');
});

test('review requirements and the joint owner budget include the buyer fee', () => {
  const valid = quote('rhizo');
  for (const [overrides, reason] of [
    [{ data_consent_ref: null }, 'data_consent_missing'],
    [{ commercial_use_allowed: false }, 'commercial_terms_missing'],
    [{ native_hbar_accepted: false }, 'native_hbar_acceptance_missing'],
  ] as const) {
    assert.equal(decide([valid], { approvals: [permit('rhizo', valid, overrides)] }).candidates[1].reason, reason);
  }
  for (const budget of ['0', '499']) {
    assert.equal(decide([valid], { supplier_budget_atomic: budget, approvals: [permit('rhizo', valid)] }).candidates[1].reason,
      'above_owner_budget');
  }
  assert.equal(decide([valid], { supplier_budget_atomic: '500', approvals: [permit('rhizo', valid)] }).selected, 'rhizo');
  const huge = quote('rhizo', { amount_atomic: '9223372036854775807' });
  assert.equal(decide([huge], { supplier_budget_atomic: '9223372036854775807', approvals: [permit('rhizo', huge)] })
    .candidates[1].reason, 'above_owner_budget');
});

test('reprice is a new quote proposal and unaffordable or unknown economics select nothing', () => {
  const valid = quote('hol', { amount_atomic: '520' });
  const policy = { local: { ...basePolicy.local, input_cost_atomic: '800' }, approvals: [permit('hol', valid)], supplier_budget_atomic: '700' };
  const repriced = decide([valid], policy);
  assert.equal(repriced.decision, 'reprice');
  assert.equal(repriced.reprice_candidate, 'hol');
  assert.equal(repriced.selected, null);
  const tooMuch = decide([valid], policy, { ...baseCosts, costs: { ...baseCosts.costs, fees: '4000' } });
  assert.equal(tooMuch.decision, 'deny');
  assert.equal(tooMuch.reason, 'no_profitable_option');
  assert.equal(tooMuch.selected, null);
  const unknown = decide([valid], policy, { ...baseCosts, costs: { ...baseCosts.costs, fees: null } });
  assert.equal(unknown.candidates.find(item => item.candidate === 'hol')?.reason, 'unknown_costs');
  assert.equal(decide([valid], policy, { costs: baseCosts.costs }).reason, 'invalid_margin_or_cost_policy');
});

const unitPolicy = {
  units: 4, max_age_seconds: 10,
  local: { basis: 'fixture', observed_at_unix_s: now - 5, valid_until_unix_s: now + 40,
    delivery_seconds: 10, capacity_units: 4, unit_cost_atomic: '150' },
};
const unitPrice = { units: 4, capacity_units: 8, unit_price_atomic: '100', fee_bps: 1, fixed_fee_atomic: '2' };
const unitQuote = (overrides: Record<string, unknown> = {}) => quote('rhizo', {
  amount_atomic: '400', buyer_fee_atomic: '3', pricing: unitPrice, ...overrides,
});

test('the existing CLI ranks exact unit quotes with one rounded fee per order and reports only estimates', t => {
  const folder = mkdtempSync(join(tmpdir(), 'supplier-unit-decision-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const files = ['admission', 'costs', 'policy', 'offer'].map(name => join(folder, name + '.json'));
  const offered = unitQuote();
  const policy = { ...basePolicy, ...unitPolicy, supplier_budget_atomic: '403', approvals: [permit('rhizo', offered)] };
  [admission, JSON.stringify(baseCosts), JSON.stringify(policy), offered].forEach((value, i) => writeFileSync(files[i], value));
  const module = fileURLToPath(new URL('./supplier-input-cli.ts', import.meta.url));
  const clock = 'data:text/javascript,' + encodeURIComponent(`Date.now = () => ${now}000;`);
  const run = () => {
    const child = spawnSync(process.execPath, ['--import', clock, module, 'decide', ...files],
      { encoding: 'utf8', env: { NODE_NO_WARNINGS: '1' } });
    assert.ifError(child.error);
    assert.equal(child.stderr, '');
    assert.equal(child.status, 0);
    return JSON.parse(child.stdout);
  };
  const report = run();
  assert.deepEqual(report, run());
  assert.equal(report.units, 4);
  assert.equal(report.selected, 'rhizo');
  assert.equal(report.candidates[0].estimate.input_cost_atomic, '600');
  assert.deepEqual(report.candidates[1].estimate, {
    principal_atomic: '400', buyer_fee_atomic: '3', input_cost_atomic: '403', delivery_seconds: 5,
    valid_until_unix_s: now + 9, total_cost_atomic: '5403', minimum_sale_atomic: '6357',
    estimated_contribution_atomic: '1197',
  });
  assert.equal(report.spend_authorized, false);
  assert.equal(report.realized_profit_atomic, null);
  assert.equal(report.settlement, 'not_checked');
  assert.doesNotMatch(JSON.stringify(report), /private-sale|fixture.invalid|0\.0\.39[23]/);
});

test('metered routes reject mismatched quantities, proof and private data without losing local fallback', () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ pricing: { ...unitPrice, units: 3 } }, 'quote_quantity_mismatch'],
    [{ pricing: { ...unitPrice, capacity_units: 3 } }, 'insufficient_supplier_capacity'],
    [{ pricing: { ...unitPrice, unit_price_atomic: '101' } }, 'quote_unit_price_mismatch'],
    [{ buyer_fee_atomic: '2' }, 'quote_unit_price_mismatch'],
    [{ pricing: { ...unitPrice, fee_bps: 10001 } }, 'invalid_unit_pricing'],
    [{ pricing: { ...unitPrice, unit_price_atomic: '9223372036854775807' } }, 'quote_unit_price_mismatch'],
    [{ pricing: null }, 'invalid_unit_pricing'],
    [{ basis: 'unsigned_preview' }, 'exact_quote_unavailable'],
    [{ data_scope: 'confidential' }, 'data_scope_not_permitted'],
  ];
  for (const [changes, reason] of cases) {
    const offered = unitQuote(changes);
    const report = decide([offered], { ...unitPolicy, approvals: [permit('rhizo', offered)] });
    assert.equal(report.candidates[1].reason, reason);
    assert.equal(report.selected, 'local');
  }
  const offer = unitQuote();
  assert.equal(decide([offer], unitPolicy).candidates[1].reason, 'owner_approval_missing');
  assert.equal(decide([offer], { ...unitPolicy, supplier_budget_atomic: '402',
    approvals: [permit('rhizo', offer)] }).candidates[1].reason, 'above_owner_budget');
  assert.equal(decide([offer + '\n'], { ...unitPolicy, approvals: [permit('rhizo', offer)] })
    .candidates[1].reason, 'quote_digest_mismatch');
  assert.equal(decide([offer], { ...unitPolicy, local: { ...unitPolicy.local, capacity_units: 3 } })
    .candidates[0].reason, 'insufficient_local_capacity');
  assert.throws(() => decide([offer], { ...unitPolicy, max_age_seconds: 0 }), /Invalid supplier review policy/);
});

test('metered eligibility expires at the reported cutoff and equal costs prefer quicker eligible delivery', () => {
  const offer = unitQuote({ pricing: { ...unitPrice, unit_price_atomic: '150', fee_bps: 0, fixed_fee_atomic: '0' },
    amount_atomic: '600', buyer_fee_atomic: '0' });
  const policy = { ...unitPolicy, approvals: [permit('rhizo', offer)] };
  const atCutoff = decide([offer], policy, baseCosts, now + 8);
  assert.equal(atCutoff.selected, 'rhizo');
  assert.equal(atCutoff.candidates[0].reason, 'stale_local_measurement');
  assert.equal(atCutoff.candidates[1].estimate?.valid_until_unix_s, now + 9);
  const stale = decide([offer], policy, baseCosts, now + 9);
  assert.equal(stale.candidates[1].reason, 'stale_supplier_quote');
  assert.equal(stale.selected, null);
  assert.equal(decide([offer], policy).selected, 'rhizo');
  assert.equal(decide([offer], { ...policy, local: { ...policy.local, delivery_seconds: 5 } }).selected, 'local');
  assert.equal(decide([offer], { ...policy, local: { ...policy.local, delivery_seconds: 4 } }).selected, 'local');
});

test('reads only anonymous directory and catalog GETs through loopback and keeps prices advertised', async t => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.method + ' ' + request.url);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['content-length'], undefined);
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({ object: 'list', data: [{ id: rhizoModel, architecture: { input_modalities: ['text'] },
        rhizo: { kind: 'chat', request_by_network: { mainnet: '0.003' }, hbar_margin: '0.02', networks: ['mainnet'],
          payment_assets: ['HBAR'] } }] }));
    } else {
      response.end(JSON.stringify({ total: 1, hits: [{ uaid: 'uaid:aid:private-endpoint-id',
        metadata: { payments: { protocols: { x402: { priceUsdc: 0, paymentNetwork: 'base', paymentToken: 'USDC' } } } } }] }));
    }
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origins: string[] = [];
  const observed = await discoverSupplierOffers(async (value, init) => {
    const request = new Request(value, init);
    const upstream = new URL(request.url);
    origins.push(upstream.origin);
    const loopback = new URL(upstream.pathname + upstream.search, `http://127.0.0.1:${address.port}`);
    const response = await fetch(new Request(loopback, request));
    // The test transport rewrites the URL. Give the production parser the
    // fixture HTTP response without that rewrite being treated as a redirect.
    return new Response(response.body, { status: response.status, headers: response.headers });
  });
  assert.deepEqual(origins.sort(), ['https://api.rhizo.reza.dev', 'https://hol.org']);
  assert.deepEqual(seen.sort(), ['GET /registry/api/v1/search?q=evidence+extraction&limit=2&includeAggregations=false', 'GET /v1/models']);
  assert.equal(observed.candidates[0].advertised_price?.advertised_usd_per_request, '0.003');
  assert.equal(observed.candidates[1].listings?.[0].advertised_price?.amount, 0);
  assert.ok(observed.candidates.every(entry => entry.exact_hbar_quote === null));
  assert.ok(!JSON.stringify(observed).includes('private-endpoint-id'));
});

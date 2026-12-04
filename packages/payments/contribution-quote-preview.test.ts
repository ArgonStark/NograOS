import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const options = { env: { NODE_NO_WARNINGS: '1' }, timeout: 5000 };
const cli = fileURLToPath(new URL('./contribution-quote-preview.ts', import.meta.url));
const costs = JSON.parse(await readFile(new URL('./fixtures/contribution-quote-costs.json', import.meta.url), 'utf8'));
const orderId = 'sample-001';
const native = { network: 'hedera:mainnet', asset: '0.0.0' };

function admitted(at = Math.floor(Date.now() / 1000)) {
  return {
    order_id: orderId,
    request: { version: 1, order_id: orderId, ...native, max_amount_atomic: '10000', delivery_window_secs: 60 },
    snapshot: {
      order_id: orderId, mission_id: 'mission-sample-001', status: 'quoted',
      guard: { decision: 'approved', reason: 'within_budget_and_deadline' },
      steps: [{ status: 'quoted', at_unix_s: at }], worker: null, receipt: null,
      quote: { ...native, amount_atomic: '6600', estimated_cost_atomic: '5500', estimated_seconds: 5,
        deadline_unix_s: at + 60 },
    },
  };
}

async function preview(t: TestContext, admission: object, policy: object = costs, nowMs?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'quote-contribution-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const evidence = join(dir, 'admission.json');
  const assumptions = join(dir, 'costs.json');
  await writeFile(evidence, JSON.stringify(admission));
  await writeFile(assumptions, JSON.stringify(policy));
  const clock = nowMs === undefined ? [] : [
    '--import', `data:text/javascript,${encodeURIComponent(`Date.now = () => ${nowMs};`)}`,
  ];
  const { stdout } = await run(process.execPath, [...clock, cli, evidence, assumptions], options);
  assert.equal(await readFile(evidence, 'utf8'), JSON.stringify(admission));
  assert.equal(await readFile(assumptions, 'utf8'), JSON.stringify(policy));
  return JSON.parse(stdout);
}

test('importing the shared estimation module is silent and quoting costs gives a deterministic result', async () => {
  const moduleUrl = new URL('./contribution-estimate.ts', import.meta.url).href;
  const script = `
    const { estimateQuoteContribution } = await import(${JSON.stringify(moduleUrl)});
    const costs = ${JSON.stringify(JSON.stringify(costs))};
    const initial = estimateQuoteContribution('6600', '10000', costs);
    const repeated = estimateQuoteContribution('6600', '10000', costs);
    if (initial.estimated_contribution_atomic !== '1100' || JSON.stringify(initial) !== JSON.stringify(repeated)) {
      process.exitCode = 1;
    }
  `;
  const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '--eval', script], options);
  assert.equal(stdout + stderr, '');
});

test('uses the admitted order, quote, ceiling and deadline with the four cost estimates', async t => {
  const row = admitted();
  const result = await preview(t, row);
  assert.equal(result.kind, 'quote_contribution_preview');
  assert.equal(result.order_id, orderId);
  assert.equal(result.deadline_unix_s, row.snapshot.quote.deadline_unix_s);
  assert.equal(result.proposed_amount_atomic, '6600');
  assert.equal(result.max_amount_atomic, '10000');
  assert.equal(result.estimated_total_cost_atomic, '5500');
  assert.equal(result.estimated_contribution_atomic, '1100');
  assert.equal(result.minimum_contribution_atomic, '990');
  assert.equal(result.budget_status, 'within_budget');
  assert.equal(result.decision, 'meets_minimum');
  assert.deepEqual(result.pricing_guidance, {
    action: 'accept', minimum_price_atomic: '6471', reason: 'price_meets_minimum',
  });
});

test('quote fee assumptions can yield missing costs or an insufficient margin', async t => {
  const row = admitted();
  const missing = await preview(t, row, { ...costs, costs: { ...costs.costs, fees: null } });
  assert.equal(missing.budget_status, 'within_budget');
  assert.equal(missing.estimated_contribution_atomic, null);
  assert.deepEqual(missing.unknown_costs, { fees: 'missing_cost' });
  assert.equal(missing.decision, 'unknown');
  assert.deepEqual(missing.pricing_guidance, {
    action: 'unknown', minimum_price_atomic: null, reason: 'unknown_costs',
  });
  const inadequate = await preview(t, row, { ...costs, minimum_margin_bps: 1667 });
  assert.equal(inadequate.estimated_contribution_atomic, '1100');
  assert.equal(inadequate.decision, 'below_minimum');
});

test('reprices at the rounded-up buyer ceiling and rejects a floor one tinybar higher', async t => {
  const row = admitted();
  const policy = { ...costs, minimum_margin_bps: 1667 };
  const atCeiling = await preview(t, { ...row, request: { ...row.request, max_amount_atomic: '6601' } }, policy);
  assert.equal(atCeiling.proposed_amount_atomic, '6600');
  assert.equal(atCeiling.decision, 'below_minimum');
  assert.deepEqual(atCeiling.pricing_guidance, {
    action: 'reprice', minimum_price_atomic: '6601', reason: 'minimum_within_ceiling',
  });

  const aboveCeiling = await preview(t, { ...row, request: { ...row.request, max_amount_atomic: '6600' } }, policy);
  assert.deepEqual(aboveCeiling.pricing_guidance, {
    action: 'reject', minimum_price_atomic: '6601', reason: 'above_buyer_ceiling',
  });
  const atPrice = await preview(t, { ...row, request: { ...row.request, max_amount_atomic: '6600' } }, {
    minimum_margin_bps: 0, costs: { ...costs.costs, supplier: '1600' },
  });
  assert.deepEqual(atPrice.pricing_guidance, {
    action: 'accept', minimum_price_atomic: '6600', reason: 'price_meets_minimum',
  });
});

test('keeps the largest native HBAR floor exact and rejects an unrepresentable price', async t => {
  const max = '9223372036854775807';
  const row = admitted();
  const withMaxBudget = { ...row, request: { ...row.request, max_amount_atomic: max } };
  const exactCosts = { inference: max, compute: '0', fees: '0', supplier: '0' };
  const atMax = await preview(t, withMaxBudget, { minimum_margin_bps: 0, costs: exactCosts });
  assert.deepEqual(atMax.pricing_guidance, {
    action: 'reprice', minimum_price_atomic: max, reason: 'minimum_within_ceiling',
  });
  const overflow = await preview(t, withMaxBudget, { minimum_margin_bps: 1, costs: exactCosts });
  assert.deepEqual(overflow.pricing_guidance, {
    action: 'reject', minimum_price_atomic: null, reason: 'outside_native_hbar_range',
  });
});

test('a full margin is unattainable at positive cost and needs one tinybar at zero cost', async t => {
  const row = admitted();
  const impossible = await preview(t, row, { ...costs, minimum_margin_bps: 10000 });
  assert.deepEqual(impossible.pricing_guidance, {
    action: 'reject', minimum_price_atomic: null, reason: 'margin_unattainable',
  });
  const free = await preview(t, row, { minimum_margin_bps: 10000,
    costs: { inference: '0', compute: '0', fees: '0', supplier: '0' } });
  assert.deepEqual(free.pricing_guidance, {
    action: 'accept', minimum_price_atomic: '1', reason: 'price_meets_minimum',
  });
});

test('rejects rejected or contradictory Guard decisions and expired or changed deadlines', async t => {
  const row = admitted();
  const rejected = { ...row.snapshot, status: 'rejected', guard: { decision: 'denied', reason: 'over_budget' } };
  const expired = admitted(Math.floor(Date.now() / 1000) - 61);
  const invalid = [
    { ...row, snapshot: rejected },
    { ...row, snapshot: { ...rejected, status: 'quoted' } },
    { ...row, snapshot: { ...row.snapshot, quote: { ...row.snapshot.quote, deadline_unix_s: row.snapshot.quote.deadline_unix_s + 1 } } },
    expired,
  ];
  for (const admission of invalid) await assert.rejects(preview(t, admission), { code: 2, stdout: '' });
});

test('requires enough time for the estimated execution before the original deadline', async t => {
  const row = admitted(1_800_000_000);
  const quote = row.snapshot.quote;
  const lastStartMs = (quote.deadline_unix_s - quote.estimated_seconds) * 1000;
  const tooLate = { code: 2, stdout: '',
    stderr: 'The Guard quote has less time remaining than its execution estimate.\n' };
  await assert.rejects(preview(t, row, costs, lastStartMs + 1000), tooLate);
  await assert.rejects(preview(t, row, costs, lastStartMs + 1), tooLate);

  const exact = await preview(t, row, costs, lastStartMs);
  assert.equal(exact.order_id, orderId);
  assert.equal(exact.decision, 'meets_minimum');

  await assert.rejects(preview(t, row, costs, quote.deadline_unix_s * 1000), {
    code: 2, stdout: '', stderr: 'The Guard quote has expired.\n',
  });
});

test('rejects conflicting order IDs, economics and budget in the admission export', async t => {
  const row = admitted();
  const invalid = [
    { ...row, order_id: 'another-order' },
    { ...row, request: { ...row.request, order_id: 'another-order' } },
    { ...row, snapshot: { ...row.snapshot, mission_id: orderId } },
    { ...row, request: { ...row.request, max_amount_atomic: '6599' } },
    { ...row, request: { ...row.request, max_amount_atomic: undefined } },
    { ...row, request: { ...row.request, network: 'hedera:testnet' } },
    { ...row, snapshot: { ...row.snapshot, quote: { ...row.snapshot.quote, asset: '0.0.123' } } },
    { ...row, snapshot: { ...row.snapshot, quote: { ...row.snapshot.quote, max_amount_atomic: '20000' } } },
  ];
  for (const admission of invalid) await assert.rejects(preview(t, admission), { code: 2, stdout: '' });
});

test('a cost file cannot declare replacement order, price, budget or asset facts', async t => {
  const row = admitted();
  for (const overrides of [
    { order_id: 'some-other-order' }, { proposed_amount_atomic: '1' }, { max_amount_atomic: '99999' },
    { asset: '0.0.123' }, { network: 'hedera:testnet' },
  ]) {
    await assert.rejects(preview(t, row, { ...costs, ...overrides }), { code: 2, stdout: '' });
  }
});

test('reads typed Rust v2 snapshots and rejects disagreement with the requested model or output cap', async t => {
  const row = admitted();
  const type = { version: 2, service_id: 'text-inference', model: 'nogra-local', max_output_tokens: 32 };
  const inference = { ...row, request: { ...row.request, ...type }, snapshot: { ...row.snapshot, ...type } };
  assert.equal((await preview(t, inference)).decision, 'meets_minimum');
  await assert.rejects(preview(t, { ...inference, snapshot: { ...inference.snapshot, max_output_tokens: 64 } }),
    { code: 2, stdout: '' });
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('./market-contribution-estimate.ts', import.meta.url));
const sample = fileURLToPath(new URL('./fixtures/contribution-estimate.json', import.meta.url));
const example = JSON.parse(await readFile(sample, 'utf8'));
const runCli = (path: string) => run(process.execPath, [cli, path], { env: {}, timeout: 5000 });

async function evaluate(t: TestContext, input: object | string) {
  const dir = await mkdtemp(join(tmpdir(), 'market-estimate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'input.json');
  const bytes = typeof input === 'string' ? input : JSON.stringify(input);
  await writeFile(file, bytes);
  const { stdout } = await runCli(file);
  assert.equal(await readFile(file, 'utf8'), bytes);
  return JSON.parse(stdout);
}

test('sample estimates 1100 tinybar of contribution at a 6600 sale price', async () => {
  const { stdout } = await runCli(sample);
  const output = JSON.parse(stdout);
  assert.equal(output.kind, 'contribution_estimate');
  assert.equal(output.proposed_amount_atomic, '6600');
  assert.equal(output.estimated_total_cost_atomic, '5500');
  assert.equal(output.estimated_contribution_atomic, '1100');
  assert.equal(output.minimum_contribution_atomic, '990');
  assert.equal(output.budget_status, 'within_budget');
  assert.equal(output.margin_band, 'meets_minimum');
  assert.equal(output.decision, 'meets_minimum');
  assert.deepEqual(output.unknown_costs, {});
});

test('rejects a proposed price above the buyer ceiling independently of margin', async t => {
  const result = await evaluate(t, { ...example, max_amount_atomic: '6599' });
  assert.equal(result.budget_status, 'over_budget');
  assert.equal(result.margin_band, 'meets_minimum');
  assert.equal(result.decision, 'over_budget');
});

test('a missing cost or foreign exchange rate makes contribution unknown and retains explicit zero', async t => {
  const costs = { inference: '0', fees: null, supplier: { asset: 'USD-cent', amount_atomic: '5' } };
  const result = await evaluate(t, { ...example, costs });
  assert.deepEqual(result.costs_atomic, { inference: '0', compute: null, fees: null, supplier: null });
  assert.deepEqual(result.unknown_costs, { compute: 'missing_cost', fees: 'missing_cost', supplier: 'missing_rate' });
  assert.equal(result.estimated_total_cost_atomic, null);
  assert.equal(result.estimated_contribution_atomic, null);
  assert.equal(result.margin_band, 'unknown');
  assert.equal(result.decision, 'unknown');
  const overBudget = await evaluate(t, { ...example, costs, max_amount_atomic: '1' });
  assert.equal(overBudget.margin_band, 'unknown');
  assert.equal(overBudget.decision, 'over_budget');
  const noCosts = await evaluate(t, { ...example, costs: undefined });
  assert.equal(noCosts.decision, 'unknown');
  assert.deepEqual(noCosts.costs_atomic, { inference: null, compute: null, fees: null, supplier: null });
});

test('tests the minimum margin at adjacent basis points without rounding the actual ratio', async t => {
  const atFloor = await evaluate(t, { ...example, minimum_margin_bps: 1666 });
  const belowFloor = await evaluate(t, { ...example, minimum_margin_bps: 1667 });
  assert.equal(atFloor.minimum_contribution_atomic, '1100');
  assert.equal(atFloor.margin_band, 'meets_minimum');
  assert.equal(belowFloor.minimum_contribution_atomic, '1101');
  assert.equal(belowFloor.estimated_contribution_atomic, '1100');
  assert.equal(belowFloor.decision, 'below_minimum');
});

test('foreign cost conversion rounds up fractional tinybar at the supplied local rate', async t => {
  const supplier = { asset: 'USD-cent', amount_atomic: '3', tinybar_per_atomic: { numerator: '5', denominator: '2' } };
  const result = await evaluate(t, { ...example, costs: { ...example.costs, supplier } });
  assert.equal(result.costs_atomic.supplier, '8');
  assert.equal(result.estimated_total_cost_atomic, '5008');
  assert.equal(result.estimated_contribution_atomic, '1592');
});

test('cost totals and signed contribution remain exact beyond the int64 wire limit', async t => {
  const max = '9223372036854775807';
  const result = await evaluate(t, { ...example, proposed_amount_atomic: max, max_amount_atomic: max,
    minimum_margin_bps: 10000, costs: { inference: max, compute: max, fees: max, supplier: max } });
  assert.equal(result.estimated_total_cost_atomic, '36893488147419103228');
  assert.equal(result.estimated_contribution_atomic, '-27670116110564327421');
  assert.equal(result.minimum_contribution_atomic, max);
  assert.equal(result.decision, 'below_minimum');
});

test('rejects out-of-range wire amounts, noncanonical numbers and ambiguous input', async t => {
  const invalid = [
    { ...example, proposed_amount_atomic: '9223372036854775808' },
    { ...example, max_amount_atomic: '0' },
    { ...example, proposed_amount_atomic: 6600 },
    { ...example, costs: { ...example.costs, inference: '03800' } },
    { ...example, costs: { ...example.costs, supplier: { asset: 'USD-cent', amount_atomic: '3',
      tinybar_per_atomic: { numerator: '5', denominator: '0' } } } },
    { ...example, minimum_margin_bps: 10001 },
    JSON.stringify(example).replace('"minimum_margin_bps":1500', '"minimum_margin_bps":1500.0'),
    JSON.stringify(example).replace('"fees":"300"', '"fees":"300","fees":"0"'),
  ];
  for (const input of invalid) {
    await assert.rejects(evaluate(t, input), { code: 2, stdout: '' });
  }
});

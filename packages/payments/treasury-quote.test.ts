import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateTreasury, readPolicy, route } from './treasury-decision.ts';
import { chooseTreasuryAction } from './treasury-mandate.ts';
import { readMainnetTreasuryQuote, readMainnetTreasuryQuotes } from './treasury-mirror.ts';

const now = 1_800_000_005_000;
const observation = {
  block_number: 125,
  block_hash: '0x' + 'ab'.repeat(48),
  block_timestamp: '1800000000.123456789',
  whbar_reserve_tinybar: '100000000000000',
  usdc_reserve_atomic: '100000000000',
  quoted_in_tinybar: '10000000000',
  quoted_out_usdc_atomic: '9969006',
};
const example = JSON.parse(readFileSync(new URL('./examples/treasury-policy.example.json', import.meta.url), 'utf8'));
const fixturePolicy = {
  ...example, available_tinybar: '20100000000', recipient: '0.0.900001', min_net_usdc_atomic: '9700000',
};
const decide = (overrides = {}, snapshot = observation, at = now) =>
  evaluateTreasury(readPolicy(JSON.stringify({ ...fixturePolicy, ...overrides })), snapshot, 'fixture', at);

test('fixture CLI returns an expiring bounded proposal and a hold on net shortfall', t => {
  const dir = mkdtempSync(join(tmpdir(), 'nogra-treasury-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./treasury-quote.ts', import.meta.url));
  const policyFile = join(dir, 'policy.json');
  const snapshotFile = join(dir, 'snapshot.json');
  writeFileSync(snapshotFile, JSON.stringify(observation));
  const run = (policy: object) => {
    writeFileSync(policyFile, JSON.stringify(policy));
    const processResult = spawnSync(process.execPath, [
      '--disable-warning=ExperimentalWarning', cli, 'fixture', policyFile, snapshotFile, String(now),
    ], { encoding: 'utf8', timeout: 5000 });
    assert.equal(processResult.stderr, '');
    return { exit: processResult.status, report: JSON.parse(processResult.stdout) };
  };
  const positive = run(fixturePolicy);
  assert.equal(positive.exit, 0);
  assert.equal(positive.report.decision, 'conditional_proposal');
  assert.deepEqual(positive.report.intent, {
    scope: 'fixture', action: 'swap_exact_hbar_for_usdc', network: 'hedera:mainnet',
    router: '0.0.3045981', pool: route.pool, input_asset: '0.0.0', output_asset: '0.0.456858',
    amount_in_tinybar: '10000000000', maximum_network_fee_tinybar: '100000000',
    maximum_total_debit_tinybar: '10100000000', minimum_out_usdc_atomic: '9919161',
    recipient: '0.0.900001', deadline_unix_s: 1_800_000_025, quote_block_hash: observation.block_hash,
  });
  assert.equal(positive.report.estimate.net_at_limits_usdc_atomic, '9819161');

  const negative = run({ ...fixturePolicy, min_net_usdc_atomic: '9900000' });
  assert.equal(negative.exit, 1);
  assert.equal(negative.report.intent, null);
  assert.deepEqual(negative.report.reasons, ['net_below_floor']);
  assert.equal(negative.report.estimate.quoted_margin_vs_floor_usdc_atomic, '69006');
  assert.equal(negative.report.estimate.net_margin_vs_floor_usdc_atomic, '-80839');
});

test('stale or future observations and mismatched quote facts yield no intent', () => {
  assert.deepEqual(decide({}, observation, 1_800_000_031_000).reasons, ['stale_quote']);
  assert.deepEqual(decide({}, observation, 1_800_000_000_000).reasons, ['invalid_block_time']);
  assert.deepEqual(decide({}, { ...observation, quoted_in_tinybar: '1' }).reasons, ['quote_input_mismatch']);
  assert.deepEqual(decide({}, { ...observation, quoted_out_usdc_atomic: '9969007' }).reasons, ['quote_reserve_mismatch']);
  assert.equal(decide({ max_quote_age_seconds: 10 }).intent?.deadline_unix_s, 1_800_000_010);
});

test('liquidity, price impact, spend cap and remaining HBAR independently gate the proposal', () => {
  assert.deepEqual(decide({}, { ...observation, usdc_reserve_atomic: '9999999999' }).reasons,
    ['insufficient_pool_liquidity']);
  assert.deepEqual(decide({}, { ...observation, whbar_reserve_tinybar: '9999999999999' }).reasons,
    ['insufficient_pool_liquidity']);
  assert.deepEqual(decide({ max_price_impact_bps: 0 }).reasons, ['price_impact_limit']);
  assert.deepEqual(decide({ max_total_debit_tinybar: '10099999999' }).reasons, ['spend_limit']);
  assert.deepEqual(decide({ available_tinybar: '20099999999' }).reasons, ['hbar_reserve_floor']);
  assert.equal(decide({ available_tinybar: null, recipient: null }).intent, null);
});

test('local policy rejects duplicate fields, noncanonical atomic values and ambiguous recipients', () => {
  const json = JSON.stringify(fixturePolicy);
  assert.throws(() => readPolicy(json.replace('{', '{"recipient":null,')));
  assert.throws(() => decide({ amount_in_tinybar: '0100' }));
  assert.throws(() => decide({ amount_in_tinybar: '9223372036854775808' }));
  assert.throws(() => decide({ recipient: '0.0.0900001' }));
  assert.throws(() => decide({ max_slippage_bps: 10_000 }));
});

const word = (value: string | number | bigint) => BigInt(value).toString(16).padStart(64, '0');
const words = (...values: (string | number | bigint)[]) => values.map(word).join('');
const viewFixtures = new Map([
  ['0xe6a43905', ['0x0000000000000000000000000000000000103780', words(1456986, 456858), words(route.pool)]],
  ['0x0dfe1681', [route.pool, '', words(456858)]],
  ['0xd21220a7', [route.pool, '', words(1456986)]],
  ['0x0902f1ac', [route.pool, '', words(observation.usdc_reserve_atomic, observation.whbar_reserve_tinybar, 123)]],
  ['0xd06ca61f', ['0x00000000000000000000000000000000002e7a5d',
    words(observation.quoted_in_tinybar, 64, 2, 1456986, 456858),
    words(32, 2, observation.quoted_in_tinybar, observation.quoted_out_usdc_atomic)]],
]);
const block = { number: observation.block_number, hash: observation.block_hash, timestamp: { to: observation.block_timestamp } };

const smallerAmount = '5000000000';
const smallerQuote = { ...observation, quoted_in_tinybar: smallerAmount, quoted_out_usdc_atomic: '4984751' };

test('treasury mandate compares coherent alternatives and selects the smallest feasible debit', () => {
  const amounts = [observation.quoted_in_tinybar, smallerAmount];
  const quotes = [observation, smallerQuote];
  const policy = readPolicy(JSON.stringify({ ...fixturePolicy, min_net_usdc_atomic: '4800000' }));
  const result = chooseTreasuryAction(policy, amounts, quotes, 'fixture', now);
  assert.equal(result.report.intent?.amount_in_tinybar, smallerAmount);
  assert.deepEqual(result.report.candidates.map(item => item.amount_in_tinybar), [...amounts].reverse());
  assert.equal(result.report.candidates[0].estimate?.net_at_limits_usdc_atomic, '4859828');
  const higherTarget = chooseTreasuryAction({ ...policy, min_net_usdc_atomic: '4900000' }, amounts, quotes, 'fixture', now);
  assert.equal(higherTarget.report.intent?.amount_in_tinybar, observation.quoted_in_tinybar);
  assert.match(result.evidence_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(result, chooseTreasuryAction(policy, [...amounts].reverse(), [...quotes].reverse(), 'fixture', now));

  const conflicting = chooseTreasuryAction(policy, amounts, [observation, { ...smallerQuote, block_number: 126 }], 'fixture', now);
  assert.equal(conflicting.report.intent, null);
  assert.deepEqual(conflicting.report.reasons, ['provider_inconsistent']);
  assert.notEqual(conflicting.evidence_sha256, result.evidence_sha256);
  assert.throws(() => chooseTreasuryAction(policy, [smallerAmount, smallerAmount], quotes, 'fixture', now));
});

test('several live quote amounts share one block lookup and one pool read', async () => {
  const hits: string[] = [];
  const result = await readMainnetTreasuryQuotes([observation.quoted_in_tinybar, smallerAmount], undefined, async request => {
    if (request.method === 'GET') {
      hits.push('block');
      return Response.json({ blocks: [block] });
    }
    const body = await request.json();
    assert.equal(body.block, '0x7d');
    assert.equal(body.estimate, false);
    const selector = body.data.slice(0, 10);
    hits.push(selector);
    const data = body.data === selector + words(smallerAmount, 64, 2, 1456986, 456858)
      ? words(32, 2, smallerAmount, smallerQuote.quoted_out_usdc_atomic) : viewFixtures.get(selector)![2];
    return Response.json({ result: '0x' + data });
  });
  assert.deepEqual(result, [observation, smallerQuote]);
  assert.deepEqual(hits.sort(), ['block', '0xd06ca61f', ...viewFixtures.keys()].sort());
});

test('public reader pins factory, pair and exact router quote to one Mainnet block', async () => {
  for (const requestedBlock of [undefined, 125]) {
    const hits: string[] = [];
    const result = await readMainnetTreasuryQuote(observation.quoted_in_tinybar, requestedBlock, async request => {
      assert.equal(new URL(request.url).origin, 'https://mainnet-public.mirrornode.hedera.com');
      assert.equal(request.redirect, 'error');
      assert.equal(request.credentials, 'omit');
      if (request.method === 'GET') {
        const path = requestedBlock === undefined ? '/api/v1/blocks?limit=1&order=desc' : '/api/v1/blocks/125';
        assert.ok(request.url.endsWith(path));
        return Response.json(requestedBlock === undefined ? { blocks: [block] } : block);
      }
      assert.equal(request.method, 'POST');
      assert.ok(request.url.endsWith('/api/v1/contracts/call'));
      assert.deepEqual([...request.headers], [['content-type', 'application/json']]);
      const body = await request.json();
      const selector = body.data.slice(0, 10);
      const [to, args, data] = viewFixtures.get(selector)!;
      assert.deepEqual(body, { to, data: selector + args, block: '0x7d', estimate: false });
      hits.push(selector);
      return Response.json({ result: '0x' + data });
    });
    assert.deepEqual(result, observation);
    assert.deepEqual(hits.sort(), [...viewFixtures.keys()].sort());
  }
});

test('provider errors, wrong pair, ambiguous block and oversized responses fail closed', async () => {
  const read = (fixture: (request: Request) => Promise<Response>) =>
    readMainnetTreasuryQuote(observation.quoted_in_tinybar, undefined, fixture);
  const policy = readPolicy(JSON.stringify(fixturePolicy));
  const failure = await read(async () => Response.json({ message: 'private upstream detail' }, { status: 503 }));
  assert.equal(failure, 'provider_unavailable');
  const report = evaluateTreasury(policy, failure, 'fixture', now);
  assert.deepEqual(report.reasons, ['provider_unavailable']);
  assert.equal(report.intent, null);
  assert.ok(!JSON.stringify(report).includes('private upstream detail'));
  assert.equal(await read(async () => Response.json({ blocks: [block, block] })), 'provider_inconsistent');
  assert.equal(await read(async () => Response.json({ padding: 'x'.repeat(17_000) })), 'provider_inconsistent');
  assert.equal(await read(async request => {
    if (request.method === 'GET') return Response.json({ blocks: [block] });
    const { data } = await request.json();
    const selector = data.slice(0, 10);
    return Response.json({ result: '0x' + (selector === '0xe6a43905' ? word(1) : viewFixtures.get(selector)![2]) });
  }), 'provider_inconsistent');
});

test('provider deadline covers a stalled response body', async () => {
  // Keep the mock request alive until its timeout, as an in-flight fetch would.
  let pendingRequest: Request | undefined;
  const result = await readMainnetTreasuryQuote(observation.quoted_in_tinybar, undefined, async request => {
    pendingRequest = request;
    return new Response(new ReadableStream(), { headers: { 'content-type': 'application/json' } });
  }, 30);
  assert.equal(result, 'provider_timeout');
  assert.equal(pendingRequest?.signal.aborted, true);
});

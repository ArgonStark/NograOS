import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { providerReadiness, termsMismatches, type OrderTerms, type VerifyEvidence } from './provider-readiness.ts';

// Body of the 200 response observed on 2026-12-03 at 18:23:14 UTC (also seen on 2026-12-04 18:36 UTC).
const captured = '{"kinds":[{"x402Version":2,"scheme":"exact","network":"hedera:mainnet","extra":{"feePayer":"0.0.10571514"}}],"extensions":["bazaar"],"signers":{"hedera:*":["0.0.10571514"]}}';
const payer = '0.0.10571514';
const body = (json: string, status = 200) => new Response(json, {status, headers: {'content-type': 'application/json'}});
const t0 = Date.parse('2026-12-04T18:40:00Z');
const clock = () => { let t = t0; return {now: () => t, sleep: async (ms: number) => { t += ms; }}; };
// Synthetic QA terms, not a real order.
const terms: OrderTerms = {
  network: 'hedera:mainnet', asset: '0.0.0', recipient: '0.0.5005', feePayer: payer, amount: '4200', ceiling: '10000',
  orderId: 'qa-order-1', expiresAtUnixS: t0 / 1000 + 60, resultPath: '/api/orders/qa-order-1/result',
};
const evidence = (over: Partial<VerifyEvidence> = {}): VerifyEvidence => ({
  provider: 'blocky402', observedAtUnixS: t0 / 1000, terms, isValid: true, source: 'qa-fixture: saved hosted verify answer', ...over,
});
const run = (read: (r: Request) => Promise<Response>, extra = {}) =>
  providerReadiness({provider: 'blocky402', expectedFeePayer: payer, read, ...clock(), ...extra});

test('a matching public advertisement is reported as advertised only, with a zero financial budget', async () => {
  const report = await run(async () => body(captured));
  assert.equal(report.state, 'advertised');
  assert.equal(report.checked_at, '2026-12-04T18:40:00.000Z');
  assert.equal(report.advertised_fee_payer, payer);
  assert.deepEqual(report.financial, {test_budget_tinybar: '0', signed: false, spent_tinybar: '0'});
  assert.deepEqual(report.attempts.map(a => a.status), ['matched']);
  assert.ok(report.follow_up.some(line => line.includes('API key')));
});

test('discovery sends one anonymous GET per attempt and never a credential', async () => {
  const seen: Request[] = [];
  await run(async request => { seen.push(request); return body(captured); });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].headers.get('x-api-key'), null);
  assert.equal(seen[0].credentials, 'omit');
});

test('transient failures retry with doubling backoff and then report unavailable', async () => {
  const c = clock();
  let calls = 0;
  const delays: number[] = [];
  const report = await providerReadiness({
    provider: 'blocky402', expectedFeePayer: payer, now: c.now, retryDelayMs: 250,
    sleep: async ms => { delays.push(ms); await c.sleep(ms); },
    read: async () => { calls++; throw new Error('offline'); },
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [250, 500]);
  assert.equal(report.state, 'unavailable');
  assert.deepEqual(report.attempts.map(a => a.status), ['read_error', 'read_error', 'read_error']);
});

test('a 429 then a good answer recovers within the attempt limit', async () => {
  let calls = 0;
  const report = await run(async () => (++calls === 1 ? body('{}', 429) : body(captured)));
  assert.equal(report.state, 'advertised');
  assert.deepEqual(report.attempts.map(a => a.status), ['http_error', 'matched']);
});

test('definitive answers are not retried', async () => {
  for (const [json, status] of [[captured.replaceAll(payer, '0.0.123'), 'fee_payer_changed'], ['{}', 'invalid_response'],
    [captured.replace('hedera:mainnet', 'hedera:testnet'), 'kind_missing']] as const) {
    let calls = 0;
    const report = await run(async () => { calls++; return body(json); });
    assert.equal(calls, 1);
    assert.equal(report.state, 'unavailable');
    assert.equal(report.discovery_status, status);
  }
  let calls = 0;
  const notFound = await run(async () => { calls++; return body('{}', 404); });
  assert.equal(calls, 1);
  assert.equal(notFound.state, 'unavailable');
});

test('an unpinned or invalid fee payer never touches the network', async () => {
  let calls = 0;
  const report = await providerReadiness({provider: 'blocky402', expectedFeePayer: '0.0.01', read: async () => { calls++; return body(captured); }});
  assert.equal(calls, 0);
  assert.equal(report.state, 'unavailable');
  assert.equal(report.expected_fee_payer, null);
});

test('only an accepted hosted verify record reaches native_hbar_verified', async () => {
  const good = await run(async () => body(captured), {evidence: evidence(), terms});
  assert.equal(good.state, 'native_hbar_verified');
  assert.equal(good.evidence?.accepted, true);

  const bad: Array<[string, Partial<VerifyEvidence>]> = [
    ['isValid false', {isValid: false}], ['isValid truthy string', {isValid: 'true'}],
    ['other provider', {provider: 'amnt'}], ['no source', {source: ''}],
    ['usdc asset', {terms: {...terms, asset: '0.0.456858'}}],
    ['testnet', {terms: {...terms, network: 'hedera:testnet'}}],
    ['expired when observed', {terms: {...terms, expiresAtUnixS: t0 / 1000 - 1}}],
    ['different fee payer', {terms: {...terms, feePayer: '0.0.999'}}],
  ];
  for (const [name, over] of bad) {
    const report = await run(async () => body(captured), {evidence: evidence(over)});
    assert.equal(report.state, 'advertised', name);
    assert.equal(report.evidence?.accepted, false, name);
  }
});

test('evidence cannot rescue an unavailable provider', async () => {
  const report = await run(async () => body(captured, 503), {evidence: evidence()});
  assert.equal(report.state, 'unavailable');
  assert.equal(report.evidence?.accepted, false);
});

test('terms are checked against the contract and every mismatch is named', () => {
  const now = t0 / 1000;
  assert.deepEqual(termsMismatches(terms, now, payer), []);
  const cases: Array<[Partial<OrderTerms>, string]> = [
    [{network: 'hedera:testnet'}, 'network'], [{asset: 'USDC'}, 'asset'], [{recipient: '0.0.01'}, 'recipient'],
    [{recipient: payer}, 'differ'], [{feePayer: '0.0.9'}, 'advertised'], [{amount: '0'}, 'amount must'],
    [{amount: 4200}, 'amount must'], [{amount: '9223372036854775808'}, 'amount must'], [{ceiling: '4199'}, 'exceeds'],
    [{orderId: 'bad id'}, 'order id'], [{expiresAtUnixS: now}, 'expired'], [{expiresAtUnixS: '1'}, 'expiry'],
    [{resultPath: '/api/orders/other/result'}, 'result path'],
  ];
  for (const [change, expect] of cases) {
    const found = termsMismatches({...terms, ...change}, now, payer);
    assert.ok(found.some(line => line.includes(expect)), `${JSON.stringify(change)} -> ${found}`);
  }
  assert.equal(termsMismatches({...terms, amount: '9223372036854775807', ceiling: '9223372036854775807'}, now, payer).length, 0);
});

test('terms with a mismatch are reported without changing the discovery state', async () => {
  const report = await run(async () => body(captured), {terms: {...terms, asset: 'USDC'}});
  assert.equal(report.state, 'advertised');
  assert.equal(report.contract.checked, true);
  assert.ok(report.contract.mismatches.length > 0);
  assert.ok(report.follow_up.some(line => line.includes('do not match')));
});

test('AMNT uses its pinned account and keeps its own endpoint', async () => {
  let url = '';
  const amnt = captured.replaceAll(payer, '0.0.10774954');
  const report = await providerReadiness({provider: 'amnt', read: async r => { url = r.url; return body(amnt); }, ...clock()});
  assert.equal(url, 'https://facilitator.amnt.io/supported');
  assert.equal(report.state, 'advertised');
  assert.ok(report.follow_up.some(line => line.includes('USDC')));
});

test('attempt and delay limits are bounded', async () => {
  const read = async () => body(captured);
  await assert.rejects(providerReadiness({provider: 'blocky402', expectedFeePayer: payer, read, maxAttempts: 6}), RangeError);
  await assert.rejects(providerReadiness({provider: 'blocky402', expectedFeePayer: payer, read, maxAttempts: 0}), RangeError);
  await assert.rejects(providerReadiness({provider: 'blocky402', expectedFeePayer: payer, read, retryDelayMs: 6000}), RangeError);
});

test('the report command rejects bad arguments before any network call', () => {
  const script = fileURLToPath(new URL('./provider-readiness-report.ts', import.meta.url));
  for (const args of [[], ['blocky402'], ['blocky402', '0.0.01'], ['other'], ['amnt', '--terms'], ['amnt', '--bogus', 'x']]) {
    const result = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8'});
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Usage/);
  }
});

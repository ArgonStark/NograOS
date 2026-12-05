import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  provider: 'blocky402', basis: 'hosted_verify_response', observedAtUnixS: t0 / 1000 - 5, terms,
  response: {isValid: true, payer: '0.0.7777'}, source: 'qa-fixture: saved hosted verify answer', ...over,
});
const run = (read: (r: Request) => Promise<Response>, extra = {}) =>
  providerReadiness({provider: 'blocky402', expectedFeePayer: payer, read, ...clock(), ...extra});

test('a matching public advertisement is reported as advertised only, with a zero financial budget', async () => {
  const report = await run(async () => body(captured));
  assert.equal(report.state, 'advertised');
  assert.equal(report.checked_at, '2026-12-04T18:40:00.000Z');
  assert.equal(report.advertised_fee_payer, payer);
  assert.deepEqual(report.financial, {test_budget_tinybar: '0', signed: false, spent_tinybar: '0', transactions_submitted: 0});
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

test('a saved hosted answer bound to the same order reaches native_hbar_verified', async () => {
  const good = await run(async () => body(captured), {evidence: evidence(), terms});
  assert.equal(good.state, 'native_hbar_verified');
  assert.equal(good.evidence?.accepted, true);
  assert.equal(good.evidence?.basis, 'hosted_verify_response');
  assert.match(good.evidence!.provenance, /did not fetch/);
});

test('evidence observed in the future is rejected', async () => {
  const report = await run(async () => body(captured), {evidence: evidence({observedAtUnixS: t0 / 1000 + 1}), terms});
  assert.equal(report.state, 'advertised');
  assert.ok(report.evidence?.mismatches?.some(line => line.includes('future')));
});

test('evidence for another order, asset, network, recipient, amount or fee payer is rejected', async () => {
  const other: Array<[string, Partial<OrderTerms>, string]> = [
    ['order', {orderId: 'qa-order-2', resultPath: '/api/orders/qa-order-2/result'}, 'orderId'],
    ['asset', {asset: '0.0.456858'}, 'asset'],
    ['network', {network: 'hedera:testnet'}, 'network'],
    ['recipient', {recipient: '0.0.6006'}, 'recipient'],
    ['amount', {amount: '4201'}, 'amount'],
    ['fee payer', {feePayer: '0.0.999'}, 'feePayer'],
  ];
  for (const [name, change, field] of other) {
    const report = await run(async () => body(captured), {evidence: evidence({terms: {...terms, ...change}}), terms});
    assert.equal(report.state, 'advertised', name);
    assert.equal(report.evidence?.accepted, false, name);
    assert.ok(report.evidence?.mismatches?.some(line => line.includes(field)), `${name}: ${report.evidence?.mismatches}`);
  }
});

test('evidence with another expiry or buyer ceiling is not accepted; the matching control is', async () => {
  const cases: Array<[string, Partial<OrderTerms>, string]> = [
    ['expired before it was observed', {expiresAtUnixS: t0 / 1000 - 60}, 'expired'],
    ['later expiry than the order', {expiresAtUnixS: t0 / 1000 + 600}, 'expiresAtUnixS'],
    ['lower ceiling than the order', {ceiling: '5000'}, 'ceiling'],
    ['higher ceiling than the order', {ceiling: '20000'}, 'ceiling'],
  ];
  for (const [name, change, word] of cases) {
    const report = await run(async () => body(captured), {evidence: evidence({terms: {...terms, ...change}}), terms});
    assert.equal(report.state, 'advertised', name);
    assert.equal(report.evidence?.accepted, false, name);
    assert.ok(report.evidence?.mismatches?.some(line => line.includes(word)), `${name}: ${report.evidence?.mismatches}`);
  }
  const control = await run(async () => body(captured), {evidence: evidence(), terms});
  assert.equal(control.state, 'native_hbar_verified');
});

test('proof levels keep public discovery, a saved hosted answer and Mirror settlement apart; nothing is sent', async () => {
  const none = await run(async () => body(captured), {terms});
  assert.deepEqual(none.proof_levels, {public_discovery: 'observed', hosted_verify: 'none', mirror_settlement: 'not_checked'});
  const accepted = await run(async () => body(captured), {evidence: evidence(), terms});
  assert.deepEqual(accepted.proof_levels, {public_discovery: 'observed', hosted_verify: 'saved_response_accepted', mirror_settlement: 'not_checked'});
  const rejected = await run(async () => body(captured), {evidence: evidence({terms: {...terms, ceiling: '5000'}}), terms});
  assert.equal(rejected.proof_levels.hosted_verify, 'saved_response_rejected');
  const down = await run(async () => { throw new Error('offline'); }, {evidence: evidence(), terms});
  assert.equal(down.proof_levels.public_discovery, 'not_observed');
  assert.equal(down.state, 'unavailable');
  for (const report of [none, accepted, rejected, down]) {
    assert.equal(report.proof_levels.mirror_settlement, 'not_checked');
    assert.deepEqual(report.financial, {test_budget_tinybar: '0', signed: false, spent_tinybar: '0', transactions_submitted: 0});
  }
});

test('evidence without the order terms under review cannot be bound and is not accepted', async () => {
  const report = await run(async () => body(captured), {evidence: evidence()});
  assert.equal(report.state, 'advertised');
  assert.ok(report.evidence?.mismatches?.some(line => line.includes('cannot be bound')));
});

test('an operator note is reported but never verifies', async () => {
  const note = evidence({basis: 'operator_reported', response: undefined, source: 'ops note: Alice says it worked'});
  const report = await run(async () => body(captured), {evidence: note, terms});
  assert.equal(report.state, 'advertised');
  assert.equal(report.evidence?.basis, 'operator_reported');
  assert.ok(report.evidence?.mismatches?.some(line => line.includes('operator-reported')));
});

test('conflicting, reasonless or malformed evidence is rejected', async () => {
  const bad: Array<[string, Partial<VerifyEvidence>]> = [
    ['isValid false', {response: {isValid: false, payer: '0.0.7777'}}],
    ['isValid truthy string', {response: {isValid: 'true', payer: '0.0.7777'}}],
    ['valid but invalidReason', {response: {isValid: true, payer: '0.0.7777', invalidReason: 'insufficient_funds'}}],
    ['valid but invalidMessage', {response: {isValid: true, payer: '0.0.7777', invalidMessage: 'no'}}],
    ['no payer', {response: {isValid: true}}],
    ['payer is the recipient', {response: {isValid: true, payer: '0.0.5005'}}],
    ['payer is the fee payer', {response: {isValid: true, payer: payer}}],
    ['no response', {response: undefined}],
    ['unknown basis', {basis: 'trust_me' as never}],
    ['other provider', {provider: 'amnt'}], ['no source', {source: ''}],
    ['expired when observed', {terms: {...terms, expiresAtUnixS: t0 / 1000 - 10}}],
    ['no observation time', {observedAtUnixS: Number.NaN}],
  ];
  for (const [name, over] of bad) {
    const report = await run(async () => body(captured), {evidence: evidence(over), terms});
    assert.equal(report.state, 'advertised', name);
    assert.equal(report.evidence?.accepted, false, name);
  }
});

test('order terms that break the contract block verification even with matching evidence', async () => {
  const broken = {...terms, ceiling: '100'};
  const report = await run(async () => body(captured), {evidence: evidence({terms: broken}), terms: broken});
  assert.equal(report.state, 'advertised');
});

test('evidence cannot rescue an unavailable provider', async () => {
  const report = await run(async () => body(captured, 503), {evidence: evidence(), terms});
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

test('the real command: only a bound, past, hosted answer exits 0; every other fixture exits 3 and names why', () => {
  const script = fileURLToPath(new URL('./provider-readiness-report.ts', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'readiness-'));
  const save = (name: string, value: unknown) => { const path = join(dir, name); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); return path; };
  // Far-future expiry and a past observation keep the fixtures valid under the real clock.
  const order = {...terms, expiresAtUnixS: 4_102_444_800};
  const seen = 1_796_400_000;
  const good = evidence({observedAtUnixS: seen, terms: order});
  const supported = save('supported.json', captured);
  const orderFile = save('order.json', order);
  const run = (evidenceValue: unknown) => {
    const result = spawnSync(process.execPath, [script, 'blocky402', payer, '--supported-file', supported, '--terms', orderFile,
      '--evidence', save('evidence.json', evidenceValue)], {encoding: 'utf8'});
    return {status: result.status, report: JSON.parse(result.stdout)};
  };

  const ok = run(good);
  assert.equal(ok.status, 0);
  assert.equal(ok.report.state, 'native_hbar_verified');
  assert.equal(ok.report.discovery_source, 'saved_file');

  const future = run({...good, observedAtUnixS: Math.floor(Date.now() / 1000) + 3600});
  assert.equal(future.status, 3);
  assert.ok(future.report.evidence.mismatches.some((line: string) => line.includes('future')));

  const asset = run({...good, terms: {...order, asset: '0.0.456858'}});
  assert.equal(asset.status, 3);
  assert.ok(asset.report.evidence.mismatches.some((line: string) => line.includes('asset')));

  const differentOrder = run({...good, terms: {...order, orderId: 'qa-order-2', resultPath: '/api/orders/qa-order-2/result'}});
  assert.equal(differentOrder.status, 3);

  const expired = run({...good, terms: {...order, expiresAtUnixS: seen - 60}});
  assert.equal(expired.status, 3);
  assert.equal(expired.report.state, 'advertised');
  assert.ok(expired.report.evidence.mismatches.some((line: string) => line.includes('expired')));

  const ceiling = run({...good, terms: {...order, ceiling: '5000'}});
  assert.equal(ceiling.status, 3);
  assert.ok(ceiling.report.evidence.mismatches.some((line: string) => line.includes('ceiling')));

  const note = run({...good, basis: 'operator_reported', response: undefined});
  assert.equal(note.status, 3);
  assert.equal(note.report.evidence.basis, 'operator_reported');

  const withoutTerms = spawnSync(process.execPath, [script, 'blocky402', payer, '--supported-file', supported, '--evidence', save('e2.json', good)], {encoding: 'utf8'});
  assert.equal(withoutTerms.status, 3);
  assert.ok(JSON.parse(withoutTerms.stdout).evidence.mismatches.some((line: string) => line.includes('cannot be bound')));

  const unreadable = spawnSync(process.execPath, [script, 'blocky402', payer, '--supported-file', save('bad.json', '{'), '--terms', orderFile], {encoding: 'utf8'});
  assert.equal(unreadable.status, 1);
  const missingFile = spawnSync(process.execPath, [script, 'blocky402', payer, '--terms', join(dir, 'nope.json')], {encoding: 'utf8'});
  assert.equal(missingFile.status, 2);
});

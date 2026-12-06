import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PrivateKey, Transaction } from '@hiero-ledger/sdk';
import { decideTreasury } from './treasury-agent.ts';
import { readPolicy } from './treasury-decision.ts';
import type { MarketEvents } from './treasury-events.ts';
import {
  buildSwap, createApproval, ExecutorError, freshIntent, journal, matchesPrepared, ownerApproved, payerSigned, readApproval,
  signApproval, simulateSwap, submitSigned, swapCalldata,
} from './treasury-executor.ts';
import { sha256, verifyEvidence } from './treasury-agent.ts';
import { fixtureAccount, fixtureEvm, fixtureMirror, fixtureNow, fixturePolicy, fixtureQuotes } from './treasury-fixtures.ts';
import { observeTreasury } from './treasury-observer.ts';
import { v2SwapCalldata } from './treasury-venues.ts';

const nowS = Math.floor(fixtureNow / 1000);
async function evidenceAt(mirror = {}) {
  const { read } = fixtureMirror(mirror);
  const observation = await observeTreasury(fixtureAccount, ['10000000000'], undefined, read);
  // Fixture data evaluated as if it were a live read, so the approval path can be exercised offline.
  const evidence = decideTreasury(readPolicy(JSON.stringify(fixturePolicy)), fixtureAccount, ['10000000000'],
    observation, 'mainnet_read_only', fixtureNow);
  return { evidence, observation };
}
const code = (fn: () => unknown) => {
  try { fn(); } catch (error) { return error instanceof ExecutorError ? error.code : String(error); }
  return 'no_error';
};
function tempDir(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'nogra-executor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('owner approval binds the evidence, the typed intent prefix and a bounded lifetime', async () => {
  const { evidence } = await evidenceAt();
  const confirm = evidence.report.intent_sha256!.slice(0, 12);
  const { approval, approval_sha256 } = createApproval(evidence, confirm, nowS, 600, '00'.repeat(16));
  assert.equal(approval.amount_in_tinybar, '10000000000');
  assert.equal(approval.minimum_out_usdc_atomic, '9919161');
  assert.equal(approval.recipient_evm, fixtureEvm);
  assert.equal(approval.expires_at_unix_s, nowS + 600);
  assert.match(approval_sha256, /^[0-9a-f]{64}$/);

  assert.equal(code(() => createApproval(evidence, 'f'.repeat(12), nowS)), 'confirmation_mismatch');
  assert.equal(code(() => createApproval(evidence, confirm, nowS, 901)), 'approval_ttl_invalid');
  const tampered = { ...evidence, report: { ...evidence.report, operator_policy: { ...evidence.report.operator_policy, max_slippage_bps: 9000 } } };
  assert.equal(code(() => createApproval(tampered, confirm, nowS)), 'evidence_hash_mismatch');
  const hold = (await evidenceAt({ usdc: null })).evidence;
  assert.equal(code(() => createApproval(hold, confirm, nowS)), 'evidence_is_hold');
  const { read } = fixtureMirror();
  const fixtureSource = decideTreasury(readPolicy(JSON.stringify(fixturePolicy)), fixtureAccount, ['10000000000'],
    await observeTreasury(fixtureAccount, ['10000000000'], undefined, read), 'fixture', fixtureNow);
  assert.equal(code(() => createApproval(fixtureSource, fixtureSource.report.intent_sha256!.slice(0, 12), nowS)),
    'evidence_not_live');
});

test('execution re-decides and may only tighten the approved bounds', async () => {
  const { evidence, observation } = await evidenceAt();
  const { approval } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  assert.equal(freshIntent(approval, evidence, observation, fixtureNow + 1000).intent.minimum_out_usdc_atomic, '9919161');
  assert.equal(code(() => freshIntent(approval, evidence, observation, (nowS + 600) * 1000)), 'approval_expired');
  const lower = { ...observation, quotes: [{ ...(observation.quotes as object[])[0], quoted_out_usdc_atomic: '9969005' }] };
  assert.notEqual(code(() => freshIntent(approval, evidence, lower as typeof observation, fixtureNow)), 'no_error');
  const tighter = { ...approval, minimum_out_usdc_atomic: '9919162' };
  assert.equal(code(() => freshIntent(tighter, evidence, observation, fixtureNow)), 'price_below_approval');
  assert.equal(freshIntent(tighter, evidence, observation, fixtureNow, null, true).intent.minimum_out_usdc_atomic, '9919162');
  const impossible = { ...approval, minimum_out_usdc_atomic: '9969007' };
  assert.equal(code(() => freshIntent(impossible, evidence, observation, fixtureNow, null, true)), 'price_below_approval');
  const poorer = { ...observation, account: { ...(observation.account as object), hbar_tinybar: '1' } };
  assert.equal(code(() => freshIntent(approval, evidence, poorer as typeof observation, fixtureNow)), 'fresh_decision_hold');
});

test('swap calldata and transaction fields match the router ABI and survive a signed round trip', async () => {
  const { evidence, observation } = await evidenceAt();
  const { approval, approval_sha256 } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  const { intent } = freshIntent(approval, evidence, observation, fixtureNow);
  assert.equal(swapCalldata(intent), '7ff36ab5' + [
    9919161n, 0x80n, BigInt(fixtureEvm), 1_800_000_025n, 2n, 1456986n, 456858n,
  ].map(value => value.toString(16).padStart(64, '0')).join(''));

  const { tx, prepared } = buildSwap(intent, approval_sha256, fixtureNow - 5000);
  assert.equal(prepared.transaction_id, `${fixtureAccount}@1800000000.000000000`);
  assert.equal(prepared.memo, `NograOS treasury ${approval_sha256.slice(0, 16)}`);
  assert.equal(prepared.payable_tinybar, '10000000000');
  // An ephemeral key generated inside the test; it controls no account.
  const signed = await Transaction.fromBytes(tx.toBytes()).sign(PrivateKey.generateED25519());
  const decoded = Transaction.fromBytes(signed.toBytes());
  assert.ok(matchesPrepared(decoded, prepared));
  for (const change of [{ payable_tinybar: '10000000001' }, { calldata: prepared.calldata.replace(/.$/, '0') },
    { memo: 'other' }, { max_fee_tinybar: '1' }, { gas: 1 }]) {
    assert.equal(matchesPrepared(decoded, { ...prepared, ...change }), false);
  }
});

test('journal submits one approval at most once, and refuses stale or altered transactions first', async t => {
  const dir = tempDir(t);
  const { evidence, observation } = await evidenceAt();
  const { approval, approval_sha256 } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  const { intent } = freshIntent(approval, evidence, observation, fixtureNow);
  const { tx, prepared } = buildSwap(intent, approval_sha256, fixtureNow - 5000);
  const log = journal(join(dir, 'journal.jsonl'), join(dir, 'claims'));
  log.append({ stage: 'prepared', approval_sha256, prepared, simulation: { ok: false, reason: 'below_minimum' } });
  assert.equal(log.prepared(approval_sha256), undefined);
  log.append({ stage: 'prepared', approval_sha256, prepared, simulation: { ok: true } });
  assert.deepEqual(log.prepared(approval_sha256), prepared);
  let calls = 0;
  const submit = async () => { calls += 1; return { status: 'SUCCESS' }; };
  const yes = async () => true;
  const window = { approvalExpiresAt: approval.expires_at_unix_s, now: () => fixtureNow };
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, log, submit, async () => false, window),
    { code: 'payer_signature_missing' });

  await assert.rejects(submitSigned(tx, approval_sha256, { ...prepared, memo: 'x' }, log, submit, yes, window),
    { code: 'signed_transaction_mismatch' });
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, log, submit, yes,
    { ...window, now: () => 1_800_000_025_000 }),
    { code: 'swap_deadline_passed' });
  assert.equal(log.used(approval_sha256), false);

  assert.deepEqual(await submitSigned(tx, approval_sha256, prepared, log, submit, yes, window),
    { transaction_id: prepared.transaction_id, status: 'SUCCESS' });
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, log, submit, yes, window),
    { code: 'approval_already_used' });
  assert.equal(calls, 1);
  assert.deepEqual(log.entries().map(entry => entry.stage), ['prepared', 'prepared', 'submitting', 'submitted']);

  const failing = journal(join(dir, 'failing.jsonl'), join(dir, 'claims-2'));
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, failing, async () => { throw new Error('network'); },
    yes, window), { code: 'submission_failed' });
  assert.equal(failing.used(approval_sha256), true);
  assert.equal(failing.entries().at(-1).status, 'UNKNOWN');
});

test('CLI approves with the typed prefix and refuses replays before reading the network', async t => {
  const dir = tempDir(t);
  const { evidence } = await evidenceAt();
  const cli = fileURLToPath(new URL('./treasury-executor.ts', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args],
    { encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, HEDERA_TREASURY_KEY: '', NOGRAOS_TREASURY_STATE: join(dir, 'claims') } });
  const evidencePath = join(dir, 'evidence.json');
  writeFileSync(evidencePath, JSON.stringify(evidence));

  assert.equal(run().status, 2);
  const wrong = run('approve', evidencePath, '0'.repeat(12));
  assert.equal(wrong.status, 3);
  assert.deepEqual(JSON.parse(wrong.stderr), { error: 'confirmation_mismatch' });
  const approved = run('approve', evidencePath, evidence.report.intent_sha256!.slice(0, 12), '120');
  assert.equal(approved.status, 0);
  const approvalPath = join(dir, 'approval.json');
  writeFileSync(approvalPath, approved.stdout);
  const { approval_sha256 } = JSON.parse(approved.stdout);

  const journalPath = join(dir, 'journal.jsonl');
  writeFileSync(journalPath, JSON.stringify({ stage: 'submitted', approval_sha256, status: 'SUCCESS' }) + '\n');
  const replay = run('prepare', evidencePath, approvalPath, journalPath, join(dir, 'r.b64'));
  assert.equal(replay.status, 3);
  assert.deepEqual(JSON.parse(replay.stderr), { error: 'approval_already_used' });
  const edited = JSON.parse(approved.stdout);
  edited.approval.amount_in_tinybar = '20000000000';
  writeFileSync(approvalPath, JSON.stringify(edited));
  assert.deepEqual(JSON.parse(run('prepare', evidencePath, approvalPath, join(dir, 'j2.jsonl'), join(dir, 'u.b64')).stderr),
    { error: 'approval_hash_mismatch' });
  assert.ok(!readFileSync(journalPath, 'utf8').includes('prepared'));
  assert.equal(fixtureQuotes['10000000000'], '9969006');
});

test('exact-calldata simulation gates submission on the router result and its revert reason', async () => {
  const { evidence, observation } = await evidenceAt();
  const { approval, approval_sha256 } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  const { prepared } = buildSwap(freshIntent(approval, evidence, observation, fixtureNow).intent, approval_sha256, fixtureNow);
  const word = (value: string | number) => BigInt(value).toString(16).padStart(64, '0');
  const answer = (status: number, body: unknown) => async (request: Request) => {
    assert.deepEqual(await request.json(), { from: fixtureEvm, to: '0x00000000000000000000000000000000002e7a5d',
      value: 10_000_000_000, gas: 260_000, data: '0x' + prepared.calldata, estimate: false, block: 'latest' });
    return typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status });
  };
  const result = (out: string) => ({ result: '0x' + [32, 2, '10000000000', out].map(word).join('') });
  assert.deepEqual(await simulateSwap(prepared, fixtureEvm, answer(200, result('9919161'))),
    { ok: true, amount_out_usdc_atomic: '9919161' });
  assert.deepEqual(await simulateSwap(prepared, fixtureEvm, answer(200, result('9919160'))),
    { ok: false, reason: 'below_minimum' });
  assert.deepEqual(await simulateSwap(prepared, fixtureEvm, answer(400, { _status: { messages: [{
    message: 'CONTRACT_REVERT_EXECUTED', detail: 'UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT' }] } })),
  { ok: false, reason: 'revert: UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT' });
  assert.deepEqual(await simulateSwap(prepared, fixtureEvm, answer(400, { _status: { messages: [{
    detail: 'see https://example.invalid/secret?token=x' }] } })), { ok: false, reason: 'simulation_unavailable' });
  assert.deepEqual(await simulateSwap(prepared, fixtureEvm, answer(403, '<html>blocked</html>')),
    { ok: false, reason: 'simulation_unavailable' });
});

test('only a transaction signed by the payer key published on Mirror passes the signature gate', async () => {
  const { evidence, observation } = await evidenceAt();
  const { approval, approval_sha256 } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  const { tx } = buildSwap(freshIntent(approval, evidence, observation, fixtureNow).intent, approval_sha256, fixtureNow);
  // Ephemeral keys generated inside the test; they control no account.
  const owner = PrivateKey.generateED25519();
  const other = PrivateKey.generateED25519();
  const published = { _type: 'ED25519', key: owner.publicKey.toStringRaw() };
  const { read } = fixtureMirror({ key: published });
  const unsigned = Transaction.fromBytes(tx.toBytes());
  assert.equal(await payerSigned(unsigned, fixtureAccount, read), false);
  assert.equal(await payerSigned(await Transaction.fromBytes(tx.toBytes()).sign(other), fixtureAccount, read), false);
  const signed = Transaction.fromBytes((await Transaction.fromBytes(tx.toBytes()).sign(owner)).toBytes());
  assert.equal(await payerSigned(signed, fixtureAccount, read), true);
  assert.equal(await payerSigned(signed, fixtureAccount, fixtureMirror({ key: { _type: 'ProtobufEncoded', key: 'aa' } }).read), false);
  assert.equal(await payerSigned(signed, fixtureAccount, fixtureMirror().read), false);
});

test('a recomputed hash does not make an edited approval or evidence acceptable', async () => {
  const { evidence } = await evidenceAt();
  const signed = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS, 600, 'ab'.repeat(16));
  assert.equal(readApproval(signed, evidence).approval_sha256, signed.approval_sha256);
  const rehash = (change: object) => {
    const approval = { ...signed.approval, ...change };
    return { approval, approval_sha256: sha256(approval) };
  };
  for (const change of [{ amount_in_tinybar: '20000000000' }, { maximum_total_debit_tinybar: '20100000000' },
    { recipient_evm: '0x' + '1'.repeat(40) }, { minimum_out_usdc_atomic: '1' }, { payer_account: '0.0.900002' }]) {
    assert.equal(code(() => readApproval(rehash(change), evidence)), 'approval_evidence_mismatch');
  }
  assert.equal(code(() => readApproval(rehash({ expires_at_unix_s: nowS + 86_400 * 200 }), evidence)),
    'approval_lifetime_invalid');
  const intent = { ...evidence.report.intent!, amount_in_tinybar: '20000000000' };
  const report = { ...evidence.report, intent };
  assert.equal(verifyEvidence({ report, evidence_sha256: sha256(report) }), false);
});

test('one approval is claimed once across journal files, and only an owner-signed approval drives execute', async t => {
  const dir = tempDir(t);
  const { evidence, observation } = await evidenceAt();
  const { approval, approval_sha256 } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  const { tx, prepared } = buildSwap(freshIntent(approval, evidence, observation, fixtureNow).intent, approval_sha256,
    fixtureNow - 5000);
  const claims = join(dir, 'claims');
  let calls = 0;
  const submit = async () => { calls += 1; return { status: 'SUCCESS' }; };
  const window = { approvalExpiresAt: approval.expires_at_unix_s, now: () => fixtureNow };
  await submitSigned(tx, approval_sha256, prepared, journal(join(dir, 'a.jsonl'), claims), submit, async () => true, window);
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, journal(join(dir, 'b.jsonl'), claims), submit,
    async () => true, window), { code: 'approval_already_used' });
  rmSync(join(dir, 'a.jsonl'));
  assert.equal(journal(join(dir, 'a.jsonl'), claims).used(approval_sha256), true);
  assert.equal(calls, 1);

  // Ephemeral keys generated inside the test; they control no account.
  const owner = PrivateKey.generateED25519();
  const { read } = fixtureMirror({ key: { _type: 'ED25519', key: owner.publicKey.toStringRaw() } });
  const signature = signApproval(approval_sha256, owner);
  assert.equal(await ownerApproved(approval_sha256, signature, fixtureAccount, read), true);
  assert.equal(await ownerApproved(approval_sha256, signApproval(approval_sha256, PrivateKey.generateED25519()),
    fixtureAccount, read), false);
  assert.equal(await ownerApproved(sha256('other'), signature, fixtureAccount, read), false);
  assert.equal(await ownerApproved(approval_sha256, undefined, fixtureAccount, read), false);
});

test('a V2 decision executes on the V2 router only, with its own calldata, gas and result decoding', async () => {
  const v2 = { '10000000000': '9975000' };
  const { read } = fixtureMirror({ v2 });
  const observation = await observeTreasury(fixtureAccount, ['10000000000'], undefined, read);
  const evidence = decideTreasury(readPolicy(JSON.stringify(fixturePolicy)), fixtureAccount, ['10000000000'],
    observation, 'mainnet_read_only', fixtureNow);
  assert.equal(evidence.report.intent?.venue, 'saucerswap-v2');
  const { approval, approval_sha256 } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  assert.equal(approval.venue, 'saucerswap-v2');
  const fresh = freshIntent(approval, evidence, observation, fixtureNow + 1000);
  assert.equal(fresh.intent.router, '0.0.3949434');
  const { tx, prepared } = buildSwap(fresh.intent, approval_sha256, fixtureNow - 5000);
  assert.equal(prepared.contract, '0.0.3949434');
  assert.equal(prepared.gas, 260_000);
  assert.equal(prepared.calldata, v2SwapCalldata(fresh.intent));
  assert.ok(matchesPrepared(Transaction.fromBytes(tx.toBytes()), prepared));

  const word = (value: string | number) => BigInt(value).toString(16).padStart(64, '0');
  const multicall = (out: string) => async () => Response.json({ result: '0x' + [0x20, 2, 0x40, 0x80, 0x20, out, 0].map(word).join('') });
  assert.deepEqual(await simulateSwap(prepared, fixtureEvm, multicall('9975000')), { ok: true, amount_out_usdc_atomic: '9975000' });
  assert.deepEqual(await simulateSwap(prepared, fixtureEvm, multicall('9925124')), { ok: false, reason: 'below_minimum' });

  // V1 turning better after approval does not move an approved V2 swap to another router.
  const switched = await observeTreasury(fixtureAccount, ['10000000000'], undefined, fixtureMirror({ v2: { '10000000000': '9969006' } }).read);
  assert.equal(code(() => freshIntent(approval, evidence, switched, fixtureNow + 1000)), 'price_below_approval');
  const tampered = { approval: { ...approval, venue: 'saucerswap-v1', router: '0.0.3045981' } };
  assert.equal(code(() => readApproval({ ...tampered, approval_sha256: sha256(tampered.approval) }, evidence)),
    'approval_evidence_mismatch');
});


test('a fulfilled or unverified approved USDC target stops the fixed-size re-observation', async () => {
  const options = { targetUsdcAtomic: '11000000', slippageBps: 50 };
  const initialSizes = ['5000000000', '10000000000'];
  const policy = readPolicy(JSON.stringify(fixturePolicy));
  const original = await observeTreasury(fixtureAccount, initialSizes, undefined, fixtureMirror().read, 8_000, options);
  const evidence = decideTreasury(policy, fixtureAccount, initialSizes, original, 'mainnet_read_only', fixtureNow);
  const { approval } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  const size = [approval.amount_in_tinybar];
  const observe = (usdc: number) => observeTreasury(fixtureAccount, size, undefined, fixtureMirror({ usdc }).read,
    8_000, { ...options, quoteTargetSize: false });
  const active = await observe(100);
  assert.equal(freshIntent(approval, evidence, active, fixtureNow).intent.amount_in_tinybar, size[0]);
  const funded = await observe(11_000_000);
  assert.equal(code(() => freshIntent(approval, evidence, funded, fixtureNow)), 'usdc_target_met');
  assert.equal(code(() => freshIntent(approval, evidence, { ...active, need: undefined }, fixtureNow)),
    'usdc_target_recheck_unavailable');
  assert.equal(code(() => freshIntent(approval, evidence, { ...active, account: 'provider_unavailable' }, fixtureNow)),
    'usdc_target_recheck_unavailable');
});

test('owner calendar cannot disappear or change and its next event bounds the router deadline', async () => {
  const { observation } = await evidenceAt();
  const posture = { level: 'normal', reasons: [], overlay: {}, defer_discretionary: false,
    execute_before: null, avoid_nodes: [] } as const;
  const events: MarketEvents = { scanned_at: new Date(fixtureNow).toISOString(),
    operator_calendar_sha256: '11'.repeat(32), market: null, price: null, signals: [], sources: [],
    posture: { ...posture, reasons: [], avoid_nodes: [] } };
  const evidence = decideTreasury(readPolicy(JSON.stringify(fixturePolicy)), fixtureAccount, ['10000000000'],
    observation, 'mainnet_read_only', fixtureNow, { events });
  const { approval } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  assert.equal(code(() => freshIntent(approval, evidence, observation, fixtureNow)), 'operator_calendar_required');
  assert.equal(code(() => freshIntent(approval, evidence, observation, fixtureNow,
    { ...events, operator_calendar_sha256: '22'.repeat(32) })), 'operator_calendar_changed');
  const next = new Date(fixtureNow + 4_000).toISOString();
  const current = { ...events, posture: { ...events.posture, execute_before: { signal: 'event', starts_at: next } } };
  assert.equal(freshIntent(approval, evidence, observation, fixtureNow, current).intent.deadline_unix_s, nowS + 4);
  const halt = { ...events, posture: { ...events.posture, level: 'halt' as const } };
  assert.equal(code(() => freshIntent(approval, evidence, observation, fixtureNow, halt)), 'fresh_decision_hold');
});

test('both expiry fences are enforced after signature verification, before and after the exclusive claim', async t => {
  const dir = tempDir(t);
  const { evidence, observation } = await evidenceAt();
  const { approval, approval_sha256 } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12), nowS);
  const { tx, prepared } = buildSwap(freshIntent(approval, evidence, observation, fixtureNow).intent, approval_sha256,
    fixtureNow - 5000);
  const submit = async () => { throw new Error('an expired or blocked transaction reached the submitter'); };
  for (const [phase, fence] of [
    ['signature', 'approval_expired'], ['signature', 'swap_deadline_passed'],
    ['recheck', 'swap_deadline_passed'], ['claim', 'approval_expired'],
  ]) {
    const log = journal(join(dir, phase + fence), join(dir, phase + fence + '-claims'));
    let now = fixtureNow;
    const approvalExpiresAt = fence === 'approval_expired' ? nowS + 1 : approval.expires_at_unix_s;
    const expire = () => { now = (fence === 'approval_expired' ? approvalExpiresAt : prepared.deadline_unix_s) * 1000; };
    const claim = log.claim.bind(log);
    log.claim = (...args) => { claim(...args); if (phase === 'claim') expire(); };
    await assert.rejects(submitSigned(tx, approval_sha256, prepared, log, submit,
      async () => { if (phase === 'signature') expire(); return true; },
      { approvalExpiresAt, now: () => now, recheck: async () => { if (phase === 'recheck') expire(); } }),
    { code: fence });
    assert.equal(log.used(approval_sha256), phase === 'claim');
  }
});

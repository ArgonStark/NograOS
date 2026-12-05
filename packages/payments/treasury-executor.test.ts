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
import {
  buildSwap, createApproval, ExecutorError, freshIntent, journal, matchesPrepared, payerSigned, simulateSwap, submitSigned,
  swapCalldata,
} from './treasury-executor.ts';
import { fixtureAccount, fixtureEvm, fixtureMirror, fixtureNow, fixturePolicy, fixtureQuotes } from './treasury-fixtures.ts';
import { observeTreasury } from './treasury-observer.ts';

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
  const log = journal(join(dir, 'journal.jsonl'));
  log.append({ stage: 'prepared', approval_sha256, prepared, simulation: { ok: false, reason: 'below_minimum' } });
  assert.equal(log.prepared(approval_sha256), undefined);
  log.append({ stage: 'prepared', approval_sha256, prepared, simulation: { ok: true } });
  assert.deepEqual(log.prepared(approval_sha256), prepared);
  let calls = 0;
  const submit = async () => { calls += 1; return { status: 'SUCCESS' }; };
  const yes = async () => true;
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, log, submit, fixtureNow, async () => false),
    { code: 'payer_signature_missing' });

  await assert.rejects(submitSigned(tx, approval_sha256, { ...prepared, memo: 'x' }, log, submit, fixtureNow, yes),
    { code: 'signed_transaction_mismatch' });
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, log, submit, 1_800_000_025_000, yes),
    { code: 'swap_deadline_passed' });
  assert.equal(log.used(approval_sha256), false);

  assert.deepEqual(await submitSigned(tx, approval_sha256, prepared, log, submit, fixtureNow, yes),
    { transaction_id: prepared.transaction_id, status: 'SUCCESS' });
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, log, submit, fixtureNow, yes),
    { code: 'approval_already_used' });
  assert.equal(calls, 1);
  assert.deepEqual(log.entries().map(entry => entry.stage), ['prepared', 'prepared', 'submitting', 'submitted']);

  const failing = journal(join(dir, 'failing.jsonl'));
  await assert.rejects(submitSigned(tx, approval_sha256, prepared, failing, async () => { throw new Error('network'); },
    fixtureNow, yes), { code: 'submission_failed' });
  assert.equal(failing.used(approval_sha256), true);
  assert.equal(failing.entries().at(-1).status, 'UNKNOWN');
});

test('CLI approves with the typed prefix and refuses replays before reading the network', async t => {
  const dir = tempDir(t);
  const { evidence } = await evidenceAt();
  const cli = fileURLToPath(new URL('./treasury-executor.ts', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args],
    { encoding: 'utf8', timeout: 10_000, env: { ...process.env, HEDERA_TREASURY_KEY: '' } });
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
  const replay = run('execute', evidencePath, approvalPath, journalPath);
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
      value: 10_000_000_000, gas: 300_000, data: '0x' + prepared.calldata, estimate: false, block: 'latest' });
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

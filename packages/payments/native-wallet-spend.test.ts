import assert from 'node:assert/strict';
import { mkdtemp, chmod, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSpendJournal, createSpendPolicy, validateSpend } from './native-wallet-spend.ts';

const now = Date.UTC(2025, 0, 2, 12);
const policy = createSpendPolicy({
  network: 'hedera:mainnet', accountId: '0.0.1001', agentId: 'agent-a', missionIds: ['m1', 'm2'],
  recipients: ['0x' + '1'.repeat(40)], maxPerTxTinybar: '1000', maxFeeTinybar: '100',
  maxPerMissionTinybar: '1500', maxPerAgentDayTinybar: '1500',
});
const req = (nonceByte: string, over: Record<string, unknown> = {}) => ({
  kind: 'nograos_treasury_swap_v1', network: 'hedera:mainnet', asset: 'HBAR', router: '0.0.3045981',
  accountId: '0.0.1001', transactionSha256: nonceByte.repeat(64),
  agentId: 'agent-a', missionId: 'm1', recipient: '0x' + '1'.repeat(40), amountTinybar: '600',
  maxFeeTinybar: '100', nonce: nonceByte.repeat(64), expiresAtMs: now + 60_000, ...over,
});

test('pure validation enforces typed policy including fee', () => {
  assert.equal(validateSpend(policy, req('a'), now).ok, true);
  const reason = (o: Record<string, unknown>) => {
    const d = validateSpend(policy, req('a', o), now);
    return d.ok ? 'ok' : d.reason;
  };
  assert.equal(reason({ recipient: '0x' + '2'.repeat(40) }), 'recipient_not_allowed');
  assert.equal(reason({ network: 'hedera:testnet' }), 'request_malformed');
  assert.equal(reason({ accountId: '0.0.7' }), 'account_mismatch');
  assert.equal(reason({ agentId: 'agent-b' }), 'agent_mismatch');
  assert.equal(reason({ missionId: 'm3' }), 'mission_not_allowed');
  assert.equal(reason({ expiresAtMs: now }), 'expired');
  assert.equal(reason({ expiresAtMs: now + 3_600_000 }), 'expiry_too_far');
  assert.equal(reason({ maxFeeTinybar: '101' }), 'fee_over_limit');
  assert.equal(reason({ amountTinybar: '901' }), 'amount_over_limit');
  assert.equal(reason({ amountTinybar: 600 }), 'request_malformed');
  assert.equal(reason({ extra: 1 }), 'request_malformed');
  assert.equal(reason({ router: '0.0.1111' }), 'request_malformed');
  assert.equal(reason({ asset: 'USDC' }), 'request_malformed');
  assert.equal(reason({ transactionSha256: 'not-a-digest' }), 'request_malformed');
});

test('journal reserves durably, blocks replay, daily cap and ambiguity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'spend-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  const journal = createSpendJournal(dir, policy, { now: () => now });
  assert.deepEqual(await journal.reserve(req('a')), { ok: true, totalTinybar: '700', day: '2025-01-02' });
  assert.deepEqual(await journal.reserve(req('a')), { ok: false, reason: 'nonce_replayed' });
  assert.deepEqual(await journal.reserve(req('b', { transactionSha256: 'a'.repeat(64) })),
    { ok: false, reason: 'nonce_replayed' });
  assert.equal((await journal.reserve(req('b'))).ok, true); // 1400 total
  assert.deepEqual(await journal.reserve(req('c', { amountTinybar: '1' })), { ok: false, reason: 'daily_limit_exceeded' });

  // A fresh journal instance sees persisted state.
  const again = createSpendJournal(dir, policy, { now: () => now });
  assert.deepEqual(await again.reserve(req('b')), { ok: false, reason: 'nonce_replayed' });
  // Next UTC day resets the cumulative bucket.
  const tomorrow = createSpendJournal(dir, policy, { now: () => now + 86_400_000 });
  assert.equal((await tomorrow.reserve(req('d', { missionId: 'm2', expiresAtMs: now + 86_460_000 }))).ok, true);

  // Stale lock (crash mid-reserve) fails closed.
  await writeFile(join(dir, 'reserve.lock'), 'x', { mode: 0o600 });
  await assert.rejects(again.reserve(req('e')), /locked or ambiguous/);

  // Corrupt entry fails closed.
  const dir2 = await mkdtemp(join(tmpdir(), 'spend-'));
  await chmod(dir2, 0o700);
  await writeFile(join(dir2, `n-${'f'.repeat(64)}.json`), '{', { mode: 0o600 });
  const bad = createSpendJournal(dir2, policy, { now: () => now });
  await assert.rejects(bad.reserve(req('a')), /unreadable/);
});

test('mission cap persists across UTC midnight and policy reload', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'spend-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const limited = createSpendPolicy({ ...policy, maxPerTxTinybar: '700', maxPerMissionTinybar: '900' });
  assert.equal((await createSpendJournal(dir, limited, { now: () => now }).reserve(req('a'))).ok, true);
  const next = now + 86_400_000;
  const restarted = createSpendJournal(dir, limited, { now: () => next });
  assert.deepEqual(await restarted.reserve(req('b', { expiresAtMs: next + 60_000 })),
    { ok: false, reason: 'mission_limit_exceeded' });
});

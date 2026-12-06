import assert from 'node:assert/strict';
import test from 'node:test';
import { Transaction } from '@hiero-ledger/sdk';
import { decideTreasury } from './treasury-agent.ts';
import { matchesPrepared, simulateSwap } from './treasury-executor.ts';
import { fixtureAccount, fixtureMirror, fixtureNow, fixturePolicy } from './treasury-fixtures.ts';
import { prepareNativeTreasury } from './native-treasury-prepare.ts';
import { observeTreasury } from './treasury-observer.ts';
import { readPolicy } from './treasury-decision.ts';

const amount = fixturePolicy.amount_in_tinybar;
const observe = (account: string, amounts: readonly string[]) =>
  observeTreasury(account, amounts, undefined, fixtureMirror().read);

test('prepare uses fresh quotes and exact mirrored simulation before returning canonical unsigned bytes', async () => {
  const evidence = decideTreasury(readPolicy(JSON.stringify(fixturePolicy)), fixtureAccount, [amount],
    await observe(fixtureAccount, [amount]), 'mainnet_read_only', fixtureNow);
  const confirmation = evidence.report.intent_sha256?.slice(0, 12);
  assert.ok(confirmation);
  let simulations = 0;
  const simulate: typeof simulateSwap = async () => {
    simulations++;
    return { ok: true, amount_out_usdc_atomic: '9969006' };
  };
  const draft = await prepareNativeTreasury(evidence, confirmation, { observe, simulate, now: () => fixtureNow });
  assert.equal(simulations, 1);
  assert.match(draft.unsigned_sha256, /^[0-9a-f]{64}$/);
  assert.equal(matchesPrepared(Transaction.fromBytes(Buffer.from(draft.unsigned_b64, 'base64')), draft.prepared), true);
  assert.equal(draft.approval.payer_account, fixtureAccount);
  await assert.rejects(prepareNativeTreasury(evidence, confirmation, {
    observe, now: () => fixtureNow, simulate: async () => ({ ok: false, reason: 'simulation_failed' }),
  }), /simulation_failed/);
});

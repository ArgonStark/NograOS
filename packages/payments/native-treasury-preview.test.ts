import assert from 'node:assert/strict';
import test from 'node:test';
import { treasuryPreview } from './native-treasury-preview.ts';

const unavailable = {
  quotes: 'provider_unavailable', account: 'provider_unavailable', bonzo: 'provider_unavailable',
} as const;

test('native Treasury preview rejects invalid inputs before requesting live data', async () => {
  const unexpected = async () => { throw new Error('unexpected network request'); };
  await assert.rejects(treasuryPreview('0.0.01', '200000000', unexpected), /invalid_treasury_request/);
  await assert.rejects(treasuryPreview('0.0.1', '100000000', unexpected), /budget_below_fee_cap/);
});

test('native Treasury preview reserves the fee cap before asking for swap sizes', async () => {
  const observe = async (account: string, amounts: readonly string[]) => {
    assert.equal(account, '0.0.1');
    assert.deepEqual(amounts, ['100000000', '200000000', '400000000']);
    return unavailable;
  };
  const result = await treasuryPreview('0.0.1', '500000000', observe);
  assert.equal(result.report.decision, 'hold');
  assert.equal(result.report.intent, null);
  assert.equal(result.report.operator_policy.max_total_debit_tinybar, '500000000');
});

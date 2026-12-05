import assert from 'node:assert/strict';
import test from 'node:test';
import { decideTreasury, sha256 } from './treasury-agent.ts';
import { readPolicy } from './treasury-decision.ts';
import { buildSwap, createApproval, freshIntent } from './treasury-executor.ts';
import { fixtureAccount, fixtureEvm, fixtureMirror, fixtureNow, fixturePolicy, words } from './treasury-fixtures.ts';
import { observeTreasury } from './treasury-observer.ts';
import { reconcileSwap } from './treasury-reconcile.ts';

// Every record below is synthetic; its shape follows public Mirror responses for SaucerSwap V1 swaps.
async function setup() {
  const { read } = fixtureMirror();
  const observation = await observeTreasury(fixtureAccount, ['10000000000'], undefined, read);
  const evidence = decideTreasury(readPolicy(JSON.stringify(fixturePolicy)), fixtureAccount, ['10000000000'],
    observation, 'mainnet_read_only', fixtureNow);
  const { approval, approval_sha256 } = createApproval(evidence, evidence.report.intent_sha256!.slice(0, 12),
    Math.floor(fixtureNow / 1000), 600, '11'.repeat(16));
  const { prepared } = buildSwap(freshIntent(approval, evidence, observation, fixtureNow).intent, approval_sha256,
    fixtureNow - 5000);
  return { evidence, approval, approval_sha256, prepared };
}

const fee = 30_000_000;
const out = 9_969_006n;
function chain(input: Awaited<ReturnType<typeof setup>>, change: {
  result?: string; out?: bigint; logOut?: bigint; debit?: number; memo?: string; calldata?: string; missing?: boolean;
  afterHbar?: number; afterUsdc?: number; duplicate?: boolean; reward?: number;
} = {}) {
  const { prepared } = input;
  const amount = Number(prepared.payable_tinybar);
  const ok = (change.result ?? 'SUCCESS') === 'SUCCESS';
  const mirror = fixtureMirror({
    hbar: change.afterHbar ?? 30_000_000_000 - (ok ? amount : 0) - fee + (change.reward ?? 0),
    usdc: change.afterUsdc ?? (ok ? Number(out) : 0),
  });
  const id = '0.0.900001-1800000000-000000000';
  return async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === `/api/v1/transactions/${id}`) {
      if (change.missing) return Response.json({ _status: { messages: [{ message: 'Not found' }] } }, { status: 404 });
      const duplicate = { transaction_id: id, nonce: 0, result: 'DUPLICATE_TRANSACTION', transfers: [] };
      return Response.json({ transactions: [...(change.duplicate ? [duplicate] : []), {
        transaction_id: id, nonce: 0, consensus_timestamp: '1800000003.000000001', result: change.result ?? 'SUCCESS',
        name: 'CONTRACTCALL', entity_id: '0.0.3045981', charged_tx_fee: fee,
        memo_base64: Buffer.from(change.memo ?? prepared.memo).toString('base64'),
        transfers: [{ account: '0.0.802', amount: fee }, ...(ok ? [{ account: '0.0.1456985', amount }] : []),
          { account: fixtureAccount, amount: (change.debit ?? -(ok ? amount + fee : fee)) + (change.reward ?? 0) }],
        staking_reward_transfers: change.reward ? [{ account: fixtureAccount, amount: change.reward }] : [],
        token_transfers: [],
      }] });
    }
    if (path === `/api/v1/contracts/results/${id}`) {
      if (change.missing) return Response.json({ _status: { messages: [{ message: 'Not found' }] } }, { status: 404 });
      return Response.json({
        result: change.result ?? 'SUCCESS', from: fixtureEvm, amount, gas_used: 143_329,
        function_parameters: '0x' + (change.calldata ?? prepared.calldata),
        call_result: '0x' + words(32, 2, amount, change.out ?? out),
        logs: [{ address: '0x000000000000000000000000000000000006f89a', topics: [
          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
          '0x' + words('0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d'), '0x' + words(fixtureEvm)],
        data: '0x' + words(change.logOut ?? change.out ?? out) }],
      });
    }
    return mirror.read(request);
  };
}

test('a successful swap reconciles receipt, router result, USDC log and before/after balances', async () => {
  const input = await setup();
  const report = await reconcileSwap(input, chain(input));
  assert.equal(report.status, 'reconciled');
  assert.equal(report.hashscan, 'https://hashscan.io/mainnet/transaction/1800000003.000000001');
  assert.deepEqual(report.receipt, {
    charged_fee_tinybar: '30000000', gas_used: 143_329, hbar_debited_tinybar: '10030000000',
    usdc_received_atomic: '9969006', minimum_out_usdc_atomic: '9919161', approved_minimum_out_usdc_atomic: '9919161',
  });
  assert.deepEqual(report.before, { hbar_tinybar: '30000000000', usdc_atomic: '0' });
  assert.deepEqual(report.after, { hbar_tinybar: '19970000000', usdc_atomic: '9969006' });
  assert.equal(report.balances, 'exact');
  assert.ok(report.checks.every(check => check.ok));
  assert.equal(report.decision, 'saucerswap_v1_hbar_to_usdc:10000000000');
});

test('pending, on-chain revert and unrelated balance movement are reported separately', async () => {
  const input = await setup();
  assert.equal((await reconcileSwap(input, chain(input, { missing: true }))).status, 'pending');
  const reverted = await reconcileSwap(input, chain(input, { result: 'CONTRACT_REVERT_EXECUTED' }));
  assert.equal(reverted.status, 'failed_on_chain');
  assert.equal(reverted.receipt?.hbar_debited_tinybar, '30000000');
  assert.equal(reverted.balances, 'exact');
  const busy = await reconcileSwap(input, chain(input, { afterHbar: 1 }));
  assert.equal(busy.status, 'reconciled');
  assert.equal(busy.balances, 'other_activity');
});

test('any field that differs from the approved transaction is a mismatch', async () => {
  const input = await setup();
  const failed = async (change: Parameters<typeof chain>[1]) =>
    (await reconcileSwap(input, chain(input, change))).checks.filter(check => !check.ok).map(check => check.name);
  assert.deepEqual(await failed({ out: 9_919_160n }), ['output_at_least_minimum']);
  assert.deepEqual(await failed({ logOut: 1n }), ['usdc_transfer_log_matches']);
  assert.deepEqual(await failed({ debit: -10_030_000_001 }), ['payer_debit_is_amount_plus_fee']);
  assert.deepEqual(await failed({ memo: 'NograOS treasury 0000000000000000' }), ['memo_matches_approval']);
  assert.deepEqual(await failed({ calldata: input.prepared.calldata.replace(/.$/, 'b') }), ['calldata_matches_prepared']);
  assert.equal((await reconcileSwap(input, chain(input, { out: 1n }))).status, 'mismatch');
});

test('an unreachable Mirror never reports a reconciled swap', async () => {
  const input = await setup();
  const report = await reconcileSwap(input, async () => new Response('<html>blocked</html>', { status: 403 }));
  assert.equal(report.status, 'provider_unavailable');
});

test('duplicate submission rows and a staking payout do not turn a real swap into a mismatch', async () => {
  const input = await setup();
  const duplicate = await reconcileSwap(input, chain(input, { duplicate: true }));
  assert.equal(duplicate.status, 'reconciled');
  const rewarded = await reconcileSwap(input, chain(input, { reward: 12_345 }));
  assert.equal(rewarded.status, 'reconciled');
  assert.equal(rewarded.balances, 'exact');
  assert.equal(rewarded.receipt?.hbar_debited_tinybar, '10030000000');
});

test('a prepared transaction outside the approved bounds never reconciles', async () => {
  const input = await setup();
  const wider = { ...input, prepared: { ...input.prepared, minimum_out_usdc_atomic: '1' } };
  const report = await reconcileSwap(wider, chain(wider));
  assert.equal(report.status, 'mismatch');
  assert.deepEqual(report.checks.filter(check => !check.ok).map(check => check.name), ['prepared_within_approval']);
});


test('a pre-venue V1 approval and journal retain their hashes and reconcile after upgrade', async () => {
  const input = await setup();
  const intent = { ...input.evidence.report.intent!, venue: undefined };
  const report = { ...input.evidence.report, intent, intent_sha256: sha256(intent) };
  const evidence = { report, evidence_sha256: sha256(report) } as typeof input.evidence;
  const approval = { ...input.approval, venue: undefined, evidence_sha256: evidence.evidence_sha256,
    intent_sha256: report.intent_sha256 } as typeof input.approval;
  const prepared = { ...input.prepared, venue: undefined } as typeof input.prepared;
  const output = await reconcileSwap({ evidence, approval, approval_sha256: sha256(approval), prepared },
    chain({ ...input, prepared }));
  assert.equal(output.status, 'reconciled');
});

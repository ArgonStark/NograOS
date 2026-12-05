import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decideTreasury, explain, sha256, verifyEvidence } from './treasury-agent.ts';
import { readPolicy } from './treasury-decision.ts';
import { fixtureAccount, fixtureEvm, fixtureMirror, fixtureNow, fixturePolicy } from './treasury-fixtures.ts';
import type { MirrorFixture } from './treasury-fixtures.ts';
import { hbarForUsdc, observeTreasury } from './treasury-observer.ts';
import { v2SwapCalldata } from './treasury-venues.ts';

const amounts = ['20000000000', '5000000000', '10000000000'];
async function decide(mirror: MirrorFixture = {}, policy = {}, at = fixtureNow, sizes = amounts, target?: string) {
  const { read, hits } = fixtureMirror(mirror);
  const merged = readPolicy(JSON.stringify({ ...fixturePolicy, ...policy }));
  const observation = await observeTreasury(fixtureAccount, sizes, undefined, read, 8_000,
    { targetUsdcAtomic: target, slippageBps: merged.max_slippage_bps });
  const evidence = decideTreasury(merged, fixtureAccount, sizes, observation, 'fixture', at);
  return { ...evidence, observation, hits };
}
type Option = { option: string; amount_in_tinybar?: string; status: string; reasons: string[] };
const option = (report: { options: unknown[] }, name: string, amount?: string) =>
  (report.options as Option[]).find(item => item.option === name && item.amount_in_tinybar === amount)!;
const V1 = 'saucerswap_v1_hbar_to_usdc';
const V2 = 'saucerswap_v2_hbar_to_usdc';

test('observer reads account, USDC link, V1 quotes, V2 router simulation and Bonzo at one block', async () => {
  const { observation, hits } = await decide();
  assert.deepEqual(observation.account, {
    account: fixtureAccount, evm_address: fixtureEvm, hbar_tinybar: '30000000000',
    balance_timestamp: '1800000001.000000000', usdc_associated: true, usdc_atomic: '0',
    usdc_frozen: false, auto_association_slots: 0,
  });
  assert.deepEqual(observation.bonzo, { reserve: '0.0.1456986', active: true, frozen: false, block_number: 125 });
  assert.deepEqual(observation.v2, { sqrt_price_x96: '2505414483750479311864138015696',
    quotes: { '5000000000': '4983000', '10000000000': '9968000', '20000000000': '19940000' } });
  assert.equal(observation.gas_price_tinybar, null);
  assert.equal(hits.filter(hit => hit.startsWith('GET /api/v1/blocks')).length, 1);
});

test('agent compares hold, both venues at three sizes and Bonzo, and picks best execution for the smallest size', async () => {
  const { report, evidence_sha256 } = await decide();
  assert.equal(report.decision, 'proposal');
  assert.equal(report.selected, `${V1}:10000000000`);
  assert.deepEqual((report.options as Option[]).map(item => [item.option, item.amount_in_tinybar, item.status]), [
    ['hold', undefined, 'available'],
    [V1, '5000000000', 'blocked'], [V2, '5000000000', 'blocked'],
    [V1, '10000000000', 'eligible'], [V2, '10000000000', 'eligible'],
    [V1, '20000000000', 'blocked'], [V2, '20000000000', 'blocked'],
    ['bonzo_supply_hbar', undefined, 'not_selected'],
  ]);
  assert.deepEqual(option(report, V1, '5000000000').reasons, ['net_below_floor']);
  assert.deepEqual(option(report, V2, '20000000000').reasons, ['spend_limit']);
  assert.deepEqual(report.reasons, ['smallest_eligible_amount', 'best_execution_across_venues', 'owner_approval_required']);
  assert.deepEqual(report.best_execution, { chosen: 'saucerswap-v1', alternative: 'saucerswap-v2', gain_usdc_atomic: '1001' });
  assert.deepEqual(report.intent, {
    scope: 'fixture', action: 'swap_exact_hbar_for_usdc', venue: 'saucerswap-v1', network: 'hedera:mainnet',
    router: '0.0.3045981', pool: '0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d', input_asset: '0.0.0',
    output_asset: '0.0.456858', amount_in_tinybar: '10000000000', maximum_network_fee_tinybar: '100000000',
    maximum_total_debit_tinybar: '10100000000', minimum_out_usdc_atomic: '9919161', recipient: fixtureAccount,
    deadline_unix_s: 1_800_000_025, quote_block_hash: '0x' + 'ab'.repeat(48),
    payer_account: fixtureAccount, recipient_evm: fixtureEvm,
  });
  assert.equal(report.intent_sha256, sha256(report.intent));
  assert.ok(verifyEvidence({ report, evidence_sha256 }));
  assert.match(explain({ report, evidence_sha256 }), /▶ saucerswap_v1_hbar_to_usdc +100 +9\.919161 /);
});

test('the better venue wins, and a large disagreement between venues holds both', async () => {
  const better = await decide({ v2: { '5000000000': '4983000', '10000000000': '9975000', '20000000000': '19940000' } });
  assert.equal(better.report.selected, `${V2}:10000000000`);
  assert.equal(better.report.intent?.router, '0.0.3949434');
  assert.equal(better.report.intent?.minimum_out_usdc_atomic, '9925125');
  assert.deepEqual(better.report.best_execution, { chosen: 'saucerswap-v2', alternative: 'saucerswap-v1', gain_usdc_atomic: '5964' });

  const diverged = await decide({ v2: { '5000000000': '4983000', '10000000000': '9700000', '20000000000': '19940000' } });
  assert.equal(diverged.report.decision, 'hold');
  assert.ok(option(diverged.report, V1, '10000000000').reasons.includes('venue_price_divergence'));
  assert.ok(option(diverged.report, V2, '10000000000').reasons.includes('venue_price_divergence'));

  const v2Down = await decide({ v2: 'fail' });
  assert.equal(v2Down.report.selected, `${V1}:10000000000`);
  assert.deepEqual(option(v2Down.report, V2, '10000000000').reasons, ['provider_unavailable']);
  assert.deepEqual(v2Down.report.reasons, ['smallest_eligible_amount', 'only_eligible_venue', 'owner_approval_required']);
});

test('with a USDC target the agent sizes the shortfall itself, and holds once the target is met', async () => {
  assert.equal(hbarForUsdc(9_919_161n, 100_000_000_000_000n, 100_000_000_000n), 10_000_000_000n);
  const v2 = { '10000000000': '9968000', '11100000000': '11064000' };
  const sized = await decide({ v2 }, { max_total_debit_tinybar: '20100000000' }, fixtureNow, ['10000000000'], '11000000');
  assert.deepEqual(sized.report.objective, { target_usdc_atomic: '11000000', deficit_usdc_atomic: '11000000',
    amount_in_tinybar: '11100000000' });
  assert.equal(sized.report.selected, `${V1}:11100000000`);
  assert.equal(sized.report.intent?.minimum_out_usdc_atomic, '11010148');
  assert.deepEqual(sized.report.reasons, ['covers_usdc_shortfall', 'best_execution_across_venues', 'owner_approval_required']);
  assert.equal(option(sized.report, V1, '10000000000').status, 'eligible');

  const met = await decide({ usdc: 11_000_000 }, {}, fixtureNow, ['10000000000'], '11000000');
  assert.equal(met.report.decision, 'hold');
  assert.deepEqual(met.report.reasons, ['usdc_target_met']);
  assert.deepEqual(option(met.report, 'hold').reasons, ['usdc_target_met']);
});

test('account blockers hold every swap and keep their reasons visible', async () => {
  const unassociated = await decide({ usdc: null });
  assert.equal(unassociated.report.decision, 'hold');
  assert.deepEqual(option(unassociated.report, V1, '10000000000').reasons, ['usdc_not_associated']);
  // Auto-association inside the swap needs about four times the gas, so a free slot is not enough.
  const slots = await decide({ usdc: null, slots: -1 });
  assert.equal(slots.report.decision, 'hold');
  assert.ok(slots.report.reasons.includes('usdc_not_associated'));
  const poor = await decide({ hbar: 15_000_000_000 });
  assert.equal(poor.report.decision, 'hold');
  assert.ok(poor.report.reasons.includes('hbar_reserve_floor'));
  const elsewhere = await decide({}, { recipient: '0.0.900002' });
  assert.ok(elsewhere.report.reasons.includes('recipient_not_treasury_account'));
  const frozen = await decide({ frozenReserve: true });
  assert.deepEqual(option(frozen.report, 'bonzo_supply_hbar').reasons, ['reserve_frozen']);
});

test('provider failures hold without leaking upstream text', async () => {
  const deleted = await decide({ deleted: true });
  assert.equal(deleted.report.decision, 'hold');
  assert.deepEqual(deleted.report.account, { account: fixtureAccount, failure: 'provider_inconsistent' });
  const quotesDown = await decide({ status: path => path.startsWith('/api/v1/blocks') ? 403 : undefined });
  assert.equal(quotesDown.report.decision, 'hold');
  assert.equal(quotesDown.report.block, null);
  assert.equal(option(quotesDown.report, 'bonzo_supply_hbar').status, 'unknown');
  assert.ok(!JSON.stringify(quotesDown.report).includes('fixture failure'));
  const stale = await decide({}, {}, fixtureNow + 60_000);
  assert.equal(stale.report.decision, 'hold');
  assert.ok(stale.report.reasons.includes('stale_quote'));
  assert.ok((stale.report.options as Option[]).filter(item => item.amount_in_tinybar)
    .every(item => item.reasons.includes('stale_quote')));
});

test('V2 calldata is the documented exactInput plus refundETH multicall', () => {
  const data = v2SwapCalldata({ amount_in_tinybar: '2000000000', minimum_out_usdc_atomic: '881168',
    recipient_evm: '0x00000000000000000000000000000000000dbba1', deadline_unix_s: 1_800_000_025 });
  // Reference encoding produced with ethers v6 Interface.encodeFunctionData for the same arguments.
  assert.equal(data.slice(0, 8), 'ac9650d8');
  assert.equal(data.length, 8 + 64 * 17);
  assert.ok(data.includes('c04b8d59'));
  assert.ok(data.includes('0000000000000000000000000000000000163b5a0005dc000000000000000000000000000000000006f89a'));
  assert.ok(data.endsWith('0000000000000000000000000000000000000000000000000000000000000004' +
    '12210e8a00000000000000000000000000000000000000000000000000000000'));
});

test('CLI rejects malformed arguments before any network read', () => {
  const cli = fileURLToPath(new URL('./treasury-agent.ts', import.meta.url));
  for (const args of [[], ['decide'], ['decide', 'missing.json', '0.0.01'], ['approve', 'x', '0.0.1'],
    ['decide', 'p.json', '0.0.1', '--target-usdc', '-1'], ['watch', 'p.json', '0.0.1', '--every', '5', '--out', 'e.json']]) {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args],
      { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^Usage:\n  node treasury-agent\.ts decide/);
  }
});

test('size and account limits hold every venue even when the V1 quote itself is rejected', async () => {
  const { fixtureQuotes } = await import('./treasury-fixtures.ts');
  const v1 = { ...fixtureQuotes, '20000000000': '19936023' };
  const { report } = await decide({ v1, v2: { '5000000000': '4983000', '10000000000': '9968000', '20000000000': '19990000' } });
  assert.deepEqual(option(report, V1, '20000000000').reasons, ['spend_limit', 'quote_reserve_mismatch']);
  assert.deepEqual(option(report, V2, '20000000000').reasons, ['spend_limit']);
  assert.notEqual(report.selected, `${V2}:20000000000`);
});

test('venues are compared net of their own network fee, and only against an eligible alternative', async () => {
  const priced = await decide({ gasPrice: 191 });
  const v1 = (priced.report.options as { option: string; amount_in_tinybar?: string; estimate?: Record<string, unknown> }[])
    .find(item => item.option === V1 && item.amount_in_tinybar === '10000000000')!;
  assert.equal(v1.estimate?.network_fee_tinybar, '49660000');
  assert.equal(v1.estimate?.net_at_limits_usdc_atomic, String(9_919_161 - 49_660));
  const capped = await decide({ gasPrice: 1000 });
  assert.ok(option(capped.report, V1, '10000000000').reasons.includes('network_fee_cap'));

  const strict = await decide({ v2: { '5000000000': '4983000', '10000000000': '9972000', '20000000000': '19940000' } },
    { max_price_impact_bps: 10 });
  assert.equal(strict.report.selected, `${V1}:10000000000`);
  assert.equal(strict.report.best_execution, null);
  assert.ok(strict.report.reasons.includes('only_eligible_venue'));
});

test('one size V2 cannot quote leaves the other sizes quoted, and an impossible shortfall is not sized', async () => {
  const partial = await decide({ v2: { '10000000000': '9968000' } });
  assert.deepEqual(option(partial.report, V2, '5000000000').reasons.slice(0, 1), ['venue_quote_unavailable']);
  assert.equal(option(partial.report, V2, '10000000000').status, 'eligible');
  assert.equal(hbarForUsdc(99_999_999_999n, 100_000_000_000_000n, 100_000_000_000n), null);
});

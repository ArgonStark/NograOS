import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decideTreasury, sha256, verifyEvidence } from './treasury-agent.ts';
import { readPolicy } from './treasury-decision.ts';
import { fixtureAccount, fixtureEvm, fixtureMirror, fixtureNow, fixturePolicy } from './treasury-fixtures.ts';
import { observeTreasury } from './treasury-observer.ts';

const amounts = ['20000000000', '5000000000', '10000000000'];
async function decide(mirror = {}, policy = {}, at = fixtureNow) {
  const { read, hits } = fixtureMirror(mirror);
  const observation = await observeTreasury(fixtureAccount, amounts, undefined, read);
  const evidence = decideTreasury(readPolicy(JSON.stringify({ ...fixturePolicy, ...policy })),
    fixtureAccount, amounts, observation, 'fixture', at);
  return { ...evidence, observation, hits };
}
const option = (report: { options: { option: string; amount_in_tinybar?: string }[] }, name: string, amount?: string) =>
  report.options.find(item => item.option === name && item.amount_in_tinybar === amount) as Record<string, unknown>;

test('observer reads account, USDC relationship, quotes and Bonzo reserve at the quote block', async () => {
  const { observation, hits } = await decide();
  assert.deepEqual(observation.account, {
    account: fixtureAccount, evm_address: fixtureEvm, hbar_tinybar: '30000000000',
    balance_timestamp: '1800000001.000000000', usdc_associated: true, usdc_atomic: '0',
    usdc_frozen: false, auto_association_slots: 0,
  });
  assert.deepEqual(observation.bonzo, { reserve: '0.0.1456986', active: true, frozen: false, block_number: 125 });
  assert.equal(hits.filter(hit => hit.startsWith('GET /api/v1/blocks')).length, 1);
  assert.ok(hits.includes(`GET /api/v1/accounts/${fixtureAccount}/tokens?token.id=0.0.456858&limit=1`));
});

test('agent compares hold, three swap sizes and Bonzo, then proposes the smallest eligible size', async () => {
  const { report, evidence_sha256 } = await decide();
  assert.equal(report.decision, 'proposal');
  assert.equal(report.selected, 'saucerswap_v1_hbar_to_usdc:10000000000');
  assert.deepEqual(report.options.map(item => [item.option, (item as { amount_in_tinybar?: string }).amount_in_tinybar, item.status]), [
    ['hold', undefined, 'available'],
    ['saucerswap_v1_hbar_to_usdc', '5000000000', 'blocked'],
    ['saucerswap_v1_hbar_to_usdc', '10000000000', 'eligible'],
    ['saucerswap_v1_hbar_to_usdc', '20000000000', 'blocked'],
    ['bonzo_supply_hbar', undefined, 'not_selected'],
  ]);
  assert.deepEqual(option(report, 'saucerswap_v1_hbar_to_usdc', '5000000000').reasons, ['net_below_floor']);
  assert.deepEqual(option(report, 'saucerswap_v1_hbar_to_usdc', '20000000000').reasons, ['spend_limit']);
  assert.deepEqual(option(report, 'bonzo_supply_hbar').reasons, ['objective_requires_usdc']);
  assert.deepEqual(report.intent, {
    scope: 'fixture', action: 'swap_exact_hbar_for_usdc', network: 'hedera:mainnet', router: '0.0.3045981',
    pool: '0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d', input_asset: '0.0.0', output_asset: '0.0.456858',
    amount_in_tinybar: '10000000000', maximum_network_fee_tinybar: '100000000',
    maximum_total_debit_tinybar: '10100000000', minimum_out_usdc_atomic: '9919161', recipient: fixtureAccount,
    deadline_unix_s: 1_800_000_025, quote_block_hash: '0x' + 'ab'.repeat(48),
    payer_account: fixtureAccount, recipient_evm: fixtureEvm,
  });
  assert.equal(report.intent_sha256, sha256(report.intent));
  assert.ok(verifyEvidence({ report, evidence_sha256 }));
  assert.ok(!verifyEvidence({ report: { ...report, decision: 'hold' }, evidence_sha256 }));
});

test('account blockers hold every swap and keep their reasons visible', async () => {
  const unassociated = await decide({ usdc: null });
  assert.equal(unassociated.report.decision, 'hold');
  assert.deepEqual(option(unassociated.report, 'saucerswap_v1_hbar_to_usdc', '10000000000').reasons, ['usdc_not_associated']);
  assert.equal((await decide({ usdc: null, slots: -1 })).report.decision, 'proposal');

  const poor = await decide({ hbar: 15_000_000_000 });
  assert.equal(poor.report.decision, 'hold');
  assert.ok(poor.report.reasons.includes('hbar_reserve_floor'));

  const elsewhere = await decide({}, { recipient: '0.0.900002' });
  assert.deepEqual(elsewhere.report.reasons.filter(reason => reason.startsWith('recipient')), ['recipient_not_treasury_account']);

  const frozen = await decide({ frozenReserve: true });
  assert.deepEqual(option(frozen.report, 'bonzo_supply_hbar').reasons, ['reserve_frozen']);
  assert.equal(option(frozen.report, 'bonzo_supply_hbar').status, 'blocked');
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
  assert.deepEqual(stale.report.reasons, ['stale_quote']);
});

test('CLI rejects malformed arguments before any network read', () => {
  const cli = fileURLToPath(new URL('./treasury-agent.ts', import.meta.url));
  for (const args of [[], ['decide'], ['decide', 'missing.json', '0.0.01'], ['approve', 'x', '0.0.1']]) {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args],
      { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^Usage: node treasury-agent\.ts decide/);
  }
});

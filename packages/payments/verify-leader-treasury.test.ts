import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './treasury-agent.ts';

test('live wallet review and recorded block verification reject changed, cross-network, historic and altered inputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'treasury-review-'));
  try {
    const account = '0.0.900001';
    const now = Date.now();
    const b = {
      number: 125,
      hash: '0x' + 'ab'.repeat(48),
      timestamp: String(Math.floor(now / 1000) - 5) + '.000000001',
    };
    const authenticated = { number: b.number, hash: b.hash, timestamp: { to: b.timestamp } };
    const report = {
      kind: 'treasury_agent_decision_v1',
      source: 'mainnet_read_only',
      network: 'hedera:mainnet',
      evaluated_at: new Date(now).toISOString(),
      account: { account, hbar_tinybar: '0', usdc_associated: false },
      block: b,
      pool: { whbar_reserve_tinybar: '100', usdc_reserve_atomic: '100' },
      operator_policy: { max_quote_age_seconds: 30 },
      intent: null,
      intent_sha256: null,
      decision: 'hold',
      selected: 'hold',
      reasons: ['usdc_not_associated'],
      options: [{ venue: 'saucerswap-v1', status: 'blocked', reasons: ['usdc_not_associated'] }],
      market_events: null,
    };
    const ev = join(dir, 'e.json'), block = join(dir, 'block.json');
    function verify(r: typeof report, hash = sha256(r), archive = false) {
      writeFileSync(ev, JSON.stringify({ report: r, evidence_sha256: hash }));
      const run = spawnSync(process.execPath, [
        fileURLToPath(new URL('./verify-leader-treasury.mjs', import.meta.url)),
        ev,
        account,
        ...(archive ? ['--recorded-block', block] : []),
      ], { encoding: 'utf8' });
      return JSON.parse(run.stdout);
    }
    writeFileSync(block, JSON.stringify(authenticated));
    assert.equal(verify(report).wallet_signing, false);
    assert.equal(verify(report, 'aa'.repeat(32)).error, 'evidence_hash_mismatch');
    assert.equal(verify({ ...report, network: 'hedera:testnet' }).error, 'network_mismatch');
    assert.equal(verify({ ...report, source: 'fixture' }).error, 'not_mainnet_observation');
    assert.equal(verify({ ...report, account: { ...report.account, account: '0.0.555' } }).error, 'account_mismatch');
    assert.equal(verify(report, undefined, true).mode, 'archived_decision_with_matching_block_file');
    writeFileSync(block, JSON.stringify({ ...authenticated, number: 126 }));
    assert.equal(verify(report, undefined, true).error, 'recorded_block_mismatch');
    const historic = {
      ...report,
      evaluated_at: new Date(now - 300000).toISOString(),
      block: { ...b, timestamp: String(Math.floor(now / 1000) - 305) + '.000000001' },
    };
    assert.equal(verify(historic).error, 'market_quote_expired');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

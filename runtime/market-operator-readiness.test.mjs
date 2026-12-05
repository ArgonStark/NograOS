import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const CLI = fileURLToPath(new URL('./market-operator-readiness.mjs', import.meta.url));
const exec = promisify(execFile);
const stamp = () => Math.floor(Date.now() / 1000);
const archive = (report, observed_at_unix_s = stamp()) => ({ observed_at_unix_s, report });
const base = { version: 1, scope: 'fixture' };
const workerGates = Object.fromEntries(['approval', 'release', 'catalog', 'health', 'order', 'worker', 'provider', 'transport']
  .map(gate => [gate, 'ready']));

async function run(input, ...args) {
  const dir = await mkdtemp(join(tmpdir(), 'market-preflight-'));
  try {
    if (input !== undefined) {
      const file = join(dir, 'private-evidence.json');
      await writeFile(file, JSON.stringify(input), { mode: 0o600 });
      args.unshift('--evidence', file);
    }
    const result = await exec(process.execPath, [CLI, ...args], { timeout: 5000 }).catch(error => error);
    assert.equal(result.stderr, '');
    return { exit: result.code ?? 0, output: JSON.parse(result.stdout), stdout: result.stdout };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('default describes the three contracts and preserves missing evidence', async () => {
  const { exit, output } = await run();
  assert.equal(exit, 0);
  assert.deepEqual(output.services.map(row => [row.service_id, row.order_version, row.catalog_mode, row.payment_mode]), [
    ['evidence-extraction', 1, 'quote_only', 'challenge_only'],
    ['text-inference', 2, 'local', 'disabled'],
    ['csv-summary', 2, 'private', 'unpaid_demo'],
  ]);
  assert(output.services.every(row => row.capacity.state === 'missing' && row.purchase.state === 'disabled'));
  assert.equal(output.services[0].settlement.state, 'missing');
});

test('fixture capacity and estimated economics cannot authorize public capacity or settlement', async () => {
  const now = stamp();
  const secret = 'fixture_input_private-48';
  const { exit, output, stdout } = await run({ ...base,
    extraction: archive({ scope: 'fixture', ready: true, reason: 'ready', gates: workerGates, token: secret }),
    inference_quote: archive({ status: 'quoted', quote: { deadline_unix_s: now + 60 }, estimated_cost_tinybar: '4500', prompt: secret,
      inference_capacity: { state: 'available', valid_until_unix_s: now + 10 } }, now),
    csv_recovery: archive({ scope: 'loopback_csv_acceptance', result_replay: 'byte_identical', wrong_bearer: 404,
      worker_runs: 1, deliveries: 1, billing: 'unpaid_demo', order_id: secret }),
    sale_qualification: archive({ status: 'qualified', order_id: secret }),
  });
  assert.equal(exit, 0);
  assert(output.services.every(row => row.capacity.state === 'present' && row.capacity.source === 'fixture' &&
    row.purchase.state === 'disabled'));
  assert.equal(output.services[0].settlement.reason, 'fixture_is_not_mainnet_evidence');
  assert.equal(output.mainnet_settlement, 'not_checked');
  assert.equal(output.production_capacity, 'not_checked');
  assert(!stdout.includes(secret));
  assert(!stdout.includes('estimated_cost_tinybar'));
});

test('expired and failed evidence use separate states and preserve other observations', async () => {
  const now = stamp();
  const { exit, output } = await run({ ...base,
    extraction: archive({ scope: 'fixture', ready: true, reason: 'ready', gates: workerGates }, now - 20),
    provider: archive({ provider: 'blocky402', network: 'hedera:mainnet', asset: '0.0.0', checked_at_unix_s: now,
      discovery_source: 'saved_file', state: 'unavailable', proof_levels: { mirror_settlement: 'not_checked' } }, now),
    inference_quote: archive({ status: 'quoted', quote: { deadline_unix_s: now + 60 },
      inference_capacity: { state: 'available', valid_until_unix_s: now - 1 } }, now - 10),
    inference_recovery: { observed_at_unix_s: now, error: true },
  });
  const [extraction, inference, csv] = output.services;
  assert.equal(exit, 1);
  assert.equal(extraction.capacity.state, 'expired');
  assert.equal(extraction.provider.state, 'error');
  assert.equal(inference.capacity.state, 'expired');
  assert.equal(inference.result_recovery.state, 'error');
  assert.equal(csv.capacity.state, 'missing');
});

test('upstream inference failures cannot carry positive capacity', async () => {
  const now = stamp();
  const { exit, output } = await run({ ...base, inference_quote: archive({ status: 'unavailable', http_status: 503,
    quote: { deadline_unix_s: now + 60 }, inference_capacity: { state: 'available', valid_until_unix_s: now + 10 },
  }, now) });
  assert.equal(exit, 1);
  assert.equal(output.services[1].capacity.reason, 'inference_quote_upstream_failed');
  assert.equal(output.services[1].capacity.state, 'error');
});

test('a closed checkout leaves verifier errors and the original pending attempt visible', async () => {
  const { exit, output } = await run({ version: 1, scope: 'operator_archive', extraction: archive({
    scope: 'live_read_only', ready: false, reason: 'checkout_closed',
    gates: { ...workerGates, approval: 'checkout_closed', order: 'payment_already_recorded',
      worker: 'not_required_for_replay', provider: 'verifier_timeout' },
    recovery: { payment: 'pending_reconciliation', delivery: 'none' },
  }) });
  const [extraction] = output.services;
  assert.equal(exit, 1);
  assert.equal(extraction.activation_gate.reason, 'checkout_closed');
  assert.equal(extraction.verifier_gate.state, 'error');
  assert.equal(extraction.verifier_gate.reason, 'verifier_timeout');
  assert.equal(extraction.result_recovery.payment_state, 'pending_reconciliation');
  assert.equal(extraction.purchase.state, 'disabled');
});

test('saved hosted verification and saved Mirror qualification have separate provenance', async () => {
  const now = stamp(), reported = '0.0.123@1700000000.000000001';
  const input = { version: 1, scope: 'operator_archive', provider: archive({ provider: 'blocky402',
    network: 'hedera:mainnet', asset: '0.0.0', checked_at_unix_s: now, discovery_source: 'live',
    discovery_status: 'matched', state: 'native_hbar_verified', contract: { checked: true, mismatches: [] },
    evidence: { accepted: true, basis: 'hosted_verify_response' },
    proof_levels: { public_discovery: 'observed', hosted_verify: 'saved_response_accepted', mirror_settlement: 'not_checked' },
  }, now) };
  const verifyOnly = await run(input);
  assert.equal(verifyOnly.output.services[0].provider.reason, 'saved_hosted_verify_report');
  assert.equal(verifyOnly.output.services[0].settlement.state, 'missing');

  const { exit, output, stdout } = await run({ ...input, sale_qualification: archive({ status: 'qualified',
    order_id: 'private-order', transaction_id: reported, network: 'hedera:mainnet', asset: '0.0.0', unit: 'tinybar',
    external_gross_atomic: '6600', consensus_timestamp: '1700000002.000000001',
    mirror_url: 'https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/0.0.123-1700000000-000000001?nonce=0&scheduled=false',
  }, now) });
  assert.equal(exit, 0);
  assert.equal(output.services[0].settlement.reason, 'saved_mirror_qualification_report');
  assert.equal(output.services[0].settlement.source, 'operator_archive');
  assert.equal(output.services[0].purchase.state, 'disabled');
  assert(!stdout.includes(reported));
  assert(!stdout.includes('private-order'));
  assert(!stdout.includes('mirrornode.hedera.com'));
});

test('local probe rejects redirects, oversized bodies and non-loopback origins', async t => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push([req.method, req.url, req.headers.authorization]);
    if (hits.length === 1) res.writeHead(302, { Location: '/private' }).end();
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end('a'.repeat(65_537));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const candidate of [origin, origin, 'https://example.invalid']) {
    const { exit, output, stdout } = await run(undefined, '--csv-origin', candidate);
    assert.equal(exit, 1);
    assert.equal(output.services[2].quote.state, 'error');
    assert(!stdout.includes(candidate));
  }
  assert.deepEqual(hits, [['GET', '/api/csv-offer', undefined], ['GET', '/api/csv-offer', undefined]]);
});

test('invalid input version prints only a safe failure', async () => {
  const { exit, stdout } = await run({ version: 9, scope: 'fixture', token: 'private-invalid-91' });
  assert.equal(exit, 2);
  assert(!stdout.includes('private-invalid-91'));
});

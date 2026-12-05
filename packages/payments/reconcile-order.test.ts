import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPaymentEndpoint } from './adapter.ts';

const cli = fileURLToPath(new URL('./reconcile-order.ts', import.meta.url));
const transactionId = '0.0.200@1700000000.000000001';
const mirrorId = '0.0.200-1700000000-000000001';
const record = {
  transaction_id: mirrorId, nonce: 0, scheduled: false, name: 'CRYPTOTRANSFER',
  result: 'SUCCESS', consensus_timestamp: '1700000001.000000001',
  memo_base64: Buffer.from('order-1').toString('base64'),
  token_transfers: [], nft_transfers: [], staking_reward_transfers: [], charged_tx_fee: 7,
  transfers: [
    { account: '0.0.100', amount: 6300, is_approval: false },
    { account: '0.0.91', amount: -6300, is_approval: false },
    { account: '0.0.200', amount: -7, is_approval: false },
    { account: '0.0.3', amount: 7, is_approval: false },
  ],
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'orders #1?.sqlite');
  const log = join(dir, 'requests');
  const preload = join(dir, 'mock-fetch.mjs');
  writeFileSync(log, '');
  writeFileSync(preload, `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async request => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify([request.method, request.url, request.redirect]) + '\\n');
      switch (process.env.MIRROR_FIXTURE) {
        case 'match': return Response.json({ transactions: [${JSON.stringify(record)}] });
        case 'wrong': return Response.json({ transactions: [{ ...${JSON.stringify(record)}, transfers: [] }] });
        case 'oversize': return new Response(' '.repeat(256 * 1024) + JSON.stringify({ transactions: [${JSON.stringify(record)}] }));
        case 'timeout': return new Promise((_, reject) => {
          const limit = setTimeout(() => reject(new Error('test watchdog')), 12000);
          request.signal.addEventListener('abort', () => { clearTimeout(limit); reject(request.signal.reason); });
        });
        default: throw new Error('private upstream error');
      }
    };
  `);
  const run = (id: string, mode = 'offline') => {
    const child = spawnSync(process.execPath, ['--import', preload, cli, path, id], {
      encoding: 'utf8', env: { MIRROR_FIXTURE: mode }, timeout: 9000,
    });
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /private upstream error|private fingerprint/);
    return { exit: child.status, report: child.stdout ? JSON.parse(child.stdout) : null };
  };
  return { path, run, calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

function seed(path: string) {
  const db = new DatabaseSync(path);
  try {
    for (const id of ['order-1', 'other']) {
      createPaymentEndpoint({
        orderId: id, amountAtomic: '6300', asset: '0.0.0', feePayer: '0.0.200',
        recipient: '0.0.100', resourceUrl: 'https://worker.invalid/' + id,
      }, { verify: async () => assert.fail(), settle: async () => assert.fail() }, db);
      const transaction = id === 'order-1' ? transactionId : '0.0.200@1700000000.000000002';
      db.prepare('INSERT INTO payment_attempts VALUES (?,?,?,?)').run(id, 'private fingerprint', transaction, 'pending_reconciliation');
      if (id === 'order-1') {
        db.prepare('INSERT INTO payment_buyer_bindings VALUES (?,?,?)').run(id, transaction, '0.0.91');
      }
    }
  } finally { db.close(); }
}

test('reconciliation command settles only the named attempt and skips fetch on rerun or unknown order', t => {
  const f = fixture(t);
  seed(f.path);
  const expected = { exit: 0, report: { order_id: 'order-1', status: 'settled', transaction_id: transactionId } };
  assert.deepEqual(f.run('order-1', 'match'), expected);
  assert.deepEqual(f.run('order-1'), expected);
  assert.deepEqual(f.run('other'), { exit: 3, report: {
    order_id: 'other', status: 'pending_reconciliation', transaction_id: '0.0.200@1700000000.000000002',
    buyer_binding: 'legacy_unbound',
  } });
  assert.deepEqual(f.run('missing'), { exit: 4, report: { order_id: 'missing', status: 'unknown', transaction_id: null } });
  assert.deepEqual(f.calls(), [['GET', `https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/${mirrorId}?nonce=0&scheduled=false`, 'error']]);
  const db = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT status FROM payment_attempts WHERE order_id='other'").get()?.status, 'pending_reconciliation');
  } finally { db.close(); }
});

test('outage, mismatch, oversized proof and deadline leave a recoverable pending attempt', t => {
  const f = fixture(t);
  seed(f.path);
  for (const mode of ['offline', 'wrong', 'oversize', 'timeout']) {
    assert.deepEqual(f.run('order-1', mode), {
      exit: 3, report: { order_id: 'order-1', status: 'pending_reconciliation', transaction_id: transactionId },
    });
  }
  assert.equal(f.calls().length, 4);
  assert.equal(f.run('order-1', 'match').exit, 0);
});

test('missing database and invalid ID return errors without creating a file or fetching', t => {
  const f = fixture(t);
  assert.deepEqual(f.run('order-1'), { exit: 1, report: null });
  assert.deepEqual(f.run('invalid order'), { exit: 2, report: null });
  assert.equal(existsSync(f.path), false);
  assert.deepEqual(f.calls(), []);
});

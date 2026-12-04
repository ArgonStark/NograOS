import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPaymentEndpoint } from './adapter.ts';

const cli = fileURLToPath(new URL('./settlement-audit.ts', import.meta.url));
const privateText = 'PRIVATE operator fixture. Never include this.';
const amount = '9007199254740993';

function database(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'settlement-audit-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, 'orders.sqlite');
}

function readReport(path: string) {
  const run = spawnSync(process.execPath, [cli, path], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.equal((run.stdout + run.stderr).includes(privateText), false);
  return JSON.parse(run.stdout);
}

function attempt(db: DatabaseSync, id: string, seconds: number, status = 'settled') {
  createPaymentEndpoint({
    orderId: id, resourceUrl: 'https://worker.invalid/' + id, asset: '0.0.0',
    amountAtomic: amount, recipient: '0.0.100', feePayer: '0.0.200',
  }, {
    verify: async () => assert.fail('audit must never verify'),
    settle: async () => assert.fail('audit must never settle'),
  }, db);
  const transaction = `0.0.200@${seconds}.000000001`;
  db.prepare('INSERT OR IGNORE INTO payment_attempts VALUES (?,?,?,?)').run(id, privateText, transaction, status);
  return transaction;
}

test('audit separates settled, expired, unknown and pending and excludes only exact paid links', t => {
  const path = database(t);
  const db = new DatabaseSync(path);
  // Legacy payment-ledger records precede creation of the operational tables.
  for (const [index, id] of ['active', 'expired', 'missing', 'linked', 'wrong-link', 'demo-later-paid'].entries()) {
    attempt(db, id, index + 10);
  }
  const linkedTx = db.prepare("SELECT transaction_id FROM payment_attempts WHERE order_id='linked'").get()!.transaction_id;
  attempt(db, 'active', 10);
  attempt(db, 'pending', 20, 'pending_reconciliation');
  db.exec(`
    CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT NOT NULL, snapshot_json TEXT NOT NULL);
    CREATE TABLE deliveries(order_id TEXT PRIMARY KEY, state TEXT, result_json TEXT);
    CREATE TABLE paid_deliveries(order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE NOT NULL, receipt_json TEXT NOT NULL);
  `);
  const now = Math.floor(Date.now() / 1000);
  for (const id of ['active', 'expired', 'pending', 'linked', 'demo', 'demo-later-paid', 'wrong-link']) {
    const deadline = ['expired', 'pending'].includes(id) ? now : now + 3600;
    db.prepare('INSERT INTO admissions VALUES (?,?,?)').run(id, privateText, JSON.stringify({
      order_id: id, status: 'quoted', guard: { decision: 'approved' }, quote: { deadline_unix_s: deadline },
    }));
  }
  db.prepare('INSERT INTO deliveries VALUES (?,?,?)').run('demo', 'delivered', privateText);
  db.prepare('INSERT INTO deliveries VALUES (?,?,?)').run('demo-later-paid', 'delivered', privateText);
  db.prepare('INSERT INTO paid_deliveries VALUES (?,?,?)').run('linked', linkedTx, privateText);
  db.prepare('INSERT INTO paid_deliveries VALUES (?,?,?)').run('wrong-link', '0.0.200@99.000000001', privateText);
  db.close();
  const before = readFileSync(path);
  const report = readReport(path);
  assert.deepEqual(report.missing_tables, []);
  assert.deepEqual(report.settled_unlinked.map((r: { order_id: string }) => r.order_id), ['active', 'demo-later-paid', 'wrong-link']);
  assert.deepEqual(report.expired_admission.map((r: { order_id: string }) => r.order_id), ['expired']);
  assert.deepEqual(report.unknown_admission[0], {
    order_id: 'missing', transaction_id: '0.0.200@12.000000001', amount_atomic: amount, admission_state: 'unknown',
  });
  assert.deepEqual(report.pending_reconciliation, [{
    order_id: 'pending', transaction_id: '0.0.200@20.000000001', amount_atomic: amount, admission_state: 'expired',
  }]);
  assert.deepEqual(readFileSync(path), before);
});

test('legacy tables are disclosed and missing admissions and unavailable amounts stay unknown', t => {
  const path = database(t);
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE unrelated (id INTEGER)');
  const empty = readReport(path);
  assert.ok(empty.missing_tables.includes('payment_attempts'));
  assert.deepEqual(empty.settled_unlinked, []);
  attempt(db, 'legacy', 42);
  db.exec('DROP TABLE payment_orders');
  db.close();
  const report = readReport(path);
  assert.deepEqual(report.missing_tables, ['payment_orders', 'admissions', 'paid_deliveries']);
  assert.deepEqual(report.unknown_admission, [{
    order_id: 'legacy', transaction_id: '0.0.200@42.000000001', amount_atomic: null, admission_state: 'unknown',
  }]);
});

test('audit fails for a nonexistent path without creating a database', t => {
  const path = database(t);
  const run = spawnSync(process.execPath, [cli, path], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal(existsSync(path), false);
});

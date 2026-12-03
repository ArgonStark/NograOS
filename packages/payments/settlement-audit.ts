// Local operator command. Only the stored order ID and transaction ID establish a paid link.
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function parseRecord(value: unknown) {
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function tinybars(value: unknown, orderId: unknown): string | null {
  const challenge = parseRecord(value);
  const terms = challenge?.accepts;
  if (challenge?.x402Version !== 2 || !Array.isArray(terms) || terms.length !== 1) return null;
  const term = terms[0];
  const amount = term?.amount;
  if (term?.scheme !== 'exact' || term?.network !== 'hedera:mainnet' || term?.asset !== '0.0.0' ||
      term?.extra?.orderId !== orderId || typeof amount !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(amount) || BigInt(amount) > 9223372036854775807n) return null;
  return amount;
}

function admissionState(value: unknown, orderId: unknown, now: number) {
  const snapshot = parseRecord(value);
  if (!snapshot || snapshot.order_id !== orderId) return 'unknown';
  if (snapshot.status === 'rejected' && snapshot.guard?.decision === 'denied') return 'rejected';
  const deadline = snapshot.quote?.deadline_unix_s;
  if (snapshot.status !== 'quoted' || snapshot.guard?.decision !== 'approved' ||
      !Number.isSafeInteger(deadline) || deadline < 0) return 'unknown';
  return now >= deadline ? 'expired' : 'active';
}

type Entry = {
  order_id: string | null;
  transaction_id: string | null;
  amount_atomic: string | null;
  admission_state: ReturnType<typeof admissionState>;
};

function audit(path: string) {
  const db = new DatabaseSync(resolve(path), { readOnly: true });
  try {
    db.exec('BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
    const now = Math.floor(Date.now() / 1000);
    const report = {
      as_of_unix_s: now,
      missing_tables: ['payment_attempts', 'payment_orders', 'admissions', 'paid_deliveries'].filter(t => !tables.has(t)),
      settled_unlinked: [] as Entry[],
      expired_admission: [] as Entry[],
      unknown_admission: [] as Entry[],
      pending_reconciliation: [] as Entry[],
    };
    if (!tables.has('payment_attempts')) return report;
    const orders = tables.has('payment_orders');
    const admissions = tables.has('admissions');
    const links = tables.has('paid_deliveries');
    const attempts = db.prepare(`
      SELECT a.order_id, a.transaction_id, a.status,
             ${orders ? 'p.quote' : 'NULL'} AS quote,
             ${admissions ? 's.snapshot_json' : 'NULL'} AS snapshot
      FROM payment_attempts a
      ${orders ? 'LEFT JOIN payment_orders p ON p.order_id = a.order_id' : ''}
      ${admissions ? 'LEFT JOIN admissions s ON s.order_id = a.order_id' : ''}
      WHERE a.status = 'pending_reconciliation' OR
        (a.status = 'settled' ${links ? `AND NOT EXISTS (
          SELECT 1 FROM paid_deliveries d WHERE d.order_id = a.order_id AND d.transaction_id = a.transaction_id
        )` : ''})
      ORDER BY a.order_id, a.transaction_id
    `);
    for (const row of attempts.iterate()) {
      const state = admissionState(row.snapshot, row.order_id, now);
      const entry = {
        order_id: typeof row.order_id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(row.order_id) ? row.order_id : null,
        transaction_id: typeof row.transaction_id === 'string' &&
          /^\d+\.\d+\.\d+@[1-9]\d*\.\d{9}$/.test(row.transaction_id) ? row.transaction_id : null,
        amount_atomic: tinybars(row.quote, row.order_id), admission_state: state,
      };
      if (row.status === 'pending_reconciliation') report.pending_reconciliation.push(entry);
      else if (state === 'expired') report.expired_admission.push(entry);
      else if (state === 'unknown') report.unknown_admission.push(entry);
      else report.settled_unlinked.push(entry);
    }
    return report;
  } finally { db.close(); }
}

if (process.argv.length !== 3 || !process.argv[2]) {
  console.error('Usage: node settlement-audit.ts DATABASE');
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(audit(process.argv[2]), null, 2));
  } catch {
    console.error('Could not read the settlement audit database or its schema.');
    process.exitCode = 1;
  }
}

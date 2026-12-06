import { DatabaseSync } from 'node:sqlite';
import { isAbsolute } from 'node:path';
import { mainnetMirror, mirrorTransactionId } from '../packages/payments/mirror.ts';
import { positiveTinybar } from '../packages/payments/tinybar.ts';
import { createMarketServer } from './market-http.ts';
import { invokedDirectly } from './node-entrypoint.ts';

export const hostedApplicationId = 0x4e484d31;
const path = '/api/mainnet/inference/revenue';
const network = 'hedera:mainnet';
const asset = '0.0.0';

export function hostedRevenueReport(db: DatabaseSync) {
  if (
    db.prepare('PRAGMA application_id').get()?.application_id !==
      hostedApplicationId
  ) {
    throw new Error('Wrong market.');
  }
  const count = Number(
    db.prepare('SELECT count(*) n FROM hosted_orders WHERE public_sale=1').get()
      ?.n,
  );
  const hasTable = (table: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'")
      .get(table);
  // A new hosted ledger has no payment/spend tables until the first purchase.
  const legacy = hasTable('payment_attempts')
    ? `EXISTS(SELECT 1 FROM payment_attempts a WHERE a.order_id=o.order_id
        AND a.transaction_id=o.verified_tx AND a.status='settled')`
    : '0';
  const native = hasTable('hosted_native_invoices')
    ? `EXISTS(SELECT 1 FROM hosted_native_invoices n WHERE n.order_id=o.order_id
        AND n.transaction_id=o.verified_tx AND n.proof IS NOT NULL)`
    : '0';
  const rows = count === 0 ? [] : db.prepare(
    `SELECT o.order_id,o.verified_tx,o.amount_atomic,o.consensus_timestamp,o.mirror_url
    FROM hosted_orders o
    JOIN spend s ON s.order_id=o.order_id AND s.transaction_id=o.verified_tx AND s.vendor=o.model
    WHERE o.public_sale=1 AND (${legacy} OR ${native}) AND s.status='completed' AND o.delivered_digest=s.output_sha256
    ORDER BY o.consensus_timestamp,o.order_id`,
  ).all();
  if (rows.length !== count) {
    throw new Error('Inconsistent independent sale records.');
  }
  const receipts = rows.map((r) => {
    const tx = String(r.verified_tx);
    const mirrorId = mirrorTransactionId(tx);
    if (
      !mirrorId || !positiveTinybar(r.amount_atomic) ||
      !/^[1-9]\d*\.\d{9}$/.test(String(r.consensus_timestamp)) ||
      r.mirror_url !==
        mainnetMirror + '/api/v1/transactions/' + mirrorId +
          '?nonce=0&scheduled=false'
    ) {
      throw new Error('Inconsistent Mainnet proof.');
    }
    return {
      order_id: r.order_id,
      transaction_id: tx,
      status: 'qualified',
      network,
      asset,
      unit: 'tinybar',
      external_gross_atomic: r.amount_atomic,
      consensus_timestamp: r.consensus_timestamp,
      mirror_url: r.mirror_url,
      hashscan_url: 'https://hashscan.io/mainnet/transaction/' + mirrorId,
    };
  });
  return {
    version: 1,
    network,
    asset,
    unit: 'tinybar',
    receipts,
    settled_external_gross_atomic: receipts.reduce(
      (sum, r) => sum + BigInt(r.external_gross_atomic),
      0n,
    ).toString(),
  };
}

export function evidenceHandler(file: string, origin: string) {
  if (
    !isAbsolute(file) || new URL(origin).origin !== origin ||
    new URL(origin).protocol !== 'https:'
  ) {
    throw new Error();
  }
  return async (request: Request) => {
    if (request.method !== 'GET' || request.url !== origin + path) {
      return new Response(null, { status: 404 });
    }
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      db.exec('BEGIN');
      return Response.json(hostedRevenueReport(db), {
        headers: { 'cache-control': 'no-store' },
      });
    } catch {
      return Response.json({ status: 'evidence_unavailable', network, asset }, {
        status: 503,
        headers: { 'cache-control': 'no-store' },
      });
    } finally {
      db?.close();
    }
  };
}

if (invokedDirectly(import.meta)) {
  try {
    const [file, origin, port, ...extra] = process.argv.slice(2);
    if (extra.length || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
      throw new Error();
    }
    createMarketServer({ origin }, evidenceHandler(file, origin), '').listen(
      Number(port),
      '127.0.0.1',
    );
  } catch {
    console.error(
      'Usage: node runtime/hosted-revenue.ts ABSOLUTE_DATABASE HTTPS_ORIGIN PORT',
    );
    process.exitCode = 2;
  }
}

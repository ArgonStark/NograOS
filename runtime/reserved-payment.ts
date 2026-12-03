// Runtime payment entry for the single local execution slot advertised by delivery.py.
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createPaymentEndpoint, type Facilitator } from '../packages/payments/adapter.ts';

type Route = { orderId: string; resourceUrl: string; recipient: string; feePayer: string };

export function createReservedPaymentEndpoint(route: Route, facilitator: Facilitator, db: DatabaseSync) {
  const { orderId, resourceUrl, recipient, feePayer } = route;

  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST' || request.url !== resourceUrl) return new Response(null, { status: 404 });
    try {
      const row = db.prepare('SELECT snapshot_json FROM admissions WHERE order_id=?').get(orderId);
      if (!row) return new Response(null, { status: 404 });
      const snapshot = JSON.parse(String(row.snapshot_json));
      const terms = snapshot?.quote;
      if (snapshot?.order_id !== orderId || snapshot.status !== 'quoted' || snapshot.guard?.decision !== 'approved' ||
          terms?.network !== 'hedera:mainnet' || terms.asset !== '0.0.0' ||
          typeof terms.amount_atomic !== 'string' || !/^[1-9]\d{0,18}$/.test(terms.amount_atomic) ||
          BigInt(terms.amount_atomic) > 9223372036854775807n ||
          !Number.isSafeInteger(terms.estimated_seconds) || terms.estimated_seconds < 1 ||
          !Number.isSafeInteger(terms.deadline_unix_s)) return new Response(null, { status: 409 });

      // The write lock serializes this reservation with other requests and with the delivery queue.
      const reserve = (mayAcquire: boolean) => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const now = Date.now() / 1000;
          const changed = db.prepare(`
            UPDATE worker_capacity SET reserved_order=?, reserved_until_s=? WHERE slot=1
              AND available_until_s >= ? AND ? <= ?
              AND ((reserved_order=? AND reserved_until_s>?) OR (? AND (reserved_order IS NULL OR reserved_until_s<=?)))
              AND NOT EXISTS (SELECT 1 FROM deliveries WHERE state IN ('queued','running') OR order_id=?)
          `).run(orderId, terms.deadline_unix_s, terms.deadline_unix_s, now + terms.estimated_seconds,
            terms.deadline_unix_s, orderId, now, Number(mayAcquire), now, orderId);
          db.exec('COMMIT');
          return changed.changes === 1;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      };
      const signed = request.headers.has('PAYMENT-SIGNATURE');
      // A durable attempt can only return its existing receipt, including after capacity expires.
      const replay = signed && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='payment_attempts'").get() &&
        db.prepare('SELECT 1 FROM payment_attempts WHERE order_id=?').get(orderId);
      if (!replay && !reserve(!signed)) return Response.json({ error: 'capacity_unavailable' }, { status: 409 });

      const guarded: Facilitator = {
        async verify(payment, requirements) {
          const proof = await facilitator.verify(payment, requirements);
          return proof && reserve(false) ? proof : null;
        },
        settle(payment, requirements) {
          if (!reserve(false)) throw new Error('Worker capacity unavailable');
          return facilitator.settle(payment, requirements);
        },
      };
      const handle = createPaymentEndpoint({
        orderId, resourceUrl, recipient, feePayer, asset: terms.asset, amountAtomic: terms.amount_atomic,
      }, guarded, db);
      const response = await handle(request);
      if (response.status === 402 && !reserve(false)) {
        return Response.json({ error: 'capacity_unavailable' }, { status: 409 });
      }
      return response;
    } catch {
      return Response.json({ error: 'payment_unavailable' }, { status: 503 });
    }
  };
}

// Print a local unsigned challenge using the same gate as the runtime handler.
if (import.meta.main) {
  const [file, orderId, resourceUrl, recipient, feePayer] = process.argv.slice(2);
  if (process.argv.length !== 7) {
    console.error('Usage: node runtime/reserved-payment.ts DATABASE ORDER_ID RESOURCE_URL RECIPIENT FEE_PAYER');
    process.exitCode = 2;
  } else {
    let db: DatabaseSync | undefined;
    try {
      const fileUrl = pathToFileURL(file);
      fileUrl.searchParams.set('mode', 'rw');
      db = new DatabaseSync(fileUrl.href);
      db.exec('PRAGMA busy_timeout=5000');
      const offline = async () => { throw new Error('Unsigned challenge only'); };
      const handle = createReservedPaymentEndpoint({ orderId, resourceUrl, recipient, feePayer },
        { verify: offline, settle: offline }, db);
      const response = await handle(new Request(resourceUrl, { method: 'POST' }));
      if (response.status !== 402 || !response.headers.has('PAYMENT-REQUIRED')) {
        throw new Error('Worker capacity unavailable');
      }
      console.log(await response.text());
    } catch {
      console.error('Cannot issue a reserved payment challenge.');
      process.exitCode = 1;
    } finally {
      db?.close();
    }
  }
}

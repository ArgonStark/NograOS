// Server configuration supplies both the merchant accounts and the worker profile pin.
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createPaymentEndpoint, reconcilePayment, storedPaymentReplay, type Facilitator } from '../packages/payments/adapter.ts';
import type { MirrorNodeReader } from '../packages/payments/mirror.ts';
import { invokedDirectly } from './node-entrypoint.ts';

type Route = { orderId: string; resourceUrl: string; recipient: string; feePayer: string; expectedProfileSha256: string };
export type NewCheckoutGate = (orderId: string) => Promise<{ ready: boolean; reason: string }>;

export function createReservedPaymentEndpoint(route: Route, facilitator: Facilitator | null, db: DatabaseSync,
                                              newCheckoutGate?: NewCheckoutGate, readSettlement?: MirrorNodeReader) {
  const {orderId, resourceUrl, recipient, feePayer, expectedProfileSha256} = route;
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST' || request.url !== resourceUrl) return new Response(null, {status: 404});
    try {
      const replay = storedPaymentReplay(db, orderId, request);
      if (replay) {
        if (replay.status !== 202 || !readSettlement) return replay;
        // An exact retry is authorized to check the original transaction even
        // after the quote expires or the original provider becomes unavailable.
        await reconcilePayment(db, orderId, readSettlement);
        return storedPaymentReplay(db, orderId, request) ?? replay;
      }
      if (newCheckoutGate) {
        const gate = await newCheckoutGate(orderId);
        if (!gate.ready) return Response.json({ error: 'checkout_not_ready', reason: gate.reason }, { status: 503 });
      }
      if (!facilitator) return Response.json({ error: 'checkout_not_ready', reason: 'provider_transport_unavailable' }, { status: 503 });
      const row = db.prepare('SELECT snapshot_json FROM admissions WHERE order_id=? AND length(CAST(snapshot_json AS BLOB))<=262144')
        .get(orderId) as {snapshot_json: string} | undefined;
      if (!row) return new Response(null, {status: 404});
      const amount = JSON.parse(row.snapshot_json)?.quote?.amount_atomic;
      const handle = createPaymentEndpoint({orderId, resourceUrl, recipient, feePayer, asset:'0.0.0', amountAtomic:amount},
        facilitator, db, undefined, expectedProfileSha256 ?? '', readSettlement);
      return await handle(request);
    } catch {
      return Response.json({error: 'payment_unavailable'}, {status: 503});
    }
  };
}

// Standalone command prints an unsigned local challenge using the same gate.
if (invokedDirectly(import.meta)) {
  const [file, orderId, resourceUrl, recipient, feePayer] = process.argv.slice(2);
  if (process.argv.length !== 7) {
    console.error('Usage: NOGRA_WORKER_PROFILE_SHA256=<pin> node runtime/reserved-payment.ts DATABASE ORDER_ID RESOURCE_URL RECIPIENT FEE_PAYER');
    process.exitCode = 2;
  } else {
    let db: DatabaseSync | undefined;
    try {
      const url = pathToFileURL(file);
      url.searchParams.set('mode', 'rw');
      db = new DatabaseSync(url.href);
      db.exec('PRAGMA busy_timeout=5000');
      const offline = async () => { throw new Error('Unsigned challenge only'); };
      const handle = createReservedPaymentEndpoint({orderId, resourceUrl, recipient, feePayer,
        expectedProfileSha256: process.env.NOGRA_WORKER_PROFILE_SHA256 ?? ''}, {verify: offline, settle: offline}, db);
      const response = await handle(new Request(resourceUrl, {method:'POST'}));
      if (response.status !== 402 || !response.headers.has('PAYMENT-REQUIRED')) throw new Error('Unavailable');
      console.log(await response.text());
    } catch {
      console.error('Cannot issue a reserved payment challenge.');
      process.exitCode = 1;
    } finally { db?.close(); }
  }
}

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { confirmsNativeHbarPayment, mirrorTransactionId } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';

const network = 'hedera:mainnet';
type JsonObject = Record<string, unknown>;
type Quote = {
  orderId: string;
  resourceUrl: string;
  asset: string;
  amountAtomic: string;
  recipient: string;
  feePayer: string;
};
export type Requirements = {
  scheme: 'exact';
  network: typeof network;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { feePayer: string; orderId: string };
};
type Verified = { transactionId: string; signedOrderId: string };
export type Facilitator = {
  // Verify the exact transfer and signature against requirements, and read
  // signedOrderId from the transaction memo and its canonical Hedera ID.
  verify(payment: JsonObject, requirements: Requirements): Promise<Verified | null>;
  settle(payment: JsonObject, requirements: Requirements): Promise<{
    success: boolean;
    network: string;
    transaction: string;
  }>;
};
type Attempt = {
  fingerprint: string;
  transaction_id: string;
  status: 'pending_reconciliation' | 'settled';
};

const object = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

export function createPaymentEndpoint(
  quote: Quote,
  facilitator: Facilitator,
  db: DatabaseSync,
  settlementTimeoutMs = 5_000,
) {
  quote = { ...quote };
  const entity = /^\d+\.\d+\.\d+$/;
  if (!quote.orderId || Buffer.byteLength(quote.orderId) > 100 ||
      ![quote.asset, quote.recipient, quote.feePayer].every(value => entity.test(value)) ||
      !/^[1-9]\d{0,18}$/.test(quote.amountAtomic) ||
      BigInt(quote.amountAtomic) > 9_223_372_036_854_775_807n) {
    throw new Error('Invalid Hedera server quote');
  }
  const resource = { url: quote.resourceUrl, mimeType: 'application/json' };
  const requirements: Requirements = {
    scheme: 'exact', network, asset: quote.asset, amount: quote.amountAtomic,
    payTo: quote.recipient, maxTimeoutSeconds: 120,
    extra: { feePayer: quote.feePayer, orderId: quote.orderId },
  };
  Object.freeze(requirements.extra);
  Object.freeze(requirements);
  const challenge = { x402Version: 2, resource, accepts: [requirements] };
  const quoteKey = JSON.stringify(challenge);
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_orders (
      order_id TEXT PRIMARY KEY NOT NULL,
      quote TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payment_attempts (
      order_id TEXT PRIMARY KEY NOT NULL,
      fingerprint TEXT NOT NULL,
      transaction_id TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending_reconciliation', 'settled'))
    );
  `);
  db.prepare('INSERT OR IGNORE INTO payment_orders VALUES (?, ?)').run(quote.orderId, quoteKey);
  if (db.prepare('SELECT quote FROM payment_orders WHERE order_id = ?').get(quote.orderId)?.quote !== quoteKey) {
    throw new Error('Order ID already belongs to a different quote');
  }
  const find = db.prepare('SELECT * FROM payment_attempts WHERE order_id = ?');
  const claim = db.prepare("INSERT OR IGNORE INTO payment_attempts VALUES (?, ?, ?, 'pending_reconciliation')");
  const settle = db.prepare("UPDATE payment_attempts SET status = 'settled' WHERE order_id = ?");

  return async function handle(request: Request): Promise<Response> {
    if (request.method !== 'POST' || request.url !== resource.url) {
      return Response.json({ error: 'unknown payment endpoint' }, { status: 404 });
    }
    const required = () => Response.json(challenge, {
      status: 402, headers: { 'PAYMENT-REQUIRED': encode(challenge) },
    });
    const signature = request.headers.get('PAYMENT-SIGNATURE');
    if (!signature) return required();

    let payment: unknown;
    try {
      if (signature.length > 65_536) return required();
      payment = JSON.parse(Buffer.from(signature, 'base64').toString('utf8'));
    } catch {
      return required();
    }
    if (!object(payment) || payment.x402Version !== 2 ||
        !object(payment.resource) || payment.resource.url !== resource.url ||
        !object(payment.payload) || !object(payment.accepted) ||
        !object(payment.accepted.extra)) return required();

    const { accepted } = payment;
    const extra = accepted.extra as JsonObject;
    if (accepted.scheme !== requirements.scheme || accepted.network !== network ||
        accepted.amount !== quote.amountAtomic || accepted.asset !== quote.asset ||
        accepted.payTo !== quote.recipient || accepted.maxTimeoutSeconds !== requirements.maxTimeoutSeconds ||
        extra.feePayer !== quote.feePayer || extra.orderId !== quote.orderId ||
        (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== 'cryptoTransfer')) return required();

    const fingerprint = createHash('sha256').update(signature).digest('hex');
    const respond = (attempt: Attempt) => {
      if (attempt.fingerprint !== fingerprint) return required();
      const settled = attempt.status === 'settled';
      return Response.json(receipt(quote.orderId, requirements, attempt), {
        status: settled ? 200 : 202,
        headers: settled ? { 'PAYMENT-RESPONSE': encode({
          success: true, network, transaction: attempt.transaction_id,
        }) } : undefined,
      });
    };
    const existing = find.get(quote.orderId) as Attempt | undefined;
    if (existing) return respond(existing);

    let verified: unknown;
    try {
      verified = await facilitator.verify(payment, requirements);
    } catch {
      return Response.json({ error: 'verification unavailable' }, { status: 503 });
    }
    // Hosted x402 /verify can return isValid without proving either field.
    if (!object(verified) || verified.signedOrderId !== quote.orderId ||
        typeof verified.transactionId !== 'string' ||
        !mirrorTransactionId(verified.transactionId) ||
        !verified.transactionId.startsWith(quote.feePayer + '@')) return required();

    // Claim before any network side effect. A crash or uncertain outcome leaves a
    // durable pending row. Every worker must use the same SQLite database.
    const acquired = claim.run(quote.orderId, fingerprint, verified.transactionId);
    if (!acquired.changes) {
      const current = find.get(quote.orderId) as Attempt | undefined;
      return current ? respond(current) : required();
    }

    const timer = new AbortController();
    try {
      const result = await Promise.race([
        facilitator.settle(payment, requirements),
        sleep(settlementTimeoutMs, undefined, { signal: timer.signal }),
      ]);
      if (result?.success === true && result.network === network && result.transaction === verified.transactionId) {
        settle.run(quote.orderId);
      }
    } catch {
      // The facilitator may have submitted before the connection failed.
    } finally {
      timer.abort();
    }
    return respond(find.get(quote.orderId) as Attempt);
  };
}

function receipt(orderId: string, requirements: Requirements, attempt: Attempt) {
  return {
    order_id: orderId, network, asset: requirements.asset, amount_atomic: requirements.amount,
    recipient: requirements.payTo, status: attempt.status, transaction_id: attempt.transaction_id,
  };
}

// Internal reconciliation entry point. The caller supplies only the order ID;
// payment terms and transaction identity are loaded from the durable claim.
export async function reconcilePayment(db: DatabaseSync, orderId: string, read: MirrorNodeReader) {
  const row = db.prepare(`
    SELECT orders.quote, attempts.fingerprint, attempts.transaction_id, attempts.status
    FROM payment_orders AS orders JOIN payment_attempts AS attempts USING (order_id)
    WHERE orders.order_id = ?
  `).get(orderId) as (Attempt & { quote: string }) | undefined;
  if (!row) return null;
  const { accepts: [requirements] } = JSON.parse(row.quote) as { accepts: [Requirements] };

  if (row.status === 'pending_reconciliation' &&
      requirements.network === network && requirements.asset === '0.0.0' &&
      await confirmsNativeHbarPayment(read, row.transaction_id, orderId, requirements.payTo, requirements.amount)) {
    db.prepare(`
      UPDATE payment_attempts SET status = 'settled'
      WHERE order_id = ? AND transaction_id = ? AND status = 'pending_reconciliation'
    `).run(orderId, row.transaction_id);
  }
  // Another worker may have finished while the Mirror Node read was in flight.
  const current = db.prepare('SELECT * FROM payment_attempts WHERE order_id = ?').get(orderId) as Attempt;
  return receipt(orderId, requirements, current);
}

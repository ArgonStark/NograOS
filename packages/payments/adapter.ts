import { currentCheckoutWindow, isCheckoutDatabase, reserveCheckout } from './checkout-capacity.ts';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { confirmsNativeHbarPayment, mirrorTransactionId } from './mirror.ts';
import type { HederaPaymentNetwork, MirrorNodeReader } from './mirror.ts';

const mainnet = 'hedera:mainnet';
export const testnetMarketApplicationId = 0x4e585454; // NXTT

function isTestnetMarket(db: DatabaseSync) {
  return db.prepare('PRAGMA application_id').get()?.application_id === testnetMarketApplicationId;
}
type JsonObject = Record<string, unknown>;
type Quote = {
  orderId: string;
  network?: HederaPaymentNetwork;
  resourceUrl: string;
  asset: string;
  amountAtomic: string;
  recipient: string;
  feePayer: string;
};
export type Requirements = {
  scheme: 'exact';
  network: HederaPaymentNetwork;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { feePayer: string; orderId: string; assetTransferMethod?: 'cryptoTransfer' };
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

export function signedPayment(signature: string, resourceUrl: string, requirements: Requirements): JsonObject | null {
  if (signature.length > 65_536) return null;
  let payment: unknown;
  try {
    payment = JSON.parse(Buffer.from(signature, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  if (!object(payment) || payment.x402Version !== 2 ||
      !object(payment.resource) || payment.resource.url !== resourceUrl ||
      !object(payment.payload) || !object(payment.accepted) ||
      !object(payment.accepted.extra)) return null;

  const { accepted } = payment;
  const extra = accepted.extra as JsonObject;
  if (accepted.scheme !== requirements.scheme || accepted.network !== requirements.network ||
      accepted.amount !== requirements.amount || accepted.asset !== requirements.asset ||
      accepted.payTo !== requirements.payTo || accepted.maxTimeoutSeconds !== requirements.maxTimeoutSeconds ||
      extra.feePayer !== requirements.extra.feePayer || extra.orderId !== requirements.extra.orderId ||
      (requirements.extra.assetTransferMethod && extra.assetTransferMethod !== requirements.extra.assetTransferMethod) ||
      (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== 'cryptoTransfer')) return null;
  return payment;
}

function attemptResponse(orderId: string, requirements: Requirements, attempt: Attempt) {
  const settled = attempt.status === 'settled';
  return Response.json(receipt(orderId, requirements, attempt), {
    status: settled ? 200 : 202,
    headers: settled ? { 'PAYMENT-RESPONSE': encode({
      success: true, network: requirements.network, transaction: attempt.transaction_id,
    }) } : undefined,
  });
}

// A replay is read-only. The original signed terms and the actual HTTP resource must
// match even if the configured fee payer or merchant has rotated since settlement.
export function storedPaymentReplay(db: DatabaseSync, orderId: string, request: Request): Response | null {
  const signature = request.headers.get('PAYMENT-SIGNATURE');
  if (request.method !== 'POST' || !signature ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='payment_attempts' AND type='table'").get()) return null;
  const row = db.prepare(`
    SELECT a.fingerprint,a.status,a.transaction_id,o.quote FROM payment_attempts a
    LEFT JOIN payment_orders o USING(order_id) WHERE a.order_id=?`).get(orderId) as (Attempt & {quote: string}) | undefined;
  if (!row) return null;
  const saved = JSON.parse(row.quote);
  if (saved?.resource?.url !== request.url) return new Response(null, {status: 404});
  const terms: Requirements = saved.accepts?.[0];
  if (saved.x402Version !== 2 || !Array.isArray(saved.accepts) || saved.accepts.length !== 1 ||
      terms?.scheme !== 'exact' || terms.network !== mainnet || terms.extra?.orderId !== orderId ||
      !['settled', 'pending_reconciliation'].includes(row.status) || !mirrorTransactionId(row.transaction_id) ||
      !row.transaction_id.startsWith(terms.extra.feePayer + '@') || signature.length > 65_536 ||
      createHash('sha256').update(signature).digest('hex') !== row.fingerprint ||
      !signedPayment(signature, request.url, terms)) return Response.json({error: 'receipt_conflict'}, {status: 409});
  return attemptResponse(orderId, terms, row);
}

export function createPaymentEndpoint(
  quote: Quote,
  facilitator: Facilitator,
  db: DatabaseSync,
  settlementTimeoutMs = 5_000,
  expectedProfileSha256?: string,
) {
  quote = { ...quote };
  const network = quote.network ?? mainnet;
  const testnet = network === 'hedera:testnet';
  if ((!testnet && network !== mainnet) || isTestnetMarket(db) !== testnet ||
      (testnet && (quote.asset !== '0.0.0' || expectedProfileSha256 !== undefined || isCheckoutDatabase(db)))) {
    throw new Error('Payment database belongs to another network');
  }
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
    extra: { feePayer: quote.feePayer, orderId: quote.orderId,
      ...(testnet ? { assetTransferMethod: 'cryptoTransfer' as const } : {}) },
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
  const checkout = () => expectedProfileSha256 !== undefined || isCheckoutDatabase(db);
  const matchesStoredQuote = () => {
    const row = db.prepare('SELECT quote FROM payment_orders WHERE order_id=?').get(quote.orderId);
    return object(row) && row.quote === quoteKey;
  };
  const bindQuote = () => {
    db.prepare('INSERT OR IGNORE INTO payment_orders VALUES (?, ?)').run(quote.orderId, quoteKey);
    if (!matchesStoredQuote()) {
      throw new Error('Order ID already belongs to a different quote');
    }
  };
  if (!checkout()) bindQuote(); // Standalone payment-ledger callers register their quote on construction.
  const transaction = <T>(action: () => T, commit: (result: T) => boolean = () => true): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec(commit(result) ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const windowIsCurrent = () => !checkout() || !!db.prepare('SELECT 1 ' + currentCheckoutWindow(db)).get(quote.orderId);
  const authorized = (acquire: boolean) => !checkout() || reserveCheckout(db, quote, expectedProfileSha256, acquire);
  const unavailable = () => Response.json({ error: 'checkout_unavailable' }, {status: 409});
  const find = db.prepare('SELECT * FROM payment_attempts WHERE order_id = ?');
  const claim = db.prepare("INSERT OR IGNORE INTO payment_attempts VALUES (?, ?, ?, 'pending_reconciliation')");
  const settle = db.prepare("UPDATE payment_attempts SET status = 'settled' WHERE order_id = ?");

  return async function handle(request: Request): Promise<Response> {
    if (request.method !== 'POST' || request.url !== resource.url) {
      return Response.json({ error: 'unknown payment endpoint' }, { status: 404 });
    }
    const signature = request.headers.get('PAYMENT-SIGNATURE');
    const required = () => transaction(() => {
      if ((checkout() && find.get(quote.orderId)) || !authorized(signature === null)) return unavailable();
      bindQuote();
      if (!windowIsCurrent()) return unavailable();
      return Response.json(challenge, { status: 402, headers: { 'PAYMENT-REQUIRED': encode(challenge) } });
    }, response => response.status === 402);
    if (!signature) return required();

    const payment = signedPayment(signature, resource.url, requirements);
    if (!payment) return required();

    const fingerprint = createHash('sha256').update(signature).digest('hex');
    const respond = (attempt: Attempt) => {
      if (attempt.fingerprint !== fingerprint) return checkout() ? unavailable() : required();
      if (!matchesStoredQuote()) return unavailable();
      return attemptResponse(quote.orderId, requirements, attempt);
    };
    const ready = transaction(() => (find.get(quote.orderId) as Attempt | undefined) ?? (authorized(false) && windowIsCurrent()));
    if (typeof ready === 'object') return respond(ready);
    if (!ready) return unavailable();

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
    const transactionId = verified.transactionId;
    const acquired = transaction(() => {
      // A concurrent request may have finished verification and claimed first.
      const prior = find.get(quote.orderId) as Attempt | undefined;
      if (prior) return prior;
      if (!authorized(false)) return false;
      bindQuote();
      if (checkout()) {
        const insert = db.prepare(`INSERT OR IGNORE INTO payment_attempts
          (order_id,fingerprint,transaction_id,status) SELECT ?,?,?, 'pending_reconciliation' ` + currentCheckoutWindow(db));
        return insert.run(quote.orderId, fingerprint, transactionId, quote.orderId).changes === 1;
      }
      return claim.run(quote.orderId, fingerprint, transactionId).changes === 1;
    }, result => result !== false);
    if (typeof acquired === 'object') return respond(acquired);
    if (!acquired) return checkout() ? unavailable() : required();

    const timer = new AbortController();
    try {
      const result = await Promise.race([
        facilitator.settle(payment, requirements),
        sleep(settlementTimeoutMs, undefined, { signal: timer.signal }),
      ]);
      if (!testnet && result?.success === true && result.network === network && result.transaction === transactionId) {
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
    order_id: orderId, network: requirements.network, asset: requirements.asset, amount_atomic: requirements.amount,
    recipient: requirements.payTo, status: attempt.status, transaction_id: attempt.transaction_id,
  };
}

// Internal reconciliation entry point. The caller supplies only the order ID;
// payment terms and transaction identity are loaded from the durable claim.
export async function reconcilePayment(db: DatabaseSync, orderId: string, read: MirrorNodeReader,
  network: HederaPaymentNetwork = mainnet) {
  if (isTestnetMarket(db) !== (network === 'hedera:testnet')) return null;
  const row = db.prepare(`
    SELECT orders.quote, attempts.fingerprint, attempts.transaction_id, attempts.status
    FROM payment_orders AS orders JOIN payment_attempts AS attempts USING (order_id)
    WHERE orders.order_id = ?
  `).get(orderId) as (Attempt & { quote: string }) | undefined;
  if (!row) return null;
  const { accepts: [requirements] } = JSON.parse(row.quote) as { accepts: [Requirements] };

  if (requirements.network !== network) return null;
  if (row.status === 'pending_reconciliation' && requirements.asset === '0.0.0' &&
      await confirmsNativeHbarPayment(read, row.transaction_id, orderId, requirements.payTo, requirements.amount, network)) {
    db.prepare(`
      UPDATE payment_attempts SET status = 'settled'
      WHERE order_id = ? AND transaction_id = ? AND status = 'pending_reconciliation'
    `).run(orderId, row.transaction_id);
  }
  // Another worker may have finished while the Mirror Node read was in flight.
  const current = db.prepare('SELECT * FROM payment_attempts WHERE order_id = ?').get(orderId) as Attempt;
  return receipt(orderId, requirements, current);
}

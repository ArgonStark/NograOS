import { currentCheckoutWindow, isCheckoutDatabase, reserveCheckout } from './checkout-capacity.ts';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { isCanonicalAccountId } from './account-key.ts';
import { verifyBuyerExpense } from './buyer-expense.ts';
import { mirrorTransactionId } from './mirror.ts';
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
type Verified = { transactionId: string; signedOrderId: string; buyerAccount: string };
export type Facilitator = {
  // Verify the exact transfer and signature against requirements, and read
  // signedOrderId and buyerAccount from the signed memo and debit, along
  // with the canonical Hedera ID.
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
  if (accepted.scheme !== requirements.scheme || accepted.network !== network ||
      accepted.amount !== requirements.amount || accepted.asset !== requirements.asset ||
      accepted.payTo !== requirements.payTo || accepted.maxTimeoutSeconds !== requirements.maxTimeoutSeconds ||
      extra.feePayer !== requirements.extra.feePayer || extra.orderId !== requirements.extra.orderId ||
      (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== 'cryptoTransfer')) return null;
  return payment;
}

function mirrorReceiptFor(db: DatabaseSync, orderId: string) {
  const exists = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='payment_mirror_receipts'",
  ).get();
  if (!exists) return undefined;
  return db.prepare(
    'SELECT transaction_id, consensus_timestamp FROM payment_mirror_receipts WHERE order_id = ?',
  ).get(orderId) as { transaction_id: unknown; consensus_timestamp: unknown } | undefined;
}

function hasConflictingMirrorReceipt(db: DatabaseSync, orderId: string, attempt: Attempt) {
  if (attempt.status !== 'settled') return false;
  const mirrorReceipt = mirrorReceiptFor(db, orderId);
  return !!mirrorReceipt && (mirrorReceipt.transaction_id !== attempt.transaction_id ||
      typeof mirrorReceipt.consensus_timestamp !== 'string' || !/^\d+\.\d{9}$/.test(mirrorReceipt.consensus_timestamp));
}

function attemptResponse(db: DatabaseSync, orderId: string, requirements: Requirements, attempt: Attempt) {
  if (hasConflictingMirrorReceipt(db, orderId, attempt)) {
    return Response.json({ error: 'receipt_conflict' }, { status: 409 });
  }
  const settled = attempt.status === 'settled';
  return Response.json(receipt(orderId, requirements, attempt), {
    status: settled ? 200 : 202,
    headers: settled ? { 'PAYMENT-RESPONSE': encode({
      success: true, network, transaction: attempt.transaction_id,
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
      terms?.scheme !== 'exact' || terms.network !== network || terms.extra?.orderId !== orderId ||
      !['settled', 'pending_reconciliation'].includes(row.status) || !mirrorTransactionId(row.transaction_id) ||
      !row.transaction_id.startsWith(terms.extra.feePayer + '@') || signature.length > 65_536 ||
      createHash('sha256').update(signature).digest('hex') !== row.fingerprint ||
      !signedPayment(signature, request.url, terms)) return Response.json({error: 'receipt_conflict'}, {status: 409});
  return attemptResponse(db, orderId, terms, row);
}

function paymentTransaction<T>(db: DatabaseSync, action: () => T, commit: (result: T) => boolean = () => true): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec(commit(result) ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function markSettled(
  db: DatabaseSync, orderId: string, attempt: Pick<Attempt, 'transaction_id' | 'fingerprint'>,
  quote: string, buyerAccount: string, consensusTimestamp?: string,
) {
  paymentTransaction(db, () => {
    const mirrorReceipt = mirrorReceiptFor(db, orderId);
    if (mirrorReceipt && (!consensusTimestamp || mirrorReceipt.transaction_id !== attempt.transaction_id)) return;
    const updated = db.prepare(`
      UPDATE payment_attempts SET status = 'settled'
      WHERE order_id = ? AND transaction_id = ? AND fingerprint = ? AND status = 'pending_reconciliation'
        AND EXISTS (SELECT 1 FROM payment_orders WHERE order_id = ? AND quote = ?)
        AND EXISTS (SELECT 1 FROM payment_buyer_bindings WHERE order_id = ? AND transaction_id = ? AND buyer_account = ?)
    `).run(orderId, attempt.transaction_id, attempt.fingerprint, orderId, quote, orderId, attempt.transaction_id, buyerAccount);
    if (updated.changes && mirrorReceipt && consensusTimestamp) {
      db.prepare('UPDATE payment_mirror_receipts SET consensus_timestamp = ? WHERE order_id = ? AND transaction_id = ?')
        .run(consensusTimestamp, orderId, attempt.transaction_id);
    }
  });
}

export function createPaymentEndpoint(
  quote: Quote,
  facilitator: Facilitator,
  db: DatabaseSync,
  settlementTimeoutMs = 5_000,
  expectedProfileSha256?: string,
  readSettlement?: MirrorNodeReader,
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
    CREATE TABLE IF NOT EXISTS payment_buyer_bindings (
      order_id TEXT PRIMARY KEY NOT NULL REFERENCES payment_attempts(order_id) ON DELETE CASCADE,
      transaction_id TEXT UNIQUE NOT NULL,
      buyer_account TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payment_mirror_receipts (
      order_id TEXT PRIMARY KEY NOT NULL REFERENCES payment_attempts(order_id) ON DELETE CASCADE,
      transaction_id TEXT UNIQUE NOT NULL,
      provider_success INTEGER NOT NULL DEFAULT 0 CHECK (provider_success IN (0, 1)),
      consensus_timestamp TEXT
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
  const windowIsCurrent = () => !checkout() || !!db.prepare('SELECT 1 ' + currentCheckoutWindow(db)).get(quote.orderId);
  const authorized = (acquire: boolean) => !checkout() || reserveCheckout(db, quote, expectedProfileSha256, acquire);
  const unavailable = () => Response.json({ error: 'checkout_unavailable' }, {status: 409});
  const find = db.prepare('SELECT * FROM payment_attempts WHERE order_id = ?');
  const claim = db.prepare("INSERT OR IGNORE INTO payment_attempts VALUES (?, ?, ?, 'pending_reconciliation')");

  return async function handle(request: Request): Promise<Response> {
    if (request.method !== 'POST' || request.url !== resource.url) {
      return Response.json({ error: 'unknown payment endpoint' }, { status: 404 });
    }
    const signature = request.headers.get('PAYMENT-SIGNATURE');
    const required = () => paymentTransaction(db, () => {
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
      return attemptResponse(db, quote.orderId, requirements, attempt);
    };
    const ready = paymentTransaction(db, () => (find.get(quote.orderId) as Attempt | undefined) ?? (authorized(false) && windowIsCurrent()));
    if (typeof ready === 'object') return respond(ready);
    if (!ready) return unavailable();

    let verified: unknown;
    try {
      verified = await facilitator.verify(payment, requirements);
    } catch {
      return Response.json({ error: 'verification unavailable' }, { status: 503 });
    }
    // Hosted x402 /verify approval alone cannot establish the signed binding.
    if (!object(verified) || verified.signedOrderId !== quote.orderId ||
        typeof verified.transactionId !== 'string' ||
        !mirrorTransactionId(verified.transactionId) ||
        !verified.transactionId.startsWith(quote.feePayer + '@') ||
        !isCanonicalAccountId(verified.buyerAccount) ||
        verified.buyerAccount === quote.recipient || verified.buyerAccount === quote.feePayer ||
        quote.recipient === quote.feePayer) return required();

    // Claim before any network side effect. A crash or uncertain outcome leaves a
    // durable pending row. Every worker must use the same SQLite database.
    const { transactionId, buyerAccount } = verified;
    const acquired = paymentTransaction(db, () => {
      // A concurrent request may have finished verification and claimed first.
      const prior = find.get(quote.orderId) as Attempt | undefined;
      if (prior) return prior;
      if (!authorized(false)) return false;
      bindQuote();
      const attempt = checkout()
        ? db.prepare(`INSERT OR IGNORE INTO payment_attempts
            (order_id,fingerprint,transaction_id,status) SELECT ?,?,?, 'pending_reconciliation' ` + currentCheckoutWindow(db))
          .run(quote.orderId, fingerprint, transactionId, quote.orderId)
        : claim.run(quote.orderId, fingerprint, transactionId);
      if (attempt.changes !== 1) return false;
      db.prepare('INSERT INTO payment_buyer_bindings VALUES (?,?,?)').run(quote.orderId, transactionId, buyerAccount);
      if (readSettlement) db.prepare('INSERT INTO payment_mirror_receipts(order_id,transaction_id) VALUES (?,?)')
        .run(quote.orderId, transactionId);
      return true;
    }, result => result !== false);
    if (typeof acquired === 'object') return respond(acquired);
    if (!acquired) return checkout() ? unavailable() : required();

    const timer = new AbortController();
    let providerSuccess = false;
    try {
      const result = await Promise.race([
        facilitator.settle(payment, requirements),
        sleep(settlementTimeoutMs, undefined, { signal: timer.signal }),
      ]);
      providerSuccess = result?.success === true && result.network === network && result.transaction === transactionId;
    } catch {
      // The facilitator may have submitted before the connection failed.
    } finally {
      timer.abort();
    }
    if (providerSuccess) {
      if (readSettlement) {
        db.prepare('UPDATE payment_mirror_receipts SET provider_success = 1 WHERE order_id = ? AND transaction_id = ?')
          .run(quote.orderId, transactionId);
        await reconcilePayment(db, quote.orderId, readSettlement);
      } else {
        markSettled(db, quote.orderId, { fingerprint, transaction_id: transactionId }, quoteKey, buyerAccount);
      }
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
  const challenge = JSON.parse(row.quote) as { x402Version: number; accepts: Requirements[] };
  if (challenge.x402Version !== 2 || !Array.isArray(challenge.accepts) || challenge.accepts.length !== 1 ||
      !challenge.accepts[0]?.extra) throw new Error('Invalid stored payment terms');
  const [requirements] = challenge.accepts;

  if (hasConflictingMirrorReceipt(db, orderId, row)) throw new Error('Stored Mirror receipt conflicts with settlement');
  const savedReceipt = receipt(orderId, requirements, row);
  const bindingTableExists = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='payment_buyer_bindings'",
  ).get();
  const binding = bindingTableExists ? db.prepare(
    'SELECT transaction_id, buyer_account FROM payment_buyer_bindings WHERE order_id = ?',
  ).get(orderId) as { transaction_id: unknown; buyer_account: unknown } | undefined : undefined;
  if (!binding) return { ...savedReceipt, buyer_binding: 'legacy_unbound' as const };
  const buyerAccount = binding.buyer_account;
  if (binding.transaction_id !== row.transaction_id || !isCanonicalAccountId(buyerAccount) ||
      buyerAccount === requirements.payTo || buyerAccount === requirements.extra.feePayer) {
    return { ...savedReceipt, buyer_binding: 'conflict' as const };
  }
  if (row.status !== 'pending_reconciliation' || requirements.scheme !== 'exact' ||
      requirements.asset !== '0.0.0' || requirements.extra.orderId !== orderId) return savedReceipt;
  const proof = await verifyBuyerExpense({
    orderId, memo: orderId, network: requirements.network, asset: requirements.asset,
    buyerAccount, payTo: requirements.payTo, feePayer: requirements.extra.feePayer,
    amountAtomic: requirements.amount, maxTinybar: requirements.amount, transactionId: row.transaction_id,
  }, row.transaction_id, read);
  if (proof.status === 'confirmed') {
    markSettled(db, orderId, row, row.quote, buyerAccount, proof.evidence.consensus_timestamp);
  }
  // Another worker may have finished while the Mirror Node read was in flight.
  const current = db.prepare(`
    SELECT attempts.fingerprint, attempts.transaction_id, attempts.status
    FROM payment_attempts AS attempts
    JOIN payment_orders AS orders USING (order_id)
    JOIN payment_buyer_bindings AS bindings USING (order_id)
    WHERE attempts.order_id = ? AND attempts.transaction_id = ? AND attempts.fingerprint = ?
      AND orders.quote = ? AND bindings.transaction_id = attempts.transaction_id AND bindings.buyer_account = ?
  `).get(orderId, row.transaction_id, row.fingerprint, row.quote, buyerAccount) as Attempt | undefined;
  return current ? receipt(orderId, requirements, current) : { ...savedReceipt, buyer_binding: 'conflict' as const };
}

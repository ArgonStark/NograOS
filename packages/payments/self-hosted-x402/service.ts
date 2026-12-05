import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { signedPayment, type Requirements } from '../adapter.ts';
import { isCanonicalAccountId } from '../account-key.ts';
import { privateFacilitatorOrigin, privateFacilitatorToken } from '../private-facilitator-config.ts';
import { createSignedBodyVerifier, type AccountKeyResolver } from '../signed-body.ts';
import { ASSET, NETWORK, type officialHederaSdk } from './sdk.ts';

const MAX_WIRE_BYTES = 128 * 1024;
const initialFailure = { isValid: false, invalidReason: 'order_not_authorized' };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

type Operation = 'verify' | 'settle';
export type OrderAuthority = (orderId: string, operation: Operation | 'replay', proofSha256: string) => {
  resource: string; requirements: Requirements; claimedTransactionId?: string; approvedPayer?: string;
  canSubmit?: boolean; checkoutSettled?: boolean;
} | null;

type Options = {
  origin: string; token: string; feePayer: string; recipient: string;
  resolveKey: AccountKeyResolver; sdk: ReturnType<typeof officialHederaSdk>;
  authorize: OrderAuthority; settlementLedger?: DatabaseSync;
};

type Claim = { wire_sha: string; transaction_id: string; payer: string; confirmed: number; broadcast_started: number };

function initializeLedger(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS private_hedera_attempts (
      order_id TEXT PRIMARY KEY NOT NULL, wire_sha TEXT NOT NULL, transaction_id TEXT UNIQUE NOT NULL,
      payer TEXT NOT NULL, confirmed INTEGER NOT NULL CHECK(confirmed IN (0,1)),
      broadcast_started INTEGER NOT NULL DEFAULT 1 CHECK(broadcast_started IN (0,1))
    )`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('private_hedera_attempts') WHERE name='broadcast_started'").get()) {
      // Older pending rows carry no evidence of whether submission started.
      db.exec('ALTER TABLE private_hedera_attempts ADD COLUMN broadcast_started INTEGER NOT NULL DEFAULT 1 CHECK(broadcast_started IN (0,1))');
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function reply(res: ServerResponse, status: number, payload: object) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body), Connection: 'close' });
  res.end(body);
}

async function readCanonical(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_WIRE_BYTES) throw new RangeError('Body limit');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length));
  const value = JSON.parse(text);
  if (text !== JSON.stringify(value)) throw new TypeError('Expected canonical JSON envelope');
  return value;
}

export function createPrivateHederaServer(options: Options) {
  const origin = privateFacilitatorOrigin(options.origin);
  const host = new URL(origin).host;
  const expectedAuth = Buffer.from('Bearer ' + privateFacilitatorToken(options.token));
  const { feePayer, recipient, sdk, settlementLedger, authorize, resolveKey } = options;
  if (!isCanonicalAccountId(feePayer) || !isCanonicalAccountId(recipient) || feePayer === recipient ||
      sdk.feePayer !== feePayer || sdk.canSettle !== !!settlementLedger) throw new Error('Invalid private facilitator configuration');
  if (settlementLedger) initializeLedger(settlementLedger);

  const lookup = (orderId: string) => settlementLedger?.prepare(`SELECT wire_sha,transaction_id,payer,confirmed,broadcast_started
    FROM private_hedera_attempts WHERE order_id=?`).get(orderId) as Claim | undefined;
  const outcome = (claim: Claim, checkoutSettled = false) => claim.confirmed === 1 || checkoutSettled ? {
    success: true, network: NETWORK, transaction: claim.transaction_id, payer: claim.payer,
  } : { success: false, network: NETWORK, transaction: claim.transaction_id, errorReason: 'settlement_pending' };

  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, maxHeaderSize: 74 * 1024 }, async (req, res) => {
    try {
      const headers = req.headersDistinct;
      if (headers.host?.[0] !== host || Object.values(headers).some(values => values?.length !== 1)) {
        return reply(res, 400, { error: 'invalid_headers' });
      }
      const auth = Buffer.from(headers.authorization?.[0] ?? '');
      if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
        return reply(res, 401, { error: 'unauthorized' });
      }
      if (req.url === '/supported' && req.method === 'GET') return reply(res, 200, sdk.getSupported());
      if (req.method !== 'POST' || (req.url !== '/verify' && req.url !== '/settle')) {
        return reply(res, 404, { error: 'unknown_route' });
      }
      const operation = req.url === '/verify' ? 'verify' : 'settle';
      if (operation === 'settle' && !settlementLedger) return reply(res, 503, { error: 'settlement_disabled' });
      if (headers['content-encoding'] || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers['content-type']?.[0] ?? '') ||
          Number(headers['content-length']?.[0] ?? 0) > MAX_WIRE_BYTES) return reply(res, 400, { error: 'invalid_body' });
      const proof = headers['payment-signature']?.[0];
      if (!proof || proof.length > 65_536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(proof)) {
        return reply(res, 400, { error: 'missing_payment_proof' });
      }
      let wire;
      try { wire = await readCanonical(req); }
      catch (error) { return reply(res, error instanceof RangeError ? 413 : 400, { error: 'invalid_body' }); }
      if (wire?.x402Version !== 2 || Object.keys(wire).length !== 3) return reply(res, 400, { error: 'invalid_envelope' });
      const orderId = wire.paymentRequirements?.extra?.orderId;
      if (typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) return reply(res, 403, initialFailure);
      const wireSha = hash(proof);
      const existing = operation === 'settle' ? lookup(orderId) : undefined;
      if (existing && existing.wire_sha !== wireSha) return reply(res, 409, { error: 'settlement_conflict' });
      const authority = authorize(orderId, existing ? 'replay' : operation, wireSha);
      const requirements = authority?.requirements;
      if (!authority || !requirements || requirements.extra.orderId !== orderId ||
          requirements.network !== NETWORK || requirements.asset !== ASSET || requirements.payTo !== recipient ||
          requirements.extra.feePayer !== feePayer || !isDeepStrictEqual(wire.paymentRequirements, requirements)) {
        return reply(res, 403, initialFailure);
      }
      const payment = signedPayment(proof, authority.resource, requirements);
      if (!payment || !isDeepStrictEqual(wire.paymentPayload, payment)) return reply(res, 403, initialFailure);
      const payload = payment as unknown as PaymentPayload;
      const terms: PaymentRequirements = requirements;
      if (operation === 'settle') {
        if (existing) return existing.transaction_id === authority.claimedTransactionId
          ? reply(res, 200, outcome(existing, authority.checkoutSettled)) : reply(res, 409, { error: 'settlement_conflict' });
        if (!authority.canSubmit) return reply(res, 409, { error: 'settlement_conflict' });
      }
      let payer: unknown;
      const verifyStrict = createSignedBodyVerifier(resolveKey, async () => {
        const result = await sdk.verify(payload, terms);
        if (result.invalidReason || result.invalidMessage) return null;
        payer = result.payer;
        return result;
      });
      const verified = await verifyStrict(payment, requirements);
      if (!verified || !isCanonicalAccountId(payer) || verified.signedOrderId !== orderId) {
        return reply(res, 200, { isValid: false, invalidReason: 'verification_rejected' });
      }
      if (operation === 'verify') return reply(res, 200, { isValid: true, payer });
      const stillAuthorized = () => isDeepStrictEqual(authorize(orderId, 'settle', wireSha), authority);
      if (!settlementLedger || verified.transactionId !== authority.claimedTransactionId || payer !== authority.approvedPayer || !stillAuthorized()) {
        return reply(res, 403, initialFailure);
      }
      const claimed = settlementLedger.prepare(`INSERT OR IGNORE INTO private_hedera_attempts
        (order_id,wire_sha,transaction_id,payer,confirmed,broadcast_started) VALUES (?,?,?,?,0,0)`)
        .run(orderId, wireSha, verified.transactionId, payer);
      if (claimed.changes !== 1) {
        const prior = lookup(orderId);
        return prior?.wire_sha === wireSha && prior.transaction_id === verified.transactionId
          ? reply(res, 200, outcome(prior)) : reply(res, 409, { error: 'settlement_conflict' });
      }
      let result: Awaited<ReturnType<typeof sdk.settle>> | undefined;
      try {
        result = await sdk.settle(payload, terms, stillAuthorized, () => {
          const marked = settlementLedger.prepare(`UPDATE private_hedera_attempts SET broadcast_started=1
            WHERE order_id=? AND wire_sha=? AND transaction_id=? AND confirmed=0 AND broadcast_started=0`)
            .run(orderId, wireSha, verified.transactionId);
          if (marked.changes !== 1) throw new Error('Settlement claim expired');
        });
      } catch { /* The durable marker distinguishes uncertain submission from a local failure. */ }
      const released = settlementLedger.prepare(`DELETE FROM private_hedera_attempts
        WHERE order_id=? AND wire_sha=? AND transaction_id=? AND confirmed=0 AND broadcast_started=0`)
        .run(orderId, wireSha, verified.transactionId);
      if (released.changes === 1) return reply(res, 503, { error: 'settlement_not_submitted' });
      if (result?.success === true && result.network === NETWORK && result.transaction === verified.transactionId && result.payer === payer) {
        settlementLedger.prepare(`UPDATE private_hedera_attempts SET confirmed=1
          WHERE order_id=? AND wire_sha=? AND transaction_id=? AND broadcast_started=1`).run(orderId, wireSha, verified.transactionId);
      }
      return reply(res, 200, outcome(lookup(orderId)!));
    } catch { reply(res, 503, { error: 'facilitator_unavailable' }); }
  });
  server.maxHeadersCount = 0;
  server.maxConnections = 16;
  server.on('checkContinue', (_req, res) => reply(res, 417, { error: 'expectation_failed' }));
  server.on('checkExpectation', (_req, res) => reply(res, 417, { error: 'expectation_failed' }));
  return server;
}

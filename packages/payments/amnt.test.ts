import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PrivateKey, TransferTransaction } from '@hiero-ledger/sdk';
import { createPaymentEndpoint } from './adapter.ts';
import { prepareBuyerPaymentDraft } from './buyer-draft.ts';
import { amntFeePayer } from './facilitator-discovery.ts';
import { createAmntFacilitator, createBlocky402Facilitator } from './hosted-facilitator.ts';
import { createReservedPaymentEndpoint } from '../../runtime/reserved-payment.ts';

const buyer = '0.0.91';
const blockyFeePayer = '0.0.10571514';
const quote = { orderId: 'amnt-offline', resourceUrl: 'https://merchant.example/amnt-offline',
  asset: '0.0.0', amountAtomic: '4200', recipient: '0.0.92', feePayer: amntFeePayer };
function makeBuyer() {
  const signer = PrivateKey.generateED25519();
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519',
    x: Buffer.from(signer.publicKey.toBytesRaw()).toString('base64url') } });
  return { signer, resolveKey: async (id: string) => id === buyer ? key : null };
}

function request(payment?: unknown) {
  return new Request(quote.resourceUrl, { method: 'POST', headers: payment ? {
    'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payment)).toString('base64'),
  } : {} });
}

async function sign(challenge: Response, feePayer: string, signer: PrivateKey) {
  const draft = prepareBuyerPaymentDraft(challenge, { orderId: quote.orderId, resourceUrl: quote.resourceUrl,
    feePayer, payTo: quote.recipient, buyerAccount: buyer, maxTinybar: quote.amountAtomic,
    nodeAccountIds: ['0.0.3', '0.0.4'] });
  const signed = await draft.transaction.sign(signer);
  return { ...draft.envelope, payload: { transaction: Buffer.from(signed.toBytes()).toString('base64') } };
}

test('AMNT authenticates the signed HBAR order and sends identical SDK bytes without credentials', async t => {
  const { signer, resolveKey } = makeBuyer();
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sent: {url: string; body: string; credentials: string; headers: string[]}[] = [];
  let approvingBuyer = '0.0.99';
  const client = createAmntFacilitator(resolveKey, async req => {
    const body = await req.text();
    sent.push({ url: req.url, body, credentials: req.credentials, headers: [...req.headers.keys()].sort() });
    if (new URL(req.url).pathname === '/verify') return Response.json({ isValid: true, payer: approvingBuyer });
    const wire = JSON.parse(body).paymentPayload.payload.transaction;
    const tx = TransferTransaction.fromBytes(Buffer.from(wire, 'base64'));
    return Response.json({ success: true, payer: buyer, network: 'hedera:mainnet', transaction: tx.transactionId!.toString() });
  });
  const handle = createPaymentEndpoint(quote, client, db);
  const payment = await sign(await handle(request()), amntFeePayer, signer);
  const challenge = payment.accepted;
  const terms = { ...challenge, scheme: 'exact' as const, network: 'hedera:mainnet' as const };
  assert.equal(await client.verify(payment, { ...terms, extra: {...terms.extra, feePayer: blockyFeePayer} }), null);
  assert.equal(await client.verify(payment, { ...terms, extra: {...terms.extra, orderId: 'different'} }), null);
  assert.equal(await client.verify(payment, { ...terms, amount: '4201' }), null);
  assert.equal(sent.length, 0);
  assert.equal((await handle(request(payment))).status, 402);
  approvingBuyer = buyer;
  assert.equal((await handle(request(payment))).status, 200);
  assert.equal((await handle(request(payment))).status, 200);
  assert.deepEqual(sent.map(r => r.url), ['https://facilitator.amnt.io/verify', 'https://facilitator.amnt.io/verify', 'https://facilitator.amnt.io/settle']);
  for (const entry of sent) {
    assert.equal(entry.credentials, 'omit');
    assert.deepEqual(entry.headers, ['accept', 'content-type']);
    assert.deepEqual(JSON.parse(entry.body), {x402Version: 2, paymentPayload: payment, paymentRequirements: payment.accepted});
  }
  assert.equal(sent[1].body, sent[2].body);
});

test('both provider rollovers preserve a durable pending attempt and never contact the new provider', async t => {
  const { signer, resolveKey } = makeBuyer();
  const dir = mkdtempSync(join(tmpdir(), 'nogra-amnt-replay-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const old = process.env.BLOCKY402_API_KEY;
  process.env.BLOCKY402_API_KEY = 'b402_' + '0'.repeat(64);
  t.after(() => {
    if (old === undefined) delete process.env.BLOCKY402_API_KEY;
    else process.env.BLOCKY402_API_KEY = old;
  });
  for (const firstAmnt of [true, false]) {
    const file = join(dir, firstAmnt ? 'amnt.db' : 'blocky.db');
    const original = firstAmnt ? createAmntFacilitator : createBlocky402Facilitator;
    const next = firstAmnt ? createBlocky402Facilitator : createAmntFacilitator;
    const feePayer = firstAmnt ? amntFeePayer : blockyFeePayer;
    const urls: string[] = [];
    let db = new DatabaseSync(file);
    try {
      const first = createPaymentEndpoint({...quote, feePayer}, original(resolveKey, async req => {
        urls.push(req.url);
        if (new URL(req.url).pathname === '/verify') return Response.json({isValid: true, payer: buyer});
        // AMNT confirms the signed payer as well as network and transaction. A mismatch is uncertain.
        const payload = (await req.json()).paymentPayload.payload;
        const id = TransferTransaction.fromBytes(Buffer.from(payload.transaction, 'base64')).transactionId!.toString();
        return Response.json({success: firstAmnt, payer: '0.0.99', network: 'hedera:mainnet', transaction: id});
      }), db);
      const challenge = await first(request());
      const payment = await sign(challenge, feePayer, signer);
      const fresh = await sign(challenge, feePayer, signer);
      const before = await first(request(payment));
      assert.equal(before.status, 202);
      assert.equal(urls.length, 2);
      db.close();
      db = new DatabaseSync(file);
      const replay = createReservedPaymentEndpoint({...quote, feePayer: firstAmnt ? blockyFeePayer : amntFeePayer,
        expectedProfileSha256: ''}, next(resolveKey, async () => { urls.push('unexpected provider switch'); throw Error(); }), db);
      const after = await replay(request(payment));
      assert.equal(after.status, 202);
      assert.deepEqual(await after.json(), await before.json());
      assert.equal((await replay(request(fresh))).status, 409);
      assert.equal(db.prepare('SELECT order_id FROM payment_attempts').all().length, 1);
      const origin = firstAmnt ? 'https://facilitator.amnt.io' : 'https://api.blocky402.com';
      assert.deepEqual(urls, [origin + '/verify', origin + '/settle']);
    } finally { db.close(); }
  }
});

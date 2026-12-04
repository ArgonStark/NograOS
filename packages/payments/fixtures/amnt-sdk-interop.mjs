// Run with the path to a separate npm prefix containing AMNT's published SDK version.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PrivateKey, TransferTransaction } from '@hiero-ledger/sdk';
import { createMainnetAccountKeyResolver } from '../account-key.ts';
import { createPaymentEndpoint } from '../adapter.ts';
import { prepareBuyerPaymentDraft } from '../buyer-draft.ts';
import { amntFeePayer } from '../facilitator-discovery.ts';
import { createAmntFacilitator } from '../hosted-facilitator.ts';

assert.equal(process.argv.length, 3, 'Pass the local npm prefix containing @x402/hedera@2.25.0');
const prefix = resolve(process.argv[2]);
assert.equal(JSON.parse(readFileSync(resolve(prefix, 'node_modules/@x402/hedera/package.json'), 'utf8')).version, '2.25.0');
const load = createRequire(resolve(prefix, 'package.json'));
const { ExactHederaScheme } = load('@x402/hedera/exact/facilitator');
const { createHederaVerifyPayerSignature, createHederaPreflightTransfer } = load('@x402/hedera');

const buyer = '0.0.91';
const payTo = '0.0.92';
const orderId = 'offline-sdk-invoice';
const url = 'https://merchant.example/' + orderId;
const signer = PrivateKey.generateECDSA();
const account = {account: buyer, deleted: false, key: {_type: 'ECDSA_SECP256K1', key: signer.publicKey.toStringRaw()},
  balance: {balance: 100000}};
let submissions = 0;
const scheme = new ExactHederaScheme({
  getAddresses: () => [amntFeePayer],
  verifyPayerSignature: createHederaVerifyPayerSignature({mirrorNodeUrl: 'https://mirror.invalid'}),
  preflightTransfer: createHederaPreflightTransfer({mirrorNodeUrl: 'https://mirror.invalid'}),
  async signAndSubmitTransaction(base64) {
    const tx = TransferTransaction.fromBytes(Buffer.from(base64, 'base64'));
    assert.equal(tx.transactionMemo, orderId);
    submissions++;
    return { transactionId: tx.transactionId.toString() };
  },
});

const db = new DatabaseSync(':memory:');
const savedFetch = globalThis.fetch;
globalThis.fetch = async input => {
  assert.equal(String(input), 'https://mirror.invalid/api/v1/accounts/' + buyer);
  return Response.json(account);
};
try {
  const calls = [];
  const facilitator = createAmntFacilitator(createMainnetAccountKeyResolver(async req => {
    assert.equal(new URL(req.url).pathname, '/api/v1/accounts/' + buyer);
    return Response.json(account);
  }), async req => {
    const { paymentPayload, paymentRequirements } = await req.json();
    calls.push(req.url);
    const op = new URL(req.url).pathname;
    assert.ok(op === '/verify' || op === '/settle');
    return Response.json(await scheme[op.slice(1)](paymentPayload, paymentRequirements));
  });
  const handle = createPaymentEndpoint({orderId, resourceUrl: url, recipient: payTo,
    feePayer: amntFeePayer, asset: '0.0.0', amountAtomic: '4200'}, facilitator, db);
  const challenge = await handle(new Request(url, {method: 'POST'}));
  const draft = prepareBuyerPaymentDraft(challenge, {orderId, resourceUrl: url, payTo,
    feePayer: amntFeePayer, buyerAccount: buyer, maxTinybar: '4200', nodeAccountIds: ['0.0.3', '0.0.4']});
  const signed = await draft.transaction.sign(signer);
  const payment = {...draft.envelope, payload: {transaction: Buffer.from(signed.toBytes()).toString('base64')}};
  const retry = () => handle(new Request(url, {method: 'POST', headers: {
    'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payment)).toString('base64'),
  }}));
  const receipt = await retry();
  assert.equal(receipt.status, 200);
  assert.equal((await receipt.json()).transaction_id, draft.review.transactionId);
  assert.equal((await retry()).status, 200);
  assert.deepEqual(calls, ['https://facilitator.amnt.io/verify', 'https://facilitator.amnt.io/settle']);
  assert.equal(submissions, 1);
  console.log('Offline SDK 2.25.0 verified native HBAR, the ECDSA buyer, the order memo and exact replay.');
} finally {
  globalThis.fetch = savedFetch;
  db.close();
}

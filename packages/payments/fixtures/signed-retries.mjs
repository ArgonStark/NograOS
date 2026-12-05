// Offline buyer for the HTTP lost-response integration test.
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrivateKey } from '@hiero-ledger/sdk';
import { prepareBuyerPaymentDraft } from '../buyer-draft.ts';
import { createSignedBodyVerifier } from '../signed-body.ts';

const { challenge, expected } = JSON.parse(readFileSync(0, 'utf8'));
const response = new Response(null, { status: 402, headers: { 'PAYMENT-REQUIRED': challenge } });
const buyer = PrivateKey.generateED25519();
const jwk = { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(buyer.publicKey.toBytesRaw()).toString('base64url') };
const verify = createSignedBodyVerifier(
  async account => account === expected.buyerAccount ? createPublicKey({ format: 'jwk', key: jwk }) : null,
  async () => ({ isValid: true, payer: expected.buyerAccount }),
);

async function signNewTransfer() {
  const draft = prepareBuyerPaymentDraft(response, expected);
  const signed = await draft.transaction.sign(buyer);
  const payment = { ...draft.envelope, payload: { transaction: Buffer.from(signed.toBytes()).toString('base64') } };
  const transactionId = draft.review.transactionId;
  // Prove the replacement is a valid independent payment for the original quote.
  assert.deepEqual(await verify(payment, payment.accepted), { signedOrderId: expected.orderId, transactionId, buyerAccount: expected.buyerAccount });
  return { transactionId, signature: Buffer.from(JSON.stringify(payment)).toString('base64') };
}

const original = await signNewTransfer();
const fresh = await signNewTransfer();
assert.notEqual(original.transactionId, fresh.transactionId);
assert.notEqual(original.signature, fresh.signature);
console.log(JSON.stringify({ original, fresh, publicKey: jwk }));

import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PrivateKey } from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { createPaymentEndpoint } from './adapter.ts';
import { prepareBuyerPaymentDraft } from './buyer-draft.ts';
import { createSignedBodyVerifier } from './signed-body.ts';

const expected = {
  resourceUrl: 'https://worker.invalid/orders/buyer-demo', orderId: 'buyer-demo',
  buyerAccount: '0.0.91', payTo: '0.0.92', feePayer: '0.0.93',
  maxTinybar: '9007199254740993', nodeAccountIds: ['0.0.3', '0.0.4'],
};
const quote = {
  ...expected, asset: '0.0.0', recipient: expected.payTo, amountAtomic: expected.maxTinybar,
};
const request = (signature?: string) => new Request(expected.resourceUrl, {
  method: 'POST', headers: signature ? { 'PAYMENT-SIGNATURE': signature } : undefined,
});

test('a buyer reviews an unsigned frozen draft, signs externally and receives the adapter receipt', async () => {
  const disposable = PrivateKey.generateED25519();
  const trusted = createPublicKey({ format: 'jwk', key: {
    kty: 'OKP', crv: 'Ed25519', x: Buffer.from(disposable.publicKey.toBytesRaw()).toString('base64url'),
  } });
  const calls = { verify: 0, settle: 0 };
  const db = new DatabaseSync(':memory:');
  try {
    let transactionId = '';
    const handle = createPaymentEndpoint(quote, {
      verify: createSignedBodyVerifier(async id => id === expected.buyerAccount ? trusted : null, async () => {
        calls.verify++;
        return { isValid: true, payer: expected.buyerAccount };
      }),
      async settle() {
        calls.settle++;
        return { success: true, transaction: transactionId, network: 'hedera:mainnet' };
      },
    }, db);
    const draft = prepareBuyerPaymentDraft(await handle(request()), expected);
    assert.deepEqual(calls, { verify: 0, settle: 0 });
    assert.equal(draft.transaction.isFrozen(), true);
    const list = proto.TransactionList.decode(draft.transaction.toBytes());
    assert.equal(list.transactionList.length, 2);
    for (const tx of list.transactionList) {
      const signed = proto.SignedTransaction.decode(tx.signedTransactionBytes!);
      assert.equal(signed.sigMap?.sigPair?.length ?? 0, 0);
    }
    assert.equal(draft.review.amountAtomic, expected.maxTinybar);
    assert.equal(draft.review.memo, expected.orderId);
    transactionId = draft.review.transactionId;
    assert.equal(transactionId, draft.transaction.transactionId?.toString());
    const signed = await draft.transaction.sign(disposable);
    const header = Buffer.from(JSON.stringify({
      ...draft.envelope, payload: { transaction: Buffer.from(signed.toBytes()).toString('base64') },
    })).toString('base64');
    const result = await handle(request(header));
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {
      order_id: expected.orderId, status: 'settled', transaction_id: transactionId,
      asset: '0.0.0', network: 'hedera:mainnet', recipient: expected.payTo, amount_atomic: expected.maxTinybar,
    });
    assert.deepEqual(calls, { verify: 1, settle: 1 });
  } finally { db.close(); }
});

test('buyer rejects changed or ambiguous challenge terms before calling an external signer', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const handle = createPaymentEndpoint(quote, {
      verify: async () => assert.fail(), settle: async () => assert.fail(),
    }, db);
    const original = await (await handle(request())).json();
    const term = original.accepts[0];
    const changed = (overrides: object) => ({ ...original, accepts: [{ ...term, ...overrides }] });
    const cases = [
      { ...original, resource: { url: expected.resourceUrl + '?other' } },
      changed({ payTo: '0.0.999' }), changed({ amount: '9007199254740994' }),
      changed({ amount: 1 }), changed({ amount: '01' }), changed({ amount: '0' }),
      changed({ extra: { ...term.extra, feePayer: '0.0.99' } }),
      changed({ asset: '0.0.99' }), changed({ network: 'hedera:testnet' }),
      changed({ extra: { ...term.extra, orderId: 'other-order' } }),
      changed({ extra: { ...term.extra, memo: 'other-order' } }),
      changed({ extra: { ...term.extra, assetTransferMethod: 'transferExecutor' } }),
      { ...original, accepts: [term, term] }, { ...original, x402Version: 1 },
    ];
    let signerCalls = 0;
    for (const challenge of cases) {
      const response = new Response(null, { status: 402, headers: {
        'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(challenge)).toString('base64'),
      } });
      assert.throws(() => {
        prepareBuyerPaymentDraft(response, expected);
        signerCalls++;
      }, /challenge|requirements|payment option/);
    }
    assert.equal(signerCalls, 0);
  } finally { db.close(); }
});

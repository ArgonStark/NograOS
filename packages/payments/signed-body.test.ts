import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { proto } from '@hiero-ledger/proto';
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';
import Long from 'long';
import { createPaymentEndpoint } from './adapter.ts';
import { createMainnetAccountKeyResolver } from './account-key.ts';
import { createSignedBodyVerifier } from './signed-body.ts';

const buyer = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const unsupportedKey = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey;
const quote = {
  orderId: 'offline-job', resourceUrl: 'https://worker.example/jobs/offline-job',
  asset: '0.0.0', amountAtomic: '9007199254740993',
  recipient: '0.0.92', feePayer: '0.0.93',
};
const buyerAccount = '0.0.91';
const transactionId = '0.0.93@1796323950.000000001';
const account = (accountNum: number) => ({ shardNum: 0, realmNum: 0, accountNum });

function signedTransaction({
  node = 3, feePayer = 93, recipient = 92, memo = quote.orderId, amount = quote.amountAtomic,
  key = buyer, seconds = 1796323950, payer = 91, token = false, approval = false,
} = {}) {
  const transfers = {
    accountAmounts: [
      { accountID: account(payer), amount: Long.fromString('-' + amount), isApproval: approval },
      { accountID: account(recipient), amount: Long.fromString(amount) },
    ],
  };
  const bodyBytes = proto.TransactionBody.encode({
    transactionID: { accountID: account(feePayer), transactionValidStart: { seconds, nanos: 1 } },
    nodeAccountID: account(node),
    transactionFee: 200_000,
    transactionValidDuration: { seconds: 120 },
    memo,
    cryptoTransfer: {
      transfers,
      tokenTransfers: token ? [{ token: { tokenNum: 100 }, transfers: transfers.accountAmounts }] : [],
    },
  }).finish();
  return {
    signedTransactionBytes: proto.SignedTransaction.encode({
      bodyBytes,
      sigMap: {
        sigPair: [{
          pubKeyPrefix: Buffer.from(key.publicKey.export({ format: 'jwk' }).x!, 'base64url'),
          ed25519: sign(null, bodyBytes, key.privateKey),
        }],
      },
    }).finish(),
  };
}

function encodeTransactions(...transactionList: proto.ITransaction[]) {
  return Buffer.from(proto.TransactionList.encode({ transactionList }).finish()).toString('base64');
}

function request(payment?: unknown) {
  return new Request(quote.resourceUrl, {
    method: 'POST',
    headers: payment ? {
      'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payment)).toString('base64'),
    } : undefined,
  });
}

function setup(
  db: DatabaseSync,
  trustedKey = buyer.publicKey,
  hostedResult: unknown = { isValid: true, payer: buyerAccount },
) {
  const calls = { hosted: [] as string[], settle: [] as unknown[], resolved: [] as string[] };
  const handle = createPaymentEndpoint(quote, {
    verify: createSignedBodyVerifier(async (id, network) => {
      assert.equal(network, 'hedera:mainnet');
      calls.resolved.push(id);
      return id === buyerAccount ? trustedKey : null;
    }, async json => {
      calls.hosted.push(json);
      return hostedResult;
    }),
    async settle(payment) {
      calls.settle.push(payment.payload);
      return { success: true, network: 'hedera:mainnet', transaction: transactionId };
    },
  }, db);
  return { handle, calls };
}

async function makePayment(handle: ReturnType<typeof createPaymentEndpoint>, transaction: string) {
  const challenge = await (await handle(request())).json();
  return {
    x402Version: 2, resource: challenge.resource, accepted: challenge.accepts[0], payload: { transaction },
  };
}

test('disposable buyer signs every node-specific body and exact bytes reach hosted verify and mock settle', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { handle, calls } = setup(db);
    const transaction = encodeTransactions(signedTransaction(), signedTransaction({ node: 4 }));
    const payment = await makePayment(handle, transaction);
    const result = await handle(request(payment));
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {
      order_id: quote.orderId, network: 'hedera:mainnet', asset: quote.asset, amount_atomic: quote.amountAtomic,
      recipient: quote.recipient, status: 'settled', transaction_id: transactionId,
    });
    assert.equal((await handle(request(payment))).status, 200);
    const differentEncoding = await makePayment(handle, encodeTransactions(signedTransaction({ node: 5 })));
    assert.equal((await handle(request(differentEncoding))).status, 402);
    assert.deepEqual(calls.hosted.map(body => JSON.parse(body)), [{
      paymentPayload: payment, paymentRequirements: payment.accepted,
    }]);
    assert.deepEqual(calls.settle, [{ transaction }]);
    assert.deepEqual(calls.resolved, [buyerAccount]);
  } finally {
    db.close();
  }
});

test('rejects bad signed terms, buyer authorization and ambiguous bodies before any hosted call', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { handle, calls } = setup(db);
    const valid = signedTransaction();
    for (const [label, transactions] of Object.entries({
      memo: [signedTransaction({ memo: 'other-order' })],
      amount: [signedTransaction({ amount: '9007199254740992' })],
      recipient: [signedTransaction({ recipient: 94 })],
      feePayer: [signedTransaction({ feePayer: 94 })],
      feePayerAsBuyer: [signedTransaction({ payer: 93 })],
      signer: [signedTransaction({ key: other })],
      keyResolution: [signedTransaction({ payer: 94 })],
      token: [signedTransaction({ token: true })],
      allowance: [signedTransaction({ approval: true })],
      mismatchedId: [valid, signedTransaction({ node: 4, seconds: 1796323951 })],
      mismatchedTerms: [valid, signedTransaction({ node: 4, amount: '9007199254740992' })],
      duplicateNode: [valid, valid],
      secondBodyWrongKey: [valid, signedTransaction({ node: 4, key: other })],
      unsigned: [{ signedTransactionBytes: proto.SignedTransaction.encode({ bodyBytes:
        proto.SignedTransaction.decode(valid.signedTransactionBytes).bodyBytes }).finish() }],
    })) {
      const payment = await makePayment(handle, encodeTransactions(...transactions));
      assert.equal((await handle(request(payment))).status, 402, label);
    }
    assert.equal(calls.hosted.length, 0);
    assert.equal(calls.settle.length, 0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM payment_attempts').get()?.count, 0);
  } finally {
    db.close();
  }
});

test('rejects a wrong signature even when its declared public key is the trusted buyer key', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { handle, calls } = setup(db);
    const forged = proto.SignedTransaction.decode(signedTransaction({ key: other }).signedTransactionBytes);
    forged.sigMap!.sigPair![0].pubKeyPrefix = Buffer.from(buyer.publicKey.export({ format: 'jwk' }).x!, 'base64url');
    const transaction = encodeTransactions({ signedTransactionBytes: proto.SignedTransaction.encode(forged).finish() });
    assert.equal((await handle(request(await makePayment(handle, transaction)))).status, 402);
    assert.equal(calls.hosted.length + calls.settle.length, 0);
  } finally {
    db.close();
  }
});

test('fails closed on unsupported trusted key types and on a hosted payer mismatch', async () => {
  const transaction = encodeTransactions(signedTransaction());
  for (const [trustedKey, response] of [
    [unsupportedKey, { isValid: true, payer: buyerAccount }],
    [buyer.publicKey, { isValid: true, payer: quote.feePayer }],
    [buyer.publicKey, { isValid: false, payer: buyerAccount }],
    [buyer.publicKey, { isValid: 'false', payer: buyerAccount }],
    [buyer.publicKey, { isValid: 'true', payer: buyerAccount }],
    [buyer.publicKey, { isValid: 1, payer: buyerAccount }],
    [buyer.publicKey, { payer: buyerAccount }],
  ] as const) {
    const db = new DatabaseSync(':memory:');
    try {
      const { handle, calls } = setup(db, trustedKey, response);
      assert.equal((await handle(request(await makePayment(handle, transaction)))).status, 402);
      assert.equal(calls.settle.length, 0);
    } finally {
      db.close();
    }
  }
});

test('accepts a native HBAR transaction built, signed and serialized offline by the Hiero SDK', async () => {
  const disposable = PrivateKey.generateED25519();
  const trustedKey = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(disposable.publicKey.toBytesRaw()).toString('base64url') },
  });
  const signed = await new TransferTransaction()
    .setTransactionId(TransactionId.fromString(transactionId))
    .setNodeAccountIds([AccountId.fromString('0.0.3'), AccountId.fromString('0.0.4')])
    .setTransactionValidDuration(120)
    .setTransactionMemo(quote.orderId)
    .addHbarTransfer(buyerAccount, Hbar.fromTinybars(Long.fromString('-' + quote.amountAtomic)))
    .addHbarTransfer(quote.recipient, Hbar.fromTinybars(Long.fromString(quote.amountAtomic)))
    .freeze()
    .sign(disposable);
  const transaction = Buffer.from(signed.toBytes()).toString('base64');
  const db = new DatabaseSync(':memory:');
  try {
    const { handle, calls } = setup(db, trustedKey);
    const payment = await makePayment(handle, transaction);
    const response = await handle(request(payment));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      order_id: quote.orderId, network: 'hedera:mainnet', asset: quote.asset, amount_atomic: quote.amountAtomic,
      recipient: quote.recipient, status: 'settled', transaction_id: transactionId,
    });
    assert.deepEqual(calls.hosted.map(body => JSON.parse(body)), [{
      paymentPayload: payment, paymentRequirements: payment.accepted,
    }]);
    assert.deepEqual(calls.settle, [{ transaction }]);
    assert.deepEqual(calls.resolved, [buyerAccount]);
  } finally {
    db.close();
  }
});

test('a Mirror Node key and valid local signature cannot replace hosted payer verification', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let mirrorReads = 0;
    let hostedCalls = 0;
    let settleCalls = 0;
    const resolver = createMainnetAccountKeyResolver(async () => {
      mirrorReads++;
      return Response.json({
        account: buyerAccount, deleted: false,
        key: { _type: 'ED25519', key: Buffer.from(buyer.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex') },
      });
    });
    const handle = createPaymentEndpoint(quote, {
      verify: createSignedBodyVerifier(resolver, async () => {
        hostedCalls++;
        return { isValid: false, payer: buyerAccount };
      }),
      async settle() {
        settleCalls++;
        return { success: true, network: 'hedera:mainnet', transaction: transactionId };
      },
    }, db);
    const payment = await makePayment(handle, encodeTransactions(signedTransaction()));
    const response = await handle(request(payment));
    assert.equal(response.status, 402);
    assert.equal(response.headers.has('PAYMENT-RESPONSE'), false);
    assert.deepEqual({ mirrorReads, hostedCalls, settleCalls }, { mirrorReads: 1, hostedCalls: 1, settleCalls: 0 });
    assert.equal(db.prepare('SELECT count(*) AS count FROM payment_attempts').get()?.count, 0);
  } finally {
    db.close();
  }
});

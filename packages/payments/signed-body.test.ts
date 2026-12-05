import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBuyerPaymentDraft } from './buyer-draft.ts';
import { createBlocky402Facilitator } from './blocky402.ts';
import { proto } from '@hiero-ledger/proto';
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';
import Long from 'long';
import { createPaymentEndpoint, testnetMarketApplicationId } from './adapter.ts';
import { createMainnetAccountKeyResolver } from './account-key.ts';
import { createBlocky402TestnetFacilitator } from './hosted-facilitator.ts';
import { createSignedBodyVerifier } from './signed-body.ts';

const buyer = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const unsupportedKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey;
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
      x402Version: 2, paymentPayload: payment, paymentRequirements: payment.accepted,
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
      x402Version: 2, paymentPayload: payment, paymentRequirements: payment.accepted,
    }]);
    assert.deepEqual(calls.settle, [{ transaction }]);
    assert.deepEqual(calls.resolved, [buyerAccount]);
  } finally {
    db.close();
  }
});

test('verifies a multi-node ECDSA buyer draft against the Mirror key before hosted verification and replay', async t => {
  syntheticEnvironment(t);
  const signer = PrivateKey.generateECDSA();
  const wrong = PrivateKey.generateECDSA();
  let trusted = signer.publicKey;
  const resolver = createMainnetAccountKeyResolver(async req => {
    assert.equal(new URL(req.url).pathname, '/api/v1/accounts/' + buyerAccount);
    return Response.json({ account: buyerAccount, deleted: false,
      key: { _type: 'ECDSA_SECP256K1', key: trusted.toStringRaw() } });
  });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let hostedPayer = quote.feePayer;
  let expectedId = '';
  const calls: { path: string; body: string }[] = [];
  const facilitator = createBlocky402Facilitator(resolver, async req => {
    const path = new URL(req.url).pathname;
    calls.push({ path, body: await req.text() });
    if (path === '/verify') return Response.json({ isValid: true, payer: hostedPayer });
    return Response.json({ success: true, network: 'hedera:mainnet', transaction: expectedId });
  });
  const handle = createPaymentEndpoint(quote, facilitator, db);
  const draft = prepareBuyerPaymentDraft(await handle(request()), {
    ...quote, buyerAccount, payTo: quote.recipient, maxTinybar: quote.amountAtomic, nodeAccountIds: ['0.0.3', '0.0.4'],
  });
  expectedId = draft.review.transactionId;
  const bytes = (await draft.transaction.sign(signer)).toBytes();
  const submit = (wire: Uint8Array) => handle(request({ ...draft.envelope,
    payload: { transaction: Buffer.from(wire).toString('base64') } }));
  const attempts = () => db.prepare('SELECT count(*) AS n FROM payment_attempts').get()?.n;
  trusted = wrong.publicKey;
  assert.equal((await submit(bytes)).status, 402);
  trusted = signer.publicKey;
  for (const change of ['wrong-signature', 'short-key', 'recoverable', 'mixed-type', 'missing-memo', 'different-fee-payer']) {
    const list = proto.TransactionList.decode(bytes);
    assert.equal(list.transactionList.length, 2);
    const node = list.transactionList[1];
    const signed = proto.SignedTransaction.decode(node.signedTransactionBytes!);
    const pair = signed.sigMap!.sigPair![0];
    assert.equal(pair.ECDSASecp256k1!.length, 64);
    assert.equal(pair.pubKeyPrefix!.length, 33);
    if (change === 'wrong-signature') pair.ECDSASecp256k1 = wrong.sign(signed.bodyBytes);
    if (change === 'short-key') pair.pubKeyPrefix = pair.pubKeyPrefix!.subarray(1);
    if (change === 'recoverable') pair.ECDSASecp256k1 = Buffer.concat([pair.ECDSASecp256k1!, Buffer.from([0])]);
    if (change === 'mixed-type') pair.ed25519 = pair.ECDSASecp256k1;
    if (change === 'missing-memo' || change === 'different-fee-payer') {
      const body = proto.TransactionBody.decode(signed.bodyBytes);
      if (change === 'missing-memo') body.memo = '';
      else body.transactionID!.accountID = { accountNum: Long.fromNumber(91) };
      signed.bodyBytes = proto.TransactionBody.encode(body).finish();
      pair.ECDSASecp256k1 = signer.sign(signed.bodyBytes);
    }
    node.signedTransactionBytes = proto.SignedTransaction.encode(signed).finish();
    assert.equal((await submit(proto.TransactionList.encode(list).finish())).status, 402, change);
  }
  assert.deepEqual(calls, []);
  assert.equal(attempts(), 0);
  assert.equal((await submit(bytes)).status, 402);
  assert.equal(attempts(), 0);
  hostedPayer = buyerAccount;
  const result = await submit(bytes);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).transaction_id, expectedId);
  assert.equal((await submit(bytes)).status, 200);
  assert.equal(attempts(), 1);
  assert.deepEqual(calls.map(c => c.path), ['/verify', '/verify', '/settle']);
  assert.equal(calls[1].body, calls[2].body);
  assert.equal(JSON.parse(calls[2].body).paymentPayload.payload.transaction, Buffer.from(bytes).toString('base64'));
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

function syntheticEnvironment(t: TestContext) {
  const original = process.env;
  process.env = { BLOCKY402_API_KEY: 'b402_' + randomBytes(32).toString('hex') };
  t.after(() => { process.env = original; });
}

const resolveBuyer = async (id: string) => id === buyerAccount ? buyer.publicKey : null;
const hostedApproval = () => Response.json({ isValid: true, payer: buyerAccount });

test('Blocky402 opt-in requires the named environment credential', t => {
  syntheticEnvironment(t);
  const offline = async () => { throw new Error('unexpected network request'); };
  for (const invalid of ['', 'invalid']) {
    process.env.BLOCKY402_API_KEY = invalid;
    assert.throws(() => createBlocky402Facilitator(resolveBuyer, offline), /BLOCKY402_API_KEY/);
  }
  delete process.env.BLOCKY402_API_KEY;
  assert.throws(() => createBlocky402Facilitator(resolveBuyer, offline), /BLOCKY402_API_KEY/);
});

test('hosted verify and settle receive identical signed bytes in a v2 POST envelope', async t => {
  syntheticEnvironment(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const bodies: string[] = [];
  const urls: string[] = [];
  // Assert outside the mock so transport error handling cannot swallow test failures.
  const options: unknown[] = [];
  const client = createBlocky402Facilitator(resolveBuyer, async req => {
    urls.push(req.url);
    bodies.push(await req.text());
    options.push([req.method, req.redirect, req.credentials, req.headers.get('Content-Type'),
      req.headers.get('X-Api-Key') === process.env.BLOCKY402_API_KEY]);
    return urls.length === 1 ? hostedApproval() :
      Response.json({ success: true, network: 'hedera:mainnet', transaction: transactionId, payer: buyerAccount });
  });
  const handle = createPaymentEndpoint(quote, client, db);
  const payment = await makePayment(handle, encodeTransactions(signedTransaction(), signedTransaction({ node: 4 })));
  const response = await handle(request(payment));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).transaction_id, transactionId);
  assert.equal((await handle(request(payment))).status, 200);
  assert.deepEqual(urls, ['https://api.blocky402.com/verify', 'https://api.blocky402.com/settle']);
  assert.deepEqual(options, Array(2).fill(['POST', 'error', 'omit', 'application/json', true]));
  assert.equal(bodies[0], bodies[1]);
  assert.deepEqual(JSON.parse(bodies[0]), { x402Version: 2, paymentPayload: payment, paymentRequirements: payment.accepted });
});

test('malformed verify, mismatched payer, redirect, and timeout create no payment attempt', async t => {
  syntheticEnvironment(t);
  for (const [reply, expected] of [
    [async () => Response.json({ isValid: 'true', payer: buyerAccount }), 402],
    [async () => Response.json({ isValid: true, payer: quote.feePayer }), 402],
    [async () => new Response('{'), 503],
    [async () => Response.redirect('https://example.invalid'), 503],
    [async () => new Promise<Response>(() => {}), 503],
  ] as const) {
    const db = new DatabaseSync(':memory:');
    try {
      const urls: string[] = [];
      const client = createBlocky402Facilitator(resolveBuyer, async req => { urls.push(req.url); return reply(); }, 40);
      const handle = createPaymentEndpoint(quote, client, db);
      const payment = await makePayment(handle, encodeTransactions(signedTransaction()));
      assert.equal((await handle(request(payment))).status, expected);
      assert.deepEqual(urls, ['https://api.blocky402.com/verify']);
      assert.equal(db.prepare('SELECT count(*) AS n FROM payment_attempts').get()?.n, 0);
    } finally { db.close(); }
  }
});

test('uncertain hosted settlement stays pending through restart with exactly one settle POST', async t => {
  syntheticEnvironment(t);
  const folder = mkdtempSync(join(tmpdir(), 'blocky402-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const cases = {
    http: async () => Response.json({}, { status: 429 }),
    redirect: async () => Response.redirect('https://example.invalid'),
    connection: async () => { throw new Error('connection lost'); },
    malformed: async () => new Response('{', { headers: { 'content-type': 'application/json' } }),
    duplicate: async () => new Response('{"success":false,"success":true,"network":"hedera:mainnet","transaction":"' + transactionId + '"}', { headers: { 'content-type': 'application/json' } }),
    flag: async () => Response.json({ success: 'true', network: 'hedera:mainnet', transaction: transactionId }),
    network: async () => Response.json({ success: true, network: 'hedera:testnet', transaction: transactionId }),
    id: async () => Response.json({ success: true, network: 'hedera:mainnet', transaction: transactionId + '0' }),
    differentPayer: async () => Response.json({
      success: true, network: 'hedera:mainnet', transaction: transactionId, payer: quote.feePayer,
    }),
    nullPayer: async () => Response.json({
      success: true, network: 'hedera:mainnet', transaction: transactionId, payer: null,
    }),
    headersTimeout: async () => new Promise<Response>(() => {}),
    bodyTimeout: async (req: Request) => new Response(new ReadableStream({
      start(controller) { req.signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true }); },
    }), { headers: { 'content-type': 'application/json' } }),
  };
  for (const [name, reply] of Object.entries(cases)) {
    const urls: string[] = [];
    const send = async (req: Request) => {
      urls.push(req.url);
      return req.url.endsWith('/verify') ? hostedApproval() : reply(req);
    };
    const file = join(folder, name + '.sqlite');
    let db = new DatabaseSync(file);
    try {
      const endpoint = () => createPaymentEndpoint(quote, createBlocky402Facilitator(resolveBuyer, send, 40), db);
      const handle = endpoint();
      const payment = await makePayment(handle, encodeTransactions(signedTransaction()));
      const result = await handle(request(payment));
      assert.equal(result.status, 202, name);
      const receipt = await result.json();
      assert.equal(receipt.status, 'pending_reconciliation', name);
      assert.equal(receipt.transaction_id, transactionId, name);
      db.close();
      db = new DatabaseSync(file);
      const replay = await endpoint()(request(payment));
      assert.equal(replay.status, 202, name);
      assert.deepEqual(await replay.json(), receipt, name);
      assert.deepEqual(urls, ['https://api.blocky402.com/verify', 'https://api.blocky402.com/settle'], name);
    } finally { db.close(); }
  }
});

test('Testnet cryptoTransfer verifies through the pinned unauthenticated facilitator and waits for Mirror', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`PRAGMA application_id=${testnetMarketApplicationId};`);
  let reads = 0;
  const calls: string[] = [];
  const facilitator = createBlocky402TestnetFacilitator(async (account, network) => {
    reads++;
    assert.equal(network, 'hedera:testnet');
    return account === buyerAccount ? buyer.publicKey : null;
  }, async req => {
    assert.equal(req.headers.get('x-api-key'), null);
    const url = new URL(req.url);
    assert.equal(url.origin, 'https://api.testnet.blocky402.com');
    const body = await req.json();
    assert.equal(body.paymentRequirements.network, 'hedera:testnet');
    assert.equal(body.paymentRequirements.extra.assetTransferMethod, 'cryptoTransfer');
    calls.push(url.pathname);
    if (url.pathname === '/verify') return Response.json({isValid: true, payer: buyerAccount});
    return Response.json({success: true, network: 'hedera:testnet', transaction: transactionId});
  });
  const handle = createPaymentEndpoint({...quote, network: 'hedera:testnet'}, facilitator, db);
  const challenge = await handle(request());
  assert.throws(() => prepareBuyerPaymentDraft(challenge, {...quote, buyerAccount, payTo: quote.recipient,
    maxTinybar: quote.amountAtomic, nodeAccountIds: ['0.0.3']}), /conflicts/);
  const draft = prepareBuyerPaymentDraft(challenge, { ...quote, network: 'hedera:testnet', buyerAccount,
    payTo: quote.recipient, maxTinybar: quote.amountAtomic, nodeAccountIds: ['0.0.3'] });
  assert.equal(draft.review.network, 'hedera:testnet');
  const payment = await makePayment(handle, encodeTransactions(signedTransaction()));
  const wrong = {...payment, accepted: {...payment.accepted, network: 'hedera:mainnet'}};
  assert.equal((await handle(request(wrong))).status, 402);
  assert.equal(reads, 0);
  assert.equal((await handle(request(payment))).status, 202);
  assert.deepEqual(calls, ['/verify', '/settle']);
  assert.equal(reads, 1);
});

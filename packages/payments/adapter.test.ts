import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createPaymentEndpoint, reconcilePayment, storedPaymentReplay } from './adapter.ts';
import type { MirrorNodeReader } from './mirror.ts';

const quote = {
  orderId: 'job-001', resourceUrl: 'https://worker.example/jobs/job-001',
  asset: '0.0.0', amountAtomic: '9007199254740993',
  recipient: '0.0.1234', feePayer: '0.0.10571514',
};
const transaction = '0.0.10571514@1796323950.000000001';
const buyerAccount = '0.0.91';
const success = { success: true, network: 'hedera:mainnet', transaction };

function request(payment?: unknown) {
  return new Request(quote.resourceUrl, {
    method: 'POST',
    headers: payment ? {
      'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payment)).toString('base64'),
    } : undefined,
  });
}

function setup(
  db = new DatabaseSync(':memory:'),
  settlement: () => Promise<typeof success> = async () => success,
  options = quote,
  readSettlement?: MirrorNodeReader,
) {
  const calls = { verify: 0, settle: 0 };
  const handle = createPaymentEndpoint(options, {
    async verify(payment, requirements) {
      calls.verify++;
      assert.equal(requirements.amount, quote.amountAtomic);
      const { memo } = payment.payload as { memo: string };
      return { signedOrderId: memo, transactionId: transaction, buyerAccount };
    },
    async settle() {
      calls.settle++;
      return settlement();
    },
  }, db, 20, undefined, readSettlement);
  return { db, calls, handle };
}

async function makePayment(handle: ReturnType<typeof createPaymentEndpoint>) {
  const response = await handle(request());
  assert.equal(response.status, 402);
  const challenge = await response.json();
  assert.deepEqual(JSON.parse(Buffer.from(response.headers.get('PAYMENT-REQUIRED')!, 'base64').toString()), challenge);
  return {
    x402Version: challenge.x402Version, resource: challenge.resource,
    accepted: challenge.accepts[0], payload: { memo: quote.orderId },
  };
}

test('unpaid POST returns the v2 challenge without calling the facilitator', async () => {
  const { db, calls, handle } = setup();
  const payment = await makePayment(handle);
  assert.equal(payment.x402Version, 2);
  assert.equal(payment.accepted.network, 'hedera:mainnet');
  assert.equal(payment.accepted.amount, '9007199254740993');
  assert.deepEqual(calls, { verify: 0, settle: 0 });
  db.close();
});

test('rejects quote mismatches, including verifier-observed signed order mismatch', async () => {
  const { db, calls, handle } = setup();
  const payment = await makePayment(handle);
  for (const mismatch of [
    { amount: '9007199254740992' }, { amount: 9007199254740992 },
    { asset: '0.0.1' }, { payTo: '0.0.4321' }, { network: 'hedera:testnet' },
    { extra: { ...payment.accepted.extra, orderId: 'other-order' } },
  ]) {
    assert.equal((await handle(request({ ...payment, accepted: { ...payment.accepted, ...mismatch } }))).status, 402);
  }
  assert.equal(calls.verify, 0);
  assert.equal((await handle(request({ ...payment, payload: { memo: 'other-order' } }))).status, 402);
  assert.deepEqual(calls, { verify: 1, settle: 0 });
  db.close();
});

test('success returns a normalized receipt and reuses it on retry', async () => {
  const { db, calls, handle } = setup();
  const payment = await makePayment(handle);
  const expected = {
    order_id: quote.orderId, network: 'hedera:mainnet', asset: '0.0.0',
    amount_atomic: '9007199254740993', recipient: quote.recipient,
    status: 'settled', transaction_id: transaction,
  };
  for (let i = 0; i < 2; i++) {
    const response = await handle(request(payment));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
  }
  assert.deepEqual(calls, { verify: 1, settle: 1 });
  db.close();
});

test('timeout, concurrent duplicate and restarted retry share one settlement attempt', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'payments-test-'));
  const file = join(folder, 'orders.sqlite');
  const firstDb = new DatabaseSync(file);
  const secondDb = new DatabaseSync(file);
  try {
    let markSubmitted!: () => void;
    const submitted = new Promise<void>(resolve => { markSubmitted = resolve; });
    const first = setup(firstDb, async () => {
      markSubmitted();
      // Simulated submit followed by a response that never arrives.
      return new Promise(() => {});
    });
    const second = setup(secondDb);
    const payment = await makePayment(first.handle);
    const initialRequest = first.handle(request(payment));
    await submitted;
    const duplicate = await second.handle(request(payment));
    assert.equal(duplicate.status, 202);
    const initial = await initialRequest;
    assert.equal(initial.status, 202);
    const pending = await initial.json();
    assert.equal(pending.status, 'pending_reconciliation');
    assert.equal(pending.transaction_id, transaction);
    assert.deepEqual(await duplicate.json(), pending);
    firstDb.close();

    const reopenedDb = new DatabaseSync(file);
    try {
      const reopened = setup(reopenedDb);
      const retry = await reopened.handle(request(payment));
      assert.equal(retry.status, 202);
      assert.deepEqual(await retry.json(), pending);
      assert.deepEqual({ ...reopenedDb.prepare('SELECT * FROM payment_buyer_bindings').get() }, {
        order_id: quote.orderId, transaction_id: transaction, buyer_account: buyerAccount,
      });
      const wrongBuyer = await reconcilePayment(reopenedDb, quote.orderId, async () =>
        mirrorResponse(mirrorRecord({}, quote.recipient, quote.amountAtomic, '0.0.900')));
      assert.deepEqual(wrongBuyer, pending);
      const recovered = await reconcilePayment(reopenedDb, quote.orderId, async () => mirrorResponse());
      assert.deepEqual(recovered, { ...pending, status: 'settled' });
      const released = await reopened.handle(request(payment));
      assert.equal(released.status, 200);
      assert.deepEqual(await released.json(), recovered);
      assert.equal(first.calls.settle, 1);
      assert.equal(second.calls.settle + reopened.calls.settle, 0);
    } finally {
      reopenedDb.close();
    }
  } finally {
    if (firstDb.isOpen) firstDb.close();
    secondDb.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

const mirrorId = '0.0.10571514-1796323950-000000001';
const parentRecord = {
  transaction_id: mirrorId, nonce: 0, scheduled: false, name: 'CRYPTOTRANSFER',
  result: 'SUCCESS', consensus_timestamp: '1796323951.000000001',
  memo_base64: Buffer.from(quote.orderId).toString('base64'),
  token_transfers: [], nft_transfers: [], staking_reward_transfers: [], charged_tx_fee: 7,
};

function mirrorRecord(fields = {}, account = quote.recipient, amount = quote.amountAtomic, debitAccount = buyerAccount) {
  // Interpolate the integer token so the fixture never uses a JS Number.
  return `${JSON.stringify({ ...parentRecord, ...fields }).slice(0, -1)},"transfers":[
    {"account":"${account}","amount":${amount},"is_approval":false},
    {"account":"${debitAccount}","amount":-${quote.amountAtomic},"is_approval":false},
    {"account":"${quote.feePayer}","amount":-7,"is_approval":false},
    {"account":"0.0.3","amount":7,"is_approval":false}
  ]}`;
}

function mirrorResponse(...rows: string[]) {
  return new Response(`{"transactions":[${(rows.length ? rows : [mirrorRecord()]).join(',')}]}`);
}

async function makePending(db: DatabaseSync) {
  const mock = setup(db, async () => { throw new Error('facilitator response lost'); });
  const result = await mock.handle(request(await makePayment(mock.handle)));
  assert.equal(result.status, 202);
  return mock;
}

test('reconciliation leaves a wrong recipient, exact amount, memo or transaction pending', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { calls } = await makePending(db);
    for (const row of [
      mirrorRecord({}, '0.0.4321'),
      mirrorRecord({}, quote.recipient, '9007199254740992'),
      mirrorRecord({}, quote.recipient, '"9007199254740993"'),
      mirrorRecord({ memo_base64: Buffer.from('other-order').toString('base64') }),
      mirrorRecord({ transaction_id: '0.0.10571514-1796323950-000000002' }),
      mirrorRecord({ result: 'INSUFFICIENT_PAYER_BALANCE' }),
      mirrorRecord({ charged_tx_fee: 8 }),
      mirrorRecord().replace('"amount":-7', '"amount":-8'),
      mirrorRecord().replace('"is_approval":false', '"is_approval":true'),
      mirrorRecord({ assessed_custom_fees: [{ amount: 1 }] }),
      mirrorRecord().replace('"amount":-9007199254740993', '"amount":-9007199254741000'),
    ]) {
      const result = await reconcilePayment(db, quote.orderId, async () => mirrorResponse(row));
      assert.equal(result?.status, 'pending_reconciliation');
    }
    assert.equal(calls.settle, 1);
  } finally {
    db.close();
  }
});

test('404 index lag stays pending and successful reconciliation persists across reopen', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'payments-mirror-'));
  const file = join(folder, 'orders.sqlite');
  const db = new DatabaseSync(file);
  try {
    await makePending(db);
    let observed: Request | undefined;
    const lag = await reconcilePayment(db, quote.orderId, async request => {
      observed = request;
      return new Response(null, { status: 404 });
    });
    assert.equal(observed?.method, 'GET');
    assert.equal(observed?.url, `https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/${mirrorId}?nonce=0&scheduled=false`);
    assert.equal(lag?.status, 'pending_reconciliation');
    let reads = 0;
    const settled = await reconcilePayment(db, quote.orderId, async () => {
      reads++;
      return mirrorResponse();
    });
    assert.equal(settled?.status, 'settled');
    db.close();
    const reopened = new DatabaseSync(file);
    try {
      assert.deepEqual(await reconcilePayment(reopened, quote.orderId, async () => {
        reads++;
        return new Response(null, { status: 500 });
      }), settled);
      assert.equal(reads, 1);
    } finally {
      reopened.close();
    }
  } finally {
    if (db.isOpen) db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('legacy pending payments preserve replay and remain unclassified by Mirror', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const first = setup(db, async () => { throw new Error('test response lost'); });
  const payment = await makePayment(first.handle);
  const initial = await first.handle(request(payment));
  assert.equal(initial.status, 202);
  const pending = await initial.json();
  db.exec('DROP TABLE payment_buyer_bindings'); // Historical database schema.
  const read = async () => assert.fail('an unbound row must not contact Mirror');
  const expected = { ...pending, buyer_binding: 'legacy_unbound' };
  assert.deepEqual(await reconcilePayment(db, quote.orderId, read), expected);
  const restarted = setup(db); // Adds the table without changing existing receipts.
  assert.deepEqual(await reconcilePayment(db, quote.orderId, read), expected);
  const replay = await restarted.handle(request(payment));
  assert.equal(replay.status, 202);
  assert.deepEqual(await replay.json(), pending);
  assert.deepEqual(restarted.calls, { verify: 0, settle: 0 });
});

test('Mirror recovery leaves a binding changed during read pending', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  await makePending(db);
  const result = await reconcilePayment(db, quote.orderId, async () => {
    db.prepare('UPDATE payment_buyer_bindings SET buyer_account=? WHERE order_id=?').run('0.0.998', quote.orderId);
    return mirrorResponse();
  });
  assert.equal(result?.status, 'pending_reconciliation');
  assert.equal(result && 'buyer_binding' in result && result.buyer_binding, 'conflict');
  assert.equal(db.prepare('SELECT status FROM payment_attempts WHERE order_id=?').get(quote.orderId)?.status, 'pending_reconciliation');
});

test('duplicate submissions are ignored and ambiguous parent records remain pending', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    await makePending(db);
    const duplicate = mirrorRecord({ result: 'DUPLICATE_TRANSACTION' });
    const child = mirrorRecord({ nonce: 1 });
    const scheduled = mirrorRecord({ scheduled: true });
    const valid = mirrorRecord();
    const ambiguous = await reconcilePayment(db, quote.orderId, async () =>
      mirrorResponse(valid, valid, duplicate));
    assert.equal(ambiguous?.status, 'pending_reconciliation');
    const withoutParent = await reconcilePayment(db, quote.orderId, async () =>
      mirrorResponse(duplicate, child, scheduled));
    assert.equal(withoutParent?.status, 'pending_reconciliation');
    const withParent = await reconcilePayment(db, quote.orderId, async () =>
      mirrorResponse(duplicate, child, valid, scheduled));
    assert.equal(withParent?.status, 'settled');
  } finally {
    db.close();
  }
});

test('hosted verify-only response cannot establish the signed order or pre-settlement ID', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let calls = 0;
    let validResponse = '{"isValid":true,"payer":"0.0.7326075"}';
    const handle = createPaymentEndpoint(quote, {
      async verify(payment, requirements) {
        calls++;
        assert.deepEqual(payment.payload, { transaction: 'AA==' });
        assert.equal(requirements.extra.orderId, quote.orderId);
        return new Response(validResponse).json();
      },
      async settle() {
        assert.fail('an incomplete verification response must never reach settle');
      },
    }, db);
    const payment = { ...await makePayment(handle), payload: { transaction: 'AA==' } };
    for (const response of [
      '{"isValid":true,"payer":"0.0.7326075"}',
      JSON.stringify({ isValid: true, payer: '0.0.7326075', transactionId: transaction }),
      JSON.stringify({ isValid: true, payer: '0.0.7326075', signedOrderId: quote.orderId }),
      JSON.stringify({ signedOrderId: quote.orderId, transactionId: 123 }),
      JSON.stringify({ signedOrderId: quote.orderId, transactionId: transaction }),
      JSON.stringify({ signedOrderId: quote.orderId, transactionId: transaction, buyerAccount: quote.feePayer }),
      JSON.stringify({ signedOrderId: quote.orderId, transactionId: transaction, buyerAccount: quote.recipient }),
      JSON.stringify({ signedOrderId: quote.orderId, transactionId: transaction, buyerAccount: '0.0.091' }),
    ]) {
      validResponse = response;
      assert.equal((await handle(request(payment))).status, 402);
    }
    assert.equal(calls, 8);
    assert.equal(await reconcilePayment(db, quote.orderId, async () => {
      assert.fail('incomplete verification must not create a claim');
    }), null);
  } finally {
    db.close();
  }
});

test('an immediate provider success settles only with an exact Mirror record in required mode', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { handle, calls } = setup(db, undefined, quote, async () => {
    const hint = db.prepare('SELECT provider_success,consensus_timestamp FROM payment_mirror_receipts').get();
    assert.deepEqual({ ...hint }, { provider_success: 1, consensus_timestamp: null });
    assert.equal(db.prepare('SELECT status FROM payment_attempts').get()?.status, 'pending_reconciliation');
    return mirrorResponse();
  });
  const result = await handle(request(await makePayment(handle)));
  assert.equal(result.status, 200);
  assert.equal(result.headers.has('PAYMENT-RESPONSE'), true);
  assert.deepEqual({ ...db.prepare('SELECT transaction_id,provider_success,consensus_timestamp FROM payment_mirror_receipts').get() }, {
    transaction_id: transaction, provider_success: 1, consensus_timestamp: parentRecord.consensus_timestamp,
  });
  assert.deepEqual(calls, { verify: 1, settle: 1 });
});

test('a provider timeout or false claim leaves only the pending attempt in required mode', async () => {
  for (const settlement of [
    () => new Promise<typeof success>(() => {}),
    async () => ({ ...success, transaction: '0.0.10571514@1796323950.000000002' }),
  ]) {
    const db = new DatabaseSync(':memory:');
    try {
      let reads = 0;
      const { handle, calls } = setup(db, settlement, quote, async () => { reads++; return mirrorResponse(); });
      const signed = request(await makePayment(handle));
      const response = await handle(signed);
      assert.equal(response.status, 202);
      assert.equal(response.headers.has('PAYMENT-RESPONSE'), false);
      assert.deepEqual({ ...db.prepare('SELECT provider_success,consensus_timestamp FROM payment_mirror_receipts').get() },
        { provider_success: 0, consensus_timestamp: null });
      assert.equal(reads, 0);
      assert.deepEqual(calls, { verify: 1, settle: 1 });
      const recovered = await reconcilePayment(db, quote.orderId, async () => mirrorResponse());
      assert.equal(recovered?.status, 'settled');
      assert.deepEqual({ ...db.prepare('SELECT provider_success,consensus_timestamp FROM payment_mirror_receipts').get() },
        { provider_success: 0, consensus_timestamp: parentRecord.consensus_timestamp });
    } finally { db.close(); }
  }
});

test('a provider hint with a forged settled status cannot issue a paid replay', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { handle } = setup(db, undefined, quote, async () => new Response(null, { status: 404 }));
  const signed = request(await makePayment(handle));
  assert.equal((await handle(signed)).status, 202);
  db.exec("UPDATE payment_attempts SET status = 'settled'");
  const response = storedPaymentReplay(db, quote.orderId, signed);
  assert.equal(response?.status, 409);
  assert.equal(response.headers.has('PAYMENT-RESPONSE'), false);
  await assert.rejects(reconcilePayment(db, quote.orderId, async () => assert.fail('unexpected Mirror read')),
    /Stored Mirror receipt conflicts with settlement/);
});

test('only literal settlement success can issue a confirmed receipt', async () => {
  for (const flag of ['false', 1, undefined, false, 'true', null]) {
    const db = new DatabaseSync(':memory:');
    try {
      // Model JSON from an untyped transport. Undefined omits the flag.
      const { handle, calls } = setup(db, async () => new Response(JSON.stringify({
        ...success, success: flag,
      })).json());
      const payment = await makePayment(handle);
      for (let replay = 0; replay < 2; replay++) {
        const response = await handle(request(payment));
        assert.equal(response.status, 202, String(flag));
        assert.equal(response.headers.has('PAYMENT-RESPONSE'), false, String(flag));
        assert.equal((await response.json()).status, 'pending_reconciliation', String(flag));
      }
      assert.equal(calls.settle, 1, String(flag));
    } finally {
      db.close();
    }
  }
});

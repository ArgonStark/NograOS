import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createPaymentEndpoint } from './adapter.ts';

const quote = {
  orderId: 'job-001', resourceUrl: 'https://worker.example/jobs/job-001',
  asset: '0.0.0', amountAtomic: '9007199254740993',
  recipient: '0.0.1234', feePayer: '0.0.10571514',
};
const transaction = '0.0.10571514@1796323950.000000001';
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
) {
  const calls = { verify: 0, settle: 0 };
  const handle = createPaymentEndpoint(options, {
    async verify(payment, requirements) {
      calls.verify++;
      assert.equal(requirements.amount, quote.amountAtomic);
      const { memo } = payment.payload as { memo: string };
      return { signedOrderId: memo, transactionId: transaction };
    },
    async settle() {
      calls.settle++;
      return settlement();
    },
  }, db, 20);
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

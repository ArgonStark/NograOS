import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyBuyerExpense } from './buyer-expense.ts';

const amount = '9223372036854775807';
const review = {
  resourceUrl: 'https://seller.invalid/orders/task-7', orderId: 'task-7', memo: 'task-7',
  buyerAccount: '0.0.91', payTo: '0.0.92', feePayer: '0.0.93',
  network: 'hedera:mainnet', asset: '0.0.0', amountAtomic: amount, maxTinybar: amount,
  transactionId: '0.0.93@1796323950.000000001', validDurationSeconds: 120, nodeAccountIds: ['0.0.3'],
};
const mirrorId = '0.0.93-1796323950-000000001';
const url = `https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/${mirrorId}?nonce=0&scheduled=false`;
const row = JSON.stringify({
  transaction_id: mirrorId, consensus_timestamp: '1796323951.000000001', result: 'SUCCESS',
  name: 'CRYPTOTRANSFER', nonce: 0, scheduled: false, parent_consensus_timestamp: null,
  memo_base64: Buffer.from('task-7').toString('base64'), charged_tx_fee: 7,
  token_transfers: [], nft_transfers: [], staking_reward_transfers: [], assessed_custom_fees: [],
  transfers: [
    { account: review.buyerAccount, is_approval: false, amount: 'debit' },
    { account: review.payTo, is_approval: false, amount: 'credit' },
    { account: review.feePayer, is_approval: false, amount: -7 },
    { account: '0.0.3', is_approval: false, amount: 2 },
    { account: '0.0.98', is_approval: false, amount: 5 },
  ],
}).replace('"debit"', '-' + amount).replace('"credit"', amount);
const response = (...rows: string[]) => new Response('{"transactions":[' + rows.join(',') + ']}');
const unverified = { status: 'unverified', evidence: null };

test('returns stable evidence for the exact int64 principal, independently of the facilitator fee', async () => {
  const calls: Request[] = [];
  const read = async (request: Request) => {
    calls.push(request);
    return response(row.replace('SUCCESS', 'DUPLICATE_TRANSACTION'), row);
  };
  const expected = { status: 'confirmed', cost_item: {
    id: `buyer-payment:hedera:mainnet:${review.transactionId}`, ref: url, amount_atomic: amount,
  }, evidence: {
    kind: 'buyer_payment', network: review.network, asset: review.asset, order_id: review.orderId,
    transaction_id: review.transactionId, buyer: review.buyerAccount, recipient: review.payTo, fee_payer: review.feePayer,
    amount_atomic: amount, consensus_timestamp: '1796323951.000000001', ref: url,
  } };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await verifyBuyerExpense(review, review.transactionId, read), expected);
  }
  assert.equal(calls.length, 2);
  for (const request of calls) {
    assert.equal(request.url, url);
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.body, null);
    assert.deepEqual([...request.headers], []);
  }
});

test('rejects conflicting intent, ambiguous roles and malformed amounts or IDs before discovery', async () => {
  let calls = 0;
  const read = async () => { calls++; return response(row); };
  for (const overrides of [
    { buyerAccount: review.payTo }, { buyerAccount: review.feePayer }, { payTo: review.feePayer },
    { buyerAccount: '0.0.091' }, { feePayer: '0.0.94' }, { orderId: 'task-8' }, { memo: '' },
    { asset: '0.0.1' }, { network: 'hedera:testnet' }, { amountAtomic: '01' }, { amountAtomic: '0' },
    { amountAtomic: '9223372036854775808' }, { maxTinybar: '1' }, { transactionId: review.transactionId + '?x' },
  ]) assert.deepEqual(await verifyBuyerExpense({ ...review, ...overrides }, review.transactionId, read), unverified);
  assert.deepEqual(await verifyBuyerExpense(review, '0.0.93@1796323950.000000002', read), unverified);
  assert.equal(calls, 0);
});

test('wrong buyer, seller, principal, order or fee evidence cannot confirm a purchase', async () => {
  for (const changed of [
    row.replace(review.buyerAccount, '0.0.199'), row.replace(review.payTo, '0.0.199'),
    row.replace('-' + amount, '-9223372036854775806'), row.replace(':' + amount, ':9223372036854775806'),
    row.replace('-' + amount, '"-' + amount + '"'), row.replace('-' + amount, '-9223372036854775809'),
    row.replace(':-7', ':-8'), row.replace(':5}', ':4}'), row.replace(':-7', ':"-7"'),
    row.replace('"is_approval":false', '"is_approval":true'), row.replace(':-7', ':-7,"amount":-7'),
    row.replace(':"SUCCESS"', ':"FAIL","result":"SUCCESS"'),
    row.replace('dGFzay03', 'dGFzay04'),
    row.replace(mirrorId, '0.0.93-1796323950-000000002'), row.replace(':false', ':true'),
    row.replace('"nonce":0', '"nonce":1'), row.replace('SUCCESS', 'DUPLICATE_TRANSACTION'),
    row.replace('"token_transfers":[]', '"token_transfers":[{}]'),
    row.replace('"assessed_custom_fees":[]', '"assessed_custom_fees":[{}]'),
    row.replace('"staking_reward_transfers":[]', '"staking_reward_transfers":[{}]'),
    row.replace('"amount":-7', '"amount":-7},{"account":"0.0.91","is_approval":false,"amount":0'),
  ]) {
    assert.notEqual(changed, row);
    assert.deepEqual(await verifyBuyerExpense(review, review.transactionId, async () => response(changed)), unverified);
  }
});

for (const account of [review.buyerAccount, review.payTo, review.feePayer, '0.0.3', '0.0.98']) {
  test(`missing is_approval on the HBAR transfer for ${account} leaves the purchase unverified`, async () => {
    const field = `"account":"${account}"`;
    const incomplete = row.replace(field + ',"is_approval":false', field);
    assert.notEqual(incomplete, row);
    assert.deepEqual(await verifyBuyerExpense(review, review.transactionId, async () => response(incomplete)), unverified);
  });
}

test('accepts omitted assessed fees only in the official transaction-detail shape', async () => {
  const absent = row.replace('"assessed_custom_fees":[],', '');
  assert.notEqual(absent, row);
  const detail = (body: string) => async () => new Response(body);
  const verify = (body: string) => verifyBuyerExpense(review, review.transactionId, detail(body));
  assert.equal((await verify('{"transactions":[' + absent + ']}')).status, 'confirmed');
  for (const body of [
    '{"links":{"next":null},"transactions":[' + absent + ']}',
    '{"transactions":[' + row.replace('"assessed_custom_fees":[]', '"assessed_custom_fees":null') + ']}',
    '{"transactions":[' + absent.replace('"token_transfers":[]', '"token_transfers":[{}]') + ']}',
  ]) assert.deepEqual(await verify(body), unverified);
});

test('a missing staking reward field is unknown even with explicit empty assessed fees', async () => {
  const absent = row.replace('"staking_reward_transfers":[],', '');
  assert.notEqual(absent, row);
  assert.deepEqual(await verifyBuyerExpense(review, review.transactionId, async () => response(absent)), unverified);
});

test('ambiguous records, pagination and unavailable proof produce no ledger evidence', async () => {
  for (const read of [
    async () => response(row, row),
    async () => new Response('{"links":{"next":"/more"},"transactions":[' + row + ']}'),
    async () => new Response(null, {status: 404}), async () => { throw new Error('timeout'); },
    async () => new Response('{'), async () => new Response(' '.repeat(256 * 1024 + 1)),
  ]) assert.deepEqual(await verifyBuyerExpense(review, review.transactionId, read), unverified);
});

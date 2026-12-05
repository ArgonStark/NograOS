import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createTestnetAccountKeyResolver } from '../packages/payments/account-key.ts';
import { createPaymentEndpoint, reconcilePayment } from '../packages/payments/adapter.ts';
import { assertTestnetFeePayer, createTestnetMarketServer, initializeTestnetMarket, testnetMarketHandler } from './testnet-market.ts';

const config = {origin: 'https://test.example', recipient: '0.0.8011510', feePayer: '0.0.7162784'};
const base = config.origin + '/api/testnet/json';
const buyer = { authorization: 'Bearer ' + 'c'.repeat(64) };
const visitor = { authorization: 'Bearer ' + 'd'.repeat(64) };
const network = 'hedera:testnet';
const id = 'tn_fixture';
const order = {version: 1, service_id: 'json-normalize', network, asset: '0.0.0',
  order_id: id, max_amount_atomic: '100000', document: '{"b":1,"a":2}'};
const transactionId = config.feePayer + '@1700000000.000000001';

test('quotes and settles only Testnet, hides private result until the correct Testnet Mirror proof and never replays settlement',
  async () => {
    const db = new DatabaseSync(':memory:');
    try {
      let verifyCalls = 0, settleCalls = 0, mirrorCalls = 0, workerCalls = 0;
      let mirrorReady = false;
      const facilitator = {
        async verify(_payment, terms) {
          verifyCalls++;
          assert.equal(terms.network, network);
          return {signedOrderId: id, transactionId};
        },
        async settle() {
          settleCalls++;
          return {success: true, network, transaction: transactionId};
        },
      };
      const mirror = async (request: Request) => {
        mirrorCalls++;
        assert.equal(request.url, 'https://testnet.mirrornode.hedera.com/api/v1/transactions/' +
          config.feePayer + '-1700000000-000000001?nonce=0&scheduled=false');
        if (!mirrorReady) return new Response(null, {status: 404});
        return Response.json({transactions: [{
          transaction_id: config.feePayer + '-1700000000-000000001', consensus_timestamp: '1700000001.000000001',
          nonce: 0, scheduled: false, result: 'SUCCESS', name: 'CRYPTOTRANSFER', charged_tx_fee: 200,
          memo_base64: Buffer.from(id).toString('base64'), token_transfers: [], nft_transfers: [],
          assessed_custom_fees: [], staking_reward_transfers: [],
          transfers: [{account: config.recipient, amount: 100000, is_approval: false},
            {account: '0.0.8011511', amount: -100000, is_approval: false}],
        }]});
      };
      const execute = (doc: string) => {
        workerCalls++;
        assert.equal(doc, order.document);
        return {service_id: 'json-normalize', version: 1, valid: true, canonical_json: '{"a":2,"b":1}'};
      };
      const handle = testnetMarketHandler(db, config, facilitator, mirror, () => 1700000000, execute);
      const quote = (data = order, headers = buyer) => handle(new Request(base + '/quotes', {
        method: 'POST', headers: {...headers, 'content-type': 'application/json'}, body: JSON.stringify(data),
      }));
      assert.equal((await handle(new Request(base + '/offer'))).status, 200);
      assert.equal((await quote({...order, network: 'hedera:mainnet'})).status, 400);
      assert.equal(workerCalls, 0);
      const response = await quote();
      assert.equal(response.status, 201);
      const {payment_url, result_url} = await response.json();
      assert.equal((await quote()).status, 200);
      const result = (headers = buyer) => handle(new Request(result_url, { headers }));
      assert.equal((await result()).status, 404);
      assert.equal((await quote(order, visitor)).status, 404);
      assert.equal((await quote({...order, document: '{}'})).status, 409);
      const payment = (envelope?: unknown, auth = buyer) => handle(new Request(payment_url, {
        method: 'POST', headers: {...auth, ...(envelope ? {
          'payment-signature': Buffer.from(JSON.stringify(envelope)).toString('base64'),
        } : {})},
      }));
      const challenge = await payment();
      assert.equal(challenge.status, 402);
      const {x402Version, resource, accepts: [accepted]} = await challenge.json();
      assert.equal(accepted.network, network);
      assert.equal(accepted.extra.feePayer, config.feePayer);
      const envelope = {x402Version, resource, accepted, payload: {transaction: 'synthetic-only'}};
      assert.equal((await payment({...envelope, accepted: {...accepted, network: 'hedera:mainnet'}})).status, 402);
      assert.equal((await payment(envelope, visitor)).status, 404);
      assert.equal(verifyCalls, 0);
      assert.equal((await payment(envelope)).status, 202);
      assert.equal((await payment(envelope)).status, 202);
      assert.equal((await result(visitor)).status, 404);
      assert.equal((await result()).status, 202);
      assert.deepEqual({verifyCalls, settleCalls, mirrorCalls, workerCalls},
        {verifyCalls: 1, settleCalls: 1, mirrorCalls: 1, workerCalls: 1});
      mirrorReady = true;
      const delivered = await result();
      assert.equal(delivered.status, 200);
      const content = await delivered.json();
      assert.equal(content.result.canonical_json, '{"a":2,"b":1}');
      assert.equal(content.receipt.transaction_id, transactionId);
      assert.equal(content.receipt.network, network);
      assert.equal((await result()).status, 200);
      assert.equal(await reconcilePayment(db, id, mirror, 'hedera:mainnet'), null);
      assert.equal(mirrorCalls, 2);
    } finally { db.close(); }
  });

test('dedicated database and Testnet fee-payer pin cannot select Mainnet by configuration', async () => {
  const unrelated = new DatabaseSync(':memory:');
  const dedicated = new DatabaseSync(':memory:');
  try {
    unrelated.exec('CREATE TABLE admissions(order_id TEXT);');
    assert.throws(() => initializeTestnetMarket(unrelated), /dedicated/);
    initializeTestnetMarket(dedicated);
    const quote = {orderId: id, resourceUrl: base + '/x', asset: '0.0.0', amountAtomic: '100000',
      recipient: config.recipient, feePayer: config.feePayer};
    const facilitator = {verify: async () => null, settle: async () => { throw new Error('unexpected'); }};
    assert.throws(() => createPaymentEndpoint(quote, facilitator, dedicated), /another network/);
    assert.throws(() => createPaymentEndpoint({...quote, network}, facilitator, unrelated), /another network/);
    const response = (net: string) => Response.json({kinds: [
      {x402Version: 2, scheme: 'exact', network: net, extra: {feePayer: config.feePayer,
        assetTransferMethods: ['cryptoTransfer', 'transferExecutor']}},
    ]});
    await assertTestnetFeePayer(config.feePayer, async request => {
      assert.equal(request.url, 'https://api.testnet.blocky402.com/supported');
      assert.equal(request.headers.get('x-api-key'), null);
      return response(network);
    });
    await assert.rejects(assertTestnetFeePayer(config.feePayer, async () => response('hedera:mainnet')), /not ready/);
    const resolveKey = createTestnetAccountKeyResolver(async () => { throw new Error('unexpected network lookup'); });
    assert.equal(await resolveKey('0.0.8011510', 'hedera:mainnet'), null);
  } finally { unrelated.close(); dedicated.close(); }
});

test('loopback transport preserves explicit network and serves the x402 response headers', async t => {
  const db = new DatabaseSync(':memory:');
  const disabled = async () => { throw new Error('an unsigned request reached an upstream'); };
  const handle = testnetMarketHandler(db, config, {verify: disabled, settle: disabled}, disabled,
    () => 1700000000, () => ({valid: true}));
  const server = createTestnetMarketServer(config, handle);
  t.after(() => { server.close(); db.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address() as {port: number};
  const send = (path: string, method: string, body?: string) =>
    new Promise<Response>((resolve, reject) => {
      const req = httpRequest({host: '127.0.0.1', port, path, method, headers: {
        ...buyer, Host: new URL(config.origin).host,
        ...(body ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)} : {}),
      }}, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), {
          status: res.statusCode, headers: res.headers as Record<string, string>,
        })));
      });
      req.on('error', reject);
      req.end(body);
    });
  assert.equal((await send('/api/testnet/json/quotes', 'POST', JSON.stringify(order))).status, 201);
  const challenge = await send('/api/testnet/json/orders/' + id + '/payment', 'POST');
  assert.equal(challenge.status, 402);
  assert.equal((await challenge.json()).accepts[0].network, network);
  assert.ok(challenge.headers.get('payment-required'));
});

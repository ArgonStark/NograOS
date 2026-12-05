import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readBuyerChallenge } from '../packages/payments/buyer-challenge.ts';
import { initializeTestnetMarket } from './testnet-market.ts';
import {
  assertSupplierReady,
  hostedMarketHandler,
  initializeHostedMarket,
  publishIndependentSale,
} from './hosted-market.ts';

import { evidenceHandler } from './hosted-revenue.ts';

const now = Math.floor(Date.now() / 1000);
const config = {
  origin: 'https://market.example',
  recipient: '0.0.50',
  feePayer: '0.0.51',
  priceValidUntil: now + 600,
  amount: '10000000',
  budget: 20_000n,
};
const base = config.origin + '/api/mainnet/inference';
const id = 'mn_example';
const order = {
  version: 2,
  network: 'hedera:mainnet',
  asset: '0.0.0',
  service_id: 'text-inference',
  order_id: id,
  model: 'openrouter-haiku45',
  buyer_account: '0.0.52',
  prompt: 'Explain Earthrise.',
  max_output_tokens: 20,
  max_amount_atomic: config.amount,
};
const authorization = 'Bearer ' + 'c'.repeat(64);
const tx = config.feePayer + '@1700000000.000000001';
const output = 'The Earth rises over the lunar horizon.';

test('Mainnet accepts an authorized invoice, delivers once confirmed, and only publishes independently classified deliveries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mainnet-hosted-test-'));
  const file = join(dir, 'market.sqlite');
  const db = new DatabaseSync(file);
  try {
    let transfers = false, calls = 0, payments = 0, clock = now;
    const facilitator = (buyer: string) => {
      assert.equal(buyer, order.buyer_account);
      return {
        async verify() {
          return { signedOrderId: id, transactionId: tx };
        },
        async settle() {
          payments++;
          return { success: true, network: order.network, transaction: tx };
        },
      };
    };
    const mirror = async (request: Request) => {
      assert.equal(
        request.url,
        'https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/0.0.51-1700000000-000000001?nonce=0&scheduled=false',
      );
      return Response.json({
        transactions: [{
          transaction_id: '0.0.51-1700000000-000000001',
          consensus_timestamp: '1700000001.000000001',
          nonce: 0,
          scheduled: false,
          result: 'SUCCESS',
          name: 'CRYPTOTRANSFER',
          charged_tx_fee: 100,
          memo_base64: Buffer.from(id).toString('base64'),
          token_transfers: [],
          nft_transfers: [],
          assessed_custom_fees: [],
          staking_reward_transfers: [],
          transfers: [
            { account: transfers ? order.buyer_account : '0.0.99', amount: -10000000, is_approval: false },
            { account: config.recipient, amount: 10000000, is_approval: false },
            { account: config.feePayer, amount: -100, is_approval: false },
            { account: '0.0.98', amount: 100, is_approval: false },
          ],
        }],
      });
    };
    const deliver = async () => {
      calls++;
      assert.equal(db.prepare('SELECT verified_tx FROM hosted_orders').get()?.verified_tx, tx);
      const fixture = `
import json, os, sys
sys.path.insert(0,sys.argv[1])
import hosted_delivery as h
def send(host, path, headers, raw):
    body=json.loads(raw)
    assert host == "openrouter.ai" and path == "/api/v1/chat/completions"
    assert body["max_tokens"] == 20 and body["messages"] == [{"role":"user","content":"Explain Earthrise."}]
    assert body["provider"]["max_price"] == {"prompt":1, "completion":5, "request":0}
    assert body["provider"]["only"] == ["anthropic"] and body["provider"]["allow_fallbacks"] is False
    assert sys.argv[4] == "1", "second provider generation"
    return 200,"application/json",json.dumps({"model":body["model"],"usage":{"prompt_tokens":4,"completion_tokens":9,"cost":0.00005},
        "choices":[{"finish_reason":"stop","message":{"role":"assistant","content":sys.argv[5]}}]}).encode()
print(json.dumps(h.deliver(sys.argv[2], sys.argv[3],os.environ,transport=send)))
`;
      const workerDir = fileURLToPath(new URL('../workers/local/', import.meta.url));
      const raw = execFileSync('python3', ['-I', '-B', '-c', fixture, workerDir, file, id, String(calls), output], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          NOGRA_OPENROUTER_KEY: 'offline',
          NOGRA_HOSTED_MIN_TINYBAR: '1',
          NOGRA_HOSTED_BUDGET_MICROUSD: '20000',
        },
      });
      return JSON.parse(raw).result;
    };
    const handle = hostedMarketHandler(db, config, facilitator, mirror, deliver, () => clock);
    const quote = (data: unknown) =>
      handle(
        new Request(base + '/quotes', {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify(data),
        }),
      );
    assert.equal((await quote({ ...order, network: 'hedera:testnet' })).status, 400);
    assert.equal((await quote(order)).status, 201);
    assert.equal((await quote({ ...order, prompt: 'changed' })).status, 409);
    assert.equal((await quote({ ...order, order_id: 'mn_second' })).status, 503);
    const endpoint = base + '/orders/' + id;
    const pay = (envelope?: unknown) =>
      handle(
        new Request(endpoint + '/payment', {
          method: 'POST',
          headers: {
            authorization,
            ...(envelope ? { 'payment-signature': Buffer.from(JSON.stringify(envelope)).toString('base64') } : {}),
          },
        }),
      );
    const read = (token = authorization) =>
      handle(new Request(endpoint + '/result', { headers: { authorization: token } }));
    assert.equal((await read()).status, 404);
    const unsigned = await pay();
    assert.equal(unsigned.status, 402);
    const terms = readBuyerChallenge(unsigned, {
      resourceUrl: endpoint + '/payment',
      orderId: id,
      maxTinybar: config.amount,
    });
    assert.equal(terms.network, order.network);
    const envelope = {
      x402Version: 2,
      resource: { url: endpoint + '/payment' },
      accepted: terms,
      payload: { transaction: 'fixture' },
    };
    assert.equal((await pay(envelope)).status, 200);
    assert.equal((await read()).status, 202);
    assert.equal(calls, 0);
    const worker = fileURLToPath(new URL('../workers/local/hosted_delivery.py', import.meta.url));
    assert.throws(
      () =>
        execFileSync('python3', ['-I', '-B', worker, file, id], {
          stdio: 'pipe',
          env: { PATH: process.env.PATH, NOGRA_HOSTED_MIN_TINYBAR: '1', NOGRA_HOSTED_BUDGET_MICROUSD: '20000' },
        }),
      (error) => String(error.stderr).includes('payment not settled for this quote'),
    );
    transfers = true;
    assert.equal((await read('Bearer ' + 'a'.repeat(64))).status, 404);
    await handle.recoverOne();
    assert.equal(calls, 1);
    const receipt = await (await read()).json();
    assert.equal(receipt.result.output_text, output);
    assert.equal(receipt.receipt.transaction_id, tx);
    const revenue = async () => (await handle(new Request(base + '/revenue'))).json();
    assert.deepEqual((await revenue()).receipts, []);
    assert.throws(() =>
      publishIndependentSale(db, id, tx, order.buyer_account, [config.recipient, order.buyer_account])
    );
    assert.throws(() =>
      publishIndependentSale(db, id, '0.0.8@1700000000.000000001', order.buyer_account, [config.recipient])
    );
    publishIndependentSale(db, id, tx, order.buyer_account, [config.recipient]);
    const publicReport = await revenue();
    assert.equal(publicReport.settled_external_gross_atomic, config.amount);
    const publicOnly = evidenceHandler(file, config.origin);
    assert.deepEqual(await (await publicOnly(new Request(base + '/revenue'))).json(), publicReport);
    assert.equal((await publicOnly(new Request(base + '/offer'))).status, 404);
    assert.equal((await evidenceHandler(file + '.missing', config.origin)(new Request(base + '/revenue'))).status, 503);
    assert.equal(publicReport.receipts.length, 1);
    assert.equal(publicReport.receipts[0].transaction_id, tx);
    assert.equal(JSON.stringify(publicReport).includes(output), false);
    db.prepare('UPDATE hosted_orders SET price_valid_until=0').run();
    const replay = await (await read()).json();
    assert.deepEqual(replay, receipt);
    assert.deepEqual({ ...db.prepare('SELECT status, reserved_microusd FROM spend').get() }, {
      status: 'completed',
      reserved_microusd: 20_000,
    });
    clock += 1000;
    assert.equal((await pay(envelope)).status, 200);
    assert.equal(payments, 1);
    assert.equal((await quote({ ...order, order_id: 'mn_too_late' })).status, 503);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hosted and testnet storage reject each other in both directions', () => {
  for (
    const [first, second] of [[initializeTestnetMarket, initializeHostedMarket], [
      initializeHostedMarket,
      initializeTestnetMarket,
    ]]
  ) {
    const db = new DatabaseSync(':memory:');
    try {
      first(db);
      assert.throws(() => second(db));
    } finally {
      db.close();
    }
  }
});

test('supplier metadata checks use fixed destinations and reject stale rates or exhausted credit', async () => {
  const mock = (price: string, remaining: number) => async (request: Request) => {
    if (request.url === 'https://openrouter.ai/api/v1/key') {
      assert.equal(request.headers.get('authorization'), 'Bearer offline');
      return Response.json({ data: { limit_remaining: remaining } });
    }
    assert.equal(request.headers.has('authorization'), false);
    assert.equal(request.url, 'https://openrouter.ai/api/v1/models/anthropic/claude-haiku-4.5/endpoints');
    return Response.json({
      data: {
        id: 'anthropic/claude-haiku-4.5',
        endpoints: [{ tag: 'anthropic', status: 0, pricing: { prompt: price, completion: '0.000005', request: '0' } }],
      },
    });
  };
  await assertSupplierReady('offline', mock('0.000001', 1));
  await assert.rejects(assertSupplierReady('offline', mock('0.00001', 1)));
  await assert.rejects(assertSupplierReady('offline', mock('0.000001', 0)));
});

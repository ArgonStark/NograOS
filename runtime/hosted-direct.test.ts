import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readPublishedRates, rateAt } from './hosted-direct.ts';
import { hostedMarketHandler, publishIndependentSale } from './hosted-market.ts';
import { createMarketServer } from './market-http.ts';

// Official Mainnet Mirror response observed on 2026-12-06 just before 11:00 UTC.
const boundary = 1796554800;
const published = {
  current_rate: { cent_equivalent: 146143, expiration_time: boundary, hbar_equivalent: 30000 },
  next_rate: { cent_equivalent: 147540, expiration_time: boundary + 3600, hbar_equivalent: 30000 },
  timestamp: '1796551257.864841955',
};

test('uses the official rate in force on each side of the hourly boundary', async () => {
  const snapshot = () => Promise.resolve(Response.json(published));
  const pair = await readPublishedRates(snapshot, boundary - 150);
  assert.equal(rateAt(pair, boundary - 151), undefined);
  assert.equal(rateAt(pair, boundary - 150)?.cents, 146143);
  assert.equal(rateAt(pair, boundary - 1)?.cents, 146143);
  assert.equal(rateAt(pair, boundary)?.cents, 147540);
  assert.equal(rateAt(pair, boundary + 449)?.cents, 147540);
  assert.equal(rateAt(pair, boundary + 450), undefined);
  const later = await readPublishedRates(snapshot, boundary + 1);
  assert.equal(rateAt(later, boundary + 1)?.cents, 147540);
  await assert.rejects(() => readPublishedRates(snapshot, boundary + 3600));
  const updated = {
    current_rate: published.next_rate,
    next_rate: { cent_equivalent: 146813, expiration_time: boundary + 7200, hbar_equivalent: 30000 },
    timestamp: '1796554856.545022021',
  };
  const republished = await readPublishedRates(async () => Response.json(updated), boundary + 60);
  assert.deepEqual(rateAt(republished, boundary + 60), rateAt(pair, boundary + 60));
  await assert.rejects(() => readPublishedRates(async () => Response.json(updated), boundary + 40));
  const outdated = { ...published, timestamp: String(boundary - 8000) + '.000000000' };
  await assert.rejects(() => readPublishedRates(async () => Response.json(outdated), boundary));
  const malformed = { ...published, next_rate: { ...published.next_rate, expiration_time: boundary - 1 } };
  await assert.rejects(() => readPublishedRates(async () => Response.json(malformed), boundary - 1));
});

test('direct invoices use the in-force price and leave a minimum payable interval', async () => {
  let clock = boundary - 150;
  const rates = await readPublishedRates(async () => Response.json(published), clock);
  const db = new DatabaseSync(':memory:');
  const origin = 'https://market.example';
  const base = origin + '/api/mainnet/inference';
  const offline = async () => { throw Error('Unexpected external request'); };
  try {
    const handle = hostedMarketHandler(db, {
      origin, recipient: '0.0.50', feePayer: '0.0.50', amount: '1',
      budget: 5_000_000n, priceValidUntil: 0, direct: { daily: 500_000n, rates },
    }, offline, offline, offline, () => clock);
    const offer = async () => (await handle(new Request(base + '/offer'))).json();
    const first = await offer();
    assert.equal(first.available, true);
    assert.equal(first.price_valid_until_unix_s, boundary);
    const quote = (id: string) => handle(new Request(base + '/direct/quotes', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + 'c'.repeat(64), 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2, service_id: 'text-inference', model: first.model,
        network: first.network, asset: first.asset, buyer_account: '0.0.52',
        order_id: id, prompt: 'Summarize.', max_output_tokens: 8, max_amount_atomic: first.amount_atomic,
      }),
    }));
    const normal = await quote('mn_normal');
    assert.equal(normal.status, 201);
    assert.equal((await normal.json()).expires_at_unix_s, boundary - 30);
    clock = boundary - 30;
    const last = await quote('mn_before');
    assert.equal(last.status, 201);
    const invoice = await last.json();
    assert.equal(invoice.expires_at_unix_s, boundary);
    assert.equal(invoice.price_basis.cent_equivalent, 146143);
    clock++;
    assert.equal((await offer()).available, false);
    assert.equal((await quote('mn_too_late')).status, 503);
    assert.deepEqual(await (await quote('mn_before')).json(), invoice);
    clock = boundary;
    const next = await offer();
    assert.equal(next.available, true);
    assert.equal(next.price_basis.cent_equivalent, 147540);
    assert.equal((await quote('mn_before')).status, 410);
    const after = await quote('mn_after');
    assert.equal(after.status, 201);
    const replacement = await after.json();
    assert.equal(replacement.expires_at_unix_s, boundary + 120);
    assert.equal(replacement.price_basis.cent_equivalent, 147540);
    clock = rates.freshUntil;
    const expired = await offer();
    assert.equal(expired.available, false);
    assert.equal(expired.price_valid_until_unix_s, 0);
    assert.equal(expired.price_basis, undefined);
    assert.equal((await quote('mn_stale')).status, 503);
  } finally {
    db.close();
  }
});

test('native transfer matches mirror, delivers via the Python worker once, then publishes only classified revenue', async () => {
  const now = boundary - 55;
  const rates = await readPublishedRates(async () => Response.json(published), now);
  const dir = mkdtempSync(join(tmpdir(), 'mainnet-direct-'));
  const file = join(dir, 'market.sqlite');
  const db = new DatabaseSync(file);
  const config = {
    origin: 'https://market.example',
    recipient: '0.0.50',
    feePayer: '0.0.50',
    amount: '10000000',
    budget: 20000n,
    priceValidUntil: now + 600,
    direct: { daily: 20000n, rates },
  };
  const path = '/api/mainnet/inference';
  const buyer = '0.0.52';
  const orderId = 'mn_native_test';
  const tx = buyer + '@' + now + '.000000001';
  const auth = 'Bearer ' + 'c'.repeat(64);
  let balanceMatches = false, workerCalls = 0;
  let amount = 0, consensusTime = now + 1;
  const mirror = async () =>
    Response.json({
      transactions: [{
        nonce: 0,
        scheduled: false,
        result: 'SUCCESS',
        name: 'CRYPTOTRANSFER',
        transaction_id: buyer + '-' + now + '-000000001',
        consensus_timestamp: consensusTime + '.000000001',
        memo_base64: Buffer.from(orderId).toString('base64'),
        charged_tx_fee: 100,
        assessed_custom_fees: [],
        staking_reward_transfers: [],
        token_transfers: [],
        nft_transfers: [],
        transfers: [
          { account: buyer, is_approval: false, amount: -amount - 100 },
          {
            account: config.recipient,
            is_approval: false,
            amount: balanceMatches ? amount : amount - 1,
          },
          { account: '0.0.98', is_approval: false, amount: 100 },
        ],
      }],
    });
  const worker = async (id: string) => {
    workerCalls++;
    const fixture = `
import json, os, sys
sys.path.insert(0,sys.argv[1])
import hosted_delivery as h
def send(*args):
 assert sys.argv[4] == '1', 'a second generation was attempted'
 return 200, 'application/json', b'{"model":"anthropic/claude-haiku-4.5","usage":{"prompt_tokens":4,"completion_tokens":9,"cost":0.000002},"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"Earthrise."}}]}'
print(json.dumps(h.deliver(sys.argv[2],sys.argv[3],os.environ,transport=send)))
`;
    const workerDir = fileURLToPath(
      new URL('../workers/local/', import.meta.url),
    );
    return JSON.parse(
      execFileSync('python3', [
        '-I',
        '-B',
        '-c',
        fixture,
        workerDir,
        file,
        id,
        String(workerCalls),
      ], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          NOGRA_OPENROUTER_KEY: 'offline',
          NOGRA_HOSTED_DAILY_MICROUSD: '20000',
          NOGRA_HOSTED_BUDGET_MICROUSD: '20000',
        },
      }),
    ).result;
  };
  const handle = hostedMarketHandler(
    db,
    config,
    () => {
      throw Error('Unexpected facilitator call');
    },
    mirror,
    worker,
    () => boundary + 1,
  );
  // Quote at the same time range as the synthetic consensus timestamp.
  const liveClock = hostedMarketHandler(
    db,
    config,
    () => {
      throw Error('Unexpected facilitator call');
    },
    mirror,
    worker,
    () => now,
  );
  let initial = true;
  const server = createMarketServer(
    config,
    (request) => (initial ? liveClock : handle)(request),
    path + '/direct/quotes',
    false,
    true,
  );
  try {
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const root = 'http://127.0.0.1:' + address.port + path;
    const request = (
      suffix: string,
      method = 'GET',
      body?: unknown,
      authorization = auth,
    ) =>
      new Promise<Response>((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const client = httpRequest(root + suffix, {
          method,
          headers: {
            host: 'market.example',
            authorization,
            ...(payload
              ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
              : {}),
          },
        }, (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: response.statusCode,
              }),
            ));
        });
        client.on('error', reject);
        client.end(payload);
      });
    const offer = await (await request('/offer')).json();
    assert.equal(offer.seller, 'NograOS');
    assert.equal(offer.payment_channel, 'hedera_native_transfer');
    assert.ok(offer.available);
    amount = Number(offer.amount_atomic);
    const api = JSON.parse(readFileSync(new URL(
      '../apps/mission-control/public/market/inference-openapi.json',
      import.meta.url,
    ), 'utf8'));
    const quoteOperation = api.paths[path + '/direct/quotes'].post;
    const example = quoteOperation.requestBody.content['application/json'].example;
    assert.equal(example.model, offer.model);
    const order = {
      ...example,
      order_id: orderId,
      buyer_account: buyer,
      max_amount_atomic: offer.amount_atomic,
    };
    const quote = await request('/direct/quotes', 'POST', order);
    assert.equal(quote.status, 201);
    const invoice = await quote.json();
    assert.equal(invoice.expires_at_unix_s, boundary);
    assert.equal(invoice.price_basis.cent_equivalent, 146143);
    assert.equal(invoice.memo, orderId);
    assert.equal(invoice.buyer_account, buyer);
    assert.equal(invoice.fee_payer, buyer);
    assert.equal(invoice.amount_atomic, offer.amount_atomic);
    assert.equal(invoice.claim_url, config.origin + path + '/orders/' + orderId + '/claim');
    assert.equal(invoice.result_url, config.origin + path + '/orders/' + orderId + '/result');
    assert.equal(invoice.claim_by_unix_s - invoice.expires_at_unix_s, 1800);
    for (const key of api.components.schemas.Quote.required) assert.ok(key in invoice, key);
    const replay = await request('/direct/quotes', 'POST', order);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), invoice);
    assert.equal(
      (await request('/direct/quotes', 'POST', {
        ...order,
        order_id: 'mn_next',
      })).status,
      503,
    );
    initial = false;
    const orderPath = '/orders/' + orderId;
    assert.equal((await request(orderPath + '/result')).status, 404);
    assert.equal(
      (await request(
        orderPath + '/claim',
        'POST',
        { transaction_id: tx },
        'Bearer ' + 'e'.repeat(64),
      )).status,
      404,
    );
    assert.equal(
      (await request(orderPath + '/claim', 'POST', {
        transaction_id: tx.replace(buyer, '0.0.53'),
      })).status,
      400,
    );
    assert.equal(
      (await request(orderPath + '/claim', 'POST', { transaction_id: tx }))
        .status,
      202,
    );
    assert.equal(workerCalls, 0);
    balanceMatches = true;
    consensusTime = boundary;
    assert.equal((await request(orderPath + '/result')).status, 202);
    assert.equal(workerCalls, 0);
    consensusTime = boundary - 1;
    const deliveredResponse = await request(orderPath + '/result');
    const result = await deliveredResponse.json();
    assert.equal(deliveredResponse.status, 200, JSON.stringify(result));
    assert.equal(result.result.output_text, 'Earthrise.');
    assert.equal(result.receipt.payment_channel, 'hedera_native_transfer');
    assert.equal(result.receipt.transaction_id, tx);
    for (const [schema, actual] of [
      ['Delivery', result], ['Result', result.result], ['Receipt', result.receipt],
      ['Usage', result.result.usage],
    ]) {
      for (const key of api.components.schemas[schema].required) assert.ok(key in actual, key);
    }
    const repeated = await request(orderPath + '/claim', 'POST', { transaction_id: tx });
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), result);
    assert.equal((await request(orderPath + '/result')).status, 200);
    // The worker returns its stored result on replay. Its transport fixture rejects a second generation.
    assert.equal(
      Number(db.prepare('SELECT count(*) n FROM spend').get()?.n),
      1,
    );
    assert.equal((await (await request('/revenue')).json()).receipts.length, 0);
    publishIndependentSale(db, orderId, tx, buyer, [config.recipient]);
    const revenue = await (await request('/revenue')).json();
    assert.equal(revenue.receipts.length, 1);
    assert.equal(revenue.settled_external_gross_atomic, String(amount));
  } finally {
    server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

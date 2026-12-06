import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { leaderJsonChannel } from './leader-json-channel.ts';
import { testnetMarketHandler } from './testnet-market.ts';

const origin = 'https://agent.example', root = origin + '/api/testnet/json';
const workerUrl = 'http://127.0.0.1:18987/worker/testnet-json/next';
const token = 't'.repeat(48), recipient = '0.0.1234', feePayer = '0.0.1235';
const transactionId = feePayer + '@1700000000.000000001', orderId = 'tn_leader';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');

test('only an enrolled Leader output can be quoted and delivered on this isolated Testnet lane', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const channel = leaderJsonChannel(token);
    const poll = (body: unknown, credential = token) =>
      channel.handle(
        new Request(workerUrl, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + credential },
          body: JSON.stringify(body),
        }),
      );
    const facilitator = {
      async verify() {
        return { signedOrderId: orderId, transactionId };
      },
      async settle() {
        return { success: true, network: 'hedera:testnet', transaction: transactionId };
      },
    };
    let confirmed = false;
    const mirror = async (req: Request) => {
      assert.ok(req.url.startsWith('https://testnet.mirrornode.hedera.com/'));
      if (!confirmed) return new Response(null, { status: 404 });
      return Response.json({
        transactions: [{
          transaction_id: feePayer + '-1700000000-000000001',
          nonce: 0,
          scheduled: false,
          consensus_timestamp: '1700000001.000000001',
          result: 'SUCCESS',
          name: 'CRYPTOTRANSFER',
          charged_tx_fee: 0,
          memo_base64: Buffer.from(orderId).toString('base64'),
          token_transfers: [],
          nft_transfers: [],
          staking_reward_transfers: [],
          transfers: [{ account: recipient, amount: 100000, is_approval: false }, {
            account: '0.0.24',
            amount: -100000,
            is_approval: false,
          }],
        }],
      });
    };
    const handler = testnetMarketHandler(db, { origin, recipient, feePayer }, facilitator, mirror, undefined, () => {
      throw Error('wrong executor');
    }, channel);
    const doc = '{"b":2,"a":1}', canonical = '{"a":1,"b":2}';
    const headers = { authorization: 'Bearer ' + 'a'.repeat(64), 'content-type': 'application/json' };
    const quote = () =>
      handler(
        new Request(root + '/quotes', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            version: 1,
            service_id: 'json-normalize',
            network: 'hedera:testnet',
            asset: '0.0.0',
            order_id: orderId,
            max_amount_atomic: '100000',
            document: doc,
          }),
        }),
      );
    assert.equal((await quote()).status, 503);
    assert.equal((await poll({}, 'wrong')).status, 401);
    assert.equal((await poll({})).status, 204);
    const issued = quote();
    await new Promise((resolve) => setImmediate(resolve));
    const claim = await (await poll({})).json();
    assert.equal(claim.document, doc);
    assert.equal(claim.input_sha256, hash(doc));
    const output = {
      version: 1,
      service_id: 'json-normalize',
      valid: true,
      canonical_json: canonical,
      canonical_sha256: hash(canonical),
    };
    const reply = { result: output, lease: claim.lease, input_sha256: claim.input_sha256 };
    assert.equal((await poll({ ...reply, lease: '0'.repeat(64) })).status, 409);
    assert.equal((await poll({ ...reply, result: { ...output, canonical_sha256: '0'.repeat(64) } })).status, 400);
    assert.equal((await poll(reply)).status, 200);
    const order = await issued;
    assert.equal(order.status, 201);
    const { payment_url, result_url } = await order.json();
    const pay = (envelope?: unknown) =>
      handler(
        new Request(payment_url, {
          method: 'POST',
          headers: {
            ...headers,
            ...(envelope ? { 'payment-signature': Buffer.from(JSON.stringify(envelope)).toString('base64') } : {}),
          },
        }),
      );
    const { x402Version, resource, accepts: [accepted] } = await (await pay()).json();
    assert.equal(accepted.network, 'hedera:testnet');
    await pay({ x402Version, resource, accepted, payload: { transaction: 'fixture-only' } });
    const result = () => handler(new Request(result_url, { headers }));
    assert.equal((await result()).status, 202);
    confirmed = true;
    const delivered = await (await result()).json();
    assert.deepEqual(delivered.execution, { executor: 'enrolled-leader', input_sha256: hash(doc) });
    assert.deepEqual(delivered.result, output);
    assert.equal(delivered.receipt.transaction_id, transactionId);
  } finally {
    db.close();
  }
});

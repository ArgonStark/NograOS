import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createPaymentEndpoint } from '../packages/payments/adapter.ts';
import { mainnetMirror, mirrorTransactionId } from '../packages/payments/mirror.ts';
import { initializeHostedMarket } from './hosted-market.ts';
import { readRoster } from './hosted-roster.ts';
import { directProof } from './hosted-direct.ts';
import { inspectRefund } from './hosted-refund-preview.ts';

const id = 'mn_private_refund_fixture', buyer = '0.0.52', merchant = '0.0.50', sponsor = '0.0.51';
const now = 1700000010, principal = '10000000';
const millis = (seconds: number) => String(seconds) + '.000000001';
const publicURL = 'https://seller.example/api/mainnet/inference/orders/' + id + '/payment';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const tx = (payer: string) => payer + '@' + millis(now - 3);
function readProof(payer: string, from: string, to: string, memo: string, amount = Number(principal)) {
  return async function (request: Request) {
    assert.equal(request.method, 'GET');
    assert.ok(request.url.startsWith(mainnetMirror + '/api/v1/transactions/'));
    assert.equal(request.headers.has('authorization'), false);
    return Response.json({
      transactions: [{
        transaction_id: mirrorTransactionId(tx(payer)),
        consensus_timestamp: millis(from === merchant ? now - 1 : now - 2),
        nonce: 0,
        scheduled: false,
        result: 'SUCCESS',
        name: 'CRYPTOTRANSFER',
        charged_tx_fee: 100,
        memo_base64: Buffer.from(memo).toString('base64'),
        token_transfers: [],
        nft_transfers: [],
        assessed_custom_fees: [],
        staking_reward_transfers: [],
        transfers: [
          { account: from, amount: -amount - (payer === from ? 100 : 0) },
          { account: to, amount },
          ...(payer === from ? [] : [{ account: payer, amount: -100 }]),
          { account: '0.0.98', amount: 100 },
        ].map((t) => ({ ...t, is_approval: false })),
      }],
    });
  };
}

for (const native of [true, false]) {
  test(
    (native ? 'direct' : 'x402') +
      ' reimbursement review binds exact funding and failed delivery, survives replay and suppresses completed or uncertain work',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hosted-refund-')), file = join(dir, 'market.sqlite');
      const db = new DatabaseSync(file);
      chmodSync(file, 0o600);
      const payer = native ? buyer : sponsor, payment = tx(payer), mirror = readProof(payer, buyer, merchant, id);
      const policy = readRoster(['--legacy', principal])[0];
      const inspect = (reader = mirror, prior?: string) =>
        inspectRefund(file, id, payment, merchant, reader, now, prior);
      try {
        initializeHostedMarket(db);
        db.prepare(
          `INSERT INTO hosted_orders(order_id,model,prompt,max_output_tokens,amount_atomic,recipient,price_valid_until,buyer_digest,buyer_account,fee_payer,payment_url,checkout_until,request_hash,policy_generation,verified_tx,consensus_timestamp,mirror_url)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)`,
        ).run(
          id,
          policy.model,
          'PRIVATE TEST PROMPT',
          32,
          principal,
          merchant,
          now + 600,
          'PRIVATE BUYER DIGEST',
          buyer,
          payer,
          publicURL,
          now + 100,
          'fixturehash',
          payment,
          millis(now - 2),
          mainnetMirror + '/api/v1/transactions/' + mirrorTransactionId(payment) + '?nonce=0&scheduled=false',
        );
        db.prepare('INSERT INTO hosted_quote_policies VALUES (?,?,?,?)').run(
          id,
          policy.policy_json,
          policy.policy_sha256,
          policy.reserve_microusd,
        );
        if (native) {
          const proof = await directProof(
            {
              order_id: id,
              buyer_account: buyer,
              recipient: merchant,
              amount_atomic: principal,
              issued: now - 20,
              checkout_until: now + 100,
            },
            payment,
            mirror,
            now,
          );
          db.prepare(
            'INSERT INTO hosted_native_invoices(order_id,issued,claim_by,candidate,proof,transaction_id,basis) VALUES (?,?,?,?,?,?,?)',
          ).run(id, now - 20, now + 200, payment, JSON.stringify(proof), payment, '{}');
        } else {
          const endpoint = createPaymentEndpoint({
            orderId: id,
            resourceUrl: publicURL,
            network: 'hedera:mainnet',
            asset: '0.0.0',
            amountAtomic: principal,
            recipient: merchant,
            feePayer: sponsor,
          }, {
            verify: async () => null,
            settle: async () => {
              throw Error('unexpected');
            },
          }, db);
          assert.equal((await endpoint(new Request(publicURL, { method: 'POST' }))).status, 402);
          db.prepare("INSERT INTO payment_attempts VALUES (?,?,?,'settled')").run(
            id,
            hash('synthetic signed envelope'),
            payment,
          );
        }
        db.exec(
          'CREATE TABLE spend (order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE NOT NULL, vendor TEXT NOT NULL, reserved_microusd INTEGER NOT NULL,status TEXT NOT NULL, output_text TEXT,output_sha256 TEXT,usage TEXT,updated_at INTEGER NOT NULL)',
        );
        db.prepare("INSERT INTO spend VALUES (?,?,?,?,'failed_delivery',NULL,NULL,NULL,?)").run(
          id,
          payment,
          policy.model,
          policy.reserve_microusd,
          now - 1,
        );
        const bytes = readFileSync(file);
        const report = await inspect();
        assert.equal(report.status, 'failed_delivery_review');
        assert.ok(report.preview);
        assert.equal(report.preview.to, buyer);
        assert.equal(report.preview.from, merchant);
        assert.equal(report.preview.amount_atomic, principal);
        assert.equal(report.preview.transaction_bytes, null);
        assert.equal(JSON.stringify(report).includes('PRIVATE'), false);
        assert.equal(JSON.stringify(report).includes(policy.provider), false);
        assert.deepEqual(await inspect(), report);
        assert.deepEqual(bytes, readFileSync(file));
        await assert.rejects(inspectRefund(file, 'mn_another', payment, merchant, mirror, now));
        await assert.rejects(inspectRefund(file, id, tx('0.0.77'), merchant, mirror, now));
        await assert.rejects(inspect(readProof(payer, buyer, merchant, 'mn_wrong_memo')));
        await assert.rejects(inspect(readProof(payer, '0.0.77', merchant, id)));
        async function rejectChange(sql: string) {
          db.exec(sql);
          await assert.rejects(inspect());
        }
        const original = (table: string, col: string) => {
          const value = db.prepare('SELECT ' + col + ' AS value FROM ' + table + ' WHERE order_id=?').get(id)!.value;
          return () => db.prepare('UPDATE ' + table + ' SET ' + col + '=? WHERE order_id=?').run(value, id);
        };
        {
          const undo = original('hosted_quote_policies', 'policy_sha256');
          await rejectChange("UPDATE hosted_quote_policies SET policy_sha256='broken'");
          undo();
        }
        if (native) {
          const undo = original('hosted_native_invoices', 'proof');
          await rejectChange("UPDATE hosted_native_invoices SET proof='{}'");
          undo();
        } else {
          const undo = original('payment_orders', 'quote');
          await rejectChange("UPDATE payment_orders SET quote='{}'");
          undo();
          await rejectChange("UPDATE payment_attempts SET status='pending_reconciliation'");
          db.exec("UPDATE payment_attempts SET status='settled'");
        }
        await assert.rejects(inspect(readProof(payer, buyer, merchant, id, 1)));
        await assert.rejects(inspectRefund(file, id, payment, '0.0.9', mirror, now));
        const refundTx = tx(merchant);
        const refundRead = readProof(merchant, merchant, buyer, report.preview.memo);
        const invalidRefund = readProof(merchant, merchant, '0.0.77', report.preview.memo);
        await assert.rejects(
          inspect(
            (req) => req.url.includes(mirrorTransactionId(refundTx)!) ? invalidRefund(req) : mirror(req),
            refundTx,
          ),
        );
        assert.equal(
          (await inspect(
            (req) => req.url.includes(mirrorTransactionId(refundTx)!) ? refundRead(req) : mirror(req),
            refundTx,
          )).status,
          'already_refunded',
        );
        db.exec("UPDATE spend SET status='uncertain'");
        assert.equal((await inspect()).preview, null);
        db.exec("UPDATE spend SET status='reserved'");
        assert.equal((await inspect()).preview, null);
        db.exec("UPDATE spend SET status='completed',output_text='PRIVATE RESPONSE',output_sha256='saved',usage='{}'");
        assert.equal((await inspect()).preview, null); // Worker committed a result before the HTTP response or final digest.
        db.exec("UPDATE spend SET status='failed_delivery'");
        assert.equal((await inspect()).preview, null);
        db.exec(
          "UPDATE spend SET output_text=NULL,output_sha256=NULL,usage=NULL;UPDATE hosted_orders SET delivered_digest='saved'",
        );
        assert.equal((await inspect()).preview, null);
        db.exec('UPDATE hosted_orders SET delivered_digest=NULL');
        const racing = async (req: Request) => {
          db.exec("UPDATE spend SET status='completed'");
          return mirror(req);
        };
        assert.equal((await inspect(racing)).preview, null);
        db.exec("UPDATE spend SET status='failed_delivery',vendor='mismatch'");
        await assert.rejects(inspect());
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

test('inspection refuses missing, linked, non-private or foreign ledgers before any Mirror call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'refund-refusals-')),
    file = join(dir, 'private.sqlite'),
    link = join(dir, 'alias.sqlite');
  let calls = 0;
  const read = async () => {
    calls++;
    return new Response(null, { status: 404 });
  };
  const check = (path: string) => inspectRefund(path, id, tx(buyer), merchant, read, now);
  try {
    await assert.rejects(check(file));
    assert.equal(existsSync(file), false);
    const db = new DatabaseSync(file);
    db.exec('PRAGMA application_id=7');
    db.close();
    chmodSync(file, 0o600);
    symlinkSync(file, link);
    await assert.rejects(check(link));
    await assert.rejects(check(file));
    chmodSync(file, 0o644);
    await assert.rejects(check(file));
    assert.equal(calls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

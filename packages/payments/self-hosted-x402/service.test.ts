import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { PrivateKey } from '@hiero-ledger/sdk';
import { Transaction, TransactionId } from '@x402/hedera';
import { createMainnetAccountKeyResolver } from '../account-key.ts';
import { createPaymentEndpoint, signedPayment, type Requirements } from '../adapter.ts';
import { prepareBuyerPaymentDraft } from '../buyer-draft.ts';
import { createPrivateHederaFacilitator } from '../hosted-facilitator.ts';
import { providerReadiness } from '../provider-readiness.ts';
import { createReservedPaymentEndpoint } from '../../../runtime/reserved-payment.ts';
import { checkoutOrderAuthority } from './authority.ts';
import { facilitatorSettings } from './main.ts';
import { ASSET, NETWORK, officialHederaSdk } from './sdk.ts';
import { createPrivateHederaServer, type OrderAuthority } from './service.ts';

const sponsor = '0.0.8190';
const recipient = '0.0.8191';
const buyer = '0.0.8192';
const orderId = 'offline-hbar-order';
const resource = 'https://merchant.example/api/orders/' + orderId + '/payment';
const token = 'ab'.repeat(32);
const requirements: Requirements = { scheme: 'exact', network: NETWORK, asset: ASSET, amount: '15000',
  payTo: recipient, maxTimeoutSeconds: 120, extra: { feePayer: sponsor, orderId } };
const env = { NOGRA_PRIVATE_FACILITATOR_ORIGIN: 'http://127.0.0.1:18879', NOGRA_PRIVATE_FACILITATOR_TOKEN: token,
  NOGRA_CHECKOUT_ORIGIN: 'https://merchant.example', NOGRA_CHECKOUT_RECIPIENT: recipient, NOGRA_CHECKOUT_FEE_PAYER: sponsor,
  NOGRA_WORKER_PROFILE_SHA256: '11'.repeat(32) };

// Invoke the actual HTTP handler and serialize the actual adapter request without
// opening a listener or sending a signed fixture on a socket.
function transport(build: (origin: string) => Server) {
  const origin = env.NOGRA_PRIVATE_FACILITATOR_ORIGIN;
  const server = build(origin);
  async function send(input: Request | string) {
    const request = typeof input === 'string' ? new Request(input) : input;
    const url = new URL(request.url);
    assert.equal(url.origin, origin);
    const body = Buffer.from(await request.arrayBuffer());
    const incoming = Object.assign(Readable.from(body.length ? [body] : []), {
      headersDistinct: { host: [url.host], ...Object.fromEntries([...request.headers].map(([key, value]) => [key, [value]])) },
      url: url.pathname + url.search, method: request.method,
    });
    return new Promise<Response>(resolve => {
      let status = 500;
      let headers: Record<string, string> = {};
      assert.equal(server.emit('request', incoming, {
        writeHead(code: number, fields: Record<string, string>) { status = code; headers = fields; },
        end(body: string) { resolve(new Response(body, { status, headers })); },
      }), true);
    });
  }
  return { origin, send };
}

async function fixture() {
  const key = PrivateKey.generateECDSA();
  const challenge = { x402Version: 2, resource: { url: resource }, accepts: [requirements] };
  const draft = prepareBuyerPaymentDraft(new Response(null, { status: 402,
    headers: { 'Payment-Required': Buffer.from(JSON.stringify(challenge)).toString('base64') } }), {
    orderId, resourceUrl: resource, payTo: recipient, feePayer: sponsor, buyerAccount: buyer,
    maxTinybar: '15000', nodeAccountIds: ['0.0.3', '0.0.4'],
  });
  const signed = await draft.transaction.sign(key);
  const transaction = Buffer.from(signed.toBytes()).toString('base64');
  const payload = { ...draft.envelope, payload: { transaction } };
  const proof = Buffer.from(JSON.stringify(payload, null, 2)).toString('base64');
  const payment = signedPayment(proof, resource, requirements)!;
  const payloadBody = { x402Version: 2, paymentPayload: payment, paymentRequirements: requirements };
  const transactionId = draft.review.transactionId;
  // The pinned facilitator SDK's helper returns response.transactionId.toString().
  // Its own parser round-trips the buyer bytes to the same canonical ID.
  const sdkTransactionId = Transaction.fromBytes(Buffer.from(transaction, 'base64')).transactionId!.toString();
  assert.equal(sdkTransactionId, transactionId);
  const resolveKey = createMainnetAccountKeyResolver(async req => {
    assert.equal(new URL(req.url).pathname, '/api/v1/accounts/' + buyer);
    return Response.json({ account: buyer, deleted: false, key: { _type: 'ECDSA_SECP256K1', key: key.publicKey.toStringRaw() } });
  });
  return { proof, transaction, payment, payloadBody, transactionId, sdkTransactionId, resolveKey };
}

function post(local: ReturnType<typeof transport>, operation: string, proof: string, body: unknown, authorization = token) {
  return local.send(new Request(local.origin + '/' + operation, { method: 'POST', headers: { Authorization: 'Bearer ' + authorization,
    'Content-Type': 'application/json', 'Payment-Signature': proof }, body: JSON.stringify(body), redirect: 'error' }));
}

function signer(fixture: Awaited<ReturnType<typeof fixture>>, onVerify = () => {}) {
  return {
    async verifyPayerSignature({ payer, transaction, network }: { payer: string; transaction: string; network: string }) {
      onVerify();
      return { ok: payer === buyer && transaction === fixture.transaction && network === NETWORK };
    },
    async preflightTransfer({ asset, amount, payTo }: { asset: string; amount: string; payTo: string }) {
      return { ok: asset === ASSET && amount === requirements.amount && payTo === recipient };
    },
  };
}

test('requires isolated transport, caller token and explicit settlement credentials', () => {
  const padded = sponsor + '@1800000001.000000123';
  assert.equal(TransactionId.fromString(padded).toString(), padded);
  assert.equal(facilitatorSettings(env).mode, 'verify-only');
  for (const invalid of [{}, { ...env, NOGRA_PRIVATE_FACILITATOR_TOKEN: 'missing' },
    { ...env, NOGRA_PRIVATE_FACILITATOR_ORIGIN: 'https://external.invalid' },
    { ...env, NOGRA_PRIVATE_FACILITATOR_ORIGIN: 'http://127.0.0.1:80' },
    { ...env, NOGRA_PRIVATE_FACILITATOR_KEY_FILE: 'unused' },
    { ...env, NOGRA_PRIVATE_FACILITATOR_MODE: 'settle-approved' }]) {
    assert.throws(() => facilitatorSettings(invalid));
  }
  const missingCheckoutGate = spawnSync(process.execPath, [new URL('../../../runtime/checkout-http.ts', import.meta.url).pathname,
    'fixture-db', '0', '--self-hosted-hedera'], { encoding: 'utf8' });
  assert.equal(missingCheckoutGate.status, 2);
});

test('verify-only handles native HBAR and refuses unbound proofs, wrong terms and signing', async () => {
  const f = await fixture();
  let verifications = 0;
  const sdk = officialHederaSdk(sponsor, signer(f, () => { verifications++; }));
  const authorize: OrderAuthority = id => id === orderId ? { resource, requirements } : null;
  const endpoint = transport(origin => createPrivateHederaServer({ origin, token, sdk, feePayer: sponsor, recipient,
    authorize, resolveKey: f.resolveKey }));
  const config = { origin: endpoint.origin, token, feePayer: sponsor };
  const local = createPrivateHederaFacilitator(config, f.resolveKey, endpoint.send);
  assert.equal((await endpoint.send(endpoint.origin + '/supported')).status, 401);
  const discovery = await providerReadiness({ provider: 'self-hosted-hedera', expectedFeePayer: sponsor,
    privateFacilitator: config, maxAttempts: 1, read: endpoint.send });
  assert.equal(discovery.state, 'advertised');
  assert.equal(discovery.advertised_fee_payer, sponsor);
  assert.equal(await local.verifyOnly({ ...f.payment }, requirements), null); // original header binding required
  assert.equal((await post(endpoint, 'verify', f.proof, f.payloadBody, '0'.repeat(64))).status, 401);
  assert.equal((await post(endpoint, 'settle', f.proof, f.payloadBody)).status, 503);
  for (const changed of [{ network: 'hedera:testnet' }, { asset: '0.0.456858' }, { payTo: '0.0.6666' },
    { extra: { ...requirements.extra, orderId: 'other-order' } }, { extra: { ...requirements.extra, feePayer: '0.0.6666' } }]) {
    assert.equal((await post(endpoint, 'verify', f.proof, { ...f.payloadBody,
      paymentRequirements: { ...requirements, ...changed } })).status, 403);
  }
  assert.equal((await post(endpoint, 'verify', f.proof, { ...f.payloadBody,
    paymentPayload: { ...f.payment, resource: { url: 'https://wrong.invalid' } } })).status, 403);
  assert.equal(verifications, 0);
  assert.deepEqual(await local.verifyOnly(f.payment, requirements), { isValid: true, payer: buyer });
  assert.equal(verifications, 1);
  await assert.rejects(() => local.settle(f.payment, requirements));
});

test('one submission survives concurrency, restart and revoked authority', async t => {
  const f = await fixture();
  const dir = await mkdtemp(join(tmpdir(), 'nogra-hbar-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let submissions = 0;
  let revoked = false;
  const sdk = officialHederaSdk(sponsor, signer(f), async (bytes, payer, network, beginSubmission) => {
    assert.deepEqual([bytes, payer, network], [f.transaction, sponsor, NETWORK]);
    beginSubmission();
    submissions++;
    await new Promise(resolve => setTimeout(resolve, 25));
    return { transactionId: f.sdkTransactionId };
  });
  const authority: OrderAuthority = (id, operation) => id !== orderId || (operation === 'settle' && revoked) ? null : {
    resource, requirements, ...(operation !== 'verify' && { claimedTransactionId: f.transactionId, approvedPayer: buyer, canSubmit: true }),
  };
  const ledger = new DatabaseSync(join(dir, 'settlement.sqlite3'));
  t.after(() => ledger.close());
  const serverConfig = { token, sdk, feePayer: sponsor, recipient, authorize: authority, resolveKey: f.resolveKey };
  const endpoint = transport(origin => createPrivateHederaServer({ ...serverConfig, origin, settlementLedger: ledger }));
  revoked = true;
  assert.equal((await post(endpoint, 'settle', f.proof, f.payloadBody)).status, 403);
  assert.equal(submissions, 0);
  revoked = false;
  const outcomes = await Promise.all([post(endpoint, 'settle', f.proof, f.payloadBody), post(endpoint, 'settle', f.proof, f.payloadBody)]);
  const results = await Promise.all(outcomes.map(result => result.json()));
  assert.ok(results.some(result => result.success === true && result.transaction === f.transactionId));
  assert.equal(submissions, 1);
  assert.equal(ledger.prepare('SELECT confirmed FROM private_hedera_attempts').get()?.confirmed, 1);
  const newLedger = new DatabaseSync(join(dir, 'settlement.sqlite3'));
  t.after(() => newLedger.close());
  const restarted = transport(origin => createPrivateHederaServer({ ...serverConfig, origin, settlementLedger: newLedger }));
  revoked = true;
  const replay = await (await post(restarted, 'settle', f.proof, f.payloadBody)).json();
  assert.equal(replay.transaction, f.transactionId);
  assert.equal(replay.success, true);
  const conflicting = Buffer.from(JSON.stringify(f.payment)).toString('base64');
  assert.equal((await post(restarted, 'settle', conflicting, f.payloadBody)).status, 409);
  assert.equal(submissions, 1);
});

test('known pre-broadcast failures release the private claim; uncertain submission never does', async t => {
  const f = await fixture();
  const ledger = new DatabaseSync(':memory:');
  t.after(() => ledger.close());
  let submissions = 0;
  let verifications = 0;
  let phase = 'revoke';
  let revoked = false;
  const sdk = officialHederaSdk(sponsor, signer(f, () => {
    if (++verifications === 2 && phase === 'revoke') revoked = true;
  }), async (_bytes, _payer, _network, beginSubmission) => {
    if (phase === 'sponsor') throw new Error('Fixture sponsor key disagrees before helper is entered');
    beginSubmission();
    submissions++;
    throw new Error('Fixture lost the submission response');
  });
  let outerSettled = false;
  const authorize: OrderAuthority = (_id, operation) => operation === 'settle' && revoked ? null : {
    resource, requirements, claimedTransactionId: f.transactionId, approvedPayer: buyer, canSubmit: true,
    checkoutSettled: outerSettled,
  };
  const params = { token, sdk, feePayer: sponsor, recipient, authorize, resolveKey: f.resolveKey, settlementLedger: ledger };
  const endpoint = transport(origin => createPrivateHederaServer({ ...params, origin }));
  const call = (local = endpoint) => post(local, 'settle', f.proof, f.payloadBody);
  assert.deepEqual(await (await call()).json(), { error: 'settlement_not_submitted' });
  assert.equal(revoked, true);
  assert.equal(ledger.prepare('SELECT count(*) AS count FROM private_hedera_attempts').get()?.count, 0);
  revoked = false;
  phase = 'sponsor';
  assert.deepEqual(await (await call()).json(), { error: 'settlement_not_submitted' });
  assert.equal(ledger.prepare('SELECT count(*) AS count FROM private_hedera_attempts').get()?.count, 0);
  assert.equal(submissions, 0);
  phase = 'uncertain';
  assert.equal((await (await call()).json()).errorReason, 'settlement_pending');
  assert.equal(ledger.prepare('SELECT broadcast_started FROM private_hedera_attempts').get()?.broadcast_started, 1);
  revoked = true;
  const restarted = transport(origin => createPrivateHederaServer({ ...params, origin }));
  assert.equal((await (await call(restarted)).json()).errorReason, 'settlement_pending');
  outerSettled = true;
  assert.equal((await (await call(restarted)).json()).success, true);
  assert.equal(submissions, 1);

  const legacy = new DatabaseSync(':memory:');
  t.after(() => legacy.close());
  legacy.exec(`CREATE TABLE private_hedera_attempts (order_id TEXT PRIMARY KEY, wire_sha TEXT, transaction_id TEXT UNIQUE,
    payer TEXT, confirmed INTEGER)`);
  legacy.prepare('INSERT INTO private_hedera_attempts VALUES (?,?,?,?,0)').run(orderId,
    createHash('sha256').update(f.proof).digest('hex'), f.transactionId, buyer);
  outerSettled = false;
  const migrated = transport(origin => createPrivateHederaServer({ ...params, origin, settlementLedger: legacy }));
  assert.equal(legacy.prepare('SELECT broadcast_started FROM private_hedera_attempts').get()?.broadcast_started, 1);
  assert.equal((await (await call(migrated)).json()).errorReason, 'settlement_pending');
  assert.equal(submissions, 1);
});

test('real order authority binds the saved challenge, worker lease, proof fingerprint and approval', async t => {
  const f = await fixture();
  const folder = await mkdtemp(join(tmpdir(), 'nogra-hbar-order-authority-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = (name: string) => join(folder, name);
  const revision = 'a'.repeat(40);
  const profile = '11'.repeat(32);
  const now = Math.floor(Date.now() / 1000);
  const expiresAtUnixS = now + 120;
  const request = { version: 1, order_id: orderId, network: NETWORK, asset: ASSET,
    max_amount_atomic: '20000', delivery_window_secs: 120, question: 'Offline question', documents: [{ id: 'one', text: 'Offline example' }] };
  const snapshot = { order_id: orderId, mission_id: 'mission-' + orderId, status: 'quoted',
    guard: { decision: 'approved', reason: 'within_budget_and_deadline' }, steps: [{ at_unix_s: now, status: 'quoted' }],
    quote: { network: NETWORK, asset: ASSET, amount_atomic: requirements.amount, estimated_cost_atomic: '12000',
      estimated_seconds: 12, deadline_unix_s: expiresAtUnixS } };
  const quote = JSON.stringify({ x402Version: 2, resource: { url: resource }, accepts: [requirements] });
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const fingerprint = digest(f.proof);
  const checkout = { origin: 'https://merchant.example', recipient, feePayer: sponsor, expectedProfileSha256: profile };
  const evidence = { scope: 'hosted_verify_only', provider: 'self-hosted-hedera', basis: 'hosted_verify_response',
    observedAtUnixS: now, proofSha256: fingerprint, challengeSha256: digest(quote), resourceUrl: resource,
    response: { isValid: true, payer: buyer }, terms: { network: NETWORK, asset: ASSET, recipient, feePayer: sponsor,
      amount: requirements.amount, ceiling: request.max_amount_atomic, orderId, expiresAtUnixS,
      resultPath: '/api/orders/' + orderId + '/result' } };
  const gate = { version: 1, allowNewCheckout: true, approvedOrderId: orderId, reviewedRevision: revision,
    releaseRevisionFile: path('revision'), catalogSha256: 'cc'.repeat(32), verifyEvidenceFile: path('evidence') };
  await writeFile(path('revision'), revision);
  await writeFile(path('gate'), JSON.stringify(gate));
  await writeFile(path('evidence'), JSON.stringify(evidence));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT);
    CREATE TABLE context_checks(order_id TEXT, fresh_until INTEGER, lease_until INTEGER, deadline_s INTEGER, owner BLOB,
      request_sha TEXT, snapshot_sha TEXT, lease_sha TEXT, report TEXT);
    CREATE TABLE worker_capacity(slot INTEGER, reserved_order TEXT, reserved_until_s INTEGER, available_until_s INTEGER);
    CREATE TABLE worker_offer_heartbeat(slot INTEGER, owner BLOB, profile TEXT, fresh_until_s INTEGER, max_window_s INTEGER);
    CREATE TABLE deliveries(order_id TEXT, state TEXT);
    CREATE TABLE checkout_bindings(order_id TEXT, profile_sha TEXT, request_sha TEXT, snapshot_sha TEXT);
    CREATE TABLE payment_orders(order_id TEXT, quote TEXT);
    CREATE TABLE payment_attempts(order_id TEXT, fingerprint TEXT, transaction_id TEXT, status TEXT);`);
  const rawRequest = JSON.stringify(request);
  const rawSnapshot = JSON.stringify(snapshot);
  const requestSha = digest(rawRequest);
  const snapshotSha = digest(rawSnapshot);
  db.prepare('INSERT INTO admissions VALUES (?,?,?)').run(orderId, rawRequest, rawSnapshot);
  const worker = Buffer.alloc(32, 0x4a);
  const sizing = { decision: 'fits', profile_sha256: profile, request_sha256: requestSha, check_sha256: '22'.repeat(32),
    context_tokens: 4096, reserved_output_tokens: 256, documents: [{ position: 0, fits: true, prompt_tokens: 42 }] };
  db.prepare('INSERT INTO context_checks VALUES (?,?,?,?,?,?,?,?,?)').run(orderId, now + 15, now + 60, expiresAtUnixS,
    worker, requestSha, snapshotSha, '11'.repeat(32), JSON.stringify(sizing));
  db.prepare('INSERT INTO worker_capacity VALUES (1,?,?,?)').run(orderId, expiresAtUnixS, expiresAtUnixS);
  db.prepare('INSERT INTO worker_offer_heartbeat VALUES (1,?,?,?,120)').run(worker, profile, now + 15);
  db.prepare('INSERT INTO checkout_bindings VALUES (?,?,?,?)').run(orderId, profile, requestSha, snapshotSha);
  db.prepare('INSERT INTO payment_orders VALUES (?,?)').run(orderId, quote);
  const authorize = checkoutOrderAuthority(db, path('gate'), checkout);
  assert.ok(authorize(orderId, 'verify', fingerprint));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  db.prepare("INSERT INTO payment_attempts VALUES (?,?,?,'pending_reconciliation')").run(orderId, fingerprint, f.transactionId);
  const ready = authorize(orderId, 'settle', fingerprint);
  assert.equal(ready?.claimedTransactionId, f.transactionId);
  assert.equal(ready?.approvedPayer, buyer);
  assert.equal(ready?.canSubmit, true);
  const internal = new DatabaseSync(':memory:');
  t.after(() => internal.close());
  let submissions = 0;
  const sdk = officialHederaSdk(sponsor, signer(f), async (_bytes, _payer, _network, beginSubmission) => {
    beginSubmission();
    submissions++;
    return { transactionId: f.sdkTransactionId };
  });
  const endpoint = transport(origin => createPrivateHederaServer({ origin, token, feePayer: sponsor, recipient, sdk,
    authorize, resolveKey: f.resolveKey, settlementLedger: internal }));
  const settle = () => post(endpoint, 'settle', f.proof, f.payloadBody);
  assert.equal(authorize(orderId, 'settle', '22'.repeat(32)), null);
  db.prepare('UPDATE worker_capacity SET reserved_order=?').run('different-order');
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  db.prepare('UPDATE worker_capacity SET reserved_order=?').run(orderId);
  db.prepare('UPDATE worker_offer_heartbeat SET owner=?').run(Buffer.alloc(32, 0x4b));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  db.prepare('UPDATE worker_offer_heartbeat SET owner=?').run(worker);
  db.prepare('UPDATE admissions SET request_json=?').run(JSON.stringify({ ...request, documents: [{ id: 'one', text: 'Changed' }] }));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  db.prepare('UPDATE admissions SET request_json=?').run(rawRequest);
  await writeFile(path('evidence'), JSON.stringify({ ...evidence, challengeSha256: '22'.repeat(32) }));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  await writeFile(path('evidence'), JSON.stringify(evidence));
  const settled = await settle();
  assert.equal(settled.status, 200);
  const originalReceipt = await settled.json();
  assert.equal(originalReceipt.success, true);
  await writeFile(path('gate'), JSON.stringify({ ...gate, allowNewCheckout: false }));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  assert.ok(authorize(orderId, 'verify', fingerprint));
  assert.equal(authorize(orderId, 'replay', fingerprint)?.claimedTransactionId, f.transactionId);
  assert.deepEqual(await (await settle()).json(), originalReceipt);
  db.exec('UPDATE context_checks SET fresh_until=0');
  db.prepare('UPDATE admissions SET snapshot_json=?').run(JSON.stringify({ ...snapshot,
    quote: { ...snapshot.quote, deadline_unix_s: now - 1 } }));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  assert.equal(authorize(orderId, 'replay', fingerprint)?.claimedTransactionId, f.transactionId);
  assert.deepEqual(await (await settle()).json(), originalReceipt);
  assert.equal(submissions, 1);
  assert.equal(authorize(orderId, 'replay', '22'.repeat(32)), null);
  db.exec("UPDATE payment_attempts SET status='settled'");
  assert.equal(authorize(orderId, 'replay', fingerprint)?.checkoutSettled, true);
});

test('checkout preserves the pending reservation for every inconclusive private response', async t => {
  const f = await fixture();
  for (const status of [200, 409, 403, 503]) {
    await t.test(String(status), async () => {
      const checkout = new DatabaseSync(':memory:');
      try {
        const sdk = officialHederaSdk(sponsor, signer(f));
        const endpoint = transport(origin => createPrivateHederaServer({ origin, token, feePayer: sponsor, recipient, sdk,
          authorize: () => ({ resource, requirements }), resolveKey: f.resolveKey }));
        const finalize = async (req: Request) => {
          if (new URL(req.url).pathname === '/verify') return endpoint.send(req);
          assert.equal(req.headers.get('Payment-Signature'), f.proof);
          assert.equal(await req.text(), JSON.stringify(f.payloadBody));
          const row = checkout.prepare('SELECT transaction_id,status FROM payment_attempts WHERE order_id=?').get(orderId);
          assert.equal(row?.transaction_id, f.transactionId);
          assert.equal(row?.status, 'pending_reconciliation');
          return Response.json({ success: false, network: NETWORK, transaction: f.transactionId, errorReason: 'settlement_pending' }, { status });
        };
        const adapter = createPrivateHederaFacilitator({ origin: endpoint.origin, token, feePayer: sponsor }, f.resolveKey, finalize);
        const pay = createPaymentEndpoint({ orderId, resourceUrl: resource, recipient, feePayer: sponsor, asset: ASSET,
          amountAtomic: requirements.amount }, adapter, checkout);
        const request = () => new Request(resource, { method: 'POST', headers: { 'Payment-Signature': f.proof } });
        const result = await pay(request());
        assert.equal(result.status, 202);
        assert.equal((await result.json()).transaction_id, f.transactionId);
        assert.equal((await pay(request())).status, 202);
      } finally { checkout.close(); }
    });
  }
});

test('checkout consumes the private facilitator as a regular provider and replays its receipt', async t => {
  const f = await fixture();
  const checkout = new DatabaseSync(':memory:');
  const internal = new DatabaseSync(':memory:');
  t.after(() => { checkout.close(); internal.close(); });
  let submissions = 0;
  const sdk = officialHederaSdk(sponsor, signer(f), async (_bytes, _payer, _network, beginSubmission) => {
    beginSubmission();
    submissions++;
    return { transactionId: f.sdkTransactionId };
  });
  const authorize: OrderAuthority = (id, operation, fingerprint) => {
    if (id !== orderId) return null;
    if (operation === 'verify') return { resource, requirements };
    const attempt = checkout.prepare('SELECT * FROM payment_attempts WHERE order_id=?').get(id);
    if (attempt?.fingerprint !== fingerprint || attempt.transaction_id !== f.transactionId ||
        (operation !== 'replay' && attempt.status !== 'pending_reconciliation')) return null;
    return { resource, requirements, claimedTransactionId: f.transactionId, approvedPayer: buyer, canSubmit: true };
  };
  const endpoint = transport(origin => createPrivateHederaServer({ origin, token, feePayer: sponsor, recipient, sdk,
    authorize, resolveKey: f.resolveKey, settlementLedger: internal }));
  const adapter = createPrivateHederaFacilitator({ origin: endpoint.origin, token, feePayer: sponsor }, f.resolveKey, endpoint.send);
  const pay = createPaymentEndpoint({ orderId, resourceUrl: resource, recipient, feePayer: sponsor, asset: ASSET,
    amountAtomic: requirements.amount }, adapter, checkout);
  const request = () => new Request(resource, { method: 'POST', headers: { 'Payment-Signature': f.proof } });
  const first = await pay(request());
  const retry = await pay(request());
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.deepEqual(await first.json(), await retry.json());
  assert.equal(submissions, 1);

  // The actual outer reserved-payment entry point reads before gating. Neither
  // fresh approval nor an unexpired admission is needed for either receipt.
  checkout.exec(`CREATE TABLE admissions(order_id TEXT, snapshot_json TEXT);
    INSERT INTO admissions VALUES ('${orderId}', '{"quote":{"deadline_unix_s":1}}')`);
  const outer = createReservedPaymentEndpoint({ orderId, resourceUrl: resource, recipient, feePayer: sponsor,
    expectedProfileSha256: '11'.repeat(32) }, null, checkout, async () => { throw Error('Replay must precede the gate'); });
  const afterGateOff = await outer(request());
  assert.equal(afterGateOff.status, 200);
  assert.equal((await afterGateOff.json()).transaction_id, f.transactionId);
  checkout.exec("UPDATE payment_attempts SET status='pending_reconciliation'");
  const pending = await outer(request());
  assert.equal(pending.status, 202);
  assert.equal((await pending.json()).transaction_id, f.transactionId);
  assert.equal(submissions, 1);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PrivateKey } from '@hiero-ledger/sdk';
import { createMainnetAccountKeyResolver } from '../account-key.ts';
import { createPaymentEndpoint, signedPayment, type Requirements } from '../adapter.ts';
import { prepareBuyerPaymentDraft } from '../buyer-draft.ts';
import { createPrivateHederaFacilitator } from '../hosted-facilitator.ts';
import { providerReadiness } from '../provider-readiness.ts';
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

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function loopback(t: TestContext, build: (origin: string) => Server) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  await close(probe);
  const origin = 'http://127.0.0.1:' + port;
  const server = build(origin).listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => close(server));
  return origin;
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
  const resolveKey = createMainnetAccountKeyResolver(async req => {
    assert.equal(new URL(req.url).pathname, '/api/v1/accounts/' + buyer);
    return Response.json({ account: buyer, deleted: false, key: { _type: 'ECDSA_SECP256K1', key: key.publicKey.toStringRaw() } });
  });
  return { proof, transaction, payment, payloadBody, transactionId, resolveKey };
}

function post(origin: string, operation: string, proof: string, body: unknown, authorization = token) {
  return fetch(origin + '/' + operation, { method: 'POST', headers: { Authorization: 'Bearer ' + authorization,
    'Content-Type': 'application/json', 'Payment-Signature': proof }, body: JSON.stringify(body), redirect: 'error' });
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

test('verify-only handles native HBAR and refuses unbound proofs, wrong terms and signing', async t => {
  const f = await fixture();
  let verifications = 0;
  const sdk = officialHederaSdk(sponsor, signer(f, () => { verifications++; }));
  const authorize: OrderAuthority = id => id === orderId ? { resource, requirements } : null;
  const origin = await loopback(t, origin => createPrivateHederaServer({ origin, token, sdk, feePayer: sponsor, recipient,
    authorize, resolveKey: f.resolveKey }));
  const config = { origin, token, feePayer: sponsor };
  const local = createPrivateHederaFacilitator(config, f.resolveKey, fetch);
  assert.equal((await fetch(origin + '/supported')).status, 401);
  const discovery = await providerReadiness({ provider: 'self-hosted-hedera', expectedFeePayer: sponsor,
    privateFacilitator: config, maxAttempts: 1 });
  assert.equal(discovery.state, 'advertised');
  assert.equal(discovery.advertised_fee_payer, sponsor);
  assert.equal(await local.verifyOnly({ ...f.payment }, requirements), null); // original header binding required
  assert.equal((await post(origin, 'verify', f.proof, f.payloadBody, '0'.repeat(64))).status, 401);
  assert.equal((await post(origin, 'settle', f.proof, f.payloadBody)).status, 503);
  for (const changed of [{ network: 'hedera:testnet' }, { asset: '0.0.456858' }, { payTo: '0.0.6666' },
    { extra: { ...requirements.extra, orderId: 'other-order' } }, { extra: { ...requirements.extra, feePayer: '0.0.6666' } }]) {
    assert.equal((await post(origin, 'verify', f.proof, { ...f.payloadBody,
      paymentRequirements: { ...requirements, ...changed } })).status, 403);
  }
  assert.equal((await post(origin, 'verify', f.proof, { ...f.payloadBody,
    paymentPayload: { ...f.payment, resource: { url: 'https://wrong.invalid' } } })).status, 403);
  assert.equal(verifications, 0);
  assert.deepEqual(await local.verifyOnly(f.payment, requirements), { isValid: true, payer: buyer });
  assert.equal(verifications, 1);
  await assert.rejects(() => local.settle(f.payment, requirements));
});

test('uses one fixture submission under concurrent calls and restarts; revoked claims stay pending', async t => {
  const f = await fixture();
  const dir = await mkdtemp(join(tmpdir(), 'nogra-hbar-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let submissions = 0;
  let verifications = 0;
  let revoked = false;
  const sdk = officialHederaSdk(sponsor, signer(f), async (bytes, payer, network) => {
    assert.deepEqual([bytes, payer, network], [f.transaction, sponsor, NETWORK]);
    submissions++;
    await new Promise(resolve => setTimeout(resolve, 25));
    return { transactionId: f.transactionId };
  });
  const authority: OrderAuthority = (id, operation) => id !== orderId || (operation === 'settle' && revoked) ? null : {
    resource, requirements, ...(operation === 'settle' && { claimedTransactionId: f.transactionId, approvedPayer: buyer, canSubmit: true }),
  };
  const ledger = new DatabaseSync(join(dir, 'settlement.sqlite3'));
  t.after(() => ledger.close());
  const serverConfig = { token, sdk, feePayer: sponsor, recipient, authorize: authority, resolveKey: f.resolveKey };
  const origin = await loopback(t, origin => createPrivateHederaServer({ ...serverConfig, origin, settlementLedger: ledger }));
  revoked = true;
  assert.equal((await post(origin, 'settle', f.proof, f.payloadBody)).status, 403);
  assert.equal(submissions, 0);
  revoked = false;
  const outcomes = await Promise.all([post(origin, 'settle', f.proof, f.payloadBody), post(origin, 'settle', f.proof, f.payloadBody)]);
  const results = await Promise.all(outcomes.map(result => result.json()));
  assert.ok(results.some(result => result.success === true && result.transaction === f.transactionId));
  assert.equal(submissions, 1);
  const newLedger = new DatabaseSync(join(dir, 'settlement.sqlite3'));
  t.after(() => newLedger.close());
  const restarted = await loopback(t, origin => createPrivateHederaServer({ ...serverConfig, origin, settlementLedger: newLedger }));
  assert.equal((await (await post(restarted, 'settle', f.proof, f.payloadBody)).json()).transaction, f.transactionId);
  const conflicting = Buffer.from(JSON.stringify(f.payment)).toString('base64');
  assert.equal((await post(restarted, 'settle', conflicting, f.payloadBody)).status, 409);
  assert.equal(submissions, 1);

  const unstableLedger = new DatabaseSync(':memory:');
  t.after(() => unstableLedger.close());
  verifications = 0;
  const unstable = officialHederaSdk(sponsor, signer(f, () => { if (++verifications === 2) revoked = true; }), async () => {
    throw new Error('Fixture must not submit after approval changes');
  });
  const changed = await loopback(t, origin => createPrivateHederaServer({ ...serverConfig, sdk: unstable, origin, settlementLedger: unstableLedger }));
  assert.equal((await (await post(changed, 'settle', f.proof, f.payloadBody)).json()).errorReason, 'settlement_pending');
  assert.equal(revoked, true);
  revoked = false;
  assert.equal((await (await post(changed, 'settle', f.proof, f.payloadBody)).json()).errorReason, 'settlement_pending');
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
    CREATE TABLE context_checks(order_id TEXT, fresh_until INTEGER, lease_until INTEGER, deadline_s INTEGER);
    CREATE TABLE worker_capacity(slot INTEGER, reserved_order TEXT, reserved_until_s INTEGER, available_until_s INTEGER);
    CREATE TABLE deliveries(order_id TEXT, state TEXT);
    CREATE TABLE checkout_bindings(order_id TEXT, profile_sha TEXT);
    CREATE TABLE payment_orders(order_id TEXT, quote TEXT);
    CREATE TABLE payment_attempts(order_id TEXT, fingerprint TEXT, transaction_id TEXT, status TEXT);`);
  db.prepare('INSERT INTO admissions VALUES (?,?,?)').run(orderId, JSON.stringify(request), JSON.stringify(snapshot));
  db.prepare('INSERT INTO context_checks VALUES (?,?,?,?)').run(orderId, now + 60, now + 60, expiresAtUnixS);
  db.prepare('INSERT INTO worker_capacity VALUES (1,?,?,?)').run(orderId, expiresAtUnixS, expiresAtUnixS);
  db.prepare('INSERT INTO checkout_bindings VALUES (?,?)').run(orderId, profile);
  db.prepare('INSERT INTO payment_orders VALUES (?,?)').run(orderId, quote);
  const authorize = checkoutOrderAuthority(db, path('gate'), checkout);
  assert.ok(authorize(orderId, 'verify', fingerprint));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  db.prepare("INSERT INTO payment_attempts VALUES (?,?,?,'pending_reconciliation')").run(orderId, fingerprint, f.transactionId);
  const ready = authorize(orderId, 'settle', fingerprint);
  assert.equal(ready?.claimedTransactionId, f.transactionId);
  assert.equal(ready?.approvedPayer, buyer);
  assert.equal(ready?.canSubmit, true);
  assert.equal(authorize(orderId, 'settle', '22'.repeat(32)), null);
  await writeFile(path('evidence'), JSON.stringify({ ...evidence, challengeSha256: '22'.repeat(32) }));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  await writeFile(path('evidence'), JSON.stringify(evidence));
  await writeFile(path('gate'), JSON.stringify({ ...gate, allowNewCheckout: false }));
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
  assert.ok(authorize(orderId, 'verify', fingerprint));
  await writeFile(path('gate'), JSON.stringify(gate));
  db.exec('UPDATE context_checks SET fresh_until=0');
  assert.equal(authorize(orderId, 'settle', fingerprint), null);
});

test('checkout consumes the private facilitator as a regular provider and replays its receipt', async t => {
  const f = await fixture();
  const checkout = new DatabaseSync(':memory:');
  const internal = new DatabaseSync(':memory:');
  t.after(() => { checkout.close(); internal.close(); });
  let submissions = 0;
  const sdk = officialHederaSdk(sponsor, signer(f), async () => {
    submissions++;
    return { transactionId: f.transactionId };
  });
  const authorize: OrderAuthority = (id, operation, fingerprint) => {
    if (id !== orderId) return null;
    if (operation === 'verify') return { resource, requirements };
    const attempt = checkout.prepare('SELECT * FROM payment_attempts WHERE order_id=?').get(id);
    if (attempt?.fingerprint !== fingerprint || attempt.transaction_id !== f.transactionId ||
        attempt.status !== 'pending_reconciliation') return null;
    return { resource, requirements, claimedTransactionId: f.transactionId, approvedPayer: buyer, canSubmit: true };
  };
  const origin = await loopback(t, origin => createPrivateHederaServer({ origin, token, feePayer: sponsor, recipient, sdk,
    authorize, resolveKey: f.resolveKey, settlementLedger: internal }));
  const adapter = createPrivateHederaFacilitator({ origin, token, feePayer: sponsor }, f.resolveKey, fetch);
  const pay = createPaymentEndpoint({ orderId, resourceUrl: resource, recipient, feePayer: sponsor, asset: ASSET,
    amountAtomic: requirements.amount }, adapter, checkout);
  const request = () => new Request(resource, { method: 'POST', headers: { 'Payment-Signature': f.proof } });
  const first = await pay(request());
  const retry = await pay(request());
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.deepEqual(await first.json(), await retry.json());
  assert.equal(submissions, 1);
});

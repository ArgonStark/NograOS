import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import test from 'node:test';
import { catalogPath, prepareSellerSubmission, submissionPath } from './seller-manifest.mjs';
import { createSellerRegistryServer, sellerRegistryHandler } from './seller-registry.mjs';

const origin = 'https://registry.example';
const manifest = {
  version: 1, service_id: 'signed-report', revision: 1, name: 'JSON report',
  description: 'Normalizes prepared source data.', capability: 'data', protocol: 'a2a:1.0',
  endpoint: 'https://seller.example/a2a/v1', input_media_type: 'application/json', output_media_type: 'application/json',
  billing: {network: 'hedera:testnet', asset: '0.0.0', price_atomic: '100000', recipient: '0.0.17'},
};
const post = (handler, proof, root = origin) => handler(new Request(root + submissionPath,
  {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(proof)}));

test('seller proofs are origin-bound, tamper resistant, immutable per revision, and separately namespaced', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const handle = sellerRegistryHandler(db, origin);
  assert.throws(() => sellerRegistryHandler(db, 'https://other.example'), /another registry/);
  const a = generateKeyPairSync('ed25519').privateKey;
  const b = generateKeyPairSync('ed25519').privateKey;
  const proof = prepareSellerSubmission(origin, manifest, a);
  const first = await post(handle, proof);
  assert.equal(first.status, 201);
  const receipt = await first.json();
  assert.equal(receipt.review_status, 'pending_review');
  assert.equal(receipt.purchase_enabled, false);
  assert.equal(receipt.billing.recipient_verified, false);
  const repeat = await post(handle, proof);
  assert.equal(repeat.status, 200);
  assert.deepEqual(await repeat.json(), receipt);
  const foreign = prepareSellerSubmission('https://another.example', manifest, a);
  assert.equal((await post(handle, foreign)).status, 400);
  const forgery = {...proof, signature: prepareSellerSubmission(origin, manifest, b).signature};
  assert.equal((await post(handle, forgery)).status, 400);
  const changed = prepareSellerSubmission(origin, {...manifest, name: 'Changed listing'}, a);
  assert.equal((await post(handle, changed)).status, 409);
  const skipped = prepareSellerSubmission(origin, {...manifest, revision: 3}, a);
  assert.equal((await post(handle, skipped)).status, 409);
  const revision = await post(handle, prepareSellerSubmission(origin, {...manifest, revision: 2}, a));
  assert.equal(revision.status, 201);
  const other = await post(handle, prepareSellerSubmission(origin, manifest, b));
  assert.equal(other.status, 201);
  assert.notEqual((await other.json()).seller_id, receipt.seller_id);
  const catalog = await handle(new Request(origin + catalogPath));
  assert.equal(catalog.headers.get('cache-control'), 'public, max-age=15, stale-while-revalidate=30');
  const data = await catalog.json();
  assert.deepEqual(data.listings.map(listing => listing.revision).sort(), [1, 2]);
  assert.equal(data.next_after, null);
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, /seller\.example|0\.0\.17|public_key|signature|status_url/);
  assert.equal(data.listings[0].billing.network, 'hedera:testnet');
  assert.equal((await handle(new Request(origin + catalogPath + '?after=bad'))).status, 400);
});

test('rejects invalid capabilities, currencies, userinfo, noncanonical numbers and arbitrary fields', () => {
  const key = generateKeyPairSync('ed25519').privateKey;
  for (const changes of [
    {command: 'forbidden'}, {endpoint: 'https://user:pw@seller.example/'}, {endpoint: 'https://seller.example/?key=x'},
    {protocol: 'arbitrary-code'}, {billing: {...manifest.billing, network: 'testnet'}},
    {billing: {...manifest.billing, price_atomic: '0100'}}, {billing: {...manifest.billing, recipient: '0.0.0'}},
  ]) assert.throws(() => prepareSellerSubmission(origin, {...manifest, ...changes}, key));
});

test('catalog limits public scans independently of signed submissions', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 10000;
  const handle = sellerRegistryHandler(db, origin, () => now);
  const list = () => handle(new Request(origin + catalogPath));
  for (let i = 0; i < 30; i++) assert.equal((await list()).status, 200);
  const limited = await list();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '1');
  now += 1000;
  assert.equal((await list()).status, 200);
});

test('public pages are bounded and the cursor continues after the last visible submission', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const handle = sellerRegistryHandler(db, origin);
  for (let i = 0; i < 51; i++) {
    const key = generateKeyPairSync('ed25519').privateKey;
    assert.equal((await post(handle, prepareSellerSubmission(origin, manifest, key))).status, 201);
  }
  const first = await (await handle(new Request(origin + catalogPath))).json();
  assert.equal(first.listings.length, 50);
  assert.equal(first.next_after, first.listings[49].submission_id);
  const second = await (await handle(new Request(origin + catalogPath + '?after=' + first.next_after))).json();
  assert.equal(second.listings.length, 1);
  assert.ok(second.listings[0].submission_id > first.next_after);
  assert.equal(second.next_after, null);
});

test('CLI drafts privately, submits over loopback, and resumes the same durable listing after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nogra-seller-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const root = 'http://127.0.0.1:' + port;
  const dbPath = join(dir, 'registry.sqlite');
  const manifestPath = join(dir, 'manifest.json');
  const keyPath = join(dir, 'seller.pem');
  const draftPath = join(dir, 'draft.json');
  writeFileSync(manifestPath, JSON.stringify(manifest), {mode: 0o600});
  writeFileSync(keyPath, generateKeyPairSync('ed25519').privateKey.export({format: 'pem', type: 'pkcs8'}), {mode: 0o600});
  const exec = promisify(execFile);
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [
    fileURLToPath(new URL('./seller-registry-cli.mjs', import.meta.url)), ...args,
  ], {timeout: 11000})).stdout);
  const draft = await cli('prepare', root, manifestPath, keyPath, draftPath);
  assert.equal(draft.status, 'draft');
  assert.doesNotMatch(readFileSync(draftPath, 'utf8'), /PRIVATE KEY/);
  async function withServer(run) {
    const db = new DatabaseSync(dbPath);
    const server = createSellerRegistryServer({origin: root}, sellerRegistryHandler(db, root));
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    try { return await run(); }
    finally {
      await new Promise(resolve => server.close(resolve));
      db.close();
    }
  }
  const first = await withServer(() => cli('submit', root, draftPath));
  assert.equal(first.submission_id, draft.submission_id);
  await withServer(async () => {
    assert.deepEqual(await cli('submit', root, draftPath), first);
    assert.deepEqual(await cli('status', root, first.submission_id), first);
    const view = await (await fetch(root + catalogPath)).json();
    assert.equal(view.listings.length, 1);
    assert.equal(view.listings[0].purchase_enabled, false);
  });
  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM seller_submissions').get().count, 1);
  db.close();
});

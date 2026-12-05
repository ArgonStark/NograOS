import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buyerGateway, buyerLedger } from './buyer-gateway.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test('credentials and document body go only to their designated local operations', async t => {
  const reader = randomBytes(32).toString('hex');
  const operator = randomBytes(32).toString('hex');
  const record = [];
  const intakePort = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    record.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (req.method === 'HEAD') { res.writeHead(204); return res.end(); }
    res.writeHead(200, { link: '</api/orders/example/result>; rel="result"', 'set-cookie': 'private=fixture' });
    res.end(JSON.stringify({ order_id: 'example', status: 'quoted' }));
  }));
  const checkoutPort = await listen(t, createServer((req, res) => {
    record.push({method: req.method, headers: req.headers});
    res.writeHead(200, {'payment-response': 'fixture', 'set-cookie': 'private=fixture'});
    res.end('{}');
  }));
  const ledger = buyerLedger(':memory:', 2);
  t.after(() => ledger.close());
  const port = await listen(t, buyerGateway({host: 'nograos.com', token: operator, intakePort, checkoutPort, ledger, checkout: 'enabled'}));
  const headers = { host: 'nograos.com', authorization: `Bearer ${reader}`, 'content-type': 'application/json',
    cookie: 'private=buyer', 'nogra-result-token': 'ignore-client-override', 'payment-signature': 'YQ==' };
  // Use native HTTP because fetch intentionally manages the Host header itself.
  async function send(path, body) {
    return new Promise((resolve, reject) => {
      const req = request({hostname: '127.0.0.1', port, path, method: 'POST', headers: {...headers, 'content-length': Buffer.byteLength(body)}}, res => {
        res.resume(); res.on('end', () => resolve(res));
      });
      req.on('error', reject); req.end(body);
    });
  }
  const body = JSON.stringify({order_id: 'example', documents: [{id: 'notice', text: 'private fixture'}]});
  const quote = await send('/api/quotes', body);
  const paid = await send('/api/orders/example/payment', '');
  assert.equal(quote.statusCode, 200);
  assert.equal(paid.statusCode, 200);
  assert.equal(quote.headers['set-cookie'], undefined);
  assert.equal(paid.headers['set-cookie'], undefined);
  assert.equal(paid.headers['payment-response'], 'fixture');
  assert.equal(record.length, 3);
  assert.equal(record[0].body, body);
  assert.equal(record[0].headers.authorization, `Bearer ${operator}`);
  assert.equal(record[0].headers['nogra-result-token'], reader);
  assert.equal(record[0].headers['payment-signature'], undefined);
  assert.equal(record[1].method, 'HEAD');
  assert.equal(record[1].body, '');
  assert.equal(record[1].headers.authorization, `Bearer ${reader}`);
  assert.equal(record[2].headers.host, 'nograos.com');
  assert.equal(record[2].headers['payment-signature'], 'YQ==');
  assert.equal(record[2].headers.authorization, undefined);
  assert.equal(record[2].headers['nogra-result-token'], undefined);
  assert.ok(record.every(r => !r.headers.cookie));
});

const HOST = 'buyer.example';
const TOKEN = 'testOperatorCredentialForBuyerGateway';
const BUYER = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

test('exposes an opt-in inference observation with no buyer binding or upstream buyer data', async t => {
  const calls = [];
  let expires = Math.floor(Date.now() / 1000) + 10;
  const inferenceIntakePort = await listen(t, createServer((req, res) => {
    calls.push({ path: req.url, headers: req.headers });
    res.setHeader('Set-Cookie', 'private=fixture');
    res.end(JSON.stringify({ state: 'recent', valid_until_unix_s: expires, order_id: 'private' }));
  }));
  const ledger = buyerLedger(':memory:', 1);
  t.after(() => ledger.close());
  const gatewaySettings = { host: HOST, token: TOKEN, ledger, inferenceIntakePort };
  const off = await listen(t, buyerGateway(gatewaySettings));
  const dedicated = 'd'.repeat(64);
  const on = await listen(t, buyerGateway({ ...gatewaySettings, inferenceAvailability: true,
    inferenceIntakeToken: dedicated }));
  assert.throws(() => buyerGateway({ ...gatewaySettings, inferenceIntakePort: undefined, inferenceAvailability: true }),
    /requires a dedicated inference intake/);
  const path = '/api/inference/availability';
  const send = (port, url = path, method = 'GET', headers = {}, body) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: url, method, headers: { host: HOST, ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal((await send(off)).status, 404);
  assert.equal((await send(on, '/api/internal/inference/availability')).status, 404);
  assert.equal((await send(on, path + '?prompt=fixture')).status, 404);
  assert.equal((await send(on, path, 'POST')).status, 405);
  assert.equal((await send(on, path, 'GET', { 'content-length': '1' }, 'X')).status, 413);
  assert.equal(calls.length, 0);

  const recent = await send(on, path, 'GET', { cookie: 'private=buyer' });
  assert.equal(recent.status, 200);
  assert.equal(recent.headers['cache-control'], 'no-store');
  assert.equal(recent.headers['set-cookie'], undefined);
  assert.deepEqual(JSON.parse(recent.body), { version: 1, service_id: 'text-inference', model: 'nogra-local',
    mode: 'quote-only', purchase_enabled: false, worker: { state: 'recent', valid_until_unix_s: expires } });
  assert.equal(calls[0].path, '/api/internal/inference/availability');
  assert.equal(calls[0].headers.authorization, `Bearer ${dedicated}`);
  assert.equal(calls[0].headers.cookie, undefined);
  for (const invalid of [-1, 100000]) {
    expires = Math.floor(Date.now() / 1000) + invalid;
    const denied = await send(on);
    assert.deepEqual(JSON.parse(denied.body).worker, { state: 'unavailable' });
  }
});

function quoteOrder(id, inference = false) {
  return inference ? { order_id: id, service_id: 'text-inference', version: 2 } : { order_id: id, version: 1 };
}

async function fixtureIntake(t, name, { initial = [], hold, beforeQuote, operator = TOKEN } = {}) {
  const bindings = new Map(initial.map(order => [order.order_id, { order, reader: BUYER }]));
  const calls = [];
  const port = await listen(t, createServer(async (req, res) => {
    calls.push([req.method, req.url]);
    if (req.method === 'POST' && req.url === '/api/quotes') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const order = JSON.parse(Buffer.concat(chunks));
      const id = order.order_id;
      const reader = req.headers['nogra-result-token'];
      if (req.headers.authorization !== `Bearer ${operator}`) return res.writeHead(401).end();
      if (hold) await hold(order);
      const rejected = beforeQuote?.(order);
      if (rejected) return res.writeHead(rejected).end();
      const row = bindings.get(id);
      if (row && (row.reader !== reader || JSON.stringify(row.order) !== JSON.stringify(order))) {
        return res.writeHead(409).end();
      }
      bindings.set(id, { order, reader });
      return res.writeHead(200, { link: `</api/orders/${id}/result>; rel="result"` })
        .end(JSON.stringify({ ...order, status: 'quoted', intake: name }));
    }
    const [, id] = /^\/api\/orders\/([^/]+)\/(?:result|result-binding)$/.exec(req.url) ?? [];
    const row = bindings.get(id);
    if (!row || req.headers.authorization !== `Bearer ${row.reader}`) return res.writeHead(404).end();
    if (req.method === 'HEAD') {
      const headers = row.order.service_id ? { 'nogra-order-service': row.order.service_id } : {};
      return res.writeHead(204, headers).end();
    }
    res.end(JSON.stringify({ order_id: id, intake: name }));
  }));
  return { port, calls };
}

test('picks the dedicated operator credential for new and replayed inference quotes only', async t => {
  const dedicated = 'd'.repeat(64);
  const primary = await fixtureIntake(t, 'primary');
  const inference = await fixtureIntake(t, 'inference', { operator: dedicated });
  const ledger = buyerLedger(':memory:', 4);
  t.after(() => ledger.close());
  const settings = { inferenceIntakePort: inference.port, inferenceIntakeToken: dedicated };
  assert.throws(() => buyerGateway({ host: HOST, token: TOKEN, ledger, inferenceIntakeToken: dedicated }), /separate token and port/);
  assert.throws(() => buyerGateway({ host: HOST, token: TOKEN, ledger, ...settings, inferenceIntakeToken: TOKEN }), /separate token and port/);
  const call = buyer(t, ledger, primary.port, 18768, settings);
  const original = quoteOrder('inference-dedicated', true);
  assert.equal((await call('quote', { order: quoteOrder('primary-dedicated') })).data.intake, 'primary');
  assert.equal((await call('quote', { order: original, key: dedicated })).status, 401);
  assert.equal((await call('quote', { order: original })).data.intake, 'inference');
  const restarted = buyer(t, ledger, primary.port, 18768, settings);
  assert.equal((await restarted('quote', { order: original })).data.intake, 'inference');
  assert.equal((await restarted('result', { id: original.order_id, key: OTHER })).status, 404);
  assert.equal((await restarted('result', { id: original.order_id })).data.intake, 'inference');
});

function buyer(t, ledger, intakePort, checkoutPort, options = {}) {
  const server = buyerGateway({ host: HOST, token: TOKEN, ledger, intakePort, checkoutPort,
    checkout: 'enabled', ...options });
  const port = listen(t, server);
  return async (kind, { order, id, key = BUYER, peer = '192.0.2.1', signature } = {}) => {
    const body = order ? JSON.stringify(order) : '';
    const headers = { host: HOST, authorization: `Bearer ${key}`, 'x-nogra-peer': peer,
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
    if (signature !== undefined) headers['payment-signature'] = signature;
    const path = kind === 'quote' ? '/api/quotes' : `/api/orders/${id}/${kind}`;
    const gatewayPort = await port;
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: gatewayPort, path,
        method: kind === 'result' ? 'GET' : 'POST', headers, agent: false }, async res => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          const raw = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : null });
        } catch (error) { reject(error); }
      });
      req.on('error', reject);
      req.end(body);
    });
  };
}

function ledgerPath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'buyer-lanes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'buyers.sqlite3');
}

test('migrates existing buyers in place and pins both v2 lanes across gateway restarts', async t => {
  const old = quoteOrder('old');
  const oldTyped = quoteOrder('old-typed', true);
  const sharedTyped = quoteOrder('shared-typed', true);
  const splitTyped = quoteOrder('split-typed', true);
  const primary = await fixtureIntake(t, 'primary', { initial: [old, oldTyped] });
  const split = await fixtureIntake(t, 'split');
  const payments = [];
  const checkout = await listen(t, createServer((req, res) => {
    payments.push(req.url);
    res.writeHead(402).end('{}');
  }));
  const file = ledgerPath(t);
  const beforeMigration = new DatabaseSync(file);
  beforeMigration.exec('CREATE TABLE buyers (id TEXT PRIMARY KEY, digest BLOB NOT NULL, approved INTEGER NOT NULL DEFAULT 0)');
  const digest = createHash('sha256').update(Buffer.from(BUYER, 'hex')).digest();
  for (const order of [old, oldTyped]) {
    beforeMigration.prepare('INSERT INTO buyers VALUES (?,?,1)').run(order.order_id, digest);
  }
  beforeMigration.close();

  await t.test('without opt-in a v2 quote can use only the existing intake', async t => {
    const ledger = buyerLedger(file, 8);
    t.after(() => ledger.close());
    const send = buyer(t, ledger, primary.port, checkout);
    assert.equal((await send('quote', { order: sharedTyped })).data.intake, 'primary');
    assert.equal(split.calls.length, 0);
  });

  await t.test('opt-in routes new v2 orders, preserving existing type and bearer bindings', async t => {
    const ledger = buyerLedger(file, 8);
    t.after(() => ledger.close());
    const send = buyer(t, ledger, primary.port, checkout, { inferenceIntakePort: split.port });
    assert.equal((await send('quote', { order: oldTyped })).data.intake, 'primary');
    assert.equal((await send('quote', { order: quoteOrder(old.order_id, true) })).status, 409);
    assert.equal((await send('quote', { order: sharedTyped })).data.intake, 'primary');
    assert.equal((await send('quote', { order: splitTyped, peer: '192.0.2.2' })).data.intake, 'split');
    assert.equal((await send('result', { id: old.order_id })).data.intake, 'primary');
    assert.equal((await send('payment', { id: old.order_id })).status, 402);
    assert.equal((await send('payment', { id: oldTyped.order_id })).status, 503);
    for (const order of [sharedTyped, splitTyped]) {
      assert.deepEqual(await send('payment', { id: order.order_id, signature: 'YQ==' }),
        { status: 503, data: { error: 'payments_disabled' } });
    }
    assert.deepEqual(split.calls, [['POST', '/api/quotes']]);
    assert.deepEqual(payments, ['/api/orders/old/payment']);
  });

  await t.test('restart and removal of the port preserve ownership without falling back', async t => {
    const ledger = buyerLedger(file, 8);
    t.after(() => ledger.close());
    const send = buyer(t, ledger, primary.port, checkout);
    const primaryCount = primary.calls.length;
    assert.equal((await send('quote', { order: splitTyped })).status, 503);
    assert.equal((await send('result', { id: splitTyped.order_id })).status, 503);
    assert.equal((await send('result', { id: splitTyped.order_id, key: OTHER })).status, 404);
    assert.equal(primary.calls.length, primaryCount);
    assert.equal((await send('result', { id: old.order_id })).data.intake, 'primary');
    assert.equal((await send('result', { id: sharedTyped.order_id })).data.intake, 'primary');
  });

  await t.test('restoring the port recovers authorized split results and quote retries', async t => {
    const ledger = buyerLedger(file, 8);
    t.after(() => ledger.close());
    const send = buyer(t, ledger, primary.port, checkout, { inferenceIntakePort: split.port });
    assert.equal((await send('result', { id: splitTyped.order_id, key: OTHER })).status, 404);
    assert.equal(split.calls.length, 1);
    assert.equal((await send('result', { id: splitTyped.order_id })).data.intake, 'split');
    assert.equal((await send('quote', { order: splitTyped })).data.intake, 'split');
  });
});

test('serializes competing quote types and preserves cleanup for definitive rejection', async t => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const primary = await fixtureIntake(t, 'primary');
  const split = await fixtureIntake(t, 'split', {
    hold: async order => {
      if (order.order_id === 'race') { started.resolve(); await resume.promise; }
    },
    beforeQuote: order => ({ invalid: 400, uncertain: 503 })[order.order_id],
  });
  const ledger = buyerLedger(':memory:', 3);
  t.after(() => ledger.close());
  const send = buyer(t, ledger, primary.port, 18768, { inferenceIntakePort: split.port });
  const splitOrder = quoteOrder('race', true);
  const first = send('quote', { order: splitOrder });
  await Promise.race([started.promise, first.then(() => assert.fail('quote completed before split intake started'))]);
  const otherType = send('quote', { order: quoteOrder('race'), peer: '192.0.2.2' });
  const otherBuyer = send('quote', { order: splitOrder, key: OTHER, peer: '192.0.2.3' });
  try {
    assert.equal((await send('result', { id: 'race', key: OTHER })).status, 404);
  } finally { resume.resolve(); }
  assert.deepEqual((await Promise.all([first, otherType, otherBuyer])).map(r => r.status), [200, 409, 409]);
  assert.equal(primary.calls.length, 0);
  assert.equal(split.calls.length, 1);
  assert.equal((await send('quote', { order: quoteOrder('invalid', true) })).status, 400);
  assert.equal((await send('quote', { order: quoteOrder('invalid') })).data.intake, 'primary');
  assert.equal((await send('quote', { order: quoteOrder('uncertain', true), peer: '192.0.2.2' })).status, 503);
  assert.equal((await send('quote', { order: quoteOrder('uncertain'), peer: '192.0.2.2' })).status, 409);
  assert.equal((await send('payment', { id: 'uncertain' })).status, 503);
});

test('rejects invalid or reused inference intake ports', () => {
  for (const inferenceIntakePort of [null, 0, '18770', 18767, 18768, 18769, 65536]) {
    assert.throws(() => buyerGateway({ host: HOST, token: TOKEN, inferenceIntakePort }), /Invalid inference intake port/);
  }
});

test('the symlinked CLI validates split intake config on Node 24', t => {
  const file = ledgerPath(t);
  const entrypoint = join(dirname(file), 'buyer-gateway.mjs');
  symlinkSync(fileURLToPath(new URL('./buyer-gateway.mjs', import.meta.url)), entrypoint);
  const result = spawnSync(process.execPath, [entrypoint, file], { timeout: 5000, encoding: 'utf8', env: {
    NOGRA_BUYER_ORDER_LIMIT: '1', NOGRA_BUYER_HOST: HOST, NOGRA_INTAKE_TOKEN: TOKEN,
    NOGRA_BUYER_INFERENCE_INTAKE_PORT: '18768',
  } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid inference intake port/);
});

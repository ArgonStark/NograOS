import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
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
  const {request} = await import('node:http');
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

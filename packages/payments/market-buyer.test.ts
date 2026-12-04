import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('./market-buyer.ts', import.meta.url));
const price = '9007199254740993';

test('v2 buyer CLI quotes only and verifies the same order result and UTF-8 output hash', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'market-buyer-v2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'order.json');
  const session = join(dir, 'session.json');
  await writeFile(input, JSON.stringify({
    version: 2, service_id: 'text-inference', model: 'nogra-local', prompt: 'Summarize this sentence', max_output_tokens: 32,
    network: 'hedera:mainnet', asset: '0.0.0', max_amount_atomic: '10000', delivery_window_secs: 60,
  }));
  const text = 'خلاصهٔ متن';
  const hash = createHash('sha256').update(text).digest('hex');
  const calls: string[] = [];
  let buyer = '';
  let orderId = '';
  let available = false;
  let delivered = false;
  let outputHash = hash;
  const deadline = Math.floor(Date.now() / 1000) + 60;
  const server = createServer(async (req, res) => {
    calls.push(req.method + ' ' + req.url);
    res.setHeader('Nogra-Checkout-Mode', 'challenge-only');
    res.setHeader('Content-Type', 'application/json');
    const reply = (status: number, body: object) => { res.writeHead(status); res.end(JSON.stringify(body)); };
    if (req.url === '/api/quotes' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const order = JSON.parse(Buffer.concat(chunks).toString());
      buyer ||= req.headers.authorization ?? '';
      orderId ||= order.order_id;
      assert.match(buyer, /^Bearer [a-f0-9]{64}$/);
      assert.ok(buyer === req.headers.authorization, 'same capability on replay');
      assert.equal(orderId, order.order_id);
      assert.equal(order.prompt, 'Summarize this sentence');
      return reply(200, {
        version: 2, service_id: 'text-inference', model: 'nogra-local', max_output_tokens: 32,
        order_id: orderId, status: 'quoted', guard: { decision: 'approved' },
        quote: { amount_atomic: '5400', network: 'hedera:mainnet', asset: '0.0.0', deadline_unix_s: deadline },
        inference_capacity: available ? { state: 'available', valid_until_unix_s: deadline - 10 } : { state: 'unavailable' },
      });
    }
    if (buyer !== req.headers.authorization || req.url !== '/api/orders/' + orderId + '/result' ||
        req.method !== 'GET' || !delivered) return reply(404, {});
    return reply(200, { version: 2, service_id: 'text-inference', order_id: orderId, model: 'nogra-local',
      output_text: text, output_sha256: outputHash, usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  async function command(...args: string[]) {
    const output = await run(process.execPath, [cli, ...args], { timeout: 5000 }).then(
      data => ({ ...data, code: 0 }), error => ({ stdout: error.stdout, stderr: error.stderr, code: error.code }));
    assert.ok(!buyer || !(output.stdout + output.stderr).includes(buyer.slice(7)));
    return { code: output.code, data: JSON.parse(output.stdout || output.stderr) };
  }
  const first = await command('inquire', origin, input, session);
  assert.equal(first.code, 0);
  assert.equal(first.data.status, 'quoted');
  assert.equal(first.data.quote.amount_atomic, '5400');
  assert.deepEqual(first.data.inference_capacity, { state: 'unavailable' });
  available = true;
  const retry = await command('inquire', origin, input, session);
  assert.equal(retry.data.quote.order_id, first.data.quote.order_id);
  assert.equal(retry.data.inference_capacity.state, 'available');
  assert.equal((await command('result', session)).data.http_status, 404);
  delivered = true;
  const received = await command('result', session);
  assert.equal(received.data.result.output_text, text);
  assert.equal(received.data.result.output_sha256, hash);
  outputHash = '0'.repeat(64);
  assert.equal((await command('result', session)).data.error, 'invalid_result');
  assert.deepEqual(calls, ['POST /api/quotes', 'POST /api/quotes', ...Array(3).fill('GET /api/orders/' + orderId + '/result')]);
});

test('buyer CLI uses the gateway contract and keeps the capability local', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'market-buyer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const orderFile = join(dir, 'order.json');
  const stateFile = join(dir, 'session.json');
  const input = { version: 1, order_id: 'sample-replaced-by-client', network: 'hedera:mainnet', asset: '0.0.0',
    max_amount_atomic: price, delivery_window_secs: 300, question: 'When?', documents: [{ id: 'notice', text: 'At noon.' }] };
  await writeFile(orderFile, JSON.stringify(input));
  let checkoutMode = 'challenge-only';
  let checkoutStatus = 402;
  let offeredPrice = price;
  let challengePrice = price;
  let resultKind = 'missing';
  let boundToken: string;
  let orderId: string;
  let origin: string;
  let quoteRedirect = false;
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    calls.push(req.method + ' ' + req.url);
    res.setHeader('Nogra-Checkout-Mode', checkoutMode);
    res.setHeader('Content-Type', 'application/json');
    const reply = (status: number, body: object) => { res.writeHead(status); res.end(JSON.stringify(body)); };
    try {
      const token = req.headers.authorization;
      if (!token || !/^Bearer [a-f0-9]{64}$/.test(token)) return reply(401, {});
      assert.equal(req.headers['payment-signature'], undefined);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (req.url === '/api/quotes' && req.method === 'POST') {
        if (quoteRedirect) {
          res.writeHead(307, { Location: origin + '/never-follow' });
          return res.end();
        }
        assert.equal(req.headers['content-type'], 'application/json');
        assert.equal(Number(req.headers['content-length']), Buffer.byteLength(body));
        const order = JSON.parse(body);
        assert.match(order.order_id, /^buyer-[a-f0-9]{32}$/);
        assert.deepEqual(order, { ...input, order_id: order.order_id });
        boundToken ??= token;
        orderId ??= order.order_id;
        assert.ok(token === boundToken, 'quote reuses the bound token');
        assert.equal(orderId, order.order_id);
        res.setHeader('Link', '<https://ignore.invalid/result>; rel="result"');
        return reply(200, { order_id: orderId, status: 'quoted', guard: { decision: 'approved' },
          quote: { amount_atomic: offeredPrice, network: 'hedera:mainnet', asset: '0.0.0', deadline_unix_s: 4_000_000_000 } });
      }
      if (token !== boundToken) return reply(404, { error: 'result_unavailable' });
      if (req.url === '/api/orders/' + orderId + '/payment' && req.method === 'POST') {
        assert.equal(body, '');
        if (checkoutStatus === 402) {
          res.setHeader('Payment-Required', Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: origin + req.url },
            accepts: [{ scheme: 'exact', network: 'hedera:mainnet', asset: '0.0.0', amount: challengePrice, maxTimeoutSeconds: 30,
              payTo: '0.0.987654321012345678', extra: { feePayer: '0.0.987654321012345679', orderId } }] })).toString('base64'));
        }
        return reply(checkoutStatus, { error: token }); // Untrusted error text must never reach stdout or stderr.
      }
      if (req.url === '/api/orders/' + orderId + '/result' && req.method === 'GET') {
        if (resultKind === 'missing') return reply(404, {});
        return reply(200, { order_id: orderId, rows: [{ id: 'notice',
          answer: resultKind === 'echo' ? token : 'noon', evidence: 'At noon.' }] });
      }
      return reply(404, {});
    } catch (error) {
      t.diagnostic('Unexpected fixture request');
      reply(500, {});
      assert.fail(String(error));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  origin = 'http://127.0.0.1:' + address.port;

  async function command(args: string[]) {
    const output = await run(process.execPath, [cli, ...args], { timeout: 5000 }).then(
      data => ({ ...data, code: 0 }), error => ({ stdout: error.stdout, stderr: error.stderr, code: error.code }));
    if (boundToken) assert.ok(!(output.stdout + output.stderr).includes(boundToken.slice(7)));
    return { code: output.code, data: JSON.parse(output.stdout || output.stderr) };
  }
  const inquire = () => command(['inquire', origin, orderFile, stateFile]);
  const result = () => command(['result', stateFile]);
  const initial = await inquire();
  assert.equal(initial.code, 0);
  assert.equal(initial.data.status, 'payment_required');
  assert.equal(initial.data.checkout_mode, 'challenge-only');
  assert.equal(initial.data.challenge.amount, price);
  assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
  assert.deepEqual(calls, ['POST /api/quotes', 'POST /api/orders/' + orderId + '/payment']);

  checkoutStatus = 409;
  assert.equal((await inquire()).data.error, 'capacity_conflict');
  checkoutMode = 'disabled'; checkoutStatus = 503;
  const disabled = (await inquire()).data;
  assert.equal(disabled.error, 'checkout_unavailable');
  assert.equal(disabled.checkout_mode, 'disabled');
  checkoutMode = 'challenge-only'; checkoutStatus = 402;
  challengePrice = '9007199254740992';
  assert.equal((await inquire()).data.status, 'invalid_challenge');
  offeredPrice = '9007199254740994';
  assert.equal((await inquire()).data.status, 'over_budget');
  assert.equal(calls.at(-1), 'POST /api/quotes');

  assert.equal((await result()).data.error, 'result_unavailable');
  resultKind = 'delivered';
  const wrongFile = join(dir, 'wrong.json');
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.ok('Bearer ' + saved.bearer === boundToken, 'the saved token matches the gateway binding');
  await writeFile(wrongFile, JSON.stringify({ ...saved, bearer: 'f'.repeat(64) }), { mode: 0o600 });
  assert.equal((await command(['result', wrongFile])).data.http_status, 404);
  assert.deepEqual((await result()).data.result, { order_id: orderId, rows: [{ id: 'notice', answer: 'noon', evidence: 'At noon.' }] });
  resultKind = 'echo';
  assert.equal((await result()).data.error, 'credential_in_response');

  let count = calls.length;
  assert.equal((await command(['inquire', origin.replace(/:\d+$/, ':1'), orderFile, stateFile])).data.error, 'session_order_or_origin_conflict');
  assert.equal(calls.length, count);
  quoteRedirect = true;
  assert.equal((await inquire()).data.error, 'gateway_request_failed');
  assert.deepEqual(calls.slice(count), ['POST /api/quotes']);
  count = calls.length;
  await chmod(stateFile, 0o644);
  assert.equal((await result()).data.error, 'unsafe_session_file');
  assert.equal(calls.length, count);
});

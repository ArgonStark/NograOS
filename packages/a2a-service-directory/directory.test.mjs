import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Message, SendMessageRequest } from '@a2a-js/sdk';
import { ClientFactory } from '@a2a-js/sdk/client';

const cardPath = '/.well-known/agent-card.json';
const sourceCatalog = fileURLToPath(new URL('../../contracts/services.json', import.meta.url));
const catalog = JSON.parse(await readFile(sourceCatalog, 'utf8'));
const entry = fileURLToPath(new URL('./server.mjs', import.meta.url));
const smoke = fileURLToPath(new URL('./smoke.mjs', import.meta.url));
const run = promisify(execFile);
const headers = { 'Content-Type': 'application/json', 'A2A-Version': '1.0' };
const query = { messageId: 'query-1', contextId: 'catalog-demo', role: 'ROLE_USER', parts: [{ text: 'list available services' }] };
let origin, stopMain;

async function launchServer(onCleanup, program, ...args) {
  const child = spawn(process.execPath, [program, '--port', '0', ...args], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  });
  for await (const line of createInterface({ input: child.stdout })) {
    const url = new URL(line);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.pathname, cardPath);
    return url.origin;
  }
  assert.fail('Server closed before announcing its card URL.');
}

before(async () => {
  origin = await launchServer(stop => { stopMain = stop; }, entry);
}, { timeout: 10000 });
after(() => stopMain?.());

async function stagedDirectory(t, stagedCatalog) {
  const release = await mkdtemp(join(tmpdir(), 'a2a-catalog-stage-'));
  let stopServer;
  t.after(async () => {
    try { await stopServer?.(); }
    finally { await rm(release, { recursive: true, force: true }); }
  });
  const pkg = join(release, 'packages', 'a2a-service-directory');
  const contracts = join(release, 'contracts');
  await Promise.all([mkdir(pkg, { recursive: true }), mkdir(contracts)]);
  const path = join(contracts, 'services.json');
  const server = join(pkg, 'server.mjs');
  await Promise.all([
    copyFile(entry, server),
    copyFile(new URL('./directory.mjs', import.meta.url), join(pkg, 'directory.mjs')),
    symlink(fileURLToPath(new URL('./node_modules/', import.meta.url)), join(pkg, 'node_modules'), 'dir'),
    writeFile(path, JSON.stringify(stagedCatalog)),
  ]);
  const stagedOrigin = await launchServer(stop => { stopServer = stop; }, server);
  return { origin: stagedOrigin, path };
}

function inferenceOptIn() {
  const staged = structuredClone(catalog);
  const [extraction, , inference] = staged.services;
  const { mode, method, url, authorization, bearer_encoding } = extraction.public_quote;
  inference.public_quote_v2 = {
    mode, method, url, authorization, bearer_encoding, order_version: 2,
    sample_order: 'examples/text-inference-quote.json', instructions: 'order-v1.md#text-inference-quotes',
  };
  return staged;
}

function runSmoke(origin, ...expected) {
  return run(process.execPath, [smoke, origin, ...expected], { windowsHide: true, timeout: 5000 });
}

function rpc(method, params, id = 1) {
  return { jsonrpc: '2.0', id, method, params };
}
async function post(body, requestHeaders = headers) {
  return fetch(origin + '/a2a/v1', { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) });
}

test('an independent SDK client discovers the skill and receives the canonical service entries', async () => {
  const client = await new ClientFactory().createFromUrl(origin);
  const card = await client.getAgentCard();
  assert.deepEqual(card.skills.map(skill => skill.id), ['list-available-services']);
  assert.deepEqual(card.skills[0].examples, ['list available services', 'list marketplace offers']);
  const reply = await client.sendMessage(SendMessageRequest.fromJSON({
    message: query, configuration: { acceptedOutputModes: ['application/json'] },
  }));
  const message = Message.toJSON(reply);
  assert.equal(message.role, 'ROLE_AGENT');
  assert.ok(message.messageId);
  assert.equal(message.contextId, query.contextId);
  assert.equal(message.taskId, undefined);
  assert.deepEqual(message.parts, [{ data: catalog, mediaType: 'application/json' }]);
  const ids = message.parts[0].data.services.map(service => service.id);
  assert.deepEqual(ids, ['evidence-extraction', 'csv-to-records', 'text-inference']);
  const buy = SendMessageRequest.fromJSON({ message: { ...query, messageId: 'buy-1', parts: [{ text: 'buy csv-to-records' }] } });
  await assert.rejects(client.sendMessage(buy), { envelopeCode: -32004 });
});

test('a standard SDK client discovers live offer URLs without confusing availability or networks', async () => {
  const client = await new ClientFactory().createFromUrl(origin);
  const request = SendMessageRequest.fromJSON({
    message: { ...query, messageId: 'market-1', parts: [{ text: 'List marketplace offers' }] },
  });
  const reply = Message.toJSON(await client.sendMessage(request));
  assert.deepEqual(reply.parts, [{
    mediaType: 'application/json',
    data: {
      version: 1,
      buyer_guide: origin + '/?view=market&catalog=buyers',
      offers: [
        { id: 'hosted-text-inference', network: 'hedera:mainnet', kind: 'text-inference',
          offer_url: origin + '/api/mainnet/inference/offer', availability: 'check_offer',
          openapi_url: origin + '/market/inference-openapi.json', buyer_guide_url: origin + '/market/inference-api.md' },
        { id: 'json-normalize', network: 'hedera:testnet', kind: 'json-normalize',
          offer_url: origin + '/api/testnet/json/offer', availability: 'check_offer' },
      ],
    },
  }]);
  const hosted = reply.parts[0].data.offers[0];
  const publicFile = (url) => new URL('../../apps/mission-control/public' + new URL(url).pathname, import.meta.url);
  const api = JSON.parse(await readFile(publicFile(hosted.openapi_url), 'utf8'));
  const guide = await readFile(publicFile(hosted.buyer_guide_url), 'utf8');
  assert.equal(api.openapi, '3.1.0');
  assert.ok(api.paths[new URL(hosted.offer_url).pathname].get);
  assert.equal(api.externalDocs.url, api.servers[0].url + new URL(hosted.buyer_guide_url).pathname);
  assert.match(guide, /\/direct\/quotes/);
});

test('the documented smoke client reports the catalog purchase flags', async () => {
  const { stdout } = await runSmoke(origin);
  assert.deepEqual(stdout.trim().split(/\r?\n/), catalog.services.map(s => s.id + ' purchase_enabled=' + s.purchase_enabled));
});

test('the source smoke accepts a matching explicit opt-in release and rejects stale expectations', { timeout: 10000 }, async t => {
  const staged = await stagedDirectory(t, inferenceOptIn());
  const { stdout } = await runSmoke(staged.origin, staged.path);
  assert.deepEqual(stdout.trim().split(/\r?\n/), catalog.services.map(s => s.id + ' purchase_enabled=false'));
  await assert.rejects(runSmoke(staged.origin), { code: 1, stderr: /differs from the checked-in catalog/ });
  await assert.rejects(runSmoke(staged.origin, sourceCatalog), { code: 1, stderr: /differs from the staged Mission Control catalog/ });
  await assert.rejects(runSmoke(origin, staged.path), { code: 1, stderr: /differs from the staged Mission Control catalog/ });
});

test('matching staged files still require safe catalog capabilities', { timeout: 15000 }, async t => {
  const cases = [
    ['purchase', inference => { inference.purchase_enabled = true; }, /must disable purchase/],
    ['invocation', inference => { inference.public_invoke_enabled = true; }, /must disable public invocation/],
    ['v2 signatures', inference => { inference.public_quote_v2.accepts_payment_signatures = true; }, /Invalid text-inference quote-only profile/],
    ['v2 unsigned challenge', inference => { inference.public_quote_v2.unsigned_challenge = {}; }, /Invalid text-inference quote-only profile/],
    ['unapproved v2 route', inference => { inference.public_quote_v2.url = 'https://other.invalid/api/quotes'; }, /Invalid text-inference quote-only profile/],
    ['v2 purchase mode', inference => { inference.public_quote_v2.mode = 'purchase'; }, /Invalid text-inference quote-only profile/],
  ];
  for (const [label, change, reason] of cases) {
    await t.test(label, async item => {
      const fixture = inferenceOptIn();
      change(fixture.services[2]);
      const staged = await stagedDirectory(item, fixture);
      await assert.rejects(runSmoke(staged.origin, staged.path), { code: 1, stdout: '', stderr: reason });
    });
  }
});

test('HTTP methods, paths and declared content types are restricted', async () => {
  assert.equal((await fetch(origin + '/a2a/v1')).status, 405);
  assert.equal((await fetch(origin + cardPath, { method: 'POST' })).status, 405);
  assert.equal((await fetch(origin + '/contracts/services.json')).status, 404);
  assert.equal((await post({}, { 'Content-Type': 'text/plain' })).status, 415);
  const card = await (await fetch(origin + cardPath, { headers: { 'X-Forwarded-Host': 'other.invalid' } })).json();
  assert.deepEqual(card.supportedInterfaces, [{ url: origin + '/a2a/v1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
});

test('a configured HTTPS origin changes the card URL on the loopback listener', { timeout: 10000 }, async t => {
  const loopback = await launchServer(fn => t.after(fn), entry, '--public-origin', 'https://directory.example');
  const card = await (await fetch(loopback + cardPath)).json();
  assert.equal(card.supportedInterfaces[0].url, 'https://directory.example/a2a/v1');
});

test('malformed envelopes and parts use JSON-RPC errors; unsupported inputs use A2A errors', async () => {
  const cases = [
    [null, -32600], [rpc('SendMessage', {}), -32602],
    [rpc('SendMessage', { message: query, configuration: { returnImmediately: 'false' } }), -32602],
    [rpc('SendMessage', { message: { ...query, referenceTaskIds: 'something' } }), -32602],
    [rpc('SendMessage', { message: { ...query, parts: [{ text: 'list available services', data: {} }] } }), -32602],
    [rpc('SendMessage', { message: { ...query, parts: [{ url: 'https://unused.invalid/document' }] } }), -32005],
    [rpc('SendMessage', { message: query, configuration: { acceptedOutputModes: ['image/png'] } }), -32005],
    [rpc('SendMessage', { message: query, configuration: { taskPushNotificationConfig: { url: 'https://unused.invalid/events' } } }), -32003],
    [rpc('SendStreamingMessage', { message: query }), -32004], [rpc('GetExtendedAgentCard', {}), -32004],
    [rpc('CreateTaskPushNotificationConfig', {}), -32003], [rpc('BuyService', {}), -32601],
  ];
  for (const [body, code] of cases) {
    const response = await (await post(body)).json();
    assert.equal(response.id, body?.id ?? null);
    assert.equal(response.error?.code, code, JSON.stringify(response));
  }
  const invalid = await fetch(origin + '/a2a/v1', { method: 'POST', headers, body: '{' });
  assert.equal((await invalid.json()).error.code, -32700);
});

test('the selected interface requires A2A 1.0 and creates no task', async () => {
  for (const version of [undefined, '0.3', '2.0']) {
    const selected = { 'Content-Type': 'application/json' };
    if (version) selected['A2A-Version'] = version;
    const response = await (await post(rpc('SendMessage', { message: query }), selected)).json();
    assert.equal(response.error.code, -32009);
  }
  const tasks = await (await post(rpc('ListTasks', {}))).json();
  assert.deepEqual(tasks.result.tasks, []);
  const absent = await (await post(rpc('GetTask', { id: 'absent' }))).json();
  assert.equal(absent.error.code, -32001);
});

test('the 16 KiB limit applies to Content-Length and chunked requests', async () => {
  assert.equal((await post('x'.repeat(16384))).status, 413);
  const status = await new Promise((resolve, reject) => {
    const req = request(origin + '/a2a/v1', { method: 'POST', headers }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.write('x'.repeat(8192));
    req.end('x'.repeat(8193));
  });
  assert.equal(status, 413);
});

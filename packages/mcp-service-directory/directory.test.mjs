import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const catalog = JSON.parse(await readFile(new URL('../../contracts/services.json', import.meta.url), 'utf8'));
const mcpEntry = fileURLToPath(new URL('./server.mjs', import.meta.url));
const a2aEntry = fileURLToPath(new URL('../a2a-service-directory/server.mjs', import.meta.url));
const allowedOrigin = 'https://buyer.example';
const cleanups = [];
let mcpOrigin, a2aOrigin;

async function launch(entry, extra = []) {
  const child = spawn(process.execPath, [entry, '--port', '0', ...extra], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) { const closed = once(child, 'close'); child.kill(); await closed; }
  });
  for await (const line of createInterface({ input: child.stdout })) return new URL(line);
  assert.fail('Server closed before announcing its URL.');
}

before(async () => {
  mcpOrigin = (await launch(mcpEntry, ['--allow-origin', allowedOrigin])).origin;
  a2aOrigin = (await launch(a2aEntry)).origin;
}, { timeout: 15000 });
after(async () => { for (const stop of cleanups) await stop(); });

async function withClient(fn) {
  const client = new Client({ name: 'independent-buyer', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpOrigin + '/mcp')));
  try { return await fn(client); } finally { await client.close(); }
}

function raw(path, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(mcpOrigin + path);
    const req = request({ host: url.hostname, port: url.port, path, method, headers: { Host: url.host, ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const json = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

test('tools/list advertises exactly the two read-only tools, and nothing that pays or buys', async () => {
  const { tools } = await withClient(client => client.listTools());
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_service_details', 'list_services']);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.doesNotMatch(tool.name, /pay|buy|purchase|quote|invoke|sign/i);
  }
});

test('list_services returns the catalog ids, status and purchase flags unchanged', async () => {
  const result = await withClient(client => client.callTool({ name: 'list_services', arguments: {} }));
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent.services.map(s => s.id), catalog.services.map(s => s.id));
  for (const service of result.structuredContent.services) {
    const source = catalog.services.find(s => s.id === service.id);
    assert.deepEqual(service, {
      id: source.id, description: source.description, status: source.status,
      public_invoke_enabled: source.public_invoke_enabled, purchase_enabled: source.purchase_enabled,
    });
  }
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test('get_service_details returns the catalog entry of each service, including the quote contract', async () => {
  await withClient(async client => {
    for (const source of catalog.services) {
      const result = await client.callTool({ name: 'get_service_details', arguments: { id: source.id } });
      assert.notEqual(result.isError, true, source.id);
      assert.deepEqual(result.structuredContent.service, source);
    }
  });
  const entry = catalog.services.find(s => s.public_quote);
  assert.equal(entry.public_quote.mode, 'quote-only');
});

test('an unknown id or a malformed id is an error, never a file read', async () => {
  await withClient(async client => {
    const unknown = await client.callTool({ name: 'get_service_details', arguments: { id: 'no-such-service' } });
    assert.equal(unknown.isError, true);
    for (const id of ['../services', '/etc/passwd', 'A', '', 'x'.repeat(65), 'a b']) {
      const bad = await client.callTool({ name: 'get_service_details', arguments: { id } });
      assert.equal(bad.isError, true, JSON.stringify(id));
    }
    // A tool the server does not run cannot be called, whatever the client asks for.
    const missing = await client.callTool({ name: 'purchase', arguments: {} });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /not found/i);
  });
});

test('Origin: an invalid or null origin is 403 before dispatch; no Origin and the allowed HTTPS origin still handshake', async () => {
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  const withOrigin = value => raw('/mcp', { headers: { ...json, Origin: value }, body: init });
  for (const bad of ['null', 'https://evil.example', 'http://buyer.example', 'https://buyer.example:8443', 'https://buyer.example/', 'https://BUYER.example', '']) {
    const response = await withOrigin(bad);
    assert.equal(response.status, 403, JSON.stringify(bad));
    assert.equal(response.body, '', 'rejected before any MCP answer');
  }
  const noOrigin = await raw('/mcp', { headers: json, body: init });
  assert.equal(noOrigin.status, 200);
  assert.match(noOrigin.body, /"protocolVersion"/);
  const allowed = await withOrigin(allowedOrigin);
  assert.equal(allowed.status, 200);
  assert.match(allowed.body, /"protocolVersion"/);
  // Host is still checked first, and an allowed Origin does not rescue a foreign Host.
  assert.equal((await raw('/mcp', { headers: { ...json, Origin: allowedOrigin, Host: 'evil.example' }, body: init })).status, 403);
});

test('the server refuses to start with a malformed or non-HTTPS --allow-origin', async () => {
  for (const bad of ['http://buyer.example', 'buyer.example', 'https://buyer.example/path', 'null']) {
    const child = spawn(process.execPath, [mcpEntry, '--port', '0', '--allow-origin', bad], { stdio: 'ignore', windowsHide: true });
    const [code] = await once(child, 'close');
    assert.notEqual(code, 0, bad);
  }
});

test('the transport is stateless, POST-only, JSON-only and bounded', async () => {
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  const ok = await raw('/mcp', { headers: json, body: init });
  assert.equal(ok.status, 200);
  assert.match(ok.headers['content-type'], /application\/json/);
  assert.equal(ok.headers['mcp-session-id'], undefined);
  assert.equal((await raw('/mcp', { method: 'GET', headers: json })).status, 405);
  assert.equal((await raw('/mcp', { method: 'DELETE', headers: json })).status, 405);
  assert.equal((await raw('/elsewhere', { headers: json, body: init })).status, 404);
  assert.equal((await raw('/mcp', { headers: { ...json, 'Content-Type': 'text/plain' }, body: init })).status, 415);
  assert.equal((await raw('/mcp', { headers: json, body: '{' })).status, 400);
  assert.equal((await raw('/mcp', { headers: json, body: ' '.repeat(16 * 1024 + 1) })).status, 413);
  assert.equal((await raw('/mcp', { headers: { ...json, Host: 'evil.example' }, body: init })).status, 403);
});

async function a2aServices() {
  const response = await fetch(a2aOrigin + '/a2a/v1', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: {
      messageId: 'parity-1', role: 'ROLE_USER', parts: [{ text: 'list available services' }] } } }),
  });
  return (await response.json()).result.message.parts[0].data.services;
}

test('one service name and one purchase state across the catalog, A2A and MCP', async () => {
  const viaA2a = await a2aServices();
  const viaMcp = (await withClient(client => client.callTool({ name: 'list_services', arguments: {} }))).structuredContent.services;
  const view = services => services.map(s => [s.id, s.status, s.public_invoke_enabled, s.purchase_enabled]);
  assert.deepEqual(view(viaMcp), view(catalog.services));
  assert.deepEqual(view(viaA2a), view(catalog.services));
  assert.deepEqual(view(viaMcp), view(viaA2a));
  const ids = new Set(catalog.services.map(s => s.id));
  assert.equal(ids.size, catalog.services.length);
  // No path advertises a purchase the catalog does not enable.
  for (const s of [...viaMcp, ...viaA2a]) assert.equal(s.purchase_enabled, false);
});

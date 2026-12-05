import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createDirectoryServer } from './directory.mjs';

const { values } = parseArgs({ options: { port: { type: 'string', default: '8768' }, 'public-host': { type: 'string' }, 'allow-origin': { type: 'string', multiple: true } } });
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || !Number.isSafeInteger(port) || port > 65535) throw new Error('Invalid port.');
const publicHost = values['public-host'];
if (publicHost !== undefined && !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(publicHost)) throw new Error('Invalid --public-host.');
// Browsers send Origin; a request that carries one must come from an explicitly allowed HTTPS origin.
// Clients without an Origin header (agents, CLIs) are not browsers and are unaffected.
const allowedOrigins = new Set();
for (const origin of values['allow-origin'] ?? []) {
  let url;
  try { url = new URL(origin); } catch { throw new Error('Invalid --allow-origin.'); }
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new Error('Invalid --allow-origin.');
  allowedOrigins.add(origin);
}
const catalog = JSON.parse(await readFile(new URL('../../contracts/services.json', import.meta.url), 'utf8'));
const bodyLimit = 16 * 1024;

async function boundedBody(req) {
  if (Number(req.headers['content-length']) > bodyLimit) return;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > bodyLimit) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
  try {
    if (req.url !== '/mcp') return res.writeHead(404).end();
    // Stateless and JSON-only: no session, no stream, nothing to resume.
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    const allowed = [publicHost, '127.0.0.1:' + server.address().port].filter(Boolean);
    if (!allowed.includes(req.headers.host)) return res.writeHead(403).end();
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) return res.writeHead(403).end();
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return res.writeHead(415).end();
    const bytes = await boundedBody(req);
    if (!bytes) return res.writeHead(413, { Connection: 'close' }).end();
    let body;
    try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { return res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); }
    const mcp = createDirectoryServer(catalog);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
server.listen(port, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/mcp'));

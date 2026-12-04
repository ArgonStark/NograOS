import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { A2A_ERROR_CODE as codes } from '@a2a-js/sdk/errors';
import { agentCard, directoryHandler, rpcError } from './directory.mjs';

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '8767' },
  'public-origin': { type: 'string' },
} });
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || !Number.isSafeInteger(port) || port > 65535) throw new Error('Invalid port.');
let publicOrigin;
if (values['public-origin'] !== undefined) {
  const url = new URL(values['public-origin']);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('--public-origin requires an HTTPS origin without credentials, path, query or fragment.');
  }
  publicOrigin = url.origin;
}
const catalog = JSON.parse(await readFile(new URL('../../contracts/services.json', import.meta.url), 'utf8'));
const bodyLimit = 16 * 1024;
const cardPath = '/.well-known/agent-card.json';
let cardBody, cardTag, dispatch;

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

function json(res, value) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(value));
}

async function serve(req, res) {
  if (req.url === cardPath) {
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
    const headers = { 'Cache-Control': 'public, max-age=60', ETag: cardTag };
    if (req.headers['if-none-match'] === cardTag) return res.writeHead(304, headers).end();
    return res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }).end(cardBody);
  }
  if (req.url !== '/a2a/v1') return res.writeHead(404).end();
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return res.writeHead(415).end();
  }
  const bytes = await boundedBody(req);
  if (!bytes) return res.writeHead(413, { Connection: 'close' }).end();
  let request;
  try {
    request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return json(res, rpcError(null, codes.PARSE_ERROR, 'Expected a UTF-8 JSON request.'));
  }
  const version = req.headers['a2a-version'];
  let reply;
  if (Array.isArray(request) && request.length) {
    const results = [];
    for (const item of request) {
      const result = await dispatch(item, version);
      if (result !== undefined) results.push(result);
    }
    if (results.length) reply = results;
  } else {
    reply = await dispatch(request, version);
  }
  if (reply === undefined) return res.writeHead(204).end();
  json(res, reply);
}

const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
  serve(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});
server.listen(port, '127.0.0.1', () => {
  const localOrigin = 'http://127.0.0.1:' + server.address().port;
  const card = agentCard(publicOrigin ?? localOrigin);
  cardBody = JSON.stringify(card);
  cardTag = '"' + createHash('sha256').update(cardBody).digest('hex') + '"';
  dispatch = directoryHandler(card, catalog);
  console.log(localOrigin + cardPath);
});

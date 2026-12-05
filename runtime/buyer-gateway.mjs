// A loopback-only gateway for the three buyer operations. Upstreams are fixed local roles.
import { createHash, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ORDER = /^[A-Za-z0-9_-]{1,64}$/;
const ROUTE = /^\/api\/orders\/([A-Za-z0-9_-]{1,64})\/(payment|result)$/;
const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 512 * 1024;
const GATEWAY_PORT = 18769;
const LIMITS = { quote: [3, 12], payment: [12, 48], result: [60, 240], availability: [12, 48] };
const PAYMENTS_DISABLED = Buffer.from('{"error":"payments_disabled"}');
const LANE_COLUMN = "lane TEXT NOT NULL DEFAULT 'legacy' CHECK(lane IN ('legacy','primary','primary-inference','inference'))";

function isInferenceLane(lane) {
  return lane === 'inference' || lane === 'primary-inference';
}

function isInferenceOrder(order) {
  return order?.version === 2 && order.service_id === 'text-inference';
}

function reply(res, status, data = Buffer.alloc(0), headers = {}) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json', 'content-length': data.length,
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' });
  res.end(res.req?.method === 'HEAD' || status === 204 ? undefined : data);
}

// The per-client map only grows on globally admitted requests and expires every minute.
function rateWindow() {
  let minute;
  const counts = new Map();
  return (kind, ip) => {
    const now = Math.floor(performance.now() / 60000);
    if (minute !== now) { counts.clear(); minute = now; }
    const [perClient, total] = LIMITS[kind];
    const key = `${kind}/${ip}`;
    if ((counts.get(kind) ?? 0) >= total || (counts.get(key) ?? 0) >= perClient) return false;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return true;
  };
}

// One gateway process owns this small ledger. Quotas survive restarts. Store no customer content.
export function buyerLedger(file, capacity) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10000) throw Error('Invalid order capacity');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS buyers (id TEXT PRIMARY KEY, digest BLOB NOT NULL,
    approved INTEGER NOT NULL DEFAULT 0, ${LANE_COLUMN})`);
  if (!db.prepare('PRAGMA table_info(buyers)').all().some(column => column.name === 'lane')) {
    db.exec(`ALTER TABLE buyers ADD COLUMN ${LANE_COLUMN}`);
  }
  const lookup = db.prepare('SELECT digest, approved, lane FROM buyers WHERE id=?');
  const insert = db.prepare('INSERT INTO buyers(id,digest,lane) SELECT ?,?,? WHERE (SELECT COUNT(*) FROM buyers) < ?');
  const release = db.prepare('DELETE FROM buyers WHERE id=? AND digest=? AND approved=0');
  const approve = db.prepare('UPDATE buyers SET approved=1 WHERE id=? AND digest=?');
  return {
    access(id, digest, quoteLane) {
      const row = lookup.get(id);
      if (row) {
        if (!timingSafeEqual(row.digest, digest)) return { status: quoteLane ? 409 : 404 };
        // Pre-migration IDs always use primary intake, which checks its saved request on replay.
        if (quoteLane && row.lane !== 'legacy' && isInferenceLane(row.lane) !== isInferenceLane(quoteLane)) {
          return { status: 409 };
        }
        return { status: quoteLane || row.approved ? 200 : 404, lane: row.lane };
      }
      if (!quoteLane) return { status: 404 };
      return insert.run(id, digest, quoteLane, capacity).changes ? { status: 201, lane: quoteLane } : { status: 503 };
    },
    release: (id, digest) => release.run(id, digest),
    approve: (id, digest) => approve.run(id, digest), close: () => db.close(),
  };
}

async function upstream(port, path, method, headers, body, { timeout = 25000, maxBytes = MAX_RESPONSE } = {}) {
  let req;
  const timer = setTimeout(() => req.destroy(Error('Upstream timeout')), timeout);
  try {
    const response = await new Promise((resolve, reject) => {
      req = request({ hostname: '127.0.0.1', port, path, method, headers, agent: false, maxHeaderSize: 73728 }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) throw Error('Invalid upstream response');
      chunks.push(chunk);
    }
    if (!response.complete || response.statusCode >= 300 && response.statusCode < 400) throw Error('Invalid response');
    return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) };
  } finally { clearTimeout(timer); req?.destroy(); }
}

async function inferenceObservation(port, token) {
  const unavailable = { state: 'unavailable' };
  const response = await upstream(port, '/api/internal/inference/availability', 'GET',
    { authorization: `Bearer ${token}` }, undefined, { timeout: 2000, maxBytes: 512 });
  if (response.status !== 200) return unavailable;
  const worker = JSON.parse(response.body);
  const expires = worker?.valid_until_unix_s;
  const now = Math.floor(Date.now() / 1000);
  return worker?.state === 'recent' && Number.isSafeInteger(expires) && expires > now && expires <= now + 15
    ? { state: 'recent', valid_until_unix_s: expires } : unavailable;
}

export function buyerGateway({ host, token, intakePort = 18767, inferenceIntakePort, checkoutPort = 18768,
  checkout = 'disabled', inferenceAvailability = false, inferenceIntakeToken, ledger }) {
  if (!['disabled', 'challenge', 'enabled'].includes(checkout) || typeof host !== 'string' || !/^[a-z0-9.-]+$/.test(host) || !/^[A-Za-z0-9]{32,}$/.test(token) || intakePort === checkoutPort) throw Error('Invalid settings');
  if (inferenceIntakePort !== undefined && (!Number.isInteger(inferenceIntakePort) || inferenceIntakePort < 1 ||
      inferenceIntakePort > 65535 || [intakePort, checkoutPort, GATEWAY_PORT].includes(inferenceIntakePort))) {
    throw Error('Invalid inference intake port');
  }
  if (inferenceAvailability && inferenceIntakePort === undefined) throw Error('Availability requires a dedicated inference intake');
  if (inferenceIntakeToken !== undefined && (inferenceIntakePort === undefined ||
      !/^[A-Za-z0-9]{32,}$/.test(inferenceIntakeToken) || inferenceIntakeToken === token)) {
    throw Error('Dedicated inference intake credentials require a separate token and port');
  }
  const inferenceToken = inferenceIntakeToken ?? token;
  const permit = rateWindow();
  const newInferenceLane = inferenceIntakePort === undefined ? 'primary-inference' : 'inference';
  const quoteLocks = new Map();
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000,
    connectionsCheckingInterval: 1000, maxHeaderSize: 73728 }, async (req, res) => {
    let releaseQuote;
    try {
      res.setHeader('nogra-checkout-mode', checkout === 'challenge' ? 'challenge-only' : checkout);
      const h = req.headers;
      if (Object.values(req.headersDistinct).some(values => values.length !== 1) || h.host !== host) return reply(res, 400);
      const match = ROUTE.exec(req.url);
      const kind = req.url === '/api/quotes' ? 'quote' : req.url === '/api/inference/availability' && inferenceAvailability
        ? 'availability' : match?.[2];
      if (!kind) return reply(res, 404);
      const method = kind === 'result' || kind === 'availability' ? 'GET' : 'POST';
      if (req.method !== method) return reply(res, 405, undefined, { allow: method });
      if (h['transfer-encoding'] || h['content-encoding']) return reply(res, 400);
      const length = Number(h['content-length'] ?? 0);
      if (!Number.isSafeInteger(length) || length < 0 || length > (kind === 'quote' ? MAX_BODY : 0)) return reply(res, 413);
      const client = h['x-nogra-peer'] ?? req.socket.remoteAddress;
      if (!isIP(client)) return reply(res, 400);
      if (kind === 'availability') {
        if (!permit(kind, client)) return reply(res, 429, undefined, { 'retry-after': '60' });
        const worker = await inferenceObservation(inferenceIntakePort, inferenceToken);
        return reply(res, 200, Buffer.from(JSON.stringify({ version: 1, service_id: 'text-inference',
          model: 'nogra-local', mode: 'quote-only', purchase_enabled: false, worker })));
      }
      const reader = /^Bearer ([a-f0-9]{64})$/.exec(h.authorization ?? '')?.[1];
      if (!reader || reader === token || reader === inferenceToken) return reply(res, 401);
      const digest = createHash('sha256').update(Buffer.from(reader, 'hex')).digest();
      if (!permit(kind, client)) return reply(res, 429, undefined, { 'retry-after': '60' });
      let id = match?.[1];
      let body;
      let quoteLane;
      let signature;
      let headers = {};
      if (kind === 'quote') {
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '')) return reply(res, 415);
        if (!length) return reply(res, 400);
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > MAX_BODY) return reply(res, 413);
          chunks.push(chunk);
        }
        if (bytes !== length) return reply(res, 400);
        body = Buffer.concat(chunks);
        let order;
        try { order = JSON.parse(body); } catch { return reply(res, 400); }
        id = order?.order_id;
        if (typeof id !== 'string' || !ORDER.test(id)) return reply(res, 400);
        quoteLane = isInferenceOrder(order) ? newInferenceLane : 'primary';
        headers = { 'nogra-result-token': reader,
          'content-type': 'application/json', 'content-length': String(length) };
      } else if (kind === 'result') {
        headers = { authorization: `Bearer ${reader}` };
      } else {
        if (checkout === 'disabled' || (checkout === 'challenge' && h['payment-signature'] !== undefined)) {
          return reply(res, 503, PAYMENTS_DISABLED);
        }
        headers = { host, 'content-length': '0' };
        signature = h['payment-signature'];
      }
      if (kind === 'quote') {
        // Serialize admission and cleanup per ID; a valid concurrent retry cannot lose its claim.
        const previous = quoteLocks.get(id);
        const lock = Promise.withResolvers();
        quoteLocks.set(id, lock.promise);
        releaseQuote = () => {
          if (quoteLocks.get(id) === lock.promise) quoteLocks.delete(id);
          lock.resolve();
        };
        await previous;
      }
      const { status: access, lane } = ledger.access(id, digest, quoteLane);
      if (kind === 'payment' && isInferenceLane(lane)) return reply(res, 503, PAYMENTS_DISABLED);
      if (signature !== undefined) {
        if (signature.length > 65536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return reply(res, 400);
        headers['payment-signature'] = signature;
      }
      if (access !== 200 && access !== 201) return reply(res, access);
      let port = lane === 'inference' ? inferenceIntakePort : intakePort;
      if (port === undefined) return reply(res, 503);
      if (kind === 'quote') headers.authorization = `Bearer ${lane === 'inference' ? inferenceToken : token}`;
      if (kind === 'payment') {
        // A queue restored independently from this ledger can revoke or change a binding.
        const binding = await upstream(port, `/api/orders/${id}/result-binding`, 'HEAD', { authorization: `Bearer ${reader}` });
        if (binding.status !== 204) return reply(res, binding.status === 404 ? 404 : 503);
        // The text-inference pilot offers only quote, capacity and private result reads.
        // Treat every typed binding as gated until checkout supports that contract.
        if (binding.headers['nogra-order-service'] !== undefined) {
          return reply(res, 503, PAYMENTS_DISABLED);
        }
        port = checkoutPort;
      }
      const result = await upstream(port, req.url, method, headers, body);
      if (kind === 'quote' && access === 201 && [400, 409, 413, 415].includes(result.status)) {
        ledger.release(id, digest);
      }
      const out = {};
      if (kind === 'quote' && result.status === 200) {
        const snapshot = JSON.parse(result.body);
        if (snapshot.order_id !== id || !['quoted', 'rejected'].includes(snapshot.status) ||
            isInferenceOrder(snapshot) !== isInferenceLane(quoteLane)) return reply(res, 502);
        if (snapshot.status === 'quoted') {
          const link = `</api/orders/${id}/result>; rel="result"`;
          if (result.headers.link !== link) return reply(res, 503);
          ledger.approve(id, digest);
          out.link = link;
        }
      }
      if (kind === 'payment') for (const k of ['payment-required', 'payment-response']) {
        if (result.headers[k]) out[k] = result.headers[k];
      }
      reply(res, result.status, result.body, out);
    } catch { if (!res.headersSent) reply(res, 503); else res.destroy(); }
    finally { releaseQuote?.(); }
  });
  server.maxConnections = 32;
  server.maxHeadersCount = 0;
  server.on('checkContinue', (_req, res) => reply(res, 417));
  server.on('checkExpectation', (_req, res) => reply(res, 417));
  return server;
}

function invokedDirectly() {
  if (import.meta.main !== undefined) return import.meta.main;
  // Node 24.1 lacks import.meta.main. The service uses a symlinked release path.
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
}

if (invokedDirectly()) {
  const [file] = process.argv.slice(2);
  if (!file || process.argv.length !== 3) throw Error('Usage: node runtime/buyer-gateway.mjs LEDGER');
  const ledger = buyerLedger(file, Number(process.env.NOGRA_BUYER_ORDER_LIMIT));
  const inferencePort = process.env.NOGRA_BUYER_INFERENCE_INTAKE_PORT;
  const server = buyerGateway({ host: process.env.NOGRA_BUYER_HOST, token: process.env.NOGRA_INTAKE_TOKEN ?? '',
    inferenceIntakePort: inferencePort === undefined ? undefined : Number(inferencePort),
    inferenceAvailability: process.env.NOGRA_BUYER_INFERENCE_AVAILABILITY === '1',
    inferenceIntakeToken: process.env.NOGRA_BUYER_INFERENCE_INTAKE_TOKEN,
    checkout: process.env.NOGRA_BUYER_CHECKOUT ?? 'disabled', ledger });
  server.listen(GATEWAY_PORT, '127.0.0.1');
  process.once('SIGTERM', () => server.close(() => ledger.close()));
}

import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { invokedDirectly } from './node-entrypoint.ts';
import { catalogPath, proofLimit, sellerOrigin, submissionPath, verifySellerSubmission } from './seller-manifest.mjs';

const applicationId = 0x4e535352; // NSSR
const maxSubmissions = 1024;
const maxSellerSubmissions = 32;
const pageSize = 50;
const listBurst = 30;
const listingsPerMinute = 180;
const json = (body, status = 200) =>
  Response.json(body, {status, headers: {'cache-control': 'no-store'}});

function initialize(db, audience) {
  const marker = db.prepare('PRAGMA application_id').get()?.application_id;
  if (marker !== applicationId) {
    if (marker !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()) {
      throw new Error('Use a dedicated seller registry database.');
    }
    db.exec(`PRAGMA application_id=${applicationId};`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS seller_registry_origin (singleton INTEGER PRIMARY KEY CHECK(singleton=1), audience TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS seller_submissions (
      submission_id TEXT PRIMARY KEY NOT NULL,
      seller_id TEXT NOT NULL,
      service_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      manifest TEXT NOT NULL,
      proof TEXT NOT NULL,
      UNIQUE(seller_id, service_id, revision)
    );
  `);
  db.prepare('INSERT OR IGNORE INTO seller_registry_origin VALUES (1, ?)').run(audience);
  if (db.prepare('SELECT audience FROM seller_registry_origin WHERE singleton=1').get()?.audience !== audience) {
    throw new Error('This seller database belongs to another registry.');
  }
}

function openRegistry(path, audience) {
  const owner = process.getuid?.();
  const directory = lstatSync(dirname(path));
  if (!isAbsolute(path) || !directory.isDirectory() || owner === undefined || directory.uid !== owner ||
      directory.mode & 0o077) throw new Error('The seller database directory must be owner-only.');
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== owner || stat.mode & 0o077) throw new Error('The seller database must be owner-only.');
  } finally { closeSync(fd); }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    initialize(db, audience);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function listing(submission) {
  const manifest = JSON.parse(submission.manifest);
  const { network, asset, price_atomic } = manifest.billing;
  return {
    submission_id: submission.submission_id,
    seller_id: submission.seller_id,
    service_id: manifest.service_id,
    revision: manifest.revision,
    name: manifest.name,
    description: manifest.description,
    capability: manifest.capability,
    protocol: manifest.protocol,
    input_media_type: manifest.input_media_type,
    output_media_type: manifest.output_media_type,
    billing: {network, asset, unit: 'tinybar', price_atomic, recipient_verified: false},
    funding_status: 'payments_disabled',
    delivery_status: 'unverified',
    review_status: 'pending_review',
    purchase_enabled: false,
    public_invoke_enabled: false,
  };
}

function receipt(submission, audience, status = 200) {
  return json({...listing(submission), status_url: audience + submissionPath + '/' + submission.submission_id}, status);
}

export function sellerRegistryHandler(db, origin, now = Date.now) {
  const audience = sellerOrigin(origin);
  initialize(db, audience);
  const get = db.prepare('SELECT * FROM seller_submissions WHERE submission_id=?');
  const latest = db.prepare('SELECT MAX(revision) AS revision FROM seller_submissions WHERE seller_id=? AND service_id=?');
  const counts = db.prepare('SELECT COUNT(*) AS all_rows, COUNT(CASE WHEN seller_id=? THEN 1 END) AS owner_rows FROM seller_submissions');
  const insert = db.prepare('INSERT INTO seller_submissions VALUES (?,?,?,?,?,?)');
  const selectPage = db.prepare(`
    SELECT s.submission_id, s.seller_id, s.manifest FROM seller_submissions AS s
    WHERE s.submission_id > ? AND NOT EXISTS (
      SELECT 1 FROM seller_submissions AS later
      WHERE later.seller_id=s.seller_id AND later.service_id=s.service_id AND later.revision>s.revision
    )
    ORDER BY s.submission_id LIMIT ?
  `);
  let tokens = listBurst;
  let updated = now();

  function publicCatalog(query) {
    const after = query.get('after') ?? '';
    if ([...query].length > (after ? 1 : 0) || (after && (after.length !== 64 || !/^[0-9a-f]{64}$/.test(after)))) {
      return json({error: 'invalid_catalog_cursor'}, 400);
    }
    const current = Math.max(now(), updated);
    tokens = Math.min(listBurst, tokens + (current - updated) * listingsPerMinute / 60000);
    updated = current;
    if (tokens < 1) return Response.json({error: 'catalog_rate_limited'}, {status: 429,
      headers: {'cache-control': 'no-store', 'retry-after': '1'}});
    tokens -= 1;
    const entries = selectPage.all(after, pageSize + 1);
    const listings = entries.slice(0, pageSize).map(listing);
    return Response.json({version: 1, listings, next_after: entries.length > pageSize ? listings.at(-1).submission_id : null},
      {headers: {'cache-control': 'public, max-age=15, stale-while-revalidate=30'}});
  }


  return async function handle(request) {
    const url = new URL(request.url);
    if (url.origin !== audience || url.hash) return json({error: 'not_found'}, 404);
    if (request.method === 'GET' && url.pathname === catalogPath) return publicCatalog(url.searchParams);
    if (url.search) return json({error: 'not_found'}, 404);
    if (request.method === 'GET') {
      const match = /^\/api\/sellers\/v1\/submissions\/([0-9a-f]{64})$/.exec(url.pathname);
      const submission = match ? get.get(match[1]) : null;
      return submission ? receipt(submission, audience) : json({error: 'not_found'}, 404);
    }
    if (request.method !== 'POST' || url.pathname !== submissionPath) return json({error: 'not_found'}, 404);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !request.body) {
      return json({error: 'expected_json_proof'}, 415);
    }
    let proof, verified;
    try {
      const input = await boundedBody(request.body);
      if (input === null) return json({error: 'proof_too_large'}, 413);
      proof = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(input));
      verified = verifySellerSubmission(proof, audience);
    } catch { return json({error: 'invalid_seller_proof'}, 400); }

    const { seller_id, submission_id, manifest } = verified;
    db.exec('BEGIN IMMEDIATE');
    try {
      let response;
      const previous = get.get(submission_id);
      if (previous) response = receipt(previous, audience);
      else {
        const revision = latest.get(seller_id, manifest.service_id)?.revision ?? 0;
        const limits = counts.get(seller_id);
        if (manifest.revision !== revision + 1) response = json({error: 'revision_conflict', latest_revision: revision}, 409);
        else if (limits.all_rows >= maxSubmissions || limits.owner_rows >= maxSellerSubmissions) {
          response = json({error: 'pending_registry_full'}, 503);
        } else {
          insert.run(submission_id, seller_id, manifest.service_id, manifest.revision,
            JSON.stringify(manifest), JSON.stringify(proof));
          response = receipt(get.get(submission_id), audience, 201);
        }
      }
      db.exec('COMMIT');
      return response;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
}

async function boundedBody(body) {
  const chunks = [];
  let size = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > proofLimit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
}

export function createSellerRegistryServer(config, handle) {
  const origin = sellerOrigin(config.origin);
  const host = new URL(origin).host;
  let minute = -1;
  let submissions = 0;
  const pendingByPeer = new Map();
  function submissionAllowed(candidate) {
    const tick = Math.floor(Date.now() / 60000);
    if (tick !== minute) { minute = tick; submissions = 0; pendingByPeer.clear(); }
    const peer = isIP(candidate) ? candidate : 'loopback';
    const prior = pendingByPeer.get(peer) ?? 0;
    if (prior >= 5 || submissions >= 20) return false;
    pendingByPeer.set(peer, prior + 1);
    submissions++;
    return true;
  }
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, maxHeaderSize: 16384,
    connectionsCheckingInterval: 1000 }, async (req, res) => {
    try {
      const length = req.headers['content-length'] ?? '0';
      if (Object.values(req.headersDistinct).some(items => items?.length !== 1) ||
          req.headers.host?.toLowerCase() !== host || req.headers['transfer-encoding'] ||
          !req.url?.startsWith('/') || req.url.startsWith('//')) return res.writeHead(400, {connection: 'close'}).end();
      if (!/^(?:0|[1-9]\d{0,4})$/.test(length) || Number(length) > proofLimit) {
        return res.writeHead(413, {connection: 'close'}).end();
      }
      if (req.method === 'POST' && !submissionAllowed(req.headers['x-nogra-peer']?.toString() ?? '')) {
        return res.writeHead(429, { 'cache-control': 'no-store', 'retry-after': '60', connection: 'close' }).end();
      }
      const chunks = [];
      let seen = 0;
      for await (const chunk of req) {
        seen += chunk.length;
        if (seen > proofLimit) return res.writeHead(413, {connection: 'close'}).end();
        chunks.push(chunk);
      }
      const request = new Request(origin + req.url, {method: req.method, headers: req.headers,
        body: seen ? new Uint8Array(Buffer.concat(chunks)) : undefined});
      const response = await handle(request);
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, {...Object.fromEntries(response.headers), 'content-length': body.length}).end(body);
    } catch {
      res.writeHead(503, {'cache-control': 'no-store'}).end();
    }
  });
  server.maxHeadersCount = 0;
  server.on('checkContinue', (_req, res) => res.writeHead(417, {connection: 'close'}).end());
  server.on('checkExpectation', (_req, res) => res.writeHead(417, {connection: 'close'}).end());
  return server;
}

if (invokedDirectly(import.meta)) {
  const [file, origin, port, ...extra] = process.argv.slice(2);
  try {
    if (!file || extra.length || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error();
    const audience = sellerOrigin(origin);
    const db = openRegistry(resolve(file), audience);
    const server = createSellerRegistryServer({origin: audience}, sellerRegistryHandler(db, audience));
    server.once('close', () => db.close());
    server.once('error', () => { db.close(); process.exitCode = 1; });
    server.listen(Number(port), '127.0.0.1');
  } catch {
    console.error('Seller registry startup failed. Use an owner-only database directory, explicit origin and loopback port.');
    process.exitCode = 1;
  }
}

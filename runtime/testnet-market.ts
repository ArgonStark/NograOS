import { createHash, timingSafeEqual } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createTestnetAccountKeyResolver, isCanonicalAccountId } from '../packages/payments/account-key.ts';
import { createPaymentEndpoint, reconcilePayment, testnetMarketApplicationId } from '../packages/payments/adapter.ts';
import type { Facilitator } from '../packages/payments/adapter.ts';
import { blockyTestnetOrigin, createBlocky402TestnetFacilitator } from '../packages/payments/hosted-facilitator.ts';
import { fields, readJsonFields, readJsonObject } from '../packages/payments/json-response.ts';
import type { MirrorNodeReader } from '../packages/payments/mirror.ts';
import { positiveTinybar } from '../packages/payments/tinybar.ts';
import { invokedDirectly } from './node-entrypoint.ts';

const network = 'hedera:testnet';
const asset = '0.0.0';
const service = 'json-normalize';
const price = '100000';
const maxBodyBytes = 32 * 1024;
const maxOrders = 128;
const quoteSeconds = 120;
const maxResultAge = 24 * 3600;
const orderIdPattern = /^tn_[a-zA-Z0-9_-]{1,61}$/;
const root = fileURLToPath(new URL('../', import.meta.url));

type Config = { origin: string; recipient: string; feePayer: string };
type Row = { buyer_sha256: string; request_sha256: string; expires_at: number; result: string };
const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const missing = () => json({error: 'not_found'}, 404);

export function testnetMarketConfig(env: NodeJS.ProcessEnv): Config {
  const origin = new URL(env.NOGRA_TESTNET_MARKET_ORIGIN ?? '');
  const recipient = env.NOGRA_TESTNET_MARKET_RECIPIENT;
  const feePayer = env.NOGRA_TESTNET_MARKET_FEE_PAYER;
  if (origin.protocol !== 'https:' || origin.origin !== env.NOGRA_TESTNET_MARKET_ORIGIN ||
      !isCanonicalAccountId(recipient) || !isCanonicalAccountId(feePayer) || recipient === feePayer) {
    throw new Error('Invalid Testnet market origin, recipient or fee payer.');
  }
  return { origin: origin.origin, recipient, feePayer };
}

export async function assertTestnetFeePayer(expected: string, send: MirrorNodeReader) {
  const url = blockyTestnetOrigin + '/supported';
  const response = await send(new Request(url, { redirect: 'error', credentials: 'omit',
    signal: AbortSignal.timeout(6000), headers: { accept: 'application/json' } }));
  const reply = response.ok && !response.redirected && (!response.url || response.url === url)
    ? await readJsonFields(response, 16 * 1024) : null;
  const kinds = (reply?.get('kinds')?.children ?? []).map(fields)
    .filter(kind => kind?.get('network')?.value === network && kind.get('scheme')?.value === 'exact' &&
      kind.get('x402Version')?.value === 2);
  const extra = fields(kinds[0]?.get('extra'));
  const methods = extra?.get('assetTransferMethods');
  if (kinds.length !== 1 || extra?.get('feePayer')?.value !== expected ||
      (methods !== undefined && !methods.children?.some(method => method.value === 'cryptoTransfer'))) {
    throw new Error('The Blocky402 Testnet fee-payer pin is not ready.');
  }
}

export function initializeTestnetMarket(db: DatabaseSync) {
  const marker = db.prepare('PRAGMA application_id').get()?.application_id;
  if (marker !== testnetMarketApplicationId) {
    if (marker !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()) {
      throw new Error('Use a dedicated Testnet market database.');
    }
    db.exec(`PRAGMA application_id=${testnetMarketApplicationId};`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS testnet_json_orders (
      order_id TEXT PRIMARY KEY NOT NULL,
      buyer_sha256 TEXT NOT NULL,
      request_sha256 TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      result TEXT NOT NULL
    );
  `);
}

function openTestnetMarket(file: string) {
  const directory = dirname(file);
  const owner = process.getuid?.();
  const dir = lstatSync(directory);
  if (!isAbsolute(file) || !dir.isDirectory() || owner === undefined || dir.uid !== owner || dir.mode & 0o077) {
    throw new Error('Use an absolute Testnet database path with an owner-only parent directory.');
  }
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== owner || stat.mode & 0o077) throw new Error('Expected owner-only SQLite storage.');
  } finally { closeSync(fd); }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    initializeTestnetMarket(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function normalize(document: string) {
  const work = spawnSync('python3', ['-B', '-m', 'workers.local.json_normalize'], {
    cwd: root, env: {}, input: document, encoding: 'utf8', timeout: 3500, maxBuffer: 150 * 1024,
  });
  if (work.error || work.status !== 0) throw new Error('JSON worker failed.');
  const result = JSON.parse(work.stdout);
  if (result?.service_id !== service || result.version !== 1 || typeof result.valid !== 'boolean') {
    throw new Error('Invalid JSON worker response.');
  }
  if (result.valid && (typeof result.canonical_json !== 'string' || hash(result.canonical_json) !== result.canonical_sha256)) {
    throw new Error('Invalid JSON worker digest.');
  }
  return result as { valid: boolean };
}

export function testnetMarketHandler(
  db: DatabaseSync, config: Config, facilitator: Facilitator, mirror: MirrorNodeReader,
  clock = () => Math.floor(Date.now() / 1000), execute = normalize,
) {
  initializeTestnetMarket(db);
  const resource = '/api/testnet/json';
  const findOrder = db.prepare('SELECT * FROM testnet_json_orders WHERE order_id=?');
  const lookup = (id: string) => findOrder.get(id) as Row | undefined;
  const paymentUrl = (id: string) => `${config.origin}${resource}/orders/${id}/payment`;
  const resultUrl = (id: string) => `${config.origin}${resource}/orders/${id}/result`;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== config.origin || url.search || url.hash) return missing();
    const path = url.pathname;
    if (path === resource + '/offer' && request.method === 'GET') {
      return json({ version: 1, service_id: service, network, asset, amount_atomic: price,
        quote_url: config.origin + resource + '/quotes', fee_payer: config.feePayer, recipient: config.recipient,
        settlement_confirmation: 'testnet-mirror', live_mainnet_purchase: false });
    }
    const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) return json({error: 'unauthorized'}, 401);
    const buyer = hash(token);
    const sameBuyer = (row: Row) => timingSafeEqual(Buffer.from(row.buyer_sha256), Buffer.from(buyer));
    if (path === resource + '/quotes' && request.method === 'POST') {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
        return json({error: 'expected_json'}, 415);
      }
      const input = request.body ? await readJsonObject(request.body, maxBodyBytes).catch(() => null) : null;
      const field = (name: string) => input?.get(name)?.value;
      const id = field('order_id');
      const ceiling = field('max_amount_atomic');
      const document = field('document');
      if (input?.size !== 7 || field('version') !== 1 || field('service_id') !== service ||
          field('network') !== network || field('asset') !== asset || typeof id !== 'string' || orderIdPattern.exec(id)?.[0] !== id ||
          !positiveTinybar(ceiling) || typeof document !== 'string' || !document.isWellFormed()) {
        return json({error: 'invalid_testnet_order'}, 400);
      }
      if (BigInt(ceiling) < BigInt(price)) return json({error: 'budget_below_price'}, 422);
      const fingerprint = hash(JSON.stringify([id, document, ceiling]));
      let row = lookup(id);
      let created = false;
      if (!row) {
        const used = db.prepare('SELECT count(*) AS total FROM testnet_json_orders').get()?.total;
        if (typeof used !== 'number' || used >= maxOrders) return json({error: 'testnet_order_limit'}, 503);
        const result = execute(document);
        if (!result.valid) return json({error: 'invalid_json_document'}, 422);
        created = db.prepare(`INSERT OR IGNORE INTO testnet_json_orders
          SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM testnet_json_orders) < ?`)
          .run(id, buyer, fingerprint, clock() + quoteSeconds, JSON.stringify(result), maxOrders).changes === 1;
        row = lookup(id);
        if (!row) return json({error: 'testnet_order_limit'}, 503);
      }
      if (!row || !sameBuyer(row)) return missing();
      if (row.request_sha256 !== fingerprint) return json({error: 'order_id_conflict'}, 409);
      if (clock() >= row.expires_at) return json({error: 'quote_expired'}, 410);
      return json({order_id: id, service_id: service, network, asset, amount_atomic: price, status: 'quoted',
        expires_at_unix_s: row.expires_at, payment_url: paymentUrl(id), result_url: resultUrl(id)}, created ? 201 : 200);
    }

    const orderPath = /^\/api\/testnet\/json\/orders\/(tn_[a-zA-Z0-9_-]{1,61})\/(payment|result)$/.exec(path);
    if (!orderPath) return missing();
    const [, id, endpoint] = orderPath;
    const row = lookup(id);
    if (!row || !sameBuyer(row)) return missing();
    const quote = { orderId: id, resourceUrl: paymentUrl(id), network, asset, amountAtomic: price,
      recipient: config.recipient, feePayer: config.feePayer } as const;
    if (endpoint === 'payment' && request.method === 'POST' && request.body === null) {
      if (clock() >= row.expires_at) return json({error: 'quote_expired'}, 410);
      const guarded: Facilitator = {
        verify: async (proof, terms) => {
          const checked = await facilitator.verify(proof, terms);
          return clock() < row.expires_at ? checked : null;
        },
        settle: (proof, terms) => {
          if (clock() >= row.expires_at) throw new Error('Testnet order expired.');
          return facilitator.settle(proof, terms);
        },
      };
      return createPaymentEndpoint(quote, guarded, db)(request);
    }
    if (endpoint !== 'result' || request.method !== 'GET' || clock() >= row.expires_at + maxResultAge) return missing();
    // A quote without a payment attempt has no payment tables or receipt.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='payment_attempts'").get()) return missing();
    const receipt = await reconcilePayment(db, id, mirror, network);
    if (!receipt) return missing();
    if (receipt.status !== 'settled') return json({status: 'pending_reconciliation', order_id: id, network}, 202);
    if (receipt.network !== network || receipt.recipient !== config.recipient || receipt.amount_atomic !== price) return missing();
    return json({order_id: id, network, result: JSON.parse(row.result), receipt});
  };
}

export function createTestnetMarketServer(config: Config, handle: ReturnType<typeof testnetMarketHandler>) {
  let windowMinute = -1;
  const traffic = new Map<string, number>();
  function quota(group: string, claimedPeer: string) {
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== windowMinute) { windowMinute = minute; traffic.clear(); }
    const peer = isIP(claimedPeer) ? claimedPeer : 'loopback';
    const total = traffic.get(group) ?? 0;
    const key = group + '/' + peer;
    const count = traffic.get(key) ?? 0;
    const [globalCap, peerCap] = group === 'quote' ? [12, 3] : group === 'payment' ? [48, 12] : [120, 45];
    if (total >= globalCap || count >= peerCap) return false;
    traffic.set(group, total + 1);
    traffic.set(key, count + 1);
    return true;
  }
  const server = createServer({ maxHeaderSize: 72 * 1024, headersTimeout: 5000,
    requestTimeout: 10000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    try {
      if (Object.values(req.headersDistinct).some(items => items?.length !== 1) ||
          req.headers.host?.toLowerCase() !== new URL(config.origin).host ||
          req.headers['transfer-encoding'] || !req.url?.startsWith('/') || req.url.startsWith('//')) {
        res.writeHead(400, {connection: 'close'}).end();
        return;
      }
      const size = req.headers['content-length'] ?? '0';
      if (!/^(?:0|[1-9]\d{0,6})$/.test(size) || Number(size) > maxBodyBytes ||
          (size !== '0' && (req.method !== 'POST' || req.url !== '/api/testnet/json/quotes'))) {
        res.writeHead(413, {connection: 'close'}).end();
        return;
      }
      const group = req.url === '/api/testnet/json/quotes' ? 'quote' : req.url.endsWith('/payment') ? 'payment' : 'status';
      if (!quota(group, req.headers['x-nogra-peer']?.toString() ?? '')) {
        res.writeHead(429, { 'cache-control': 'no-store', 'retry-after': '60', connection: 'close' }).end();
        return;
      }
      const chunks: Buffer[] = [];
      let seen = 0;
      for await (const chunk of req) {
        seen += chunk.length;
        if (seen > maxBodyBytes) { res.writeHead(413, { connection: 'close' }).end(); return; }
        chunks.push(chunk);
      }
      const response = await handle(new Request(config.origin + req.url, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: seen ? new Uint8Array(Buffer.concat(chunks)) : undefined,
      }));
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, { ...Object.fromEntries(response.headers), 'cache-control': 'no-store',
        'content-length': body.length });
      res.end(body);
    } catch { res.writeHead(503, { 'cache-control': 'no-store' }).end(); }
  });
  server.maxHeadersCount = 0;
  server.on('checkContinue', (_req, res) => res.writeHead(417, {connection: 'close'}).end());
  server.on('checkExpectation', (_req, res) => res.writeHead(417, {connection: 'close'}).end());
  return server;
}

if (invokedDirectly(import.meta)) {
  const [file, port, ...extra] = process.argv.slice(2);
  try {
    if (!file || extra.length || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error();
    const config = testnetMarketConfig(process.env);
    const resolveKey = createTestnetAccountKeyResolver(fetch);
    await assertTestnetFeePayer(config.feePayer, fetch);
    if (!await resolveKey(config.recipient, network)) throw new Error('Testnet recipient could not be verified.');
    const db = openTestnetMarket(resolve(file));
    const facilitator = createBlocky402TestnetFacilitator(resolveKey, fetch);
    const server = createTestnetMarketServer(config, testnetMarketHandler(db, config, facilitator, fetch));
    server.once('close', () => db.close());
    server.once('error', () => { db.close(); process.exitCode = 1; });
    server.listen(Number(port), '127.0.0.1');
  } catch {
    console.error('Testnet market startup failed. Check the origin, verified Testnet recipient, Blocky402 fee-payer pin, port, and private database.');
    process.exitCode = 1;
  }
}

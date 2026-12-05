import { createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createMainnetAccountKeyResolver, isCanonicalAccountId } from '../packages/payments/account-key.ts';
import { createPaymentEndpoint, type Facilitator, storedPaymentReplay } from '../packages/payments/adapter.ts';
import { createBlocky402Facilitator } from '../packages/payments/hosted-facilitator.ts';
import { facilitatorPreflight } from '../packages/payments/facilitator-discovery.ts';
import { verifyBuyerExpense } from '../packages/payments/buyer-expense.ts';
import { type MirrorNodeReader, mirrorTransactionId } from '../packages/payments/mirror.ts';
import { positiveTinybar } from '../packages/payments/tinybar.ts';
import { fields, readJsonFields, readJsonObject } from '../packages/payments/json-response.ts';
import { createMarketServer, openMarketDatabase } from './market-http.ts';
import { invokedDirectly } from './node-entrypoint.ts';

import { hostedApplicationId, hostedRevenueReport } from './hosted-revenue.ts';

const network = 'hedera:mainnet';
const asset = '0.0.0';
const model = 'openrouter-haiku45';
const resource = '/api/mainnet/inference';
const reserveMicroUsd = 20_000n;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const missing = () => json({ error: 'not_found' }, 404);
const run = promisify(execFile);
type Row = {
  order_id: string;
  buyer_digest: string;
  buyer_account: string;
  recipient: string;
  fee_payer: string;
  amount_atomic: string;
  request_hash: string;
  checkout_until: number;
  price_valid_until: number;
  verified_tx: string | null;
  consensus_timestamp: string | null;
  mirror_url: string | null;
};
type Config = {
  origin: string;
  recipient: string;
  feePayer: string;
  amount: string;
  priceValidUntil: number;
  budget: bigint;
};
type Delivered = {
  version: number;
  service_id: string;
  order_id: string;
  model: string;
  output_text: string;
  output_sha256: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

export function initializeHostedMarket(db: DatabaseSync) {
  const marker = db.prepare('PRAGMA application_id').get()?.application_id;
  if (marker !== hostedApplicationId) {
    if (marker !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()) {
      throw new Error('Use a dedicated Mainnet hosted inference database.');
    }
    db.exec('PRAGMA application_id=' + hostedApplicationId);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS hosted_orders (
    order_id TEXT PRIMARY KEY NOT NULL, model TEXT NOT NULL, prompt TEXT NOT NULL, max_output_tokens INTEGER NOT NULL,
    amount_atomic TEXT NOT NULL, recipient TEXT NOT NULL, price_valid_until INTEGER NOT NULL, buyer_digest TEXT NOT NULL,
    buyer_account TEXT NOT NULL, fee_payer TEXT NOT NULL, payment_url TEXT NOT NULL, checkout_until INTEGER NOT NULL, request_hash TEXT NOT NULL,
    verified_tx TEXT UNIQUE, consensus_timestamp TEXT, mirror_url TEXT, delivered_digest TEXT, public_sale INTEGER DEFAULT 0, next_check INTEGER NOT NULL DEFAULT 0
  )`);
}

function validateConfig(env: NodeJS.ProcessEnv): Config {
  const origin = new URL(env.NOGRA_HOSTED_ORIGIN ?? '');
  const {
    NOGRA_HOSTED_RECIPIENT: recipient,
    NOGRA_HOSTED_FEE_PAYER: feePayer,
    NOGRA_HOSTED_PRICE_TINYBAR: amount,
    NOGRA_HOSTED_MIN_TINYBAR: minimum,
    NOGRA_HOSTED_BUDGET_MICROUSD: budget,
  } = env;
  const priceValidUntil = Number(env.NOGRA_HOSTED_PRICE_VALID_UNTIL);
  if (
    origin.protocol !== 'https:' || origin.origin !== env.NOGRA_HOSTED_ORIGIN || !isCanonicalAccountId(recipient) ||
    !isCanonicalAccountId(feePayer) || recipient === feePayer || !positiveTinybar(amount) ||
    !positiveTinybar(minimum) ||
    BigInt(amount) < BigInt(minimum) || !positiveTinybar(budget) || BigInt(budget) < reserveMicroUsd ||
    !Number.isSafeInteger(priceValidUntil) || priceValidUntil > Math.floor(Date.now() / 1000) + 900 ||
    !env.NOGRA_OPENROUTER_KEY
  ) throw new Error('Invalid hosted market configuration');
  return { origin: origin.origin, recipient, feePayer, amount, budget: BigInt(budget), priceValidUntil };
}

// These are metadata reads. The supplier credential is sent only to its fixed key endpoint.
export async function assertSupplierReady(key: string, read: MirrorNodeReader = fetch) {
  async function metadata(path: string, authenticated = false) {
    const url = 'https://openrouter.ai' + path;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (authenticated) headers.authorization = 'Bearer ' + key;
    const response = await read(
      new Request(url, { headers, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(6000) }),
    );
    if (response.url && response.url !== url) throw new Error('Supplier origin mismatch');
    return fields((await readJsonFields(response, 128 * 1024))?.get('data'));
  }
  const route = await metadata('/api/v1/models/anthropic/claude-haiku-4.5/endpoints');
  const matches = route?.get('endpoints')?.children?.map(fields).filter((endpoint) => {
    const price = fields(endpoint?.get('pricing'));
    return endpoint?.get('tag')?.value === 'anthropic' && endpoint.get('status')?.value === 0 &&
      price?.get('prompt')?.value === '0.000001' && price.get('completion')?.value === '0.000005' &&
      [undefined, '0'].includes(price.get('request')?.value);
  });
  const account = await metadata('/api/v1/key', true);
  const remaining = account?.get('limit_remaining');
  if (
    route?.get('id')?.value !== 'anthropic/claude-haiku-4.5' || matches?.length !== 1 ||
    !account || !remaining || !(remaining.type === 'null' ||
      (remaining.type === 'number' && remaining.value >= Number(reserveMicroUsd) / 1_000_000))
  ) {
    throw new Error('Hosted upstream unavailable');
  }
}

// Operator-only classification, after independently verifying the buyer's identity and approving publication.
export function publishIndependentSale(db: DatabaseSync, id: string, tx: string, buyer: string, owned: string[]) {
  if (
    !owned.length || !owned.every(isCanonicalAccountId) || !isCanonicalAccountId(buyer) || owned.includes(buyer) ||
    !mirrorTransactionId(tx)
  ) throw new Error('Invalid independent sale classification.');
  const row = db.prepare('SELECT recipient FROM hosted_orders WHERE order_id=?').get(id);
  if (
    !row || !owned.includes(String(row.recipient)) || !db.prepare(`UPDATE hosted_orders SET public_sale=1
    WHERE order_id=? AND buyer_account=? AND verified_tx=? AND delivered_digest IS NOT NULL`).run(id, buyer, tx).changes
  ) {
    throw new Error('No matching delivered Mainnet sale.');
  }
}

export function hostedMarketHandler(
  db: DatabaseSync,
  config: Config,
  facilitatorFor: (buyer: string) => Facilitator,
  mirror: MirrorNodeReader,
  deliver: (orderId: string) => Promise<Delivered>,
  now = () => Math.floor(Date.now() / 1000),
) {
  initializeHostedMarket(db);
  const lookup = (id: string) => db.prepare('SELECT * FROM hosted_orders WHERE order_id=?').get(id) as Row | undefined;
  const active = () => config.priceValidUntil > now() + 180 && config.priceValidUntil <= now() + 900;
  const inFlight = new Map<string, Promise<Delivered>>();
  const urls = (id: string) => ({
    payment_url: config.origin + resource + '/orders/' + id + '/payment',
    result_url: config.origin + resource + '/orders/' + id + '/result',
  });
  const hasAttempts = () => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='payment_attempts'").get();
  const hasRoom = () => {
    const paid = hasAttempts() ? ' OR EXISTS (SELECT 1 FROM payment_attempts a WHERE a.order_id=o.order_id)' : '';
    const n = db.prepare('SELECT COUNT(*) AS n FROM hosted_orders o WHERE checkout_until>?' + paid).get(now())!;
    return (BigInt(String(n.n)) + 1n) * reserveMicroUsd <= config.budget;
  };
  async function deliverVerified(row: Row): Promise<Response> {
    const id = row.order_id;
    const attempt = db.prepare('SELECT transaction_id FROM payment_attempts WHERE order_id=?').get(id);
    if (!attempt) return missing();
    const tx = String(attempt.transaction_id);
    if (row.verified_tx !== tx) {
      const proof = await verifyBuyerExpense(
        {
          network,
          asset,
          orderId: id,
          memo: id,
          buyerAccount: row.buyer_account,
          payTo: row.recipient,
          feePayer: row.fee_payer,
          amountAtomic: row.amount_atomic,
          maxTinybar: row.amount_atomic,
          transactionId: tx,
        },
        tx,
        mirror,
      );
      if (proof.status !== 'confirmed') return json({ order_id: id, status: 'pending_mainnet_confirmation' }, 202);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("UPDATE payment_attempts SET status='settled' WHERE order_id=? AND transaction_id=?").run(id, tx);
        db.prepare('UPDATE hosted_orders SET verified_tx=?,consensus_timestamp=?,mirror_url=? WHERE order_id=?')
          .run(tx, proof.evidence.consensus_timestamp, proof.evidence.ref, id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    if (
      row.price_valid_until <= now() && active() && config.amount === row.amount_atomic &&
      config.recipient === row.recipient
    ) {
      // Only renew the supplier rate. The settled buyer price and receiving account stay immutable.
      db.prepare('UPDATE hosted_orders SET price_valid_until=? WHERE order_id=? AND verified_tx=?')
        .run(config.priceValidUntil, id, tx);
    }
    try {
      let work = inFlight.get(id);
      if (!work) {
        work = deliver(id).finally(() => inFlight.delete(id));
        inFlight.set(id, work);
      }
      const result = await work;
      if (
        result.version !== 2 || result.service_id !== 'text-inference' || result.order_id !== id ||
        result.model !== model ||
        typeof result.output_text !== 'string' || !result.output_text.trim() ||
        result.output_sha256 !== hash(result.output_text)
      ) {
        throw new Error('Invalid worker output');
      }
      db.prepare('UPDATE hosted_orders SET delivered_digest=? WHERE order_id=? AND verified_tx=?').run(
        result.output_sha256,
        id,
        tx,
      );
      return json({
        order_id: id,
        network,
        result,
        receipt: {
          network,
          asset,
          order_id: id,
          recipient: row.recipient,
          transaction_id: tx,
          amount_atomic: row.amount_atomic,
          status: 'settled',
        },
      });
    } catch {
      return json({ order_id: id, status: 'delivery_requires_reconciliation' }, 503);
    }
  }
  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== config.origin || url.search || url.hash) return missing();
    const path = url.pathname;
    if (request.method === 'GET' && path === resource + '/revenue') return json(hostedRevenueReport(db));
    if (request.method === 'GET' && path === resource + '/offer') {
      return json({
        version: 1,
        network,
        asset,
        service_id: 'text-inference',
        model,
        upstream_model: 'anthropic/claude-haiku-4.5',
        amount_atomic: config.amount,
        recipient: config.recipient,
        fee_payer: config.feePayer,
        available: active() && hasRoom(),
        quote_url: config.origin + resource + '/quotes',
        price_valid_until_unix_s: config.priceValidUntil,
      });
    }
    const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) return json({ error: 'unauthorized' }, 401);
    const digest = hash(token);
    const sameBuyer = (row: Row) => timingSafeEqual(Buffer.from(row.buyer_digest), Buffer.from(digest));
    if (request.method === 'POST' && path === resource + '/quotes') {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
        return json({ error: 'expected_json' }, 415);
      }
      const data = request.body && await readJsonObject(request.body, 32 * 1024).catch(() => null);
      const field = (key: string) => data?.get(key)?.value;
      const id = field('order_id'),
        prompt = field('prompt'),
        max = field('max_output_tokens'),
        ceiling = field('max_amount_atomic');
      const buyer = field('buyer_account');
      if (
        data?.size !== 10 || field('network') !== network || field('asset') !== asset || field('version') !== 2 ||
        field('service_id') !== 'text-inference' || field('model') !== model || typeof id !== 'string' ||
        !/^mn_[a-zA-Z0-9_-]{1,61}$/.test(id) || typeof prompt !== 'string' || !prompt.isWellFormed() ||
        !prompt.trim() || Buffer.byteLength(prompt) > 8192 || !Number.isInteger(max) || max < 1 || max > 256 ||
        !isCanonicalAccountId(buyer) || [config.recipient, config.feePayer].includes(buyer) || !positiveTinybar(ceiling)
      ) {
        return json({ error: 'invalid_hosted_order' }, 400);
      }
      const fingerprint = hash(JSON.stringify([model, prompt, max, buyer, ceiling]));
      let row = lookup(id), created = false;
      if (!row) {
        if (BigInt(ceiling) < BigInt(config.amount)) return json({ error: 'budget_below_price' }, 422);
        db.exec('BEGIN IMMEDIATE');
        try {
          row = lookup(id);
          if (
            !row && active() && hasRoom() && Number(db.prepare('SELECT count(*) n FROM hosted_orders').get()?.n) < 1024
          ) {
            db.prepare(`INSERT INTO hosted_orders (order_id,model,prompt,max_output_tokens,amount_atomic,recipient,
              price_valid_until,buyer_digest,buyer_account,fee_payer,payment_url,checkout_until,request_hash)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
              id,
              model,
              prompt,
              max,
              config.amount,
              config.recipient,
              config.priceValidUntil,
              digest,
              buyer,
              config.feePayer,
              urls(id).payment_url,
              now() + 120,
              fingerprint,
            );
            row = lookup(id);
            created = true;
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        if (!row) return json({ error: 'hosted_capacity_unavailable' }, 503);
      }
      if (!sameBuyer(row)) return missing();
      if (fingerprint !== row.request_hash) return json({ error: 'order_id_conflict' }, 409);
      if (now() >= row.checkout_until) return json({ error: 'quote_expired' }, 410);
      return json({
        version: 2,
        service_id: 'text-inference',
        network,
        asset,
        model,
        order_id: id,
        amount_atomic: row.amount_atomic,
        expires_at_unix_s: row.checkout_until,
        ...urls(id),
      }, created ? 201 : 200);
    }
    const orderPath = /^\/api\/mainnet\/inference\/orders\/(mn_[a-zA-Z0-9_-]{1,61})\/(payment|result)$/.exec(path);
    if (!orderPath) return missing();
    const [, id, endpoint] = orderPath;
    const row = lookup(id);
    if (!row || !sameBuyer(row)) return missing();
    if (endpoint === 'payment' && request.method === 'POST' && !request.body) {
      const replay = storedPaymentReplay(db, id, request);
      if (replay) return replay;
      const usable = () =>
        now() < row.checkout_until && row.price_valid_until > now() + 55 &&
        row.fee_payer === config.feePayer && row.recipient === config.recipient && row.amount_atomic === config.amount;
      if (!usable()) return json({ error: 'quote_expired' }, 410);
      const f = facilitatorFor(row.buyer_account);
      const guarded: Facilitator = {
        verify: async (proof, terms) => {
          const result = await f.verify(proof, terms);
          return usable() ? result : null;
        },
        settle: (proof, terms) => {
          if (!usable()) throw new Error('Order expired');
          return f.settle(proof, terms);
        },
      };
      return createPaymentEndpoint(
        {
          orderId: id,
          resourceUrl: urls(id).payment_url,
          network,
          asset,
          amountAtomic: row.amount_atomic,
          recipient: row.recipient,
          feePayer: row.fee_payer,
        },
        guarded,
        db,
      )(request);
    }
    if (endpoint !== 'result' || request.method !== 'GET' || !hasAttempts()) return missing();
    return deliverVerified(row);
  };
  async function recoverOne() {
    if (!hasAttempts()) return;
    const row = db.prepare(`SELECT o.* FROM hosted_orders o JOIN payment_attempts a USING(order_id)
      WHERE o.delivered_digest IS NULL AND o.next_check<=? ORDER BY o.next_check, o.order_id LIMIT 1`).get(now()) as
      | Row
      | undefined;
    if (!row) return;
    // A restart re-enters by order ID. The worker's durable spend claim prevents a second generation.
    db.prepare('UPDATE hosted_orders SET next_check=? WHERE order_id=?').run(now() + 30, row.order_id);
    await deliverVerified(row);
  }
  return Object.assign(handle, { recoverOne });
}

if (invokedDirectly(import.meta)) {
  try {
    const [action, file, ...args] = process.argv.slice(2);
    if (!file || !['serve', 'publish-independent'].includes(action)) throw new Error();
    const db = openMarketDatabase(file, initializeHostedMarket);
    if (action === 'publish-independent') {
      const [id, tx, buyer, ...owned] = args;
      publishIndependentSale(db, id, tx, buyer, owned);
      db.close();
    } else {
      const [port] = args;
      if (args.length !== 1 || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error();
      const config = validateConfig(process.env);
      const resolveKey = createMainnetAccountKeyResolver(fetch);
      if (
        !await resolveKey(config.recipient, network) ||
        (await facilitatorPreflight(config.feePayer)).status !== 'matched'
      ) {
        throw new Error();
      }
      const facilitatorFor = (buyer: string) =>
        createBlocky402Facilitator(
          (account, chain) => account === buyer ? resolveKey(account, chain) : Promise.resolve(null),
          fetch,
        );
      await assertSupplierReady(process.env.NOGRA_OPENROUTER_KEY!);
      facilitatorFor(config.recipient); // Validate the facilitator credential before accepting orders.
      const worker = fileURLToPath(new URL('../workers/local/hosted_delivery.py', import.meta.url));
      const deliver = async (id: string) => {
        const { stdout } = await run('python3', ['-I', '-B', worker, file, id], {
          timeout: 38_000,
          maxBuffer: 256 * 1024,
          env: {
            PATH: process.env.PATH,
            NOGRA_OPENROUTER_KEY: process.env.NOGRA_OPENROUTER_KEY,
            NOGRA_HOSTED_MIN_TINYBAR: process.env.NOGRA_HOSTED_MIN_TINYBAR,
            NOGRA_HOSTED_BUDGET_MICROUSD: process.env.NOGRA_HOSTED_BUDGET_MICROUSD,
          },
        });
        return JSON.parse(stdout).result as Delivered;
      };
      const handle = hostedMarketHandler(db, config, facilitatorFor, fetch, deliver);
      const server = createMarketServer(config, handle, resource + '/quotes');
      let recovering = false;
      const timer = setInterval(async () => {
        if (recovering) return;
        recovering = true;
        try {
          await handle.recoverOne();
        } catch {
          console.error('Hosted invoice recovery deferred.');
        } finally {
          recovering = false;
        }
      }, 5000);
      timer.unref();
      server.once('close', () => {
        clearInterval(timer);
        db.close();
      });
      server.listen(Number(port), '127.0.0.1');
    }
  } catch {
    console.error('Hosted market command failed. Check private configuration, evidence, and Mainnet readiness.');
    process.exitCode = 1;
  }
}

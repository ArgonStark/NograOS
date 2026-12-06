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
import { readJsonObject } from '../packages/payments/json-response.ts';
import { createMarketServer, openMarketDatabase } from './market-http.ts';
import { invokedDirectly } from './node-entrypoint.ts';

import { canonicalModel, inspectSupply, legacyAlias, readRoster, type Supply } from './hosted-roster.ts';
import { hostedApplicationId, hostedRevenueReport } from './hosted-revenue.ts';

import {
  claimWindow,
  directChannel,
  directProof,
  readPublishedRates,
  rateAt,
  pricedPolicy,
  type PublishedRates,
  rateUrl,
} from './hosted-direct.ts';

const network = 'hedera:mainnet';
const asset = '0.0.0';

const resource = '/api/mainnet/inference';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const missing = () => json({ error: 'not_found' }, 404);
const run = promisify(execFile);
type Row = {
  model: string;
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
  direct?: { daily: bigint; rates?: PublishedRates };
  supply?: Supply[];
  ready?: Set<string>;
};
type Delivered = {
  version: number;
  service_id: string;
  order_id: string;
  model: string;
  output_text: string;
  output_sha256: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
};

export function initializeHostedMarket(db: DatabaseSync) {
  const marker = db.prepare('PRAGMA application_id').get()?.application_id;
  if (marker !== hostedApplicationId) {
    if (
      marker !== 0 ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
        .get()
    ) {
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
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (version === 0) {
      db.exec(
        'ALTER TABLE hosted_orders ADD COLUMN policy_generation INTEGER NOT NULL DEFAULT 0',
      );
      db.exec(
        `CREATE TABLE hosted_quote_policies (order_id TEXT PRIMARY KEY NOT NULL REFERENCES hosted_orders(order_id),
        policy_json TEXT NOT NULL, policy_sha256 TEXT NOT NULL, reserve_microusd INTEGER NOT NULL)`,
      );
      db.exec('PRAGMA user_version=1');
    } else if (version !== 1) {
      throw new Error('Unsupported hosted market version');
    }
    // Rows newly created by a temporarily rolled-back #193 have no policy snapshot and keep generation zero.
    const missing = ' FROM hosted_orders o LEFT JOIN hosted_quote_policies p USING(order_id) WHERE p.order_id IS NULL';
    if (
      db.prepare(
        'SELECT 1' + missing +
          ' AND (o.model<>? OR o.policy_generation<>0) LIMIT 1',
      ).get(legacyAlias)
    ) {
      throw new Error('Incomplete hosted model invoice');
    }
    const amounts = db.prepare('SELECT DISTINCT o.amount_atomic' + missing)
      .all().map((row) => String(row.amount_atomic));
    for (
      const terms of amounts.length ? readRoster(['--legacy', ...amounts]) : []
    ) {
      db.prepare(
        'INSERT INTO hosted_quote_policies SELECT o.order_id,?,?,?' + missing +
          ' AND o.amount_atomic=?',
      )
        .run(
          terms.policy_json,
          terms.policy_sha256,
          terms.reserve_microusd,
          terms.amount_atomic,
        );
    }
    db.exec(`CREATE TABLE IF NOT EXISTS hosted_native_invoices (
      order_id TEXT PRIMARY KEY NOT NULL REFERENCES hosted_orders(order_id), issued INTEGER NOT NULL,
      claim_by INTEGER NOT NULL, candidate TEXT, proof TEXT, transaction_id TEXT UNIQUE,
      basis TEXT NOT NULL)`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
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
  const mode = env.NOGRA_HOSTED_PAYMENT_CHANNEL ?? 'x402';
  const direct = mode === directChannel;
  const daily = env.NOGRA_HOSTED_DAILY_MICROUSD;
  const priceValidUntil = direct ? 0 : Number(env.NOGRA_HOSTED_PRICE_VALID_UNTIL);
  if (
    origin.protocol !== 'https:' || origin.origin !== env.NOGRA_HOSTED_ORIGIN ||
    !isCanonicalAccountId(recipient) ||
    (!direct && (!isCanonicalAccountId(feePayer) || recipient === feePayer)) ||
    (!direct && mode !== 'x402') ||
    (direct && (!positiveTinybar(daily) || BigInt(daily!) > 500000n ||
      !positiveTinybar(budget) || BigInt(budget!) > 5000000n ||
      BigInt(daily!) > BigInt(budget!) || !env.NOGRA_HOSTED_MODEL_ROSTER)) ||
    (!env.NOGRA_HOSTED_MODEL_ROSTER && !positiveTinybar(amount)) ||
    !positiveTinybar(minimum) ||
    (amount !== undefined &&
      (!positiveTinybar(amount) || BigInt(amount) < BigInt(minimum))) ||
    !positiveTinybar(budget) ||
    !Number.isSafeInteger(priceValidUntil) ||
    priceValidUntil > Math.floor(Date.now() / 1000) + 900 ||
    !env.NOGRA_OPENROUTER_KEY
  ) throw new Error('Invalid hosted market configuration');
  const manifest = env.NOGRA_HOSTED_MODEL_ROSTER;
  if (manifest && !env.NOGRA_HOSTED_MODEL_CATALOG) {
    throw new Error('A local model catalog is required');
  }
  const supply = readRoster(
    manifest ? [manifest, env.NOGRA_HOSTED_MODEL_CATALOG!, minimum!] : ['--legacy', amount!],
  );
  return {
    origin: origin.origin,
    recipient,
    feePayer: direct ? recipient : feePayer!,
    direct: direct ? { daily: BigInt(daily!) } : undefined,
    amount: supply[0].amount_atomic,
    budget: BigInt(budget),
    priceValidUntil,
    supply,
  };
}

// Operator-only classification, after independently verifying the buyer's identity and approving publication.
export function publishIndependentSale(
  db: DatabaseSync,
  id: string,
  tx: string,
  buyer: string,
  owned: string[],
) {
  if (
    !owned.length || !owned.every(isCanonicalAccountId) ||
    !isCanonicalAccountId(buyer) || owned.includes(buyer) ||
    !mirrorTransactionId(tx)
  ) throw new Error('Invalid independent sale classification.');
  const row = db.prepare('SELECT recipient FROM hosted_orders WHERE order_id=?')
    .get(id);
  if (
    !row || !owned.includes(String(row.recipient)) ||
    !db.prepare(`UPDATE hosted_orders SET public_sale=1
    WHERE order_id=? AND buyer_account=? AND verified_tx=? AND delivered_digest IS NOT NULL`)
      .run(id, buyer, tx).changes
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
  const supply = config.supply ?? readRoster(['--legacy', config.amount]);
  const getNative = (id: string) =>
    db.prepare('SELECT * FROM hosted_native_invoices WHERE order_id=?').get(
      id,
    ) as {
      issued: number;
      claim_by: number;
      candidate: string | null;
      proof: string | null;
      transaction_id: string | null;
      basis: string;
    } | undefined;
  function termsAt(at: number) {
    const snapshot = config.direct?.rates;
    const rate = rateAt(snapshot, at);
    const priceUntil = config.direct
      ? (rate && snapshot ? Math.min(rate.expires, snapshot.freshUntil) : 0)
      : config.priceValidUntil;
    // Leave at least 30 seconds for an owner to review and submit a native transfer.
    const active = config.direct ? priceUntil >= at + 30 : priceUntil > at + 180 && priceUntil <= at + 900;
    return {
      active, priceUntil,
      checkoutUntil: config.direct ? Math.min(at + 120, priceUntil) : at + 120,
      policies: rate ? supply.map(p => pricedPolicy(p, rate)) : supply,
      basis: rate ? {
        exchange_rate_url: rateUrl,
        cent_equivalent: rate.cents,
        hbar_equivalent: rate.hbars,
        rate_expiration_unix_s: rate.expires,
        fee_policy: 'buyer_pays_network_fee_separately',
      } : undefined,
    };
  }
  const ready = (policy: Supply) => config.ready === undefined || config.ready.has(policy.model);
  const lookup = (id: string) =>
    db.prepare('SELECT * FROM hosted_orders WHERE order_id=?').get(id) as
      | Row
      | undefined;
  const inFlight = new Map<string, Promise<Delivered>>();
  const urls = (id: string) => ({
    payment_url: config.origin + resource + '/orders/' + id + '/payment',
    result_url: config.origin + resource + '/orders/' + id + '/result',
  });
  const hasAttempts = () =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='payment_attempts'")
      .get();
  const reserved = (daily = false, exclude = '') => {
    const attempts = hasAttempts() ? ' OR EXISTS (SELECT 1 FROM payment_attempts a WHERE a.order_id=o.order_id)' : '';
    const sql = `SELECT COALESCE(SUM(p.reserve_microusd),0) held FROM hosted_orders o
      JOIN hosted_quote_policies p USING(order_id) LEFT JOIN hosted_native_invoices n USING(order_id)
      WHERE o.order_id<>? AND (o.checkout_until>? OR n.claim_by>? OR n.proof IS NOT NULL ${attempts})`;
    const args = [exclude, now(), now()];
    if (daily) args.push(now() - 86400);
    const row = db.prepare(
      sql + (daily ? ' AND COALESCE(n.issued,o.checkout_until-120)>?' : ''),
    ).get(...args)!;
    return BigInt(String(row.held));
  };
  const room = (p: Supply) =>
    reserved() + BigInt(p.reserve_microusd) <= config.budget &&
    (!config.direct ||
      reserved(true) + BigInt(p.reserve_microusd) <= config.direct.daily);
  async function deliverVerified(row: Row): Promise<Response> {
    const id = row.order_id;
    const native = getNative(id);
    const attempt = !native && hasAttempts()
      ? db.prepare(
        'SELECT transaction_id FROM payment_attempts WHERE order_id=?',
      ).get(id)
      : null;
    const tx = native?.transaction_id ?? native?.candidate ??
      attempt?.transaction_id;
    if (typeof tx !== 'string') return missing();
    if (native && !native.proof) {
      const confirmed = await directProof(
        { ...row, issued: native.issued },
        tx,
        mirror,
        now(),
      );
      if (!confirmed) {
        return now() >= native.claim_by
          ? json(
            { order_id: id, error: 'unverified_payment_contact_support' },
            410,
          )
          : json({ order_id: id, status: 'pending_mainnet_confirmation' }, 202);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (now() >= native.claim_by) {
          db.exec('ROLLBACK');
          return json({ error: 'unverified_payment_contact_support' }, 410);
        }
        const updated = db.prepare(
          'UPDATE hosted_native_invoices SET transaction_id=?,proof=? WHERE order_id=? AND candidate=? AND (transaction_id IS NULL OR transaction_id=?)',
        )
          .run(tx, JSON.stringify(confirmed), id, tx, tx);
        if (!updated.changes) throw Error();
        const reconciled = db.prepare(
          'UPDATE hosted_orders SET verified_tx=?,consensus_timestamp=?,mirror_url=? WHERE order_id=? AND (verified_tx IS NULL OR verified_tx=?)',
        )
          .run(tx, confirmed.consensus_timestamp, confirmed.mirror_url, id, tx);
        if (!reconciled.changes) throw new Error('Conflicting settled payment');
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
        return json({ error: 'transaction_conflict' }, 409);
      }
    } else if (!native && row.verified_tx !== tx) {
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
      if (proof.status !== 'confirmed') {
        return json(
          { order_id: id, status: 'pending_mainnet_confirmation' },
          202,
        );
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          "UPDATE payment_attempts SET status='settled' WHERE order_id=? AND transaction_id=?",
        ).run(id, tx);
        db.prepare(
          'UPDATE hosted_orders SET verified_tx=?,consensus_timestamp=?,mirror_url=? WHERE order_id=?',
        )
          .run(tx, proof.evidence.consensus_timestamp, proof.evidence.ref, id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    try {
      let work = inFlight.get(id);
      if (!work) {
        work = deliver(id).finally(() => inFlight.delete(id));
        inFlight.set(id, work);
      }
      const result = await work;
      if (
        result.version !== 2 || result.service_id !== 'text-inference' ||
        result.order_id !== id ||
        result.model !== row.model ||
        typeof result.output_text !== 'string' || !result.output_text.trim() ||
        result.output_sha256 !== hash(result.output_text)
      ) {
        throw new Error('Invalid worker output');
      }
      db.prepare(
        'UPDATE hosted_orders SET delivered_digest=? WHERE order_id=? AND verified_tx=?',
      ).run(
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
          payment_channel: native ? directChannel : 'x402',
        },
      });
    } catch {
      return json(
        { order_id: id, status: 'delivery_requires_reconciliation' },
        503,
      );
    }
  }
  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== config.origin || url.search || url.hash) {
      return missing();
    }
    const path = url.pathname;
    if (request.method === 'GET' && path === resource + '/revenue') {
      return json(hostedRevenueReport(db));
    }
    if (request.method === 'GET' && path === resource + '/offer') {
      const canIssue = Number(db.prepare('SELECT COUNT(*) n FROM hosted_orders').get()?.n) <
        1024;
      const terms = termsAt(now());
      const models = terms.policies.map((policy) => ({
        model: policy.model,
        amount_atomic: policy.amount_atomic,
        recipient: config.recipient,
        fee_payer: config.direct ? null : config.feePayer,
        payment_channel: config.direct ? directChannel : 'x402',
        ...(config.direct ? { price_basis: terms.basis } : {}),
        max_prompt_bytes: policy.max_prompt_bytes,
        max_output_tokens: policy.max_output_tokens,
        available: canIssue && terms.active && ready(policy) && room(policy),
        price_valid_until_unix_s: terms.priceUntil,
      }));
      return json({
        version: 1,
        network,
        asset,
        service_id: 'text-inference',
        seller: 'NograOS',
        prompt_processing: 'external',
        ...models[0],
        quote_url: config.origin + resource +
          (config.direct ? '/direct/quotes' : '/quotes'),
        models,
      });
    }
    const token = /^Bearer ([a-f0-9]{64})$/.exec(
      request.headers.get('authorization') ?? '',
    )?.[1];
    if (!token) return json({ error: 'unauthorized' }, 401);
    const digest = hash(token);
    const sameBuyer = (row: Row) => timingSafeEqual(Buffer.from(row.buyer_digest), Buffer.from(digest));
    if (
      request.method === 'POST' &&
      path === resource + (config.direct ? '/direct/quotes' : '/quotes')
    ) {
      if (
        request.headers.get('content-type')?.split(';')[0] !==
          'application/json'
      ) {
        return json({ error: 'expected_json' }, 415);
      }
      const data = request.body &&
        await readJsonObject(request.body, 32 * 1024).catch(() => null);
      const field = (key: string) => data?.get(key)?.value;
      const id = field('order_id'),
        prompt = field('prompt'),
        max = field('max_output_tokens'),
        ceiling = field('max_amount_atomic');
      const buyer = field('buyer_account');
      const model = field('model');
      if (
        data?.size !== 10 || field('network') !== network ||
        field('asset') !== asset || field('version') !== 2 ||
        field('service_id') !== 'text-inference' || typeof model !== 'string' ||
        model.length > 169 ||
        typeof id !== 'string' ||
        !/^mn_[a-zA-Z0-9_-]{1,61}$/.test(id) || typeof prompt !== 'string' ||
        !prompt.isWellFormed() ||
        !prompt.trim() || Buffer.byteLength(prompt) > 8192 ||
        !Number.isInteger(max) || max < 1 || max > 256 ||
        !isCanonicalAccountId(buyer) || !positiveTinybar(ceiling)
      ) {
        return json({ error: 'invalid_hosted_order' }, 400);
      }
      const fingerprint = (pinnedModel: string) => hash(JSON.stringify([pinnedModel, prompt, max, buyer, ceiling]));
      let row = lookup(id), created = false;
      if (!row) {
        const issued = now();
        const terms = termsAt(issued);
        const policy = terms.policies.find((p) => p.model === canonicalModel(model));
        if (
          !policy || [config.recipient, config.feePayer].includes(buyer) ||
          Buffer.byteLength(prompt) > policy.max_prompt_bytes ||
          max > policy.max_output_tokens
        ) return json({ error: 'invalid_hosted_order' }, 400);
        if (BigInt(ceiling) < BigInt(policy.amount_atomic)) {
          return json({ error: 'budget_below_price' }, 422);
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          row = lookup(id);
          if (
            !row && terms.active && ready(policy) && room(policy) &&
            Number(
                db.prepare('SELECT count(*) n FROM hosted_orders').get()?.n,
              ) < 1024
          ) {
            db.prepare(
              `INSERT INTO hosted_orders (order_id,model,prompt,max_output_tokens,amount_atomic,recipient,
              price_valid_until,buyer_digest,buyer_account,fee_payer,payment_url,checkout_until,request_hash,policy_generation)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
            ).run(
              id,
              policy.model,
              prompt,
              max,
              policy.amount_atomic,
              config.recipient,
              terms.priceUntil,
              digest,
              buyer,
              config.direct ? buyer : config.feePayer,
              urls(id).payment_url,
              terms.checkoutUntil,
              fingerprint(policy.model),
            );
            db.prepare('INSERT INTO hosted_quote_policies VALUES (?,?,?,?)')
              .run(
                id,
                policy.policy_json,
                policy.policy_sha256,
                policy.reserve_microusd,
              );
            if (config.direct) {
              db.prepare(
                'INSERT INTO hosted_native_invoices(order_id,issued,claim_by,basis) VALUES (?,?,?,?)',
              )
                .run(
                  id,
                  issued,
                  terms.checkoutUntil + claimWindow,
                  JSON.stringify(terms.basis),
                );
            }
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
      if (!!getNative(id) !== !!config.direct) {
        return json({ error: 'order_id_conflict' }, 409);
      }
      if (
        canonicalModel(row.model) !== canonicalModel(model) ||
        fingerprint(row.model) !== row.request_hash
      ) {
        return json({ error: 'order_id_conflict' }, 409);
      }
      if (now() >= row.checkout_until) {
        return json({ error: 'quote_expired' }, 410);
      }
      return json({
        version: 2,
        service_id: 'text-inference',
        network,
        asset,
        model: row.model,
        recipient: row.recipient,
        fee_payer: row.fee_payer,
        prompt_processing: 'external',
        order_id: id,
        amount_atomic: row.amount_atomic,
        expires_at_unix_s: row.checkout_until,
        ...(config.direct
          ? {
            payment_channel: directChannel,
            buyer_account: row.buyer_account,
            memo: id,
            price_basis: JSON.parse(getNative(id)!.basis),
            claim_by_unix_s: getNative(id)!.claim_by,
            claim_url: config.origin + resource + '/orders/' + id + '/claim',
            result_url: urls(id).result_url,
          }
          : { ...urls(id), payment_channel: 'x402' }),
      }, created ? 201 : 200);
    }
    const orderPath = /^\/api\/mainnet\/inference\/orders\/(mn_[a-zA-Z0-9_-]{1,61})\/(payment|claim|result)$/
      .exec(path);
    if (!orderPath) return missing();
    const [, id, endpoint] = orderPath;
    const row = lookup(id);
    if (!row || !sameBuyer(row)) return missing();
    const native = getNative(id);
    if (endpoint === 'claim' && request.method === 'POST' && native) {
      if (
        request.headers.get('content-type')?.split(';')[0] !==
          'application/json'
      ) return json({ error: 'expected_json' }, 415);
      const data = request.body &&
        await readJsonObject(request.body, 256).catch(() => null);
      const tx = data?.get('transaction_id')?.value;
      if (
        data?.size !== 1 || typeof tx !== 'string' || tx.length > 96 ||
        !mirrorTransactionId(tx) || !tx.startsWith(row.buyer_account + '@')
      ) {
        return json({ error: 'invalid_buyer_transaction' }, 400);
      }
      if (native.transaction_id && native.transaction_id !== tx) {
        return json({ error: 'transaction_conflict' }, 409);
      }
      if (native.candidate !== tx && now() >= native.claim_by) {
        return json({ error: 'claim_window_expired' }, 410);
      }
      if (!native.proof) {
        db.prepare(
          'UPDATE hosted_native_invoices SET candidate=? WHERE order_id=? AND proof IS NULL',
        ).run(tx, id);
      }
      return deliverVerified(row);
    }
    if (
      !native && endpoint === 'payment' && request.method === 'POST' &&
      !request.body
    ) {
      const replay = storedPaymentReplay(db, id, request);
      if (replay) return replay;
      const pin = db.prepare(
        `SELECT policy_json,policy_sha256 FROM hosted_quote_policies WHERE order_id=?
        AND json_extract(policy_json,'$.model')=? AND CAST(json_extract(policy_json,'$.amount_atomic') AS TEXT)=?
        AND json_extract(policy_json,'$.reserve_microusd')=reserve_microusd`,
      ).get(
        id,
        canonicalModel(row.model),
        row.amount_atomic,
      );
      if (
        !pin || typeof pin.policy_json !== 'string' ||
        hash(pin.policy_json) !== pin.policy_sha256
      ) {
        return json({ error: 'invoice_policy_mismatch' }, 409);
      }
      const usable = () => now() < row.checkout_until && row.price_valid_until > now() + 55;
      if (!usable()) return json({ error: 'quote_expired' }, 410);
      if (config.direct) return json({ error: 'facilitator_unavailable' }, 503);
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
    if (
      endpoint !== 'result' || request.method !== 'GET' ||
      (!native && !hasAttempts())
    ) return missing();
    return deliverVerified(row);
  };
  async function recoverOne() {
    const spendExists = !!db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE name='spend'",
    ).get();
    const recoverable = spendExists
      ? " AND NOT EXISTS (SELECT 1 FROM spend s WHERE s.order_id=o.order_id AND s.status<>'completed')"
      : '';
    const attempted = hasAttempts() ? ' OR EXISTS(SELECT 1 FROM payment_attempts a WHERE a.order_id=o.order_id)' : '';
    const row = db.prepare(`SELECT o.* FROM hosted_orders o
      WHERE (EXISTS(SELECT 1 FROM hosted_native_invoices n WHERE n.order_id=o.order_id AND (n.proof IS NOT NULL OR (n.candidate IS NOT NULL AND n.claim_by>?))) ${attempted}) AND o.delivered_digest IS NULL AND o.next_check<=?${recoverable} ORDER BY o.next_check, o.order_id LIMIT 1`)
      .get(now(), now()) as
        | Row
        | undefined;
    if (!row) return;
    // A restart re-enters by order ID. The worker's durable spend claim prevents a second generation.
    db.prepare('UPDATE hosted_orders SET next_check=? WHERE order_id=?').run(
      now() + 30,
      row.order_id,
    );
    await deliverVerified(row);
  }
  return Object.assign(handle, { recoverOne });
}

if (invokedDirectly(import.meta)) {
  try {
    const [action, file, ...args] = process.argv.slice(2);
    if (!file || !['serve', 'publish-independent'].includes(action)) {
      throw new Error();
    }
    const db = openMarketDatabase(file, initializeHostedMarket);
    if (action === 'publish-independent') {
      const [id, tx, buyer, ...owned] = args;
      publishIndependentSale(db, id, tx, buyer, owned);
      db.close();
    } else {
      const [port] = args;
      if (
        args.length !== 1 || !/^[1-9]\d{0,4}$/.test(port) ||
        Number(port) > 65535
      ) throw new Error();
      const config = validateConfig(process.env);
      const resolveKey = createMainnetAccountKeyResolver(fetch);
      if (
        !await resolveKey(config.recipient, network) ||
        (!config.direct &&
          (await facilitatorPreflight(config.feePayer)).status !== 'matched')
      ) {
        throw new Error();
      }
      const facilitatorFor = (buyer: string) =>
        createBlocky402Facilitator(
          (account, chain) => account === buyer ? resolveKey(account, chain) : Promise.resolve(null),
          fetch,
        );
      const remainingBudget = () => {
        const spent = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='spend'").get()
          ? BigInt(
            String(
              db.prepare(
                'SELECT COALESCE(SUM(reserved_microusd),0) total FROM spend',
              ).get()
                ?.total,
            ),
          )
          : 0n;
        return config.budget > spent ? config.budget - spent : 0n;
      };
      config.ready = await inspectSupply(
        process.env.NOGRA_OPENROUTER_KEY!,
        config.supply!,
        remainingBudget(),
      ).catch(() => new Set<string>());
      async function refreshDirect() {
        if (!config.direct) return;
        const now = Math.floor(Date.now() / 1000);
        const [rates, ready] = await Promise.all([
          readPublishedRates(fetch, now).catch(() => undefined),
          inspectSupply(
            process.env.NOGRA_OPENROUTER_KEY!,
            config.supply!,
            remainingBudget(),
          ).catch(() => new Set<string>()),
        ]);
        config.ready = ready;
        config.direct.rates = rates;
      }
      if (config.direct) await refreshDirect();
      else facilitatorFor(config.recipient); // Validate the facilitator credential before accepting orders.
      const worker = fileURLToPath(
        new URL('../workers/local/hosted_delivery.py', import.meta.url),
      );
      const deliver = async (id: string) => {
        const { stdout } = await run(
          'python3',
          ['-I', '-B', worker, file, id],
          {
            timeout: 38_000,
            maxBuffer: 256 * 1024,
            env: {
              PATH: process.env.PATH,
              NOGRA_OPENROUTER_KEY: process.env.NOGRA_OPENROUTER_KEY,
              ...(config.direct
                ? {
                  NOGRA_HOSTED_DAILY_MICROUSD: String(config.direct.daily),
                  NOGRA_HOSTED_BUDGET_MICROUSD: String(config.budget),
                }
                : {}),
            },
          },
        );
        return JSON.parse(stdout).result as Delivered;
      };
      const handle = hostedMarketHandler(
        db,
        config,
        facilitatorFor,
        fetch,
        deliver,
      );
      const server = createMarketServer(
        config,
        handle,
        resource + (config.direct ? '/direct/quotes' : '/quotes'),
        false,
        !!config.direct,
      );
      let refreshing = false;
      const priceTimer = setInterval(async () => {
        if (refreshing || !config.direct) return;
        refreshing = true;
        try {
          await refreshDirect();
        } finally {
          refreshing = false;
        }
      }, 60000);
      priceTimer.unref();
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
        clearInterval(priceTimer);
        db.close();
      });
      server.listen(Number(port), '127.0.0.1');
    }
  } catch {
    console.error(
      'Hosted market command failed. Check private configuration, evidence, and Mainnet readiness.',
    );
    process.exitCode = 1;
  }
}

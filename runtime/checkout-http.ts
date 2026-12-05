// HTTP transport for the reserved checkout. Payment terms and replay live in reserved-payment.ts.
import { realpathSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMainnetAccountKeyResolver, isCanonicalAccountId } from '../packages/payments/account-key.ts';
import type { Facilitator } from '../packages/payments/adapter.ts';
import { amntFeePayer } from '../packages/payments/facilitator-discovery.ts';
import { createAmntFacilitator, createBlocky402Facilitator } from '../packages/payments/hosted-facilitator.ts';
import { inspectExtractionReadiness, type Provider } from './extraction-readiness.ts';
import { createReservedPaymentEndpoint, type NewCheckoutGate } from './reserved-payment.ts';

export function checkoutConfig(env: NodeJS.ProcessEnv) {
  const origin = new URL(env.NOGRA_CHECKOUT_ORIGIN ?? '');
  const recipient = env.NOGRA_CHECKOUT_RECIPIENT;
  const feePayer = env.NOGRA_CHECKOUT_FEE_PAYER;
  const expectedProfileSha256 = env.NOGRA_WORKER_PROFILE_SHA256 ?? '';
  if (origin.protocol !== 'https:' || origin.origin !== env.NOGRA_CHECKOUT_ORIGIN ||
      !isCanonicalAccountId(recipient) || !isCanonicalAccountId(feePayer) ||
      expectedProfileSha256.length !== 64 || !/^[0-9a-f]{64}$/.test(expectedProfileSha256)) {
    throw new Error('Invalid checkout configuration');
  }
  return { origin: origin.origin, host: origin.host, recipient, feePayer, expectedProfileSha256 };
}

export function openCheckoutDatabase(file: string) {
  const url = pathToFileURL(file);
  url.searchParams.set('mode', 'rw');
  const db = new DatabaseSync(url.href);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare('SELECT order_id, request_json, snapshot_json FROM admissions LIMIT 0').all();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function configuredFacilitator(provider: Provider, feePayer: string) {
  if (provider === 'amnt' && feePayer !== amntFeePayer) throw new Error('Configured fee payer does not match the AMNT mainnet pin');
  const factory = provider === 'amnt' ? createAmntFacilitator : createBlocky402Facilitator;
  return factory(createMainnetAccountKeyResolver(fetch), fetch);
}

function reject(res: ServerResponse, status: number) {
  res.writeHead(status, { 'cache-control': 'no-store', connection: 'close', 'content-length': '0' });
  res.end();
}

export function createCheckoutServer(config: ReturnType<typeof checkoutConfig>, facilitator: Facilitator | null,
                                     db: DatabaseSync, newCheckoutGate?: NewCheckoutGate) {
  const server = createServer({ maxHeaderSize: 72 * 1024, headersTimeout: 5000,
    requestTimeout: 10000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    try {
      const headers = req.headersDistinct;
      if (Object.values(headers).some(values => values?.length !== 1) ||
          headers.host?.[0].toLowerCase() !== config.host) return reject(res, 400);
      const path = req.url ?? '';
      const orderId = /^\/api\/orders\/([A-Za-z0-9_-]{1,64})\/payment$/.exec(path)?.[1];
      if (!orderId) return reject(res, 404);
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return reject(res, 405);
      }
      // x402 sends the complete proof in one header. Reject bodies before touching SQLite.
      if (headers['transfer-encoding'] || (headers['content-length'] && headers['content-length'][0] !== '0')) {
        return reject(res, 413);
      }
      const signature = headers['payment-signature']?.[0];
      if (signature !== undefined && (!signature || signature.length > 65536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature))) {
        return reject(res, 400);
      }
      const resourceUrl = config.origin + path;
      const handle = createReservedPaymentEndpoint({ ...config, orderId, resourceUrl }, facilitator, db, newCheckoutGate);
      const result = await handle(new Request(resourceUrl, { method: 'POST',
        headers: signature ? { 'PAYMENT-SIGNATURE': signature } : {}, redirect: 'error' }));
      const body = Buffer.from(await result.arrayBuffer());
      for (const name of ['content-type', 'payment-required', 'payment-response']) {
        const value = result.headers.get(name);
        if (value !== null) res.setHeader(name, value);
      }
      res.writeHead(result.status, { 'cache-control': 'no-store', 'content-length': body.length });
      res.end(body);
    } catch { reject(res, 503); }
  });
  // The byte cap bounds headers. Never ignore excess header fields when checking duplicates.
  server.maxHeadersCount = 0;
  server.on('checkContinue', (_req, res) => reject(res, 417));
  server.on('checkExpectation', (_req, res) => reject(res, 417));
  return server;
}

function invokedDirectly() {
  if (import.meta.main !== undefined) return import.meta.main;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
}

if (invokedDirectly()) {
  const [file, port, optIn, flag, gateFile] = process.argv.slice(2);
  const validGate = process.argv.length === 5 || (process.argv.length === 7 && flag === '--readiness' && !!gateFile);
  if (!validGate || !file || !/^(0|[1-9]\d{0,4})$/.test(port) || Number(port) > 65535 ||
      (optIn !== '--hosted-blocky402' && optIn !== '--hosted-amnt')) {
    console.error('Usage: node runtime/checkout-http.ts DATABASE PORT (--hosted-blocky402 | --hosted-amnt) [--readiness CONFIG]');
    process.exitCode = 2;
  } else {
    try {
      const config = checkoutConfig(process.env);
      const provider = optIn === '--hosted-amnt' ? 'amnt' : 'blocky402';
      let facilitator: Facilitator | null = null;
      try { facilitator = configuredFacilitator(provider, config.feePayer); }
      catch (error) { if (!gateFile) throw error; }
      const db = openCheckoutDatabase(file);
      const gate = gateFile ? (orderId: string) =>
        inspectExtractionReadiness(db, orderId, config, provider, gateFile,
          { forCheckout: true, transportConfigured: facilitator !== null }) : undefined;
      const server = createCheckoutServer(config, facilitator, db, gate);
      server.once('error', () => {
        console.error('Checkout listener unavailable.');
        db.close();
        process.exitCode = 1;
      });
      server.once('close', () => db.close());
      server.listen(Number(port), '127.0.0.1', () => {
        const address = server.address();
        if (typeof address === 'object' && address) console.log(`Checkout listening on 127.0.0.1:${address.port}`);
        const stop = () => server.close();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    } catch {
      console.error('Checkout startup failed. Check the selected provider, its fee payer, merchant settings, worker pin and admission database.');
      process.exitCode = 1;
    }
  }
}

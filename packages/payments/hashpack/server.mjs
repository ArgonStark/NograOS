import http from 'node:http';
import fs from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { assess, base, account } from './review.mjs';
import { retryClaim } from './retry-gate.mjs';
import { execute, reconcile } from './signer.mjs';
const require = createRequire(new URL('./client/package.json', import.meta.url));
const { SignClient } = require('@walletconnect/sign-client');
process.umask(0o077);
const origin = 'http://127.0.0.1:19076';
let latest,
  client,
  session,
  pairing = false,
  busy = false;
let status = { stage: 'idle' };
if (fs.existsSync(join(base, 'latest-model-review.json')))
  latest = JSON.parse(fs.readFileSync(join(base, 'latest-model-review.json')));
function setStatus(s) {
  status = s;
}
const confirmed = () => fs.existsSync(join(base, retryClaim));
function view() {
  return {
    account,
    busy,
    paired: !!session,
    pairing,
    claimed: confirmed(),
    status,
    review: latest && {
      checked: latest.reviewed_at,
      block: latest.evidence.report.block?.number,
      choice: latest.ai.choice,
      model: latest.ai.model,
      canSign: latest.canSign,
      terms: latest.evidence.report.intent,
      options: latest.ai.context.available,
      usdcAssociated: latest.evidence.report.account.usdc_associated,
      digest: latest.evidence.evidence_sha256,
    },
  };
}
async function task(run) {
  if (busy) throw Error('An operation is already in progress');
  busy = true;
  try {
    return await run();
  } finally {
    busy = false;
  }
}
async function pair(projectId) {
  if (pairing || session) throw Error('Pairing pending or connected');
  if (!/^[a-f0-9]{32}$/i.test(projectId))
    throw Error('Enter the public Reown project ID for this application.');
  pairing = true;
  try {
    client = await SignClient.init({
      projectId,
      logger: 'fatal',
      storageOptions: { database: join(base, 'walletconnect.sqlite') },
      metadata: {
        name: 'NograOS Treasury',
        description: 'Agent-initiated capped Hedera Mainnet treasury mission',
        url: origin,
        icons: [],
      },
    });
    const chain = 'hedera:mainnet';
    const validate = (s) =>
      s.namespaces?.hedera?.accounts?.includes(chain + ':' + account) &&
      s.namespaces.hedera.methods?.includes('hedera_signTransaction') &&
      s.expiry * 1000 > Date.now();
    const saved = client.session.getAll().find(validate);
    if (saved) {
      session = saved;
      pairing = false;
      return {};
    }
    client.on('session_delete', (e) => {
      if (session?.topic === e.topic) session = undefined;
    });
    client.on('session_update', (e) => {
      if (session?.topic === e.topic) {
        const next = client.session.get(e.topic);
        session = validate(next) ? next : undefined;
      }
    });
    const { uri, approval } = await client.connect({
      requiredNamespaces: { hedera: { chains: [chain], methods: ['hedera_signTransaction'], events: [] } },
    });
    approval()
      .then((s) => {
        if (!validate(s)) throw Error('Wallet account or requested signing capability does not match');
        session = s;
        setStatus({ stage: 'connected' });
      })
      .catch(() =>
        setStatus({
          stage: 'error',
          message: 'HashPack pairing was rejected, expired, or used a different account.',
        }),
      )
      .finally(() => {
        pairing = false;
      });
    return { uri };
  } catch (e) {
    pairing = false;
    throw e;
  }
}
const routes = new Map([
  ['/', 'index.html'],
  ['/ui.js', 'ui.js'],
  ['/style.css', 'style.css'],
]);
http
  .createServer(async (req, res) => {
    const send = (code, v, type = 'application/json') => {
      res.writeHead(code, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      res.end(type === 'application/json' ? JSON.stringify(v) : v);
    };
    try {
      if (req.headers.host !== '127.0.0.1:19076') return send(403, { error: 'Unrecognized host' });
      if (req.method === 'GET' && routes.has(req.url)) {
        const filename = routes.get(req.url);
        return send(
          200,
          fs.readFileSync(join(base, filename)),
          filename.endsWith('.html')
            ? 'text/html; charset=utf-8'
            : filename.endsWith('.js')
              ? 'application/javascript'
              : 'text/css',
        );
      }
      if (req.method === 'GET' && req.url === '/state') return send(200, view());
      if (
        req.method !== 'POST' ||
        req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json'
      )
        return send(403, { error: 'Same-origin JSON required' });
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 2048) throw Error('Invalid request size');
      }
      const input = JSON.parse(body || '{}');
      if (req.url === '/pair') return send(200, await pair(input.projectId));
      if (req.url === '/review') {
        await task(async () => {
          latest = await assess();
          setStatus({ stage: 'reviewed' });
        });
        return send(200, view());
      }
      if (req.url === '/execute') {
        if (
          !session ||
          !latest?.canSign ||
          input.digest !== latest.evidence.evidence_sha256 ||
          confirmed() ||
          busy
        )
          throw Error('A connected matching wallet and eligible model review are required');
        task(async () => {
          setStatus({ stage: 'preparing' });
          await execute(latest, client, session, setStatus);
        }).catch((e) =>
          setStatus({
            stage: 'error',
            message: confirmed() ? 'Already claimed: inspect the original transaction receipt.' : e.message,
          }),
        );
        return send(202, view());
      }
      if (req.url === '/receipt' && confirmed()) {
        const record = JSON.parse(fs.readFileSync(join(base, 'retry-pending-intent.json')));
        await task(() => reconcile(record, setStatus));
        return send(200, view());
      }
      return send(404, { error: 'Unknown action' });
    } catch (e) {
      return send(400, { error: e.message?.slice(0, 200) || 'Request failed' });
    }
  })
  .listen(19076, '127.0.0.1', () => console.log('NograOS Treasury on http://127.0.0.1:19076'));

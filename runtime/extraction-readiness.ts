import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readBuyerChallenge } from '../packages/payments/buyer-challenge.ts';
import { previewCheckoutCapacity } from '../packages/payments/checkout-capacity.ts';
import { InputError } from '../packages/payments/contribution-estimate.ts';
import { exportQuoteAdmission, isQuoteOrderId } from '../packages/payments/quote-admission.ts';
import { readEstimateFile } from '../packages/payments/read-estimate-file.ts';
import type { Provider } from '../packages/payments/provider-readiness.ts';

export type { Provider } from '../packages/payments/provider-readiness.ts';
type Checkout = { origin: string; recipient: string; feePayer: string; expectedProfileSha256: string };
export type ProviderTerms = { network: string; asset: string; recipient: string; feePayer: string; amount: string;
  ceiling: string; orderId: string; expiresAtUnixS: number; resultPath: string };
type ProviderCheck = (input: { provider: Provider; expectedFeePayer: string; terms: ProviderTerms;
  evidence: unknown; maxAttempts: number; timeoutMs: number }) => Promise<unknown>;
type Dependencies = { read?: typeof fetch; providerCheck?: ProviderCheck; timeoutMs?: number; fixture?: boolean;
  forCheckout?: boolean; transportConfigured?: boolean };

const revision = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const providerPath = new URL('../packages/payments/provider-readiness.ts', import.meta.url);
const mismatchedDiscoveryStatuses = new Set(['fee_payer_changed', 'kind_missing', 'ambiguous_kind',
  'ambiguous_signers', 'invalid_response', 'invalid_expected_fee_payer']);

export function readGateFile(file: string) {
  const config = JSON.parse(readEstimateFile(file));
  if (config?.version !== 1 || typeof config.allowNewCheckout !== 'boolean' ||
      !isQuoteOrderId(config.approvedOrderId) || typeof config.reviewedRevision !== 'string' ||
      !revision.test(config.reviewedRevision) || typeof config.catalogSha256 !== 'string' ||
      !sha256.test(config.catalogSha256) || typeof config.releaseRevisionFile !== 'string' ||
      (config.verifyEvidenceFile !== undefined && typeof config.verifyEvidenceFile !== 'string')) {
    throw new Error('Invalid readiness configuration');
  }
  return config as { allowNewCheckout: boolean; approvedOrderId: string; reviewedRevision: string;
    catalogSha256: string; releaseRevisionFile: string; verifyEvidenceFile?: string };
}

export function openReadinessDatabase(file: string) {
  const url = pathToFileURL(file);
  url.searchParams.set('mode', 'ro');
  return new DatabaseSync(url.href, { readOnly: true });
}

export function readExtractionAdmission(db: DatabaseSync, orderId: string) {
  const row = db.prepare(`SELECT request_json,snapshot_json FROM admissions WHERE order_id=?
    AND length(CAST(request_json AS BLOB))<=262144 AND length(CAST(snapshot_json AS BLOB))<=262144`).get(orderId);
  return row ? exportQuoteAdmission(orderId, String(row.request_json), String(row.snapshot_json)) : null;
}

export function extractionProviderTerms(admission: ReturnType<typeof exportQuoteAdmission>,
                                        checkout: Pick<Checkout, 'recipient' | 'feePayer'>): ProviderTerms {
  const { order_id: orderId, request, snapshot } = admission;
  const quote = snapshot.quote;
  return { network: quote.network, asset: quote.asset, recipient: checkout.recipient, feePayer: checkout.feePayer,
    amount: quote.amount_atomic, ceiling: request.max_amount_atomic, orderId, expiresAtUnixS: quote.deadline_unix_s,
    resultPath: `/api/orders/${orderId}/result` };
}

export function readExtractionChallenge(db: DatabaseSync, orderId: string): string | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='payment_orders' AND type='table'").get()) return null;
  const row = db.prepare(`SELECT quote FROM payment_orders WHERE order_id=? AND typeof(quote)='text'
    AND length(CAST(quote AS BLOB))<=49152`).get(orderId);
  return typeof row?.quote === 'string' ? row.quote : null;
}

export function extractionPaymentResource(origin: string, orderId: string) {
  return `${origin}/api/orders/${orderId}/payment`;
}

export function extractionChallengeRequirements(quote: string, resourceUrl: string, terms: ProviderTerms) {
  try {
    const response = new Response(null, { status: 402,
      headers: { 'payment-required': Buffer.from(quote).toString('base64') } });
    const requirements = readBuyerChallenge(response, { resourceUrl, orderId: terms.orderId, maxTinybar: terms.ceiling });
    return requirements.amount === terms.amount && requirements.payTo === terms.recipient &&
      requirements.extra.feePayer === terms.feePayer ? requirements : null;
  } catch { return null; }
}

async function bounded<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([run(controller.signal), new Promise<null>(resolve => {
      timer = setTimeout(() => { resolve(null); controller.abort(); }, timeoutMs);
    })]);
  } finally { clearTimeout(timer); controller.abort(); }
}

async function readPublic(url: string, read: typeof fetch, timeoutMs: number) {
  try {
    return await bounded(timeoutMs, async signal => {
      const response = await read(url, { method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error', signal });
      if (response.status !== 200 || response.redirected || !response.body) return null;
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) return Buffer.concat(chunks, size);
          size += next.value.length;
          if (size > 256 * 1024) return null;
          chunks.push(next.value);
        }
      } finally { void reader.cancel().catch(() => {}); }
    });
  } catch { return null; }
}

async function checkProvider(provider: Provider, checkout: Checkout, terms: ProviderTerms, challenge: string | null,
                             evidenceFile: string | undefined, deps: Dependencies) {
  let verify = deps.providerCheck;
  if (!verify) {
    if (deps.fixture) return 'waiting_for_pr94';
    try { verify = (await import(providerPath.href)).providerReadiness; }
    catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND' ?
        'waiting_for_pr94' : 'verifier_unavailable';
    }
  }
  if (typeof verify !== 'function') return 'verifier_unavailable';
  if (!evidenceFile) return 'waiting_for_verify_evidence';
  let evidence: unknown;
  try { evidence = JSON.parse(readEstimateFile(evidenceFile)); }
  catch { return 'verify_evidence_unreadable'; }
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return 'verify_evidence_mismatch';
  const record = evidence as { scope?: unknown; challengeSha256?: unknown; resourceUrl?: unknown; proofSha256?: unknown };
  if (record.scope !== (deps.fixture ? 'fixture' : 'hosted_verify_only')) return 'verify_evidence_mismatch';
  if (!deps.fixture) {
    const resourceUrl = extractionPaymentResource(checkout.origin, terms.orderId);
    if (!challenge || record.challengeSha256 !== createHash('sha256').update(challenge).digest('hex') ||
        record.resourceUrl !== resourceUrl || typeof record.proofSha256 !== 'string' ||
        record.proofSha256.length !== 64 || !sha256.test(record.proofSha256) ||
        !extractionChallengeRequirements(challenge, resourceUrl, terms)) return 'verify_evidence_mismatch';
  }
  try {
    const report = await bounded(deps.timeoutMs ?? 4500, () => verify({ provider,
      expectedFeePayer: checkout.feePayer, terms, evidence, maxAttempts: 1, timeoutMs: 3000 })) as {
        provider?: unknown; state?: unknown; discovery_status?: string; discovery_source?: unknown;
        contract?: {checked?: unknown; mismatches?: unknown[]}; evidence?: {accepted?: unknown};
      } | null;
    if (!report || report.discovery_status === 'timeout') return 'verifier_timeout';
    if (report.provider !== provider) return 'verifier_mismatch';
    if (report.state === 'unavailable') {
      return mismatchedDiscoveryStatuses.has(report.discovery_status ?? '') ? 'verifier_mismatch' : 'verifier_unavailable';
    }
    if (report.state === 'advertised') return 'verify_evidence_mismatch';
    return report.state === 'native_hbar_verified' && report.discovery_status === 'matched' &&
      report.discovery_source === (deps.fixture ? 'saved_file' : 'live') && report.contract?.checked === true &&
      Array.isArray(report.contract.mismatches) && report.contract.mismatches.length === 0 &&
      report.evidence?.accepted === true ? 'ready' : 'verifier_mismatch';
  } catch { return 'verifier_unavailable'; }
}

function approval(config: ReturnType<typeof readGateFile>, orderId: string) {
  if (!config.allowNewCheckout) return 'checkout_closed';
  return config.approvedOrderId === orderId ? 'ready' : 'order_not_approved_for_rollout';
}

function inspectLocalOrder(db: DatabaseSync, orderId: string, checkout: Checkout) {
  db.exec('BEGIN');
  try {
    const exists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
    const attempt = exists('payment_attempts') ? db.prepare('SELECT status FROM payment_attempts WHERE order_id=?').get(orderId) : undefined;
    const delivery = exists('deliveries') ? db.prepare('SELECT state FROM deliveries WHERE order_id=?').get(orderId) : undefined;
    const recovery = {
      payment: attempt?.status === 'settled' ? 'settled' : attempt?.status === 'pending_reconciliation' ? 'pending_reconciliation' : 'none',
      delivery: ['queued', 'running', 'delivered'].includes(String(delivery?.state)) ? String(delivery?.state) : 'none',
    };
    let admission: ReturnType<typeof readExtractionAdmission>;
    try { admission = readExtractionAdmission(db, orderId); }
    catch (error) {
      if (!(error instanceof InputError)) throw error;
      return { order: 'order_invalid', worker: 'not_checked', recovery };
    }
    if (!admission) return { order: 'order_unavailable', worker: 'not_checked', recovery };
    const { request, snapshot } = admission;
    if (request.version !== 1) return { order: 'not_extraction', worker: 'not_checked', recovery };
    if (snapshot.status !== 'quoted') return { order: 'guard_denied', worker: 'not_checked', recovery };
    if (attempt) return { order: 'payment_already_recorded', worker: 'not_required_for_replay', recovery };
    const quote = snapshot.quote;
    const capacityQuote = { orderId, amountAtomic: quote.amount_atomic, asset: quote.asset };
    const terms = extractionProviderTerms(admission, checkout);
    return { order: 'ready', worker: previewCheckoutCapacity(db, capacityQuote, checkout.expectedProfileSha256), recovery,
      terms, challenge: readExtractionChallenge(db, orderId) };
  } finally { db.exec('ROLLBACK'); }
}

export async function inspectExtractionReadiness(db: DatabaseSync, orderId: string, checkout: Checkout, provider: Provider,
                                                  configFile: string, deps: Dependencies = {}) {
  const gates = { approval: 'config_unavailable', release: 'not_checked', catalog: 'not_checked', health: 'not_checked',
    order: 'not_checked', worker: 'not_checked', provider: 'not_checked',
    transport: deps.transportConfigured === undefined ? 'not_checked' :
      deps.transportConfigured ? 'ready' : 'provider_transport_unavailable' };
  let recovery = { payment: 'unknown', delivery: 'unknown' };
  let local: ReturnType<typeof inspectLocalOrder> | undefined;
  try {
    local = inspectLocalOrder(db, orderId, checkout);
    ({ order: gates.order, worker: gates.worker, recovery } = local);
  } catch { gates.order = 'order_store_unavailable'; }

  let config: ReturnType<typeof readGateFile> | undefined;
  try { config = readGateFile(configFile); } catch { /* Missing configuration fails closed. */ }
  if (config) {
    gates.approval = approval(config, orderId);
    try {
      gates.release = readEstimateFile(config.releaseRevisionFile).trim() === config.reviewedRevision ? 'ready' : 'release_mismatch';
    } catch { gates.release = 'release_unavailable'; }
  }

  const localReady = [gates.approval, gates.release, gates.order, gates.worker].every(value => value === 'ready');
  if (config && (!deps.forCheckout || localReady)) {
    const read = deps.read ?? fetch;
    const timeoutMs = deps.timeoutMs ?? 3500;
    const [health, catalog, providerResult] = await Promise.all([
      readPublic(checkout.origin + '/healthz', read, timeoutMs),
      readPublic(checkout.origin + '/contracts/services.json', read, timeoutMs),
      local?.terms ? checkProvider(provider, checkout, local.terms, local.challenge ?? null, config.verifyEvidenceFile, deps) : 'not_checked',
    ]);
    gates.catalog = !catalog ? 'catalog_unavailable' :
      createHash('sha256').update(catalog).digest('hex') === config.catalogSha256 ? 'ready' : 'catalog_mismatch';
    gates.health = 'health_unavailable';
    if (health) {
      try {
        const status = JSON.parse(health.toString('utf8'));
        gates.health = status?.service === 'nograos-web' && status.status === 'ok' ? 'ready' : 'health_unready';
      } catch { gates.health = 'health_unready'; }
    }
    gates.provider = providerResult;
    if (!deps.fixture && providerResult === 'ready') {
      try {
        if (readExtractionChallenge(db, orderId) !== local?.challenge) gates.provider = 'verify_evidence_mismatch';
      } catch { gates.provider = 'verify_evidence_mismatch'; }
    }
    if (deps.forCheckout) {
      try { gates.approval = approval(readGateFile(configFile), orderId); }
      catch { gates.approval = 'config_unavailable'; }
    }
  }
  const reason = Object.values(gates).find(value => value !== 'ready' && value !== 'not_checked') ?? 'ready';
  return { scope: deps.fixture ? 'fixture' : 'live_read_only', ready: reason === 'ready', reason, gates, recovery };
}

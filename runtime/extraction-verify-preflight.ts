import { lstat, writeFile } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { isCanonicalAccountId } from '../packages/payments/account-key.ts';
import { signedPayment, type Requirements } from '../packages/payments/adapter.ts';
import { readBuyerChallenge } from '../packages/payments/buyer-challenge.ts';
import { extractionProviderTerms, readExtractionAdmission, type Provider } from './extraction-readiness.ts';

type Checkout = { origin: string; recipient: string; feePayer: string };
type VerifyOnly = (payment: Record<string, unknown>, requirements: Requirements) => Promise<{
  isValid: boolean; payer: unknown;
} | null>;

function admittedChallenge(db: DatabaseSync, orderId: string, checkout: Checkout) {
  db.exec('BEGIN');
  try {
    const admission = readExtractionAdmission(db, orderId);
    if (!admission || admission.request.version !== 1 || admission.snapshot.status !== 'quoted') return null;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='payment_orders' AND type='table'").get()) return null;
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='payment_attempts' AND type='table'").get() &&
        db.prepare('SELECT 1 FROM payment_attempts WHERE order_id=?').get(orderId)) return null;
    const row = db.prepare(`SELECT quote FROM payment_orders WHERE order_id=? AND typeof(quote)='text'
      AND length(CAST(quote AS BLOB))<=49152`).get(orderId);
    return row && typeof row.quote === 'string' ? { terms: extractionProviderTerms(admission, checkout), quote: row.quote } : null;
  } finally { db.exec('ROLLBACK'); }
}

// The only outbound capability available here is the verifier. The DB is read-only
// and the evidence artifact contains the projected observation, never the proof.
export async function recordExtractionVerifyEvidence(db: DatabaseSync, orderId: string, checkout: Checkout,
  provider: Provider, signature: string, output: string, verify: VerifyOnly, scope: 'hosted_verify_only' | 'fixture') {
  const saved = admittedChallenge(db, orderId, checkout);
  if (!saved) return 'challenge_unavailable';
  const { terms } = saved;
  if (terms.expiresAtUnixS <= Math.floor(Date.now() / 1000)) return 'quote_expired';
  const resourceUrl = `${checkout.origin}/api/orders/${orderId}/payment`;
  const response = new Response(null, { status: 402,
    headers: { 'payment-required': Buffer.from(saved.quote).toString('base64') } });
  let requirements: Requirements;
  try { requirements = readBuyerChallenge(response, { resourceUrl, orderId, maxTinybar: terms.ceiling }); }
  catch { return 'challenge_mismatch'; }
  if (requirements.amount !== terms.amount || requirements.payTo !== terms.recipient ||
      requirements.extra.feePayer !== terms.feePayer) return 'challenge_mismatch';
  const payment = signedPayment(signature, resourceUrl, requirements);
  if (!payment) return 'proof_mismatch';
  try { await lstat(output); return 'evidence_output_unavailable'; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'evidence_output_unavailable';
  }
  let observation: Awaited<ReturnType<VerifyOnly>>;
  try { observation = await verify(payment, requirements); }
  catch { return 'verifier_unavailable'; }
  if (observation?.isValid !== true || !isCanonicalAccountId(observation.payer) ||
      observation.payer === terms.recipient || observation.payer === terms.feePayer) return 'verifier_rejected';
  const observedAtUnixS = Math.floor(Date.now() / 1000);
  if (terms.expiresAtUnixS <= observedAtUnixS) return 'quote_expired';
  const current = admittedChallenge(db, orderId, checkout);
  if (!current || current.quote !== saved.quote || JSON.stringify(current.terms) !== JSON.stringify(terms)) {
    return 'challenge_changed';
  }
  const evidence = { scope, provider, basis: 'hosted_verify_response', observedAtUnixS, terms,
    source: scope === 'fixture' ? 'loopback-preflight-fixture' : 'authenticated-extraction-verify-only',
    response: { isValid: true, payer: observation.payer } };
  try { await writeFile(output, JSON.stringify(evidence) + '\n', { mode: 0o600, flag: 'wx' }); }
  catch { return 'evidence_output_unavailable'; }
  return 'evidence_saved';
}

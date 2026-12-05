import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { isCanonicalAccountId } from '../account-key.ts';
import { readBuyerChallenge } from '../buyer-challenge.ts';
import { currentCheckoutWindow, hasReservedCheckout } from '../checkout-capacity.ts';
import { mirrorTransactionId } from '../mirror.ts';
import { readEstimateFile } from '../read-estimate-file.ts';
import { extractionChallengeRequirements, extractionPaymentResource, extractionProviderTerms,
  readExtractionAdmission, readExtractionChallenge, readGateFile } from '../../../runtime/extraction-readiness.ts';
import type { OrderAuthority } from './service.ts';

type Checkout = { origin: string; recipient: string; feePayer: string; expectedProfileSha256: string };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function existingCheckoutClaim(db: DatabaseSync, orderId: string, fingerprint: string, checkout: Checkout) {
  const saved = db.prepare(`SELECT o.quote,a.transaction_id,a.status FROM payment_orders o
    JOIN payment_attempts a USING (order_id) WHERE order_id=? AND a.fingerprint=?
    AND length(CAST(o.quote AS BLOB))<=49152`).get(orderId, fingerprint);
  if (typeof saved?.quote !== 'string' || typeof saved.transaction_id !== 'string' ||
      !mirrorTransactionId(saved.transaction_id) || !['pending_reconciliation', 'settled'].includes(String(saved.status))) return null;
  const resource = extractionPaymentResource(checkout.origin, orderId);
  const challenge = new Response(null, { status: 402,
    headers: { 'Payment-Required': Buffer.from(saved.quote).toString('base64') } });
  const requirements = readBuyerChallenge(challenge, { resourceUrl: resource, orderId, maxTinybar: '9223372036854775807' });
  if (requirements.payTo !== checkout.recipient || requirements.extra.feePayer !== checkout.feePayer ||
      !saved.transaction_id.startsWith(requirements.extra.feePayer + '@')) return null;
  return { resource, requirements, claimedTransactionId: saved.transaction_id, checkoutSettled: saved.status === 'settled' };
}

// Read from the existing checkout database and approval file. The facilitator's
// own settlement ledger is separate and cannot change an order's authority.
export function checkoutOrderAuthority(db: DatabaseSync, gateFile: string, checkout: Checkout): OrderAuthority {
  return (orderId, operation, proofSha256) => {
    try {
      if (operation === 'replay') return existingCheckoutClaim(db, orderId, proofSha256, checkout);
      const gate = readGateFile(gateFile);
      if (gate.approvedOrderId !== orderId || (operation === 'settle' && !gate.allowNewCheckout) ||
          readEstimateFile(gate.releaseRevisionFile).trim() !== gate.reviewedRevision) return null;
      db.exec('BEGIN');
      try {
        const admission = readExtractionAdmission(db, orderId);
        if (!admission || admission.request.version !== 1 || admission.snapshot.status !== 'quoted' ||
            !db.prepare('SELECT 1 ' + currentCheckoutWindow(db)).get(orderId)) return null;
        const terms = extractionProviderTerms(admission, checkout);
        if (!hasReservedCheckout(db, { orderId, amountAtomic: terms.amount, asset: terms.asset },
          checkout.expectedProfileSha256)) return null;
        const now = Math.floor(Date.now() / 1000);
        const resource = extractionPaymentResource(checkout.origin, orderId);
        const challenge = readExtractionChallenge(db, orderId);
        if (!challenge || terms.expiresAtUnixS <= now) return null;
        const requirements = extractionChallengeRequirements(challenge, resource, terms);
        if (!requirements) return null;
        if (operation === 'verify') return { resource, requirements };
        const claim = db.prepare(`SELECT fingerprint,transaction_id,status FROM payment_attempts WHERE order_id=?`).get(orderId);
        if (claim?.fingerprint !== proofSha256 || typeof claim.transaction_id !== 'string' ||
            !['pending_reconciliation', 'settled'].includes(String(claim.status)) || !gate.verifyEvidenceFile) return null;
        const evidence = JSON.parse(readEstimateFile(gate.verifyEvidenceFile));
        const observed = evidence?.observedAtUnixS;
        const payer = evidence?.response?.payer;
        if (evidence?.scope !== 'hosted_verify_only' || evidence.provider !== 'self-hosted-hedera' ||
            evidence.basis !== 'hosted_verify_response' || evidence.proofSha256 !== proofSha256 ||
            evidence.challengeSha256 !== hash(challenge) || evidence.resourceUrl !== resource ||
            !isDeepStrictEqual(evidence.terms, terms) || !Number.isSafeInteger(observed) || observed > now || now - observed > 300 ||
            evidence.response?.isValid !== true || evidence.response.invalidReason || evidence.response.invalidMessage ||
            !isCanonicalAccountId(payer) || payer === checkout.recipient || payer === checkout.feePayer) return null;
        return { resource, requirements, claimedTransactionId: claim.transaction_id, approvedPayer: payer,
          canSubmit: claim.status === 'pending_reconciliation' };
      } finally { db.exec('ROLLBACK'); }
    } catch { return null; }
  };
}

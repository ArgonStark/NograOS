import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { verifyBuyerExpense } from './buyer-expense.ts';
import { estimateFields, parseEstimateJson } from './contribution-estimate.ts';
import { fixtureOfferDigest, type SupplierOffer, type SupplierPreview } from './supplier-input-preview.ts';

const fingerprint = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function openSupplierFixtureJournal(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=2000');
    if (db.prepare(`SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'
      AND NOT (type='table' AND name='fixture_supplier_receipts') LIMIT 1`).get()) {
      throw new Error('Expected a dedicated supplier fixture journal.');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS fixture_supplier_receipts (
      purchase_id TEXT PRIMARY KEY NOT NULL, quote_id TEXT UNIQUE NOT NULL, transaction_id TEXT UNIQUE NOT NULL,
      fingerprint TEXT NOT NULL, receipt_json TEXT NOT NULL
    )`);
    return db;
  } catch (error) { db.close(); throw error; }
}

export async function recordSupplierFixtureReceipt(db: DatabaseSync, preview: SupplierPreview, offer: SupplierOffer,
                                                    receiptText: string, artifact: Buffer, mirrorJson: string) {
  const receipt = estimateFields(parseEstimateJson(receiptText),
    ['scope', 'quote_id', 'purchase_id', 'transaction_id', 'artifact_sha256'], 'fixture receipt');
  const artifactHash = fingerprint(artifact);
  const response = (status: string) => ({ scope: 'fixture' as const, status, receipt: null });
  if (preview.scope !== 'fixture' || preview.order_id === offer.purchaseId || preview.supplier_purchase_id !== offer.purchaseId ||
      preview.supplier_quote_id !== offer.quoteId || preview.offer_sha256 !== fixtureOfferDigest(offer) ||
      artifact.length === 0 || artifact.length > 65_536 ||
      receipt.get('scope')?.value !== 'fixture' || receipt.get('quote_id')?.value !== offer.quoteId ||
      receipt.get('purchase_id')?.value !== offer.purchaseId || receipt.get('transaction_id')?.value !== offer.transactionId ||
      receipt.get('artifact_sha256')?.value !== artifactHash) return response('receipt_mismatch');

  const key = fingerprint(JSON.stringify({ sale: preview.order_id, offer: preview.offer_sha256, artifactHash }));
  const lookup = db.prepare('SELECT fingerprint,receipt_json FROM fixture_supplier_receipts WHERE purchase_id=?');
  const replay = () => {
    const row = lookup.get(offer.purchaseId);
    if (!row) return null;
    return row.fingerprint === key && typeof row.receipt_json === 'string' ?
      { scope: 'fixture' as const, status: 'replayed', receipt: JSON.parse(row.receipt_json) } : response('receipt_conflict');
  };
  const prior = replay();
  if (prior) return prior;
  if (preview.decision !== 'accept') return response('purchase_not_accepted');
  const proof = await verifyBuyerExpense({ orderId: offer.purchaseId, memo: offer.purchaseId, network: offer.network,
    asset: offer.asset, buyerAccount: offer.buyer, payTo: offer.recipient, feePayer: offer.feePayer,
    amountAtomic: offer.principal, maxTinybar: offer.principal, transactionId: offer.transactionId }, offer.transactionId,
    async () => new Response(mirrorJson, { headers: { 'Content-Type': 'application/json' } }));
  if (proof.status !== 'confirmed') return response('receipt_unverified');
  const consensusSecond = Number(proof.evidence.consensus_timestamp.split('.')[0]);
  if (consensusSecond < offer.offeredAt || consensusSecond >= offer.expiresAt || consensusSecond > preview.observed_at_unix_s) {
    return response('receipt_outside_offer_window');
  }
  const saved = { classification: 'fixture', order_id: preview.order_id, supplier_purchase_id: offer.purchaseId,
    supplier_quote_id: offer.quoteId, transaction_id: offer.transactionId, network: offer.network, asset: offer.asset,
    principal_atomic: proof.evidence.amount_atomic, artifact_sha256: artifactHash };
  const inserted = db.prepare(`INSERT INTO fixture_supplier_receipts
    (purchase_id, quote_id, transaction_id, fingerprint, receipt_json) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .run(offer.purchaseId, offer.quoteId, offer.transactionId, key, JSON.stringify(saved));
  if (!inserted.changes) return replay() ?? response('receipt_conflict');
  return { scope: 'fixture' as const, status: 'recorded', receipt: saved };
}

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const hash = (raw: Uint8Array) => createHash('sha256').update(raw).digest('hex');
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

export function isCheckoutDatabase(db: DatabaseSync) {
  return !!db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table'
    AND name IN ('admissions','deliveries','paid_deliveries','worker_capacity','context_checks','checkout_bindings') LIMIT 1`).get();
}

function fitsEveryDocument(report: unknown, profile: string, requestSha: string, count: number): boolean {
  if (!record(report) || report.decision !== 'fits' || Object.keys(report).length !== 7 ||
      report.profile_sha256 !== profile || report.request_sha256 !== requestSha || !digest(report.check_sha256) ||
      report.context_tokens !== 4096 || report.reserved_output_tokens !== 256 ||
      !Array.isArray(report.documents) || report.documents.length !== count) return false;
  return report.documents.every((doc: unknown, i: number) =>
    record(doc) && doc.position === i && Object.keys(doc).length === 3 && doc.fits === true &&
    typeof doc.prompt_tokens === 'number' && Number.isSafeInteger(doc.prompt_tokens) &&
    doc.prompt_tokens >= 1 && doc.prompt_tokens + 256 <= 4096);
}

// Evaluate SQLite's clock in the statement that publishes the challenge or inserts
// the attempt, even if a previous reservation update took time inside this transaction.
const baseCheckoutWindow = `
  FROM context_checks c JOIN admissions a USING(order_id)
  JOIN worker_capacity w ON w.slot=1 AND w.reserved_order=c.order_id
  WHERE c.order_id=? AND c.fresh_until>unixepoch('subsec') AND c.lease_until>unixepoch('subsec')
    AND c.deadline_s=json_extract(a.snapshot_json,'$.quote.deadline_unix_s')
    AND c.deadline_s>=unixepoch('subsec')+json_extract(a.snapshot_json,'$.quote.estimated_seconds')
    AND w.reserved_until_s=c.deadline_s AND w.reserved_until_s>unixepoch('subsec')
    AND typeof(w.available_until_s)='integer' AND w.available_until_s>=c.deadline_s
    AND NOT EXISTS (SELECT 1 FROM deliveries WHERE state IN ('queued','running') OR order_id=c.order_id)`;

const liveOffer = `h.owner=c.owner AND typeof(h.fresh_until_s)='integer'
    AND h.fresh_until_s>unixepoch('subsec') AND h.fresh_until_s<=unixepoch()+15
    AND typeof(h.max_window_s)='integer' AND h.max_window_s BETWEEN 1 AND 300
    AND json_type(a.request_json,'$.delivery_window_secs')='integer'
    AND json_extract(a.request_json,'$.delivery_window_secs') BETWEEN 1 AND h.max_window_s`;

export function currentCheckoutWindow(db: DatabaseSync) {
  // Legacy/manual databases have no heartbeat table. Once enrolled, an empty
  // table fails closed even when a previous offer/reservation covers the order.
  const enrolled = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_offer_heartbeat' AND type='table'").get();
  if (!enrolled) return baseCheckoutWindow;
  return baseCheckoutWindow + `
    AND EXISTS (SELECT 1 FROM worker_offer_heartbeat h JOIN checkout_bindings b ON b.order_id=c.order_id
      WHERE h.slot=w.slot AND h.profile=b.profile_sha AND ${liveOffer})`;
}

type CapacityQuote = {orderId: string; amountAtomic: string; asset: string};

// The write path runs under the adapter's BEGIN IMMEDIATE. Preview uses the same
// admission, sizing and slot conditions with a SELECT and never reserves the slot.
function checkoutSlot(db: DatabaseSync, quote: CapacityQuote, profile: string | undefined,
                      acquire: boolean, write: boolean): boolean {
  if (!digest(profile)) return false;
  const row = db.prepare(`SELECT CAST(a.request_json AS BLOB) AS request, CAST(a.snapshot_json AS BLOB) AS snapshot,
      c.request_sha,c.snapshot_sha,
      c.deadline_s,c.lease_until,c.fresh_until,c.report,unixepoch('subsec') AS now FROM admissions a JOIN context_checks c USING(order_id)
    WHERE a.order_id=? AND typeof(a.request_json)='text' AND typeof(a.snapshot_json)='text'
      AND length(CAST(a.request_json AS BLOB)) BETWEEN 1 AND 262144
      AND length(CAST(a.snapshot_json AS BLOB)) BETWEEN 1 AND 262144
      AND typeof(c.owner)='blob' AND length(c.owner)=32 AND typeof(c.lease_sha)='text'
      AND length(c.lease_sha)=64 AND c.lease_sha NOT GLOB '*[^0-9a-f]*'
      AND typeof(c.report)='text' AND length(CAST(c.report AS BLOB)) BETWEEN 1 AND 16384`).get(quote.orderId);
  if (!record(row) || !(row.request instanceof Uint8Array) || !(row.snapshot instanceof Uint8Array) ||
      typeof row.report !== 'string' || typeof row.request_sha !== 'string' || typeof row.snapshot_sha !== 'string' ||
      hash(row.request) !== row.request_sha || hash(row.snapshot) !== row.snapshot_sha) return false;
  const order = JSON.parse(utf8.decode(row.request));
  const snapshot = JSON.parse(utf8.decode(row.snapshot));
  const terms = snapshot?.quote;
  if (order?.order_id !== quote.orderId || snapshot?.order_id !== quote.orderId || snapshot.status !== 'quoted' ||
      snapshot.guard?.decision !== 'approved' || terms?.network !== 'hedera:mainnet' || terms.asset !== '0.0.0' ||
      terms.asset !== quote.asset || terms.amount_atomic !== quote.amountAtomic || !Number.isSafeInteger(terms.estimated_seconds) ||
      terms.estimated_seconds < 1 || !Number.isSafeInteger(terms.deadline_unix_s) || terms.deadline_unix_s !== row.deadline_s ||
      !Array.isArray(order.documents) || order.documents.length < 1 || order.documents.length > 16) return false;
  if (!fitsEveryDocument(JSON.parse(row.report), profile, row.request_sha, order.documents.length)) return false;
  const now = row.now;
  if (typeof now !== 'number' || !Number.isFinite(now)) return false;
  if (typeof row.fresh_until !== 'number' || typeof row.lease_until !== 'number' ||
      !Number.isSafeInteger(row.fresh_until) || !Number.isSafeInteger(row.lease_until) || now >= row.fresh_until ||
      row.fresh_until > Math.min(row.lease_until, terms.deadline_unix_s, Math.floor(now) + 20)) return false;

  const binding = db.prepare('SELECT * FROM checkout_bindings WHERE order_id=?').get(quote.orderId);
  if (!binding && !acquire) return false;
  if (binding && (!record(binding) || binding.request_sha !== row.request_sha || binding.snapshot_sha !== row.snapshot_sha ||
                  binding.profile_sha !== profile)) return false;
  const available = `WHERE slot=1
    AND typeof(available_until_s)='integer' AND available_until_s>=? AND ?<=?
    AND ((reserved_order=? AND typeof(reserved_until_s)='integer' AND reserved_until_s>?) OR
      (? AND ((reserved_order IS NULL AND reserved_until_s IS NULL) OR
        (typeof(reserved_order)='text' AND typeof(reserved_until_s)='integer' AND reserved_until_s<=?))))
    AND NOT EXISTS (SELECT 1 FROM deliveries WHERE state IN ('queued','running') OR order_id=?)`;
  const args = [terms.deadline_unix_s, now + terms.estimated_seconds, terms.deadline_unix_s,
    quote.orderId, now, Number(acquire), now, quote.orderId];
  if (!write) return !!db.prepare('SELECT 1 FROM worker_capacity ' + available).get(...args);
  const slot = db.prepare('UPDATE worker_capacity SET reserved_order=?, reserved_until_s=? ' + available)
    .run(quote.orderId, terms.deadline_unix_s, ...args);
  if (!slot.changes) return false;
  if (!binding) db.prepare('INSERT INTO checkout_bindings(order_id,request_sha,snapshot_sha,profile_sha) VALUES(?,?,?,?)')
    .run(quote.orderId, row.request_sha, row.snapshot_sha, profile);
  return true;
}

export function reserveCheckout(db: DatabaseSync, quote: CapacityQuote, profile: string | undefined, acquire: boolean) {
  return checkoutSlot(db, quote, profile, acquire, true);
}

export function hasReservedCheckout(db: DatabaseSync, quote: CapacityQuote, profile: string) {
  return checkoutSlot(db, quote, profile, false, false);
}

export function previewCheckoutCapacity(db: DatabaseSync, quote: CapacityQuote, profile: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_offer_heartbeat' AND type='table'").get()) {
    return 'worker_not_enrolled';
  }
  if (!db.prepare(`SELECT 1 FROM worker_offer_heartbeat WHERE slot=1 AND typeof(fresh_until_s)='integer'
      AND fresh_until_s>unixepoch('subsec') AND fresh_until_s<=unixepoch()+15`).get()) return 'worker_heartbeat_unavailable';
  if (!db.prepare(`SELECT 1 FROM worker_offer_heartbeat h CROSS JOIN context_checks c
      JOIN admissions a USING(order_id) WHERE h.slot=1 AND c.order_id=? AND h.profile=? AND ${liveOffer}`)
      .get(quote.orderId, profile)) return 'worker_offer_mismatch';
  return checkoutSlot(db, quote, profile, true, false) ? 'ready' : 'order_capacity_unavailable';
}

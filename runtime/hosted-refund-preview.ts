import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isCanonicalAccountId } from '../packages/payments/account-key.ts';
import { verifyBuyerExpense } from '../packages/payments/buyer-expense.ts';
import { mainnetMirror, type MirrorNodeReader, mirrorTransactionId } from '../packages/payments/mirror.ts';
import { positiveTinybar } from '../packages/payments/tinybar.ts';
import { directChannel, directProof } from './hosted-direct.ts';
import { canonicalModel } from './hosted-roster.ts';
import { hostedApplicationId } from './hosted-revenue.ts';
import { invokedDirectly } from './node-entrypoint.ts';

const network = 'hedera:mainnet', asset = '0.0.0';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
type Row = Record<string, unknown>;
function requireBinding(ok: unknown): asserts ok {
  if (!ok) throw Error('Verified source and ledger binding required.');
}

function ownerOnlyFile(file: string) {
  requireBinding(isAbsolute(file) && process.getuid);
  const dir = lstatSync(dirname(file)), stat = lstatSync(file);
  requireBinding(
    dir.isDirectory() && stat.isFile() &&
      [dir, stat].every((s) => s.uid === process.getuid!() && (s.mode & 0o077) === 0),
  );
}

// Only select payment bindings and flags for output presence. Prompts, bearers, signatures and output text stay in storage.
function snapshot(file: string, id: string) {
  ownerOnlyFile(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    requireBinding(db.prepare('PRAGMA application_id').get()?.application_id === hostedApplicationId);
    requireBinding(db.prepare('PRAGMA user_version').get()?.user_version === 1);
    const one = (table: string, cols: string) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(table)) return null;
      return db.prepare('SELECT ' + cols + ' FROM ' + table + ' WHERE order_id=?').get(id) as Row | undefined ?? null;
    };
    return {
      order: one(
        'hosted_orders',
        'order_id,model,buyer_account,fee_payer,payment_url,recipient,amount_atomic,verified_tx,consensus_timestamp,mirror_url,checkout_until,delivered_digest IS NOT NULL AS delivered,public_sale',
      ),
      pin: one(
        'hosted_quote_policies',
        `policy_json,policy_sha256,reserve_microusd, json_extract(policy_json,'$.model') AS model,
      CAST(json_extract(policy_json,'$.amount_atomic') AS TEXT) AS amount,
      json_extract(policy_json,'$.reserve_microusd') AS reserve`,
      ),
      native: one('hosted_native_invoices', 'issued,candidate,transaction_id,proof'),
      quote: one('payment_orders', 'quote'),
      attempt: one('payment_attempts', 'transaction_id,status,fingerprint'),
      spend: one(
        'spend',
        `transaction_id,vendor,status,reserved_microusd,updated_at,
     (output_text IS NOT NULL OR output_sha256 IS NOT NULL OR usage IS NOT NULL) AS has_output`,
      ),
    };
  } finally {
    db.close();
  }
}

export async function inspectRefund(
  file: string,
  id: string,
  tx: string,
  merchant: string,
  read: MirrorNodeReader = fetch,
  now = Math.floor(Date.now() / 1000),
  priorRefundTx?: string,
) {
  const txId = mirrorTransactionId(tx);
  requireBinding(
    /^mn_[a-zA-Z0-9_-]{1,61}$/.test(id) && isCanonicalAccountId(merchant) && tx.length <= 96 && txId &&
      (priorRefundTx === undefined ||
        priorRefundTx.length <= 96 && mirrorTransactionId(priorRefundTx) && priorRefundTx.startsWith(merchant + '@')),
  );
  const s = snapshot(file, id), o = s.order, pin = s.pin;
  requireBinding(
    o && o.order_id === id && o.verified_tx === tx && o.recipient === merchant &&
      isCanonicalAccountId(o.buyer_account) && o.buyer_account !== merchant && isCanonicalAccountId(o.fee_payer) &&
      positiveTinybar(o.amount_atomic) && typeof o.model === 'string' && typeof o.payment_url === 'string' &&
      typeof o.consensus_timestamp === 'string' && /^[1-9]\d{9}\.\d{9}$/.test(o.consensus_timestamp) &&
      o.mirror_url === mainnetMirror + '/api/v1/transactions/' + txId + '?nonce=0&scheduled=false' &&
      typeof o.checkout_until === 'number' && Number.isSafeInteger(o.checkout_until),
  );
  requireBinding(
    pin && typeof pin.policy_json === 'string' && hash(pin.policy_json) === pin.policy_sha256 &&
      pin.amount === o.amount_atomic &&
      pin.model === canonicalModel(o.model) && pin.reserve === pin.reserve_microusd &&
      typeof pin.reserve === 'number' && pin.reserve > 0,
  );
  const buyer = o.buyer_account, amount = o.amount_atomic, sp = s.spend;
  requireBinding(!sp || sp.transaction_id === tx && sp.vendor === o.model && sp.reserved_microusd === pin.reserve);
  const channel = s.native ? directChannel : 'x402';
  if (s.native) {
    requireBinding(
      !s.quote && !s.attempt && o.fee_payer === buyer && s.native.transaction_id === tx && s.native.candidate === tx &&
        typeof s.native.issued === 'number' && Number.isSafeInteger(s.native.issued),
    );
    const proof = await directProof(
      {
        order_id: id,
        buyer_account: buyer,
        recipient: merchant,
        amount_atomic: amount,
        issued: s.native.issued,
        checkout_until: o.checkout_until,
      },
      tx,
      read,
      now,
    );
    requireBinding(
      proof && JSON.stringify(proof) === s.native.proof && proof.consensus_timestamp === o.consensus_timestamp &&
        proof.mirror_url === o.mirror_url,
    );
  } else {
    const path = new URL(o.payment_url);
    requireBinding(
      path.protocol === 'https:' && path.href === path.origin + '/api/mainnet/inference/orders/' + id + '/payment' &&
        s.attempt?.status === 'settled' && s.attempt.transaction_id === tx &&
        typeof s.attempt.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(s.attempt.fingerprint),
    );
    const expected = {
      x402Version: 2,
      resource: { url: o.payment_url, mimeType: 'application/json' },
      accepts: [{
        scheme: 'exact',
        network,
        asset,
        amount,
        payTo: merchant,
        maxTimeoutSeconds: 120,
        extra: { feePayer: o.fee_payer, orderId: id },
      }],
    };
    requireBinding(s.quote?.quote === JSON.stringify(expected));
    const proof = await verifyBuyerExpense(
      {
        network,
        asset,
        orderId: id,
        memo: id,
        buyerAccount: buyer,
        payTo: merchant,
        feePayer: o.fee_payer,
        amountAtomic: amount,
        maxTinybar: amount,
        transactionId: tx,
      },
      tx,
      read,
    );
    requireBinding(
      proof.status === 'confirmed' && proof.evidence.consensus_timestamp === o.consensus_timestamp &&
        proof.evidence.ref === o.mirror_url,
    );
  }
  const memo = 'hrf1-' + hash('hosted-refund-v1\n' + network + '\n' + tx + '\n' + id).slice(0, 40);
  if (priorRefundTx) {
    const proof = await directProof(
      {
        order_id: memo,
        buyer_account: merchant,
        recipient: buyer,
        amount_atomic: amount,
        issued: Number(o.consensus_timestamp.split('.')[0]),
        checkout_until: now + 2,
      },
      priorRefundTx,
      read,
      now,
    );
    requireBinding(
      proof && BigInt(proof.consensus_timestamp.replace('.', '')) > BigInt(o.consensus_timestamp.replace('.', '')),
    );
  }
  const base = {
    version: 1,
    network,
    asset,
    order_id: id,
    source_transaction_id: tx,
    source_mirror_url: o.mirror_url,
    consensus_timestamp: o.consensus_timestamp,
    payment_channel: channel,
    approval: 'none',
  };
  // Mirror I/O can outlive a worker transaction. Release the first read snapshot, then compare against a fresh one.
  if (JSON.stringify(snapshot(file, id)) !== JSON.stringify(s)) {
    return { ...base, status: 'state_changed', preview: null };
  }
  if (o.delivered === 1 || o.public_sale !== 0 || sp?.status === 'completed' || sp?.has_output === 1) {
    return { ...base, status: 'delivery_evidence_present', preview: null };
  }
  if (priorRefundTx) {
    return { ...base, status: 'already_refunded', refund_transaction_id: priorRefundTx, preview: null };
  }
  if (!sp || sp.status !== 'failed_delivery') {
    return {
      ...base,
      status: sp && ['reserved', 'uncertain'].includes(String(sp.status))
        ? 'investigate_supplier'
        : 'delivery_state_unresolved',
      preview: null,
    };
  }
  return {
    ...base,
    status: 'failed_delivery_review',
    preview: {
      kind: 'unsigned_principal_refund_preview',
      from: merchant,
      to: buyer,
      amount_atomic: amount,
      unit: 'tinybar',
      memo,
      transaction_bytes: null,
    },
    required_checks: [
      'reconcile_existing_refunds_by_order_and_source_transaction',
      'confirm_no_delivery_outside_ledger',
      'independent_owner_review',
    ],
  };
}

if (invokedDirectly(import.meta)) {
  const [file, id, tx, merchant, prior, ...extra] = process.argv.slice(2);
  try {
    requireBinding(file && id && tx && merchant && !extra.length);
    const report = await inspectRefund(file, id, tx, merchant, fetch, Math.floor(Date.now() / 1000), prior);
    console.log(JSON.stringify(report));
  } catch {
    console.error('Refund review unavailable. Check the private ledger and exact Mainnet evidence.');
    process.exitCode = 1;
  }
}

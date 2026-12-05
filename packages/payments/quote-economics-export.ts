import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InputError } from './contribution-estimate.ts';
import { exportQuoteAdmission, isQuoteOrderId } from './quote-admission.ts';

const MAX_INTAKE_JSON_BYTES = 256 * 1024;

function readOrder(path: string, orderId: string) {
  const db = new DatabaseSync(resolve(path), { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT order_id,
             CASE WHEN length(CAST(request_json AS BLOB)) <= ${MAX_INTAKE_JSON_BYTES} THEN request_json END AS request_json,
             CASE WHEN length(CAST(snapshot_json AS BLOB)) <= ${MAX_INTAKE_JSON_BYTES} THEN snapshot_json END AS snapshot_json
      FROM admissions WHERE order_id = ? LIMIT 2
    `).all(orderId);
    if (rows.length === 0) throw new InputError('No saved admission matches that order ID.');
    const [row] = rows;
    if (rows.length !== 1 || row.order_id !== orderId || typeof row.request_json !== 'string' ||
        typeof row.snapshot_json !== 'string') {
      throw new InputError('The saved admission is ambiguous, oversized or invalid.');
    }
    return exportQuoteAdmission(orderId, row.request_json, row.snapshot_json);
  } finally { db.close(); }
}

const args = process.argv.slice(2);
if (args.length !== 2 || !args[0] || !isQuoteOrderId(args[1])) {
  console.error('Usage: node quote-economics-export.ts DATABASE ORDER_ID');
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(readOrder(args[0], args[1]), null, 2));
  } catch (error) {
    console.error(error instanceof InputError ? error.message : 'Could not read the local admissions database.');
    process.exitCode = 2;
  }
}

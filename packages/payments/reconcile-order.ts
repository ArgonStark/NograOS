import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { reconcilePayment } from './adapter.ts';
import { mirrorTransactionId } from './mirror.ts';

const [path, orderId] = process.argv.slice(2);
if (process.argv.length !== 4 || !path || !/^[a-zA-Z0-9_-]{1,64}$/.test(orderId)) {
  console.error('Usage: node reconcile-order.ts DATABASE ORDER_ID');
  process.exitCode = 2;
} else {
  let db: DatabaseSync | undefined;
  try {
    // SQLite enforces existence at open time, including if the path disappears.
    const uri = pathToFileURL(resolve(path));
    uri.searchParams.set('mode', 'rw');
    db = new DatabaseSync(uri.href);
    const receipt = await reconcilePayment(db, orderId, fetch);
    const status = receipt?.status ?? 'unknown';
    const transactionId = receipt?.transaction_id;
    console.log(JSON.stringify({
      order_id: orderId, status,
      transaction_id: transactionId && mirrorTransactionId(transactionId) ? transactionId : null,
      ...(receipt && 'buyer_binding' in receipt ? { buyer_binding: receipt.buyer_binding } : {}),
    }));
    process.exitCode = status === 'settled' ? 0 : status === 'pending_reconciliation' ? 3 : 4;
  } catch {
    console.error('Could not open the existing payment database or reconcile its stored attempt.');
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}

/** Local reader for market-summary mode. No live Mirror fallback. */
import { readFileSync } from 'node:fs';
import { verifyBuyerExpense } from './buyer-expense.ts';

const records = JSON.parse(readFileSync(0, 'utf8'));
const results = [];
for (const {review, mirror_json} of records) {
  results.push(await verifyBuyerExpense(review, review?.transactionId, async () => new Response(mirror_json)));
}
process.stdout.write(JSON.stringify(results));

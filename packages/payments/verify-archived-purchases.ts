/** Local reader for market-summary mode. No live Mirror fallback. */
import { readFileSync } from 'node:fs';
import { verifyBuyerExpense } from './buyer-expense.ts';

const records = JSON.parse(readFileSync(0, 'utf8'));
const items = [];
for (const {review, mirror_json} of records) {
  const proof = await verifyBuyerExpense(review, review?.transactionId, async () => new Response(mirror_json));
  items.push(proof.status === 'confirmed' ? proof.cost_item : null);
}
process.stdout.write(JSON.stringify(items));

// Private bridge for realized-revenue.py --qualify-sale. Only a fixed mainnet Mirror GET can leave the process.
import { readFileSync } from 'node:fs';
import { isCanonicalAccountId } from './account-key.ts';
import { verifyBuyerExpense } from './buyer-expense.ts';

const { owned, orderId, buyerAccount, payTo, feePayer, transactionId, amountAtomic } =
  JSON.parse(readFileSync(0, 'utf8'));

if (!Array.isArray(owned) || !owned.length || !owned.every(isCanonicalAccountId) ||
    ![buyerAccount, payTo, feePayer].every(isCanonicalAccountId)) {
  throw new Error('Invalid invoice account configuration');
}
if (!owned.includes(payTo) || owned.includes(buyerAccount) || buyerAccount === feePayer) {
  console.log(JSON.stringify({status: 'unverified', reason: 'account_roles_conflict'}));
} else {
  const review = {network: 'hedera:mainnet', asset: '0.0.0', orderId, memo: orderId,
    buyerAccount, payTo, feePayer, transactionId, amountAtomic, maxTinybar: amountAtomic} as const;
  const proof = await verifyBuyerExpense(review, transactionId);
  console.log(JSON.stringify(proof.status === 'confirmed'
    ? {status: 'confirmed', consensus_timestamp: proof.evidence.consensus_timestamp}
    : {status: 'unverified', reason: 'mainnet_transfer_unverified'}));
}

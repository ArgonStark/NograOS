import { isCanonicalAccountId } from './account-key.ts';
import { mirrorTransactionId, readNativeHbarPayment, type MirrorNodeReader } from './mirror.ts';
import { positiveTinybar } from './tinybar.ts';
import type { prepareBuyerPaymentDraft } from './buyer-draft.ts';

type BuyerReview = ReturnType<typeof prepareBuyerPaymentDraft>['review'];
const unverified = Object.freeze({ status: 'unverified', evidence: null } as const);

export async function verifyBuyerExpense(review: BuyerReview, transactionId: string, read: MirrorNodeReader = fetch) {
  if (!review || typeof transactionId !== 'string') return unverified;
  const { network, asset, orderId, memo, buyerAccount, payTo, feePayer, amountAtomic, maxTinybar } = review;
  if (network !== 'hedera:mainnet' || asset !== '0.0.0' || typeof orderId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(orderId) || memo !== orderId ||
      ![buyerAccount, payTo, feePayer].every(isCanonicalAccountId) || new Set([buyerAccount, payTo, feePayer]).size !== 3 ||
      transactionId !== review.transactionId || !transactionId.startsWith(feePayer + '@') ||
      transactionId.length > 96 || !mirrorTransactionId(transactionId) ||
      !positiveTinybar(amountAtomic) || !positiveTinybar(maxTinybar) || BigInt(amountAtomic) > BigInt(maxTinybar)) return unverified;

  const record = await readNativeHbarPayment(read, transactionId, orderId);
  if (!record || record.fee === null || record.fee < 0n || !record.noCustomFeesOrRewards) return unverified;

  const principal = BigInt(amountAtomic);
  let buyerDebited = false;
  let sellerCredited = false;
  let feeDebit = 0n;
  let feeCredits = 0n;
  for (const { account, amount, direct } of record.transfers) {
    if (!direct || !isCanonicalAccountId(account)) return unverified;
    if (account === buyerAccount) {
      if (buyerDebited || amount !== -principal) return unverified;
      buyerDebited = true;
    } else if (account === payTo) {
      if (sellerCredited || amount !== principal) return unverified;
      sellerCredited = true;
    } else if (account === feePayer) {
      if (amount > 0n) return unverified;
      feeDebit -= amount;
    } else {
      if (amount < 0n) return unverified;
      feeCredits += amount;
    }
  }
  if (!buyerDebited || !sellerCredited || feeDebit !== record.fee || feeCredits !== record.fee) return unverified;
  return { status: 'confirmed' as const, evidence: {
    kind: 'buyer_payment', network, asset, order_id: orderId, transaction_id: transactionId,
    buyer: buyerAccount, recipient: payTo, fee_payer: feePayer, amount_atomic: amountAtomic,
    consensus_timestamp: record.timestamp, ref: record.url,
  } };
}

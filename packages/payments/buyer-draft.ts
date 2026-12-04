import { AccountId, Hbar, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';
import Long from 'long';
import { isCanonicalAccountId } from './account-key.ts';
import { readBuyerChallenge, type ChallengeExpectations } from './buyer-challenge.ts';
export { readBuyerChallenge } from './buyer-challenge.ts';

type BuyerExpectations = ChallengeExpectations & {
  payTo: string;
  feePayer: string;
  buyerAccount: string;
  nodeAccountIds: readonly string[];
};

export function prepareBuyerPaymentDraft(response: Response, expected: BuyerExpectations) {
  const { resourceUrl, orderId, payTo, feePayer, buyerAccount, maxTinybar, nodeAccountIds } = expected;
  if (!Array.isArray(nodeAccountIds) || !nodeAccountIds.length ||
      ![buyerAccount, payTo, feePayer, ...nodeAccountIds].every(isCanonicalAccountId) ||
      buyerAccount === feePayer || buyerAccount === payTo ||
      new Set(nodeAccountIds).size !== nodeAccountIds.length) throw new Error('Invalid independent buyer terms');
  const accepted = readBuyerChallenge(response, expected);
  if (accepted.payTo !== payTo || accepted.extra.feePayer !== feePayer) throw new Error('Payment challenge conflicts with buyer terms');
  const { amount } = accepted;
  const transactionId = TransactionId.generate(feePayer);
  const duration = Math.min(120, accepted.maxTimeoutSeconds);
  const transaction = new TransferTransaction()
    .setTransactionId(transactionId)
    .setNodeAccountIds(nodeAccountIds.map(id => AccountId.fromString(id)))
    .setTransactionValidDuration(duration)
    .setTransactionMemo(orderId)
    .addHbarTransfer(buyerAccount, Hbar.fromTinybars(Long.fromString('-' + amount)))
    .addHbarTransfer(payTo, Hbar.fromTinybars(Long.fromString(amount)))
    .freeze();
  const envelope = Object.freeze({ x402Version: 2, resource: Object.freeze({ url: resourceUrl }), accepted });
  const review = Object.freeze({
    resourceUrl, orderId, memo: orderId, buyerAccount, payTo, feePayer, network: accepted.network,
    asset: accepted.asset, amountAtomic: amount, maxTinybar, transactionId: transactionId.toString(),
    validDurationSeconds: duration, nodeAccountIds: Object.freeze([...nodeAccountIds]),
  });
  return { transaction, review, envelope };
}

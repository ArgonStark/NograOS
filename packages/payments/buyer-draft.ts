import { AccountId, Hbar, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';
import { parseTree, type ParseError } from 'jsonc-parser';
import Long from 'long';
import { positiveTinybar } from './tinybar.ts';
import { fields } from './json-response.ts';
import { isCanonicalAccountId } from './account-key.ts';

type ChallengeExpectations = {
  resourceUrl: string;
  orderId: string;
  maxTinybar: string;
};

type BuyerExpectations = ChallengeExpectations & {
  payTo: string;
  feePayer: string;
  buyerAccount: string;
  nodeAccountIds: readonly string[];
};

// The recipient and fee payer returned here are terms advertised by the server.
export function readBuyerChallenge(response: Response, { resourceUrl, orderId, maxTinybar }: ChallengeExpectations) {
  if (typeof resourceUrl !== 'string' || !URL.canParse(resourceUrl) ||
      !['http:', 'https:'].includes(new URL(resourceUrl).protocol) ||
      typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(orderId) ||
      !positiveTinybar(maxTinybar)) throw new Error('Invalid independent buyer terms');

  const header = response.headers.get('PAYMENT-REQUIRED');
  if (response.status !== 402 || !header || header.length > 65_536) throw new Error('Expected x402 challenge');
  const bytes = Buffer.from(header, 'base64');
  if (bytes.toString('base64') !== header) throw new Error('Invalid challenge encoding');
  const errors: ParseError[] = [];
  const root = fields(parseTree(new TextDecoder('utf-8', { fatal: true }).decode(bytes), errors, { disallowComments: true }));
  const accepts = root?.get('accepts');
  if (errors.length || root?.get('x402Version')?.value !== 2 ||
      accepts?.type !== 'array' || accepts.children?.length !== 1) throw new Error('Expected one v2 payment option');

  const resource = fields(root.get('resource'));
  const term = fields(accepts.children[0]);
  const extra = fields(term?.get('extra'));
  const amount = term?.get('amount')?.value;
  const payTo = term?.get('payTo')?.value;
  const feePayer = extra?.get('feePayer')?.value;
  const timeout = term?.get('maxTimeoutSeconds')?.value;
  if (resource?.get('url')?.value !== resourceUrl || term?.get('scheme')?.value !== 'exact' ||
      term.get('network')?.value !== 'hedera:mainnet' || term.get('asset')?.value !== '0.0.0' ||
      !isCanonicalAccountId(payTo) || !isCanonicalAccountId(feePayer) ||
      extra?.get('orderId')?.value !== orderId || !positiveTinybar(amount) || BigInt(amount) > BigInt(maxTinybar) ||
      !Number.isSafeInteger(timeout) || timeout < 1) throw new Error('Payment challenge conflicts with buyer terms');

  const method = extra.get('assetTransferMethod');
  if ((method && method.value !== 'cryptoTransfer') ||
      [...extra.keys()].some(key => !['assetTransferMethod', 'orderId', 'feePayer'].includes(key)) ||
      [...term.keys()].some(key => !['scheme', 'network', 'asset', 'amount', 'payTo', 'maxTimeoutSeconds', 'extra'].includes(key))) throw new Error('Unsupported Hedera payment requirements');

  return Object.freeze({
    scheme: 'exact', network: 'hedera:mainnet', asset: '0.0.0', amount, payTo,
    maxTimeoutSeconds: timeout, extra: Object.freeze({
      orderId, feePayer, ...(method ? { assetTransferMethod: 'cryptoTransfer' } : {}),
    }),
  });
}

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

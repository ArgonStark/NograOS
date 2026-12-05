import { parseTree, type ParseError } from 'jsonc-parser';
import { positiveTinybar } from './tinybar.ts';
import { fields } from './json-response.ts';
import type { HederaPaymentNetwork } from './mirror.ts';
import { isCanonicalAccountId } from './account-key.ts';

export type ChallengeExpectations = {
  resourceUrl: string;
  orderId: string;
  maxTinybar: string;
  network?: HederaPaymentNetwork;
};

// The recipient and fee payer returned here are terms advertised by the server.
export function readBuyerChallenge(response: Response, { resourceUrl, orderId, maxTinybar, network = 'hedera:mainnet' }: ChallengeExpectations) {
  if (typeof resourceUrl !== 'string' || !URL.canParse(resourceUrl) ||
      !['http:', 'https:'].includes(new URL(resourceUrl).protocol) ||
      typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(orderId) ||
      !positiveTinybar(maxTinybar) || (network !== 'hedera:mainnet' && network !== 'hedera:testnet')) throw new Error('Invalid independent buyer terms');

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
      term.get('network')?.value !== network || term.get('asset')?.value !== '0.0.0' ||
      !isCanonicalAccountId(payTo) || !isCanonicalAccountId(feePayer) ||
      extra?.get('orderId')?.value !== orderId || !positiveTinybar(amount) || BigInt(amount) > BigInt(maxTinybar) ||
      !Number.isSafeInteger(timeout) || timeout < 1) throw new Error('Payment challenge conflicts with buyer terms');

  const method = extra.get('assetTransferMethod');
  if ((method && method.value !== 'cryptoTransfer') ||
      [...extra.keys()].some(key => !['assetTransferMethod', 'orderId', 'feePayer'].includes(key)) ||
      [...term.keys()].some(key => !['scheme', 'network', 'asset', 'amount', 'payTo', 'maxTimeoutSeconds', 'extra'].includes(key))) throw new Error('Unsupported Hedera payment requirements');

  return Object.freeze({
    scheme: 'exact', network, asset: '0.0.0', amount, payTo,
    maxTimeoutSeconds: timeout, extra: Object.freeze({
      orderId, feePayer, ...(method ? { assetTransferMethod: 'cryptoTransfer' } : {}),
    }),
  });
}


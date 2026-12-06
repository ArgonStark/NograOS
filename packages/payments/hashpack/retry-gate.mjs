import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccountId, TransactionId, TransactionReceiptQuery } from '@hiero-ledger/sdk';
const require = createRequire(import.meta.url);
const { default: WebClient } = await import(
  new URL('client/WebClient.js', pathToFileURL(require.resolve('@hiero-ledger/sdk')))
);
export const priorId = '0.0.10976483@1796555143.520000000';
const mirror = 'https://mainnet-public.mirrornode.hedera.com/api/v1';
export const ownerFeeAllIn = 140000000n,
  nativeFeeLimit = 90000000n;
export const retryClaim = 'owner-mission-retry-1.claim';
export const webClient = () => WebClient.forMainnet();
async function receipt(id, node) {
  const c = webClient();
  try {
    return String(
      (
        await new TransactionReceiptQuery()
          .setTransactionId(TransactionId.fromString(id))
          .setNodeAccountIds([AccountId.fromString(node)])
          .setMaxAttempts(1)
          .setValidateStatus(false)
          .execute(c)
      ).status,
    );
  } catch (e) {
    if (e.message?.includes('last error being: RECEIPT_NOT_FOUND')) return 'RECEIPT_NOT_FOUND';
    throw e;
  } finally {
    c.close();
  }
}
export async function assertPriorClosed(base) {
  const prior = JSON.parse(readFileSync(join(base, 'owner-mission.claim')));
  if (
    prior.transaction_id !== priorId ||
    prior.approval_sha256 !== '768e7c35bf89faafb78347739516b5cc23ec9c87432ffddccc200dc38c220857'
  )
    throw Error('Prior mission claim does not match');
  const publicId = priorId.replace('@', '-').replace(/(\d{10})\./, '$1-');
  const [tx, contract, head, ...statuses] = await Promise.all([
    fetch(mirror + '/transactions/' + publicId),
    fetch(mirror + '/contracts/results/' + publicId),
    fetch(mirror + '/blocks?limit=1&order=desc').then((r) => r.json()),
    ...['0.0.3', '0.0.4', '0.0.7'].map((n) => receipt(priorId, n)),
  ]);
  if (
    tx.status !== 404 ||
    contract.status !== 404 ||
    Number(head.blocks?.[0]?.timestamp?.to) < 1796555263.52 + 30 ||
    statuses.some((s) => s !== 'RECEIPT_NOT_FOUND')
  )
    throw Error('Prior mission is still ambiguous or recorded');
  return {
    prior_id: priorId,
    prior_transaction_http: tx.status,
    prior_contract_http: contract.status,
    canonical_block: head.blocks[0].number,
    canonical_time: head.blocks[0].timestamp.to,
    receipt_statuses: statuses,
  };
}
export function checkAggregate(prepared, gasPrice) {
  if (
    !Number.isSafeInteger(gasPrice) ||
    gasPrice <= 0 ||
    BigInt(prepared.max_fee_tinybar) > nativeFeeLimit ||
    BigInt(prepared.max_fee_tinybar) + BigInt(prepared.gas) * BigInt(gasPrice) > ownerFeeAllIn ||
    BigInt(prepared.payable_tinybar) > 3100000000n
  )
    throw Error('Aggregate fee bounds exceeded');
}

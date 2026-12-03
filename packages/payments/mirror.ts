import { readBoundedText } from './json-response.ts';

export type MirrorNodeReader = (request: Request) => Promise<Response>;

export const mainnetMirror = 'https://mainnet-public.mirrornode.hedera.com';
const entityId = '(?:0|[1-9]\\d*)';

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mirrorTransactionId(transactionId: string): string | undefined {
  const match = new RegExp(
    `^(${entityId}\\.${entityId}\\.${entityId})@([1-9]\\d*)\\.(\\d{9})$`,
  ).exec(transactionId);
  return match && match[0] === transactionId ? `${match[1]}-${match[2]}-${match[3]}` : undefined;
}

export async function confirmsNativeHbarPayment(
  read: MirrorNodeReader,
  transactionId: string,
  orderId: string,
  recipient: string,
  amountAtomic: string,
): Promise<boolean> {
  const mirrorId = mirrorTransactionId(transactionId);
  if (!mirrorId) return false;

  let body: unknown;
  try {
    const url = `${mainnetMirror}/api/v1/transactions/${mirrorId}?nonce=0&scheduled=false`;
    const response = await read(new Request(url, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5_000),
    }));
    if (response.status !== 200 || response.redirected || !response.body ||
        (response.url && response.url !== url)) return false;
    const text = await readBoundedText(response.body, 256 * 1024);
    if (text === null) return false;
    // OpenAPI amounts are JSON int64. Use the original token before a JS
    // number can round it. Strings and non-integer JSON numbers stay invalid.
    body = JSON.parse(text, (key, value, context?: { source?: string }) => {
      const source = context?.source ?? '';
      if (key !== 'amount' || typeof value !== 'number' || !/^-?\d{1,19}$/.test(source)) {
        return value;
      }
      return BigInt(source);
    });
  } catch {
    return false;
  }

  if (!object(body) || !Array.isArray(body.transactions) || !body.transactions.every(object)) return false;
  const parents = body.transactions.filter(row =>
    row.transaction_id === mirrorId && row.nonce === 0 && row.scheduled === false,
  );
  // Duplicate submissions may have their own fee records. Ignore those
  // explicit duplicates, and require exactly one other parent record.
  const finalRecords = parents.filter(row => row.result !== 'DUPLICATE_TRANSACTION');
  if (finalRecords.length !== 1) return false;
  const record = finalRecords[0];
  if (record.result !== 'SUCCESS' || record.name !== 'CRYPTOTRANSFER' ||
      typeof record.consensus_timestamp !== 'string' || !/^\d+\.\d{9}$/.test(record.consensus_timestamp) ||
      record.parent_consensus_timestamp != null ||
      record.memo_base64 !== Buffer.from(orderId).toString('base64') ||
      !Array.isArray(record.transfers) ||
      !Array.isArray(record.token_transfers) || record.token_transfers.length ||
      !Array.isArray(record.nft_transfers) || record.nft_transfers.length) return false;

  let credit = 0n;
  for (const transfer of record.transfers) {
    if (!object(transfer) || typeof transfer.account !== 'string' ||
        typeof transfer.amount !== 'bigint' ||
        transfer.amount < -9_223_372_036_854_775_808n ||
        transfer.amount > 9_223_372_036_854_775_807n) return false;
    if (transfer.account === recipient) credit += transfer.amount;
  }
  return credit === BigInt(amountAtomic);
}

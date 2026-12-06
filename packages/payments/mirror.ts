import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import { fields, readBoundedText } from './json-response.ts';

export type MirrorNodeReader = (request: Request) => Promise<Response>;

export const mainnetMirror = 'https://mainnet-public.mirrornode.hedera.com';
export const testnetMirror = 'https://testnet.mirrornode.hedera.com';
export type HederaPaymentNetwork = 'hedera:mainnet' | 'hedera:testnet';
const entityId = '(?:0|[1-9]\\d*)';

export function mirrorTransactionId(transactionId: string): string | undefined {
  const match = new RegExp(`^(${entityId}\\.${entityId}\\.${entityId})@([1-9]\\d*)\\.(\\d{9})$`).exec(transactionId);
  return match && match[0] === transactionId ? `${match[1]}-${match[2]}-${match[3]}` : undefined;
}

function int64(node: Node | undefined, text: string) {
  if (node?.type !== 'number' || node.length > 20) return null;
  const token = text.slice(node.offset, node.offset + node.length);
  if (!/^-?\d{1,19}$/.test(token)) return null;
  const value = BigInt(token);
  return BigInt.asIntN(64, value) === value ? value : null;
}

function emptyArray(node?: Node) {
  return node?.type === 'array' && node.children?.length === 0;
}

// Both directions use the same parent selection, order binding and exact int64 parsing.
export async function readNativeHbarPayment(read: MirrorNodeReader, transactionId: string, orderId: string,
  network: HederaPaymentNetwork = 'hedera:mainnet') {
  const mirrorId = mirrorTransactionId(transactionId);
  if (!mirrorId) return null;
  const origin = network === 'hedera:mainnet' ? mainnetMirror : network === 'hedera:testnet' ? testnetMirror : null;
  if (!origin) return null;
  const url = `${origin}/api/v1/transactions/${mirrorId}?nonce=0&scheduled=false`;
  try {
    const response = await read(new Request(url, {
      method: 'GET', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5_000),
    }));
    if (response.status !== 200 || response.redirected || !response.body ||
        (response.url && response.url !== url)) return null;
    const text = await readBoundedText(response.body, 256 * 1024);
    if (text === null) return null;
    const errors: ParseError[] = [];
    const root = fields(parseTree(text, errors, { disallowComments: true }));
    const rows = root?.get('transactions');
    if (errors.length || rows?.type !== 'array') return null;
    if (root?.has('links') && fields(root.get('links'))?.get('next')?.type !== 'null') return null;

    let record: Map<string, Node> | undefined;
    for (const row of rows.children ?? []) {
      const entry = fields(row);
      const id = entry?.get('transaction_id')?.value;
      const nonce = int64(entry?.get('nonce'), text);
      const scheduled = entry?.get('scheduled')?.value;
      if (!entry || typeof id !== 'string' || nonce === null || nonce < 0n || typeof scheduled !== 'boolean') return null;
      if (id !== mirrorId || nonce !== 0n || scheduled || entry.get('result')?.value === 'DUPLICATE_TRANSACTION') continue;
      if (record) return null;
      record = entry;
    }
    const timestamp = record?.get('consensus_timestamp')?.value;
    if (!record || record.get('result')?.value !== 'SUCCESS' || record.get('name')?.value !== 'CRYPTOTRANSFER' ||
        typeof timestamp !== 'string' || !/^\d+\.\d{9}$/.test(timestamp) ||
        (record.has('parent_consensus_timestamp') && record.get('parent_consensus_timestamp')?.type !== 'null') ||
        record.get('memo_base64')?.value !== Buffer.from(orderId).toString('base64') ||
        !emptyArray(record.get('token_transfers')) || !emptyArray(record.get('nft_transfers'))) return null;
    const list = record.get('transfers');
    if (list?.type !== 'array') return null;
    const transfers: {account: string; amount: bigint; direct: boolean}[] = [];
    for (const row of list.children ?? []) {
      const entry = fields(row);
      const account = entry?.get('account')?.value;
      const amount = int64(entry?.get('amount'), text);
      if (!entry || typeof account !== 'string' || amount === null) return null;
      transfers.push({ account, amount, direct: entry.get('is_approval')?.value === false });
    }
    // The single-transaction handler queries assessed_custom_fee and omits the key when
    // there are no rows. The list handler does not provide equivalent fee evidence.
    const assessed = record.get('assessed_custom_fees');
    const noAssessedFees = emptyArray(assessed) || (assessed === undefined && root?.size === 1);
    return {
      url, timestamp, transfers, fee: int64(record.get('charged_tx_fee'), text),
      noCustomFeesOrRewards: noAssessedFees && emptyArray(record.get('staking_reward_transfers')),
    };
  } catch {
    return null;
  }
}

export async function confirmsNativeHbarPayment(
  read: MirrorNodeReader, transactionId: string, orderId: string, recipient: string, amountAtomic: string,
  network: HederaPaymentNetwork = 'hedera:mainnet',
): Promise<boolean> {
  const record = await readNativeHbarPayment(read, transactionId, orderId, network);
  if (!record) return false;
  let credit = 0n;
  for (const transfer of record.transfers) {
    if (transfer.account === recipient) credit += transfer.amount;
  }
  return credit === BigInt(amountAtomic);
}

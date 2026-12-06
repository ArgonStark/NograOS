import { createHash } from 'node:crypto';
import { isCanonicalAccountId } from '../packages/payments/account-key.ts';
import { fields, readJsonFields } from '../packages/payments/json-response.ts';
import { mainnetMirror, type MirrorNodeReader, readNativeHbarPayment } from '../packages/payments/mirror.ts';
import type { Supply } from './hosted-roster.ts';

export const directChannel = 'hedera_native_transfer';
export const rateUrl = mainnetMirror + '/api/v1/network/exchangerate';
export const claimWindow = 1800;
export type Rate = {
  cents: number;
  hbars: number;
  expires: number;
  observed: number;
};
export async function exchangeRate(
  read: MirrorNodeReader,
  now: number,
): Promise<Rate> {
  const response = await read(
    new Request(rateUrl, {
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(5000),
    }),
  );
  if (response.url && response.url !== rateUrl) {
    throw Error('Exchange origin mismatch');
  }
  const data = await readJsonFields(response, 8192);
  const observed = data?.get('timestamp')?.value;
  const rate = (name: string) => {
    const row = fields(data?.get(name));
    const cents = row?.get('cent_equivalent')?.value;
    const hbars = row?.get('hbar_equivalent')?.value;
    const expires = row?.get('expiration_time')?.value;
    if (
      ![cents, hbars, expires].every(Number.isSafeInteger) || cents < 1 ||
      hbars < 1 ||
      cents > 2147483647 || hbars > 2147483647 || cents < hbars / 100 ||
      cents > hbars * 1000
    ) {
      throw Error('Invalid network exchange rate');
    }
    return { cents, hbars, expires, observed: now };
  };
  if (
    typeof observed !== 'string' || !/^\d{10}\.\d{9}$/.test(observed) ||
    Number(observed) > now + 2 || Number(observed) < now - 7200
  ) throw Error('Stale network exchange rate');
  const current = rate('current_rate');
  const next = rate('next_rate');
  if (
    Number(observed) >= current.expires || next.expires <= current.expires ||
    next.expires - current.expires > 7200
  ) throw Error('Invalid exchange rate validity');
  const active = now < current.expires ? current : next;
  if (active.expires < now + 181 || active.expires > now + 7200) {
    throw Error('Exchange rate expires too soon');
  }
  return active;
}
export function pricedPolicy(policy: Supply, rate: Rate) {
  // 10,000 microUSD per US cent and 100,000,000 tinybar per HBAR. Include an operating allowance and 100% markup.
  const target = 2n * (BigInt(policy.reserve_microusd) + 500n);
  const denominator = BigInt(rate.cents);
  const floor = (target * 10000n * BigInt(rate.hbars) + denominator - 1n) /
    denominator;
  const amount = floor > BigInt(policy.amount_atomic) ? floor.toString() : policy.amount_atomic;
  const raw = policy.policy_json.replace(
    /"amount_atomic":[0-9]+,/,
    '"amount_atomic":' + amount + ',',
  );
  return {
    ...policy,
    amount_atomic: amount,
    policy_json: raw,
    policy_sha256: createHash('sha256').update(raw).digest('hex'),
  };
}

type Terms = {
  order_id: string;
  buyer_account: string;
  recipient: string;
  amount_atomic: string;
  issued: number;
  checkout_until: number;
};
export async function directProof(
  terms: Terms,
  tx: string,
  read: MirrorNodeReader,
  now: number,
) {
  const { buyer_account: buyer, recipient, amount_atomic, order_id } = terms;
  if (
    !isCanonicalAccountId(buyer) || !isCanonicalAccountId(recipient) ||
    buyer === recipient ||
    !tx.startsWith(buyer + '@') || tx.length > 96
  ) return null;
  const record = await readNativeHbarPayment(read, tx, order_id);
  if (
    !record || record.fee === null || record.fee < 0n ||
    !record.noCustomFeesOrRewards
  ) return null;
  const consensus = BigInt(record.timestamp.replace('.', ''));
  const bound = (seconds: number) => BigInt(seconds) * 1000000000n;
  if (
    consensus < bound(terms.issued) ||
    consensus >= bound(terms.checkout_until) || consensus >= bound(now + 2)
  ) return null;
  const principal = BigInt(amount_atomic);
  let debit = 0n, credit = 0n, fees = 0n;
  for (const t of record.transfers) {
    if (!t.direct || !isCanonicalAccountId(t.account)) return null;
    if (t.account === buyer) {
      if (t.amount >= 0n) return null;
      debit -= t.amount;
    } else if (t.account === recipient) {
      if (t.amount <= 0n) return null;
      credit += t.amount;
    } else {
      if (t.amount <= 0n) return null;
      fees += t.amount;
    }
  }
  if (
    debit !== principal + record.fee || credit !== principal ||
    fees !== record.fee
  ) return null;
  return {
    network: 'hedera:mainnet',
    asset: '0.0.0',
    memo: order_id,
    buyer,
    recipient,
    amount_atomic,
    fee_atomic: record.fee.toString(),
    transaction_id: tx,
    consensus_timestamp: record.timestamp,
    mirror_url: record.url,
  };
}

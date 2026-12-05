export const revenuePath = "/api/mainnet/inference/revenue";

interface Receipt {
  order_id: string;
  transaction_id: string;
  external_gross_atomic: string;
  consensus_timestamp: string;
  mirror_url: string;
  hashscan_url: string;
}
export interface MarketRevenue { receipts: Receipt[]; gross: string }
const whole = /^(0|[1-9][0-9]*)$/;
const transaction = /^(0\.0\.[1-9][0-9]*)@([1-9][0-9]*)\.([0-9]{9})$/;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid revenue record");
  return value as Record<string, unknown>;
}
function nativeMainnet(item: Record<string, unknown>) {
  return item.network === "hedera:mainnet" && item.asset === "0.0.0" && item.unit === "tinybar";
}
export function readMarketRevenue(value: unknown): MarketRevenue {
  const report = record(value);
  if (report.version !== 1 || !nativeMainnet(report) || !Array.isArray(report.receipts)
    || typeof report.settled_external_gross_atomic !== "string" || !whole.test(report.settled_external_gross_atomic)) {
    throw new Error("Invalid revenue report");
  }
  let sum = 0n;
  const orders = new Set<string>();
  const transactions = new Set<string>();
  const receipts = report.receipts.map(raw => {
    const item = record(raw);
    const tx = typeof item.transaction_id === "string" && item.transaction_id.match(transaction);
    if (!nativeMainnet(item) || item.status !== "qualified" || !tx || typeof item.order_id !== "string"
      || !/^[A-Za-z0-9_-]{1,64}$/.test(item.order_id) || typeof item.external_gross_atomic !== "string"
      || !/^[1-9][0-9]{0,18}$/.test(item.external_gross_atomic) || BigInt(item.external_gross_atomic) > 9223372036854775807n
      || typeof item.consensus_timestamp !== "string" || !/^[1-9][0-9]*\.[0-9]{9}$/.test(item.consensus_timestamp)
      || orders.has(item.order_id) || transactions.has(tx[0])) throw new Error("Unqualified or repeated sale");
    const id = `${tx[1]}-${tx[2]}-${tx[3]}`;
    const mirror = `https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/${id}?nonce=0&scheduled=false`;
    const explorer = `https://hashscan.io/mainnet/transaction/${id}`;
    if (item.mirror_url !== mirror || item.hashscan_url !== explorer) throw new Error("Receipt links differ");
    orders.add(item.order_id);
    transactions.add(tx[0]);
    sum += BigInt(item.external_gross_atomic);
    return { order_id: item.order_id, transaction_id: tx[0], external_gross_atomic: item.external_gross_atomic,
      consensus_timestamp: item.consensus_timestamp, mirror_url: mirror, hashscan_url: explorer };
  });
  if (sum.toString() !== report.settled_external_gross_atomic) throw new Error("Receipt amounts differ from total");
  return { receipts, gross: sum.toString() };
}

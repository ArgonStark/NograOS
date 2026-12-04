import { formatAmount, receiptStatus } from "../format";
import type { Snapshot } from "../types";

export function ReceiptCard({ snapshot, demo }: { snapshot: Snapshot; demo: boolean }) {
  const { receipt } = snapshot;
  return (
    <section className="card" aria-labelledby="receipt-h">
      <h2 id="receipt-h">
        Payment receipt {receipt && demo && <span className="tag">Demo receipt</span>}
      </h2>
      <p className={receipt ? "ok" : "muted"}>{receiptStatus(snapshot)}</p>
      {receipt && (
        <dl className="facts">
          <dt>Network</dt>
          <dd>{receipt.network}</dd>
          <dt>Asset</dt>
          <dd>{receipt.asset === "0.0.0" ? "HBAR (0.0.0)" : receipt.asset}</dd>
          <dt>Amount</dt>
          <dd>{formatAmount(receipt)}</dd>
          <dt>Recipient</dt>
          <dd className="mono">{receipt.recipient}</dd>
          <dt>Transaction ID</dt>
          <dd className="mono">{receipt.transaction_id}</dd>
        </dl>
      )}
    </section>
  );
}

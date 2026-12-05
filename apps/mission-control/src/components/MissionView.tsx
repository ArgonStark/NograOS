import { DECISION_LABEL, deliveryOf, formatAmount, formatUnix, groupDigits, isKnownStatus, paymentOf, reasonText, statusLabel } from "../format";
import type { Snapshot, Source } from "../types";
import { LocalToolEvents } from "./LocalToolEvents";
import { ModelContextView } from "./ModelContextView";

function Badge({ status }: { status: string }) {
  const tone = isKnownStatus(status) ? status : "unknown";
  return <span className={`badge badge-${tone}`}>{statusLabel(status)}</span>;
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </>
  );
}

interface MissionViewProps {
  snapshot: Snapshot;
  source: Source;
  /** Given only for a delivered order read from the runtime. Opens its result. */
  onOpenResult?: () => void;
  openingResult?: boolean;
  /** Rendered right after the delivery card, e.g. the delivered result. */
  afterDelivery?: React.ReactNode;
}

export function MissionView({ snapshot: s, source, onOpenResult, openingResult = false, afterDelivery }: MissionViewProps) {
  const delivery = deliveryOf(s);
  const payment = paymentOf(s);
  const plain = reasonText(s.guard.reason);
  const decision = Object.prototype.hasOwnProperty.call(DECISION_LABEL, s.guard.decision) ? DECISION_LABEL[s.guard.decision] : s.guard.decision;
  const firstStep = s.steps[0]?.at_unix_s ?? null;

  return (
    <article className="mission" aria-label={`Order ${s.order_id}`}>
      <header className="mission-head">
        <div>
          <h2 className="order-id">Order {s.order_id}</h2>
          <p className="muted mono">{s.mission_id}</p>
        </div>
        <div className="head-side">
          <Badge status={s.status} />
          <p className={`source source-${source.kind}${source.kind === "runtime" && source.stale ? " source-stale" : ""}`}>
            {source.kind === "demo" && <>Demo data: {source.label}</>}
            {source.kind === "imported" && <>Imported snapshot: {source.label}</>}
            {source.kind === "runtime" && (
              <>
                Runtime: {source.label}
                {source.stale && <span className="stale-tag">Stale</span>}
                <span className="source-time">
                  Last received {formatUnix(Math.floor(source.receivedAtMs / 1000))}
                </span>
              </>
            )}
          </p>
        </div>
        <dl className="mission-signals">
          <div><Row k="Recorded steps">{s.steps.length}</Row></div>
          <div><Row k="Quoted network">{s.quote?.network ?? "No quote"}</Row></div>
          <div><Row k="Worker assignment">{s.worker ?? "Unassigned"}</Row></div>
        </dl>
      </header>
      {source.kind === "demo" && (
        <p className="banner" role="note">
          Demo data. These missions are made up and are not live orders. No payment was made.
        </p>
      )}
      <nav className="mission-sections" aria-label="Mission sections">
        <a href="#mission-decision">Guard &amp; quote</a>
        <a href="#mission-delivery">Payment &amp; delivery</a>
        <a href="#mission-timeline">Timeline</a>
      </nav>

      <div className="cards" id="mission-decision">
        <section className="card" aria-labelledby="guard-h">
          <h3 id="guard-h">Why this decision</h3>
          <p className="big">{decision}</p>
          <p>{plain ?? "No plain-language text is known for this reason code."}</p>
          <p className="muted">
            Reason code: <code>{s.guard.reason}</code>
          </p>
        </section>

        <section className="card" aria-labelledby="quote-h">
          <h3 id="quote-h">Quote</h3>
          {s.quote ? (
            <dl className="facts">
              <Row k="Quoted price">{formatAmount(s.quote.asset, s.quote.amount_atomic)}</Row>
              <Row k="Estimated cost">{formatAmount(s.quote.asset, s.quote.estimated_cost_atomic)}</Row>
              <Row k="Estimated time">{s.quote.estimated_seconds} s</Row>
              <Row k="Deadline">
                {formatUnix(s.quote.deadline_unix_s)}
                {firstStep !== null && s.quote.deadline_unix_s >= firstStep && <span className="muted"> ({s.quote.deadline_unix_s - firstStep} s after the first step)</span>}
              </Row>
              <Row k="Network">{s.quote.network}</Row>
              <Row k="Exact amount">
                <code>{s.quote.amount_atomic}</code>
              </Row>
            </dl>
          ) : (
            <p className="muted">No quote in this snapshot.</p>
          )}
        </section>
      </div>

      {s.model_context && <ModelContextView check={s.model_context} source={source} />}
      <section className="card" id="mission-delivery" aria-labelledby="life-h">
        <h3 id="life-h">Quote, payment and delivery</h3>
        <p className="muted">These are three separate events. One does not imply another.</p>
        <ol className="life">
          <li>
            <span className="life-name">Quote</span>
            <span className="life-state">{s.quote ? "Received" : "Not in snapshot"}</span>
          </li>
          <li data-testid="payment-row">
            <span className="life-name">Payment</span>
            <span className="life-state">
              {{
                none: "No receipt",
                mismatch: "Receipt does not match this order",
                pending: "Waiting for confirmation",
                settled: "Settled (confirmed)",
                unknown: payment.kind === "unknown" ? `Unrecognised receipt status "${payment.receipt.status}"` : "",
              }[payment.kind]}
            </span>
          </li>
          <li data-testid="delivery-row">
            <span className="life-name">Delivery</span>
            <span className="life-state">{delivery.label}</span>
            <span className="muted life-note">{delivery.note}</span>
          </li>
        </ol>
        {delivery.delivered && source.kind === "runtime" && onOpenResult && (
          <button type="button" className="btn btn-quiet open-result" onClick={onOpenResult} disabled={openingResult}>
            Open delivered result
          </button>
        )}
        <p className="muted">Worker: {s.worker ?? "Unassigned"}</p>
      </section>

      {afterDelivery}

      <section className="card" aria-labelledby="receipt-h">
        <h3 id="receipt-h">Payment receipt</h3>
        {payment.kind === "none" && <p className="muted">No receipt.</p>}
        {payment.kind === "mismatch" && (
          <p className="warn" role="alert">
            This receipt is for order <code>{payment.receipt.order_id}</code>, not <code>{s.order_id}</code>. It is
            not shown as payment for this order.
          </p>
        )}
        {payment.kind === "pending" && <p className="muted">Payment sent, still waiting for confirmation. Not settled yet.</p>}
        {payment.kind === "settled" && <p className="ok">Payment confirmed. Settlement does not by itself mean delivery.</p>}
        {payment.kind === "unknown" && <p className="muted">The receipt status is not one this page knows.</p>}
        {payment.kind !== "none" && payment.kind !== "mismatch" && (
          <dl className="facts">
            <Row k="Order">{payment.receipt.order_id}</Row>
            <Row k="Status">
              <code>{payment.receipt.status}</code>
            </Row>
            <Row k="Network">{payment.receipt.network}</Row>
            <Row k="Asset">{payment.receipt.asset === "0.0.0" ? "HBAR (0.0.0)" : payment.receipt.asset}</Row>
            <Row k="Amount">{formatAmount(payment.receipt.asset, payment.receipt.amount_atomic)}</Row>
            <Row k="Recipient">
              <code>{payment.receipt.recipient}</code>
            </Row>
            <Row k="Transaction ID">
              <code>{payment.receipt.transaction_id}</code>
            </Row>
          </dl>
        )}
        {payment.kind === "mismatch" && (
          <dl className="facts">
            <Row k="Receipt order">{payment.receipt.order_id}</Row>
            <Row k="Amount (raw)">
              <code>{groupDigits(payment.receipt.amount_atomic)}</code>
            </Row>
            <Row k="Transaction ID">
              <code>{payment.receipt.transaction_id}</code>
            </Row>
          </dl>
        )}
      </section>

      <section className="card" id="mission-timeline" aria-labelledby="steps-h">
        <h3 id="steps-h">Timeline</h3>
        {s.steps.length === 0 ? (
          <p className="muted">No steps recorded.</p>
        ) : (
          <ol className="steps">
            {s.steps.map((step, i) => (
              <li key={i}>
                <span className="step-no" aria-hidden="true">{i + 1}</span>
                <span className="step-name">{statusLabel(step.status)}</span>
                <time className="muted" dateTime={new Date(step.at_unix_s * 1000).toISOString()}>
                  {formatUnix(step.at_unix_s)}
                </time>
              </li>
            ))}
          </ol>
        )}
      </section>
      <LocalToolEvents events={s.local_tool_events} />
    </article>
  );
}

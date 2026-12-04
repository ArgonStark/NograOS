import { deliveryOf } from "../format";
import type { SnapshotEntry } from "../types";
import { ReceiptCard } from "./ReceiptCard";
import { StatusBadge } from "./StatusBadge";
import { Timeline } from "./Timeline";

export function MissionDetail({ entry }: { entry: SnapshotEntry }) {
  const { snapshot, kind } = entry;
  const demo = kind === "demo";
  const delivery = deliveryOf(snapshot);
  return (
    <article className="detail" aria-label={`Order ${snapshot.order_id}`}>
      <header className="detail-head">
        <div>
          <h2 className="detail-title">Order {snapshot.order_id}</h2>
          <p className="muted mono">
            {snapshot.mission_id} · worker {snapshot.worker ?? "not assigned"}
          </p>
        </div>
        <div className="detail-badges">
          {demo && <span className="tag">Demo</span>}
          <StatusBadge status={snapshot.status} />
        </div>
      </header>

      <div className="cards">
        <section className={`card guard guard-${snapshot.guard.decision}`} aria-labelledby="guard-h">
          <h2 id="guard-h">Why this decision</h2>
          <p className="guard-decision">
            {{ pending: "Pending", approved: "Allowed to run", rejected: "Refused" }[snapshot.guard.decision]}
          </p>
          <p>{snapshot.guard.reason}</p>
        </section>

        <section className="card" aria-labelledby="delivery-h">
          <h2 id="delivery-h">Delivery</h2>
          <p className="delivery-label">{delivery.label}</p>
          <p className="muted">{delivery.detail}</p>
        </section>

        <ReceiptCard snapshot={snapshot} demo={demo} />
      </div>

      <section className="card" aria-labelledby="steps-h">
        <h2 id="steps-h">Steps</h2>
        <Timeline steps={snapshot.steps} />
      </section>
    </article>
  );
}

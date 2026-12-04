import type { SnapshotEntry } from "../types";
import { StatusBadge } from "./StatusBadge";

interface Props {
  entries: SnapshotEntry[];
  selected: number;
  onSelect: (index: number) => void;
}

export function MissionList({ entries, selected, onSelect }: Props) {
  return (
    <nav className="list" aria-label="Orders">
      <ul>
        {entries.map(({ kind, snapshot }, i) => (
          <li key={snapshot.mission_id}>
            <button
              type="button"
              className="item"
              aria-current={i === selected ? "true" : undefined}
              onClick={() => onSelect(i)}
            >
              <span className="item-top">
                <span className="item-id">{snapshot.order_id}</span>
                {kind === "demo" && <span className="tag">Demo</span>}
              </span>
              <StatusBadge status={snapshot.status} />
              <span className="item-reason">{snapshot.guard.reason}</span>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

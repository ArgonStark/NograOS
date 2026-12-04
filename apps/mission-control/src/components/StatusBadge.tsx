import { STATUS_LABEL } from "../format";
import type { MissionStatus } from "../types";

const MARK: Record<MissionStatus, string> = {
  quoted: "◔",
  awaiting_approval: "◔",
  rejected: "✕",
  delivered: "✓",
};

export function StatusBadge({ status }: { status: MissionStatus }) {
  return (
    <span className={`badge badge-${status}`}>
      <span aria-hidden="true">{MARK[status]}</span> {STATUS_LABEL[status]}
    </span>
  );
}

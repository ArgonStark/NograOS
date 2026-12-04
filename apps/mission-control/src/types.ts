// Mirrors the mission snapshot described in contracts/order-v1.md.

export type MissionStatus =
  | "quoted"
  | "awaiting_approval"
  | "rejected"
  | "delivered";

export type GuardDecision = "pending" | "approved" | "rejected";

export type StepOutcome = "done" | "failed" | "skipped" | "pending";

export interface Guard {
  decision: GuardDecision;
  reason: string;
}

export interface Step {
  name: string;
  /** ISO 8601 timestamp; null when the step has not happened. */
  at: string | null;
  outcome: StepOutcome;
  detail?: string;
}

export interface Receipt {
  network: string;
  asset: string;
  /** Unsigned base-10 integer string, in the asset's smallest unit. */
  amount_atomic: string;
  recipient: string;
  transaction_id: string;
}

export interface Snapshot {
  order_id: string;
  mission_id: string;
  worker: string | null;
  status: MissionStatus;
  guard: Guard;
  steps: Step[];
  receipt: Receipt | null;
}

/** Where a snapshot came from. Demo entries are never shown as live orders. */
export type SnapshotKind = "demo" | "provided";

export interface SnapshotEntry {
  kind: SnapshotKind;
  snapshot: Snapshot;
}

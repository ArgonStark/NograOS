import type {
  Guard,
  GuardDecision,
  MissionStatus,
  Receipt,
  Snapshot,
  Step,
  StepOutcome,
} from "./types";

const STATUSES: MissionStatus[] = [
  "quoted",
  "awaiting_approval",
  "rejected",
  "delivered",
];
const DECISIONS: GuardDecision[] = ["pending", "approved", "rejected"];
const OUTCOMES: StepOutcome[] = ["done", "failed", "skipped", "pending"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown, field: string): string {
  if (typeof v !== "string") throw new Error(`${field} must be a string`);
  return v;
}

function oneOf<T extends string>(v: unknown, allowed: T[], field: string): T {
  if (typeof v === "string" && (allowed as string[]).includes(v)) return v as T;
  throw new Error(`${field} must be one of ${allowed.join(", ")}`);
}

function parseGuard(v: unknown): Guard {
  if (!isRecord(v)) throw new Error("guard must be an object");
  return {
    decision: oneOf(v.decision, DECISIONS, "guard.decision"),
    reason: str(v.reason, "guard.reason"),
  };
}

function parseStep(v: unknown, i: number): Step {
  if (!isRecord(v)) throw new Error(`steps[${i}] must be an object`);
  const at = v.at ?? null;
  if (at !== null && Number.isNaN(Date.parse(str(at, `steps[${i}].at`)))) {
    throw new Error(`steps[${i}].at must be an ISO timestamp`);
  }
  const step: Step = {
    name: str(v.name, `steps[${i}].name`),
    at: at as string | null,
    outcome: oneOf(v.outcome, OUTCOMES, `steps[${i}].outcome`),
  };
  if (v.detail !== undefined) step.detail = str(v.detail, `steps[${i}].detail`);
  return step;
}

function parseReceipt(v: unknown): Receipt {
  if (!isRecord(v)) throw new Error("receipt must be an object or null");
  const amount = str(v.amount_atomic, "receipt.amount_atomic");
  if (!/^(0|[1-9][0-9]*)$/.test(amount)) {
    throw new Error("receipt.amount_atomic must be a base-10 integer string");
  }
  return {
    network: str(v.network, "receipt.network"),
    asset: str(v.asset, "receipt.asset"),
    amount_atomic: amount,
    recipient: str(v.recipient, "receipt.recipient"),
    transaction_id: str(v.transaction_id, "receipt.transaction_id"),
  };
}

/** Validates untrusted JSON. Throws an Error naming the first bad field. */
export function parseSnapshot(input: unknown): Snapshot {
  if (!isRecord(input)) throw new Error("snapshot must be an object");
  if (!Array.isArray(input.steps ?? [])) {
    throw new Error("steps must be an array");
  }
  const steps = ((input.steps as unknown[]) ?? []).map(parseStep);
  const receipt =
    input.receipt === null || input.receipt === undefined
      ? null
      : parseReceipt(input.receipt);
  const worker = input.worker ?? null;
  return {
    order_id: str(input.order_id, "order_id"),
    mission_id: str(input.mission_id, "mission_id"),
    worker: worker === null ? null : str(worker, "worker"),
    status: oneOf(input.status, STATUSES, "status"),
    guard: parseGuard(input.guard),
    steps,
    receipt,
  };
}

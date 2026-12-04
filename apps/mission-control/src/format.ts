import type { Receipt, Snapshot } from "./types";

const TINYBAR_PER_HBAR = 100_000_000n;

/** `4200` -> `4,200`. Uses BigInt, so amounts above 2^53 stay exact. */
export function groupDigits(amount: string): string {
  return BigInt(amount).toLocaleString("en-US");
}

/** Smallest-unit amount, with an HBAR equivalent for the native Hedera asset. */
export function formatAmount(asset: string, amount: string): string {
  const grouped = groupDigits(amount);
  if (asset !== "0.0.0") return `${grouped} (smallest unit of ${asset})`;
  const atomic = BigInt(amount);
  const whole = atomic / TINYBAR_PER_HBAR;
  const frac = (atomic % TINYBAR_PER_HBAR).toString().padStart(8, "0").replace(/0+$/, "");
  return `${grouped} tinybar (${frac ? `${whole}.${frac}` : `${whole}`} HBAR)`;
}

/** Unix seconds -> `2026-12-03 18:32:55 UTC`. The zone is always stated. */
export function formatUnix(seconds: number): string {
  const d = new Date(seconds * 1000);
  if (Number.isNaN(d.getTime())) return "invalid time";
  return `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

const STATUS_LABEL: Record<string, string> = {
  quoted: "Quoted",
  awaiting_approval: "Awaiting approval",
  rejected: "Rejected",
  delivered: "Delivered",
  queued: "Queued",
  local_tools_stopped: "Local tools stopped",
  running: "Running",
  expired: "Expired",
};

/** Known statuses get a label; anything else stays neutral and shows its raw value. */
export function statusLabel(status: string): string {
  return isKnownStatus(status) ? STATUS_LABEL[status] : `Unrecognised status "${status}"`;
}

export function isKnownStatus(status: string): boolean {
  return Object.prototype.hasOwnProperty.call(STATUS_LABEL, status);
}

const REASON_TEXT: Record<string, string> = {
  within_budget_and_deadline: "The quote fits the buyer's ceiling and the delivery window.",
  over_budget: "The quote is higher than the buyer's ceiling.",
  deadline_too_short: "The estimated work time is longer than the delivery window.",
  awaiting_spending_approval: "Waiting for the owner to approve the spend.",
};

/** Plain-language reason for a guard code, or null when the code is unknown. */
export function reasonText(code: string): string | null {
  return Object.prototype.hasOwnProperty.call(REASON_TEXT, code) ? REASON_TEXT[code] : null;
}

export const DECISION_LABEL: Record<string, string> = {
  approved: "Approved",
  denied: "Denied",
  pending: "Pending",
};

export type PaymentState =
  | { kind: "none" }
  | { kind: "mismatch"; receipt: Receipt }
  | { kind: "pending"; receipt: Receipt }
  | { kind: "settled"; receipt: Receipt }
  | { kind: "unknown"; receipt: Receipt };

/** Payment is judged from the receipt alone, and only if it belongs to this order. */
export function paymentOf(s: Snapshot): PaymentState {
  const r = s.receipt;
  if (r === null) return { kind: "none" };
  if (r.order_id !== s.order_id) return { kind: "mismatch", receipt: r };
  if (r.status === "pending_reconciliation") return { kind: "pending", receipt: r };
  if (r.status === "settled") return { kind: "settled", receipt: r };
  return { kind: "unknown", receipt: r };
}

/** Delivery follows the mission status only. A settled payment never implies delivery. */
export function deliveryOf(s: Snapshot): { label: string; note: string; delivered: boolean } {
  switch (s.status) {
    case "delivered":
      return { label: "Delivered", note: "The mission reports that the result was delivered.", delivered: true };
    case "rejected":
      return { label: "Not delivered", note: "The order was rejected, so no work ran.", delivered: false };
    case "expired":
      return { label: "Expired", note: "The delivery deadline passed.", delivered: false };
    case "queued":
    case "running":
    case "quoted":
    case "awaiting_approval":
      return { label: "Not delivered yet", note: "Delivery has not happened.", delivered: false };
    default:
      return { label: "Not confirmed", note: `Status "${s.status}" is not one this page knows, so delivery is not claimed.`, delivered: false };
  }
}

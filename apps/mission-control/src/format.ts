import type { MissionStatus, Receipt, Snapshot } from "./types";

const TINYBAR_PER_HBAR = 100_000_000n;

/** "4200" -> "4,200 tinybar" (+ HBAR for the native Hedera asset). */
export function formatAmount(receipt: Pick<Receipt, "asset" | "amount_atomic">): string {
  const atomic = BigInt(receipt.amount_atomic);
  const grouped = atomic.toLocaleString("en-US");
  if (receipt.asset !== "0.0.0") return `${grouped} (smallest unit of ${receipt.asset})`;
  const whole = atomic / TINYBAR_PER_HBAR;
  const frac = (atomic % TINYBAR_PER_HBAR).toString().padStart(8, "0").replace(/0+$/, "");
  const hbar = frac ? `${whole}.${frac}` : `${whole}`;
  return `${grouped} tinybar (${hbar} HBAR)`;
}

/** UTC clock time, so the same snapshot reads the same on every machine. */
export function formatTime(iso: string | null): string {
  if (iso === null) return "not yet";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "invalid time";
  return `${d.toISOString().slice(11, 19)} UTC`;
}

export function formatDate(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

/** Seconds from the first step to this step, or null when either is missing. */
export function offsetSeconds(first: string | null, at: string | null): number | null {
  if (first === null || at === null) return null;
  return Math.round((Date.parse(at) - Date.parse(first)) / 1000);
}

export const STATUS_LABEL: Record<MissionStatus, string> = {
  quoted: "Quoted",
  awaiting_approval: "Awaiting approval",
  rejected: "Rejected",
  delivered: "Delivered",
};

export interface DeliveryInfo {
  label: string;
  detail: string;
}

/** Delivery state shown to the owner, derived from the snapshot status. */
export function deliveryOf(s: Snapshot): DeliveryInfo {
  switch (s.status) {
    case "delivered":
      return { label: "Delivered", detail: "The worker returned its result." };
    case "rejected":
      return { label: "Not delivered", detail: "The order was rejected, so no work ran." };
    case "awaiting_approval":
      return { label: "Not started", detail: "Work starts after the spend is approved." };
    case "quoted":
      return { label: "Not started", detail: "Quoted. No worker or payment yet." };
  }
}

export function receiptStatus(s: Snapshot): string {
  if (s.receipt) return "Receipt on file";
  if (s.status === "rejected") return "No receipt. Nothing was paid because the order was rejected.";
  if (s.status === "delivered") return "No receipt in this snapshot, although the order is marked delivered.";
  return "No receipt yet. Payment has not happened.";
}

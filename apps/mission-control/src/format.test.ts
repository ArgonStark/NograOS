import { describe, expect, it } from "vitest";
import { deliveryOf, formatAmount, formatUnix, groupDigits, paymentOf, reasonText, statusLabel } from "./format";
import type { Snapshot } from "./types";

const base: Snapshot = {
  order_id: "o1", mission_id: "mission-o1", status: "quoted", worker: null, receipt: null, quote: null,
  guard: { decision: "approved", reason: "within_budget_and_deadline" }, steps: [],
};
const receipt = (over: Partial<NonNullable<Snapshot["receipt"]>> = {}) => ({
  order_id: "o1", network: "hedera:mainnet", asset: "0.0.0", amount_atomic: "4200",
  recipient: "0.0.1", status: "settled", transaction_id: "0.0.2@1.0", ...over,
});

describe("amounts", () => {
  it("shows tinybar and HBAR", () => {
    expect(formatAmount("0.0.0", "4200")).toBe("4,200 tinybar (0.000042 HBAR)");
    expect(formatAmount("0.0.0", "150000000")).toBe("150,000,000 tinybar (1.5 HBAR)");
  });
  it("keeps every digit above 2^53", () => {
    expect(groupDigits("9223372036854775807")).toBe("9,223,372,036,854,775,807");
    expect(formatAmount("0.0.0", "9223372036854775807")).toContain("92233720368.54775807 HBAR");
  });
});

describe("time", () => {
  it("states the zone", () => {
    expect(formatUnix(1796322775)).toBe("2026-12-03 18:32:55 UTC");
  });
});

describe("status and reason text", () => {
  it("labels known statuses and keeps unknown ones raw", () => {
    expect(statusLabel("quoted")).toBe("Quoted");
    expect(statusLabel("executing")).toBe('Unrecognised status "executing"');
  });
  it("explains known reason codes only", () => {
    expect(reasonText("over_budget")).toMatch(/higher than the buyer's ceiling/);
    expect(reasonText("something_new")).toBeNull();
  });
});

describe("payment and delivery stay separate", () => {
  it("no receipt", () => expect(paymentOf(base).kind).toBe("none"));
  it("pending reconciliation is not settled", () => {
    expect(paymentOf({ ...base, receipt: receipt({ status: "pending_reconciliation" }) }).kind).toBe("pending");
  });
  it("a receipt for another order is a mismatch", () => {
    expect(paymentOf({ ...base, receipt: receipt({ order_id: "other" }) }).kind).toBe("mismatch");
  });
  it("a settled payment does not change delivery", () => {
    const s = { ...base, receipt: receipt() };
    expect(paymentOf(s).kind).toBe("settled");
    expect(deliveryOf(s).delivered).toBe(false);
  });
  it("delivery follows the mission status", () => {
    expect(deliveryOf({ ...base, status: "delivered" }).delivered).toBe(true);
    expect(deliveryOf({ ...base, status: "executing" }).label).toBe("Not confirmed");
  });
});

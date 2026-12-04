import { describe, expect, it } from "vitest";
import { DEMO_ENTRIES } from "./demo";
import { parseSnapshot } from "./snapshot";

const MINIMAL = {
  order_id: "demo-001",
  mission_id: "mission-001",
  worker: "acer",
  status: "awaiting_approval",
  guard: { decision: "pending", reason: "Awaiting spending approval" },
  steps: [],
  receipt: null,
};

describe("parseSnapshot", () => {
  it("accepts the sample snapshot from the task description", () => {
    expect(parseSnapshot(MINIMAL).guard.decision).toBe("pending");
  });
  it("accepts every demo snapshot", () => {
    for (const { snapshot } of DEMO_ENTRIES) {
      expect(parseSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    }
  });
  it("accepts a null worker", () => {
    expect(parseSnapshot({ ...MINIMAL, worker: null }).worker).toBeNull();
  });
  it("rejects an unknown status", () => {
    expect(() => parseSnapshot({ ...MINIMAL, status: "paid" })).toThrow(/status/);
  });
  it("rejects a numeric amount_atomic", () => {
    const receipt = { network: "n", asset: "0.0.0", amount_atomic: 4200, recipient: "r", transaction_id: "t" };
    expect(() => parseSnapshot({ ...MINIMAL, receipt })).toThrow(/amount_atomic/);
  });
  it("rejects a non-canonical amount_atomic", () => {
    const receipt = { network: "n", asset: "0.0.0", amount_atomic: "04200", recipient: "r", transaction_id: "t" };
    expect(() => parseSnapshot({ ...MINIMAL, receipt })).toThrow(/amount_atomic/);
  });
  it("rejects non-objects", () => {
    expect(() => parseSnapshot("x")).toThrow();
  });
});

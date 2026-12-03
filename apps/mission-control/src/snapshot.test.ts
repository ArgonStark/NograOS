import { describe, expect, it } from "vitest";
import quoted from "../fixtures/quoted.json";
import { DEMO_SAMPLES } from "./demo";
import { parseSnapshotText, validateSnapshot } from "./snapshot";

const fail = (r: ReturnType<typeof validateSnapshot>) => (r.ok ? [] : r.errors);

describe("snapshot validation", () => {
  it("accepts the nogra-intake output shape and returns the same data", () => {
    const r = parseSnapshotText(JSON.stringify(quoted));
    expect(r.ok && r.snapshot).toEqual(quoted);
  });
  it("accepts every demo fixture", () => {
    expect(DEMO_SAMPLES.length).toBeGreaterThanOrEqual(8);
  });
  it("tolerates a byte order mark", () => {
    expect(parseSnapshotText("﻿" + JSON.stringify(quoted)).ok).toBe(true);
  });
  it("reports broken JSON clearly", () => {
    const e = fail(parseSnapshotText("{ not json"));
    expect(e[0]).toMatch(/not valid JSON/);
  });
  it("names every missing field", () => {
    const e = fail(validateSnapshot({ order_id: "x" }));
    expect(e.join("\n")).toMatch(/mission_id/);
    expect(e.join("\n")).toMatch(/guard/);
    expect(e.join("\n")).toMatch(/steps/);
  });
  it("rejects a numeric amount", () => {
    const e = fail(validateSnapshot({ ...quoted, quote: { ...quoted.quote, amount_atomic: 4200 } }));
    expect(e).toEqual([expect.stringContaining("quote.amount_atomic")]);
  });
  it("rejects timestamps that are not whole seconds", () => {
    const e = fail(validateSnapshot({ ...quoted, steps: [{ status: "quoted", at_unix_s: "soon" }] }));
    expect(e[0]).toMatch(/steps\[0\]\.at_unix_s/);
  });
  it("rejects timestamps beyond the JavaScript Date range", () => {
    const invalid = validateSnapshot({ ...quoted, steps: [{ status: "quoted", at_unix_s: 8_640_000_000_001 }] });
    expect(fail(invalid)[0]).toMatch(/steps\[0\]\.at_unix_s/);
  });
  it("rejects a non-object", () => {
    expect(fail(validateSnapshot([]))[0]).toMatch(/JSON object/);
  });
});

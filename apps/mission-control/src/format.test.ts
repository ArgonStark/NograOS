import { describe, expect, it } from "vitest";
import { formatAmount, formatTime, offsetSeconds } from "./format";

describe("formatAmount", () => {
  it("shows tinybar and HBAR for the native asset", () => {
    expect(formatAmount({ asset: "0.0.0", amount_atomic: "4200" })).toBe(
      "4,200 tinybar (0.000042 HBAR)",
    );
    expect(formatAmount({ asset: "0.0.0", amount_atomic: "150000000" })).toBe(
      "150,000,000 tinybar (1.5 HBAR)",
    );
  });
  it("keeps integers exact beyond 2^53", () => {
    expect(formatAmount({ asset: "0.0.0", amount_atomic: "9223372036854775807" })).toContain(
      "9,223,372,036,854,775,807 tinybar",
    );
  });
});

describe("time helpers", () => {
  it("prints UTC clock time", () => {
    expect(formatTime("2026-05-01T09:10:12Z")).toBe("09:10:12 UTC");
    expect(formatTime(null)).toBe("not yet");
  });
  it("measures offsets in seconds", () => {
    expect(offsetSeconds("2026-05-01T09:10:00Z", "2026-05-01T09:10:12Z")).toBe(12);
    expect(offsetSeconds(null, "2026-05-01T09:10:12Z")).toBeNull();
  });
});

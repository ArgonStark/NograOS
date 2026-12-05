import { expect, it } from "vitest";
import { readAvailability } from "./workerAvailability";

const now = 1796477600;
const valid = { version: 1, service_id: "text-inference", model: "nogra-local", mode: "quote-only",
  purchase_enabled: false, worker: { state: "recent", valid_until_unix_s: 1796477610 } };

it("accepts fresh recent evidence for the alias", () => {
  expect(readAvailability(valid, "nogra-local", now)).toEqual({ state: "recent", validUntil: 1796477610 });
});

it("accepts negative evidence", () => {
  expect(readAvailability({ ...valid, worker: { state: "unavailable" } }, "nogra-local", now))
    .toEqual({ state: "unavailable" });
});

it("rejects mismatched or invalid evidence", () => {
  const unknown = { state: "unknown" };
  expect(readAvailability(valid, "other-alias", now)).toEqual(unknown);
  expect(readAvailability({ ...valid, version: 2 }, "nogra-local", now)).toEqual(unknown);
  expect(readAvailability({ ...valid, mode: "purchase" }, "nogra-local", now)).toEqual(unknown);
  expect(readAvailability({ ...valid, purchase_enabled: true }, "nogra-local", now)).toEqual(unknown);
  expect(readAvailability({ ...valid, service_id: "x" }, "nogra-local", now)).toEqual(unknown);
  expect(readAvailability({ ...valid, worker: { state: "busy" } }, "nogra-local", now)).toEqual(unknown);
  expect(readAvailability({ ...valid, worker: { state: "recent", valid_until_unix_s: "1796477610" } },
    "nogra-local", now)).toEqual(unknown);
  expect(readAvailability([], "nogra-local", now)).toEqual(unknown);
  expect(readAvailability(null, "nogra-local", now)).toEqual(unknown);
});

it("rejects expired and implausibly distant expiry", () => {
  const unknown = { state: "unknown" };
  expect(readAvailability(valid, "nogra-local", 1796477610)).toEqual(unknown);
  expect(readAvailability(valid, "nogra-local", 1796477700)).toEqual(unknown);
  expect(readAvailability({ ...valid, worker: { state: "recent", valid_until_unix_s: now + 100000 } },
    "nogra-local", now)).toEqual(unknown);
});

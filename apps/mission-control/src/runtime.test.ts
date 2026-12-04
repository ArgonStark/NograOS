import { describe, expect, it, vi } from "vitest";
import quoted from "../fixtures/quoted.json";
import { fetchSnapshot, isValidOrderId, snapshotPath } from "./runtime";

const reply = (body: string, status = 200) => () => Promise.resolve(new Response(body, { status }));

describe("order ID", () => {
  it("accepts 1 to 64 letters, digits, hyphens and underscores", () => {
    for (const id of ["a", "sample-001", "A_b-9", "x".repeat(64)]) expect(isValidOrderId(id)).toBe(true);
  });
  it("rejects everything else", () => {
    for (const id of ["", "x".repeat(65), "a b", "a/b", "a?x=1", "é", "a.b", "../etc"]) {
      expect(isValidOrderId(id)).toBe(false);
    }
  });
});

describe("fetchSnapshot", () => {
  it("asks the same origin for the order's snapshot", async () => {
    const f = vi.fn(reply(JSON.stringify(quoted)));
    const r = await fetchSnapshot("sample-001", undefined, f);
    expect(f).toHaveBeenCalledWith("/api/orders/sample-001/snapshot", expect.objectContaining({ cache: "no-store" }));
    expect(snapshotPath("a b")).toBe("/api/orders/a%20b/snapshot");
    expect(r.ok && r.snapshot.order_id).toBe("sample-001");
  });
  it("404 is not_found", async () => {
    const r = await fetchSnapshot("sample-001", undefined, reply("nope", 404));
    expect(!r.ok && r.error.kind).toBe("not_found");
  });
  it("other HTTP errors are server errors", async () => {
    const r = await fetchSnapshot("sample-001", undefined, reply("", 503));
    expect(!r.ok && r.error.message).toMatch(/HTTP 503/);
  });
  it("a thrown fetch is a network error", async () => {
    const r = await fetchSnapshot("sample-001", undefined, () => Promise.reject(new TypeError("Failed to fetch")));
    expect(!r.ok && r.error.kind).toBe("network");
  });
  it("an aborted fetch rejects instead of reporting an error", async () => {
    const c = new AbortController();
    c.abort();
    await expect(fetchSnapshot("sample-001", c.signal, () => Promise.reject(new DOMException("x", "AbortError")))).rejects.toBeDefined();
  });
  it("an HTML page is invalid JSON", async () => {
    const r = await fetchSnapshot("sample-001", undefined, reply("<!doctype html><html></html>"));
    expect(!r.ok && r.error.kind).toBe("invalid_json");
  });
  it("JSON that breaks the contract lists the fields", async () => {
    const r = await fetchSnapshot("sample-001", undefined, reply(JSON.stringify({ order_id: "sample-001" })));
    expect(!r.ok && r.error.kind === "invalid_snapshot" && r.error.details.join(" ")).toMatch(/mission_id/);
  });
  it("an answer for a different order is refused", async () => {
    const r = await fetchSnapshot("other-order", undefined, reply(JSON.stringify(quoted)));
    expect(!r.ok && r.error.kind).toBe("mismatch");
  });
});

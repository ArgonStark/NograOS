import { describe, expect, it, vi } from "vitest";
import sample from "../fixtures/result-contract-sample.json";
import { fetchResult, resultPath, validateResult } from "./result";

const reply = (body: string, status = 200) => () => Promise.resolve(new Response(body, { status }));
const errors = (v: unknown) => {
  const r = validateResult(v);
  return r.ok ? [] : r.errors;
};
const row = (id: string, answer: unknown = "a", evidence: unknown = "e") => ({ id, answer, evidence });

describe("validateResult", () => {
  it("accepts the official sample and keeps row order and text exactly", () => {
    const r = validateResult(sample);
    expect(r.ok && r.result).toEqual(sample);
  });
  it("accepts a null/null row", () => {
    const r = validateResult({ order_id: "o", rows: [row("a", null, null)] });
    expect(r.ok).toBe(true);
  });
  it("accepts 16 rows and rejects 17 or none", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => row(`d${i}`));
    expect(validateResult({ order_id: "o", rows: rows(16) }).ok).toBe(true);
    expect(errors({ order_id: "o", rows: rows(17) }).join()).toMatch(/1 to 16 rows/);
    expect(errors({ order_id: "o", rows: [] }).join()).toMatch(/1 to 16 rows/);
  });
  it("rejects an answer without evidence and the other way round", () => {
    expect(errors({ order_id: "o", rows: [row("a", "x", null)] }).join()).toMatch(/both be text or both be null/);
    expect(errors({ order_id: "o", rows: [row("a", null, "x")] }).join()).toMatch(/both be text or both be null/);
  });
  it("rejects empty or blank text and wrong types", () => {
    expect(errors({ order_id: "o", rows: [row("a", "", "")] }).join()).toMatch(/answer: must be non-empty/);
    expect(errors({ order_id: "o", rows: [row("a", "  ", "x")] }).join()).toMatch(/answer: must be non-empty/);
    expect(errors({ order_id: "o", rows: [row("a", 5, "x")] }).join()).toMatch(/answer: must be non-empty/);
    expect(errors({ order_id: "o", rows: [row("a", "x", {})] }).join()).toMatch(/evidence: must be non-empty/);
  });
  it("rejects duplicate and invalid document IDs", () => {
    expect(errors({ order_id: "o", rows: [row("a"), row("a")] }).join()).toMatch(/"a" appears more than once/);
    expect(errors({ order_id: "o", rows: [row("a b")] }).join()).toMatch(/rows\[0\]\.id/);
    expect(errors({ order_id: "o", rows: [{ answer: "x", evidence: "y" }] }).join()).toMatch(/rows\[0\]\.id/);
  });
  it("rejects a missing order_id, a missing rows list and a non-object", () => {
    expect(errors({ rows: [row("a")] }).join()).toMatch(/order_id/);
    expect(errors({ order_id: "o" }).join()).toMatch(/rows: must be a list/);
    expect(errors([]).join()).toMatch(/one JSON object/);
  });
});

describe("fetchResult", () => {
  it("asks the same origin, with the ID encoded", async () => {
    const f = vi.fn(reply(JSON.stringify(sample)));
    const r = await fetchResult("sample-001", undefined, f);
    expect(f).toHaveBeenCalledWith("/api/orders/sample-001/result", expect.objectContaining({ cache: "no-store" }));
    expect(resultPath("a b")).toBe("/api/orders/a%20b/result");
    expect(r.ok && r.result.rows).toHaveLength(2);
  });
  it("404 means not delivered yet", async () => {
    const r = await fetchResult("sample-001", undefined, reply('{"error":"result_unavailable"}', 404));
    expect(!r.ok && r.error.kind).toBe("not_available");
  });
  it("other HTTP errors, network failures and bad bodies are told apart", async () => {
    const a = await fetchResult("sample-001", undefined, reply("", 503));
    expect(!a.ok && a.error.message).toMatch(/HTTP 503/);
    const b = await fetchResult("sample-001", undefined, () => Promise.reject(new TypeError("Failed to fetch")));
    expect(!b.ok && b.error.kind).toBe("network");
    const c = await fetchResult("sample-001", undefined, reply("<html></html>"));
    expect(!c.ok && c.error.kind).toBe("invalid_json");
    const d = await fetchResult("sample-001", undefined, reply(JSON.stringify({ order_id: "sample-001", rows: [] })));
    expect(!d.ok && d.error.kind).toBe("invalid_result");
  });
  it("refuses a result for another order", async () => {
    const r = await fetchResult("other-order", undefined, reply(JSON.stringify(sample)));
    expect(!r.ok && r.error.kind).toBe("mismatch");
  });
  it("an aborted request rejects instead of reporting an error", async () => {
    const c = new AbortController();
    c.abort();
    await expect(fetchResult("sample-001", c.signal, () => Promise.reject(new DOMException("x", "AbortError")))).rejects.toBeDefined();
  });
});

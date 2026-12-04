import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import deliveredFixture from "../fixtures/delivered-settled.json";
import quotedFixture from "../fixtures/quoted.json";
import sample from "../fixtures/result-contract-sample.json";
import { App } from "./App";
import type { ResultFetch } from "./result";
import type { RuntimeResult } from "./runtime";
import { validateSnapshot } from "./snapshot";
import type { Snapshot } from "./types";

// Orders the runtime could report. `sample-001` is the contract's own order ID.
function snapshotFor(orderId: string, base: object = deliveredFixture, status?: string): Snapshot {
  const raw = JSON.parse(JSON.stringify(base)) as Record<string, unknown> & { receipt: { order_id: string } | null };
  raw.order_id = orderId;
  raw.mission_id = `mission-${orderId}`;
  if (raw.receipt) raw.receipt.order_id = orderId;
  if (status) raw.status = status;
  const r = validateSnapshot(raw);
  if (!r.ok) throw new Error(r.errors.join());
  return r.snapshot;
}
const delivered = (id: string) => snapshotFor(id);
const queued = (id: string) => snapshotFor(id, quotedFixture);

const okSnap = (s: Snapshot): RuntimeResult => ({ ok: true, snapshot: s });
const okResult = (raw: unknown): ResultFetch => ({ ok: true, result: raw as never });
const failResult = (kind: "not_available" | "network" | "invalid_json" | "mismatch", message: string): ResultFetch => ({
  ok: false,
  error: { kind, message },
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(
  snapshots: Record<string, Snapshot | (() => Promise<RuntimeResult>)>,
  results: (id: string) => Promise<ResultFetch>,
) {
  const loadResult = vi.fn((id: string) => results(id));
  const load = vi.fn(async (id: string) => {
    const s = snapshots[id];
    return typeof s === "function" ? s() : okSnap(s);
  });
  render(<App load={load as never} loadResult={loadResult as never} now={() => Date.UTC(2026, 11, 3, 18, 40, 0)} />);
  return { load, loadResult };
}
const openOrder = (id: string) => {
  fireEvent.change(screen.getByLabelText("Order ID"), { target: { value: id } });
  fireEvent.click(screen.getByRole("button", { name: "Open order" }));
};
const openResultButton = () => screen.getByRole("button", { name: "Open delivered result" });

// Mixed Persian and English, with a zero-width non-joiner, a line break and a long unbroken token.
const LONG_FA =
  "ساعت کاری کتابخانه‌ی مرکزی از ۰۹:۰۰ تا ۱۷:۰۰ است (library opens at 09:00)، و در روزهای تعطیل بسته است.\n" +
  "نشانی: https://example.org/very/long/path/that/never/breaks/" + "x".repeat(120);

describe("delivered result in the page", () => {
  it("sends no result request until the owner clicks", async () => {
    const { loadResult } = setup({ "sample-001": delivered("sample-001") }, async () => okResult(sample));
    openOrder("sample-001");
    await screen.findByText(/Runtime: sample-001/);
    expect(openResultButton()).toBeInTheDocument();
    expect(loadResult).not.toHaveBeenCalled();
    expect(screen.queryByText("Delivered result")).not.toBeInTheDocument();
  });

  it("sends none for Demo samples or opened files, and shows no button", async () => {
    const { loadResult } = setup({}, async () => okResult(sample));
    // The first Demo sample is "Quoted"; pick the delivered one too.
    fireEvent.click(within(screen.getByRole("navigation", { name: "Demo samples" })).getByRole("button", { name: /Delivered and settled/ }));
    await screen.findByText(/Demo data: Delivered and settled/);
    expect(screen.queryByRole("button", { name: "Open delivered result" })).not.toBeInTheDocument();
    const input = screen.getByLabelText("Snapshot file", { selector: "input" });
    fireEvent.change(input, { target: { files: [new File([JSON.stringify(deliveredFixture)], "mine.json", { type: "application/json" })] } });
    await screen.findByText(/Imported snapshot: mine.json/);
    expect(screen.queryByRole("button", { name: "Open delivered result" })).not.toBeInTheDocument();
    expect(loadResult).not.toHaveBeenCalled();
  });

  it("offers no button for an order that is not delivered", async () => {
    const { loadResult } = setup({ "q-1": queued("q-1") }, async () => okResult(sample));
    openOrder("q-1");
    await screen.findByText(/Runtime: q-1/);
    expect(screen.queryByRole("button", { name: "Open delivered result" })).not.toBeInTheDocument();
    expect(loadResult).not.toHaveBeenCalled();
  });

  it("a paid but not delivered order has no button either", async () => {
    const paid = snapshotFor("p-1", deliveredFixture, "queued");
    expect(paid.receipt?.status).toBe("settled");
    const { loadResult } = setup({ "p-1": paid }, async () => okResult(sample));
    openOrder("p-1");
    await screen.findByText(/Runtime: p-1/);
    expect(screen.queryByRole("button", { name: "Open delivered result" })).not.toBeInTheDocument();
    expect(loadResult).not.toHaveBeenCalled();
  });

  it("shows the contract sample: an answered row with its evidence and a row with no answer", async () => {
    const { loadResult } = setup({ "sample-001": delivered("sample-001") }, async () => okResult(sample));
    openOrder("sample-001");
    await screen.findByText(/Runtime: sample-001/);
    fireEvent.click(openResultButton());
    const rows = await screen.findAllByTestId("result-row");
    expect(loadResult).toHaveBeenCalledTimes(1);
    expect(loadResult.mock.calls[0][0]).toBe("sample-001");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText("notice")).toBeInTheDocument();
    expect(within(rows[0]).getByText("09:00 on weekdays")).toBeInTheDocument();
    expect(within(rows[0]).getByText("The library opens at 09:00 on weekdays.")).toBeInTheDocument();
    expect(within(rows[1]).getByText("poster")).toBeInTheDocument();
    expect(within(rows[1]).getByText(/did not answer the question/)).toBeInTheDocument();
    expect(within(rows[1]).queryByText("Evidence")).not.toBeInTheDocument();
    // The order snapshot stays on screen next to the result.
    expect(screen.getByText("Order sample-001")).toBeInTheDocument();
  });

  it("shows long mixed Persian and English evidence verbatim, with automatic direction", async () => {
    const result = { order_id: "fa-1", rows: [{ id: "doc-fa", answer: "۰۹:۰۰ تا ۱۷:۰۰", evidence: LONG_FA }] };
    setup({ "fa-1": delivered("fa-1") }, async () => okResult(result));
    openOrder("fa-1");
    await screen.findByText(/Runtime: fa-1/);
    fireEvent.click(openResultButton());
    const quote = await screen.findByText((_, el) => el?.tagName === "BLOCKQUOTE");
    expect(quote.textContent).toBe(LONG_FA);
    expect(quote).toHaveAttribute("dir", "auto");
    expect(screen.getByText("۰۹:۰۰ تا ۱۷:۰۰")).toHaveAttribute("dir", "auto");
  });

  it("renders evidence as plain text, never as markup", async () => {
    const evil = '<img src=x onerror="alert(1)"> <b>bold</b>';
    const result = { order_id: "x-1", rows: [{ id: "d", answer: "yes", evidence: evil }] };
    setup({ "x-1": delivered("x-1") }, async () => okResult(result));
    openOrder("x-1");
    await screen.findByText(/Runtime: x-1/);
    fireEvent.click(openResultButton());
    const quote = await screen.findByText((_, el) => el?.tagName === "BLOCKQUOTE");
    expect(quote.textContent).toBe(evil);
    expect(quote.querySelector("img, b")).toBeNull();
  });

  it("shows loading, then a failure with Retry, and Retry can succeed. The snapshot and payment stay visible", async () => {
    const answers: Array<Promise<ResultFetch>> = [
      Promise.resolve(failResult("network", "Could not reach the runtime. Check the connection and try again.")),
      Promise.resolve(okResult(sample)),
    ];
    const gate = deferred<ResultFetch>();
    answers.unshift(gate.promise);
    const { loadResult } = setup({ "sample-001": delivered("sample-001") }, () => answers.shift()!);
    openOrder("sample-001");
    await screen.findByText(/Runtime: sample-001/);
    fireEvent.click(openResultButton());
    expect(screen.getByText(/Loading the delivered result/)).toBeInTheDocument();
    expect(openResultButton()).toBeDisabled();
    await act(async () => gate.resolve(failResult("not_available", 'The runtime has no delivered result for "sample-001" yet.')));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((a) => /no delivered result/.test(a.textContent ?? ""))).toBe(true);
    // The snapshot and the payment row are still there.
    expect(screen.getByText("Order sample-001")).toBeInTheDocument();
    expect(within(screen.getByTestId("payment-row")).getByText("Settled (confirmed)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" })); // network error this time
    await screen.findByText(/Could not reach the runtime/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findAllByTestId("result-row")).toHaveLength(2);
    expect(loadResult).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/Could not reach the runtime/)).not.toBeInTheDocument();
  });

  it("reports an invalid body, with the broken fields listed", async () => {
    setup({ "bad-1": delivered("bad-1") }, async () => ({
      ok: false,
      error: { kind: "invalid_result", message: "The runtime's result does not match the result contract.", details: ["rows[0]: answer and evidence must both be text or both be null"] },
    }));
    openOrder("bad-1");
    await screen.findByText(/Runtime: bad-1/);
    fireEvent.click(openResultButton());
    const alert = await screen.findByText(/does not match the result contract/);
    expect(alert).toBeInTheDocument();
    expect(screen.getByText(/both be text or both be null/)).toBeInTheDocument();
    expect(screen.queryByTestId("result-row")).not.toBeInTheDocument();
  });

  it("a result for another order is refused", async () => {
    setup({ "a-1": delivered("a-1") }, async () => failResult("mismatch", 'The runtime answered with a result for order "b-9" but "a-1" was requested. It was not used.'));
    openOrder("a-1");
    await screen.findByText(/Runtime: a-1/);
    fireEvent.click(openResultButton());
    expect(await screen.findByText(/was not used/)).toBeInTheDocument();
    expect(screen.queryByTestId("result-row")).not.toBeInTheDocument();
  });

  it("switching from order A to B while the result loads: the late answer is ignored and nothing of A is shown", async () => {
    const slowA = deferred<ResultFetch>();
    const { loadResult } = setup(
      { "a-1": delivered("a-1"), "b-2": delivered("b-2") },
      (id) => (id === "a-1" ? slowA.promise : Promise.resolve(okResult({ order_id: "b-2", rows: [{ id: "only-b", answer: "B answer", evidence: "B evidence" }] }))),
    );
    openOrder("a-1");
    await screen.findByText("Order a-1");
    fireEvent.click(openResultButton());
    expect(screen.getByText(/Loading the delivered result/)).toBeInTheDocument();
    openOrder("b-2");
    expect(screen.queryByText(/Loading the delivered result/)).not.toBeInTheDocument();
    await screen.findByText("Order b-2");
    await act(async () => slowA.resolve(okResult({ order_id: "a-1", rows: [{ id: "only-a", answer: "A answer", evidence: "A evidence" }] })));
    expect(screen.queryByText("A answer")).not.toBeInTheDocument();
    expect(screen.queryByTestId("result-row")).not.toBeInTheDocument();
    fireEvent.click(openResultButton());
    expect(await screen.findByText("B answer")).toBeInTheDocument();
    expect(screen.queryByText("A answer")).not.toBeInTheDocument();
    expect(loadResult.mock.calls.map((c) => c[0])).toEqual(["a-1", "b-2"]);
  });

  it("changing the order clears the previous result and any earlier error", async () => {
    setup(
      { "a-1": delivered("a-1"), "b-2": delivered("b-2") },
      (id) => Promise.resolve(id === "a-1" ? okResult({ order_id: "a-1", rows: [{ id: "x", answer: "A answer", evidence: "A evidence" }] }) : failResult("not_available", "none")),
    );
    openOrder("a-1");
    await screen.findByText("Order a-1");
    fireEvent.click(openResultButton());
    await screen.findByText("A answer");
    openOrder("b-2");
    await screen.findByText("Order b-2");
    expect(screen.queryByText("A answer")).not.toBeInTheDocument();
    expect(screen.queryByText("Delivered result")).not.toBeInTheDocument();
  });

  it("a Demo sample picked while the result loads drops the late answer", async () => {
    const slow = deferred<ResultFetch>();
    setup({ "a-1": delivered("a-1") }, () => slow.promise);
    openOrder("a-1");
    await screen.findByText("Order a-1");
    fireEvent.click(openResultButton());
    fireEvent.click(within(screen.getByRole("navigation", { name: "Demo samples" })).getByRole("button", { name: /Payment pending/ }));
    await screen.findByText(/Demo data: Payment pending/);
    await act(async () => slow.resolve(okResult({ order_id: "a-1", rows: [{ id: "x", answer: "late", evidence: "late" }] })));
    expect(screen.queryByText("late")).not.toBeInTheDocument();
    expect(screen.queryByText("Delivered result")).not.toBeInTheDocument();
  });

  it("Refresh of the same delivered order keeps the result; leaving the delivered state clears it", async () => {
    let call = 0;
    const answers = [delivered("a-1"), delivered("a-1"), snapshotFor("a-1", deliveredFixture, "expired")];
    setup({ "a-1": (async () => okSnap(answers[call++])) as never }, async () => okResult({ order_id: "a-1", rows: [{ id: "x", answer: "kept", evidence: "e" }] }));
    openOrder("a-1");
    await screen.findByText("Order a-1");
    fireEvent.click(openResultButton());
    await screen.findByText("kept");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(call).toBe(2));
    expect(await screen.findByText("kept")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(call).toBe(3));
    await waitFor(() => expect(screen.queryByText("kept")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Open delivered result" })).not.toBeInTheDocument();
  });

  it("Hide result closes the panel", async () => {
    setup({ "sample-001": delivered("sample-001") }, async () => okResult(sample));
    openOrder("sample-001");
    await screen.findByText("Order sample-001");
    fireEvent.click(openResultButton());
    await screen.findAllByTestId("result-row");
    fireEvent.click(screen.getByRole("button", { name: "Hide result" }));
    expect(screen.queryByTestId("result-row")).not.toBeInTheDocument();
  });
});

describe("launcher link and cancellation", () => {
  const original = window.location.href;
  const restore = () => window.history.replaceState({}, "", original);

  it("/?order=<id> opens that order straight away, and the result still waits for a click", async () => {
    window.history.replaceState({}, "", "/?order=sample-001");
    try {
      const load = vi.fn(async () => okSnap(delivered("sample-001")));
      const loadResult = vi.fn(async () => okResult(sample));
      render(<App load={load as never} loadResult={loadResult as never} now={() => 0} />);
      await screen.findByText(/Runtime: sample-001/);
      expect(load).toHaveBeenCalledTimes(1);
      expect(load.mock.calls[0]).toEqual(["sample-001", expect.any(AbortSignal)]);
      expect(loadResult).not.toHaveBeenCalled();
      fireEvent.click(openResultButton());
      await screen.findAllByTestId("result-row");
      expect(loadResult).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("an invalid ?order= value is ignored and the Demo sample shows", async () => {
    window.history.replaceState({}, "", "/?order=bad%20id%21");
    try {
      const load = vi.fn();
      render(<App load={load as never} />);
      expect(await screen.findByText(/Demo data: Quoted/)).toBeInTheDocument();
      expect(load).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("moving to another order or to a Demo sample aborts the pending result request", async () => {
    const signals: AbortSignal[] = [];
    const never = () => new Promise<ResultFetch>(() => {});
    const loadResult = vi.fn((_id: string, signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return never();
    });
    const load = vi.fn(async (id: string) => okSnap(delivered(id)));
    render(<App load={load as never} loadResult={loadResult as never} now={() => 0} />);
    openOrder("a-1");
    await screen.findByText("Order a-1");
    fireEvent.click(openResultButton());
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    openOrder("b-2");
    await screen.findByText("Order b-2");
    expect(signals[0].aborted).toBe(true);
    fireEvent.click(openResultButton());
    expect(signals).toHaveLength(2);
    fireEvent.click(within(screen.getByRole("navigation", { name: "Demo samples" })).getByRole("button", { name: /Quoted/ }));
    await screen.findByText(/Demo data: Quoted/);
    expect(signals[1].aborted).toBe(true);
    expect(screen.queryByText("Delivered result")).not.toBeInTheDocument();
  });
});

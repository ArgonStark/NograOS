import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import delivered from "../fixtures/delivered-settled.json";
import quoted from "../fixtures/quoted.json";
import { App } from "./App";
import type { RuntimeResult } from "./runtime";
import { validateSnapshot } from "./snapshot";
import type { Snapshot } from "./types";

function snap(raw: unknown, over: Partial<Snapshot> = {}): Snapshot {
  const r = validateSnapshot(raw);
  if (!r.ok) throw new Error(r.errors.join());
  return { ...r.snapshot, ...over };
}
const ok = (s: Snapshot): RuntimeResult => ({ ok: true, snapshot: s });
const fail = (kind: "network" | "not_found" | "invalid_json", message: string): RuntimeResult => ({
  ok: false,
  error: { kind, message },
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const T1 = Date.UTC(2026, 11, 3, 18, 40, 0);
const T2 = Date.UTC(2026, 11, 3, 18, 41, 30);

function setup(load: (id: string, signal?: AbortSignal) => Promise<RuntimeResult>, clock: number[] = [T1, T2, T2, T2]) {
  const times = [...clock];
  const fn = vi.fn(load);
  render(<App load={fn as never} now={() => times.shift() ?? T2} />);
  return fn;
}
const openOrder = (id: string) => {
  fireEvent.change(screen.getByLabelText("Order ID"), { target: { value: id } });
  fireEvent.click(screen.getByRole("button", { name: "Open order" }));
};
const shown = () => screen.queryByRole("article");

describe("runtime order view", () => {
  it("opens the launcher order from the runtime without displaying a demo fixture", async () => {
    history.replaceState(null, "", "/?order=sample-001");
    try {
      const d = deferred<RuntimeResult>();
      const fn = setup(() => d.promise);
      expect(fn).toHaveBeenCalledWith("sample-001", expect.any(AbortSignal));
      expect(screen.getByLabelText("Order ID")).toHaveValue("sample-001");
      expect(shown()).not.toBeInTheDocument();
      await act(async () => d.resolve(ok(snap(quoted))));
      expect(await screen.findByText("Runtime: sample-001")).toBeInTheDocument();
    } finally {
      history.replaceState(null, "", "/");
    }
  });

  it("rejects an invalid ID without asking the runtime", () => {
    const fn = setup(async () => ok(snap(quoted)));
    openOrder("bad id!");
    expect(screen.getByRole("alert")).toHaveTextContent(/1 to 64 letters/);
    expect(screen.getByLabelText("Order ID")).toHaveAttribute("aria-invalid", "true");
    expect(fn).not.toHaveBeenCalled();
  });

  it("waits, then shows the runtime source and the time of the last success", async () => {
    const d = deferred<RuntimeResult>();
    setup(() => d.promise);
    openOrder("sample-001");
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for the runtime");
    expect(shown()).not.toBeInTheDocument(); // the demo sample is gone, nothing guessed is shown
    await act(async () => d.resolve(ok(snap(quoted))));
    const m = within(await screen.findByRole("article"));
    expect(m.getByText(/Runtime: sample-001/)).toBeInTheDocument();
    expect(m.getByText("Last received 2026-12-03 18:40:00 UTC")).toBeInTheDocument();
    expect(m.queryByText("Stale")).not.toBeInTheDocument();
    expect(screen.queryByText(/Demo data/)).not.toBeInTheDocument();
  });

  it("Refresh asks again for the same order and updates the view", async () => {
    const answers = [ok(snap(quoted)), ok(snap(quoted, { status: "awaiting_approval" }))];
    const fn = setup(async () => answers.shift()!);
    openOrder("sample-001");
    await screen.findByText("Last received 2026-12-03 18:40:00 UTC");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("Last received 2026-12-03 18:41:30 UTC");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(within(screen.getByRole("article")).getAllByText("Awaiting approval").length).toBeGreaterThan(0);
  });

  it("a first load that fails shows the error with Retry, and Retry can succeed", async () => {
    const answers = [fail("network", "Could not reach the runtime. Check the connection and try again."), ok(snap(quoted))];
    setup(async () => answers.shift()!);
    openOrder("sample-001");
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not reach the runtime/);
    expect(shown()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/Runtime: sample-001/);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("losing the connection keeps the last data, marked stale with its time; Retry updates it", async () => {
    const answers = [
      ok(snap(quoted)),
      fail("network", "Could not reach the runtime. Check the connection and try again."),
      ok(snap(quoted, { status: "awaiting_approval" })),
    ];
    setup(async () => answers.shift()!, [T1, T2]);
    openOrder("sample-001");
    await screen.findByText("Last received 2026-12-03 18:40:00 UTC");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Showing the last data received/);
    const m = within(screen.getByRole("article"));
    expect(m.getByText("Stale")).toBeInTheDocument();
    expect(m.getByText("Last received 2026-12-03 18:40:00 UTC")).toBeInTheDocument();
    expect(m.getByText("Order sample-001")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(screen.getByRole("article")).queryByText("Stale")).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Last received 2026-12-03 18:41:30 UTC")).toBeInTheDocument();
    expect(within(screen.getByRole("article")).getAllByText("Awaiting approval").length).toBeGreaterThan(0);
  });

  it("stays marked stale while a retry is still running", async () => {
    const d = deferred<RuntimeResult>();
    const answers: Array<Promise<RuntimeResult>> = [Promise.resolve(ok(snap(quoted))), Promise.resolve(fail("network", "down")), d.promise];
    setup(() => answers.shift()!);
    openOrder("sample-001");
    await screen.findByText(/Last received/);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(within(screen.getByRole("article")).getByText("Stale")).toBeInTheDocument();
    await act(async () => d.resolve(ok(snap(quoted))));
  });

  it("shows a 404 with Retry and no data", async () => {
    setup(async () => fail("not_found", 'The runtime has no order "missing-1".'));
    openOrder("missing-1");
    expect(await screen.findByRole("alert")).toHaveTextContent('The runtime has no order "missing-1".');
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(shown()).not.toBeInTheDocument();
  });

  it("shows an invalid body as an error, never as a mission", async () => {
    setup(async () => fail("invalid_json", "The runtime's answer is not valid JSON."));
    openOrder("sample-001");
    expect(await screen.findByRole("alert")).toHaveTextContent(/not valid JSON/);
    expect(shown()).not.toBeInTheDocument();
  });

  it("refuses an answer for a different order, and keeps the earlier data stale", async () => {
    const answers = [ok(snap(quoted)), { ok: false, error: { kind: "mismatch", message: 'The runtime answered for order "other" but "sample-001" was requested. The answer was not used.' } } as RuntimeResult];
    setup(async () => answers.shift()!);
    openOrder("sample-001");
    await screen.findByText(/Last received/);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/was not used/);
    expect(within(screen.getByRole("article")).getByText("Stale")).toBeInTheDocument();
  });

  it("changing the order ID clears the previous order's data at once", async () => {
    const d = deferred<RuntimeResult>();
    const answers: Array<Promise<RuntimeResult>> = [Promise.resolve(ok(snap(quoted))), d.promise];
    setup(() => answers.shift()!);
    openOrder("sample-001");
    await screen.findByText("Order sample-001");
    openOrder("demo-delivered");
    expect(screen.queryByText("Order sample-001")).not.toBeInTheDocument();
    expect(shown()).not.toBeInTheDocument();
    await act(async () => d.resolve(ok(snap(delivered))));
    expect(await screen.findByText("Order demo-delivered")).toBeInTheDocument();
  });

  it("a late answer for the earlier order cannot replace the current one", async () => {
    const slowA = deferred<RuntimeResult>();
    const fastB = deferred<RuntimeResult>();
    const answers: Array<Promise<RuntimeResult>> = [slowA.promise, fastB.promise];
    setup(() => answers.shift()!);
    openOrder("sample-001");
    openOrder("demo-delivered");
    await act(async () => fastB.resolve(ok(snap(delivered))));
    await screen.findByText("Order demo-delivered");
    await act(async () => slowA.resolve(ok(snap(quoted))));
    expect(screen.getByText("Order demo-delivered")).toBeInTheDocument();
    expect(screen.queryByText("Order sample-001")).not.toBeInTheDocument();
    expect(screen.getByText(/Runtime: demo-delivered/)).toBeInTheDocument();
  });

  it("a late answer cannot override a Demo sample picked meanwhile", async () => {
    const slow = deferred<RuntimeResult>();
    setup(() => slow.promise);
    openOrder("sample-001");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Demo samples" })).getByRole("button", { name: /Payment pending/ }));
    await screen.findByText(/Demo data: Payment pending/);
    await act(async () => slow.resolve(ok(snap(quoted))));
    expect(screen.getByText(/Demo data: Payment pending/)).toBeInTheDocument();
    expect(screen.queryByText(/Runtime:/)).not.toBeInTheDocument();
  });

  it("a late answer cannot override a file opened meanwhile", async () => {
    const slow = deferred<RuntimeResult>();
    setup(() => slow.promise);
    openOrder("sample-001");
    const input = screen.getByLabelText("Snapshot file", { selector: "input" });
    fireEvent.change(input, { target: { files: [new File([JSON.stringify(delivered)], "mine.json", { type: "application/json" })] } });
    await screen.findByText(/Imported snapshot: mine.json/);
    await act(async () => slow.resolve(ok(snap(quoted))));
    expect(screen.getByText(/Imported snapshot: mine.json/)).toBeInTheDocument();
    expect(screen.queryByText(/Runtime:/)).not.toBeInTheDocument();
  });

  it("demo samples and file opening still work", async () => {
    setup(async () => ok(snap(quoted)));
    expect(screen.getByText(/Demo data: Quoted/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Demo samples" })).getByRole("button", { name: /over budget/ }));
    expect(screen.getByText("over_budget")).toBeInTheDocument();
  });
});

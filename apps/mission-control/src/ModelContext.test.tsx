import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import delivered from "../fixtures/delivered-settled.json";
import quoted from "../fixtures/quoted.json";
import rejected from "../fixtures/rejected-over-budget.json";
import { MissionView } from "./components/MissionView";
import { validateSnapshot } from "./snapshot";
import type { Source } from "./types";

const expiry = 1_800_000_000;
const fits = {
  state: "fits", valid_until_unix_s: expiry, context_tokens: 4096,
  reserved_output_tokens: 256, prompt_tokens: [1, 3840],
};
const tooLarge = { ...fits, state: "too_large", prompt_tokens: [3840, 3841] };
const imported: Source = { kind: "imported", label: "saved.json" };
const live: Source = { kind: "runtime", label: quoted.order_id, receivedAtMs: (expiry - 5) * 1000, stale: false };
const section = () => screen.getByRole("region", { name: "Model context" });

function view(input: unknown, source: Source) {
  const result = validateSnapshot(input);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return <MissionView snapshot={result.snapshot} source={source} />;
}

afterEach(() => { vi.useRealTimers(); });

describe("model context", () => {
  it("keeps a legacy snapshot free of a model context panel", () => {
    render(view(quoted, imported));
    expect(screen.queryByRole("region", { name: "Model context" })).not.toBeInTheDocument();
  });

  it.each(["pending", "checking", "unavailable"])("accepts a state-only %s response", (state) => {
    const check = { state };
    const result = validateSnapshot({ ...quoted, model_context: check });
    expect(result.ok && result.snapshot.model_context).toEqual(check);
  });

  it("accepts sixteen documents including a large but bounded token count", () => {
    const check = { ...tooLarge, prompt_tokens: [...Array(15).fill(3840), 262144] };
    const result = validateSnapshot({ ...quoted, model_context: check });
    expect(result.ok && result.snapshot.model_context).toEqual(check);
  });

  it.each([
    null, [], {}, { state: "unknown" }, { state: "fits" }, { state: "pending", prompt_tokens: [1] },
    { ...fits, state: "checking" }, { ...fits, state: "unavailable" },
    { ...fits, valid_until_unix_s: 2.5 }, { ...fits, valid_until_unix_s: Number.MAX_SAFE_INTEGER },
    { ...fits, context_tokens: 8192 }, { ...fits, reserved_output_tokens: "256" },
    { ...fits, prompt_tokens: [] }, { ...fits, prompt_tokens: Array(17).fill(10) },
    ...[true, "1", 0, -1, 3.5, 262145].map((n) => ({ ...fits, prompt_tokens: [n] })),
    { ...fits, prompt_tokens: [3840, 3841] }, { ...tooLarge, prompt_tokens: [3840, 3840] },
  ].map((check) => ({ check })))("rejects malformed or contradictory measurement #%#", ({ check }) => {
    const result = validateSnapshot({ ...quoted, model_context: check });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(/model_context/);
  });

  it("expires a live 3840-token fit at the exact deadline without a new snapshot", () => {
    vi.useFakeTimers();
    vi.setSystemTime(expiry * 1000 - 1500);
    render(view({ ...quoted, model_context: fits }, live));
    expect(section()).toHaveTextContent("Fits at measurement");
    act(() => vi.advanceTimersByTime(1499));
    expect(section()).not.toHaveTextContent("Measurement expired");
    act(() => vi.advanceTimersByTime(1));
    expect(section()).toHaveTextContent("Measurement expired");
  });

  it("bounds the live indicator when the worker and browser clocks differ", () => {
    vi.useFakeTimers();
    const browserTime = (expiry - 300) * 1000;
    vi.setSystemTime(browserTime);
    render(view({ ...quoted, model_context: fits }, { ...live, receivedAtMs: browserTime }));
    act(() => vi.advanceTimersByTime(19_999));
    expect(section()).toHaveTextContent("Fits at measurement");
    act(() => vi.advanceTimersByTime(1));
    expect(section()).toHaveTextContent("Measurement expired");
  });

  it("uses the refreshed deadline if a new live measurement arrives before expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime((expiry - 1) * 1000);
    const rendered = render(view({ ...quoted, model_context: fits }, live));
    const renewed = { ...fits, valid_until_unix_s: expiry + 10 };
    rendered.rerender(view({ ...quoted, model_context: renewed }, live));
    act(() => vi.advanceTimersByTime(1000));
    expect(section()).toHaveTextContent("Fits at measurement");
    expect(section()).not.toHaveTextContent("Measurement expired");
    act(() => vi.advanceTimersByTime(10000));
    expect(section()).toHaveTextContent("Measurement expired");
  });

  it("displays the 3841-token decline alongside the original receipt and delivery", () => {
    vi.useFakeTimers();
    vi.setSystemTime((expiry - 1) * 1000);
    render(view({ ...delivered, model_context: tooLarge }, { ...live, label: delivered.order_id }));
    expect(section()).toHaveTextContent("Exceeds context window");
    const documents = within(section()).getAllByRole("listitem");
    expect(documents).toHaveLength(2);
    expect(documents[0]).toHaveTextContent(/3,?840 prompt tokens/);
    expect(documents[1]).toHaveTextContent(/3,?841 prompt tokens/);
    expect(screen.getByTestId("payment-row")).toHaveTextContent("Settled (confirmed)");
    expect(screen.getByTestId("delivery-row")).toHaveTextContent("Delivered");
  });

  it.each([-10, 10])("labels an imported measurement as saved at expiry offset %i", (offset) => {
    vi.useFakeTimers();
    vi.setSystemTime((expiry + offset) * 1000);
    render(view({ ...rejected, model_context: fits }, imported));
    expect(section()).toHaveTextContent("Saved measurement");
    expect(within(screen.getByRole("region", { name: "Why this decision" })).getByText("Denied")).toBeInTheDocument();
    expect(screen.getByTestId("payment-row")).toHaveTextContent("No receipt");
    expect(screen.getByTestId("delivery-row")).toHaveTextContent("Not delivered");
  });

  it("marks the measurement historical when a runtime refresh fails before expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime((expiry - 5) * 1000);
    const snapshot = { ...quoted, model_context: fits };
    const rendered = render(view(snapshot, live));
    expect(section()).toHaveTextContent("Fits at measurement");
    rendered.rerender(view(snapshot, { ...live, stale: true }));
    expect(section()).toHaveTextContent(/stale|saved measurement|last received|last known|previous measurement/i);
  });
});

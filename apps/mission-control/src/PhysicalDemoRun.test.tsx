import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PhysicalDemoRun from "./PhysicalDemoRun";

const protocol = "nograos-fixed-demo-v1";
const id = "a".repeat(32);
const token = "b".repeat(64);
const worker = "c".repeat(40);
const result = {
  worker_revision: worker,
  guard: { decision: "deny", reason: "budget_exceeded", budget_tinybar: "200000000", estimated_total_tinybar: "490000000" },
  model_review: { review: "budget_fit", input_tokens: 90, output_tokens: 9 },
  agrees_with_guard: false, result_sha256: "d".repeat(64),
  payment: { signed: false, broadcast: false, spend_tinybar: "0" },
};

const reply = (data: unknown, status = 200) => ({ ok: status < 300, json: async () => data });

function queue(completed: unknown = result) {
  return vi.fn().mockResolvedValueOnce(reply({ protocol, availability: "ready" }))
    .mockResolvedValueOnce(reply({ protocol, id, read_token: token, state: "queued", expires_at_unix_s: Math.floor(Date.now() / 1000) + 60 }, 202))
    .mockResolvedValueOnce(reply({ protocol, id, scenario: "compute-risk", offer: "premium", state: "complete", result: completed }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
});

describe("private live worker result", () => {
  it("leaves recorded mode available when the live backend is down", async () => {
    const fetch = vi.fn().mockResolvedValue(reply({}, 503));
    vi.stubGlobal("fetch", fetch);
    render(<PhysicalDemoRun offer="mesh" />);
    expect(await screen.findByText(/live runner is unavailable/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Run selected offer live/ })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("requires a click, sends only the selected preset and uses the result token in memory", async () => {
    const fetch = queue();
    vi.stubGlobal("fetch", fetch);
    render(<PhysicalDemoRun offer="premium" />);
    const button = await screen.findByRole("button", { name: "Run selected offer live" });
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(button);
    expect(await screen.findByText(/Live worker result received/)).toBeVisible();
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/demo/workflows", expect.objectContaining({ method: "POST",
      credentials: "omit", body: '{"scenario":"compute-risk","offer":"premium"}' }));
    expect(fetch).toHaveBeenNthCalledWith(3, `/api/demo/workflows/${id}`, expect.objectContaining({ headers: { Authorization: `Bearer ${token}` } }));
    expect(screen.getByText(worker)).toBeVisible();
    expect(screen.getByText(/Guard decision takes precedence/)).toBeVisible();
    expect(screen.queryByText(token)).toBeNull();
  });

  it("rejects a response claiming payment or contradictory Guard terms", async () => {
    const fetch = queue({ ...result, payment: { ...result.payment, signed: true } });
    vi.stubGlobal("fetch", fetch);
    render(<PhysicalDemoRun offer="premium" />);
    fireEvent.click(await screen.findByRole("button", { name: "Run selected offer live" }));
    expect(await screen.findByText(/No live result was verified/)).toBeVisible();
    expect(screen.queryByText(worker)).toBeNull();
  });
});

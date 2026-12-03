import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import delivered from "../fixtures/delivered-settled.json";
import { App } from "./App";

const pick = (name: RegExp) =>
  fireEvent.click(within(screen.getByRole("navigation", { name: "Demo samples" })).getByRole("button", { name }));
const mission = () => screen.getByRole("article");
const open = async (name: string, content: string) => {
  const input = screen.getByLabelText("Snapshot file", { selector: "input" }) as HTMLInputElement;
  const file = new File([content], name, { type: "application/json" });
  fireEvent.change(input, { target: { files: [file] } });
};

describe("Mission Control", () => {
  it("starts on a labelled demo sample", () => {
    render(<App />);
    expect(screen.getByRole("note")).toHaveTextContent(/not live orders/i);
    expect(within(mission()).getByText(/Demo data: Quoted/)).toBeInTheDocument();
    expect(screen.getByText("Read-only")).toBeInTheDocument();
  });

  it("quoted: shows the quote, no worker and no receipt", () => {
    render(<App />);
    const m = within(mission());
    expect(m.getByText("4,200 tinybar (0.000042 HBAR)")).toBeInTheDocument();
    expect(m.getByText("3,500 tinybar (0.000035 HBAR)")).toBeInTheDocument();
    expect(m.getByText("2026-12-03 18:33:55 UTC", { exact: false })).toBeInTheDocument();
    expect(m.getByText("Worker: Unassigned")).toBeInTheDocument();
    expect(m.getByText("No receipt.")).toBeInTheDocument();
    expect(m.getByText("within_budget_and_deadline")).toBeInTheDocument();
  });

  it("rejected: over budget", () => {
    render(<App />);
    pick(/over budget/);
    const m = within(mission());
    expect(m.getByText("over_budget")).toBeInTheDocument();
    expect(m.getByText(/higher than the buyer's ceiling/)).toBeInTheDocument();
    expect(m.getByText("Not delivered")).toBeInTheDocument();
  });

  it("rejected: deadline too short", () => {
    render(<App />);
    pick(/deadline too short/);
    expect(within(mission()).getByText("deadline_too_short")).toBeInTheDocument();
  });

  it("pending_reconciliation is waiting, not settled", () => {
    render(<App />);
    pick(/Payment pending/);
    const row = within(screen.getByTestId("payment-row"));
    expect(row.getByText("Waiting for confirmation")).toBeInTheDocument();
    expect(within(mission()).queryByText(/Settled/)).not.toBeInTheDocument();
  });

  it("a settled payment is separate from delivery", () => {
    render(<App />);
    pick(/Delivered and settled/);
    expect(within(screen.getByTestId("payment-row")).getByText("Settled (confirmed)")).toBeInTheDocument();
    expect(within(screen.getByTestId("delivery-row")).getByText("Delivered")).toBeInTheDocument();
  });

  it("a receipt for another order is flagged and not shown as this order's payment", () => {
    render(<App />);
    pick(/Receipt for another order/);
    const m = within(mission());
    expect(m.getByRole("alert")).toHaveTextContent(/other-order/);
    expect(within(screen.getByTestId("payment-row")).getByText("Receipt does not match this order")).toBeInTheDocument();
    expect(m.queryByText("Settled (confirmed)")).not.toBeInTheDocument();
  });

  it("large amounts keep every digit", () => {
    render(<App />);
    pick(/Very large amount/);
    expect(within(mission()).getAllByText(/9,223,372,036,854,775,807/).length).toBeGreaterThan(0);
    expect(within(mission()).getByText("9223372036854775807")).toBeInTheDocument();
  });

  it("opens a snapshot file and shows it as imported, matching the input", async () => {
    render(<App />);
    await open("run-1.json", JSON.stringify(delivered));
    await waitFor(() => expect(within(mission()).getByText(/Imported snapshot: run-1.json/)).toBeInTheDocument());
    const m = within(mission());
    expect(m.getByText("Order demo-delivered")).toBeInTheDocument();
    expect(m.getByText("0.0.1000003@1796324290.000000000")).toBeInTheDocument();
    expect(m.queryByRole("note")).not.toBeInTheDocument();
  });

  it("a broken file clears the previous mission instead of mislabelling it", async () => {
    render(<App />);
    await open("good.json", JSON.stringify(delivered));
    await waitFor(() => screen.getByText(/Imported snapshot: good.json/));
    await open("broken.json", "{ nope");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/Could not open broken.json/));
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
    expect(screen.queryByText(/Order demo-delivered/)).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/not valid JSON/);
  });

  it("names the missing field of an incomplete file, and can go back to the samples", async () => {
    render(<App />);
    await open("partial.json", JSON.stringify({ order_id: "x" }));
    await waitFor(() => screen.getByRole("alert"));
    expect(screen.getByRole("alert")).toHaveTextContent(/mission_id/);
    fireEvent.click(screen.getByRole("button", { name: "Back to demo samples" }));
    expect(screen.getByRole("article")).toBeInTheDocument();
  });

  it("shows an unknown status neutrally with its raw value", async () => {
    render(<App />);
    await open("future.json", JSON.stringify({ ...delivered, status: "executing" }));
    await waitFor(() => screen.getByText(/Imported snapshot: future.json/));
    expect(within(mission()).getAllByText('Unrecognised status "executing"').length).toBeGreaterThan(0);
    expect(within(screen.getByTestId("delivery-row")).getByText("Not confirmed")).toBeInTheDocument();
  });

  it("renders unknown codes that happen to name object properties", async () => {
    render(<App />);
    await open("codes.json", JSON.stringify({ ...delivered, status: "__proto__", guard: { decision: "constructor", reason: "__proto__" } }));
    await waitFor(() => screen.getByText(/Imported snapshot: codes.json/));
    expect(within(mission()).getAllByText('Unrecognised status "__proto__"').length).toBeGreaterThan(0);
    expect(within(mission()).getByText("constructor")).toBeInTheDocument();
  });

  it("everything is reachable with the keyboard", () => {
    render(<App />);
    expect(screen.getByRole("button", { name: /Open snapshot/ }).tagName).toBe("BUTTON");
    for (const b of within(screen.getByRole("navigation", { name: "Demo samples" })).getAllByRole("button")) {
      expect(b.tagName).toBe("BUTTON");
    }
  });
});

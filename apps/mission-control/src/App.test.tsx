import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "./App";
import { DEMO_ENTRIES } from "./demo";

function open(orderId: string) {
  fireEvent.click(within(screen.getByRole("navigation", { name: "Orders" })).getByRole("button", { name: new RegExp(orderId) }));
}

describe("Mission Control", () => {
  it("labels demo data and says it is not live", () => {
    render(<App entries={DEMO_ENTRIES} />);
    expect(screen.getByRole("note")).toHaveTextContent(/not live sales/i);
    expect(screen.getByText("Read-only view")).toBeInTheDocument();
  });

  it("explains an order that awaits approval and has no receipt", () => {
    render(<App entries={DEMO_ENTRIES} />);
    const detail = screen.getByRole("article", { name: "Order demo-001" });
    expect(within(detail).getByText("Awaiting spending approval")).toBeInTheDocument();
    expect(within(detail).getByText("Not started")).toBeInTheDocument();
    expect(within(detail).getByText(/No receipt yet/)).toBeInTheDocument();
  });

  it("shows the budget reason and a failed step for a rejected order", () => {
    render(<App entries={DEMO_ENTRIES} />);
    open("demo-002");
    const detail = screen.getByRole("article", { name: "Order demo-002" });
    expect(within(detail).getByText("Refused")).toBeInTheDocument();
    expect(within(detail).getByText(/exceeds the buyer ceiling/)).toBeInTheDocument();
    expect(within(detail).getByText("Not delivered")).toBeInTheDocument();
    expect(within(detail).getByText(/Nothing was paid/)).toBeInTheDocument();
    expect(within(detail).getByText("Failed")).toBeInTheDocument();
  });

  it("shows every receipt field for a delivered order, marked as demo", () => {
    render(<App entries={DEMO_ENTRIES} />);
    open("demo-003");
    const detail = screen.getByRole("article", { name: "Order demo-003" });
    expect(within(detail).getByText("Demo receipt")).toBeInTheDocument();
    expect(within(detail).getByText("hedera:mainnet")).toBeInTheDocument();
    expect(within(detail).getByText("HBAR (0.0.0)")).toBeInTheDocument();
    expect(within(detail).getByText("4,200 tinybar (0.000042 HBAR)")).toBeInTheDocument();
    expect(within(detail).getByText("0.0.1000001")).toBeInTheDocument();
    expect(within(detail).getByText("0.0.1000002@1777626620.000000000")).toBeInTheDocument();
    expect(within(detail).getByText("Delivered", { selector: ".delivery-label" })).toBeInTheDocument();
  });

  it("lists steps in order with their times", () => {
    render(<App entries={DEMO_ENTRIES} />);
    open("demo-003");
    const steps = screen.getAllByRole("listitem").filter((li) => li.classList.contains("step"));
    expect(steps.map((s) => within(s).getByText(/Order received|Quote prepared|Spending approval|Worker execution|Payment receipt/).textContent)).toEqual([
      "Order received", "Quote prepared", "Spending approval", "Worker execution", "Payment receipt",
    ].map((n) => expect.stringContaining(n)));
    expect(screen.getByText(/09:10:12 UTC/)).toBeInTheDocument();
  });

  it("does not call provided snapshots demo data", () => {
    const provided = DEMO_ENTRIES.map((e) => ({ ...e, kind: "provided" as const }));
    render(<App entries={provided} />);
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(screen.queryByText("Demo")).not.toBeInTheDocument();
  });

  it("shows a warning when provided data was ignored", () => {
    render(<App entries={DEMO_ENTRIES} warning="snapshots.json was ignored" />);
    expect(screen.getByRole("alert")).toHaveTextContent("ignored");
  });

  it("handles an empty list", () => {
    render(<App entries={[]} />);
    expect(screen.getByText("No missions to show.")).toBeInTheDocument();
  });
});

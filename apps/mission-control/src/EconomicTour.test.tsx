import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import DesktopDemo from "./DesktopDemo";

const next = () => fireEvent.click(screen.getByRole("button", { name: "Next" }));
const pick = (name: RegExp) => {
  fireEvent.click(screen.getByRole("button", { name: "Worker choice" }));
  fireEvent.click(screen.getByRole("radio", { name: name }));
  next();
};

beforeEach(() => window.history.replaceState(null, "", "/?view=desktop&mode=tour"));
afterEach(() => window.history.replaceState(null, "", "/"));

describe("economic mission tour", () => {
  it("is the default route, labelled as a rehearsal, with Exit and no disk evidence", () => {
    render(<DesktopDemo />);
    expect(screen.getByRole("heading", { name: /Goal to receipt/ })).toBeVisible();
    expect(screen.getByText(/Rehearsal example · fixed values/)).toBeVisible();
    expect(screen.getByText(/Run a compute risk check/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Exit demo" })).toHaveAttribute("href", "./");
    expect(screen.queryByText(/disk/i)).toBeNull();
    expect(screen.getByRole("link", { name: /Download NograOS/ })).toHaveAttribute("href", expect.stringContaining(".iso"));
    expect(screen.getByRole("button", { name: "Wallet preview" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Guard" })).toBeDisabled();
  });

  it("refuses an over-budget offer and lets the visitor choose again", () => {
    render(<DesktopDemo />);
    pick(/Premium compute provider/);
    expect(screen.getByRole("status")).toHaveTextContent("Refused · 3.50 HBAR is over the 2.00 HBAR mission budget.");
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Wallet preview" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Choose another offer" }));
    expect(screen.getByRole("heading", { name: "Worker choice" })).toHaveFocus();
  });

  it("refuses a cheap offer that would move data off-device", () => {
    render(<DesktopDemo />);
    pick(/Unverified compute provider/);
    expect(screen.getByRole("status")).toHaveTextContent(/Refused · .*external data transfer is blocked/);
  });

  it("walks an accepted offer to an unsigned preview and a pending receipt without fabricated values", () => {
    const { container } = render(<DesktopDemo />);
    pick(/Trusted compute worker/);
    expect(screen.getByRole("status")).toHaveTextContent("Accepted · 1.60 HBAR total fits the 2.00 HBAR budget");
    fireEvent.click(screen.getByText("Recorded Mainnet Treasury decision"));
    expect(screen.getByText("Hold · cautious market")).toBeVisible();
    expect(screen.getByText("103165529")).toBeVisible();
    next();
    expect(screen.getByRole("heading", { name: "Wallet preview" })).toHaveFocus();
    expect(screen.getByText("Not shown in rehearsal")).toBeVisible();
    expect(screen.getByText(/Unsigned preview/)).toBeVisible();
    next();
    expect(screen.getByText("Pending wallet approval")).toBeVisible();
    expect(screen.getByText("None · nothing was submitted")).toBeVisible();
    expect(container.textContent).not.toMatch(/0\.0\.\d+|@\d{9,}/);
    fireEvent.click(screen.getByText("Recorded compute execution"));
    expect(screen.getByText(/same execution proof on retry/)).toBeVisible();
    expect(screen.getByText("8,388,625")).toBeVisible();
    expect(screen.getByText("4.516 ms")).toBeVisible();
    expect(screen.getByText(/No payment settled/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Restart tour" }));
    expect(screen.getByRole("heading", { name: "Goal" })).toHaveFocus();
  });

  it("moves keyboard focus to each step and reaches the desktop walkthrough and back", () => {
    render(<DesktopDemo />);
    next();
    expect(screen.getByRole("heading", { name: "Worker choice" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Open desktop walkthrough" }));
    expect(screen.getByRole("region", { name: "Agent Terminal window" })).toBeVisible();
    expect(screen.queryByRole("link", { name: /Disk/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Economic tour" }));
    expect(screen.getByRole("heading", { name: /Goal to receipt/ })).toBeVisible();
  });
});

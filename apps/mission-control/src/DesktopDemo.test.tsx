import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopDemo from "./DesktopDemo";

afterEach(() => vi.useRealTimers());

describe("browser desktop", () => {
  it("shows each sample checkpoint, the answer with literal evidence, and the missing result", () => {
    vi.useFakeTimers();
    render(<DesktopDemo />);
    const run = screen.getByRole("button", { name: "Run sample mission" });
    fireEvent.click(run);
    const output = screen.getByRole("status");
    expect(run).toBeDisabled();
    expect(output).toHaveTextContent("Reading notice.txt (1/2)");
    act(() => vi.advanceTimersByTime(800));
    expect(output).toHaveTextContent("Reading poster.txt (2/2)");
    act(() => vi.advanceTimersByTime(800));
    expect(output).toHaveTextContent("Complete");
    expect(output).toHaveTextContent("09:00 on weekdays");
    expect(output).toHaveTextContent("The library opens at 09:00 on weekdays.");
    expect(output).toHaveTextContent("poster.txtnull · No supporting evidence");
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    expect(output).toHaveTextContent("Reading notice.txt (1/2)");
  });

  it("launches, refocuses and closes windows; Escape returns focus to an available control", () => {
    render(<DesktopDemo />);
    const launcher = screen.getByRole("button", { name: "Applications" });
    fireEvent.click(launcher);
    const menu = screen.getByRole("navigation", { name: "Applications" });
    expect(within(menu).getByRole("button", { name: "Agent Terminal" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(launcher).toHaveFocus();
    fireEvent.click(launcher);
    fireEvent.click(within(screen.getByRole("navigation")).getByRole("button", { name: "Wallet" }));
    const wallet = screen.getByRole("region", { name: "Wallet window" });
    expect(wallet).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Open Agent Terminal" }));
    const terminal = screen.getByRole("region", { name: "Agent Terminal window" });
    expect(terminal).toHaveFocus();
    fireEvent.keyDown(terminal, { key: "Escape" });
    expect(wallet).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Close Wallet" }));
    expect(launcher).toHaveFocus();
    expect(screen.queryAllByRole("region")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Open Agent Terminal" }));
    expect(screen.getByRole("region", { name: "Agent Terminal window" })).toHaveFocus();
  });

  it("labels the simulation and connects users to the separate real views", () => {
    render(<DesktopDemo />);
    expect(screen.getByText(/No device access or payments/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Exit demo" })).toHaveAttribute("href", "./");
    expect(screen.getByRole("link", { name: "Open Mission Control" })).toHaveAttribute("href", "?view=mission");
    expect(screen.getByRole("link", { name: "Run Disk + Note on GNOME" })).toHaveAttribute("href", "./#first-mission");
    fireEvent.click(screen.getByRole("button", { name: "Open Wallet" }));
    expect(screen.getByText(/No account is connected/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Open read-only wallet" })).toHaveAttribute("href", "?view=wallet");
  });

  it("lets the owner choose disk and summary and returns keyboard focus to the terminal", () => {
    render(<DesktopDemo />);
    const terminal = screen.getByRole("region", { name: "Agent Terminal window" });
    expect(screen.queryByRole("region", { name: "Tool permissions window" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Tool permissions" }));

    const panel = screen.getByRole("region", { name: "Tool permissions window" });
    const permissions = within(panel);
    const disk = permissions.getByRole("checkbox", { name: "Disk" });
    const summary = permissions.getByRole("checkbox", { name: "Document summary" });
    const ram = permissions.getByRole("checkbox", { name: "RAM" });
    const selection = permissions.getByRole("status");
    expect(panel).toHaveFocus();
    expect(permissions.getByText("Browser simulation")).toBeVisible();
    expect(selection).toHaveTextContent("Selected tools None");
    expect(disk).not.toBeChecked();
    expect(summary).not.toBeChecked();
    expect(ram).toBeDisabled();
    expect(ram).not.toBeChecked();
    expect(permissions.getByText("External data transfer").nextElementSibling).toHaveTextContent("Blocked");
    expect(permissions.getByText("Spend").nextElementSibling).toHaveTextContent("0 tinybar");

    fireEvent.click(disk);
    fireEvent.click(summary);
    expect(selection).toHaveTextContent("Selected tools Disk, Document summary");
    fireEvent.click(disk);
    expect(selection).toHaveTextContent("Selected tools Document summary");

    act(() => summary.focus());
    expect(summary).toHaveFocus();
    fireEvent.keyDown(summary, { key: "Escape" });
    expect(panel).not.toBeInTheDocument();
    expect(terminal).toHaveFocus();
    expect(within(terminal).getByRole("status")).toHaveTextContent("Awaiting command");
  });
});

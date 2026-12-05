import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopDemo from "./DesktopDemo";
import { publishedIso, verifiedBoot } from "./releaseStatus";
import desktopWallpaper from "../../../os/live/branding/nogra-orbit.jpg?inline";

afterEach(() => vi.useRealTimers());

describe("browser desktop", () => {
  it("uses the shared NograOS mark beside the desktop title", () => {
    render(<DesktopDemo />);
    const header = within(screen.getByRole("banner"));
    const title = header.getByText("NograOS");
    expect(title.querySelector("img")).toHaveAttribute("src", "/brand/nogra-mark.svg");
    expect(title.querySelector("img")).toHaveAttribute("alt", "");
    expect(screen.getByRole("main").style.backgroundImage).toContain(desktopWallpaper);
  });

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
    expect(screen.queryAllByRole("region", { name: /window$/ })).toHaveLength(0);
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

  it("drives a labelled sample run from Shell goal through Graph, Tool, Guard to local receipts", () => {
    vi.useFakeTimers();
    render(<DesktopDemo />);
    fireEvent.click(screen.getByRole("button", { name: "Open Agent Graph" }));
    const graph = within(screen.getByRole("region", { name: "Agent Graph window" }));
    expect(graph.getByText(/Sample mission · fixture data/)).toBeVisible();
    expect(graph.getByRole("button", { name: "Inspect Guard" })).toHaveTextContent("Waiting");
    expect(graph.getByText(/Receipts appear after/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Run sample mission" }));
    expect(graph.getByRole("button", { name: "Inspect Shell goal" })).toHaveTextContent("Done");
    expect(graph.getByRole("button", { name: "Inspect Tool" })).toHaveTextContent("Running");
    act(() => vi.advanceTimersByTime(800));
    act(() => vi.advanceTimersByTime(800));
    expect(graph.getByRole("button", { name: "Inspect Guard" })).toHaveTextContent("Spend 0 tinybar");
    expect(graph.getByRole("button", { name: "Inspect Guard" })).toHaveTextContent("Done");
    const receipts = within(graph.getByRole("region", { name: "Receipts" }));
    expect(receipts.getAllByText("Local sample receipt · not on-chain")).toHaveLength(2);
    expect(graph.getByRole("region", { name: "Market quote" })).toHaveTextContent("No quote is requested");
    expect(screen.getByRole("complementary", { name: "Mission sidebar" })).toHaveTextContent("Complete");
  });

  it("navigates between windows from the sidebar and graph nodes", () => {
    render(<DesktopDemo />);
    const side = within(screen.getByRole("complementary", { name: "Mission sidebar" }));
    fireEvent.click(side.getByRole("button", { name: "Graph & receipts" }));
    expect(screen.getByRole("region", { name: "Agent Graph window" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Inspect Tool" }));
    expect(screen.getByRole("region", { name: "Tool permissions window" })).toHaveFocus();
    fireEvent.click(side.getByRole("button", { name: "Read-only wallet" }));
    expect(screen.getByRole("region", { name: "Wallet window" })).toHaveFocus();
    fireEvent.click(side.getByRole("button", { name: "Shell goal" }));
    expect(screen.getByRole("region", { name: "Agent Terminal window" })).toHaveFocus();
  });

  it("shows recorded native evidence separately from the browser sample", () => {
    render(<DesktopDemo />);
    fireEvent.click(screen.getByRole("button", { name: "Open Agent Graph" }));
    const recorded = within(screen.getByRole("region", { name: "Recorded native run" }));
    expect(recorded.getByText(/Physical Debian 13 GNOME session/)).toBeVisible();
    expect(recorded.getByText(/Inspect mission #5 and code repair #8/)).toBeVisible();
    expect(recorded.getByRole("link", { name: "Try a live inference quote" })).toHaveAttribute("href", "?view=inference");
    expect(screen.getByText(/Sample mission · fixture data/)).toBeVisible();
  });

  it("links real market, identity and verified GNOME release evidence without third-party embeds", () => {
    const { container } = render(<DesktopDemo />);
    fireEvent.click(screen.getByRole("button", { name: "Open Agent Graph" }));
    expect(screen.getByRole("link", { name: "Open Market" })).toHaveAttribute("href", "?view=market");
    expect(screen.getByRole("link", { name: "Open Identity" })).toHaveAttribute("href", "?view=identity");
    const release = within(screen.getByRole("region", { name: "Live release" }));
    expect(release.getByRole("link", { name: "Verified boot report" })).toHaveAttribute("href", verifiedBoot.report);
    expect(release.getByRole("link", { name: `Download ${publishedIso.version} ISO` })).toHaveAttribute("href", publishedIso.url);
    expect(release.getByText(/GNOME/)).toBeVisible();
    container.querySelectorAll("img, script, iframe").forEach(el => {
      const src = el.getAttribute("src") ?? "";
      expect(src.startsWith("http")).toBe(false);
    });
  });
});

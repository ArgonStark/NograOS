import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MissionControlRouter } from "./MissionControlRouter";
import ProductHome from "./ProductHome";
import { bootCapture, publishedIso, verifiedBoot } from "./releaseStatus";

const testIso = {
  version: "QA fixture",
  url: "https://downloads.example.test/nograos.iso",
  bytes: 536870912,
  sha256: "ab".repeat(32),
};

afterEach(() => {
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
});

it("opens the product site with separate links to the desktop, mission viewer and boot evidence", async () => {
  render(<MissionControlRouter />);
  expect(await screen.findByRole("heading", { name: "The Autonomous Operating System" })).toBeVisible();
  expect(screen.getByRole("link", { name: /Launch desktop demo/ })).toHaveAttribute("href", "?view=desktop");
  expect(screen.getByText(/Browser simulation with a sample mission/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute("href", "#download");
  expect(screen.getByRole("link", { name: "Marketplace" })).toHaveAttribute("href", "?view=market");
  expect(screen.getByRole("link", { name: "Docs" })).toHaveAttribute("href", "?view=docs");
  expect(screen.getByRole("link", { name: /Browse services and quote guide/ })).toHaveAttribute("href", "?view=market");
  expect(screen.getByRole("link", { name: /Inspect a mission/ })).toHaveAttribute("href", "?view=mission");
  expect(screen.getByRole("link", { name: /Read the boot report/ })).toHaveAttribute("href", verifiedBoot.report);
  expect(screen.getByRole("link", { name: /GNOME screenshot/ })).toHaveAttribute("download", bootCapture.filename);
  expect(screen.getByRole("link", { name: /Download ISO/ })).toHaveAttribute("href", publishedIso.url);
  expect(screen.getByText(publishedIso.sha256)).toBeVisible();
  expect(screen.getByRole("heading", { name: `Verified boot evidence · ${verifiedBoot.candidate}` })).toBeVisible();
  expect(screen.getByRole("img", { name: /NograOS RC7 in a virtual machine/ })).toBeVisible();
  expect(screen.getByText("RC7 · GNOME running in a virtual machine")).toBeVisible();
  expect(screen.getByText(/Physical boot testing is pending/)).toBeVisible();
  expect(screen.getByText(/Purchases are disabled/)).toBeVisible();
  expect(screen.getByText(/tinybar on Hedera Mainnet/)).toBeVisible();
});

it("offers the checked ISO and checksum independently of the boot screenshot", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  render(<ProductHome download={testIso} />);
  expect(screen.getByRole("link", { name: /Download ISO/ })).toHaveAttribute("href", testIso.url);
  expect(screen.getByText("QA fixture · 536,870,912 bytes")).toBeVisible();
  expect(screen.getByText(testIso.sha256)).toBeVisible();
  expect(screen.getByRole("link", { name: /GNOME screenshot/ })).not.toHaveAttribute("href", testIso.url);
  fireEvent.click(screen.getByRole("button", { name: "Copy checksum" }));
  expect(await screen.findByText("SHA-256 copied.")).toBeVisible();
  expect(writeText).toHaveBeenCalledWith(testIso.sha256);
});

it("focuses the native walkthrough when arriving from the browser demo", async () => {
  window.history.replaceState({}, "", "/#first-mission");
  render(<MissionControlRouter />);
  const guide = within(await screen.findByRole("region", { name: "Run Disk + Note" }));
  expect(screen.getByRole("region", { name: "Run Disk + Note" })).toHaveFocus();
  expect(guide.getByText("On NograOS GNOME")).toBeVisible();
  expect(guide.getAllByRole("listitem")).toHaveLength(3);
  expect(guide.getByRole("link", { name: "Check the ISO download" })).toHaveAttribute("href", "#download");
  expect(guide.getByRole("link", { name: "Set up the local model" })).toHaveAttribute(
    "href", expect.stringContaining("/workers/local/README.md#remember-a-local-model-for-the-installed-desktop"),
  );
  expect(guide.getByRole("link", { name: "Open the GNOME mission guide" })).toHaveAttribute(
    "href", expect.stringContaining("/os/live/README.md#private-gnome-missions"),
  );
});

it.each([
  { url: "http://downloads.example.test/nograos.iso" },
  { url: "https://test:password@downloads.example.test/nograos.iso" },
  { bytes: 0 },
  { sha256: undefined },
  { sha256: "ab".repeat(31) },
  { sha256: "ab".repeat(32) + "\n" },
  { sha256: "xx".repeat(32) },
  { version: " " },
])("keeps the waiting state when the ISO metadata is unusable (%j)", (invalid) => {
  render(<ProductHome download={{ ...testIso, ...invalid }} />);
  expect(screen.getByText("Public ISO download pending verification")).toBeVisible();
  expect(screen.queryByRole("link", { name: /Download ISO/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy checksum" })).toBeNull();
  expect(screen.getByRole("link", { name: /GNOME screenshot/ })).toBeVisible();
});

it("retains explicit access to Mission Control", async () => {
  window.history.replaceState({}, "", "/?view=mission");
  render(<MissionControlRouter />);
  expect(await screen.findByRole("heading", { name: "Mission Control" })).toBeVisible();
});

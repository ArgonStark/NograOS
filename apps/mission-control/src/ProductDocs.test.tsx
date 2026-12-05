import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import ProductDocs from "./ProductDocs";
import { bootCapture, publishedIso, verifiedBoot } from "./releaseStatus";

afterEach(() => {
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
});

it("uses the published ISO, release report, screenshot and SHA-256", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  render(<ProductDocs />);

  const install = within(screen.getByRole("region", { name: "Install NograOS" }));
  expect(install.getByRole("link", { name: "Download ISO" })).toHaveAttribute("href", publishedIso.url);
  expect(install.getByRole("link", { name: /release notes and boot report/ })).toHaveAttribute("href", verifiedBoot.report);
  expect(install.getByRole("img", { name: bootCapture.alt })).toBeVisible();
  expect(install.getByText(`${publishedIso.version} · ${publishedIso.bytes.toLocaleString("en-US")} bytes`)).toBeVisible();
  expect(install.getByText(publishedIso.sha256)).toBeVisible();
  const filename = new URL(publishedIso.url).pathname.split("/").pop();
  expect(install.getByText("sha256sum '" + filename + "'")).toBeVisible();

  fireEvent.click(install.getByRole("button", { name: "Copy SHA-256" }));
  expect(await install.findByText("SHA-256 copied.")).toBeVisible();
  expect(writeText).toHaveBeenCalledWith(publishedIso.sha256);
});

it("opens a deep-linked section and updates the sidebar on fragment navigation", () => {
  window.history.replaceState({}, "", "/?view=docs#model-setup");
  render(<ProductDocs />);

  const topics = within(screen.getByRole("navigation", { name: "Documentation topics" }));
  expect(topics.getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([
    "#install", "#first-mission", "#model-setup", "#market-api", "#identity",
  ]);
  expect(topics.getByRole("link", { name: "Model setup" })).toHaveAttribute("aria-current", "location");
  expect(screen.getByRole("region", { name: "Set up a local model" })).toHaveFocus();

  act(() => {
    window.history.replaceState({}, "", "/?view=docs#market-api");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(topics.getByRole("link", { name: "Model setup" })).not.toHaveAttribute("aria-current");
  expect(topics.getByRole("link", { name: "Market API" })).toHaveAttribute("aria-current", "location");
});

it("links to the real guides and explains the public quote limit", () => {
  render(<ProductDocs />);

  expect(screen.getByRole("link", { name: /GNOME mission and Shell guide/ })).toHaveAttribute(
    "href", expect.stringContaining("/os/live/README.md#private-gnome-missions"),
  );
  expect(screen.getByRole("link", { name: /Local model installation/ })).toHaveAttribute(
    "href", expect.stringContaining("/workers/local/README.md#remember-a-local-model-for-the-installed-desktop"),
  );
  expect(screen.getByText("nogra-shell model-status --output-tokens 256")).toBeVisible();
  expect(screen.getByText(/Purchases, signed payments, and public execution are disabled/)).toBeVisible();
  expect(screen.getByRole("link", { name: /Public quote contract and sample/ })).toHaveAttribute(
    "href", "./contracts/order-v1.md#public-price-quote",
  );
  expect(screen.getByRole("link", { name: /Check ENS records/ })).toHaveAttribute("href", "?view=identity");
});

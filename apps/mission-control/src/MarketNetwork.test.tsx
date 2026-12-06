import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NetworkSellers, TestnetMarket } from "./MarketNetwork";

afterEach(() => vi.unstubAllGlobals());

const listing = {
  submission_id: "2".repeat(64), name: "Research peer", description: "Compares datasets.", capability: "agent-service",
  review_status: "pending_review", funding_status: "payments_disabled", delivery_status: "unverified",
  purchase_enabled: false, public_invoke_enabled: false,
  billing: { asset: "0.0.0", unit: "tinybar", price_atomic: "10000000", network: "hedera:testnet", recipient_verified: false },
  endpoint: "https://unreviewed.example/agent",
};

function respond(value: unknown) {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

it("displays a signed pending seller as read-only, including the declared network and HBAR price", async () => {
  const fetcher = respond({ version: 1, listings: [listing], next_after: null });
  render(<NetworkSellers />);
  expect(await screen.findByRole("heading", { name: "Research peer" })).toBeVisible();
  expect(screen.getByText("0.1 HBAR · Hedera Testnet")).toBeVisible();
  expect(screen.getByText("Pending review")).toBeVisible();
  expect(screen.queryByRole("button", { name: /buy|install/i })).not.toBeInTheDocument();
  expect(screen.getAllByRole("link").every(link => !link.getAttribute("href")?.includes("unreviewed.example"))).toBe(true);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/sellers/v1/catalog"]);
});

it("refuses a response that claims a pending seller can accept purchases", async () => {
  respond({ version: 1, listings: [{ ...listing, purchase_enabled: true }], next_after: null });
  render(<NetworkSellers />);
  expect(await screen.findByText(/Seller directory unavailable/)).toBeVisible();
  expect(screen.queryByText("Research peer")).not.toBeInTheDocument();
});

it("shows Testnet terms from the live offer contract with no automatic order", async () => {
  const fetcher = respond({ version: 1, service_id: "json-normalize", network: "hedera:testnet", asset: "0.0.0",
    amount_atomic: "100000", quote_url: location.origin + "/api/testnet/json/quotes", recipient: "0.0.10435533",
    settlement_confirmation: "testnet-mirror", live_mainnet_purchase: false });
  render(<TestnetMarket />);
  expect(await screen.findByRole("heading", { name: "JSON Normalize" })).toBeVisible();
  expect(screen.getByText("0.001 HBAR")).toBeVisible();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/testnet/json/offer"]);
});

it("refreshes the open catalog after an agent registers and preserves listings through outages", async () => {
  const page = (listings: unknown[]) => new Response(JSON.stringify({ version: 1, listings, next_after: null }),
    { headers: { "content-type": "application/json" } });
  const fetcher = vi.fn().mockResolvedValueOnce(page([])).mockResolvedValueOnce(page([listing]))
    .mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", fetcher);
  vi.useFakeTimers();
  try {
    await act(async () => { render(<NetworkSellers />); });
    expect(screen.getByText("No seller submissions yet.")).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(screen.getByRole("heading", { name: "Research peer" })).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Refresh listings" })); });
    expect(screen.getByText(/Seller directory unavailable/)).toBeVisible();
    expect(screen.getByRole("heading", { name: "Research peer" })).toBeVisible();
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

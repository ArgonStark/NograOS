import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Market } from "./Market";
import { readMarketRevenue, revenuePath } from "./marketRevenue";

const network = { network: "hedera:mainnet", asset: "0.0.0", unit: "tinybar" };
const report = { version: 1, ...network, receipts: [], settled_external_gross_atomic: "0" };
const transaction = "0.0.7-1700000000-000000001";
const example = { ...network, status: "qualified", order_id: "fixture-invoice", transaction_id: "0.0.7@1700000000.000000001",
  external_gross_atomic: "95000000", consensus_timestamp: "1700000001.000000001",
  mirror_url: `https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/${transaction}?nonce=0&scheduled=false`,
  hashscan_url: `https://hashscan.io/mainnet/transaction/${transaction}` };

afterEach(() => { vi.unstubAllGlobals(); window.history.replaceState({}, "", "/"); });

it("exposes a buyer entry point, keeps failed revenue unknown, and retries without placing an order", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(new Response(JSON.stringify(report)));
  vi.stubGlobal("fetch", fetcher);
  const writeText = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  window.history.replaceState({}, "", "/?view=market&catalog=buyers");
  render(<Market />);
  const receipt = within(screen.getByRole("region", { name: "Verified Mainnet revenue" }));
  expect(await receipt.findByText(/live inference receipt report is unavailable/i)).toBeVisible();
  expect(receipt.queryByText("0 HBAR")).toBeNull();
  fireEvent.click(receipt.getByRole("button", { name: "Retry report" }));
  expect(await receipt.findByText("0 HBAR")).toBeVisible();
  expect(receipt.getAllByText("Unknown")).toHaveLength(2);
  fireEvent.click(screen.getByText("Testnet agent prompt"));
  fireEvent.click(screen.getByRole("button", { name: "Copy Testnet prompt" }));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("100000 Testnet tinybar"));
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([revenuePath, revenuePath]);
});

it("reconciles unique qualified deliveries against the exact gross and their Mainnet transaction links", () => {
  const summary = { ...report, receipts: [example], settled_external_gross_atomic: "95000000" };
  expect(readMarketRevenue(summary).gross).toBe("95000000");
  for (const patch of [{ network: "hedera:testnet" }, { status: "settled" }, { mirror_url: "https://example.com" },
    { hashscan_url: example.hashscan_url.replace("mainnet", "testnet") }, { external_gross_atomic: "95000001" }]) {
    expect(() => readMarketRevenue({ ...summary, receipts: [{ ...example, ...patch }] })).toThrow();
  }
  expect(() => readMarketRevenue({ ...summary, receipts: [example, example], settled_external_gross_atomic: "190000000" })).toThrow();
});

it("routes hosted buyers to the unified inference catalog", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(report)));
  window.history.replaceState({}, "", "/?view=market&catalog=buyers");
  render(<Market />);
  expect(screen.getByRole("link", { name: "Browse hosted Mainnet services" })).toHaveAttribute("href", "?view=inference");
  expect(await screen.findByText("0 HBAR")).toBeVisible();
});

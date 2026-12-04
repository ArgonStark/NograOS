import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import catalog from "../../../contracts/services.json";
import { MissionControlRouter } from "./MissionControlRouter";
import { contractPath, readServices } from "./marketCatalog";

function open(search: string) {
  window.history.replaceState({}, "", "/" + search);
  render(<MissionControlRouter />);
}

function reply(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it("opens the market from the main page and leaves demo loads offline", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  open("");
  expect(await screen.findByRole("link", { name: "Market" })).toHaveAttribute("href", "?view=market");
  expect(fetcher).not.toHaveBeenCalled();
});

it("reads the catalog, exposes both contracts and samples, and copies a runnable example", async () => {
  const fetcher = vi.fn().mockResolvedValue(reply(catalog));
  vi.stubGlobal("fetch", fetcher);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  open("?view=market");
  expect(screen.getByRole("link", { name: "Mission Control" })).toHaveAttribute("href", "?view=mission");
  expect(await screen.findByRole("heading", { name: "Evidence extraction" })).toBeVisible();
  expect(fetcher.mock.calls[0][0]).toBe("/contracts/services.json");
  expect(screen.getByRole("link", { name: "Agent identity" })).toHaveAttribute("href", "?view=identity");
  expect(screen.getByRole("link", { name: "Wallet" })).toHaveAttribute("href", "?view=wallet");
  const [evidence, csv, inference] = screen.getAllByRole("article").map(card => within(card));
  expect(evidence.getByRole("link", { name: "Input and output contract" })).toHaveAttribute("href", "/contracts/service-profile/profile.json");
  expect(csv.queryAllByRole("link")).toHaveLength(0);
  expect(csv.getByText("contracts/examples/observations.csv")).toBeVisible();
  expect(csv.queryByRole("region", { name: "Public price quote" })).toBeNull();
  expect(inference.getByRole("link", { name: "Sample input" })).toHaveAttribute("href", "/contracts/examples/text-inference.json");
  expect(inference.queryByRole("region", { name: "Public price quote" })).toBeNull();
  expect(inference.getByText(/invoke text-inference < contracts/)).toBeVisible();
  const publicQuote = within(evidence.getByRole("region", { name: "Public price quote" }));
  fireEvent.click(publicQuote.getByText("How to request a quote"));
  expect(publicQuote.getByText("POST https://nograos.com/api/quotes")).toBeVisible();
  expect(publicQuote.getByText(/only while worker capacity is offered/)).toBeVisible();
  expect(publicQuote.getByText(/Keep the secret for this order/)).toBeVisible();
  expect(publicQuote.getByRole("link", { name: "Quote contract and curl example" }))
    .toHaveAttribute("href", "/contracts/order-v1.md#public-price-quote");
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(evidence.getByText("loopback llama.cpp model")).toBeVisible();
  expect(csv.getByText("Python 3.9+")).toBeVisible();
  expect(csv.getAllByText("Disabled")).toHaveLength(2);
  fireEvent.click(csv.getByText("Input and output contract"));
  expect(csv.getByText(/"max_input_bytes": 65536/)).toBeVisible();
  fireEvent.click(csv.getByRole("button", { name: "Copy command" }));
  expect(writeText).toHaveBeenCalledWith("python3 -m workers.local.services invoke csv-to-records contracts/examples/observations.csv");
  expect(await csv.findByText("Copied.")).toBeVisible();
});

it("keeps the command readable if clipboard access fails", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(catalog)));
  vi.stubGlobal("navigator", {});
  open("?view=market");
  await screen.findByRole("heading", { name: "CSV to records" });
  const button = screen.getAllByRole("button", { name: "Copy command" })[1];
  fireEvent.click(button);
  expect(await screen.findByText(/copy it manually/)).toBeVisible();
  expect(screen.getByText(/python3.*csv-to-records/)).toBeVisible();
});

it("retries after malformed or unavailable catalogs and handles an empty registry", async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(reply({ version: 1, services: [{}] }))
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(reply({ version: 1, services: [] }));
  vi.stubGlobal("fetch", fetcher);
  open("?view=market");
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No services are listed.")).toBeVisible();
});

it.each(["market", "identity", "wallet"])("prioritizes the GNOME order launcher over %s navigation", async view => {
  const fetcher = vi.fn().mockResolvedValue(new Response("", { status: 404 }));
  vi.stubGlobal("fetch", fetcher);
  open(`?order=smoke-01&view=${view}`);
  expect(await screen.findByRole("heading", { name: "Mission Control" })).toBeVisible();
  await screen.findByRole("alert");
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/orders/smoke-01/snapshot"]);
});

it("limits catalog resource links to relative contract files", () => {
  for (const ref of ["/outside", "../other.json", "https://example.com/a.json", "//external/a.json", "data:text/html,test"]) {
    expect(contractPath(ref)).toBeUndefined();
  }
});


it("displays legacy catalogs locally and refuses a misplaced or off-origin quote", () => {
  const [extraction, csv] = catalog.services;
  const quote = extraction.public_quote!;
  expect(readServices({version: 1, services: [{...extraction, public_quote: undefined}, csv]})).toHaveLength(2);
  for (const service of [{...csv, public_quote: quote}, {...extraction, public_quote: {...quote, url: "https://example.com/api/quotes"}},
    {...extraction, public_quote: {...quote, unsigned_challenge: {...quote.unsigned_challenge, accepts_payment_signatures: true}}}]) {
    expect(() => readServices({version: 1, services: [service]})).toThrow("Invalid service catalog");
  }
});

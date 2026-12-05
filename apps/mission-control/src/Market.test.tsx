import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import catalog from "../../../contracts/services.json";
import { inferenceQuoteCatalog } from "../fixtures/inference-quote-catalog.mjs";
import { MissionControlRouter } from "./MissionControlRouter";
import { contractPath, readServices, type Service } from "./marketCatalog";

const optInCatalog: { version: number; services: (Service & { public_quote_v2?: Record<string, unknown> })[] } =
  inferenceQuoteCatalog;
const inferenceQuote = optInCatalog.services.find(service => service.id === "text-inference")?.public_quote_v2;

function open(search: string) {
  window.history.replaceState({}, "", "/" + search);
  render(<MissionControlRouter />);
}

function reply(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

function showDetails(name: string) {
  const card = within(screen.getByRole("article", { name }));
  fireEvent.click(card.getByLabelText(`View details for ${name}`));
  return card;
}

function inferenceCatalog(overrides: Record<string, unknown>) {
  return {
    ...optInCatalog,
    services: optInCatalog.services.map(service => service.id === "text-inference"
      ? { ...service, ...overrides }
      : service),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it("opens the market from the main page and leaves demo loads offline", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  open("");
  expect(await screen.findByRole("link", { name: "Marketplace" })).toHaveAttribute("href", "?view=market");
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
  const evidence = showDetails("Evidence extraction");
  const csv = showDetails("CSV to records");
  const inference = showDetails("Text inference");
  expect(evidence.getByRole("link", { name: "Input and output contract" })).toHaveAttribute("href", "/contracts/service-profile/profile.json");
  expect(csv.queryAllByRole("link")).toHaveLength(0);
  expect(csv.getByText("contracts/examples/observations.csv")).toBeVisible();
  expect(csv.queryByRole("region", { name: "Public price quote" })).toBeNull();
  expect(inference.getByRole("link", { name: "Local sample input" })).toHaveAttribute("href", "/contracts/examples/text-inference.json");
  expect(inference.queryByRole("region", { name: "Public price quote" })).toBeNull();
  expect(inference.queryByRole("region", { name: "Pricing quote" })).toBeNull();
  expect(inference.getByText(/invoke text-inference < contracts/)).toBeVisible();
  const publicQuote = within(evidence.getByRole("region", { name: "Public price quote" }));
  expect(publicQuote.getByText(/tinybar on Hedera Mainnet/)).toBeVisible();
  expect(publicQuote.getByText(/Quoting requires no wallet/)).toBeVisible();
  expect(publicQuote.getByText(/Purchases, payment signatures and public execution are disabled/)).toBeVisible();
  fireEvent.click(publicQuote.getByText("How to request a quote"));
  expect(publicQuote.getByText("POST https://nograos.com/api/quotes")).toBeVisible();
  expect(publicQuote.getByText(/requires an offered worker slot/)).toBeVisible();
  expect(publicQuote.getByText(/A 409 means capacity or a current sizing report is unavailable/)).toBeVisible();
  expect(publicQuote.getByText(/Keep the secret for this order/)).toBeVisible();
  expect(publicQuote.getByRole("link", { name: "Quote contract and curl example" }))
    .toHaveAttribute("href", "/contracts/order-v1.md");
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

it("advertises the documented v2 quote alongside the local inference runtime and sample", async () => {
  const fetcher = vi.fn().mockResolvedValue(reply(optInCatalog));
  vi.stubGlobal("fetch", fetcher);
  open("?view=market");

  await screen.findByRole("article", { name: "Text inference" });
  const inference = showDetails("Text inference");
  showDetails("Evidence extraction");
  const region = inference.getByRole("region", { name: "Pricing quote" });
  expect(inference.getByRole("heading", { name: "Text inference" })).toBeVisible();
  expect(inference.getByText("Local")).toBeVisible();
  expect(inference.getAllByText("Disabled")).toHaveLength(2);
  expect(inference.getByRole("link", { name: "Local sample input" })).toHaveAttribute("href", "/contracts/examples/text-inference.json");
  expect(within(region).getByRole("link", { name: "Sample v2 quote request (JSON)" }))
    .toHaveAttribute("href", "/contracts/examples/text-inference-quote.json");
  expect(within(region).getByRole("link", { name: "Quote guide in the order contract (Markdown)" }))
    .toHaveAttribute("href", "/contracts/order-v1.md");
  expect(screen.getByRole("region", { name: "Public price quote" })).toBeVisible();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/contracts/services.json"]);
});

it.each([
  { name: "malformed descriptor", patch: { public_quote_v2: null } },
  { name: "external quote endpoint", patch: { public_quote_v2: { ...inferenceQuote, url: "https://example.invalid/api/quotes" } } },
  { name: "wrong route on the official origin", patch: { public_quote_v2: { ...inferenceQuote, url: "https://nograos.com/api/orders" } } },
  { name: "wrong order version", patch: { public_quote_v2: { ...inferenceQuote, order_version: 1 } } },
  { name: "wrong v2 sample", patch: { public_quote_v2: { ...inferenceQuote, sample_order: "examples/text-inference.json" } } },
  { name: "wrong guide", patch: { public_quote_v2: { ...inferenceQuote, instructions: "order-v1.md#public-price-quote" } } },
  { name: "checkout semantics", patch: { public_quote_v2: { ...inferenceQuote, unsigned_challenge: true } } },
  { name: "enabled purchase", patch: { purchase_enabled: true } },
  { name: "enabled public invocation", patch: { public_invoke_enabled: true } },
])("hides inference pricing with $name", async ({ patch }) => {
  const fetcher = vi.fn().mockResolvedValue(reply(inferenceCatalog(patch)));
  vi.stubGlobal("fetch", fetcher);
  open("?view=market");

  await screen.findByRole("article", { name: "Text inference" });
  const inference = showDetails("Text inference");
  showDetails("Evidence extraction");
  expect(inference.getByRole("link", { name: "Local sample input" })).toBeVisible();
  expect(inference.queryByRole("region", { name: "Pricing quote" })).toBeNull();
  expect(screen.getByRole("region", { name: "Public price quote" })).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("ignores a valid inference quote descriptor placed on another service", async () => {
  const misplaced = catalog.services.map(service => service.id === "csv-to-records"
    ? { ...service, public_quote_v2: inferenceQuote }
    : service);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply({ ...catalog, services: misplaced })));
  open("?view=market");

  expect(await screen.findByRole("heading", { name: "CSV to records" })).toBeVisible();
  showDetails("CSV to records");
  expect(screen.queryByRole("region", { name: "Pricing quote" })).toBeNull();
});

it("keeps the command readable if clipboard access fails", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(catalog)));
  vi.stubGlobal("navigator", {});
  open("?view=market");
  await screen.findByRole("heading", { name: "CSV to records" });
  const button = showDetails("CSV to records").getByRole("button", { name: "Copy command" });
  fireEvent.click(button);
  expect(await screen.findByText(/copy it manually/)).toBeVisible();
  expect(screen.getByText(/python3.*csv-to-records/)).toBeVisible();
});

it("keeps three catalogue cards compact and filters locally by category and search", async () => {
  const fetcher = vi.fn().mockResolvedValue(reply(catalog));
  vi.stubGlobal("fetch", fetcher);
  open("?view=market");

  const evidence = await screen.findByRole("article", { name: "Evidence extraction" });
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(within(evidence).getByText("Quote only")).toBeVisible();
  expect(within(evidence).getByText("Public purchase").nextElementSibling).toHaveTextContent("Disabled");
  expect(within(evidence).getByLabelText("View details for Evidence extraction").parentElement).not.toHaveAttribute("open");

  fireEvent.click(screen.getByRole("button", { name: "Data" }));
  expect(screen.getByRole("button", { name: "Data" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(screen.getByRole("article", { name: "CSV to records" })).toBeVisible();

  fireEvent.change(screen.getByRole("searchbox", { name: "Search services" }), { target: { value: "TEXT-INFERENCE" } });
  expect(screen.getByText("No services match your filters.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "All services" }));
  expect(screen.getByRole("article", { name: "Text inference" })).toBeVisible();
  expect(screen.getAllByRole("article")).toHaveLength(1);

  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "unknown" } });
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(screen.getByRole("searchbox")).toHaveFocus();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/contracts/services.json"]);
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

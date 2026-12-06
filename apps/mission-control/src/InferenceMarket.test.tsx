import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import catalog from "../../../contracts/services.json";
import pilotPolicy from "../../../contracts/text-inference-pilot.json";
import { inferenceQuoteCatalog } from "../fixtures/inference-quote-catalog.mjs";
import { HOSTED_CATALOG } from "./hostedModelCatalog";
import { InferenceMarket } from "./InferenceMarket";

const hostedSample = { version: 1, observed_at: "2026-12-05T20:00:00Z", models: [
  { id: "vendor/text", name: "Fixture text model", kind: "chat", context: 16384, input_usd_million: "0.0001234567", output_usd_million: "4" },
  { id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5", kind: "chat", context: 200000, input_usd_million: "1", output_usd_million: "5" },
] };
function reply(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

afterEach(() => vi.unstubAllGlobals());
afterEach(() => vi.useRealTimers());

it("shows the measured NograOS run and searchable external listings without activating a quote", async () => {
  const fetcher = vi.fn().mockResolvedValue(reply(catalog));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  render(<InferenceMarket />);

  const benchmark = within(await screen.findByRole("region", { name: "Measured local run" }));
  expect(benchmark.getByText("306 ms")).toBeVisible();
  expect(benchmark.getByText("19 in · 2 out")).toBeVisible();
  expect(screen.getByText("106 advertised")).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Request a v2 quote" })).toBeNull();

  fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "Rhizo" } });
  fireEvent.change(screen.getByLabelText("Workload"), { target: { value: "image" } });
  fireEvent.change(screen.getByLabelText("Find a model"), { target: { value: "GPT Image 1" } });
  const model = within(screen.getByRole("region", { name: "GPT Image 1" }));
  expect(model.getByText("Advertised")).toBeVisible();
  expect(model.getByText("$0.0252 / image")).toBeVisible();
  expect(model.getByText(/exact HBAR amount and downstream terms are unverified/)).toBeVisible();

  fireEvent.change(screen.getByLabelText("Minimum context"), { target: { value: "131072" } });
  expect(screen.getByText("No models match your filters.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
  expect(screen.getByRole("region", { name: "Measured local run" })).toBeVisible();
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual(["/contracts/services.json"]);
});

it("uses one order and bearer for quote replay and a privately retrieved v2 result", async () => {
  const now = Math.floor(Date.now() / 1000);
  const output = "Private inference output.";
  const outputHash = "364431623ef0d141654db9e9261c37e7caba96e1421c14649d7ee50828330dd8";
  const digest = vi.fn().mockResolvedValue(Uint8Array.from(outputHash.match(/../g)!, byte => parseInt(byte, 16)).buffer);
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto), subtle: { digest } });
  const requests: { path: string; init: RequestInit }[] = [];
  let originalOrder = { order_id: "" };
  let attempt = 0;
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/contracts/services.json") return reply(inferenceQuoteCatalog);
    requests.push({ path, init });
    if (path === "/api/quotes") {
      const order = JSON.parse(String(init.body));
      originalOrder = order;
      return reply({ version: 2, service_id: "text-inference", order_id: order.order_id, model: "nogra-local",
        max_output_tokens: 32, guard: { decision: "approved" }, status: "quoted",
        quote: { network: "hedera:mainnet", asset: "0.0.0", amount_atomic: "5400", deadline_unix_s: now + 60 },
        inference_capacity: attempt++ === 0 ? { state: "available", valid_until_unix_s: now + 15 }
          : { state: "unavailable" },
      });
    }
    if (path === `/api/orders/${originalOrder.order_id}/result`) return reply({
      version: 2, service_id: "text-inference", order_id: originalOrder.order_id, model: "nogra-local",
      output_text: output, usage: { prompt_tokens: 9, completion_tokens: 12, total_tokens: 21 }, output_sha256: outputHash,
    });
    throw new Error("Unexpected traffic");
  });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  render(<InferenceMarket />);

  const quote = within(await screen.findByRole("region", { name: "NograOS quote session" }));
  fireEvent.change(quote.getByLabelText("Prompt"), { target: { value: "Summarize this sample." } });
  fireEvent.click(quote.getByRole("button", { name: "Get price and capacity" }));
  expect(await quote.findByText("Worker capacity observed")).toBeVisible();
  expect(quote.getByText(/^5400 tinybar/)).toBeVisible();
  fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "Rhizo" } });
  fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "NograOS" } });
  fireEvent.click(quote.getByRole("button", { name: "Refresh price and capacity" }));
  expect(await quote.findByText("Worker capacity unavailable")).toBeVisible();
  expect(quote.getByText(/^5400 tinybar/)).toBeVisible();
  fireEvent.click(quote.getByRole("button", { name: "Check private result" }));
  expect(await quote.findByText(output)).toBeVisible();
  expect(quote.getByText("9 input + 12 output = 21 tokens")).toBeVisible();
  expect(digest).toHaveBeenCalledWith("SHA-256", new TextEncoder().encode(output));

  const [first, replay, result] = requests;
  expect(requests.map(request => request.path)).toEqual([
    "/api/quotes", "/api/quotes", `/api/orders/${originalOrder.order_id}/result`,
  ]);
  expect(first.init.method).toBe("POST");
  expect(replay.init.body).toBe(first.init.body);
  expect(result.init.method).toBe("GET");
  expect(result.init.body).toBeUndefined();
  const authorization = new Headers(first.init.headers).get("Authorization");
  expect(authorization).toMatch(/^Bearer [a-f0-9]{64}$/);
  expect(new Headers(replay.init.headers).get("Authorization")).toBe(authorization);
  expect(new Headers(result.init.headers).get("Authorization")).toBe(authorization);
});

it("suppresses a malformed opt-in profile even when the catalog is available", async () => {
  const corrupt = { ...inferenceQuoteCatalog, services: inferenceQuoteCatalog.services.map((service: { id: string }) =>
    service.id === "text-inference" ? { ...service, purchase_enabled: true } : service) };
  const fetcher = vi.fn().mockResolvedValue(reply(corrupt));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  render(<InferenceMarket />);

  expect(await screen.findByText(/catalog has no public quote form/)).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Request a v2 quote" })).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("keeps quote form limits and public worker observations aligned with the dedicated pilot", async () => {
  const dedicated = { ...inferenceQuoteCatalog, services: inferenceQuoteCatalog.services.map((service: { id: string }) =>
    service.id === "text-inference" ? { ...service, inference_quote_limits: pilotPolicy } : service) };
  const expires = Math.floor(Date.now() / 1000) + 10;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/contracts/services.json") return reply(dedicated);
    expect(url).toBe("/api/inference/availability");
    expect(init?.headers).toBeUndefined();
    return reply({ version: 1, service_id: "text-inference", model: "nogra-local", mode: "quote-only",
      purchase_enabled: false, worker: { state: "recent", valid_until_unix_s: expires } });
  });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  render(<InferenceMarket />);

  const quote = within(await screen.findByRole("region", { name: "NograOS quote session" }));
  expect(quote.getByLabelText("Maximum output tokens")).toHaveAttribute("max", "32");
  expect(quote.getByLabelText("Price ceiling (tinybar)")).toHaveValue("15000");
  fireEvent.change(quote.getByLabelText("Prompt"), { target: { value: "آ".repeat(65) } });
  fireEvent.click(quote.getByRole("button", { name: "Get price and capacity" }));
  expect(await quote.findByText(/UTF-8 byte limit/)).toBeVisible();
  expect(fetcher.mock.calls.filter(([url]) => url !== "/api/inference/availability")).toHaveLength(1);

  expect(await quote.findByText(/Worker observed until/)).toBeVisible();
});

function dedicatedCatalog() {
  return { ...inferenceQuoteCatalog, services: inferenceQuoteCatalog.services.map((service: { id: string }) =>
    service.id === "text-inference" ? { ...service, inference_quote_limits: pilotPolicy } : service) };
}

it("shows a fresh worker heartbeat separately from the disabled purchase", async () => {
  const fetcher = vi.fn(async (url: string) => {
    if (url === "/contracts/services.json") return reply(dedicatedCatalog());
    return reply({ version: 1, service_id: "text-inference", model: "nogra-local", mode: "quote-only",
      purchase_enabled: false, worker: { state: "recent", valid_until_unix_s: Math.floor(Date.now() / 1000) + 10 } });
  });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  render(<InferenceMarket />);

  const note = within(await screen.findByRole("region", { name: "Worker heartbeat" }));
  expect(await note.findByText(/Worker observed until/)).toBeVisible();
  expect(screen.getByText("Disabled")).toBeVisible();
  const call = fetcher.mock.calls.find(([url]) => url === "/api/inference/availability") as unknown as
    [string, RequestInit];
  expect(call[1]).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "error", mode: "same-origin" });
  expect(screen.getByRole("button", { name: "Get price and capacity" })).toBeEnabled();
});

it("reports an unavailable worker without closing the quote form", async () => {
  const fetcher = vi.fn(async (url: string) => {
    if (url === "/contracts/services.json") return reply(dedicatedCatalog());
    return reply({ version: 1, service_id: "text-inference", model: "nogra-local", mode: "quote-only",
      purchase_enabled: false, worker: { state: "unavailable" } });
  });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  render(<InferenceMarket />);
  const note = within(await screen.findByRole("region", { name: "Worker heartbeat" }));
  expect(await note.findByText("Worker reported unavailable.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Get price and capacity" })).toBeEnabled();
});

it("does not poll the heartbeat for a catalog without the dedicated pilot", async () => {
  const fetcher = vi.fn().mockResolvedValue(reply(catalog));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  render(<InferenceMarket />);
  await screen.findByRole("region", { name: "Measured local run" });
  expect(screen.queryByRole("region", { name: "Worker heartbeat" })).toBeNull();
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual(["/contracts/services.json"]);
});

it("clears an expired heartbeat before the next refresh and stops polling external selections", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-05T13:40:00Z"));
  const expires = Math.floor(Date.now() / 1000) + 3;
  const fetcher = vi.fn(async (url: string) => {
    if (url === "/contracts/services.json") return reply(dedicatedCatalog());
    return reply({ version: 1, service_id: "text-inference", model: "nogra-local", mode: "quote-only",
      purchase_enabled: false, worker: { state: "recent", valid_until_unix_s: expires } });
  });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  await act(async () => { render(<InferenceMarket />); });
  expect(screen.getByText(/Worker observed until/)).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByText("No fresh worker observation.")).toBeVisible();

  fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "Rhizo" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(16000); });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    "/contracts/services.json", "/api/inference/availability",
  ]);
});

it("honors the gateway Retry-After countdown without blocking the quote form", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async (url: string) => url === "/contracts/services.json" ? reply(dedicatedCatalog())
    : new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/mainnet/inference/offer" ? Promise.resolve(new Response("",{status:503})) : url === HOSTED_CATALOG ? Promise.resolve(reply(hostedSample)) : (fetcher as (url: string, init: RequestInit) => Promise<Response>)(url, init));
  await act(async () => { render(<InferenceMarket />); });
  expect(screen.getByText(/Worker checks are paused/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Check worker" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Get price and capacity" })).toBeEnabled();

  await act(async () => { await vi.advanceTimersByTimeAsync(59999); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("unifies planned hosted models and local evidence under one search and one verified sale check", async () => {
  const fetcher = vi.fn(async (url: string) => {
    if (url === HOSTED_CATALOG) return reply(hostedSample);
    if (url === "/contracts/services.json") return reply(catalog);
    if (url === "/api/mainnet/inference/offer") return new Response("", { status: 503 });
    throw new Error("unexpected network request");
  });
  vi.stubGlobal("fetch", fetcher);
  render(<InferenceMarket />);
  const search = screen.getByRole("searchbox", { name: "Find a model" });
  expect(await screen.findByRole("heading", { name: "Leader · Local Qwen" })).toBeVisible();
  fireEvent.change(search, { target: { value: "vendor/text" } });
  const planned = within(await screen.findByRole("region", { name: "Fixture text model" }));
  expect(planned.getByText("$0.0001234567 / 1M tokens")).toBeVisible();
  expect(planned.getByText("Planned hosted service")).toBeVisible();
  expect(planned.queryByRole("button")).toBeNull();
  fireEvent.change(search, { target: { value: "claude-haiku-4.5" } });
  expect(await screen.findByRole("region", { name: "Claude Haiku 4.5" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Request hosted quote" })).toBeNull();
  expect(fetcher.mock.calls.every(([url]) => url.startsWith("/"))).toBe(true);
  expect(document.body.innerText ?? document.body.textContent).not.toMatch(/openrouter/i);
});

it("selects the priced model when the first row is paused, then reports zero when both pause", async () => {
  const until = Math.floor(Date.now() / 1000) + 600;
  const paused = {
    model: "vendor/text", available: false, amount_atomic: "1",
    fee_payer: null, recipient: "0.0.10976483", payment_channel: "hedera_native_transfer",
    max_prompt_bytes: 256, max_output_tokens: 32, price_valid_until_unix_s: 0,
  };
  const model = "anthropic/claude-haiku-4.5";
  let rows = [paused, { ...paused, model, available: true, amount_atomic: "12000000", price_valid_until_unix_s: until,
    price_basis: { cent_equivalent: 147540, hbar_equivalent: 30000, rate_expiration_unix_s: until,
      fee_policy: "buyer_pays_network_fee_separately",
      exchange_rate_url: "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate" },
  }];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    expect(init?.method ?? "GET").toBe("GET");
    if (url === HOSTED_CATALOG) return reply(hostedSample);
    if (url === "/contracts/services.json") return reply(catalog);
    if (url === "/api/mainnet/inference/offer") return reply({
      ...rows[0], version: 1, network: "hedera:mainnet", asset: "0.0.0", seller: "NograOS",
      service_id: "text-inference", prompt_processing: "external", models: rows,
      quote_url: location.origin + "/api/mainnet/inference/direct/quotes",
    });
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", fetcher);
  render(<InferenceMarket />);
  await screen.findByText("1 hosted model accepting Mainnet orders");
  fireEvent.click(screen.getByRole("button", { name: "Show available hosted models" }));
  expect(await screen.findByRole("region", { name: "Claude Haiku 4.5" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Request hosted quote" })).toBeVisible();
  rows = [paused, { ...paused, model }];
  fireEvent.click(screen.getByRole("button", { name: "Refresh hosted offers" }));
  expect(await screen.findByText("0 hosted models accepting Mainnet orders")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Request hosted quote" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show all models" }));
  fireEvent.change(screen.getByRole("searchbox", { name: "Find a model" }), { target: { value: model } });
  expect(await screen.findByText("Hosted service temporarily unavailable")).toBeVisible();
});

it("links the buyer contract and copies only a free discovery GET", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  const fetcher = vi.fn(async () => new Response("", { status: 503 }));
  vi.stubGlobal("fetch", fetcher);
  render(<InferenceMarket />);
  const api = within(screen.getByRole("region", { name: "Agent API" }));
  expect(screen.getByRole("link", { name: "Agent API" })).toHaveAttribute("href", "#agent-api");
  expect(api.getByRole("link", { name: "OpenAPI specification" })).toHaveAttribute("href", "/market/inference-openapi.json");
  expect(api.getByRole("link", { name: "Buyer guide" })).toHaveAttribute("href", "/market/inference-api.md");
  fireEvent.click(api.getByRole("button", { name: "Copy discovery command" }));
  expect(await api.findByText("Command copied.")).toBeVisible();
  expect(writeText).toHaveBeenCalledWith("curl -fsS https://nograos.com/api/mainnet/inference/offer");
  expect(fetcher.mock.calls.every((args: unknown[]) => !(args[1] as RequestInit)?.body)).toBe(true);
});

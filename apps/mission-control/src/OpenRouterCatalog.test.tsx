import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

import { OpenRouterCatalog, OPENROUTER_MODELS_URL, BUYER_GUIDE_URL } from "./OpenRouterCatalog";

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function model(id: string, name: string, prompt: unknown = "0.000001", completion: unknown = "0.000002", context: unknown = 8192) {
  return { id, name, context_length: context, pricing: { prompt, completion } };
}

function open() {
  fireEvent.click(screen.getByRole("button", { name: "Browse OpenRouter models" }));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("OpenRouterCatalog", () => {
  it("only requests the catalog after the user clicks, with safe fetch options", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [model("openai/gpt-4o", "GPT-4o")] }));
    render(<OpenRouterCatalog />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "OpenRouter models" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /buyer guide/i }).getAttribute("href")).toBe(BUYER_GUIDE_URL);
    open();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(OPENROUTER_MODELS_URL);
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toBeUndefined();
    expect(await screen.findByRole("heading", { name: "GPT-4o" })).toBeTruthy();
  });

  it("formats per-1M prices, preserves zero and filters by search", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [
      model("openai/gpt-4o", "GPT-4o", "0.0000025", "0.00001", 128000),
      model("meta-llama/llama-3.1-8b-instruct:free", "Llama 3.1 8B (free)", "0", "0", null),
    ] }));
    render(<OpenRouterCatalog />);
    open();
    await screen.findByText("2 models");
    expect(screen.getByText("$2.50 / 1M tokens")).toBeTruthy();
    expect(screen.getByText("$10.00 / 1M tokens")).toBeTruthy();
    expect(screen.getAllByText("$0.00 / 1M tokens")).toHaveLength(2);
    expect(screen.getByText("128,000 tokens")).toBeTruthy();
    expect(screen.getByText("meta-llama/llama-3.1-8b-instruct:free")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Search OpenRouter models"), { target: { value: "llama" } });
    expect(screen.getByText("1 model")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "GPT-4o" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Search OpenRouter models"), { target: { value: "nothing-matches" } });
    expect(screen.getByText("No OpenRouter models match your search.")).toBeTruthy();
  });

  it("reads a full-size catalog, preserves fractional rates and recognizes variable pricing", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [{ ...model("vendor/precision", "Fractional", "0.000000123456789", "2.5e-14"), description: "x".repeat(1_200_000) },
      model("openrouter/auto", "Auto", "-1", "-1")] }));
    render(<OpenRouterCatalog />);
    open();
    expect(await screen.findByText("2 models")).toBeVisible();
    expect(screen.getByText("$0.123456789 / 1M tokens")).toBeVisible();
    expect(screen.getByText("$0.000000025 / 1M tokens")).toBeVisible();
    expect(screen.getAllByText("No fixed rate")).toHaveLength(2);
  });

  it("skips invalid rows", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [
      model("good/model-1.5", "Good"),
      model("bad id!", "Bad id"),
      model("neg/price", "Negative", "-2", "0"),
      model("nan/price", "NaN", "abc", "0"),
      model("inf/price", "Inf", "Infinity", "0"),
      model("ctx/bad", "Bad ctx", "0", "0", -5),
      { id: "no/pricing", name: "No pricing" },
      model("good/model-1.5", "Duplicate"),
      null,
    ] }));
    render(<OpenRouterCatalog />);
    open();
    await screen.findByText("1 model");
    expect(screen.getByRole("heading", { name: "Good" })).toBeTruthy();
    expect(screen.getByText("8 additional entries could not be displayed.")).toBeTruthy();
    expect(screen.queryByText("Negative")).toBeNull();
  });

  it("shows a network error and recovers on retry", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(jsonResponse({ data: [model("anthropic/claude-3.5-sonnet", "Claude 3.5 Sonnet")] }));
    render(<OpenRouterCatalog />);
    open();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not reach OpenRouter.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Claude 3.5 Sonnet" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reports HTTP errors", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 503));
    render(<OpenRouterCatalog />);
    open();
    expect((await screen.findByRole("alert")).textContent).toContain("HTTP 503");
  });

  it("paginates 8 per page including a short last page", async () => {
    const data = Array.from({ length: 19 }, (_, i) => model(`vendor/model-${i + 1}`, `Model ${i + 1}`));
    fetchMock.mockResolvedValue(jsonResponse({ data }));
    render(<OpenRouterCatalog />);
    open();
    await screen.findByText("19 models");
    const items = () => within(screen.getByRole("list")).getAllByRole("listitem");
    const previous = () => screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement;
    const next = () => screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(items()).toHaveLength(8);
    expect(previous().disabled).toBe(true);
    expect(screen.getByText("1–8 of 19")).toBeTruthy();
    fireEvent.click(next());
    expect(items()).toHaveLength(8);
    expect(screen.getByRole("heading", { name: "Model 9" })).toBeTruthy();
    fireEvent.click(next());
    expect(items()).toHaveLength(3);
    expect(screen.getByText("17–19 of 19")).toBeTruthy();
    expect(next().disabled).toBe(true);
    fireEvent.click(previous());
    expect(screen.getByText("9–16 of 19")).toBeTruthy();
  });

  it("aborts an in-flight request on unmount", () => {
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => { signal = init.signal ?? undefined; return new Promise(() => {}); });
    const { unmount } = render(<OpenRouterCatalog />);
    open();
    expect(screen.getByText("Loading OpenRouter models…")).toBeTruthy();
    unmount();
    expect(signal?.aborted).toBe(true);
  });
});

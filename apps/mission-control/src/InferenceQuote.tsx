import { useEffect, useRef, useState, type FormEvent } from "react";
import sample from "../../../contracts/examples/text-inference-quote.json";
import { boundedJson, MAX_COMPLETION_TOKENS, positiveInteger, record, type LocalListing } from "./inferenceMarketData";
import { contractPath } from "./marketCatalog";
import { resultPath } from "./result";

type Order = typeof sample;
type Session = { order: Order; bearer: string };
type Capacity = "available" | "checking" | "too_large" | "unavailable";
type Quote = {
  state: "quoted" | "rejected";
  amount: string;
  deadline: number;
  capacity: Capacity;
  validUntil: number | null;
};
type Delivered = { text: string; input: number; output: number; total: number };
const maxTinybar = 2n ** 63n - 1n;
const encoder = new TextEncoder();
const maxResultBytes = 64 * 1024;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const tinybar = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= maxTinybar;

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

function createSession(model: LocalListing, prompt: string, budget: string, cap: number): Session {
  const maxBytes = model.quoteLimits?.max_prompt_bytes ?? model.promptBytes;
  const maxOutput = model.quoteLimits?.max_output_tokens ?? MAX_COMPLETION_TOKENS;
  if (!model.alias || !maxBytes || !prompt.trim() || encoder.encode(prompt).length > maxBytes) {
    throw new Error("Enter a nonblank prompt within the model’s UTF-8 byte limit.");
  }
  if (!tinybar(budget) || !positiveInteger(cap) || cap > maxOutput) {
    throw new Error(`Enter a positive tinybar ceiling and an output limit between 1 and ${maxOutput}.`);
  }
  return {
    bearer: hex(crypto.getRandomValues(new Uint8Array(32))),
    order: { ...sample, order_id: hex(crypto.getRandomValues(new Uint8Array(16))),
      model: model.alias, prompt, max_amount_atomic: budget, max_output_tokens: cap,
      delivery_window_secs: model.quoteLimits?.min_delivery_window_secs ?? sample.delivery_window_secs },
  };
}

function quoteFrom(value: unknown, order: Order): Quote {
  const body = record(value);
  const quote = record(body?.quote);
  const amount = quote?.amount_atomic;
  const deadline = quote?.deadline_unix_s;
  if (!body || body.version !== order.version || body.service_id !== order.service_id ||
      body.order_id !== order.order_id || body.model !== order.model || body.max_output_tokens !== order.max_output_tokens ||
      quote?.network !== order.network || quote.asset !== order.asset || !tinybar(amount) ||
      !positiveInteger(deadline) || deadline > 8_640_000_000_000) {
    throw new Error("The runtime returned quote terms that did not match this order.");
  }
  const decision = record(body.guard)?.decision;
  if (body.status === "rejected" && decision === "denied") {
    return { state: "rejected", amount, deadline, capacity: "unavailable", validUntil: null };
  }
  const capacity = record(body.inference_capacity);
  const state = capacity?.state;
  const until = capacity?.valid_until_unix_s;
  if (body.status !== "quoted" || decision !== "approved" || BigInt(amount) > BigInt(order.max_amount_atomic) ||
      !capacity) throw new Error("The runtime did not return an approved quote within the ceiling.");
  if (state === "available" && Object.keys(capacity).length === 2 && positiveInteger(until) && until <= deadline) {
    return { state: "quoted", amount, deadline, capacity: state, validUntil: until };
  }
  if (Object.keys(capacity).length === 1 && (state === "unavailable" || state === "checking" || state === "too_large")) {
    return { state: "quoted", amount, deadline, capacity: state, validUntil: null };
  }
  throw new Error("The runtime did not return a valid capacity observation.");
}

async function deliveredFrom(value: unknown, { order }: Session, context: number): Promise<Delivered> {
  const body = record(value);
  const usage = record(body?.usage);
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  const total = usage?.total_tokens;
  const text = body?.output_text;
  if (!body || Object.keys(body).length !== 7 || body.version !== order.version ||
      body.service_id !== order.service_id || body.order_id !== order.order_id || body.model !== order.model ||
      typeof text !== "string" || !text.trim() || !usage || Object.keys(usage).length !== 3 ||
      !positiveInteger(input) || !positiveInteger(output) || output > order.max_output_tokens ||
      input + output > context || total !== input + output) {
    throw new Error("The response did not match the v2 result contract.");
  }
  const hash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
  if (hash !== body.output_sha256) throw new Error("The result checksum did not match.");
  return { text, input, output, total };
}

const capacityLabel: Record<Capacity, string> = {
  available: "Worker capacity observed",
  checking: "Worker is checking the prompt",
  too_large: "The prompt and output exceed the measured context",
  unavailable: "Worker capacity unavailable",
};

function apiFailure(status: number) {
  if (status === 429) return "Rate limited. Wait before retrying the same quote.";
  if (status === 503) return "The v2 endpoint is unavailable. Retry with the same order.";
  if (status === 409) return "The quote conflicts with the original order.";
  return `The runtime returned HTTP ${status}.`;
}

function stamp(seconds: number) {
  return new Date(seconds * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
}

function WorkerObservation({ alias }: { alias: string }) {
  const [expires, setExpires] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (!expires) return;
    const timer = setTimeout(() => setExpires(0), Math.max(0, expires * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [expires]);

  async function check() {
    if (controller.current) return;
    const active = new AbortController();
    controller.current = active;
    const timeout = setTimeout(() => active.abort(), 3000);
    setBusy(true);
    try {
      const response = await fetch("/api/inference/availability", { mode: "same-origin", cache: "no-store",
        redirect: "error", credentials: "omit", signal: active.signal });
      const value = record(await boundedJson(response, 512));
      const worker = record(value?.worker);
      const until = worker?.valid_until_unix_s;
      const now = nowSeconds();
      setExpires(value?.version === 1 && value.service_id === "text-inference" && value.model === alias &&
        value.mode === "quote-only" && value.purchase_enabled === false && worker?.state === "recent" &&
        positiveInteger(until) && now < until && until <= now + 15 ? until : 0);
    } catch { setExpires(0); }
    finally {
      clearTimeout(timeout);
      controller.current = null;
      setBusy(false);
    }
  }

  return <div className="inference-actions">
    <button type="button" onClick={() => void check()} disabled={busy}>Check worker</button>
    <p role="status">{busy ? "Checking worker…" : expires === null ? "" : expires
      ? `Worker observed until ${stamp(expires)}. The prompt quote checks fit and capacity.`
      : "No fresh worker observation."}</p>
  </div>;
}

export function InferenceQuote({ model }: { model: LocalListing }) {
  const [prompt, setPrompt] = useState("");
  const [budget, setBudget] = useState(model.quoteLimits?.quote_amount_atomic ?? sample.max_amount_atomic);
  const [cap, setCap] = useState(String(sample.max_output_tokens));
  const [session, setSession] = useState<Session | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [result, setResult] = useState<Delivered | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [time, setTime] = useState(nowSeconds);
  const promptBytes = model.quoteLimits?.max_prompt_bytes ?? model.promptBytes;
  const maxOutput = model.quoteLimits?.max_output_tokens ?? MAX_COMPLETION_TOKENS;
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!quote) return;
    const timer = setInterval(() => setTime(nowSeconds()), 1000);
    return () => clearInterval(timer);
  }, [quote]);

  async function operation(work: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const timer = setTimeout(() => controller.abort("timeout"), 12000);
    setBusy(true);
    setNotice("");
    try {
      await work(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted || controller.signal.reason === "timeout") {
        setNotice(controller.signal.aborted ? "Request timed out. You can retry the same order."
          : error instanceof Error ? error.message : "The request failed.");
      }
    } finally {
      clearTimeout(timer);
      if (active.current === controller) {
        active.current = null;
        if (!controller.signal.aborted || controller.signal.reason === "timeout") setBusy(false);
      }
    }
  }

  function fetchOrder(current: Session, path: string, signal: AbortSignal, body?: Order) {
    const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${current.bearer}` };
    if (body) headers["Content-Type"] = "application/json";
    return fetch(path, { method: body ? "POST" : "GET", headers, signal, mode: "same-origin", redirect: "error",
      credentials: "omit", cache: "no-store", body: body && JSON.stringify(body) });
  }

  async function inquire(event: FormEvent) {
    event.preventDefault();
    if (!model.quote) return;
    await operation(async signal => {
      const current = session ?? createSession(model, prompt, budget, Number(cap));
      setSession(current);
      const response = await fetchOrder(current, "/api/quotes", signal, current.order);
      if (response.status !== 200) throw new Error(apiFailure(response.status));
      const next = quoteFrom(await boundedJson(response), current.order);
      if (quote && (next.amount !== quote.amount || next.deadline !== quote.deadline || next.state !== quote.state)) {
        throw new Error("The original quote terms changed on replay. The new response was discarded.");
      }
      if (!signal.aborted) {
        setTime(nowSeconds());
        setQuote(next);
      }
    });
  }

  function checkResult() {
    if (!session || !model.contextTokens) return;
    void operation(async signal => {
      const response = await fetchOrder(session, resultPath(session.order.order_id), signal);
      if (response.status === 404) throw new Error("No delivered result is available for this session.");
      if (response.status !== 200) throw new Error(apiFailure(response.status));
      const next = await deliveredFrom(await boundedJson(response, maxResultBytes), session, model.contextTokens!);
      if (!signal.aborted) setResult(next);
    });
  }

  if (!model.quote || !model.alias || !promptBytes || !model.contextTokens) {
    return <p className="inference-help">The current catalog has no public quote form for this model. Use the local command
      with a configured model, or read the <a href="/contracts/order-v1.md#text-inference-quotes">v2 quote guide</a>.</p>;
  }

  const expired = quote && time >= quote.deadline;
  const observed = quote && (quote.capacity !== "available" || (quote.validUntil ?? 0) > time)
    ? quote.capacity : "unavailable";
  return <section className="inference-quote" aria-label="NograOS quote session">
    <h3>Request a v2 quote</h3>
    <p>Send a prompt to NograOS intake for a price and capacity check. Use sample text for the pilot.
      The quote keeps its original price and deadline as you retry.</p>
    {model.quoteLimits && <>
      <p className="inference-help">Public quote limit of {promptBytes} UTF-8 bytes and {maxOutput} output tokens. Processing is estimated at {model.quoteLimits.estimated_seconds} seconds.</p>
      <WorkerObservation alias={model.alias} />
    </>}
    <form onSubmit={inquire}>
      <label>Prompt
        <textarea value={prompt} onChange={event => setPrompt(event.target.value)} maxLength={promptBytes}
          required readOnly={session !== null} rows={3} />
      </label>
      <div className="inference-quote-limits">
        <label>Price ceiling (tinybar)
          <input value={budget} onChange={event => setBudget(event.target.value)} inputMode="numeric"
            pattern="[1-9][0-9]{0,18}" maxLength={19} required readOnly={session !== null} />
        </label>
        <label>Maximum output tokens
          <input type="number" value={cap} onChange={event => setCap(event.target.value)} min={1}
            max={maxOutput} required readOnly={session !== null} />
        </label>
      </div>
      <div className="inference-actions">
        <button type="submit" className="inference-primary" disabled={busy || Boolean(expired)}>
          {session ? "Refresh price and capacity" : "Get price and capacity"}
        </button>
        {session && <button type="button" disabled={busy} onClick={() => {
          setSession(null); setQuote(null); setResult(null); setNotice("");
        }}>New quote</button>}
        <a href={contractPath(model.quote.sample_order)}>Sample request JSON</a>
        <a href={contractPath(model.quote.instructions)}>Quote API guide</a>
      </div>
    </form>
    {notice && <p role="status">{notice}</p>}
    {quote && <div className="inference-quote-report" aria-live="polite">
      <strong>{quote.state === "rejected" ? "Price request declined"
        : expired ? "Quote expired" : capacityLabel[observed]}</strong>
      <p>{quote.amount} tinybar · {stamp(quote.deadline)}</p>
      {!expired && observed === "available" && quote.validUntil &&
        <p>Worker observed until {stamp(quote.validUntil)}. The observation does not hold a slot.</p>}
      {quote.state === "quoted" && <button type="button" disabled={busy} onClick={checkResult}>Check private result</button>}
      {result && <div>
        <p>{result.input} input + {result.output} output = {result.total} tokens</p>
        <pre dir="auto">{result.text}</pre>
      </div>}
    </div>}
    <p className="inference-help">The browser keeps this order’s bearer in memory. Use the buyer CLI in the API guide for a
      saved session. Public v2 checkout stays disabled.</p>
  </section>;
}

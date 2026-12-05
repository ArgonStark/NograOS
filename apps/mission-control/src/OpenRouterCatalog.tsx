import { useEffect, useId, useRef, useState } from "react";
import { boundedJson } from "./inferenceMarketData";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const BUYER_GUIDE_URL = "?view=market&catalog=buyers";
const PAGE_SIZE = 8;
const TIMEOUT_MS = 15000;
const MAX_ROWS = 5000;
const MAX_NAME = 200;
const ID_PATTERN = /^[A-Za-z0-9~][A-Za-z0-9._:/~+-]{0,199}$/;
const DECIMAL = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

type OpenRouterModel = {
  id: string;
  name: string;
  contextLength: number | null;
  prompt: string;
  completion: string;
};

class CatalogError extends Error {}

// OpenRouter quotes USD per token as decimal strings. Shift the decimal point without rounding.
function pricePerMillion(value: unknown): string | undefined {
  if (value === "-1") return "No fixed rate";
  if (typeof value !== "string" || value.length > 40) return;
  const match = DECIMAL.exec(value);
  if (!match) return;
  const exponent = Number(match[3] ?? 0);
  if (Math.abs(exponent) > 40) return;
  const integer = match[1];
  const digits = integer + (match[2] ?? "");
  const point = integer.length + exponent + 6;
  const dollars = (point > 0 ? digits.slice(0, point).padEnd(point, "0") : "0").replace(/^0+(?=\d)/, "");
  const fraction = (point < 0 ? "0".repeat(-point) + digits : digits.slice(point)).replace(/0+$/, "").padEnd(2, "0");
  return `$${dollars}.${fraction} / 1M tokens`;
}

function readContext(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function parseModels(payload: unknown): { models: OpenRouterModel[]; rejected: number } {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { data?: unknown }).data)) {
    throw new CatalogError("OpenRouter returned an unexpected catalog format.");
  }
  const rows = (payload as { data: unknown[] }).data;
  const seen = new Set<string>();
  const models: OpenRouterModel[] = [];
  let rejected = Math.max(0, rows.length - MAX_ROWS);
  for (const row of rows.slice(0, MAX_ROWS)) {
    if (!row || typeof row !== "object") { rejected++; continue; }
    const item = row as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const pricing = item.pricing && typeof item.pricing === "object" ? item.pricing as Record<string, unknown> : null;
    const prompt = pricePerMillion(pricing?.prompt);
    const completion = pricePerMillion(pricing?.completion);
    const contextLength = readContext(item.context_length);
    if (!ID_PATTERN.test(id) || !name || name.length > MAX_NAME || prompt === undefined || completion === undefined
      || contextLength === undefined || seen.has(id)) { rejected++; continue; }
    seen.add(id);
    models.push({ id, name, contextLength, prompt, completion });
  }
  return { models, rejected };
}

const count = new Intl.NumberFormat("en-US");

type LoadState = "idle" | "loading" | "ready" | "error";

export function OpenRouterCatalog() {
  const uid = useId();
  const headingId = `${uid}-heading`;
  const searchId = `${uid}-search`;
  const [state, setState] = useState<LoadState>("idle");
  const [models, setModels] = useState<OpenRouterModel[]>([]);
  const [rejected, setRejected] = useState(0);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => { controllerRef.current?.abort(); controllerRef.current = null; }, []);

  async function load() {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TIMEOUT_MS);
    setState("loading");
    setError("");
    try {
      const response = await fetch(OPENROUTER_MODELS_URL, {
        method: "GET", signal: controller.signal, mode: "cors", credentials: "omit",
        redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
      });
      if (!response.ok) throw new CatalogError(`OpenRouter responded with HTTP ${response.status}.`);
      const result = parseModels(await boundedJson(response, 4 * 1024 * 1024));
      if (controller.signal.aborted) throw new CatalogError("aborted");
      setModels(result.models);
      setRejected(result.rejected);
      setPage(0);
      setState("ready");
    } catch (cause) {
      if (controllerRef.current !== controller) return;
      if (controller.signal.aborted && !timedOut) return;
      setError(timedOut ? "OpenRouter did not respond in time."
        : cause instanceof CatalogError ? cause.message : "Could not reach OpenRouter.");
      setState("error");
    } finally {
      clearTimeout(timer);
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }

  const query = search.trim().toLowerCase();
  const matching = query ? models.filter(m => `${m.name} ${m.id}`.toLowerCase().includes(query)) : models;
  const pageCount = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const current = Math.min(page, pageCount - 1);
  const first = current * PAGE_SIZE;
  const visible = matching.slice(first, first + PAGE_SIZE);

  return <section className="inference-list openrouter-catalog" aria-labelledby={headingId}>
    <header className="inference-list-header">
      <h2 id={headingId}>OpenRouter models</h2>
      {state === "ready" && <div className="inference-actions"><span role="status">{count.format(matching.length)} {matching.length === 1 ? "model" : "models"}</span>
        <button type="button" onClick={() => void load()}>Refresh prices</button></div>}
    </header>
    <p className="inference-help">
      Browse OpenRouter’s published input and output token prices in USD. Additional modalities and tools may carry separate fees.
      {" "}<a href={OPENROUTER_MODELS_URL}>OpenRouter source catalog</a> · <a href={BUYER_GUIDE_URL}>Check hosted NograOS offers in the buyer guide</a>
    </p>

    {state === "idle" && <div className="inference-actions">
      <button type="button" onClick={() => void load()}>Browse OpenRouter models</button>
    </div>}

    {state === "loading" && <p className="inference-catalog-note" role="status" aria-live="polite">Loading OpenRouter models…</p>}

    {state === "error" && <div className="inference-catalog-note" role="alert">
      {error} <button type="button" onClick={() => void load()}>Retry</button>
    </div>}

    {state === "ready" && <>
      <div className="inference-filters">
        <label className="inference-search" htmlFor={searchId}>Search OpenRouter models
          <input id={searchId} type="search" value={search} placeholder="Name or model ID"
            onChange={event => { setSearch(event.target.value); setPage(0); }} />
        </label>
      </div>
      {rejected > 0 && <p className="inference-help">{count.format(rejected)} additional {rejected === 1 ? "entry could" : "entries could"} not be displayed.</p>}
      {visible.length === 0 ? <div className="inference-empty">
        <p>No OpenRouter models match your search.</p>
        {query && <button type="button" onClick={() => { setSearch(""); setPage(0); }}>Clear search</button>}
      </div> : <ul aria-label={`OpenRouter models, page ${current + 1} of ${pageCount}`}>
        {visible.map(model => {
          const titleId = `${uid}-model-${model.id}`;
          return <li key={model.id}>
            <article className="inference-model-detail" aria-labelledby={titleId}>
              <h3 id={titleId}>{model.name}</h3>
              <code className="inference-id">{model.id}</code>
              <dl className="inference-model-facts">
                <div><dt>Context window</dt><dd>{model.contextLength === null ? "Unlisted" : `${count.format(model.contextLength)} tokens`}</dd></div>
                <div><dt>Upstream input price</dt><dd>{model.prompt}</dd></div>
                <div><dt>Upstream output price</dt><dd>{model.completion}</dd></div>
              </dl>
            </article>
          </li>;
        })}
      </ul>}
      {matching.length > PAGE_SIZE && <nav className="inference-page" aria-label="OpenRouter model pages">
        <button type="button" onClick={() => setPage(current - 1)} disabled={current === 0}>Previous</button>
        <span>{first + 1}–{Math.min(first + PAGE_SIZE, matching.length)} of {matching.length}</span>
        <button type="button" onClick={() => setPage(current + 1)} disabled={current >= pageCount - 1}>Next</button>
      </nav>}
    </>}
  </section>;
}

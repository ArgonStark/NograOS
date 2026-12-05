import { useEffect, useId, useRef, useState } from "react";
import { CATALOG, readServices } from "./marketCatalog";
import { boundedJson, describeLocal, EXTERNAL_LISTINGS, LOCAL_BENCHMARK,
  RHIZO_SOURCE, type LocalListing, type MarketListing } from "./inferenceMarketData";
import { OpenRouterCatalog } from "./OpenRouterCatalog";
import { InferenceQuote } from "./InferenceQuote";
import "./inferenceMarket.css";

const pageSize = 8;
const types = { chat: "Text & chat", image: "Image generation", speech: "Speech" } as const;
const number = new Intl.NumberFormat("en-US");
const formatLimit = (value: number | null) => value === null ? "—" : number.format(value);
const typeLabel = (kind: string) => types[kind as keyof typeof types] ?? kind;

function priceLabel(item: MarketListing) {
  if (item.provider === "NograOS") return item.quoteLimits ? `${number.format(BigInt(item.quoteLimits.quote_amount_atomic))} tinybar` : item.quote ? "Dynamic quote · HBAR" : "Local execution";
  return item.price?.usd ? `$${item.price.usd} / ${item.price.unit}` : "Rate unlisted";
}

function supplyLabel(item: MarketListing) {
  if (item.provider === "Rhizo") return "Advertised";
  return item.quote ? "Quote pilot" : "Local runtime";
}

function ListingDetail({ item, active }: { item: MarketListing; active: boolean }) {
  const heading = useId();
  return <section className="inference-model-detail" aria-labelledby={heading}>
    <span className={`inference-availability ${item.provider === "NograOS" ? "inference-native" : ""}`}>
      {supplyLabel(item)}
    </span>
    <h2 id={heading}>{item.name}</h2>
    <code className="inference-id">{item.id}</code>
    <dl className="inference-model-facts">
      <div><dt>Provider</dt><dd>{item.provider}</dd></div>
      <div><dt>Workload</dt><dd>{typeLabel(item.kind)}</dd></div>
      <div><dt>Context window</dt><dd>{item.contextTokens === null ? "Unlisted" : `${formatLimit(item.contextTokens)} tokens`}</dd></div>
      <div><dt>Maximum output</dt><dd>{item.completionTokens === null ? "Unlisted" : `${formatLimit(item.completionTokens)} tokens`}</dd></div>
      <div><dt>Pricing</dt><dd>{priceLabel(item)}</dd></div>
    </dl>
    {item.provider === "NograOS" ? <>
      {item.id === LOCAL_BENCHMARK.modelId && <section className="inference-benchmark" aria-label="Measured local run">
        <h3>Measured local run</h3>
        <div><strong>{LOCAL_BENCHMARK.elapsedMs} ms</strong><span>Local inference time</span></div>
        <div><strong>{LOCAL_BENCHMARK.promptTokens} in · {LOCAL_BENCHMARK.completionTokens} out</strong>
          <span>{LOCAL_BENCHMARK.totalTokens} total tokens</span></div>
        <p>Single execution on the pinned local profile · {LOCAL_BENCHMARK.date}. Current worker availability
          comes from a fresh quote.</p>
        <a href="https://github.com/ArgonStark/NograOS/blob/cdc320de69c65f1ed6314ee5cabdecd39a257237/workers/local/benchmarks/text-inference-acer.json">Benchmark evidence</a>
      </section>}
      {item.command && <details className="inference-contract">
        <summary>Local runner and contract</summary>
        <p>Run locally on a device with the pinned llama.cpp profile. The command returns text, usage, elapsed milliseconds and hashes.</p>
        <pre dir="ltr">{item.command}</pre>
        <div className="inference-actions">
          {item.sample && <a href={item.sample}>Local input example</a>}
          <a href="/contracts/text-inference-result-v2.schema.json">v2 result schema</a>
        </div>
      </details>}
      <InferenceQuote model={item} showWorker={active} />
    </> : <>
      <dl className="inference-model-facts">
        {item.input.length > 0 && <div><dt>Input</dt><dd>{item.input.join(", ")}</dd></div>}
        {item.output.length > 0 && <div><dt>Output</dt><dd>{item.output.join(", ")}</dd></div>}
        {item.inputChars !== null && <div><dt>Input cap</dt><dd>{formatLimit(item.inputChars)} characters</dd></div>}
        {item.price && "size" in item.price && item.price.size && <div><dt>Listed image size</dt><dd>{item.price.size}</dd></div>}
        <div><dt>Advertised networks</dt><dd>{item.networks.join(", ") || "Unlisted"}</dd></div>
        <div><dt>Advertised assets</dt><dd>{item.assets.join(", ") || "Unlisted"}</dd></div>
      </dl>
      <p className="inference-help">Provider-supplied catalog snapshot. Live availability, measured latency,
        exact HBAR amount and downstream terms are unverified. Rhizo execution from NograOS is disabled.</p>
      <div className="inference-actions">
        <a href={RHIZO_SOURCE.modelGuide} rel="noreferrer">Rhizo model guide</a>
        <a href={RHIZO_SOURCE.quickstart} rel="noreferrer">Provider pricing and x402</a>
      </div>
    </>}
  </section>;
}

export function InferenceMarket() {
  const [local, setLocal] = useState<LocalListing | null>(null);
  const [catalogState, setCatalogState] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const [search, setSearch] = useState("");
  const [provider, setProvider] = useState("");
  const [kind, setKind] = useState("");
  const [context, setContext] = useState(0);
  const [selected, setSelected] = useState("nogra-local");
  const [page, setPage] = useState(0);
  const detail = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      setCatalogState("error");
    }, 10000);
    async function load() {
      try {
        const response = await fetch(CATALOG, { signal: controller.signal, mode: "same-origin", redirect: "error",
          credentials: "omit", cache: "no-store" });
        const service = readServices(await boundedJson(response)).find(item => item.id === "text-inference");
        if (!controller.signal.aborted) {
          setLocal(service ? describeLocal(service) : null);
          setCatalogState(service ? "ready" : "missing");
        }
      } catch {
        if (!controller.signal.aborted) setCatalogState("error");
      } finally {
        clearTimeout(timer);
      }
    }
    void load();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [attempt]);

  const listings = local ? [local, ...EXTERNAL_LISTINGS] : EXTERNAL_LISTINGS;
  const query = search.trim().toLowerCase();
  const matching = listings.filter(item => (!provider || provider === item.provider)
    && (!kind || kind === item.kind) && (!context || (item.contextTokens ?? 0) >= context)
    && (!query || `${item.name} ${item.id} ${item.provider}`.toLowerCase().includes(query)));
  const first = page * pageSize;
  const visible = matching.slice(first, first + pageSize);
  const active = visible.find(item => item.key === selected) ?? visible[0];

  function reset() {
    setPage(0);
    setSearch("");
    setProvider("");
    setKind("");
    setContext(0);
  }

  function selectListing(key: string) {
    setSelected(key);
    requestAnimationFrame(() => detail.current?.focus());
  }

  return <main className="inference-market">
    <div className="inference-market-width">
      <a className="inference-back" href="?view=market">← Service market</a>
      <header className="inference-hero">
        <div>
          <h1>Inference Market</h1>
          <p>Browse live OpenRouter pricing, the NograOS local worker and third-party Rhizo listings.</p>
        </div>
        <dl className="inference-hero-facts">
          <div><dt>NograOS runtime</dt><dd>{local?.quote ? "Public quote pilot"
            : local ? "Local execution" : "Catalog unconfirmed"}</dd></div>
          <div><dt>Local Qwen purchase</dt><dd>Disabled</dd></div>
          <div><dt>Rhizo snapshot</dt><dd>{EXTERNAL_LISTINGS.length} advertised</dd></div>
        </dl>
      </header>
      <OpenRouterCatalog />
      <h2 className="inference-local-heading">NograOS worker and Rhizo snapshot</h2>
      {catalogState === "loading" && <p className="inference-catalog-note" role="status">Reading the NograOS catalog…</p>}
      {catalogState === "missing" && <p className="inference-catalog-note" role="status">The NograOS catalog has no inference entry.</p>}
      {catalogState === "error" && <div className="inference-catalog-note" role="status">
        NograOS catalog unavailable. <button type="button" onClick={() => {
          setLocal(null); setCatalogState("loading"); setAttempt(value => value + 1);
        }}>Retry catalog</button>
      </div>}
      <section className="inference-filters" aria-label="Filter models">
        <label className="inference-search">Find a model
          <input type="search" value={search} onChange={event => { setSearch(event.target.value); setPage(0); }}
            placeholder="Search name or model ID" />
        </label>
        <label>Provider
          <select value={provider} onChange={event => { setProvider(event.target.value); setPage(0); }}>
            <option value="">All providers</option><option>NograOS</option><option>Rhizo</option>
          </select>
        </label>
        <label>Workload
          <select value={kind} onChange={event => { setKind(event.target.value); setPage(0); }}>
            <option value="">All workloads</option>
            {Object.entries(types).map(([value, name]) => <option value={value} key={value}>{name}</option>)}
          </select>
        </label>
        <label>Minimum context
          <select value={context} onChange={event => { setContext(Number(event.target.value)); setPage(0); }}>
            <option value={0}>Any context</option>
            <option value={4096}>4K tokens</option>
            <option value={32768}>32K tokens</option>
            <option value={131072}>128K tokens</option>
          </select>
        </label>
      </section>
      <div className="inference-layout">
        <section className="inference-list" aria-labelledby="inference-results-heading">
          <header className="inference-list-header">
            <h2 id="inference-results-heading">Models</h2>
            <span role="status">{matching.length} {matching.length === 1 ? "match" : "matches"}</span>
          </header>
          {visible.length === 0 ? <div className="inference-empty">
            <p>No models match your filters.</p>
            <button type="button" onClick={reset}>Reset filters</button>
          </div> : <ul>
            {visible.map(item => <li key={item.key}>
              <button type="button" className="inference-listing" aria-pressed={active?.key === item.key}
                onClick={() => selectListing(item.key)}>
                <span className="inference-listing-name">
                  <strong>{item.name}</strong><small>{item.provider} · {typeLabel(item.kind)}</small>
                </span>
                <span className="inference-listing-measures">
                  <span>{item.contextTokens ? formatLimit(item.contextTokens) + " ctx" : "—"}</span>
                  <span>{priceLabel(item)}</span>
                </span>
              </button>
            </li>)}
          </ul>}
          {matching.length > pageSize && <nav className="inference-page" aria-label="Model pages">
            <button type="button" onClick={() => setPage(current => current - 1)} disabled={page === 0}>Previous</button>
            <span>{first + 1}–{Math.min(first + pageSize, matching.length)} of {matching.length}</span>
            <button type="button" onClick={() => setPage(current => current + 1)} disabled={first + pageSize >= matching.length}>Next</button>
          </nav>}
        </section>
        <div ref={detail} className="inference-detail-target" tabIndex={-1} aria-label="Selected model details">
          {local && <div hidden={active?.key !== local.key}>
            <ListingDetail item={local} active={active?.key === local.key} />
          </div>}
          {active?.provider === "Rhizo" && <ListingDetail key={active.key} item={active} active />}
        </div>
      </div>
      <footer className="inference-source">
        Third-party Rhizo advertisements observed {RHIZO_SOURCE.observedAt.slice(0, 10)} at {RHIZO_SOURCE.observedAt.slice(11, 16)} UTC.
        {" "}<a href={RHIZO_SOURCE.url} rel="noreferrer">Source catalog JSON</a>
      </footer>
    </div>
  </main>;
}

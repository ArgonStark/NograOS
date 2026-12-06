import { useEffect, useId, useRef, useState } from "react";
import { CATALOG, readServices } from "./marketCatalog";
import { boundedJson, describeLocal, EXTERNAL_LISTINGS, LOCAL_BENCHMARK,
  RHIZO_SOURCE, type LocalListing, type MarketListing } from "./inferenceMarketData";
import { HostedCheckout } from "./HostedCheckout";
import { hostedOfferPath, readOffers, type Offer } from "./hostedCheckoutData";
import { hbar } from "./MarketNetwork";
import { HOSTED_CATALOG, readHostedModels, supplierRate, type HostedListing } from "./hostedModelCatalog";
import { InferenceQuote } from "./InferenceQuote";
import "./inferenceMarket.css";

const pageSize = 8;
const discoverCommand = "curl -fsS https://nograos.com" + hostedOfferPath;
const types = { chat: "Text & chat", image: "Image generation", speech: "Speech", video: "Video" } as const;
const number = new Intl.NumberFormat("en-US");
const formatLimit = (value: number | null) => value === null ? "—" : number.format(value);
const typeLabel = (kind: string) => types[kind as keyof typeof types] ?? kind;

type CatalogListing = MarketListing | HostedListing;
function priceLabel(item: CatalogListing, offer?: Offer, admitted = false) {
  if ("hosted" in item) return offer ? `${hbar(offer.amount)} · Available` : admitted ? "Temporarily unavailable" : "Planned";
  if (item.provider === "NograOS") return item.quoteLimits ? `${number.format(BigInt(item.quoteLimits.quote_amount_atomic))} tinybar` : item.quote ? "Dynamic quote · HBAR" : "Local execution";
  return item.price?.usd ? `$${item.price.usd} / ${item.price.unit}` : "Rate unlisted";
}

function supplyLabel(item: MarketListing) {
  if (item.provider === "Rhizo") return "Advertised";
  return item.quote ? "Quote pilot" : "Local runtime";
}

function ListingDetail({ item, active, offer, admitted }: { item: CatalogListing; active: boolean; offer?: Offer; admitted?: boolean }) {
  const heading = useId();
  if ("hosted" in item) return <section className="inference-model-detail" aria-labelledby={heading}>
    <span className="inference-availability">{offer ? "Available hosted service" : admitted ? "Hosted service temporarily unavailable" : "Planned hosted service"}</span>
    <h2 id={heading}>{item.name}</h2><code className="inference-id">{item.id}</code>
    <dl className="inference-model-facts">
      <div><dt>Merchant</dt><dd>NograOS</dd></div><div><dt>Workload</dt><dd>{typeLabel(item.kind)}</dd></div>
      <div><dt>Context window</dt><dd>{item.contextTokens === null ? "Unlisted" : `${formatLimit(item.contextTokens)} tokens`}</dd></div>
      <div><dt>NograOS HBAR quote</dt><dd>{offer ? hbar(offer.amount) : "Unavailable"}</dd></div>
      <div><dt>Supplier input estimate</dt><dd>{supplierRate(item.inputPrice)}</dd></div>
      <div><dt>Supplier output estimate</dt><dd>{supplierRate(item.outputPrice)}</dd></div>
    </dl>
    <p className="inference-help">Supplier token rates observed {new Date(item.observedAt).toISOString().slice(0, 16).replace("T", " ")} UTC. Tools and media may carry additional fees.</p>
    {offer ? <a href="#hosted-checkout">Review hosted checkout</a> : <p className="inference-help">NograOS has no active checkout for this model.</p>}
  </section>;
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
        <p>Acer execution on the pinned local profile · {LOCAL_BENCHMARK.date}. Current worker availability
          comes from a fresh quote.</p>
        <a href="https://github.com/ArgonStark/NograOS/blob/cdc320de69c65f1ed6314ee5cabdecd39a257237/workers/local/benchmarks/text-inference-acer.json">Benchmark evidence</a>
      </section>}
      {item.id === LOCAL_BENCHMARK.modelId && <section className="inference-contract" aria-label="Leader local execution">
        <h3>Leader · Local Qwen</h3><p>Leader ran the 4,096-token profile with 3,840 prompt tokens and 256 reserved for output. The public quote reports current worker capacity separately.</p>
        <a href="https://github.com/ArgonStark/NograOS/pull/133">Leader validation</a>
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
  const [availableOnly,setAvailableOnly] = useState(false);
  const [admission, setAdmission] = useState<ReturnType<typeof readOffers>>();
  const [offerAttempt, setOfferAttempt] = useState(0);
  const [copyStatus, setCopyStatus] = useState("");
  async function copyDiscovery() {
    try {
      await navigator.clipboard.writeText(discoverCommand);
      setCopyStatus("Command copied.");
    } catch {
      setCopyStatus("Select and copy the command above.");
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    let next: number;
    async function read() {
      let refreshIn = 30000;
      try {
        const response = await fetch(hostedOfferPath, { mode: "same-origin", redirect: "error", credentials: "omit", cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) });
        const verified = readOffers(await boundedJson(response, 512 * 1024));
        if (!controller.signal.aborted) { setAdmission(verified); }
        for (const o of verified.offers) refreshIn = Math.min(refreshIn, Math.max(1000, o.until * 1000 - Date.now()));
      } catch { if (!controller.signal.aborted) { setAdmission(undefined); } }
      if (!controller.signal.aborted) next = window.setTimeout(() => { setAdmission(undefined); void read(); }, refreshIn);
    }
    void read(); return () => { controller.abort(); window.clearTimeout(next); };
  }, [offerAttempt]);
  const [hosted, setHosted] = useState<HostedListing[]>([]);
  const [hostedFailed, setHostedFailed] = useState(false);
  const [hostedAttempt, setHostedAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const response = await fetch(HOSTED_CATALOG, { mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-cache",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
        const models = readHostedModels(await boundedJson(response, 2 * 1024 * 1024));
        if (!controller.signal.aborted) { setHosted(models); setHostedFailed(false); }
      } catch { if (!controller.signal.aborted) setHostedFailed(true); }
    }
    void read(); return () => controller.abort();
  }, [hostedAttempt]);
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

  const byModel = new Map((admission?.offers ?? []).filter(o => o.until * 1000 > Date.now()).map(o => [o.model, o]));
  const availableCount = hosted.filter(model => byModel.has(model.id)).length;
  const ordered = [...hosted].sort((a,b) => Number(byModel.has(b.id)) - Number(byModel.has(a.id)));
  const listings: CatalogListing[] = [...(local ? [local] : []), ...ordered, ...EXTERNAL_LISTINGS];
  const query = search.trim().toLowerCase();
  const matching = listings.filter(item => (!availableOnly || ("hosted" in item && byModel.has(item.id))) && (!provider || provider === item.provider)
    && (!kind || kind === item.kind) && (!context || (item.contextTokens ?? 0) >= context)
    && (!query || `${item.name} ${item.id} ${item.provider}`.toLowerCase().includes(query)));
  const first = page * pageSize;
  const visible = matching.slice(first, first + pageSize);
  const active = visible.find(item => item.key === selected) ?? visible[0];

  function reset() {
    setAvailableOnly(false);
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
      <nav className="inference-actions inference-top-links" aria-label="Market navigation">
        <a href="?view=market">← Service market</a>
        <a href="#agent-api">Agent API</a>
      </nav>
      <header className="inference-hero">
        <div>
          <h1>Inference Market</h1>
          <p>Find NograOS inference services, compare hosted model estimates and request local worker quotes.</p>
        </div>
        <dl className="inference-hero-facts">
          <div><dt>NograOS runtime</dt><dd>{local?.quote ? "Public quote pilot"
            : local ? "Local execution" : "Catalog unconfirmed"}</dd></div>
          <div><dt>Local Qwen purchase</dt><dd>Disabled</dd></div>
          <div><dt>NograOS hosted models</dt><dd>{hosted.length || "Checking catalog"}</dd></div>
        </dl>
      </header>
      <section id="agent-api" className="inference-contract inference-agent-api" aria-labelledby="agent-api-title">
        <div>
          <h2 id="agent-api-title">Agent API</h2>
          <p>Discover available models and Mainnet HBAR prices for free. Before paying, check the invoice amount and your wallet’s network fee.</p>
          <div className="inference-actions">
            <a href="/market/inference-openapi.json">OpenAPI specification</a>
            <a href="/market/inference-api.md">Buyer guide</a>
          </div>
        </div>
        <div>
          <pre dir="ltr"><code>{discoverCommand}</code></pre>
          <div className="inference-actions"><button type="button" onClick={copyDiscovery}>Copy discovery command</button>
            <span role="status">{copyStatus}</span></div>
          <p className="inference-help">Keep the order ID and private bearer. Claim the original transaction and recover the result with the same bearer.</p>
        </div>
      </section>
      <div className="inference-actions hosted-offer-check"><span>{admission ? `${availableCount} hosted model${availableCount === 1 ? "" : "s"} accepting Mainnet orders` : "Hosted Mainnet availability unconfirmed"}</span>
        <button type="button" aria-pressed={availableOnly} onClick={() => { reset(); setAvailableOnly(!availableOnly); }}>{availableOnly ? "Show all models" : "Show available hosted models"}</button>
        <button type="button" onClick={() => setOfferAttempt(value => value + 1)}>Refresh hosted offers</button></div>
      {hostedFailed && <p className="inference-catalog-note" role="status">Hosted model catalog unavailable. <button type="button" onClick={() => setHostedAttempt(n => n + 1)}>Retry hosted models</button></p>}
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
                  <span>{priceLabel(item, "hosted" in item ? byModel.get(item.id) : undefined, admission?.admitted.has(item.id))}</span>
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
          {active && (active.provider === "Rhizo" || "hosted" in active) && <ListingDetail key={active.key} item={active} active admitted={admission?.admitted.has(active.id)} offer={"hosted" in active ? byModel.get(active.id) : undefined} />}
        </div>
      </div>
      <HostedCheckout offer={active && "hosted" in active ? byModel.get(active.id) : undefined} />
      <footer className="inference-source">
        <span>{EXTERNAL_LISTINGS.length} advertised</span> · Third-party Rhizo listings observed {RHIZO_SOURCE.observedAt.slice(0, 10)} at {RHIZO_SOURCE.observedAt.slice(11, 16)} UTC.
        {" "}<a href={RHIZO_SOURCE.url} rel="noreferrer">Source catalog JSON</a>
      </footer>
    </div>
  </main>;
}

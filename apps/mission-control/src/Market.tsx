import { useEffect, useRef, useState } from "react";
import { CATALOG, cliExample, contractPath, publicInferenceQuote, readServices, type Service } from "./marketCatalog";
import { NetworkSellers, TestnetMarket } from "./MarketNetwork";
import { MarketBuyerGuide } from "./MarketBuyerGuide";
import "./market.css";

type Category = "Documents" | "Data" | "Inference" | "Other";
type ListingType = "All" | "Agents" | "Tools" | "Services";
type MarketLane = "mainnet" | "testnet" | "sellers" | "buyers";
const marketLanes: [MarketLane, string][] = [["mainnet", "Mainnet & local"], ["testnet", "Testnet"], ["sellers", "Network sellers"], ["buyers", "Sales & buyer guide"]];
const initialLane = (): MarketLane => {
  const lane = new URLSearchParams(location.search).get("catalog");
  return lane === "testnet" || lane === "sellers" || lane === "buyers" ? lane : "mainnet";
};
const listingTypes: ListingType[] = ["All", "Agents", "Tools", "Services"];

function listingType(service: Service): Exclude<ListingType, "All"> {
  if (service.id === "evidence-extraction") return "Agents";
  if (service.id === "csv-to-records") return "Tools";
  return "Services";
}
const categories = new Map<string, Category>([
  ["evidence-extraction", "Documents"],
  ["csv-to-records", "Data"],
  ["text-inference", "Inference"],
]);

const glyphs = {
  Featured: "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z",
  Search: "m21 21-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z",
  Documents: "M5 3h10l4 4v14H5zM14 3v5h5M8 12h8m-8 4h6",
  Data: "M3 5h18v14H3zM3 10h18M10 5v14m6-9v9",
  Inference: "M3 4h18v13H9l-5 4v-4H3zM7 9h10m-10 4h6",
  Other: "m12 3 9 5-9 5-9-5zm-9 5v8l9 5 9-5V8m-9 5v8",
};

function categoryOf(service: Service): Category {
  return categories.get(service.id) ?? "Other";
}

function serviceTitle(service: Service) {
  const title = service.id === "csv-to-records" ? "CSV to records" : service.id.replaceAll("-", " ");
  return title[0].toUpperCase() + title.slice(1);
}

function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyphs[name]} /></svg>;
}

function ServiceCard({ service }: { service: Service }) {
  const [copy, setCopy] = useState("");
  const command = cliExample(service);
  const quote = service.public_quote;
  const inferenceQuote = publicInferenceQuote(service);
  const profile = contractPath(service.input.$ref)?.split("#")[0];
  const title = serviceTitle(service);
  const category = categoryOf(service);
  const runtime = service.status === "local-demo" ? "Local demo" : service.status === "local" ? "Local" : service.status;
  const hasQuote = Boolean(quote || inferenceQuote);
  async function copyCommand(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopy("Copied.");
    } catch {
      setCopy("Select the command and copy it manually.");
    }
  }

  return <article className="market-card" aria-labelledby={`market-service-${service.id}`}>
    <header className="market-card-heading">
      <span className={`market-service-icon market-icon-${category.toLowerCase()}`}><Glyph name={category} /></span>
      <span className={`market-status${hasQuote ? " market-status-quote" : ""}`}>{hasQuote ? "Quote only" : runtime}</span>
    </header>
    <div className="market-card-summary">
      <p className="market-category-name">{category}</p>
      <h3 id={`market-service-${service.id}`}>{title}</h3>
      <p dir="auto">{service.description}</p>
    </div>
    <dl className="market-purchase">
      <dt>Public purchase</dt><dd>{service.purchase_enabled ? "Enabled" : "Disabled"}</dd>
    </dl>
    <details className="market-service-details">
      <summary aria-label={`View details for ${title}`}>{hasQuote ? "Quote & details" : "Service details"}</summary>
      <div className="market-details-body">
        <dl className="market-facts">
          {hasQuote && <><dt>Runtime</dt><dd>{runtime}</dd></>}
          <dt>Requirements</dt>
          <dd>{service.local_requirements.map((item, index) => <span key={index} dir="auto">{item}</span>)}</dd>
          <dt>Public invocation</dt><dd>{service.public_invoke_enabled ? "Enabled" : "Disabled"}</dd>
        </dl>
        {quote && <section className="market-example" aria-label="Public price quote">
          <h4>Public price quote</h4>
          <p>Request a document extraction price in tinybar on Hedera Mainnet using an order bearer. Quoting requires no wallet. Purchases, payment signatures and public execution are disabled.</p>
          <details className="market-contract">
            <summary>How to request a quote</summary>
            <ol>
              <li>Generate a fresh order ID and a random 32-byte secret encoded as 64 lowercase hex characters. Keep the secret for this order.</li>
              <li>Submit the sample order with your ID, documents and spending ceiling as JSON. Put the secret in the <code>Authorization: Bearer</code> header.</li>
            </ol>
            <pre dir="ltr">{quote.method} {quote.url}</pre>
            <p>An approved quote records a price and deadline. An unsigned x402 challenge also requires an offered worker slot. Use the same bearer and an empty body. A 409 means capacity or a current sizing report is unavailable.</p>
            <pre dir="ltr">{quote.unsigned_challenge.method} {quote.unsigned_challenge.url_template}</pre>
            <a href={contractPath(quote.instructions.split("#")[0])}>Quote contract and curl example</a>
          </details>
        </section>}
        {inferenceQuote && <section className="market-example" aria-label="Pricing quote">
          <h4>Pricing quote</h4>
          <p>The public v2 quote gives a price in tinybar and reports worker capacity at the time of the request.</p>
          <div className="market-links">
            <a href={contractPath(inferenceQuote.sample_order)}>Sample v2 quote request (JSON)</a>
            <a href={contractPath(inferenceQuote.instructions.split("#")[0])}>Quote guide in the order contract (Markdown)</a>
          </div>
          <p>Look for the “Text-inference quotes” section in the guide.</p>
        </section>}
        <div className="market-links">
          {service.id === "csv-to-records"
            ? <span className="muted">Local sample: <code>contracts/{service.sample_input}</code></span>
            : <a href={contractPath(service.sample_input)}>{service.id === "text-inference" ? "Local sample input" : "Sample input"}</a>}
          {profile && <a href={profile}>Input and output contract</a>}
        </div>
        {!profile && <details className="market-contract">
          <summary>Input and output contract</summary>
          <pre dir="ltr">{JSON.stringify({ input: service.input, output: service.output }, null, 2)}</pre>
        </details>}
        {command && <div className="market-example">
          <h4>Run from the repository root</h4>
          <code dir="ltr">{command}</code>
          <div className="market-links">
            <button type="button" className="btn btn-quiet" onClick={() => void copyCommand(command)}>Copy command</button>
            <span role="status">{copy}</span>
          </div>
        </div>}
      </div>
    </details>
  </article>;
}

export function Market() {
  const [lane, setLane] = useState(initialLane);
  const [attempt, setAttempt] = useState(0);
  const [services, setServices] = useState<Service[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category | "All">("All");
  const [type, setType] = useState<ListingType>("All");
  const [availability, setAvailability] = useState({ quote: false, purchase: false });
  const searchInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    function searchShortcut(event: KeyboardEvent) {
      const target = event.target;
      if (event.key !== "/" || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented
        || (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select")))) return;
      if (!searchInput.current) return;
      event.preventDefault();
      searchInput.current.focus();
    }
    window.addEventListener("keydown", searchShortcut);
    return () => window.removeEventListener("keydown", searchShortcut);
  }, []);
  useEffect(() => {
    if (lane !== "mainnet" || services !== null) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(CATALOG, { signal: controller.signal, mode: "same-origin", redirect: "error" });
        if (!response.ok) throw new Error("Catalog unavailable");
        const catalog = readServices(await response.json());
        if (!controller.signal.aborted) setServices(catalog);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt, lane, services]);

  const categoryOptions = [...new Set(services?.map(categoryOf))];
  const search = query.trim().toLowerCase();
  const visible = (services ?? []).filter(service =>
    (category === "All" || categoryOf(service) === category) &&
    (type === "All" || listingType(service) === type) &&
    (!availability.quote || Boolean(service.public_quote || publicInferenceQuote(service))) &&
    (!availability.purchase || service.purchase_enabled) &&
    `${serviceTitle(service)} ${service.id} ${categoryOf(service)} ${service.description}`.toLowerCase().includes(search));

  return <div className="market-page">
    <main className="market-content">
      <div className="market-intro">
        <div>
          <h1>Marketplace</h1>
          <p>Discover agents, tools, and services for NograOS.</p>
        </div>
        <nav className="market-links" aria-label="Market resources">
          <a className="product-button" href="?view=inference">Inference Market <span aria-hidden="true">→</span></a>
          <a href="?view=mission">Mission Control</a>
          <a href="?view=identity">Agent identity</a>
          <a href="?view=wallet">Wallet</a>
          <a href={CATALOG}>Catalog JSON</a>
        </nav>
      </div>
      <div className="market-lanes" role="group" aria-label="Marketplace network">
        {marketLanes.map(([value, name]) => <button key={value} type="button" aria-pressed={lane === value}
          onClick={() => setLane(value)}>{name}</button>)}
      </div>
      {lane === "buyers" ? <MarketBuyerGuide /> : lane === "sellers" ? <NetworkSellers /> : lane === "testnet" ? <TestnetMarket /> : failed ? <section className="card error" role="alert">
        <h2>Could not load the service catalog</h2>
        <button type="button" className="btn" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>Retry</button>
      </section> : services === null ? <p role="status">Loading services…</p>
        : services.length === 0 ? <p>No services are listed.</p>
        : <>
          <label className="market-search">
            <Glyph name="Search" />
            <span>Search services</span>
            <input ref={searchInput} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search agents, tools, and services…" />
            <kbd aria-hidden="true">/</kbd>
          </label>
          <div className="market-types" role="group" aria-label="Listing type">
            {listingTypes.map(item => <button key={item} type="button" aria-pressed={type === item}
              onClick={() => { setType(item); setCategory("All"); }}>{item}</button>)}
          </div>
          <div className="market-layout">
            <aside className="market-sidebar" aria-label="Marketplace filters">
              <div className="market-categories" role="group" aria-labelledby="market-categories-heading">
                <h2 id="market-categories-heading">Categories</h2>
                {(["All", ...categoryOptions] as const).map(item => <button key={item} type="button" aria-pressed={category === item}
                  onClick={() => { setCategory(item); setType("All"); }}>
                  <Glyph name={item === "All" ? "Featured" : item} />{item === "All" ? "All services" : item}
                </button>)}
              </div>
              <fieldset className="market-filter">
                <legend>Availability</legend>
                <label><input type="checkbox" checked={availability.quote} onChange={event => {
                  setAvailability({ ...availability, quote: event.target.checked });
                }} /> Public quote</label>
                <label><input type="checkbox" checked={availability.purchase} onChange={event => {
                  setAvailability({ ...availability, purchase: event.target.checked });
                }} /> Ready to buy</label>
              </fieldset>
            </aside>
            <section aria-labelledby="market-results-heading">
              <div className="market-results-heading">
                <h2 id="market-results-heading">{type === "All" && category === "All" && !search ? "Featured services"
                  : type === "All" ? (category === "All" ? "Search results" : category) : type}</h2>
                <p role="status">{visible.length} {visible.length === 1 ? "service" : "services"}</p>
              </div>
              {visible.length ? <div className="market-grid">{visible.map(service => <ServiceCard key={service.id} service={service} />)}</div>
                : <div className="market-empty">
                  <p>No services match your filters.</p>
                  <button type="button" className="btn btn-quiet" onClick={() => {
                    setQuery("");
                    setCategory("All");
                    setType("All");
                    setAvailability({ quote: false, purchase: false });
                    searchInput.current?.focus();
                  }}>Clear filters</button>
                </div>}
            </section>
          </div>
        </>}
    </main>
  </div>;
}

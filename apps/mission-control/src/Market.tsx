import { useEffect, useState } from "react";
import { Brand } from "./components/Brand";
import { CATALOG, cliExample, contractPath, publicInferenceQuote, readServices, type Service } from "./marketCatalog";
import "./market.css";

function ServiceCard({ service }: { service: Service }) {
  const [copy, setCopy] = useState("");
  const command = cliExample(service);
  const quote = service.public_quote;
  const inferenceQuote = publicInferenceQuote(service);
  const profile = contractPath(service.input.$ref)?.split("#")[0];
  const title = service.id === "csv-to-records" ? "CSV to records" : service.id.replaceAll("-", " ");
  async function copyCommand(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopy("Copied.");
    } catch {
      setCopy("Select the command and copy it manually.");
    }
  }

  return <article className="card market-card">
    <div>
      <h2>{title[0].toUpperCase() + title.slice(1)}</h2>
      <code className="muted">{service.id}</code>
    </div>
    <p dir="auto">{service.description}</p>
    <dl className="market-facts">
      <dt>Runtime</dt>
      <dd>{service.status === "local-demo" ? "Local demo" : service.status === "local" ? "Local" : service.status}</dd>
      <dt>Requirements</dt>
      <dd>{service.local_requirements.map((item, index) => <span key={index} dir="auto">{item}</span>)}</dd>
      <dt>Public invocation</dt><dd>{service.public_invoke_enabled ? "Enabled" : "Disabled"}</dd>
      <dt>Public purchase</dt><dd>{service.purchase_enabled ? "Enabled" : "Disabled"}</dd>
    </dl>
    {quote && <section className="market-example" aria-label="Public price quote">
      <h3>Public price quote</h3>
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
      <h3>Pricing quote</h3>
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
      <h3>Run from the repository root</h3>
      <code dir="ltr">{command}</code>
      <div className="market-links">
        <button type="button" className="btn btn-quiet" onClick={() => void copyCommand(command)}>Copy command</button>
        <span role="status">{copy}</span>
      </div>
    </div>}
  </article>;
}

export function Market() {
  const [attempt, setAttempt] = useState(0);
  const [services, setServices] = useState<Service[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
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
  }, [attempt]);

  return <div className="shell">
    <header className="top">
      <Brand title="Market" />
      <div className="market-links"><a href="?view=mission">Mission Control</a><a href="?view=identity">Agent identity</a><a href="?view=wallet">Wallet</a><a href={CATALOG}>Catalog JSON</a></div>
    </header>
    <main>
      {failed ? <section className="card error" role="alert">
        <h2>Could not load the service catalog</h2>
        <button type="button" className="btn" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>Retry</button>
      </section> : services === null ? <p role="status">Loading services…</p>
        : services.length === 0 ? <p>No services are listed.</p>
        : <div className="market-grid">{services.map(service => <ServiceCard key={service.id} service={service} />)}</div>}
    </main>
  </div>;
}

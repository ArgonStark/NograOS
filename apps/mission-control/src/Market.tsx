import { useEffect, useState } from "react";
import { Brand } from "./components/Brand";
import { CATALOG, cliExample, contractPath, readServices, type Service } from "./marketCatalog";
import "./market.css";

function ServiceCard({ service }: { service: Service }) {
  const [copy, setCopy] = useState("");
  const command = cliExample(service);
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
    <div className="market-links">
      <a href={contractPath(service.sample_input)}>Sample input</a>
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

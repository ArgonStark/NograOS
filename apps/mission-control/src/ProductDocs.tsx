import { useEffect, useState } from "react";
import { bootCapture, publishedIso, usableIso, verifiedBoot } from "./releaseStatus";
import "./ProductDocs.css";

const source = "https://github.com/ArgonStark/NograOS";
const missionGuide = source + "/blob/main/os/live/README.md#private-gnome-missions";
const modelGuide = source + "/blob/main/workers/local/README.md#remember-a-local-model-for-the-installed-desktop";
const topics = [
  { id: "install", label: "Install" },
  { id: "first-mission", label: "First mission" },
  { id: "model-setup", label: "Model setup" },
  { id: "market-api", label: "Market API" },
  { id: "identity", label: "Identity" },
] as const;

function linkedTopic() {
  return topics.find(({ id }) => window.location.hash === "#" + id)?.id;
}

export default function ProductDocs() {
  const iso = usableIso(publishedIso);
  const isoFilename = iso && new URL(iso.url).pathname.split("/").pop();
  const [topic, setTopic] = useState(linkedTopic);
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => {
    const id = linkedTopic();
    if (id) {
      const section = document.getElementById(id);
      section?.focus({ preventScroll: true });
      section?.scrollIntoView?.();
    }

    const syncTopic = () => setTopic(linkedTopic());
    window.addEventListener("hashchange", syncTopic);
    return () => window.removeEventListener("hashchange", syncTopic);
  }, []);

  async function copyChecksum(checksum: string) {
    try {
      await navigator.clipboard.writeText(checksum);
      setCopyStatus("SHA-256 copied.");
    } catch {
      setCopyStatus("Select the checksum to copy it.");
    }
  }

  return (
    <main className="product-docs" aria-labelledby="docs-title">
      <div className="docs-layout">
        <aside className="docs-aside">
          <nav aria-label="Documentation topics">
            <h2>On this page</h2>
            <ul>
              {topics.map(({ id, label }) => (
                <li key={id}>
                  <a href={"#" + id} aria-current={(topic ?? "install") === id ? "location" : undefined}>{label}</a>
                </li>
              ))}
            </ul>
          </nav>
        </aside>

        <div className="docs-content">
          <header className="docs-intro">
            <h1 id="docs-title">NograOS Docs</h1>
            <p>Install the GNOME desktop, run your first supervised mission, and use the public developer interfaces.</p>
          </header>

          <section id="install" tabIndex={-1} aria-labelledby="docs-install-title">
            <h2 id="docs-install-title">Install NograOS</h2>
            <div className="docs-install-grid">
              <div>
                <p>{verifiedBoot.platform}. {verifiedBoot.summary}</p>
                {iso ? (
                  <div className="docs-download">
                    <a className="docs-primary" href={iso.url}>Download ISO <span aria-hidden="true">↓</span></a>
                    <span>{iso.version} · {iso.bytes.toLocaleString("en-US")} bytes</span>
                  </div>
                ) : <p>Public ISO download pending verification.</p>}
                <a className="docs-text-link" href={verifiedBoot.report}>{verifiedBoot.candidate} release notes and boot report <span aria-hidden="true">↗</span></a>
              </div>
              <figure className="docs-release-capture">
                <img src={bootCapture.url} alt={bootCapture.alt} width="1280" height="800" />
                <figcaption>{bootCapture.candidate} · GNOME running in a virtual machine</figcaption>
              </figure>
            </div>

            {iso && (
              <div className="docs-checksum">
                <div>
                  <h3>Verify the download</h3>
                  <button type="button" className="docs-copy" onClick={() => void copyChecksum(iso.sha256)}>Copy SHA-256</button>
                </div>
                <code>{iso.sha256}</code>
                <span role="status">{copyStatus}</span>
              </div>
            )}
            {isoFilename && (
              <>
                <p>In the download directory, run the following on Linux and compare the result with the SHA-256 above.</p>
                <pre><code>{`sha256sum '${isoFilename.replaceAll("'", "'\\''")}'`}</code></pre>
              </>
            )}
            <p>Attach the verified ISO to an amd64 virtual machine or boot it from a USB drive. Choose <strong>Live system</strong> to try the desktop without installing. Choose <strong>Debian Installer</strong> when you are ready to install and review the target disk and partition changes before confirming.</p>
          </section>

          <section id="first-mission" tabIndex={-1} aria-labelledby="docs-mission-title">
            <h2 id="docs-mission-title">Run your first mission</h2>
            <ol>
              <li>From GNOME Activities, open <strong>NograOS Start</strong>. Check the supervisor and local model, then choose <strong>Open Missions</strong>.</li>
              <li>Choose <strong>New mission</strong>. Ask for available disk space and a summary of your note. Select <strong>Disk</strong> and <strong>Document summary</strong>, attach a short UTF-8 note, then choose <strong>Create</strong> and <strong>Run / resume</strong>.</li>
              <li>Use the same mission ID in <strong>Agent graph</strong> and <strong>Timeline</strong>. A completed run records the disk measurement, the summary and its source excerpt, and zero external spend.</li>
            </ol>
            <div className="docs-links">
              <a href={missionGuide}>GNOME mission and Shell guide <span aria-hidden="true">↗</span></a>
              <a href="?view=desktop">Explore an economic mission in the browser <span aria-hidden="true">→</span></a>
            </div>
          </section>

          <section id="model-setup" tabIndex={-1} aria-labelledby="docs-model-title">
            <h2 id="docs-model-title">Set up a local model</h2>
            <p>Use the measured Qwen3.5-2B Q4_K_M weights and llama.cpp profile in the setup guide. Start the server on loopback with the <code>nogra-local</code> alias, then save the GGUF path and port in the installed desktop owner’s session.</p>
            <p>Check readiness from <strong>Model &amp; Memory → Check model</strong> or from Nogra Shell:</p>
            <pre><code>nogra-shell model-status --output-tokens 256</code></pre>
            <a className="docs-text-link" href={modelGuide}>Local model installation and readiness guide <span aria-hidden="true">↗</span></a>
          </section>

          <section id="market-api" tabIndex={-1} aria-labelledby="docs-market-title">
            <h2 id="docs-market-title">Marketplace API</h2>
            <p>The public pilot quotes evidence extraction in tinybar on Hedera Mainnet. Purchases, signed payments, and public execution are disabled.</p>
            <pre><code>curl -fsS https://nograos.com/contracts/services.json</code></pre>
            <dl className="docs-api">
              <div><dt><code>POST /api/quotes</code></dt><dd>Submit an evidence-extraction order with a per-order bearer, budget and delivery window.</dd></div>
              <div><dt><code>POST /api/orders/{"{order_id}"}/payment</code></dt><dd>Request an unsigned x402 challenge with the same bearer when worker capacity is available.</dd></div>
            </dl>
            <div className="docs-links">
              <a href="./contracts/order-v1.md#public-price-quote">Public quote contract and sample <span aria-hidden="true">↗</span></a>
              <a href="?view=market">Browse the market <span aria-hidden="true">→</span></a>
            </div>
          </section>

          <section id="identity" tabIndex={-1} aria-labelledby="docs-identity-title">
            <h2 id="docs-identity-title">Agent identity and discovery</h2>
            <p>Use the Agent identity view to read the public registration and published records of <code>nograos.eth</code> on Ethereum Mainnet. The public A2A Agent Card lists the service-directory interface and supported skill.</p>
            <div className="docs-links">
              <a href="?view=identity">Check ENS records <span aria-hidden="true">→</span></a>
              <a href="https://nograos.com/.well-known/agent-card.json">Open the A2A Agent Card <span aria-hidden="true">↗</span></a>
              <a href="https://docs.ens.domains/ensip/26/">ENS discovery records <span aria-hidden="true">↗</span></a>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}

import { useEffect, useState } from "react";
import { Brand } from "./components/Brand";
import { AGENT_CARD, NAME, PROPOSED_RECORDS, REGISTRY, readIdentity } from "./ensIdentity";
import "./market.css";

type IdentitySnapshot = Awaited<ReturnType<typeof readIdentity>>;

function compareProposal(snapshot: IdentitySnapshot | null, key: string) {
  if (!snapshot) return "No confirmed read";
  if (snapshot.status !== "Registered") return "Name " + snapshot.status.toLowerCase();
  if (!snapshot.owner || snapshot.resolver === "Unknown") return "Record unreadable";
  if (snapshot.resolver === "Unassigned") return "No resolver";
  const record = snapshot.records.find(row => row.key === key);
  if (!record || record.status === "Unknown") return "Record unreadable";
  if (record.status !== "Published") return record.status;
  return record.matchesProposal ? "Exact text match" : "Different text";
}

export default function Identity() {
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<IdentitySnapshot | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    let active = true;
    readIdentity(controller.signal).then(result => {
      if (active) { setSnapshot(result); setState("ready"); }
    }).catch(() => { if (active) setState("failed"); }).finally(() => window.clearTimeout(timeout));
    return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
  }, [attempt]);

  return <div className="shell">
    <header className="top">
      <Brand eyebrow="Ethereum mainnet · Chain ID 1" title={NAME} />
      <nav className="market-links" aria-label="Identity navigation"><a href="?view=market">Market</a><a href="?view=mission">Mission Control</a></nav>
    </header>
    <main>
      <div className="market-links identity-actions">
        <button type="button" className="btn" disabled={state === "loading"} onClick={() => {
          setState("loading"); setAttempt(n => n + 1);
        }}>Refresh</button>
        <a href={`https://etherscan.io/address/${REGISTRY}#readContract`}>ENSv2 registry</a>
        <a href="https://docs.ens.domains/ensip/26/">ENSIP-26</a>
      </div>
      {state === "loading" && <p role="status">Reading Ethereum mainnet…</p>}
      {state === "failed" && <p role="alert">Live identity unavailable.{snapshot && " Showing the last successful read."}</p>}
      {snapshot && <>
        <div className="identity-block market-links">
          <span>{state === "ready" ? "Read at block" : "Previous read at block"} <a href={`https://etherscan.io/block/${snapshot.height}`}>{snapshot.height}</a> · <time dateTime={snapshot.at}>{snapshot.at}</time></span>
          <code>{snapshot.hash}</code>
        </div>
        <div className="market-grid">
          <section className="card market-card"><h2>Registration</h2><dl className="market-facts">
            <dt>Status</dt><dd>{snapshot.status}</dd>
            <dt>Owner</dt><dd>{snapshot.owner ?? "Unassigned"}</dd>
            <dt>Expires</dt><dd>{snapshot.expiry ? <time dateTime={snapshot.expiry}>{snapshot.expiry}</time> : "—"}</dd>
            <dt>Resolver</dt><dd>{snapshot.resolver}</dd>
          </dl></section>
          <section className="card market-card"><h2>Agent records</h2><dl className="market-facts identity-records">
            {snapshot.records.map(({key, status, value}) => <div key={key}><dt><code>{key}</code></dt>
              <dd>{status}{value && <span dir="auto" className="identity-value">{value}</span>}</dd></div>)}
          </dl></section>
        </div>
      </>}
      <section className="card market-card identity-discovery" aria-labelledby="public-discovery">
        <h2 id="public-discovery">Public directory links</h2>
        <div className="market-links">
          <a href={AGENT_CARD}>NograOS A2A Agent Card</a>
          <a href={PROPOSED_RECORDS["agent-context"]}>NograOS HOL profile</a>
        </div>
        <h3>Proposed ENS text records</h3>
        <p>{snapshot ? `Compared with ${NAME} at Ethereum block ${snapshot.height}.`
          : `A confirmed mainnet read is needed to compare these values with ${NAME}.`}</p>
        <dl className="market-facts identity-records">
          {Object.entries(PROPOSED_RECORDS).map(([key, value]) => <div key={key}>
            <dt><code>{key}</code></dt>
            <dd><code>{value}</code><span>{compareProposal(snapshot, key)}</span></dd>
          </div>)}
        </dl>
      </section>
    </main>
  </div>;
}

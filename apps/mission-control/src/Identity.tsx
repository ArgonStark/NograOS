import { useEffect, useState } from "react";
import { Brand } from "./components/Brand";
import { AGENT_CARD, NAME, NETWORKS, PROPOSED_RECORDS, REGISTRY, ensName, readIdentity, type EnsNetwork } from "./ensIdentity";
import EnsAgentCard from "./EnsAgentCard";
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
  const [query, setQuery] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const network: EnsNetwork = params.get("chain") === "sepolia" ? "sepolia" : "mainnet";
    const rawName = params.get("name") ?? NAME;
    try { return { name: ensName(rawName), network }; }
    catch { return { name: rawName.slice(0, 254), network }; }
  });
  const [draft, setDraft] = useState(query.name);
  const [network, setNetwork] = useState<EnsNetwork>(query.network);
  const [invalid, setInvalid] = useState(false);
  const chain = NETWORKS[query.network];
  const project = query.name === NAME && query.network === "mainnet";
  function resolve() {
    let name: string;
    try { name = ensName(draft); }
    catch { setInvalid(true); return; }
    setInvalid(false);
    if (name !== query.name || network !== query.network) setSnapshot(null);
    const url = new URL(window.location.href);
    url.searchParams.set("view", "identity");
    url.searchParams.set("name", name);
    url.searchParams.set("chain", network);
    window.history.replaceState(null, "", url);
    setDraft(name); setQuery({ name, network }); setState("loading");
  }
  const [snapshot, setSnapshot] = useState<IdentitySnapshot | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    try { ensName(query.name); } catch { setInvalid(true); setState("failed"); return; }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    let active = true;
    readIdentity(controller.signal, query.name, query.network).then(result => {
      if (active) { setSnapshot(result); setState("ready"); }
    }).catch(() => { if (active) setState("failed"); }).finally(() => window.clearTimeout(timeout));
    return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
  }, [query]);
  const endpoint = snapshot?.records.find(r => r.key === "agent-endpoint[a2a]");

  return <div className="shell market-page">
    <header className="top">
      <Brand eyebrow={`${chain.title} · Chain ID ${chain.chainId}`} title="Discover an agent by ENS" />
      <nav className="market-links" aria-label="Identity navigation"><a href="?view=market">Market</a><a href="?view=mission">Mission Control</a></nav>
    </header>
    <main>
      <div className="market-links identity-actions">
        <label>ENS name<input aria-invalid={invalid} value={draft} maxLength={253} spellCheck={false} autoCapitalize="none"
          onKeyDown={e => { if (e.key === "Enter") resolve(); }}
          onChange={e => { setDraft(e.target.value); setInvalid(false); }} /></label>
        <label>Network<select value={network} onChange={e => setNetwork(e.target.value as EnsNetwork)}>
          <option value="mainnet">Ethereum Mainnet</option><option value="sepolia">Sepolia</option>
        </select></label>
        <button type="button" className="btn" onClick={resolve}
          disabled={state === "loading" && draft === query.name && network === query.network}>
          {draft === query.name && network === query.network ? "Refresh" : "Resolve name"}
        </button>
      </div>
      {invalid && <p role="alert">Enter a valid .eth name or subname.</p>}
      <h2 className="identity-name">{query.name}</h2>
      {state === "loading" && <p role="status">Reading {query.name} on {chain.title}…</p>}
      {state === "failed" && !invalid && <p role="alert">Live identity unavailable.{snapshot && " Showing the last successful read."}</p>}
      {snapshot && <>
        <div className="identity-block market-links">
          <span>{state === "ready" ? "Read at block" : "Previous read at block"} <a href={`${chain.explorer}/block/${snapshot.height}`}>{snapshot.height}</a> · <time dateTime={snapshot.at}>{snapshot.at}</time></span>
          <code>{snapshot.hash}</code>
        </div>
        <div className="market-grid">
          <section className="card market-card"><h2>{project ? "Registration" : "Resolver"}</h2><dl className="market-facts">
            {project && <><dt>Status</dt><dd>{snapshot.status}</dd>
            <dt>Owner</dt><dd>{snapshot.owner ?? "Unassigned"}</dd>
            <dt>Expires</dt><dd>{snapshot.expiry ? <time dateTime={snapshot.expiry}>{snapshot.expiry}</time> : "—"}</dd></>}
            <dt>Resolver</dt><dd>{snapshot.resolver}</dd>
          </dl></section>
          <section className="card market-card"><h2>ENS text records</h2><dl className="market-facts identity-records">
            {snapshot.records.map(({key, status, value}) => <div key={key}><dt><code>{key}</code></dt>
              <dd>{status}{value && <span dir="auto" className="identity-value">{value}</span>}</dd></div>)}
          </dl></section>
        </div>
        <section className="card market-card identity-discovery" aria-label="On-chain discovery">
          <h2>A2A discovery</h2>
          {state !== "ready" ? <p>Refresh to follow a current record.</p>
            : endpoint?.status === "Published" && endpoint.value ?
              <EnsAgentCard key={query.network + query.name + snapshot.hash} endpoint={endpoint.value} />
            : <p>{endpoint?.status === "No resolver" ? `No resolver was found for ${query.name} on ${chain.title}.`
              : endpoint?.status === "Empty" ? `No A2A endpoint is published for ${query.name} at this block.`
              : "The A2A record could not be verified at this block."}</p>}
        </section>
      </>}
      <section className="card market-card identity-discovery" aria-labelledby="public-discovery">
        <h2 id="public-discovery">Public directory links</h2>
        <div className="market-links">
          <a href={AGENT_CARD}>NograOS A2A Agent Card</a>
          <a href={PROPOSED_RECORDS["agent-context"]}>NograOS HOL profile</a>
        </div>
        {!(state === "ready" && endpoint?.status === "Published" && endpoint.value === PROPOSED_RECORDS["agent-endpoint[a2a]"]) &&
          <EnsAgentCard endpoint={PROPOSED_RECORDS["agent-endpoint[a2a]"]} directory />}
        {project && <><h3>Proposed ENS text records</h3>
        <p>{snapshot ? `Compared with ${NAME} at Ethereum block ${snapshot.height}.`
          : `A confirmed mainnet read is needed to compare these values with ${NAME}.`}</p>
        <dl className="market-facts identity-records">
          {Object.entries(PROPOSED_RECORDS).map(([key, value]) => <div key={key}>
            <dt><code>{key}</code></dt>
            <dd><code>{value}</code><span>{compareProposal(snapshot, key)}</span></dd>
          </div>)}
        </dl></>}
        <div className="market-links">
          {project && <a href={`https://etherscan.io/address/${REGISTRY}#readContract`}>ENSv2 registry</a>}
          <a href="https://docs.ens.domains/ensip/26/">ENSIP-26</a>
        </div>
      </section>
    </main>
  </div>;
}

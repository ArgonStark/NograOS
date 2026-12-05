import { useEffect, useState } from "react";
import { boundedJson } from "./inferenceMarketData";

type Network = "hedera:testnet" | "hedera:mainnet";
type Listing = {
  submission_id: string; name: string; description: string; capability: string;
  billing: { network: Network; price_atomic: string };
};
type SellerPage = { listings: Listing[]; next_after: string | null };
const digest = /^[a-f0-9]{64}$/;
const amount = /^[1-9][0-9]{0,18}$/;
const account = /^0\.0\.[1-9][0-9]{0,18}$/;
const sellerCatalog = "/api/sellers/v1/catalog";
const testnetMarket = "/api/testnet/json";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function publicText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= limit;
}

function readSellerPage(value: unknown): SellerPage {
  const page = record(value);
  if (page?.version !== 1 || !Array.isArray(page.listings) || page.listings.length > 50
    || (page.next_after !== null && (typeof page.next_after !== "string" || !digest.test(page.next_after)))) {
    throw new Error("Unavailable seller catalog");
  }
  const entries = page.listings.map(raw => {
    const item = record(raw);
    const billing = record(item?.billing);
    if (!item || typeof item.submission_id !== "string" || !digest.test(item.submission_id)
      || !publicText(item.name, 120) || !publicText(item.description, 1000) || !publicText(item.capability, 120)
      || item.review_status !== "pending_review" || item.funding_status !== "payments_disabled"
      || item.delivery_status !== "unverified" || item.purchase_enabled !== false || item.public_invoke_enabled !== false
      || !billing || billing.asset !== "0.0.0" || billing.unit !== "tinybar"
      || (billing.network !== "hedera:mainnet" && billing.network !== "hedera:testnet")
      || billing.recipient_verified !== false || typeof billing.price_atomic !== "string" || !amount.test(billing.price_atomic)) {
      throw new Error("Unavailable seller listing");
    }
    return { submission_id: item.submission_id, name: item.name, description: item.description, capability: item.capability,
      billing: { network: billing.network, price_atomic: billing.price_atomic } } satisfies Listing;
  });
  if (new Set(entries.map(item => item.submission_id)).size !== entries.length) throw new Error("Duplicate listings");
  return { listings: entries, next_after: page.next_after };
}

async function getJson(path: string, signal: AbortSignal) {
  const response = await fetch(path, { signal, mode: "same-origin", redirect: "error", credentials: "omit", cache: "no-store" });
  return boundedJson(response, 100 * 1024);
}

const networkLabel = (network: Network) => network === "hedera:mainnet" ? "Hedera Mainnet" : "Hedera Testnet";
export function hbar(tinybar: string) {
  const digits = tinybar.padStart(9, "0");
  const decimal = digits.slice(-8).replace(/0+$/, "");
  return `${digits.slice(0, -8)}${decimal ? "." + decimal : ""} HBAR`;
}

export function NetworkSellers() {
  const [page, setPage] = useState<SellerPage | null>(null);
  const [after, setAfter] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    let reading = false;
    async function readPage() {
      if (reading || controller.signal.aborted) return;
      reading = true;
      try {
        const response = await getJson(sellerCatalog + (after ? `?after=${after}` : ""),
          AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
        const result = readSellerPage(response);
        if (!controller.signal.aborted) { setPage(result); setState("ready"); }
      } catch {
        if (!controller.signal.aborted) setState("error");
      } finally {
        reading = false;
      }
    }
    function refreshVisiblePage() {
      if (document.visibilityState === "visible") void readPage();
    }
    void readPage();
    const timer = window.setInterval(refreshVisiblePage, 30000);
    document.addEventListener("visibilitychange", refreshVisiblePage);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisiblePage);
    };
  }, [after, attempt]);

  function navigate(cursor: string | null) {
    setState("loading");
    if (after === cursor) setAttempt(current => current + 1);
    else { setPage(null); setAfter(cursor); }
  }

  return <section className="market-network" aria-label="Network sellers">
    <header className="market-results-heading">
      <h2>Network sellers</h2>
      <button className="btn btn-quiet" type="button" disabled={state === "loading"} onClick={() => navigate(after)}>Refresh listings</button>
      <a href="https://github.com/ArgonStark/NograOS/blob/feature/signed-seller-registration/deploy/web/seller-marketplace-intake.md">CLI registration guide</a>
    </header>
    {state === "loading" && !page && <p role="status">Reading signed submissions…</p>}
    {state === "error" && <p role="status">Seller directory unavailable. <button className="btn btn-quiet" type="button" onClick={() => navigate(after)}>Retry</button></p>}
    {state === "ready" && page?.listings.length === 0 && <p>No seller submissions yet.</p>}
    <div className="market-grid">
      {page?.listings.map(item => <article className="market-card" key={item.submission_id}>
        <header className="market-card-heading"><span className="market-status market-status-quote">Pending review</span></header>
        <div className="market-card-summary">
          <h3 dir="auto">{item.name}</h3><p dir="auto">{item.description}</p>
        </div>
        <div className="market-purchase"><span dir="auto">{item.capability}</span>
          <strong>{hbar(item.billing.price_atomic)} · {networkLabel(item.billing.network)}</strong></div>
        <p className="market-network-note">Seller-declared price. Payment and delivery verification pending.</p>
      </article>)}
    </div>
    <nav className="market-links" aria-label="Seller pages">
      {after && <button className="btn btn-quiet" type="button" onClick={() => navigate(null)}>First page</button>}
      {page?.next_after && <button className="btn btn-quiet" type="button" disabled={state === "loading"}
        onClick={() => navigate(page.next_after)}>Next page</button>}
    </nav>
  </section>;
}

function readTestnetOffer(value: unknown) {
  const item = record(value);
  if (item?.version !== 1 || item.service_id !== "json-normalize" || item.network !== "hedera:testnet" || item.asset !== "0.0.0"
    || item.quote_url !== `${window.location.origin}${testnetMarket}/quotes` || item.settlement_confirmation !== "testnet-mirror"
    || item.live_mainnet_purchase !== false || typeof item.recipient !== "string" || !account.test(item.recipient)
    || typeof item.amount_atomic !== "string" || !amount.test(item.amount_atomic)) throw new Error("Unavailable Testnet offer");
  return item.amount_atomic;
}

export function TestnetMarket() {
  const [offer, setOffer] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void getJson(testnetMarket + "/offer", AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
      .then(readTestnetOffer).then(price => { if (!controller.signal.aborted) setOffer(price); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);
  return <section className="market-network" aria-label="Testnet services">
    <header className="market-results-heading"><h2>Hedera Testnet</h2><span>Test HBAR</span></header>
    {failed && <p role="status">Testnet offer unavailable.</p>}
    {!failed && !offer && <p role="status">Checking the Testnet offer…</p>}
    {offer && <div className="market-grid"><article className="market-card">
      <header className="market-card-heading"><span className="market-status market-status-quote">Testnet · x402 v2</span></header>
      <div className="market-card-summary"><h3>JSON Normalize</h3>
        <p>Get canonical JSON and an output digest after Testnet confirms the order.</p></div>
      <div className="market-purchase"><span>Price per document</span><strong>{hbar(offer)}</strong></div>
      <div className="market-links"><a href={testnetMarket + "/offer"}>Offer JSON</a>
        <a href="https://github.com/ArgonStark/NograOS/blob/feature/testnet-market-isolation/deploy/web/testnet-json-market.md">Buyer API guide</a></div>
    </article></div>}
  </section>;
}

import { useEffect, useState } from "react";
import { boundedJson } from "./inferenceMarketData";
import { hbar } from "./MarketNetwork";
import { readMarketRevenue, revenuePath, type MarketRevenue } from "./marketRevenue";
import { CATALOG } from "./marketCatalog";
import { buyerPrompt } from "./HostedCheckout";
import { hostedOfferPath } from "./hostedCheckoutData";

const testnetGuide = "https://github.com/ArgonStark/NograOS/blob/feature/testnet-market-isolation/deploy/web/testnet-json-market.md#buyer";
const saleCriteria = "https://github.com/ArgonStark/NograOS/blob/4b523a873731c49977e3aadd79b3007d6849f0c5/packages/payments/README.md#qualify-one-externally-paid-invoice";

const mainnetPrompt = `Get a Hedera Mainnet quote for NograOS evidence extraction or text inference. Read https://nograos.com/contracts/services.json and https://nograos.com/contracts/order-v1.md. Ask which service, input and tinybar ceiling I authorize. Use the advertised sample, a fresh order ID and a private random per-order bearer. Submit the quote and report the decision, price, deadline and any capacity state. Stop at the quote without signing or sending a payment.`;
const testnetPrompt = `Quote NograOS JSON Normalize for my synthetic JSON document on Hedera Testnet. Read https://nograos.com/api/testnet/json/offer and ${testnetGuide}. Use a fresh order ID and private random 32-byte bearer. Cap the quote at 100000 Testnet tinybar. Read the unsigned challenge and show me its network, recipient, fee payer, total and expiry. Ask me before using my Testnet wallet. If I approve, follow the guide once and retrieve the private result with the original bearer. If settlement is pending, poll the result URL. Report the Testnet receipt and output digest.`;

function AgentPrompt({ network, text }: { network: string; text: string }) {
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("Copied.");
    } catch { setFeedback("Select the prompt and copy it manually."); }
  }
  return <details className="market-contract market-buyer-prompt">
    <summary>{network} agent prompt</summary>
    <pre>{text}</pre>
    <div className="market-links"><button className="btn btn-quiet" type="button" onClick={() => void copy()}>Copy {network} prompt</button>
      <span role="status">{feedback}</span></div>
  </details>;
}

function MarketReceipts() {
  const [report, setReport] = useState<MarketRevenue | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch(revenuePath, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
          mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store" });
        const revenue = readMarketRevenue(await boundedJson(response));
        if (!controller.signal.aborted) setReport(revenue);
      } catch { if (!controller.signal.aborted) setFailed(true); }
    }
    void refresh();
    return () => controller.abort();
  }, [attempt]);
  return <section aria-labelledby="market-sales-heading" className="market-card">
    <header className="market-results-heading"><h2 id="market-sales-heading">Verified Mainnet revenue</h2></header>
    {!report && !failed && <p role="status">Checking the public inference receipts…</p>}
    {failed && <p role="status">The live inference receipt report is unavailable. The 5 Dec 2026 review found no published qualifying receipt.
      {" "}<button className="btn btn-quiet" type="button" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>Retry report</button></p>}
    <dl className="market-receipt-totals">
      <div><dt>Verified external inference deliveries</dt><dd>{report?.receipts.length ?? "Unknown"}</dd></div>
      <div><dt>Gross received on those deliveries</dt><dd>{report ? hbar(report.gross) : "Unknown"}</dd></div>
      <div><dt>Total received across all accounts</dt><dd>Unknown</dd></div>
      <div><dt>Net profit</dt><dd>Unknown</dd></div>
    </dl>
    <p>A sale requires a delivered order, an independently identified external buyer and a successful Mainnet HBAR transfer matching the invoice amount and recipient. Testnet settlements, quotes and operator transfers are excluded.</p>
    {report && report.receipts.length > 0 && <ul className="market-sales-list">{report.receipts.map(receipt => <li key={receipt.order_id}>
      <strong>{hbar(receipt.external_gross_atomic)}</strong> · Order <code>{receipt.order_id}</code>
      <div className="market-links"><a href={receipt.mirror_url}>Mirror transaction</a><a href={receipt.hashscan_url}>HashScan receipt</a></div>
    </li>)}</ul>}
    <div className="market-links"><a href={saleCriteria}>How a sale is verified</a>{report && <a href={revenuePath}>Live receipt report</a>}</div>
  </section>;
}

export function MarketBuyerGuide() {
  return <div className="market-buyer-guide">
    <MarketReceipts />
    <section aria-labelledby="market-buyers-heading">
      <div className="market-results-heading"><h2 id="market-buyers-heading">Buyer guide</h2></div>
      <div className="market-grid">
        <article className="market-card"><h3>Hedera Mainnet · Request a quote</h3>
          <p>Evidence extraction returns a price for answering a question about supplied documents. Text inference quotes the local Qwen model and reports available capacity. The public catalog currently offers quote-only access to both services. CSV to records runs locally.</p>
          <ol><li>Choose the service and a tinybar ceiling. Use the published order example and keep a fresh bearer private to that order.</li>
            <li>Submit the order to the catalog’s quote URL. Check its decision, amount and deadline. An approved quote does not collect HBAR.</li></ol>
          <div className="market-links"><a href={CATALOG}>Live service catalog</a><a href="/contracts/order-v1.md">Quote instructions</a>
            <a href="/contracts/examples/order.json">Extraction example</a><a href="/contracts/examples/text-inference-quote.json">Inference example</a></div>
          <AgentPrompt network="Mainnet" text={mainnetPrompt} />
        </article>
        <article className="market-card"><h3>Hedera Testnet · Buy JSON Normalize</h3>
          <p>Send a JSON document and receive canonical JSON and an output digest. The offer checked on 5 Dec 2026 listed 100,000 Testnet tinybar (0.001 test HBAR) per document.</p>
          <ol><li>Read the current offer and request a quote with a fresh order ID, private bearer and spending ceiling.</li>
            <li>Read the unsigned x402 challenge. Check the Testnet network, recipient, amount, fee payer and expiry before authorizing a Testnet wallet signature.</li>
            <li>Use the original bearer to retrieve the result and receipt. When settlement is pending, poll the quoted result URL.</li></ol>
          <div className="market-links"><a href="/api/testnet/json/offer">Live Testnet offer</a><a href={testnetGuide}>Buyer API instructions</a></div>
          <AgentPrompt network="Testnet" text={testnetPrompt} />
        </article>
        <article className="market-card"><h3>Hedera Mainnet · Hosted text inference</h3>
          <p>Choose an available NograOS model to see the HBAR price, recipient and payment channel. The inference catalog also recovers private orders.</p>
          <div className="market-links"><a href="?view=inference">Browse hosted Mainnet services</a>
            <a href={hostedOfferPath}>Live Mainnet offer API</a></div>
          <AgentPrompt network="Hosted Mainnet" text={buyerPrompt("hedera_native_transfer")} />
        </article>
      </div>
    </section>
  </div>;
}

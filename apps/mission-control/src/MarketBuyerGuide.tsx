import { useEffect, useState } from "react";
import { boundedJson } from "./inferenceMarketData";
import { hbar } from "./MarketNetwork";
import { readMarketRevenue, revenuePath, type MarketRevenue } from "./marketRevenue";
import { CATALOG } from "./marketCatalog";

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

const hostedOfferPath = "/api/mainnet/inference/offer";
const hostedPrompt = `Read https://nograos.com/api/mainnet/inference/offer. Continue only if the offer is available, unexpired, and specifies hedera:mainnet, asset 0.0.0 and the hosted Claude Haiku 4.5 model. Ask for my approved prompt, buyer account, output limit and tinybar ceiling. Explain that hosted prompts may be processed by external inference providers. Generate a fresh mn_ order ID and a private random 32-byte lowercase hex bearer. POST JSON to the same-origin quote_url with Authorization: Bearer and these fields: version 2, service_id text-inference, network hedera:mainnet, asset 0.0.0, model (use the exact alias returned by the offer), order_id, buyer_account, prompt, max_output_tokens (1–256) and max_amount_atomic (decimal string). Read the unsigned x402 challenge with an empty POST to the returned payment_url and the bearer. Verify the origin, order memo, amount, fee payer, recipient and expiry and show me the terms. Ask before signing with my Mainnet wallet. After one authorized payment, use the same bearer and result_url to recover the result. If confirmation or delivery is pending, check the existing order. Report the returned output digest and settled transaction ID.`;

export function HostedOffer() {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<"idle" | "reading" | "unavailable" | "available">("idle");
  const [price, setPrice] = useState("");
  const [validUntil, setValidUntil] = useState(0);
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    let expiry: number | undefined;
    async function read() {
      try {
        const response = await fetch(hostedOfferPath, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
          mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store" });
        const data = await boundedJson(response, 16 * 1024);
        if (typeof data !== "object" || !data || Array.isArray(data)) throw new Error("Unavailable offer");
        const offer = data as Record<string, unknown>;
        if (offer.version !== 1 || offer.network !== "hedera:mainnet" || offer.asset !== "0.0.0" || offer.service_id !== "text-inference"
          || typeof offer.model !== "string" || !/^[a-z0-9][a-z0-9._/-]{0,127}$/.test(offer.model) || offer.upstream_model !== "anthropic/claude-haiku-4.5" || offer.available !== true
          || offer.quote_url !== `${location.origin}/api/mainnet/inference/quotes` || typeof offer.amount_atomic !== "string"
          || !/^[1-9][0-9]{0,18}$/.test(offer.amount_atomic) || BigInt(offer.amount_atomic) > 9223372036854775807n
          || typeof offer.recipient !== "string" || !/^0\.0\.[1-9][0-9]*$/.test(offer.recipient)
          || typeof offer.fee_payer !== "string" || !/^0\.0\.[1-9][0-9]*$/.test(offer.fee_payer) || offer.recipient === offer.fee_payer
          || typeof offer.price_valid_until_unix_s !== "number" || !Number.isSafeInteger(offer.price_valid_until_unix_s)) throw new Error("Unavailable offer");
        const expiryMs = offer.price_valid_until_unix_s * 1000;
        const remaining = expiryMs - Date.now();
        if (remaining <= 0 || remaining > 900000) throw new Error("Invalid price window");
        if (controller.signal.aborted) return;
        setPrice(hbar(offer.amount_atomic)); setValidUntil(expiryMs); setState("available");
        expiry = window.setTimeout(() => setState("unavailable"), remaining);
      } catch { if (!controller.signal.aborted) setState("unavailable"); }
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(expiry); };
  }, [attempt]);
  return <article className="market-card"><h3>Hedera Mainnet · Hosted text inference</h3>
    <p>Check the current NograOS price and availability for Claude Haiku 4.5. Hosted prompts may be processed by external inference providers.</p>
    <div><button className="btn btn-quiet" type="button" disabled={state === "reading"}
      onClick={() => { setState("reading"); setAttempt(n => n + 1); }}>Check hosted offer</button></div>
    {state === "reading" && <p role="status">Checking Mainnet availability…</p>}
    {state === "unavailable" && <p role="status">No active hosted Mainnet offer could be verified.</p>}
    {state === "available" && <><p role="status">Last offered price {price}. Price expires at {new Date(validUntil).toLocaleTimeString()}.</p>
      <div className="market-links"><a href={hostedOfferPath}>Hosted offer terms</a></div>
      <AgentPrompt network="Hosted Mainnet" text={hostedPrompt} /></>}
  </article>;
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
        <HostedOffer />
      </div>
    </section>
  </div>;
}

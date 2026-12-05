import { useEffect, useRef, useState } from "react";
import { boundedJson } from "./inferenceMarketData";
import { hbar } from "./MarketNetwork";
import {
  checkedSignatureHeader,
  hostedOfferPath,
  isOrder,
  newOrder,
  orderPath,
  quoteOrder,
  readResult,
  request,
  txPattern,
  type Offer,
  type Order,
} from "./hostedCheckoutData";

const sessionKey = "nograos.hosted-mainnet.order.v1";
function savedOrder(): Order | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(sessionKey) ?? "null");
    return isOrder(raw) ? raw : null;
  } catch {
    return null;
  }
}
function channelName(offer: Offer) {
  return offer.channel === "x402" ? "x402 wallet signature" : "Native HBAR wallet transfer";
}
export function buyerPrompt(channel: Offer["channel"], model?: string) {
  const terms = `Read ${location.origin}${hostedOfferPath}. ${model ? `Select the current NograOS offer for ${model}.` : "Ask me to choose an available NograOS model and select its current offer."} Verify it is available and unexpired on Hedera Mainnet with native HBAR. Ask for my buyer account, prompt, output limit and tinybar ceiling; hosted prompts may go to external inference processors. Generate a private random 32-byte lowercase hex bearer and a fresh mn_ order ID. POST version 2, service_id text-inference, network hedera:mainnet, asset 0.0.0, model, order_id, buyer_account, prompt, max_output_tokens and max_amount_atomic to the advertised same-origin quote_url with Authorization: Bearer. Compare the returned model, order, recipient, amount, fee payer, expiry and channel to the offer and my budget. `;
  return (
    terms +
    (channel === "x402"
      ? "Read the unsigned x402 challenge from payment_url. Verify its exact transfer terms and memo. Ask me before using my wallet and submit the signed envelope only once, to that payment URL."
      : "Check the quote memo equals the order ID and the fee payer equals my buyer account. Show me the exact tinybar amount, HBAR equivalent, recipient and expiry. Ask before using my Mainnet wallet. Pay once before expiry and keep the original transaction ID. Normalize a dashed explorer ID from 0.0.N-seconds-nanos to 0.0.N@seconds.nanos. POST only {transaction_id} to the same-origin claim_url using the original bearer before claim_by_unix_s.") +
    " Use the original bearer at result_url to check the private result. After a timeout or pending response, poll that order and reuse the original transaction when reclaiming. Never pay twice. Match the receipt to the invoice and recompute SHA-256 over the UTF-8 output. Report the settled transaction ID and verified digest."
  );
}
function canonicalClaimId(reference: string, buyer: string) {
  const dashed = /^(0\.0\.[1-9][0-9]{0,18})-([1-9][0-9]{0,18})-([0-9]{9})$/.exec(reference);
  const transaction = dashed ? `${dashed[1]}@${dashed[2]}.${dashed[3]}` : reference;
  return txPattern.exec(transaction)?.[1] === buyer ? transaction : null;
}

function download(o: Order) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(o)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `nogra-private-${o.id}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function HostedCheckout({ offer }: { offer?: Offer }) {
  const [o, setOrder] = useState<Order | null>(savedOrder);
  const [buyer, setBuyer] = useState("");
  const [prompt, setPrompt] = useState("");
  const [ceiling, setCeiling] = useState("");
  const [output, setOutput] = useState("32");
  const [claim, setClaim] = useState("");
  const [signature, setSignature] = useState("");
  const [challenge, setChallenge] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof readResult>> | null>(null);
  const [verifiedId, setVerifiedId] = useState("");
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setCeiling(offer?.amount ?? "");
    setOutput(String(Math.min(32, offer?.maxOutput ?? 32)));
  }, [offer?.model, offer?.amount, offer?.maxOutput]);
  useEffect(() => {
    const deadline = o?.expiry;
    setExpired(!!deadline && Date.now() >= deadline * 1000);
    if (!deadline) return;
    const timer = window.setTimeout(
      () => setExpired(true),
      Math.min(2147483647, Math.max(0, deadline * 1000 - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [o?.expiry]);
  function store(order: Order) {
    sessionStorage.setItem(sessionKey, JSON.stringify(order));
    setOrder(order);
  }
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      await fn();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to read the order.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function checkTime(order: Order) {
    if (!order.expiry || Date.now() >= order.expiry * 1000)
      throw new Error("This quote expired. Check the original order for any payment already sent.");
  }
  async function quote() {
    if (!o && !offer) return;
    const order = o ?? newOrder(offer!, buyer, ceiling, prompt, Number(output));
    store(order); // Preserve the bearer and original request before any network side effect.
    const terms = await quoteOrder(order);
    store({ ...order, ...terms });
    setVerifiedId(order.id);
  }
  async function readPrivate() {
    if (!o) return;
    const response = await request(orderPath(o.id, "result"), "GET", o);
    if (response.status === 410) {
      setMessage(
        "The claim window has ended. Keep the order file and original wallet transaction for reconciliation with NograOS.",
      );
      return;
    }
    if (response.status === 202 || response.status === 404 || response.status === 503) {
      setMessage("No completed private result yet. Check this order again.");
      return;
    }
    const delivered = await readResult(o, await boundedJson(response, 128 * 1024));
    setResult(delivered);
    setMessage("Delivery and receipt matched the order.");
  }
  async function sendClaim() {
    const tx = o && canonicalClaimId(claim || o.claimTx || "", o.buyer);
    if (!o || !tx)
      throw new Error("Enter the original transaction ID from the quoted buyer account.");
    store({ ...o, claimTx: tx });
    const res = await request(orderPath(o.id, "claim"), "POST", o, { transaction_id: tx }).catch(() => {
      throw new Error("Claim response unavailable. Check this order or resubmit the same transaction ID.");
    });
    if (res.status === 200) {
      const delivery = await readResult({ ...o, claimTx: tx }, await boundedJson(res, 128 * 1024));
      setResult(delivery);
      setMessage("Delivery and receipt matched the order.");
      return;
    }
    setMessage(
      res.ok
        ? "Claim submitted. Check the original order for its private result."
        : `Claim returned HTTP ${res.status}. Check the transaction ID and the existing order before retrying.`,
    );
  }
  async function readChallenge() {
    if (!o || verifiedId !== o.id) return;
    checkTime(o);
    const res = await request(orderPath(o.id, "payment"), "POST", o);
    if (res.status !== 402) throw new Error("No unsigned x402 challenge is available for this order.");
    const header = res.headers.get("Payment-Required") ?? "";
    checkedSignatureHeader(header, o, false);
    setChallenge(header);
  }
  async function sendSignature() {
    if (!o || verifiedId !== o.id || o.attempted || !challenge) return;
    checkTime(o);
    checkedSignatureHeader(signature.trim(), o, true);
    store({ ...o, attempted: true });
    const proof = signature.trim();
    setSignature("");
    const res = await request(orderPath(o.id, "payment"), "POST", o, undefined, proof).catch(() => {
      throw new Error("Payment response unavailable. Keep this order and check its private result.");
    });
    setMessage(`Payment submission returned HTTP ${res.status}. Check this order for its private result.`);
  }
  async function restore(file?: File) {
    if (!file) return;
    if (file.size > 64 * 1024) throw new Error("Invalid private order file.");
    const saved = JSON.parse(await file.text());
    if (!isOrder(saved)) throw new Error("Invalid private order file.");
    store(saved);
    setClaim(saved.claimTx ?? "");
  }
  function clearOrder() {
    setVerifiedId("");
    sessionStorage.removeItem(sessionKey);
    setOrder(null);
    setResult(null);
    setChallenge("");
    setSignature("");
    setClaim("");
    setMessage("");
    setPrompt("");
  }
  return (
    <section id="hosted-checkout" aria-label="Hosted Mainnet checkout" className="inference-quote hosted-checkout">
      <h2>{o ? "Your hosted order" : "Hosted Mainnet checkout"}</h2>
      {!o && (
        <>
          {offer && (
            <>
              <p>
                <strong>{offer.model}</strong> · {hbar(offer.amount)} · {channelName(offer)}
              </p>
              <p>
                Hosted prompts may be processed by external inference providers. A quote creates a private order. The
                order and its bearer stay in this browser tab.
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(quote);
                }}
              >
                <label>
                  Buyer Mainnet account
                  <input required value={buyer} placeholder="0.0.…" onChange={(e) => setBuyer(e.target.value.trim())} />
                </label>
                <label>
                  Prompt
                  <textarea required value={prompt} onChange={(e) => setPrompt(e.target.value)} />
                </label>
                <label>
                  Maximum output tokens
                  <input
                    required
                    type="number"
                    min="1"
                    max={offer.maxOutput}
                    value={output}
                    onChange={(e) => setOutput(e.target.value)}
                  />
                </label>
                <label>
                  Price ceiling (tinybar)
                  <input required inputMode="numeric" value={ceiling} onChange={(e) => setCeiling(e.target.value)} />
                </label>
                <button type="submit" disabled={busy}>
                  Request hosted quote
                </button>
              </form>
              <details>
                <summary>Hosted buyer agent prompt</summary>
                <pre>{buyerPrompt(offer.channel, offer.model)}</pre>
                <button
                  type="button"
                  onClick={() =>
                    void run(async () => {
                      await navigator.clipboard.writeText(buyerPrompt(offer.channel, offer.model));
                      setMessage("Agent prompt copied.");
                    })
                  }
                >
                  Copy buyer prompt
                </button>
              </details>
            </>
          )}
          <details>
            <summary>Restore a private hosted order</summary>
            <label>
              Private order file
              <input
                type="file"
                accept="application/json"
                disabled={busy}
                onChange={(e) => void run(() => restore(e.target.files?.[0]))}
              />
            </label>
          </details>
        </>
      )}
      {o && (
        <>
          <p>
            <strong>{o.offer.model}</strong> · {channelName(o.offer)}
          </p>
          <p>
            Order <code>{o.id}</code>
          </p>
          <p>This tab keeps the private bearer. Save a private order file to recover after closing the tab.</p>
          <button type="button" onClick={() => download(o)}>
            Save private order file
          </button>
          {!o.expiry ? (
            <button type="button" disabled={busy} onClick={() => void run(quote)}>
              Retry original quote
            </button>
          ) : (
            <>
              {verifiedId !== o.id && !expired && (
                <button type="button" disabled={busy} onClick={() => void run(quote)}>
                  Verify saved quote with NograOS
                </button>
              )}
              {verifiedId === o.id && (
                <dl className="inference-model-facts">
                  <div>
                    <dt>Buyer</dt>
                    <dd>{o.buyer}</dd>
                  </div>
                  <div>
                    <dt>Merchant recipient</dt>
                    <dd>{o.offer.recipient}</dd>
                  </div>
                  <div>
                    <dt>Quoted price</dt>
                    <dd>
                      {hbar(o.offer.amount)} · {o.offer.amount} tinybar
                    </dd>
                  </div>
                  <div>
                    <dt>Fee payer</dt>
                    <dd>{o.offer.feePayer ?? o.buyer}</dd>
                  </div>
                  <div>
                    <dt>Quote expires</dt>
                    <dd>{new Date(o.expiry * 1000).toLocaleString()}</dd>
                  </div>
                  {o.claimBy && (
                    <div>
                      <dt>Submit claim by</dt>
                      <dd>{new Date(o.claimBy * 1000).toLocaleString()}</dd>
                    </div>
                  )}
                </dl>
              )}
              {expired && <p>Quote expired. Check this order for a payment already made.</p>}
              {o.offer.channel === "hedera_native_transfer" ? (
                <>
                  {verifiedId === o.id && !expired && !o.claimTx && (
                    <p>
                      In your Mainnet wallet, send the exact quoted HBAR amount to the merchant recipient. Use{" "}
                      <code>{o.id}</code> as the transaction memo. Your wallet pays its network fee.
                    </p>
                  )}
                  {!result && (
                    <>
                      <label>
                        Original Mainnet transaction ID
                        <input
                          value={claim || o.claimTx || ""}
                          placeholder="0.0.123@1700000000.000000001 or 0.0.123-1700000000-000000001"
                          onChange={(e) => setClaim(e.target.value.trim())}
                        />
                      </label>
                      <button type="button" disabled={busy} onClick={() => void run(sendClaim)}>
                        Submit transfer claim
                      </button>
                    </>
                  )}
                </>
              ) : (
                verifiedId === o.id &&
                !o.attempted &&
                !expired &&
                !result && (
                  <>
                    <button type="button" disabled={busy} onClick={() => void run(readChallenge)}>
                      Read x402 wallet challenge
                    </button>
                    {challenge && (
                      <>
                        <p>Review and sign the verified challenge in your Mainnet x402 wallet.</p>
                        <details>
                          <summary>Wallet challenge</summary>
                          <pre>{challenge}</pre>
                        </details>
                        <label>
                          Signed x402 envelope
                          <textarea
                            value={signature}
                            autoComplete="off"
                            onChange={(e) => setSignature(e.target.value)}
                          />
                        </label>
                        <button
                          type="button"
                          disabled={busy || !signature.trim()}
                          onClick={() => void run(sendSignature)}
                        >
                          Submit signed payment
                        </button>
                      </>
                    )}
                  </>
                )
              )}
              <button type="button" disabled={busy} onClick={() => void run(readPrivate)}>
                Check private result
              </button>
              {result && (
                <>
                  <h3>Private result</h3>
                  <pre>{result.text}</pre>
                  <p>
                    Output SHA-256 <code>{result.hash}</code>
                  </p>
                  <p>
                    Settled transaction <code>{result.transaction}</code>
                  </p>
                </>
              )}
            </>
          )}
          <details>
            <summary>Remove this order from this tab</summary>
            <p>Keep a private order file to recover its receipt and result.</p>
            <button type="button" disabled={busy} onClick={clearOrder}>
              Clear saved order
            </button>
          </details>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}

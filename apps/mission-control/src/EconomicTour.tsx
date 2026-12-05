import { useEffect, useRef, useState } from "react";
import PhysicalDemoRun from "./PhysicalDemoRun";
import { publishedIso } from "./releaseStatus";
import recordedCompute from "./recordedComputeExecution.json";
import recordedTreasury from "./recordedTreasuryDecision.json";

export type Offer = { id: string; worker: string; device: string; priceHbar: number; offDevice: boolean };

// Fixed rehearsal examples. No network, wallet or ledger is contacted by this tour.
export const tourGoal = { text: "Run a compute risk check and prepare a capped HBAR → USDC treasury swap", budgetHbar: 2 };
export const tourOffers: Offer[] = [
  { id: "mesh", worker: "Trusted compute worker", device: "Private mesh · bounded CPU", priceHbar: 0.2, offDevice: false },
  { id: "premium", worker: "Premium compute provider", device: "Private mesh · priority CPU", priceHbar: 3.5, offDevice: false },
  { id: "bargain", worker: "Unverified compute provider", device: "Public provider · unapproved data destination", priceHbar: 0.4, offDevice: true },
];
const steps = ["Goal", "Worker choice", "Guard", "Wallet preview", "Receipt"] as const;
const swapAmountHbar = 1.3;
const swapFeeLimitHbar = 0.1;
const recordedTreasuryReasons: Record<string, string> = {
  deferred_by_market_events: "Market conditions deferred the swap",
  hbar_reserve_floor: "The HBAR reserve floor would be breached",
  usdc_not_associated: "USDC association was missing",
};
const hbar = (n: number) => `${n.toFixed(2)} HBAR`;

export function judgeOffer(offer: Offer) {
  if (offer.priceHbar > tourGoal.budgetHbar)
    return { ok: false, reason: `Refused · ${hbar(offer.priceHbar)} is over the ${hbar(tourGoal.budgetHbar)} mission budget.` };
  if (offer.offDevice)
    return { ok: false, reason: "Refused · this offer sends mission inputs to an unapproved remote node and external data transfer is blocked." };
  const totalHbar = offer.priceHbar + swapAmountHbar + swapFeeLimitHbar;
  if (totalHbar > tourGoal.budgetHbar) {
    return { ok: false, reason: `Refused · ${hbar(totalHbar)} total is over the ${hbar(tourGoal.budgetHbar)} mission budget.` };
  }
  return { ok: true, reason: `Accepted · ${hbar(totalHbar)} total fits the ${hbar(tourGoal.budgetHbar)} budget and data stays on an approved device.` };
}

type Props = { openWalkthrough: () => void };

export default function EconomicTour({ openWalkthrough }: Props) {
  const [step, setStep] = useState(0);
  const [choice, setChoice] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const mounted = useRef(false);
  const offer = tourOffers.find(o => o.id === choice);
  const verdict = offer ? judgeOffer(offer) : null;
  const reachable = (i: number) => i <= 1 || (i === 2 && !!offer) || (i > 2 && i < steps.length && !!verdict?.ok);
  const go = (i: number) => { if (reachable(i)) setStep(i); };
  useEffect(() => {
    if (mounted.current) heading.current?.focus();
    mounted.current = true;
  }, [step]);

  return <main className="nd-desktop nd-recording nd-economic-tour" aria-labelledby="nd-tour-title">
    <header className="nd-panel">
      <div className="nd-brand"><img className="nd-brandmark" src="/brand/nogra-mark.svg" alt="" width={25} height={25} />NograOS</div>
      <span className="nd-tag">Economic mission tour</span>
      <button className="nd-recording-back" onClick={openWalkthrough}>Open desktop walkthrough</button>
      <a className="nd-exit" href="./">Exit demo</a>
    </header>
    <section className="nd-recording-content">
      <p className="nd-sample">Rehearsal example · fixed values · wallet disconnected</p>
      <h1 id="nd-tour-title" className="nd-tour-title">Goal to receipt, with a budget guard</h1>
      <nav className="nd-recording-steps" aria-label="Tour steps">
        {steps.map((name, i) => <button key={name} type="button" aria-pressed={i === step}
          aria-current={i === step ? "step" : undefined} disabled={!reachable(i)} onClick={() => go(i)}>{name}</button>)}
      </nav>
      <section className="nd-card nd-tour-panel" aria-labelledby="nd-tour-step">
        <h2 id="nd-tour-step" ref={heading} tabIndex={-1}>{steps[step]}</h2>
        {step === 0 && <>
          <p>{tourGoal.text}.</p>
          <dl className="nd-permission-limits">
            <div><dt>Mission budget</dt><dd>{hbar(tourGoal.budgetHbar)}</dd></div>
            <div><dt>Unapproved data transfer</dt><dd>Blocked</dd></div>
          </dl>
        </>}
        {step === 1 && <fieldset className="nd-grants">
          <legend>Pick a worker offer for this goal</legend>
          {tourOffers.map(o => <label className="nd-grant" key={o.id}>
            <input type="radio" name="nd-offer" checked={choice === o.id} onChange={() => setChoice(o.id)} />
            <span><strong>{o.worker}</strong><small>{o.device} · {hbar(o.priceHbar)}</small></span>
          </label>)}
        </fieldset>}
        {step === 2 && offer && verdict && <>
          <dl className="nd-permission-limits">
            <div><dt>Offer</dt><dd>{offer.worker} · {hbar(offer.priceHbar)}</dd></div>
            <div><dt>Budget</dt><dd>{hbar(tourGoal.budgetHbar)}</dd></div>
          </dl>
          <dl className="nd-permission-limits">
            <div><dt>Swap principal</dt><dd>{hbar(swapAmountHbar)}</dd></div>
            <div><dt>Swap fee ceiling</dt><dd>{hbar(swapFeeLimitHbar)}</dd></div>
          </dl>
          <p className="nd-tour-verdict" role="status" data-ok={verdict.ok}>{verdict.reason}</p>
          <PhysicalDemoRun key={offer.id} offer={offer.id} />
          <details className="nd-recording-proof">
            <summary>Recorded Mainnet Treasury decision</summary>
            <p>A separate read-only run evaluated {recordedTreasury.source_count} live market, status and chain sources.</p>
            <ul>{recordedTreasury.reasons.map(reason => <li key={reason}>{recordedTreasuryReasons[reason] ?? reason}</li>)}</ul>
            <dl className="nd-tour-facts">
              <div><dt>Decision</dt><dd>{recordedTreasury.decision === "hold" ? "Hold" : recordedTreasury.decision} · {recordedTreasury.market_posture} market</dd></div>
              <div><dt>Hedera block</dt><dd>{recordedTreasury.block}</dd></div>
              <div><dt>Decision SHA-256</dt><dd><code>{recordedTreasury.evidence_sha256}</code></dd></div>
            </dl>
          </details>
          {!verdict.ok && <button className="nd-recording-back" onClick={() => setStep(1)}>Choose another offer</button>}
        </>}
        {step === 3 && offer && <>
          <dl className="nd-tour-facts">
            <div><dt>Action</dt><dd>Preview a SaucerSwap HBAR → USDC swap</dd></div>
            <div><dt>Swap debit limit</dt><dd>{hbar(swapAmountHbar + swapFeeLimitHbar)}</dd></div>
            <div><dt>Compute budget</dt><dd>{hbar(offer.priceHbar)} for {offer.worker.toLowerCase()}</dd></div>
            <div><dt>From</dt><dd>Owner wallet · not connected</dd></div>
            <div><dt>Balance</dt><dd>Not shown in rehearsal</dd></div>
            <div><dt>Network</dt><dd>Hedera Mainnet · not contacted</dd></div>
          </dl>
          <p>Unsigned preview. Signing is disabled in this rehearsal; a real payment needs the owner's wallet approval.</p>
        </>}
        {step === 4 && <>
          <dl className="nd-tour-facts">
            <div><dt>Status</dt><dd>Pending wallet approval</dd></div>
            <div><dt>Transaction ID</dt><dd>None · nothing was submitted</dd></div>
          </dl>
          <p>A Hedera receipt appears after a signed payment reaches consensus. Open the installed OS for the native Wallet.</p>
          <details className="nd-recording-proof">
            <summary>Recorded compute execution</summary>
            <p>A separate private rehearsal ran one fixed KVM job across two devices. The buyer retrieved the same execution proof on retry. No payment settled.</p>
            <dl className="nd-tour-facts">
              <div><dt>Service</dt><dd><code>{recordedCompute.service}</code></dd></div>
              <div><dt>Result</dt><dd>{recordedCompute.result.toLocaleString("en-US")}</dd></div>
              <div><dt>CPU time</dt><dd>{(recordedCompute.cpu_ns / 1_000_000).toFixed(3)} ms</dd></div>
              <div><dt>Execution proof SHA-256</dt><dd><code>{recordedCompute.proof_sha256}</code></dd></div>
            </dl>
            <a className="nd-link" href={`https://github.com/ArgonStark/NograOS/commit/${recordedCompute.source}`}>Compute execution source</a>
          </details>
        </>}
        <div className="nd-tour-nav">
          <button className="nd-recording-back" onClick={() => go(step - 1)} disabled={step === 0}>Back</button>
          {step < steps.length - 1
            ? <button className="nd-run" onClick={() => go(step + 1)} disabled={!reachable(step + 1)}>Next</button>
            : <button className="nd-run" onClick={() => { setChoice(null); setStep(0); }}>Restart tour</button>}
        </div>
      </section>
      <a className="nd-link nd-tour-download" href={publishedIso.url}>Download NograOS {publishedIso.version}</a>
    </section>
  </main>;
}

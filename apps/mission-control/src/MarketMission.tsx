import { useEffect, useRef, useState } from "react";
import { boundedJson, record } from "./inferenceMarketData";
import { atomic, hostedOfferPath } from "./hostedCheckoutData";

const scenarios = {
  budget: { label: "Budget check", budget: "10000000", bytes: 512, tokens: 64 },
  capacity: { label: "Capacity check", budget: "20000000", bytes: 4096, tokens: 256 },
  zero: { label: "Zero budget", budget: "0", bytes: 512, tokens: 64 },
} as const;
type Scenario = keyof typeof scenarios;
const reasonLabels = { fits: "Within limits", capacity_exceeded: "Exceeds model capacity", over_budget: "Over budget" };
type Model = { model: string; amount: string; reason: keyof typeof reasonLabels; until: number };
type Result = { models: Model[]; selected: string | null; observed: number; until: number; digest: string };

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(sortedJson).join(",") + "]";
  const object = record(value);
  return object ? "{" + Object.keys(object).sort().map(k => JSON.stringify(k) + ":" + sortedJson(object[k])).join(",") + "}" : JSON.stringify(value);
}

export async function readMarketMission(raw: unknown, scenario: Scenario, now: number): Promise<Result> {
  const d = record(raw), policy = scenarios[scenario];
  const invalid = () => { throw Error("Invalid market observation"); };
  if (!d || d.version !== 1 || d.scenario !== scenario || d.source !== hostedOfferPath ||
      d.unit !== "tinybar" || d.budget_atomic !== policy.budget || d.required_prompt_bytes !== policy.bytes ||
      d.required_output_tokens !== policy.tokens || d.spent_atomic !== "0" || d.transactions !== 0 ||
      typeof d.observed_at_unix_s !== "number" || !Number.isSafeInteger(d.observed_at_unix_s) ||
      d.observed_at_unix_s > now + 2 || d.observed_at_unix_s <= now - 60 ||
      typeof d.evidence_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(d.evidence_sha256) ||
      !Array.isArray(d.offers) || d.offers.length > 64) return invalid();

  const models: Model[] = [], seen = new Set<string>();
  for (const rawRow of d.offers) {
    const row = record(rawRow);
    if (!row || typeof row.model !== "string" || row.model.length > 169 || !/^[\w.+~-]+\/[\w.:+~-]+$/.test(row.model) || seen.has(row.model) ||
        !atomic(row.amount_atomic) || typeof row.price_valid_until_unix_s !== "number" || !Number.isSafeInteger(row.price_valid_until_unix_s) ||
        row.price_valid_until_unix_s <= now || typeof row.max_prompt_bytes !== "number" || !Number.isSafeInteger(row.max_prompt_bytes) ||
        row.max_prompt_bytes < 1 || typeof row.max_output_tokens !== "number" || !Number.isSafeInteger(row.max_output_tokens) || row.max_output_tokens < 1) return invalid();
    const reason = row.max_prompt_bytes < policy.bytes || row.max_output_tokens < policy.tokens ? "capacity_exceeded"
      : BigInt(row.amount_atomic) > BigInt(policy.budget) ? "over_budget" : "fits";
    if (row.reason !== reason || row.eligible !== (reason === "fits")) return invalid();
    seen.add(row.model);
    models.push({model: row.model, amount: row.amount_atomic, reason, until: row.price_valid_until_unix_s});
  }
  const eligible = models.filter(m => m.reason === "fits");
  const selected = eligible.find(m => m.model === d.selected_model);
  if (eligible.length) {
    if (!selected || d.decision !== "recommend" || d.reason !== "lowest_fitting_price" ||
        eligible.some(m => BigInt(m.amount) < BigInt(selected.amount))) return invalid();
  } else {
    const reason = !models.length ? "no_current_offers"
      : models.some(m => m.reason === "over_budget") ? "over_budget" : "capacity_exceeded";
    if (d.selected_model !== null || d.decision !== "decline" || d.reason !== reason) return invalid();
  }

  const { evidence_sha256: digest, ...body } = d;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sortedJson(body)));
  if (Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("") !== digest) return invalid();
  return {models,selected:selected?.model ?? null,observed:d.observed_at_unix_s,
    until:Math.min(d.observed_at_unix_s + 60,...models.map(m => m.until)),digest};
}

export default function MarketMission() {
  const [scenario,setScenario] = useState<Scenario>("budget");
  const [result,setResult] = useState<Result>();
  const [status,setStatus] = useState<"idle"|"loading"|"error">("idle");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => { setResult(undefined); setStatus("error"); }, Math.max(0,result.until*1000-Date.now()));
    return () => window.clearTimeout(timer);
  },[result]);
  async function run() {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller; setStatus("loading"); setResult(undefined);
    try {
      const response = await fetch("/api/mission-preview/v1/" + scenario, {method:"GET",mode:"same-origin",credentials:"omit",cache:"no-store",redirect:"error",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(8000)])});
      const verified = await readMarketMission(await boundedJson(response,64*1024),scenario,Math.floor(Date.now()/1000));
      if (!controller.signal.aborted) { setResult(verified); setStatus("idle"); }
    } catch { if (!controller.signal.aborted) setStatus("error"); }
  }
  const p = scenarios[scenario];
  return <section id="market-mission" className="market-mission" aria-labelledby="market-mission-title">
    <h2 id="market-mission-title">Live NograOS market mission</h2>
    <p>Compare current Mainnet inference offers against a budget. This check is free.</p>
    <label>Scenario <select value={scenario} onChange={e=>{
      pending.current?.abort(); setScenario(e.target.value as Scenario); setResult(undefined); setStatus("idle");
    }}>{(Object.keys(scenarios) as Scenario[]).map(k=><option key={k} value={k}>{scenarios[k].label}</option>)}</select></label>
    <p className="mission-terms">Budget {Number(p.budget).toLocaleString("en-US")} tinybar · {p.bytes.toLocaleString("en-US")} prompt bytes · {p.tokens} output tokens</p>
    <button type="button" disabled={status==="loading"} onClick={()=>void run()}>{status==="loading"?"Checking live offers…":"Compare live offers"}</button>
    <div role="status">{status==="error" && "Live offer unavailable. Run the check again."}
      {result && (result.selected ? <>Recommended model <strong>{result.selected}</strong></> : "No model meets this scenario’s requirements.")}
    </div>
    {result && <>
      <ul>{result.models.map(m=><li key={m.model}><strong>{m.model}</strong><span>{BigInt(m.amount).toLocaleString("en-US")} tinybar · {reasonLabels[m.reason]}</span></li>)}</ul>
      <p>Observed {new Date(result.observed*1000).toISOString().slice(11,19)} UTC · Spent 0 tinybar · 0 transactions</p>
      <details><summary>Decision evidence</summary><code>{result.digest}</code></details>
    </>}
  </section>;
}

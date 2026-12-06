import { useEffect, useRef, useState } from "react";

const protocol = "nograos-fixed-demo-v1";
const root = "/api/demo";
const idPattern = /^[a-f0-9]{32}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const offers = ["mesh", "premium", "bargain"] as const;
const statuses = ["ready", "unavailable", "busy", "cooldown"] as const;
type Offer = typeof offers[number];
type Availability = typeof statuses[number];
type GuardReason = "fixed_terms_within_limit" | "budget_exceeded" | "unapproved_data_destination";
type Review = "budget_fit" | "revise_budget" | "choose_trusted_worker";
type Result = {
  worker_revision: string;
  guard: { decision: "allow_preview" | "deny"; reason: GuardReason; budget_tinybar: string; estimated_total_tinybar: string };
  model_review: { review: Review; input_tokens: number; output_tokens: number };
  agrees_with_guard: boolean;
  result_sha256: string;
};
type RunState = "idle" | "queued" | "running" | "reconnecting" | "complete" | "failed";

const guardText: Record<GuardReason, string> = {
  fixed_terms_within_limit: "Preview allowed for the fixed, trusted offer.",
  budget_exceeded: "Guard denied the offer because its total exceeds the budget.",
  unapproved_data_destination: "Guard denied the offer because its data destination is unapproved.",
};
const reviewText: Record<Review, string> = {
  budget_fit: "Budget fits.",
  revise_budget: "Revise the budget or choose a cheaper offer.",
  choose_trusted_worker: "Choose an approved worker.",
};
const messages: Record<Availability, string> = {
  ready: "A NograOS worker is connected for this fixed review.",
  unavailable: "The live runner is unavailable. You can continue through the recorded example.",
  busy: "The live runner is reviewing another request. You can continue through the recorded example.",
  cooldown: "The live runner is between requests. You can continue through the recorded example.",
};
const amounts = { mesh: "160000000", premium: "490000000", bargain: "180000000" } as const;
const expected = {
  mesh: { reason: "fixed_terms_within_limit", review: "budget_fit" },
  premium: { reason: "budget_exceeded", review: "revise_budget" },
  bargain: { reason: "unapproved_data_destination", review: "choose_trusted_worker" },
} as const;

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function matched(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
function guardReason(value: unknown): value is GuardReason {
  return typeof value === "string" && Object.hasOwn(guardText, value);
}
function modelReview(value: unknown): value is Review {
  return typeof value === "string" && Object.hasOwn(reviewText, value);
}

function parseResult(value: unknown, offer: Offer): Result | null {
  const body = object(value), guard = object(body?.guard), review = object(body?.model_review), payment = object(body?.payment);
  const decision = offer === "mesh" ? "allow_preview" : "deny";
  if (!body || !guard || !review || !payment || !matched(body.worker_revision, revisionPattern) ||
      !matched(body.result_sha256, digestPattern) || typeof body.agrees_with_guard !== "boolean" ||
      payment.signed !== false || payment.broadcast !== false || payment.spend_tinybar !== "0" ||
      !guardReason(guard.reason) || guard.reason !== expected[offer].reason ||
      guard.decision !== decision || guard.budget_tinybar !== "200000000" ||
      guard.estimated_total_tinybar !== amounts[offer] || !modelReview(review.review) ||
      body.agrees_with_guard !== (review.review === expected[offer].review) ||
      !integer(review.input_tokens, 1, 1024) || !integer(review.output_tokens, 1, 256)) return null;
  return {
    worker_revision: body.worker_revision, result_sha256: body.result_sha256, agrees_with_guard: body.agrees_with_guard,
    guard: { decision, reason: guard.reason, budget_tinybar: "200000000", estimated_total_tinybar: amounts[offer] },
    model_review: { review: review.review, input_tokens: review.input_tokens, output_tokens: review.output_tokens },
  };
}

class TemporaryResponseError extends Error {}

async function json(path: string, signal: AbortSignal, options?: RequestInit) {
  const response = await fetch(root + path, { ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    mode: "same-origin", credentials: "omit", cache: "no-store" });
  if (response.status === 408 || response.status === 429 || response.status >= 500) throw new TemporaryResponseError();
  if (!response.ok) throw new Error("live_unavailable");
  return object(await response.json());
}

export default function PhysicalDemoRun({ offer }: { offer: string }) {
  const [availability, setAvailability] = useState<Availability>("unavailable");
  const [checked, setChecked] = useState(false);
  const [state, setState] = useState<RunState>("idle");
  const [result, setResult] = useState<Result | null>(null);
  const requests = useRef<AbortController | null>(null);
  const timer = useRef<number | null>(null);
  const eligible = offers.find(value => value === offer);

  function clear() {
    requests.current?.abort();
    if (timer.current !== null) window.clearTimeout(timer.current);
  }

  async function check(signal: AbortSignal) {
    try {
      const value = await json("/status", signal);
      if (value?.protocol !== protocol) throw new Error("unexpected_protocol");
      const available = statuses.find(status => status === value.availability);
      if (!signal.aborted) setAvailability(available || "unavailable");
    } catch {
      if (!signal.aborted) setAvailability("unavailable");
    } finally {
      if (!signal.aborted) setChecked(true);
    }
  }

  useEffect(() => {
    const request = new AbortController();
    requests.current = request;
    void check(request.signal);
    return clear;
  }, []);

  async function run() {
    if (!eligible || availability !== "ready" || state !== "idle") return;
    const selected = eligible;
    clear();
    const request = new AbortController();
    requests.current = request;
    const signal = request.signal;
    setState("queued");
    function fail() {
      if (!signal.aborted) {
        setResult(null);
        setState("failed");
      }
    }
    try {
      const admission = await json("/workflows", signal, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario: "compute-risk", offer: selected }) });
      if (!admission || admission.protocol !== protocol || admission.state !== "queued" || !matched(admission.id, idPattern) ||
          !matched(admission.read_token, digestPattern) || !integer(admission.expires_at_unix_s, 1, Number.MAX_SAFE_INTEGER)) {
        return fail();
      }
      const id = admission.id, token = admission.read_token;
      const deadline = Math.min(admission.expires_at_unix_s * 1000, Date.now() + 180_000);
      let retryDelay = 1500;
      async function poll() {
        if (signal.aborted) return;
        if (Date.now() >= deadline) return fail();
        try {
          const response = await json("/workflows/" + id, signal, { headers: { Authorization: `Bearer ${token}` } });
          if (signal.aborted) return;
          if (Date.now() >= deadline) return fail();
          retryDelay = 1500;
          if (!response || response.protocol !== protocol || response.id !== id || response.offer !== selected ||
              response.scenario !== "compute-risk") return fail();
          if (response.state === "complete") {
            const parsed = parseResult(response.result, selected);
            if (!parsed) return fail();
            setResult(parsed);
            setState("complete");
          } else if (response.state === "queued" || response.state === "running") {
            setState(response.state);
            timer.current = window.setTimeout(() => void poll(), 1500);
          } else fail();
        } catch (error) {
          if (signal.aborted) return;
          const remaining = deadline - Date.now();
          const transient = error instanceof TemporaryResponseError || error instanceof TypeError ||
            (error instanceof DOMException && error.name === "TimeoutError");
          if (!transient || remaining <= 0) return fail();
          setState("reconnecting");
          timer.current = window.setTimeout(() => void poll(), Math.min(retryDelay, remaining));
          retryDelay = Math.min(retryDelay * 2, 6000);
        }
      }
      await poll();
    } catch { fail(); }
  }

  if (!eligible) return null;
  return <section className="nd-card nd-tour-panel" aria-labelledby="physical-demo-title">
    <h3 id="physical-demo-title">Run the Guard review on NograOS</h3>
    <p aria-live="polite">{!checked ? "Checking the live runner…" :
      state === "queued" ? "The selected offer is queued for the NograOS worker." :
      state === "running" ? "The NograOS worker is reviewing the fixed offer." :
      state === "reconnecting" ? "Reconnecting to your existing Guard review…" :
      state === "failed" ? "No live result was verified. The recorded example remains available." :
      state === "complete" ? "Live worker result received. No payment was signed or sent." : messages[availability]}</p>
    {checked && state === "idle" && availability === "ready" &&
      <button className="nd-run" onClick={() => void run()}>Run selected offer live</button>}
    {checked && (state === "failed" || (state === "idle" && availability !== "ready")) &&
      <button className="nd-recording-back" onClick={() => {
        clear();
        const request = new AbortController();
        requests.current = request;
        setState("idle");
        setChecked(false);
        void check(request.signal);
      }}>Check live availability</button>}
    {result && <dl className="nd-tour-facts">
      <div><dt>Guard</dt><dd>{guardText[result.guard.reason]}</dd></div>
      <div><dt>Local model review</dt><dd>{reviewText[result.model_review.review]}{!result.agrees_with_guard && " Guard decision takes precedence."}</dd></div>
      <div><dt>Measured token usage</dt><dd>{result.model_review.input_tokens} input · {result.model_review.output_tokens} output</dd></div>
      <div><dt>Worker source</dt><dd><code>{result.worker_revision}</code></dd></div>
      <div><dt>Result SHA-256</dt><dd><code>{result.result_sha256}</code></dd></div>
    </dl>}
  </section>;
}

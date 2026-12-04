import { useEffect, useState } from "react";
import { formatUnix, groupDigits } from "../format";
import type { ModelContext, Source } from "../types";

export function ModelContextView({ check, source }: { check: ModelContext; source: Source }) {
  const measured = "prompt_tokens" in check ? check : null;
  const live = source.kind === "runtime" && !source.stale;
  // The queue issues measurements for at most 20 seconds. Bound the display
  // lifetime locally too, in case the browser clock is behind the queue clock.
  const cutoff = measured && live
    ? Math.min(measured.valid_until_unix_s * 1000, source.receivedAtMs + 20_000)
    : null;
  const [elapsedCutoff, setElapsedCutoff] = useState<number | null>(null);
  useEffect(() => {
    if (cutoff === null) return;
    const timer = window.setTimeout(() => setElapsedCutoff(cutoff), Math.min(20_000, Math.max(0, cutoff - Date.now())));
    return () => window.clearTimeout(timer);
  }, [cutoff]);

  const expired = cutoff !== null && (Date.now() >= cutoff || elapsedCutoff === cutoff);
  const labels = {
    pending: "Queued for measurement",
    checking: "Measuring documents",
    unavailable: "No current measurement",
    fits: "Fits at measurement",
    too_large: "Exceeds context window",
  };
  return (
    <section className="card card-ai" aria-labelledby="model-context-h">
      <h3 id="model-context-h">Model context</h3>
      <p className="big" role="status">{expired ? "Measurement expired" : labels[check.state]}</p>
      {!live && <p className="muted">{source.kind === "runtime" ? "Last received state" :
        measured ? "Saved measurement" : "Saved state"}</p>}
      {measured && <>
        <p>{groupDigits(String(measured.context_tokens))} tokens per document · {measured.reserved_output_tokens} reserved for output</p>
        <ul>
          {measured.prompt_tokens.map((tokens, i) => {
            const excess = tokens + measured.reserved_output_tokens - measured.context_tokens;
            return <li key={i}>Document {i + 1} · {groupDigits(String(tokens))} prompt tokens
              {excess > 0 && <> · {groupDigits(String(excess))} over limit</>}
            </li>;
          })}
        </ul>
        <p className="muted">Measurement expiry · {formatUnix(measured.valid_until_unix_s)}</p>
      </>}
    </section>
  );
}

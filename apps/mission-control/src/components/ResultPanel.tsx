import { useEffect, useRef } from "react";
import type { DeliveredResult, ResultError } from "../result";

export type ResultState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "ok"; result: DeliveredResult }
  | { phase: "error"; error: ResultError };

interface Props {
  state: ResultState;
  orderId: string;
  onRetry: () => void;
  onClose: () => void;
}

export function ResultPanel({ state, orderId, onRetry, onClose }: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  const phase = state.phase;
  // Move focus to the result once it arrives, so keyboard and screen reader users land on it.
  useEffect(() => {
    if (phase === "ok" || phase === "error") heading.current?.focus();
  }, [phase]);

  if (state.phase === "idle") return null;

  return (
    <section className="card result" aria-labelledby="result-h">
      <div className="result-head">
        <h3 id="result-h" ref={heading} tabIndex={-1}>
          Delivered result
        </h3>
        {state.phase !== "loading" && (
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            Hide result
          </button>
        )}
      </div>

      {state.phase === "loading" && (
        <p className="muted" role="status">
          Loading the delivered result for <code>{orderId}</code>…
        </p>
      )}

      {state.phase === "error" && (
        <div role="alert" className="result-error">
          <p className="warn">{state.error.message}</p>
          {state.error.kind === "invalid_result" && (
            <ul className="errors">
              {state.error.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          )}
          <p className="muted">The order snapshot above is unchanged.</p>
          <button type="button" className="btn" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}

      {state.phase === "ok" && (
        <>
          <p className="muted">
            {state.result.rows.length} {state.result.rows.length === 1 ? "document" : "documents"}, in the order they were submitted.
          </p>
          <ol className="rows">
            {state.result.rows.map((row) => (
              <li key={row.id} className={`row ${row.answer === null ? "row-none" : ""}`} data-testid="result-row">
                <p className="row-id">
                  Document <code>{row.id}</code>
                </p>
                {row.answer === null || row.evidence === null ? (
                  <p className="row-empty">No answer. This document did not answer the question.</p>
                ) : (
                  <>
                    <p className="row-label">Answer</p>
                    <p className="row-text" dir="auto">
                      {row.answer}
                    </p>
                    <p className="row-label">Evidence</p>
                    <blockquote className="row-evidence" dir="auto">
                      {row.evidence}
                    </blockquote>
                  </>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

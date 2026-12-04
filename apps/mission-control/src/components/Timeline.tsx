import { formatDate, formatTime, offsetSeconds } from "../format";
import type { Step, StepOutcome } from "../types";

const OUTCOME_LABEL: Record<StepOutcome, string> = {
  done: "Done",
  failed: "Failed",
  skipped: "Skipped",
  pending: "Waiting",
};

export function Timeline({ steps }: { steps: Step[] }) {
  if (steps.length === 0) {
    return <p className="muted">No steps recorded yet.</p>;
  }
  const first = steps.find((s) => s.at !== null)?.at ?? null;
  return (
    <ol className="timeline">
      {steps.map((step, i) => {
        const offset = offsetSeconds(first, step.at);
        return (
          <li key={i} className={`step step-${step.outcome}`}>
            <span className="step-no" aria-hidden="true">
              {i + 1}
            </span>
            <div className="step-body">
              <p className="step-name">
                {step.name} <span className="step-outcome">{OUTCOME_LABEL[step.outcome]}</span>
              </p>
              <p className="step-time">
                {step.at ? (
                  <>
                    <time dateTime={step.at}>
                      {formatDate(step.at)} {formatTime(step.at)}
                    </time>
                    {offset !== null && offset > 0 && <> · +{offset}s</>}
                  </>
                ) : (
                  "no time recorded"
                )}
              </p>
              {step.detail && <p className="step-detail">{step.detail}</p>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

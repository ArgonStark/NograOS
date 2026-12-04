import { formatUnix, groupDigits } from "../format";
import type { LocalToolEvent } from "../types";
import "./LocalToolEvents.css";

const reasons = new Map([
  ["allowed_tool_for_order_document", "The tool was allowed for this order document."],
  ["tool_not_allowed", "This tool is outside the allowed set."],
  ["owner_stopped_tools", "The owner stopped local tools for this mission."],
  ["document_out_of_scope", "This document is outside the order."],
  ["admission_not_approved", "The order was not approved."],
  ["deadline_elapsed", "The order deadline passed."],
  ["document_too_large", "The document exceeded the size limit."],
  ["tool_timed_out", "The tool exceeded its time limit."],
  ["tool_unavailable", "The tool could not run successfully."],
  ["invalid_tool_output", "The tool returned an unexpected result."],
]);

export function LocalToolEvents({ events }: { events?: LocalToolEvent[] }) {
  if (!events?.length) return null;
  return (
    <section className="card" aria-labelledby="local-tools-h">
      <h3 id="local-tools-h">Local tool activity</h3>
      <ol className="tool-events">
        {events.map((event) => (
          <li key={event.event_id}>
            <div className="tool-event-heading">
              <strong>{event.tool}</strong>
              <span className={event.status === "completed" ? "ok" : "tool-event-problem"}>
                {event.status}
              </span>
              <time className="muted" dateTime={new Date(event.at_unix_s * 1000).toISOString()}>
                {formatUnix(event.at_unix_s)}
              </time>
            </div>
            <div>Document <code>{event.document_id}</code>
              {event.byte_count !== null && <> · {groupDigits(String(event.byte_count))} bytes</>}
            </div>
            <p className="muted">{reasons.get(event.reason) ?? event.reason}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

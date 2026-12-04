import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import quoted from "../fixtures/quoted.json";
import { App } from "./App";
import { validateSnapshot } from "./snapshot";

const completed = {
  event_id: 1, at_unix_s: 1735689600, document_id: "notice", tool: "count-document-bytes",
  status: "completed", reason: "allowed_tool_for_order_document", byte_count: 39,
};
const denied = {
  ...completed, event_id: 2, tool: "read-file", status: "denied", reason: "tool_not_allowed", byte_count: null,
};

function openFile(events: unknown) {
  const file = new File([JSON.stringify({ ...quoted, local_tool_events: events })], "order.json");
  fireEvent.change(screen.getByLabelText("Snapshot file", { selector: "input" }), { target: { files: [file] } });
}

describe("local tool activity", () => {
  it("keeps older snapshots and empty event lists free of tool activity", async () => {
    render(<App />);
    const section = () => screen.queryByRole("region", { name: "Local tool activity" });
    expect(section()).not.toBeInTheDocument();
    openFile([]);
    await screen.findByText(/Imported snapshot: order.json/);
    expect(section()).not.toBeInTheDocument();
  });

  it("shows each document, result and reason in the server's order without changing delivery or payment", async () => {
    render(<App />);
    const failed = { ...completed, event_id: 3, status: "failed", reason: "new_tool_reason", byte_count: null };
    openFile([failed, denied, completed]);
    const section = await screen.findByRole("region", { name: "Local tool activity" });
    const [failure, denial, success] = within(section).getAllByRole("listitem");
    expect(failure).toHaveTextContent("failed");
    expect(failure).toHaveTextContent("new_tool_reason");
    expect(denial).toHaveTextContent("read-file");
    expect(denial).toHaveTextContent("This tool is outside the allowed set.");
    expect(denial).not.toHaveTextContent(/\d+ bytes/);
    expect(success).toHaveTextContent("completed");
    expect(success).toHaveTextContent("notice");
    expect(success).toHaveTextContent("39 bytes");
    expect(success).toHaveTextContent("2025-01-01 00:00:00 UTC");
    expect(screen.getByTestId("delivery-row")).toHaveTextContent("Not delivered yet");
    expect(screen.getByTestId("payment-row")).toHaveTextContent("No receipt");
  });

  it("routes malformed tool evidence to the existing snapshot error view", async () => {
    render(<App />);
    openFile([{ ...completed, at_unix_s: Number.MAX_SAFE_INTEGER }]);
    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent("local_tool_events[0].at_unix_s");
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
  });

  it("accepts 20 distinct events including a zero byte count", () => {
    const events = Array.from({ length: 20 }, (_, i) => ({ ...completed, event_id: 20 - i, byte_count: 0 }));
    const parsed = validateSnapshot({ ...quoted, local_tool_events: events });
    expect(parsed.ok && parsed.snapshot.local_tool_events).toEqual(events);
  });

  it.each([
    null, {}, [null], Array(21).fill(completed), [completed, completed],
    [{ ...completed, event_id: 0 }], [{ ...completed, status: "settled" }],
    [{ ...completed, byte_count: -1 }], [{ ...completed, byte_count: "39" }],
    [{ ...completed, tool: [] }], [{ ...completed, reason: null }], [{ ...completed, document_id: "" }],
  ].map((events) => ({ events })))("rejects malformed or oversized event data (#%#)", ({ events }) => {
    expect(validateSnapshot({ ...quoted, local_tool_events: events }).ok).toBe(false);
  });
});

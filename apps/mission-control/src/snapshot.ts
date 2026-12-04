import type { Guard, LocalToolEvent, ModelContext, Quote, Receipt, Snapshot, Step } from "./types";

export type ParseResult =
  | { ok: true; snapshot: Snapshot }
  | { ok: false; errors: string[] };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const AMOUNT = /^(0|[1-9][0-9]*)$/;

class Collector {
  errors: string[] = [];
  fail(path: string, why: string): void {
    this.errors.push(`${path}: ${why}`);
  }
  str(o: Obj, key: string, path: string): string {
    const v = o[key];
    if (typeof v === "string" && v.length > 0) return v;
    this.fail(`${path}${key}`, typeof v === "string" ? "must not be empty" : "must be a string");
    return "";
  }
  amount(o: Obj, key: string, path: string): string {
    const v = o[key];
    if (typeof v === "string" && AMOUNT.test(v)) return v;
    this.fail(`${path}${key}`, "must be a base-10 integer written as a string, such as \"4200\"");
    return "0";
  }
  seconds(o: Obj, key: string, path: string): number {
    const v = o[key];
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 8_640_000_000_000) return v;
    this.fail(`${path}${key}`, "must be a whole number of seconds within the supported date range");
    return 0;
  }
}

function guard(c: Collector, v: unknown): Guard {
  if (!isObj(v)) {
    c.fail("guard", "must be an object");
    return { decision: "", reason: "" };
  }
  return { decision: c.str(v, "decision", "guard."), reason: c.str(v, "reason", "guard.") };
}

function modelContext(c: Collector, value: unknown): ModelContext | undefined {
  if (!isObj(value)) {
    c.fail("model_context", "must be an object");
    return;
  }
  const { state, context_tokens, reserved_output_tokens, prompt_tokens } = value;
  if (state === "pending" || state === "checking" || state === "unavailable") {
    if (Object.keys(value).length !== 1) c.fail("model_context", "unexpected fields for this state");
    return { state };
  }
  if (state !== "fits" && state !== "too_large") {
    c.fail("model_context.state", "unknown measurement state");
    return;
  }
  if (Object.keys(value).length !== 5 || context_tokens !== 4096 || reserved_output_tokens !== 256) {
    c.fail("model_context", "invalid fields or unsupported model limits");
    return;
  }
  if (!Array.isArray(prompt_tokens) || prompt_tokens.length < 1 || prompt_tokens.length > 16 ||
      !prompt_tokens.every(n => Number.isSafeInteger(n) && n > 0 && n <= 262144)) {
    c.fail("model_context.prompt_tokens", "expected token counts for one to sixteen documents");
    return;
  }
  const fits = prompt_tokens.every(n => n + reserved_output_tokens <= context_tokens);
  if ((state === "fits") !== fits) c.fail("model_context.state", "does not match the document measurements");
  return { state, context_tokens, reserved_output_tokens, prompt_tokens,
    valid_until_unix_s: c.seconds(value, "valid_until_unix_s", "model_context.") };
}

function localToolEvents(c: Collector, value: unknown): LocalToolEvent[] {
  if (!Array.isArray(value) || value.length > 20) {
    c.fail("local_tool_events", "must be a list of at most 20 events");
    return [];
  }
  const events: LocalToolEvent[] = [];
  const ids = new Set<number>();
  for (const [i, event] of value.entries()) {
    const path = `local_tool_events[${i}]`;
    if (!isObj(event)) {
      c.fail(path, "must be an object");
      continue;
    }
    const { event_id, status, byte_count } = event;
    if (typeof event_id !== "number" || !Number.isSafeInteger(event_id) || event_id <= 0 || ids.has(event_id)) {
      c.fail(`${path}.event_id`, "must be a unique positive whole number");
      continue;
    }
    ids.add(event_id);
    if (status !== "completed" && status !== "failed" && status !== "denied") {
      c.fail(`${path}.status`, "must be completed, failed or denied");
      continue;
    }
    if (byte_count !== null && (typeof byte_count !== "number" || !Number.isSafeInteger(byte_count) || byte_count < 0)) {
      c.fail(`${path}.byte_count`, "must be a nonnegative whole number or null");
      continue;
    }
    events.push({
      event_id, status, byte_count,
      at_unix_s: c.seconds(event, "at_unix_s", path + "."),
      document_id: c.str(event, "document_id", path + "."),
      tool: c.str(event, "tool", path + "."),
      reason: c.str(event, "reason", path + "."),
    });
  }
  return events;
}

function steps(c: Collector, v: unknown): Step[] {
  if (!Array.isArray(v)) {
    c.fail("steps", "must be a list");
    return [];
  }
  return v.map((s, i) => {
    const path = `steps[${i}].`;
    if (!isObj(s)) {
      c.fail(`steps[${i}]`, "must be an object");
      return { status: "", at_unix_s: 0 };
    }
    return { status: c.str(s, "status", path), at_unix_s: c.seconds(s, "at_unix_s", path) };
  });
}

function quote(c: Collector, v: unknown): Quote | null {
  if (v === null || v === undefined) return null;
  if (!isObj(v)) {
    c.fail("quote", "must be an object or null");
    return null;
  }
  return {
    network: c.str(v, "network", "quote."),
    asset: c.str(v, "asset", "quote."),
    amount_atomic: c.amount(v, "amount_atomic", "quote."),
    estimated_cost_atomic: c.amount(v, "estimated_cost_atomic", "quote."),
    estimated_seconds: c.seconds(v, "estimated_seconds", "quote."),
    deadline_unix_s: c.seconds(v, "deadline_unix_s", "quote."),
  };
}

function receipt(c: Collector, v: unknown): Receipt | null {
  if (v === null || v === undefined) return null;
  if (!isObj(v)) {
    c.fail("receipt", "must be an object or null");
    return null;
  }
  return {
    order_id: c.str(v, "order_id", "receipt."),
    network: c.str(v, "network", "receipt."),
    asset: c.str(v, "asset", "receipt."),
    amount_atomic: c.amount(v, "amount_atomic", "receipt."),
    recipient: c.str(v, "recipient", "receipt."),
    status: c.str(v, "status", "receipt."),
    transaction_id: c.str(v, "transaction_id", "receipt."),
  };
}

/** Validates an already-parsed JSON value. Lists every problem it finds. */
export function validateSnapshot(input: unknown): ParseResult {
  if (!isObj(input)) return { ok: false, errors: ["The file must hold one JSON object."] };
  const c = new Collector();
  const w = input.worker;
  if (w !== null && w !== undefined && typeof w !== "string") c.fail("worker", "must be a string or null");
  const snapshot: Snapshot = {
    order_id: c.str(input, "order_id", ""),
    mission_id: c.str(input, "mission_id", ""),
    status: c.str(input, "status", ""),
    guard: guard(c, input.guard),
    steps: steps(c, input.steps),
    worker: typeof w === "string" && w.length > 0 ? w : null,
    receipt: receipt(c, input.receipt),
    quote: quote(c, input.quote),
  };
  if (input.local_tool_events !== undefined) snapshot.local_tool_events = localToolEvents(c, input.local_tool_events);
  if (input.model_context !== undefined) snapshot.model_context = modelContext(c, input.model_context);
  return c.errors.length === 0 ? { ok: true, snapshot } : { ok: false, errors: c.errors };
}

/** Parses the text of a snapshot file. Never throws. */
export function parseSnapshotText(text: string): ParseResult {
  let json: unknown;
  try {
    // A UTF-8 byte order mark would make JSON.parse fail on an otherwise good file.
    json = JSON.parse(text.replace(/^﻿/, ""));
  } catch (err) {
    const why = err instanceof Error ? err.message : "unreadable";
    return { ok: false, errors: [`This is not valid JSON (${why}).`] };
  }
  return validateSnapshot(json);
}

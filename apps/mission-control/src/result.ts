import { isValidOrderId, type FetchLike } from "./runtime";

// The ordered result of a delivered order: contracts/examples/result.json.

export interface ResultRow {
  id: string;
  /** Both `answer` and `evidence` are text, or both are null. */
  answer: string | null;
  evidence: string | null;
}

export interface DeliveredResult {
  order_id: string;
  rows: ResultRow[];
}

export const MAX_ROWS = 16;

export type ResultError =
  | { kind: "not_available"; message: string }
  | { kind: "network"; message: string }
  | { kind: "server"; message: string }
  | { kind: "invalid_json"; message: string }
  | { kind: "invalid_result"; message: string; details: string[] }
  | { kind: "mismatch"; message: string };

export type ResultFetch = { ok: true; result: DeliveredResult } | { ok: false; error: ResultError };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Lists every contract problem it finds. Text is kept exactly as received. */
export function validateResult(input: unknown): { ok: true; result: DeliveredResult } | { ok: false; errors: string[] } {
  if (!isObj(input)) return { ok: false, errors: ["The result must be one JSON object."] };
  const errors: string[] = [];
  if (typeof input.order_id !== "string" || input.order_id.length === 0) errors.push("order_id: must be a string");
  const rows: ResultRow[] = [];
  if (!Array.isArray(input.rows)) {
    errors.push("rows: must be a list");
  } else {
    if (input.rows.length < 1 || input.rows.length > MAX_ROWS) {
      errors.push(`rows: must hold 1 to ${MAX_ROWS} rows, found ${input.rows.length}`);
    }
    const seen = new Set<string>();
    input.rows.forEach((row, i) => {
      const at = `rows[${i}]`;
      if (!isObj(row)) {
        errors.push(`${at}: must be an object`);
        return;
      }
      const { id, answer, evidence } = row;
      if (typeof id !== "string" || !isValidOrderId(id)) {
        errors.push(`${at}.id: must be 1 to 64 letters, digits, hyphens or underscores`);
      } else if (seen.has(id)) {
        errors.push(`${at}.id: "${id}" appears more than once`);
      } else {
        seen.add(id);
      }
      const answerOk = answer === null || nonBlank(answer);
      const evidenceOk = evidence === null || nonBlank(evidence);
      if (!answerOk) errors.push(`${at}.answer: must be non-empty text or null`);
      if (!evidenceOk) errors.push(`${at}.evidence: must be non-empty text or null`);
      if (answerOk && evidenceOk && (answer === null) !== (evidence === null)) {
        errors.push(`${at}: answer and evidence must both be text or both be null`);
      }
      if (typeof id === "string" && answerOk && evidenceOk) {
        rows.push({ id, answer: answer as string | null, evidence: evidence as string | null });
      }
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, result: { order_id: input.order_id as string, rows } };
}

export function resultPath(orderId: string): string {
  return `/api/orders/${encodeURIComponent(orderId)}/result`;
}

/**
 * Reads the delivered result of one order from the runtime, on the same origin.
 * Used only after the owner asks for it. The answer is shown only if it matches
 * the contract and names the order that was asked for. An aborted request
 * rejects so the caller can tell it from a failure.
 */
export async function fetchResult(
  orderId: string,
  signal?: AbortSignal,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<ResultFetch> {
  let res: Response;
  try {
    res = await fetchImpl(resultPath(orderId), { signal, cache: "no-store", headers: { Accept: "application/json" } });
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, error: { kind: "network", message: "Could not reach the runtime. Check the connection and try again." } };
  }
  if (res.status === 404) {
    return {
      ok: false,
      error: { kind: "not_available", message: `The runtime has no delivered result for "${orderId}" yet. It answers 404 until delivery commits.` },
    };
  }
  if (!res.ok) return { ok: false, error: { kind: "server", message: `The runtime answered with HTTP ${res.status}.` } };

  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, error: { kind: "network", message: "The connection broke while the result was being read." } };
  }
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return { ok: false, error: { kind: "invalid_json", message: "The runtime's result is not valid JSON." } };
  }
  const checked = validateResult(json);
  if (!checked.ok) {
    return {
      ok: false,
      error: { kind: "invalid_result", message: "The runtime's result does not match the result contract.", details: checked.errors },
    };
  }
  if (checked.result.order_id !== orderId) {
    return {
      ok: false,
      error: {
        kind: "mismatch",
        message: `The runtime answered with a result for order "${checked.result.order_id}" but "${orderId}" was requested. It was not used.`,
      },
    };
  }
  return { ok: true, result: checked.result };
}

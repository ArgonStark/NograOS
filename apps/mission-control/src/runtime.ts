import { parseSnapshotText } from "./snapshot";
import type { Snapshot } from "./types";

/** Order IDs are 1 to 64 ASCII letters, digits, hyphens or underscores (contracts/order-v1.md). */
export const ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidOrderId(id: string): boolean {
  return ORDER_ID_PATTERN.test(id);
}

export type RuntimeError =
  | { kind: "not_found"; message: string }
  | { kind: "network"; message: string }
  | { kind: "server"; message: string }
  | { kind: "invalid_json"; message: string }
  | { kind: "invalid_snapshot"; message: string; details: string[] }
  | { kind: "mismatch"; message: string };

export type RuntimeResult = { ok: true; snapshot: Snapshot } | { ok: false; error: RuntimeError };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Where the snapshot of one order is read, on the same origin as the page. */
export function snapshotPath(orderId: string): string {
  return `/api/orders/${encodeURIComponent(orderId)}/snapshot`;
}

/**
 * Reads the latest snapshot of one order from the runtime.
 * The answer is used only if it matches the snapshot contract AND names the
 * order that was asked for. Never throws; an aborted request rejects so the
 * caller can tell it apart from a failure.
 */
export async function fetchSnapshot(
  orderId: string,
  signal?: AbortSignal,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<RuntimeResult> {
  let res: Response;
  try {
    res = await fetchImpl(snapshotPath(orderId), {
      signal,
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      ok: false,
      error: { kind: "network", message: "Could not reach the runtime. Check the connection and try again." },
    };
  }

  if (res.status === 404) {
    return { ok: false, error: { kind: "not_found", message: `The runtime has no order "${orderId}".` } };
  }
  if (!res.ok) {
    return { ok: false, error: { kind: "server", message: `The runtime answered with HTTP ${res.status}.` } };
  }

  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      ok: false,
      error: { kind: "network", message: "The connection broke while the answer was being read." },
    };
  }

  const parsed = parseSnapshotText(text);
  if (!parsed.ok) {
    const notJson = parsed.errors.length === 1 && parsed.errors[0].startsWith("This is not valid JSON");
    return {
      ok: false,
      error: notJson
        ? { kind: "invalid_json", message: "The runtime's answer is not valid JSON." }
        : {
            kind: "invalid_snapshot",
            message: "The runtime's answer does not match the snapshot contract.",
            details: parsed.errors,
          },
    };
  }
  if (parsed.snapshot.order_id !== orderId) {
    return {
      ok: false,
      error: {
        kind: "mismatch",
        message: `The runtime answered for order "${parsed.snapshot.order_id}" but "${orderId}" was requested. The answer was not used.`,
      },
    };
  }
  return { ok: true, snapshot: parsed.snapshot };
}

// Shape of the JSON that `nogra-intake` prints (see contracts/order-v1.md and
// crates/nogra-intake/src/main.rs), plus the receipt from the payment adapter
// (packages/payments/adapter.ts). Status strings are kept as plain strings
// because later stages add values this page does not know yet.

export interface Guard {
  decision: string;
  /** Machine-readable reason code, e.g. `over_budget`. */
  reason: string;
}

export interface Step {
  status: string;
  /** Unix time in seconds. */
  at_unix_s: number;
}

export interface LocalToolEvent {
  event_id: number;
  at_unix_s: number;
  document_id: string;
  tool: string;
  status: "completed" | "failed" | "denied";
  reason: string;
  byte_count: number | null;
}

export type ModelContext =
  | { state: "pending" | "checking" | "unavailable" }
  | {
      state: "fits" | "too_large";
      valid_until_unix_s: number;
      context_tokens: number;
      reserved_output_tokens: number;
      prompt_tokens: number[];
    };

export interface Quote {
  network: string;
  asset: string;
  /** Unsigned base-10 integer string in the asset's smallest unit. */
  amount_atomic: string;
  estimated_cost_atomic: string;
  estimated_seconds: number;
  /** Unix time in seconds. */
  deadline_unix_s: number;
}

export interface Receipt {
  order_id: string;
  network: string;
  asset: string;
  amount_atomic: string;
  recipient: string;
  /** `pending_reconciliation` or `settled`; other values are shown raw. */
  status: string;
  transaction_id: string;
}

export interface Snapshot {
  order_id: string;
  mission_id: string;
  status: string;
  guard: Guard;
  steps: Step[];
  worker: string | null;
  receipt: Receipt | null;
  quote: Quote | null;
  local_tool_events?: LocalToolEvent[];
  model_context?: ModelContext;
}

/** Where the snapshot on screen came from. */
export type Source =
  | { kind: "demo"; label: string }
  | { kind: "imported"; label: string }
  | {
      kind: "runtime";
      /** The order ID that was requested. */
      label: string;
      /** When this snapshot was last received successfully (ms since epoch). */
      receivedAtMs: number;
      /** True when a later refresh failed, so this may be out of date. */
      stale: boolean;
    };

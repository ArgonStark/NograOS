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
}

/** Where the snapshot on screen came from. */
export interface Source {
  kind: "demo" | "imported";
  /** Sample title for demo data, file name for an imported file. */
  label: string;
}

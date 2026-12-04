import awaiting from "../fixtures/awaiting-approval.json";
import delivered from "../fixtures/delivered-settled.json";
import large from "../fixtures/large-amount.json";
import pending from "../fixtures/payment-pending.json";
import quoted from "../fixtures/quoted.json";
import mismatch from "../fixtures/receipt-mismatch.json";
import deadline from "../fixtures/rejected-deadline-too-short.json";
import overBudget from "../fixtures/rejected-over-budget.json";
import { validateSnapshot } from "./snapshot";
import type { Snapshot } from "./types";

export interface DemoSample {
  id: string;
  title: string;
  /** One line saying what the sample shows. */
  blurb: string;
  snapshot: Snapshot;
}

function sample(id: string, title: string, blurb: string, raw: unknown): DemoSample {
  const result = validateSnapshot(raw);
  if (!result.ok) throw new Error(`Demo fixture "${id}" is invalid: ${result.errors.join("; ")}`);
  return { id, title, blurb, snapshot: result.snapshot };
}

// The JSON files live in fixtures/ so they can also be opened with "Open snapshot".
export const DEMO_SAMPLES: DemoSample[] = [
  sample("quoted", "Quoted", "Approved quote, no worker, no receipt", quoted),
  sample("over-budget", "Rejected: over budget", "Quote above the buyer's ceiling", overBudget),
  sample("deadline", "Rejected: deadline too short", "Work cannot finish in the window", deadline),
  sample("awaiting", "Awaiting approval", "Owner has not approved the spend", awaiting),
  sample("pending", "Payment pending", "Receipt waiting for confirmation", pending),
  sample("delivered", "Delivered and settled", "Payment confirmed, result delivered", delivered),
  sample("mismatch", "Receipt for another order", "Receipt order_id does not match", mismatch),
  sample("large", "Very large amount", "Amount beyond JavaScript's safe integers", large),
];

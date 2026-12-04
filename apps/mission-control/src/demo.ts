import type { SnapshotEntry } from "./types";

// Sample data for local development. Every value here is made up,
// including the receipt: no payment was ever made.

export const DEMO_ENTRIES: SnapshotEntry[] = [
  {
    kind: "demo",
    snapshot: {
      order_id: "demo-001",
      mission_id: "mission-001",
      worker: "acer",
      status: "awaiting_approval",
      guard: { decision: "pending", reason: "Awaiting spending approval" },
      steps: [
        {
          name: "Order received",
          at: "2026-05-01T09:00:00Z",
          outcome: "done",
          detail: "Evidence extraction, 2 documents",
        },
        {
          name: "Quote prepared",
          at: "2026-05-01T09:00:01Z",
          outcome: "done",
          detail: "4200 tinybar quoted, within the 10000 ceiling",
        },
        {
          name: "Spending approval",
          at: null,
          outcome: "pending",
          detail: "The owner has not approved this spend yet",
        },
        { name: "Worker execution", at: null, outcome: "pending" },
        { name: "Payment receipt", at: null, outcome: "pending" },
      ],
      receipt: null,
    },
  },
  {
    kind: "demo",
    snapshot: {
      order_id: "demo-002",
      mission_id: "mission-002",
      worker: null,
      status: "rejected",
      guard: {
        decision: "rejected",
        reason: "Quote of 4200 tinybar exceeds the buyer ceiling of 4199",
      },
      steps: [
        {
          name: "Order received",
          at: "2026-05-01T09:05:00Z",
          outcome: "done",
          detail: "Evidence extraction, 2 documents",
        },
        {
          name: "Quote prepared",
          at: "2026-05-01T09:05:01Z",
          outcome: "done",
          detail: "4200 tinybar quoted",
        },
        {
          name: "Budget check",
          at: "2026-05-01T09:05:01Z",
          outcome: "failed",
          detail: "Quote is over the buyer ceiling",
        },
        { name: "Worker execution", at: null, outcome: "skipped" },
        { name: "Payment receipt", at: null, outcome: "skipped" },
      ],
      receipt: null,
    },
  },
  {
    kind: "demo",
    snapshot: {
      order_id: "demo-003",
      mission_id: "mission-003",
      worker: "acer",
      status: "delivered",
      guard: {
        decision: "approved",
        reason: "Quote of 4200 tinybar is within the ceiling of 10000",
      },
      steps: [
        {
          name: "Order received",
          at: "2026-05-01T09:10:00Z",
          outcome: "done",
          detail: "Evidence extraction, 2 documents",
        },
        {
          name: "Quote prepared",
          at: "2026-05-01T09:10:01Z",
          outcome: "done",
          detail: "4200 tinybar quoted",
        },
        {
          name: "Spending approval",
          at: "2026-05-01T09:10:09Z",
          outcome: "done",
          detail: "Approved by the owner",
        },
        {
          name: "Worker execution",
          at: "2026-05-01T09:10:12Z",
          outcome: "done",
          detail: "2 rows returned in 3 seconds",
        },
        {
          name: "Payment receipt",
          at: "2026-05-01T09:10:20Z",
          outcome: "done",
          detail: "Sample receipt, not a real transaction",
        },
      ],
      receipt: {
        network: "hedera:mainnet",
        asset: "0.0.0",
        amount_atomic: "4200",
        recipient: "0.0.1000001",
        transaction_id: "0.0.1000002@1777626620.000000000",
      },
    },
  },
];

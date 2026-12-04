# NograOS Mission Control

A read-only desktop page for the device owner. For one order it shows what the
agent decided, why, when, at what estimated cost, and whether a payment was
confirmed. It runs on its own in a normal browser.

![Mission Control at 1366x768](docs/mission-control.png)

Lost connection, with the last data kept and marked stale:

![Runtime view after the connection was lost](docs/runtime-disconnected.png)

## Run it

Requires Node.js 20 or newer.

```sh
cd apps/mission-control
npm ci
npm run dev        # http://localhost:5173
npm test           # runs once and exits
npm run build      # type-checks, then writes dist/
```

## Market

Open **Market** in the header or visit `/?view=market`. The page reads `/contracts/services.json`, shows local requirements and public availability for each service, and links to the samples and contracts. Copy a command to run it from the repository root. The extraction example requires an admitted order and the matching local model alias. A launcher link with a valid `?order=` still opens Mission Control directly.

## What it reads

The input is the JSON that `nogra-intake` prints (see
[`contracts/order-v1.md`](../../contracts/order-v1.md)):

```json
{
  "order_id": "sample-001",
  "mission_id": "mission-sample-001",
  "status": "quoted",
  "guard": { "decision": "approved", "reason": "within_budget_and_deadline" },
  "steps": [{ "status": "quoted", "at_unix_s": 1796322775 }],
  "worker": null,
  "receipt": null,
  "quote": {
    "network": "hedera:mainnet", "asset": "0.0.0", "amount_atomic": "4200",
    "estimated_cost_atomic": "3500", "estimated_seconds": 3,
    "deadline_unix_s": 1796322835
  }
}
```

- **Open snapshot…** picks a local `.json` file. A file that is not valid JSON or
  lacks a required field shows a clear error and clears the mission that was
  open, so an old mission is never shown under the new file's name. **Back to
  demo samples** returns to the samples.
- The **Demo samples** list on the left holds the fixtures below. Every demo
  mission carries a *Demo data* label. The page never presents it as a live order.
- Times (`at_unix_s`, `deadline_unix_s`, in seconds) are shown in **UTC**.
- Amounts are strings and are formatted with `BigInt`, so values above 2^53 keep
  every digit. The exact string is shown too.
- Quote, payment and delivery are three separate rows. A settled payment never
  changes the delivery state. `pending_reconciliation` reads as waiting for
  confirmation; only `settled` reads as confirmed.
- No worker shows *Unassigned* and no receipt shows *No receipt*.
- A receipt whose `order_id` differs from the order is flagged as a mismatch and
  is not shown as payment for this order.
- An unknown `status` or guard reason code is shown neutrally with its raw value.
- Transaction IDs are plain text. No explorer links are made.

## Runtime order (latest status of one order)

Type an **Order ID** (1 to 64 ASCII letters, digits, `-` or `_`) and press **Open
order**. The page asks the runtime on the same origin:

```
GET /api/orders/{order_id}/snapshot
```

A successful answer is the same JSON that `nogra-intake` prints. Before anything
is drawn the answer is checked against the snapshot contract **and** its
`order_id` must equal the one requested. Nothing is guessed or filled in from
demo data.

- The source line shows `Runtime: <order id>` and the time of the **last
  successful** receive, in UTC.
- **Refresh** asks again for the same order.
- On a 404, a network error, an invalid body or an answer for a different order,
  the page shows a clear message and **Retry**.
- If a valid snapshot of the same order is already on screen, it stays, marked
  **Stale** with the time it was received. The next successful receive replaces
  it and removes the mark.
- Opening a different order ID clears the previous order's data first. A late
  answer for an earlier order, Demo sample or file never changes what is shown.

To read a saved order, build the interface with `npm run build` in this directory.
From the repository root run `python3 runtime/serve.py ./orders.sqlite3 --web-root apps/mission-control/dist`.
Open the printed URL, enter the ID of an admitted order and select **Open order**.
**Refresh** reads the latest stored snapshot. See the [order contract](../../contracts/order-v1.md#read-a-saved-mission)
for the admission command and HTTP response codes.

## Fixtures and where they come from

These hand-written fixtures follow the snapshot format in
`crates/nogra-intake/src/main.rs` at `11c5fe6`. The receipt shape follows
`receipt()` in `packages/payments/adapter.ts` at `7134ec2`. Transaction IDs and
recipients are made up.

| File | Origin |
| --- | --- |
| `quoted.json` | The sample snapshot from the task brief. Quote values match the contract's sample order. |
| `rejected-over-budget.json` | Same quote with the guard reason `over_budget`, the shape `nogra-intake` prints for a ceiling of 4199. |
| `rejected-deadline-too-short.json` | Same, with reason `deadline_too_short` and a 2 s window. |
| `awaiting-approval.json`, `payment-pending.json`, `delivered-settled.json` | Demo only. `nogra-intake` does not produce these states yet. |
| `receipt-mismatch.json` | Demo only. A receipt for `other-order` on a different order. |
| `large-amount.json` | Demo only. An amount of 9223372036854775807. |

To check against real output, from the repository root:

```sh
cargo run --locked -p nogra-intake -- ./mission-control-demo.sqlite3 contracts/examples/order.json > snapshot.json
```

Then open `snapshot.json` with **Open snapshot…**. Do not commit the SQLite file.

## Notes

- UI font: [Vazirmatn](https://github.com/rastikerdar/vazirmatn), SIL Open Font
  License 1.1, bundled in `public/fonts`.
- Built with React, TypeScript and Vite; tests use Vitest and Testing Library.

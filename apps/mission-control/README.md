# NograOS Mission Control

A read-only page that shows the device owner, at a glance, what order an agent
took, why it was allowed or refused to run it, and whether a payment receipt
exists. It runs on its own in a normal browser. Tauri packaging and device
connections are handled separately.

![Mission Control showing the delivered demo order](docs/mission-control.png)

## Run it

Requires Node.js 20 or newer.

```sh
cd apps/mission-control
npm ci
npm run dev        # http://localhost:5173
npm test           # render and unit tests
npm run build      # type-checks, then writes dist/
```

## Data

The page shows three clearly labelled **Demo** orders by default: awaiting
approval, rejected for exceeding the budget, and delivered with a sample
receipt. Everything in them is made up, including the receipt, and the page
says so. Demo data is never presented as a live sale.

To replace the input, serve a `snapshots.json` next to `index.html` containing
one snapshot or an array of them. Snapshots follow the mission snapshot in
[`contracts/order-v1.md`](../../contracts/order-v1.md):

```json
{
  "order_id": "demo-001",
  "mission_id": "mission-001",
  "worker": "acer",
  "status": "awaiting_approval",
  "guard": { "decision": "pending", "reason": "Awaiting spending approval" },
  "steps": [],
  "receipt": null
}
```

- `status` is `quoted`, `awaiting_approval`, `rejected` or `delivered`.
- `steps` is an ordered list of `{ name, at, outcome, detail? }`. `at` is an ISO
  timestamp or `null`; `outcome` is `done`, `failed`, `skipped` or `pending`.
- `receipt` is `null` or `{ network, asset, amount_atomic, recipient, transaction_id }`.
  `amount_atomic` must be a base-10 integer string.

Provided snapshots are validated. If the file is invalid the page shows a
warning and falls back to the demo data. Provided snapshots are not labelled
Demo.

## Notes

- UI font: [Vazirmatn](https://github.com/rastikerdar/vazirmatn), SIL Open Font
  License 1.1, bundled in `public/fonts`.
- Times are shown in UTC so a snapshot reads the same on every machine.

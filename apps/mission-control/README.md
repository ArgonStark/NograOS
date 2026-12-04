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

## Public wallet

Open **Wallet** from Market or visit `/?view=wallet`. The default build shows an unconfigured wallet. To publish an account, the deployment owner must first confirm their numeric Hedera mainnet account ID. Set `VITE_WALLET_ACCOUNT_ID` to that public ID and `VITE_WALLET_NETWORK` to `hedera:mainnet` in the build environment, then run `npm run build`. Vite embeds these public settings in the static site. Omit both to build the unconfigured view.

The page reads the configured account with a credential-free GET to the official mainnet Mirror Node and links to the same account on HashScan. It displays the exact native balance, the time the browser observed it, and the Mirror balance timestamp when available. Refresh repeats the read. An absent account, a Mirror outage and a wrong deployment network have separate messages. A numeric account ID alone cannot establish its network or ownership. [Hedera account endpoint](https://docs.hedera.com/api-reference/accounts/get-account-by-alias-id-or-evm-address)

## Public agent identity

From Market, open **Agent identity** or visit `/?view=identity`. This page reads the registration, owner and expiry of `nograos.eth` from the Ethereum mainnet ETHRegistry. It checks the ENSIP-26 context and A2A, MCP and web endpoint records through the Universal Resolver. Each read checks chain ID 1 and verifies the block hash again after all contract calls. **Refresh** starts a new read. RPC failures show an unavailable or unknown state. A previous successful read keeps its original block and timestamp.

The static site calls the public Ethereum RPC at `https://ethereum.publicnode.com` directly from the browser. The identity view needs no server credential or wallet. Published values appear as plain text with a 512 UTF-16 code unit limit. The browser only contacts the configured RPC to read the records. [ENS mainnet deployments](https://docs.ens.domains/learn/deployments/) · [Agent text records](https://docs.ens.domains/ensip/26/)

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

## Delivered result with its evidence

For a **runtime** order whose status is `delivered`, the delivery card has an
**Open delivered result** button. Only a click on it sends the request:

```
GET /api/orders/{order_id}/result
```

on the same origin, with the ID passed through `encodeURIComponent`. Nothing is
requested for Demo samples, opened files, orders that are not delivered, or an
order that is only paid. No document text goes to any third-party service.

The answer follows `contracts/examples/result.json`:

```json
{
  "order_id": "sample-001",
  "rows": [
    {"id": "notice", "answer": "09:00 on weekdays", "evidence": "The library opens at 09:00 on weekdays."},
    {"id": "poster", "answer": null, "evidence": null}
  ]
}
```

![Delivered result: one answered row and one without an answer](docs/result-rows.png)

- `order_id` must equal the order on screen, otherwise the result is not used.
- `rows` holds 1 to 16 rows with valid, unique `id`s. The submitted order is kept.
- `answer` and `evidence` are both non-empty text or both `null`. A row with
  `null`/`null` reads "No answer. This document did not answer the question."
  Broken bodies, wrong types, half-null rows and duplicate IDs show a clear error
  that names the field.
- The evidence quote is shown as plain text, exactly as received. It uses
  `dir="auto"`, keeps line breaks and wraps long words, so mixed Persian and
  English stays readable down to 320 px without sideways scrolling.
- Loading, 404 (the runtime answers 404 until delivery commits), network
  failure and invalid JSON are separate states with **Retry**. On any failure the
  order snapshot and its payment status stay on screen.
- Changing the order, picking a Demo sample or file, or an order leaving the
  `delivered` status clears the result and any earlier error. A late answer for
  an earlier request is ignored. A plain **Refresh** of the same delivered order
  keeps the result.

### Try it

```sh
npm test    # includes src/result.test.ts and src/App.result.test.tsx
```

Against a real runtime, start the page with the runtime's address so `/api/...`
is forwarded to it, then open an order that has been delivered:

```sh
python3 runtime/serve.py ./orders.sqlite3          # from the repository root
cd apps/mission-control
MISSION_RUNTIME=http://127.0.0.1:8765 npm run dev   # http://localhost:5173
```

The dev proxy sends the runtime's own `Host` header (`changeOrigin: true`). The
runtime accepts only a loopback `Host` on its own port and answers
`403 {"error":"invalid_host"}` to any other, and that check stays as it is.

### Smoke test against the real runtime

```sh
npm run smoke:runtime
```

It seeds a temporary database (one delivered and one queued order, all values
made up; the tables come from `runtime/delivery.py`), starts the real
`runtime/serve.py` and the Vite dev server on two free local ports, and then
checks that:

- the delivered order's snapshot and result answer 200 both directly and through
  Vite, with identical JSON and `order_id` `smoke-delivered`;
- an unknown order and a queued (undelivered) order's result answer 404 both ways;
- the runtime still refuses a foreign `Host` header with 403 `invalid_host`.

It needs Python 3.9 or newer on the PATH and exits 2 with a SKIP message if there
is none. With `changeOrigin: false` the Vite checks fail with `403 invalid_host`.
The seeder creates its database file exclusively: if the path already exists it
stops with an error and leaves that file untouched. `npm test` covers this too, and
skips that check when no Python is installed. The smoke test is separate from
`npm test`.

Test samples: `fixtures/result-contract-sample.json` is a copy of
`contracts/examples/result.json` at `54e646a`. The Persian long text, the
duplicate-ID, half-null and mismatched-order bodies are written inline in the
tests. They are made up, not output of the runtime.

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

## Brand and colour

The shared header links the NograOS mark to the product home from Mission Control, Market,
Agent identity and Wallet. The web mark is `public/brand/nogra-mark.svg`. The two favicon
formats live in `public/`. Colours are custom properties in `src/brand.css`; the fixed
`--nogra-midnight`, `--nogra-blue` and `--nogra-indigo` tokens are shared with the product home
and the desktop demo.

**Theme.** The first visit is dark. A choice the user makes explicitly wins over everything else,
including the operating system's colour preference: the Theme button in the header, or
`?theme=light` / `?theme=dark` in the address, is stored in the browser (`nogra-theme`) and used
on the next visit. The product home and the desktop demo are always dark. See `src/theme.ts`.

- Blue (`--accent`) is interaction: links, buttons, focus. In the dark theme it is the reference
  Nogra Blue `#3B82F6` with Midnight text on buttons; in the light theme it is darkened to
  `#1D4ED8` so white button text passes.
- Indigo marks AI capability: the Model context card (`.card-ai`). Indigo as text on dark uses
  `#818CF8`, because `#6366F1` alone is below 4.5:1 there.
- Success, needs approval and denied (`--good`, `--wait`, `--bad`) always appear with text.

`src/brand.test.tsx` reads the stylesheets and checks the WCAG contrast of every text and
control pair in both themes, that no rule has a hard-coded colour, that every variable used is
defined, and that the mark and favicon are present. `src/theme.test.tsx` covers the theme
choice. Use `?view=mission` for the console and `?order=ORDER_ID` for the launcher's direct
order route.

The routes are `/` (product home), `?view=desktop` (interactive desktop demo with its
Applications launcher), `?view=mission`, `?order=ORDER_ID`, `?view=market`, `?view=wallet` and
`?view=identity`. To capture them at 1366x768 and 1920x1080 (Chrome or Chromium needed):

```sh
npm run build
node scripts/capture-ui.mjs docs/brand
```

The files land in `docs/brand/`: the product home, the desktop demo with a terminal window and
with the Applications launcher open, Mission Control, Market and Wallet, dark, plus Mission
Control and Market in the light theme. They are captures of the browser build, not of a booted
GNOME session; see [os/branding/README.md](../../os/branding/README.md) for the desktop identity
and how the wallpapers and icons are installed.

## Notes

- UI font: [Vazirmatn](https://github.com/rastikerdar/vazirmatn), SIL Open Font
  License 1.1, bundled in `public/fonts`.
- Built with React, TypeScript and Vite; tests use Vitest and Testing Library.

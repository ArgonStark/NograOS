# NograOS treasury agent

The NograOS treasury agent reads live Hedera Mainnet state. It compares holding HBAR with several executable DeFi options and recommends one of them, with a reason and a limit for each. After the treasury owner approves, it executes that decision through SaucerSwap V1. It then reconciles the receipt, the router result and the account balances before and after.

The agent never holds a key in a file, in Git or in a message. The owner signs on their own machine or in their wallet. Every number in a decision comes from a public Mirror Node read that anyone can repeat.

## What it decides

The objective is USDC working capital for market operations, paid for with surplus HBAR above a reserve floor. At one Mirror block the agent observes:

- the treasury balance and its USDC link;
- both SaucerSwap venues for every candidate size;
- the Bonzo reserve.

It then compares these options:

| Option | How it is evaluated | Typical blocker |
| --- | --- | --- |
| Hold | Always available. It spends nothing. | It is the decision when the USDC target is already met. |
| SaucerSwap V1 HBAR → USDC | Pinned `getAmountsOut` quote, checked against the constant-product reserves | `net_below_floor`, `price_impact_limit`, `spend_limit`, `hbar_reserve_floor`, `usdc_not_associated` |
| SaucerSwap V2 HBAR → USDC (0.15% pool) | The V2 router itself, simulated from the treasury account at the same block: `multicall(exactInput, refundETH)` with no minimum. The public Mirror throttles QuoterV2. | Same as V1, plus `venue_price_divergence` |
| Bonzo Lend HBAR supply | `getReserveConfigurationData` for WHBAR on the Bonzo data provider | `reserve_frozen` (current state); otherwise `objective_requires_usdc` |

The agent reasons in three steps:

1. **How much.** With `--target-usdc`, it computes the shortfall from the live USDC balance. It then works out the HBAR that V1 needs to guarantee that output after slippage (`getAmountsIn`, rounded up to a whole HBAR), and quotes that size on both venues at the same block. When the balance already meets the target, it holds with `usdc_target_met`. Without a target, it compares the sizes the operator lists.
2. **Where.** For each size it compares the guaranteed output (`minimum_out`) on V1 and V2 and picks the better venue. It reports the gain over the other venue as `best_execution`. If the two venues disagree by more than 150 bps for the same size, it treats both quotes as suspect and blocks that size (`venue_price_divergence`), which guards against a manipulated or broken pool.
3. **Whether.** Each venue and size must pass every owner limit below. It selects the smallest eligible size that covers the shortfall, or the smallest eligible size when there is no target. If nothing qualifies, it holds and lists every reason.

[treasury-paths-assessment.md](treasury-paths-assessment.md) records why SaucerSwap is the live path, why Bonzo is blocked, and why the first-sale recovery path is not a DeFi action.

## Decision logic

For each size `a` (tinybar), with V1 reserves `R_hbar` and `R_usdc`, the V2 pool price `sqrtPriceX96`, and the Mirror gas price `g` (tinybar per gas) read at block `B`:

```
mid_v1     = a × R_usdc / R_hbar
mid_v2     = a × 2^192 / sqrtPriceX96²                  V2 pool slot0 (token0 = USDC)
out_v1     = a(1−0.003) × R_usdc / (R_hbar + a(1−0.003))  must equal the router's getAmountsOut
out_v2     = simulated V2 router output at block B
cost_bps   = ceil((mid − out) × 10000 / mid)            against the venue's own mid, fee included
impact_bps = cost_bps − venue fee bps (30 on V1, 15 on V2)
min_out    = ceil(out × (10000 − max_slippage_bps) / 10000)
fee        = gas_limit × g                              260k gas on each venue; the policy cap if g is unknown
net        = min_out − ceil(fee × R_usdc / R_hbar)      venues are ranked by net
divergence = |out_v1 − out_v2| × 10000 / max(out_v1, out_v2)
eligible   ⇔ net ≥ min_net_usdc
            ∧ impact_bps ≤ max_price_impact_bps
            ∧ fee ≤ max_network_fee
            ∧ divergence ≤ 150
            ∧ a + max_network_fee ≤ max_total_debit
            ∧ balance − (a + max_network_fee) ≥ reserve_floor
            ∧ pool reserves ≥ policy minimums
            ∧ quote age ≤ max_quote_age_seconds
            ∧ the treasury account is already linked to USDC
```

The size and account limits are checked separately from each quote. A rejected V1 quote therefore never lets the other venue skip them. `best_execution` compares only eligible venues, net of each venue's own fee. A size that the treasury cannot pay for is not simulated on V2, and a failed simulation for one size leaves the other sizes quoted.

The intent deadline is the earlier of `quote time + max_quote_age_seconds` and `now + intent_ttl_seconds`.

Observed on 2026-12-05 at block `103163444` with [the example policy](examples/treasury-agent-policy.example.json), a public USDC-linked account (read-only) and `--target-usdc 1500000`:

```
Target 1.500000 USDC · shortfall 1.500000 · needs about 35 HBAR

Option                         Size HBAR   Min USDC     Net USDC   Cost bps  Status    Reasons
  hold                                  —          —            —         —  available no_spend
  saucerswap_v1_hbar_to_usdc           10   0.438785     0.416819        31  blocked   net_below_floor
  saucerswap_v2_hbar_to_usdc           10   0.440750     0.418784        16  blocked   net_below_floor
  saucerswap_v1_hbar_to_usdc           20   0.877568     0.855602        31  eligible  policy_limits_met
  saucerswap_v2_hbar_to_usdc           20   0.881500     0.859534        16  eligible  policy_limits_met
  saucerswap_v1_hbar_to_usdc *         35   1.535737     1.513771        31  eligible  policy_limits_met
▶ saucerswap_v2_hbar_to_usdc *         35   1.542625     1.520659        15  SELECTED  policy_limits_met
  bonzo_supply_hbar                     —          —            —         —  blocked   reserve_frozen

Decision: swap 35 HBAR on saucerswap-v2 for at least 1.542625 USDC (covers_usdc_shortfall, best_execution_across_venues, owner_approval_required).
Best execution: saucerswap-v2 beats saucerswap-v1 by 0.006888 USDC guaranteed.
```

The best venue changes with the market. Twelve minutes earlier, the same command chose V1.

## Market events agent

`treasury-events.ts` is a second agent that reads what is happening, and what is about to happen, on Hedera and across the crypto market. It never trades. It can only make the treasury agent more careful: tighten its limits, defer a swap, halt every swap, or ask it to act before a known event.

| Source | What it reads |
|---|---|
| status.hedera.com | network and per-node status, open incidents, scheduled maintenance |
| status.circle.com | USDC on Hedera (other chains are recorded as `ignored`) |
| Google News, Cointelegraph and the Hedera blog (RSS) | headlines about Hedera, SaucerSwap, USDC and Bonzo, and about Bitcoin, Ether, stablecoins, exchanges and the crypto market |
| CoinGecko | 24 h moves of BTC, ETH, HBAR and total crypto market value; USDC and USDT prices |
| alternative.me | Crypto Fear & Greed index |
| Forex Factory weekly calendar, federalreserve.gov | high-impact US releases (CPI, payrolls, FOMC) and FOMC decision dates |
| SaucerSwap V1 pool, via Mirror | HBAR/USDC now, one hour ago and one day ago, each at its own block |
| operator calendar (optional) | known events: unlocks, upgrades, announcements ([example](examples/treasury-events-calendar.example.json)) |

The classifier is deterministic and auditable: every signal carries the rule that produced it.

| Signal | Severity |
|---|---|
| hack, exploit or drain headline about SaucerSwap, Hedera or USDC (48 h) | critical |
| USDC depeg headline | critical |
| network component in outage, or network maintenance in progress | critical |
| HBAR move ≥ 10% in 1 h or ≥ 25% in 24 h on-chain | critical |
| BTC, ETH or total crypto market value ≥ 25% in 24 h | critical |
| USDC ≥ 2% off its peg, USDT ≥ 5% | critical |
| SaucerSwap HBAR price ≥ 10% away from the market price | critical |
| from 15 minutes before to 30 minutes after a high-impact US release or FOMC decision | critical |
| BTC, ETH or total crypto market value ≥ 5% in 24 h | elevated |
| USDC ≥ 0.5% off its peg, USDT ≥ 1%; pool ≥ 3% away from the market | elevated |
| Fear & Greed ≤ 10 or ≥ 90 | elevated |
| a hack at a major exchange, or a stablecoin depeg headline other than USDC | elevated |
| a high-impact US release or FOMC decision within 24 h | elevated |
| network maintenance or a calendar event within 24 h | elevated |
| HBAR move ≥ 2% in 1 h or ≥ 5% in 24 h on-chain | elevated |
| a price headline the data confirms (same direction, at least half the size): HBAR against the pool, the market against BTC | elevated |
| a price headline the chain does not confirm, forecasts, price targets | info / dropped |
| a degraded or soon-maintained node | info, and that node is not used for submission |

Posture:

- **halt** (any critical signal): every swap is held with `market_event_halt`. The executor re-scans before signing, so a halt that appears after approval still stops the swap.
- **cautious** (any elevated signal, or the Hedera status page, the chain or market prices unreadable): slippage and impact limits drop to 25 bps and quote age and TTL to 30 s. A swap without a USDC shortfall is deferred with `deferred_by_market_events`; a real shortfall is still covered, inside the tighter limits.
- **act before the event**: with a known event ahead (network maintenance, a US release, FOMC, a calendar entry) and a real shortfall, the proposal carries `execute_before_event`.
- **normal**: no change.

Events older than 10 minutes block the swap (`market_events_stale`). The scan, the posture and the effective policy are stored in the evidence and covered by its hash.

Observed on 2026-12-05 at block `103163999`, a day when the whole crypto market fell; same account and `--target-usdc 1500000 --events`:

```
Market: CAUTIOUS (market_move_bitcoin_24h, market_move_ethereum_24h, market_move_crypto_market_24h, extreme_fear, ...)
  crypto 24h: BTC -15.5% · ETH -16.5% · total -15.3% · Fear & Greed 9 · USDC 0.9995 · USDT 0.9991
   ! BTC -15.45% over 24h [market_move_bitcoin_24h]
   ! Fear & Greed index 9 [extreme_fear]
   ! Why is Hedera price down 7.8% today? - Traders Union [price_claim_-7.8pct_corroborated_onchain]
  submission avoids nodes 0.0.14, 0.0.28, 0.0.39
  limits tightened: max_slippage_bps 50→25, max_price_impact_bps 50→25, intent_ttl_seconds 60→30
...
Decision: swap 34 HBAR on saucerswap-v2 for at least 1.516589 USDC (covers_usdc_shortfall, tightened_by_market_events, ...).
```

Without a target, the same market gave `hold (deferred_by_market_events)`. Hedera itself was quiet apart from three degraded nodes; the caution came from the wider market. A Circle incident on other chains that day was recorded as `not_usdc_on_hedera`, and the FOMC decision on 2026-12-09 was listed as the next macro event.

## Architecture

```
 Mirror Node (public, read-only)
   │  blocks · contracts/call · accounts · tokens
   ▼
 treasury-observer.ts ──► treasury-agent.ts ──► evidence.json  (report + evidence_sha256 + intent_sha256)
   quotes, pool, balance,     hold vs sizes vs Bonzo
   USDC link, Bonzo flag      smallest eligible size
                                             │ owner types the first 12 hex of intent_sha256
                                             ▼
                              treasury-executor.ts approve ──► approval.json (bounds, 30 s–15 min, nonce, owner signature)
                                             │
                              treasury-executor.ts prepare ──► re-observe, re-decide inside the bounds,
                                             │                 build the transaction, simulate the exact
                                             │                 calldata on Mirror, write journal + bytes
                                             ▼
                         owner signs (wallet) │ or execute with HEDERA_TREASURY_KEY on the owner's machine
                                             ▼
                              treasury-executor.ts submit  ──► payer signature check against the Mirror key,
                                             │                 one-time journal claim, ContractExecute on
                                             │                 SaucerSwapV1RouterV3 0.0.3045981
                                             ▼
                              treasury-reconcile.ts        ──► receipt, router amounts, USDC Transfer log,
                                                               fee cap, debit and balances before and after
```

| File | Role |
| --- | --- |
| `treasury-mirror.ts` | Pins the factory, pair, reserves and router quotes to one Mirror block |
| `treasury-observer.ts` | Adds the treasury account, its USDC relationship, the shortfall size and the Bonzo WHBAR reserve flag |
| `treasury-venues.ts` | SaucerSwap V2: `multicall(exactInput, refundETH)` encoding, result decoding and simulated quotes |
| `treasury-decision.ts`, `treasury-mandate.ts` | Constant-product check and policy limits for one size, and the size comparison |
| `treasury-agent.ts` | Option table across venues and sizes, selection and evidence hashes. CLI `decide`, `explain`, `watch` |
| `treasury-executor.ts` | `approve`, `prepare`, `submit`, `execute`, simulation, signature gate and journal |
| `treasury-reconcile.ts` | Panel-ready reconciliation report with a HashScan link |

### Safety properties

- **Owner approval binds bounds, not a stale quote.** The approval fixes the payer, recipient, venue and router, size, approved minimum output and maximum debit. Execution re-decides on the approved venue only, so a later price change never moves the swap to another router. Each of these must equal the intent in the hashed evidence, and the approval may live 30 to 900 seconds. Execution re-quotes, and the new quote may only tighten those bounds (`price_below_approval`, `spend_above_approval`, `route_changed`).
- **Authenticated approval.**
  - A recomputed hash alone does not authenticate an approval.
  - **Automatic signing:** `execute` signs automatically with the owner key. It therefore requires an `owner_signature`: the payer key signing the approval hash, checked against the key published on Mirror. `approve` adds it when `HEDERA_TREASURY_KEY` is set in the owner's shell.
  - **Wallet path:** the owner's wallet signature on the transaction itself is the authentication.
- **Simulation before signature.** `prepare` runs the exact calldata, value and sender through Mirror `contracts/call`. A revert stops the run, and the router's revert reason is kept after a character whitelist. Signed bytes are accepted only for a prepared transaction whose simulation succeeded.
- **Signature gate.** `submit` refuses bytes that the payer key published on Mirror did not sign for every node body. Threshold and key-list accounts are refused.
- **Replay protection.**
  - Before submission, a claim marker named after the approval hash is created exclusively in one fixed directory, and it is never removed. The directory is `~/.nograos/treasury-claims`, or `NOGRAOS_TREASURY_STATE`.
  - A second journal file, a deleted journal or a rerun therefore cannot submit the same approval again.
  - A crash or timeout consumes the approval rather than retrying it.
  - The router `deadline` and the Hedera transaction ID bound the transaction itself.
- **Fail closed.**
  - A Mirror error, timeout, oversized response, inconsistent pair or missing USDC link produces `hold`, never a quote.
  - Reconciliation re-verifies the evidence and the approval, and checks that the prepared transaction stays within the approved bounds.
  - It ignores `DUPLICATE_TRANSACTION` rows and staking payouts when it checks the debit.

## Setup

Use Node 22.18 or later, or Node 24.2 or later (`import.meta.main`).

```sh
npm ci --prefix packages/payments --no-audit --no-fund
cd packages/payments
npm test
```

The treasury account must be a single-key ED25519 or ECDSA account that is already associated with USDC (`0.0.456858`). A free automatic-association slot is not enough: associating inside the swap needs about four times the gas. The agent reports `usdc_not_associated` until the link exists.

Some networks receive `403` from `mainnet-public.mirrornode.hedera.com`. The agent then holds with `provider_unavailable`. Run it from a network that can reach the public Mirror.

## Run

```sh
# 0. Optional: what the market events agent sees right now. Exit 0 normal, 1 cautious, 3 halt.
node treasury-events.ts scan [--calendar examples/treasury-events-calendar.example.json]

# 1. Observe and decide (read-only). Exit 0 = proposal, 1 = hold.
node treasury-agent.ts decide examples/treasury-agent-policy.example.json 0.0.ACCOUNT \
  --target-usdc 1500000 --events 1000000000 2000000000 > evidence.json
node treasury-agent.ts explain evidence.json          # option table and reasons
#    Or keep watching the market and stop at the first proposal (the owner still approves):
node treasury-agent.ts watch examples/treasury-agent-policy.example.json 0.0.ACCOUNT \
  --every 30 --out evidence.json --target-usdc 1500000 --events

# 2. Owner reviews the option table and approves by typing the intent prefix (TTL 30–900 s).
#    With HEDERA_TREASURY_KEY set, the approval also carries the owner signature that execute requires.
node treasury-executor.ts approve evidence.json <first 12 hex of intent_sha256> 600 > approval.json

# 3a. Wallet path: build unsigned bytes, sign them in the wallet, then submit the signed bytes.
node treasury-executor.ts prepare evidence.json approval.json journal.jsonl unsigned.b64
node treasury-executor.ts submit  evidence.json approval.json journal.jsonl signed.b64

# 3b. Owner machine path: key only in the environment of the owner's own shell, approval signed in step 2.
HEDERA_TREASURY_KEY=… node treasury-executor.ts execute evidence.json approval.json journal.jsonl

# 4. Reconcile receipt and balances. Exit 0 = reconciled.
node treasury-reconcile.ts evidence.json approval.json journal.jsonl > reconciliation.json
```

`reconciliation.json` is the panel record. It holds the status (`reconciled`, `pending`, `failed_on_chain`, `mismatch` or `provider_unavailable`), the HashScan link, the charged fee, HBAR debited, USDC received against both minimums, balances before and after, and each check by name.

The approved USDC target is checked against the latest treasury balance during preparation and before submitting separately signed bytes. An already-funded or unverifiable target blocks the swap. Re-observation keeps the exact approved amount and venue.

If the decision used `--calendar EVENTS.json`, supply the same file with `--calendar EVENTS.json` to `prepare`, `execute`, and `submit`. The evidence binds the calendar contents by hash. A missing or changed file blocks execution. Generate new evidence and approval after a calendar change.

The router deadline is bounded by the quote, the approval expiry, and the next event identified during preparation. Both the swap and approval deadlines are checked again after signature verification and immediately before submission. The example policy allows at most 60 seconds for wallet signing.

## Sources

- SaucerSwap contract deployments: <https://docs.saucerswap.finance/developers/contracts>
- SaucerSwap V1 swap HBAR for tokens: <https://docs.saucerswap.finance/developers/v1/swap/swap-hbar-for-tokens>
- SaucerSwap V1 swap quote: <https://docs.saucerswap.finance/developers/v1/swap/swap-quote>
- Bonzo Lend contracts: <https://docs.bonzo.finance/hub/developer/bonzo-lend/lend-contracts>
- Bonzo Lend data API: <https://docs.bonzo.finance/hub/developer/bonzo-lend/lend-data-api>
- Hedera Mirror Node REST API: <https://docs.hedera.com/hedera/sdks-and-apis/rest-api>

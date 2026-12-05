# NograOS treasury agent

The NograOS treasury agent reads live Hedera Mainnet state. It compares holding HBAR with several executable DeFi options and recommends one of them, with a reason and a limit for each. After the treasury owner approves, it executes that decision through SaucerSwap V1. It then reconciles the receipt, the router result and the account balances before and after.

The agent never holds a key in a file, in Git or in a message. The owner signs on their own machine or in their wallet. Every number in a decision comes from a public Mirror Node read that anyone can repeat.

## What it decides

The objective is USDC working capital for market operations, paid for with surplus HBAR above a reserve floor. The agent evaluates these options at the same Mirror block:

| Option | How it is evaluated | Typical blocker |
| --- | --- | --- |
| Hold | Always available. It spends nothing and leaves no USDC. | — |
| SaucerSwap V1 HBAR → USDC, up to 4 sizes | Pinned `getAmountsOut` quote, pool reserves and the treasury balance, checked against the owner policy | `net_below_floor`, `price_impact_limit`, `spend_limit`, `hbar_reserve_floor`, `usdc_not_associated` |
| Bonzo Lend HBAR supply | `getReserveConfigurationData` for WHBAR on the Bonzo data provider | `reserve_frozen` (current state); otherwise `objective_requires_usdc` |

It selects the smallest swap size that meets every limit. That size reaches the USDC floor while committing the least HBAR and the least price impact. If no size qualifies, the decision is `hold` and the report lists every reason. [treasury-paths-assessment.md](treasury-paths-assessment.md) records why SaucerSwap V1 is the live path, why Bonzo is blocked, and why the first-sale recovery path is not a DeFi action.

## Decision logic

For each size `a` (tinybar), with pool reserves `R_hbar` and `R_usdc` read at block `B`:

```
a_fee      = a × (10000 − 30)                         SaucerSwap V1 fee, 30 bps
quote      = a_fee × R_usdc / (R_hbar × 10000 + a_fee)  must equal the router's getAmountsOut
impact_bps = ceil(a_fee × 10000 / (R_hbar × 10000 + a_fee))
min_out    = ceil(quote × (10000 − max_slippage_bps) / 10000)
fee_usdc   = ceil(max_network_fee × R_usdc / R_hbar)
net        = min_out − fee_usdc
eligible   ⇔ net ≥ min_net_usdc
            ∧ impact_bps ≤ max_price_impact_bps
            ∧ a + max_network_fee ≤ max_total_debit
            ∧ balance − (a + max_network_fee) ≥ reserve_floor
            ∧ pool reserves ≥ policy minimums
            ∧ quote age ≤ max_quote_age_seconds
            ∧ the treasury account can receive USDC
```

The quote must match the constant-product formula, or the agent holds with `quote_reserve_mismatch`. The intent deadline is the earlier of `quote time + max_quote_age_seconds` and `now + intent_ttl_seconds`.

Observed on 2026-12-05 at block `103162634` with [the example policy](examples/treasury-agent-policy.example.json) and sizes 10, 20 and 40 HBAR:

| Option | Status | Reason | Minimum out | Net at limits |
| --- | --- | --- | --- | --- |
| Hold | available | no_spend | — | — |
| Swap 10 HBAR | blocked | net_below_floor | 0.440585 USDC | 0.396171 USDC |
| Swap 20 HBAR | **selected** | policy_limits_met | 0.881168 USDC | 0.836754 USDC |
| Swap 40 HBAR | eligible | policy_limits_met | 1.762327 USDC | 1.717913 USDC |
| Bonzo supply | blocked | reserve_frozen | — | — |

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
| `treasury-observer.ts` | Adds the treasury account, its USDC relationship and the Bonzo WHBAR reserve flag |
| `treasury-decision.ts`, `treasury-mandate.ts` | Constant-product check and policy limits for one size, and the size comparison |
| `treasury-agent.ts` | Option table, selection and evidence hashes. CLI `decide` |
| `treasury-executor.ts` | `approve`, `prepare`, `submit`, `execute`, simulation, signature gate and journal |
| `treasury-reconcile.ts` | Panel-ready reconciliation report with a HashScan link |

### Safety properties

- **Owner approval binds bounds, not a stale quote.** The approval fixes the payer, recipient, router, size, approved minimum output and maximum debit. Each of these must equal the intent in the hashed evidence, and the approval may live 30 to 900 seconds. Execution re-quotes, and the new quote may only tighten those bounds (`price_below_approval`, `spend_above_approval`, `route_changed`).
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

The treasury account must be a single-key ED25519 or ECDSA account. Before the first swap it needs a USDC (`0.0.456858`) association or a free automatic-association slot. The agent reports `usdc_not_associated` until then.

Some networks receive `403` from `mainnet-public.mirrornode.hedera.com`. The agent then holds with `provider_unavailable`. Run it from a network that can reach the public Mirror.

## Run

```sh
# 1. Observe and decide (read-only). Exit 0 = proposal, 1 = hold.
node treasury-agent.ts decide examples/treasury-agent-policy.example.json 0.0.ACCOUNT \
  1000000000 2000000000 4000000000 > evidence.json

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

The prepared transaction must be signed and submitted before its router deadline, which is at most `intent_ttl_seconds` after preparation. The example policy allows 60 seconds for wallet signing.

## Sources

- SaucerSwap contract deployments: <https://docs.saucerswap.finance/developers/contracts>
- SaucerSwap V1 swap HBAR for tokens: <https://docs.saucerswap.finance/developers/v1/swap/swap-hbar-for-tokens>
- SaucerSwap V1 swap quote: <https://docs.saucerswap.finance/developers/v1/swap/swap-quote>
- Bonzo Lend contracts: <https://docs.bonzo.finance/hub/developer/bonzo-lend/lend-contracts>
- Bonzo Lend data API: <https://docs.bonzo.finance/hub/developer/bonzo-lend/lend-data-api>
- Hedera Mirror Node REST API: <https://docs.hedera.com/hedera/sdks-and-apis/rest-api>

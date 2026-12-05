# Treasury liquidity guard

The market keeps an HBAR reserve for fees. When an operator needs USDC working capital, the guard evaluates converting an exact, capped amount of excess HBAR into native Hedera USDC. SaucerSwap V1 provides the immediate conversion and includes a 30 bps swap fee in the single-hop quote. Bonzo Lend supplies an existing asset to a same-asset pool at a variable yield. Obtaining USDC against HBAR there would add a collateralized borrowing position with utilization and withdrawal constraints. That does not serve this immediate-conversion objective. [SaucerSwap V1](https://docs.saucerswap.finance/protocol/saucerswap-v1), [Bonzo supply rates](https://docs.bonzo.finance/hub/bonzo-lend/apys-and-incentives), [Bonzo withdrawal](https://docs.bonzo.finance/hub/bonzo-lend/bonzo-lend-quickstart/withdraw-assets).

## Run

From `packages/payments`, with Node 24.1 or later and package dependencies installed:

```sh
npm ci --no-audit --no-fund
node treasury-quote.ts live examples/treasury-policy.example.json
node treasury-quote.ts live examples/treasury-policy.example.json 103138743
node --test --test-isolation=none treasury-quote.test.ts
npm test
```

Exit 0 yields an expiring proposal for owner review. Exit 1 yields `hold` with reason codes, including liquidity, reserve, net proceeds, freshness, and provider failures. Exit 2 indicates invalid local input or command usage. The optional block number re-reads historical facts with the current clock and an expired quote still yields `hold`. Offline `fixture POLICY.json OBSERVATION.json NOW_MS` accepts the same observation field names as the report and takes an explicit evaluation time. The CLI test creates disposable fixture files and runs that command for both outcomes.

Copy the example policy locally to set approved limits. Atomic amounts are canonical decimal strings in tinybar for HBAR and millionths for USDC. `available_tinybar` is the operator's uncommitted balance estimate and `recipient` is the locally approved Hedera account. Both are `null` in the example and each independently prevents a proposal. `max_total_debit_tinybar` includes the maximum network fee. `reserve_floor_tinybar` applies after that debit. The two pool minima and the maximum curve price impact gate liquidity. The maximum slippage sets the minimum transfer output. `min_net_usdc_atomic` is the operator's minimum acceptable proceeds for this exact input. Keep a configured policy and reports containing its account or balance local.

### Compare several amounts

```sh
node treasury-mandate.ts examples/treasury-policy.example.json 2500000000 5000000000 10000000000
```

The mandate checks up to four distinct amounts in tinybar. All quote simulations share a single Mainnet block and pool observation. The report explains each candidate and proposes only the smallest amount that meets the same reserve, fee, slippage and net proceeds limits. A `hold` report lists the applicable reasons. `evidence_sha256` covers the UTF-8 bytes of `JSON.stringify(report)` and ties the proposed allocation to the observations and policy in the report. The output is read-only and the intended owner approval and signature flow is separate.

## Evidence and calculations

Observations come from the public Hedera Mainnet Mirror Node. The CLI pins the block number, hash, and end timestamp, asks the published factory for the fixed WHBAR/USDC pool, and checks both pool token addresses. It reads `getReserves` and the RouterV3 `getAmountsOut` for the same block. It uses fixed read-only EVM methods on the Mirror Node's `POST /api/v1/contracts/call` simulation endpoint with `estimate: false`. All network reads share an eight-second deadline, reject redirects and cap each response body at 16 KiB. This trusts the public Mirror Node's indexed view and can return `hold` during index lag or outages. [Mirror API](https://mainnet-public.mirrornode.hedera.com/api/v1/docs/), [SaucerSwap deployments](https://docs.saucerswap.finance/developers/contracts), [router quote](https://docs.saucerswap.finance/developers/v1/swap/swap-quote), [native USDC](https://www.circle.com/multi-chain-usdc/hedera).

The arithmetic checks that the quote equals the constant-product output from the observed reserves and documented fee. Curve impact is measured against the fee-adjusted marginal price before atomic rounding. The guard rounds the slippage-adjusted minimum output up to an atomic unit and subtracts the operator's network fee cap, converted to USDC at the pool's pre-trade spot price and rounded up. The result is a conservative estimate against the supplied policy. Execution costs, token fees, proceeds and the recipient's ability to receive are subject to approval checks. The quote already includes the swap fee and curve impact.

### Observed Mainnet run

On 2026-12-05 at 04:56:56 Tehran time, the example asked for a quote on 100 HBAR. Block [103138743](https://mainnet-public.mirrornode.hedera.com/api/v1/blocks/103138743) closed at `1796434012.249596104` with hash `0x852742dcca3dfca0fdf5a1ba0a0112c79825e47395dc4979a65bc41f2b9a4945e9ded2344e9b6c86a8004f4bb05d2ee8`.

| Source | Measure | Value |
|---|---|---:|
| Mirror at this block | Pool reserve in WHBAR | 4,171,093.96535165 |
| Mirror at this block | Pool reserve in USDC | 180,285.026267 |
| Mirror at this block | Router quote in USDC | 4.309178 |
| Example policy | Slippage / max network fee | 50 bps / 1 HBAR |
| Example policy | Minimum net proceeds | 4.250000 USDC |
| Calculation | Minimum output after slippage | 4.287633 USDC |
| Calculation | Fee cap converted at spot | 0.043223 USDC |
| Calculation | Net at limits / difference from floor | 4.244410 / −0.005590 USDC |

Decision `hold` with `net_below_floor`, `treasury_balance_unavailable` and `recipient_unconfigured`. The pinned historical replay returned the same observation and `stale_quote`.

### Offline fixture

Synthetic reserves yield a 9.969006 USDC quote and a 9.819161 USDC net estimate at the same slippage and fee caps. At a 9.700000 USDC floor and with fixture balance and recipient configured, the CLI returns a fixture-only intent. Raising the floor to 9.900000 produces a nominal surplus of 0.069006 USDC and a net shortfall of 0.080839 USDC, so the CLI returns `hold`. Other fixtures cover stale and future timestamps, falling reserves, quote mismatches, provider failures and a stalled response body.

## Execution approval

The proposal carries the network, exact asset IDs, fixed route, input amount, maximum debit, minimum output, recipient, deadline, and quote block hash. For a live action, Lead and the wallet owner must approve a current intent, independently confirm route and asset IDs, fee estimate and HBAR balance, and verify recipient ownership and USDC association. Re-read liquidity and quote before signing and require the execution layer to enforce amount, deadline, fee cap and minimum output. The wallet owner controls signing and submission. A successful consensus receipt tied to that approved intent is the remaining evidence for the DeFi action. ETHGlobal's Smartest DeFi Agent track requires an executed action on Hedera testnet or Mainnet. [ETHGlobal judging criteria](https://ethglobal.com/events/agenticmarkets/prizes#hedera).

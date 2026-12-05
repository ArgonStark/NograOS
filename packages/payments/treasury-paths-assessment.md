# Hedera DeFi path assessment

This note records which Hedera Mainnet DeFi paths the NograOS treasury agent can act on today. Every claim below comes from an official protocol page or a public Mirror Node read that anyone can repeat without an account or key. The base is the pinned source `e8f20f3221035cdafcebaafefbc0d95b66ee1da3`. Reads were taken on 2026-12-05 between 15:40 and 15:43 UTC.

| Path | Protocol status | Agent status |
| --- | --- | --- |
| SaucerSwap V1 HBAR → USDC through `SaucerSwapV1RouterV3` | Active. Swaps succeed minutes apart. | Executable after owner approval. This is the first real action. |
| Bonzo Lend supply of HBAR or USDC | WHBAR, USDC and HBARX reserves are frozen at 100% utilization. Every one of the last 100 LendingPool calls reverted. | Observed and shown as a blocked option. Not executable. |
| Recovery (`first-sale-recovery`) | A market order and payment rehearsal, not a DeFi protocol. | Out of scope for the DeFi action. It stays on the payment verification track. |

## SaucerSwap V1

The name `RouterV3` refers to the third revision of the V1 AMM router. It is not the SaucerSwap V3 order book. The contracts page lists `SaucerSwapV1RouterV3` `0.0.3045981` as the current V1 router for swaps and liquidity. It marks RouterV1 `0.0.1062787` and RouterV2 `0.0.1461860` as deprecated. [Contract deployments](https://docs.saucerswap.finance/developers/contracts)

| Item | Value | Source |
| --- | --- | --- |
| Router | `0.0.3045981` (`0x…2e7a5d`), not deleted | Contracts page, Mirror `/contracts/0.0.3045981` |
| Factory | `0.0.1062784` (`0x…103780`), not deleted | Contracts page, Mirror `/contracts/0.0.1062784` |
| Pair WHBAR/USDC | `0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d` | `getPair` on the factory at the quote block |
| Path | WHBAR `0.0.1456986` → USDC `0.0.456858` (6 decimals) | [Swap HBAR for tokens](https://docs.saucerswap.finance/developers/v1/swap/swap-hbar-for-tokens) |
| Action | `swapExactETHForTokens(amountOutMin, path, to, deadline)` payable in tinybar | Same page |
| Recipient precondition | `to` must already be associated with USDC, or the call fails with `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT` | Same page |
| Quote | `getAmountsOut` through Mirror `POST /api/v1/contracts/call`, no gas | [Swap quote](https://docs.saucerswap.finance/developers/v1/swap/swap-quote) |

Live state:

- The latest router results include `swapExactETHForTokens` (`0x7ff36ab5`), `swapExactTokensForTokens` and `swapExactTokensForETH` between 15:40 and 15:42 UTC.
- Three recent `swapExactETHForTokens` calls used 143,091 to 205,202 gas.
- At block `103162199`, a pinned quote for 100 HBAR returned 4.436848 USDC.
- At that block the pool held 4,111,282.50 HBAR and 182,964.71 USDC. Price impact was 1 bps.
- The existing guard returned `hold` only for `treasury_balance_unavailable` and `recipient_unconfigured`. Its economic checks passed.

## Bonzo Lend

Bonzo publishes its Mainnet contracts on [Lend Contracts](https://docs.bonzo.finance/hub/developer/bonzo-lend/lend-contracts):

- LendingPool `0.0.7308459`
- WETHGateway `0.0.7308485`
- AaveProtocolDataProvider `0.0.7308483`

Supplying HBAR would go through the gateway into the WHBAR reserve.

- `getReserveConfigurationData` (`0x3e150141`) on the data provider at block `103162178` returned `isActive=1, isFrozen=1` for WHBAR and for USDC. An Aave v2 frozen reserve rejects new deposits and borrows.
- The public [Lend Data API](https://docs.bonzo.finance/hub/developer/bonzo-lend/lend-data-api) at its documented staging host reports the same freeze, with 100% utilization and zero available liquidity for WHBAR, USDC and HBARX. The production host did not return JSON.
- The last 100 LendingPool results run from 2026-07-13 to 2026-12-01. All 100 reverted: 69 borrows and 31 deposits, with reason string `"64"`. The last WETHGateway call was on 2026-05-07.

The agent reads the reserve flag at the same block as the swap quote. It reports Bonzo supply as `blocked: reserve_frozen`. Earlier objective analysis also still holds: lending yields a variable rate on the same asset and does not produce USDC working capital without a collateralized borrow. See [treasury-liquidity-guard.md](treasury-liquidity-guard.md).

## Recovery

`deploy/web/first-sale-recovery.md` and `runtime/test_first_sale_recovery.py` rehearse one market order from A2A discovery through checkout and delivery, with a fixture verifier and settlement. It is a commerce path with HBAR payment verification. It is not a DeFi protocol action and cannot satisfy the track requirement on its own. It is tracked on the HBAR verification PRs (#94, #168).

## Reach of the public Mirror Node

`mainnet-public.mirrornode.hedera.com` answered `403` with an HTML page to one operator network, while it answered `200` elsewhere. The reader maps that to `provider_unavailable` and the agent holds. Operators behind such a block need a Mirror Node they can reach. The agent never treats that failure as a quote.

## Reproduce

```sh
npm ci --prefix packages/payments --no-audit --no-fund
cd packages/payments
node treasury-quote.ts live examples/treasury-policy.example.json
curl -s https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/0.0.3045981/results?limit=5\&order=desc
curl -s -X POST https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/call \
  -H 'content-type: application/json' \
  -d '{"to":"0x78feDC4D7010E409A0c0c7aF964cc517D3dCde18","data":"0x3e1501410000000000000000000000000000000000000000000000000000000000163b5a","estimate":false}'
```

In the last command, word 10 of the result is `isFrozen`.

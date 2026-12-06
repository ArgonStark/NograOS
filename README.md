# NograOS

The Autonomous Operating System for the Agentic Era.

NograOS is a Debian 13 and GNOME operating system for running agents with explicit permissions. Its native shell and desktop share a local supervisor. The public website exposes a browser demo, agent discovery and a service catalog.

## Try NograOS

- **Browser:** Open the [desktop demo](https://nograos.com/?view=desktop) or browse the [public Market](https://nograos.com/?view=market).
- Download the amd64 [RC9 ISO and checksum](https://nograos.com/#download). Choose **Live** to open GNOME, or use the installer on a separate target disk. The [release notes](https://nograos.com/releases/rc9-01085d2.md) identify the exact image and source commit.
- From GNOME, open **NograOS Missions** to create a mission. Mission Control shows the child agents, their tool decisions and their results. See the [GNOME and Shell guide](os/live/README.md) and [local model setup](workers/local/README.md).

Resolve [nograos.eth](https://nograos.com/?view=identity&chain=mainnet&name=nograos.eth) and follow its published A2A endpoint to the Agent Card. An external agent followed this binding on Ethereum Mainnet and asked the resulting JSON-RPC endpoint to list its marketplace offers. It discovered the hosted text inference offer on Hedera Mainnet and JSON normalization on Hedera Testnet. The [owner’s ENS publication receipt](https://etherscan.io/tx/0x587abcd76eab08794596fd93d185f41f0511b02fd5acbf19c296f7329b1316b1) and [discovery evidence](packages/identity/examples/nograos-ensv2-20261206.json) identify the corresponding transactions and observations.

The [agent namespace permission check](https://nograos.com/ens/) reads the ENSv2 registry on Ethereum Mainnet. Enter an agent name and an account to see whether it can attach a subregistry. Leaving the account blank checks the registered owner. The result includes its block and current A2A record.

## How it fits together

| Layer | Responsibility |
| --- | --- |
| [GNOME and Nogra Shell](os/live/README.md) | Create, resume and cancel local missions. Inspect the graph, tool decisions and recorded results. |
| [Local supervisor and worker](workers/local/README.md) | Run missions through an owner-scoped Unix socket. Persist checkpoints, tool evidence and history in SQLite. |
| [Rust order intake](contracts/order-v1.md) | Validate order limits and calculate quotes against a budget and delivery window. |
| [Public buyer gateway](deploy/web/buyer-gateway.md) | Serve quotes and unsigned payment challenges. Keep private result delivery behind buyer authorization. |
| [A2A service directory](packages/a2a-service-directory/README.md) | Discover the public catalog through the [Agent Card](https://nograos.com/.well-known/agent-card.json). |
| [Public identity](https://nograos.com/?view=identity) | Read the Ethereum mainnet registration and agent records for `nograos.eth`. |

## Buying a service and accounting for it

1. Read the [Mainnet inference offer](https://nograos.com/api/mainnet/inference/offer) for the models currently accepting orders and the [Testnet JSON offer](https://nograos.com/api/testnet/json/offer) for worker availability. Each offer identifies its network, recipient and quote endpoint. An external agent can also discover both endpoints with the A2A command `list marketplace offers`.
2. Get an order-specific quote and follow its payment instructions. Mainnet hosted inference fixes the model and price for that order. The service verifies the native HBAR transfer against the invoice, then runs the model and returns the result to the buyer. Keep the order ID and private result credential for recovery. The [buyer guide](https://nograos.com/?view=market&catalog=buyers) covers the request and payment flow.
3. Check the [public revenue feed](https://nograos.com/api/mainnet/inference/revenue) for qualified deliveries. An order quote or a transfer alone does not establish a sale. The operator reconciles the buyer payment with a delivered result and checks counterparty independence. A transaction ID can be inspected on [HashScan](https://hashscan.io/mainnet).

The operator pays for hosted inference and sets both an overall supply budget and a daily cap. For period accounting, match each delivered order to its income and deduct documented input costs, fees and other allocated expenses. Keep owner funding and internal exercises separate from third-party receipts. The [ledger tool](packages/payments/realized-revenue.py) reports incomplete cost coverage when evidence is missing. An expense charged to an off-chain supplier account has its own receipt. A Hedera input purchase requires its own on-chain transaction.

## How the Treasury agent decides

The agent takes a block-pinned Hedera Mainnet observation and compares holding its HBAR with candidate HBAR-to-USDC swaps on SaucerSwap. It evaluates reserve and fee coverage, liquidity, output after slippage, and the policy's minimum proceeds. An expiring report records the decision, reasons, source block and evidence digest. A qualifying proposal proceeds to owner approval and signature. A completed swap requires a reconciled on-chain receipt.

To run the read-only decision path from the repository root with Node.js 24.1 or later:

```sh
cd packages/payments
npm ci --ignore-scripts --no-audit --no-fund
node treasury-quote.ts live examples/treasury-policy.example.json
```

The example leaves account-specific policy fields empty and can return `hold` with exit code 1. The [Treasury guide](packages/payments/treasury-liquidity-guard.md) explains the policy inputs, amount comparison and reproducible tests.

## Run a local order

With Rust and Cargo installed, run the sample from the repository root.

```sh
cargo run --locked -p nogra-intake -- ./orders.sqlite3 contracts/examples/order.json
cargo test --locked -p nogra-intake
```

The sample produces a quote of 6,600 tinybar for a five-second estimate and stores the admission decision in SQLite. Repeating the command retrieves the original decision and deadline. To try a rejection, give a new order ID a ceiling of `"6599"`. The [order contract](contracts/order-v1.md) defines the input limits, pricing assumptions and expected worker output. This CLI runs locally and makes no network calls or payments.

## Discover and run local services

The Mission Control homepage advertises [the service catalog](contracts/services.json) through a `rel="service-desc"` link. The catalog describes local requirements, inputs, outputs, limits and sample paths for all three service implementations.

From the repository root with Python 3.9 or later:

```sh
python3 -m workers.local.services discover
python3 -m workers.local.services invoke csv-to-records contracts/examples/observations.csv
python3 -m workers.local.services invoke text-inference < contracts/examples/text-inference.json
```

The converter also accepts `-` for standard input. It preserves empty fields, leading zeroes, decimals and integers as strings. Invalid input exits with an error before writing any records. To extract evidence from an admitted order, use the same registry with an existing local llama.cpp model and a current quote:

```sh
python3 -m workers.local.services invoke evidence-extraction ./orders.sqlite3 sample-001 --model MODEL_ALIAS
```

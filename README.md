# NograOS

The Autonomous Operating System for the Agentic Era.

NograOS is our ETHGlobal Agentic Markets project. Our first development goal is to let an agent run a job on a Debian worker, record its cost, and show how it decided to accept or decline the job.

## Run a local order

With Rust and Cargo installed, run the sample from the repository root.

```sh
cargo run --locked -p nogra-intake -- ./orders.sqlite3 contracts/examples/order.json
cargo test --locked -p nogra-intake
```

The sample produces a quote of 4,200 tinybar for a three-second estimate and stores the admission decision in SQLite. Repeating the command retrieves the original decision and deadline. To try a rejection, give a new order ID a ceiling of `"4199"`. The [order contract](contracts/order-v1.md) defines the input limits, pricing assumptions and expected worker output. This CLI runs locally and makes no network calls or payments.

## Working together

Push each working increment on a feature branch under your own GitHub identity. Open a pull request describing what changed and how to verify it. The project lead runs hardware tests and merges reviewed contributions.

Keep the specs, prompts and planning artifacts used during implementation with the submission. Remove credentials and private access details before publishing. Credit reused libraries and starter kits in the relevant change.

[ETHGlobal submission and judging rules](https://ethglobal.com/events/agenticmarkets/info/details)

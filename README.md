# NograOS

The Autonomous Operating System for the Agentic Era.

NograOS is our ETHGlobal Agentic Markets project. Our first development goal is to let an agent run a job on a Debian worker, record its cost, and show how it decided to accept or decline the job.

## Run a local order

With Rust and Cargo installed, run the sample from the repository root.

```sh
cargo run --locked -p nogra-intake -- ./orders.sqlite3 contracts/examples/order.json
cargo test --locked -p nogra-intake
```

The sample produces a quote of 6,600 tinybar for a five-second estimate and stores the admission decision in SQLite. Repeating the command retrieves the original decision and deadline. To try a rejection, give a new order ID a ceiling of `"6599"`. The [order contract](contracts/order-v1.md) defines the input limits, pricing assumptions and expected worker output. This CLI runs locally and makes no network calls or payments.

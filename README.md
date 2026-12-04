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

## Discover and run local services

The Mission Control homepage advertises [the service catalog](contracts/services.json) through a `rel="service-desc"` link. It includes local requirements, input and output definitions, limits and sample paths. The three service implementations run locally. Public invocation and purchase are disabled.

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

# Local evidence extraction worker

This development worker processes a quoted order on the owner-operated machine. It reads a request and its original deadline from the Rust admission database in read-only mode. It calls a locally configured llama.cpp server on 127.0.0.1, one document at a time. Only a complete, validated batch is written to standard output. The excerpt check proves the text occurs in that source; a human or evaluator must still assess whether it supports the answer.

Start a local llama.cpp server with a compatible instruction model and a fixed alias. Create a fresh quote for the [example order](../../contracts/examples/order.json), then run the worker before the delivery deadline.

    cargo run --locked -p nogra-intake -- ./orders.sqlite3 contracts/examples/order.json
    python3 workers/local/extract.py ./orders.sqlite3 sample-001 --model nogra-local

Use a fresh order ID and a realistic window for each timed benchmark. Measure the model on the target hardware before quoting customers. A local demo run does not settle a payment or reserve production capacity.

To compare the admission estimate with an actual run, start the model server, build the intake CLI, and run the public two-document fixture:

    cargo build --locked -p nogra-intake
    python3 workers/local/benchmark.py --intake ./target/debug/nogra-intake --model nogra-local

Each invocation creates a separate temporary database. The JSON report includes worker wall time with the server already running, the returned rows, and a fixture-specific check for the opening time, weekday qualifier, supporting excerpt, and abstention on the unrelated poster. The command exits with status 1 when the worker or the fixture check fails.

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

### CPU measurement

[One measured run](benchmarks/i5-1135g7-qwen35-2b.json) on Debian 13 amd64 and an Intel Core i5-1135G7 took 3.326 seconds for two documents, including worker startup and validation. The admission estimate was 3 seconds. The worker quoted the opening hours from the notice and returned null for the unrelated poster. The server process peaked at 2,008,720 KiB resident memory. Model loading is outside the measured interval. This single observation covers the sample input at concurrency one.

The run used [llama.cpp b12969](https://github.com/ggml-org/llama.cpp/releases/tag/b12969) and the [pinned Qwen3.5-2B Q4_K_M weights](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/tree/f6d5376be1edb4d416d56da11e5397a961aca8ae), SHA-256 `aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223`. The server used four CPU threads, 4096 context tokens, one slot, zero GPU layers, and reasoning disabled.

To claim one queued document through the worker's outbound connection, see the [private worker channel](../../runtime/private-worker.md).

# Run a local tool on an order document

The database owner can count the UTF-8 bytes in one document of an approved order. The helper supplies the saved document to `/usr/bin/wc -c` through standard input. Its result is a number. The tool takes no caller-supplied arguments, filenames or environment variables. The fixed executable runs as the invoking OS user.

From the repository root, create a private directory for this example and run both commands before the quote expires:

    work=$(mktemp -d)
    cargo run --locked -p nogra-intake -- "$work/orders.db" contracts/examples/order.json
    python3 runtime/local_tool.py "$work/orders.db" sample-001 notice count-document-bytes
    python3 runtime/local_tool.py "$work/orders.db" sample-001 notice read-file

The first tool request completes with `byte_count: 39` and reason `allowed_tool_for_order_document`. The second exits with status 1 and reason `tool_not_allowed`. The database and directory must belong to the invoking user and allow writes only by their owner. Keep them in an owner-controlled location. Processes running as the same user share this trust boundary.

Both events persist in `local_tool_events` under the original order and mission IDs. A repeated successful request returns its original event, including after a restart. A failed subprocess can be retried while the order is valid. An interrupted attempt rolls back, so a retry may repeat the read-only byte count. The admission snapshot and delivery state keep their existing meanings. This CLI step records no payment.

The local Mission Control snapshot includes up to 20 of the newest tool decisions for its order and mission. Each entry contains the document ID, tool, decision, reason, timestamp and byte count when available. The read-only view omits operating-system user IDs and source text.

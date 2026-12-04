# Text inference orders, version 2

The local intake contract accepts a single free-form prompt and an explicit model alias. This admission is quote-only until a text-inference worker can size and execute it. The [example request](examples/text-inference-order.json) specifies all required fields.

| Field | Requirement |
| --- | --- |
| `version`, `service_id` | `2` and `text-inference` |
| `order_id`, `model` | 1–64 ASCII letters, digits, hyphens or underscores. The model is a worker alias. |
| `network`, `asset` | `hedera:mainnet` and native HBAR (`0.0.0`) |
| `max_amount_atomic` | Positive signed-64-bit ceiling in canonical decimal tinybar, encoded as a string |
| `delivery_window_secs` | Integer from 1 to 86,400, measured from first admission |
| `prompt` | Nonblank text of at most 8,192 UTF-8 bytes |
| `max_output_tokens` | Integer from 1 to 256 |

Intake accepts one UTF-8 JSON object at most 256 KiB. Unknown and duplicate fields are invalid. The order ID is shared across services as an idempotency key. Identical replay returns the original snapshot, price and deadline. Changing the service or any term under the same ID conflicts.

```sh
cargo build --locked --offline -p nogra-intake
target/debug/nogra-intake --validate-text-inference-stdin < contracts/examples/text-inference-order.json
target/debug/nogra-intake --stdin-text-inference orders.sqlite3 < contracts/examples/text-inference-order.json
```

The provisional estimate is two seconds of overhead, plus one second per started 512 prompt bytes and one second per started 32 requested output tokens. The existing cost, margin, optional operator floor, budget and deadline rules apply. The snapshot adds the version, service, model and output cap. The approved quote is stored locally. The extraction queue rejects this service before inserting a delivery.

A delivered result from a future inference worker must follow the [version 2 result schema](text-inference-result-v2.schema.json). It carries `output_text` and the model invocation's actual `usage`. Its order ID and model must match the admitted request, completion tokens must fit the buyer's cap, and total tokens must equal prompt plus completion tokens. If actual usage cannot be established, the worker cannot produce a result under this schema. The quoted estimate and budget are admission terms and never populate usage.

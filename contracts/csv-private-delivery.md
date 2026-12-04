# Loopback CSV demo delivery

This opt-in demo runs the standalone CSV executor with Python on Linux. It uses its own SQLite database and serves the saved result through the existing buyer bearer and result route conventions. The demo has no model or LAN dependency. Its order type carries CSV and an ID.

## Run a sample

Start the listener from the repository root in an operator-owned directory. The listener binds `127.0.0.1`. It creates a mode-0600 CSV demo database or reopens one of its own databases.

```sh
demo_dir=$(mktemp -d)
python3 -B runtime/csv_private_delivery.py "$demo_dir/csv.sqlite3"
```

From a second terminal at the repository root, send the [sample order](examples/csv-demo-order.json) and read the private result. The sample client holds its bearer in memory.

```sh
python3 -B - <<'PY'
from contextlib import closing
import http.client
import json
from pathlib import Path
import secrets

order = json.loads(Path("contracts/examples/csv-demo-order.json").read_text())
order["order_id"] = "csv-" + secrets.token_hex(16)
headers = {"Authorization": "Bearer " + secrets.token_hex(32), "Content-Type": "application/json"}

def request(method, path, body=None):
    with closing(http.client.HTTPConnection("127.0.0.1", 18770, timeout=5)) as conn:
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        return response.status, json.loads(response.read())

status, _ = request("POST", "/api/csv-orders", json.dumps(order).encode())
assert status == 201
status, result = request("GET", f"/api/orders/{order['order_id']}/result")
assert status == 200
print(json.dumps(result))
PY
```

The result has `service_id: "csv-summary"`, the same `order_id`, headers `id` and `note`, `column_count: 2` and `row_count: 2`.

## Order and result contract

- `POST /api/csv-orders` takes [order JSON](csv-demo-order.schema.json) and `Authorization: Bearer <64 lowercase hex characters>`. Choose a fresh random ID and 32 random bearer bytes per order. The first successful execution binds the bearer digest and the SHA-256 of the UTF-8 CSV bytes to that order. The database stores the typed result without the original CSV or bearer.
- Receive the JSON within five seconds and at most 393,472 bytes. The executor permits 65,536 UTF-8 CSV bytes, 500 data rows, 32 columns and 128 UTF-8 bytes per header. It has a one-second input and processing budget and runs in a child process with a two-second outer timeout.
- A new delivery returns `201` and a `Link` for its result. An identical ID, bearer and CSV replay returns `200` and that link without another execution. Changed CSV, a different bearer for that ID, or reuse of the bearer on another order return `409`. Invalid JSON or CSV returns `400`. A framing body above the HTTP limit returns `413`. Worker or database failure returns `503`. Failed executions leave the ID available for retry.
- `GET /api/orders/{order_id}/result` returns [typed result JSON](csv-demo-result.schema.json) to the bound bearer with `Cache-Control: no-store`. An unknown ID and a wrong bearer return the same `404`. Missing or malformed authentication returns `401`. Headers may contain buyer data. Keep the listener and database private.

The production result route keeps its paid-delivery requirement. The CSV listener has only local submit and result routes and holds no quote, receipt or payment state. The offline boundary test exercises both existing typed queues and the paid-result gate.

```sh
python3 -B -m unittest discover -s runtime -p test_csv_private_delivery.py -v
```

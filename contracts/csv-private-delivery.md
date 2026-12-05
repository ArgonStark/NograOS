# Loopback CSV demo delivery

This opt-in demo runs the [standalone CSV executor](csv-summary.service.json) with Python on Linux. It uses its own SQLite database and serves the saved result through the existing buyer bearer and result route conventions. It has no model or LAN dependency. Version 2 of the private CSV order adds an illustrative fixed price and a deadline to the CSV and order ID.

## Run a sample

Start the listener from the repository root in an operator-owned directory. The listener binds `127.0.0.1`. It creates a mode-0600 CSV demo database or reopens one of its own databases.

```sh
demo_dir=$(mktemp -d)
python3 -B runtime/csv_private_delivery.py "$demo_dir/csv.sqlite3"
```

From a second terminal, check the loopback offer, accept it for a synthetic UTF-8 sample, and replay the order. The sample client holds its bearer in memory.

```sh
python3 -B - <<'PY'
from contextlib import closing
import hashlib
import http.client
import json
import secrets
from time import time

headers = {"Authorization": "Bearer " + secrets.token_hex(32), "Content-Type": "application/json"}

def request(method, path, body=None, *, auth=headers):
    with closing(http.client.HTTPConnection("127.0.0.1", 18770, timeout=5)) as conn:
        conn.request(method, path, body=body, headers=auth)
        response = conn.getresponse()
        return response.status, response.read()

status, raw = request("GET", "/api/csv-offer", auth={})
assert status == 200
offer = json.loads(raw)
assert offer["billing"] == "unpaid_demo" and offer["price_tinybar"] == "100"
csv = "شناسه,یادداشت\n۱,نمونه\n۲,آزمایش\n"
assert len(csv.encode("utf-8")) <= offer["limits"]["max_input_bytes"]
order = {"version": offer["version"], "service_id": offer["service_id"],
         "order_id": "csv-" + secrets.token_hex(16), "csv": csv,
         "price_tinybar": offer["price_tinybar"], "deadline_unix_s": int(time()) + 60}
body = json.dumps(order, ensure_ascii=False).encode("utf-8")
assert request("POST", "/api/csv-orders", body)[0] == 201
assert request("POST", "/api/csv-orders", body)[0] == 200
status, raw = request("GET", f"/api/orders/{order['order_id']}/result")
assert status == 200
result = json.loads(raw)
assert result["order_id"] == order["order_id"] and result["quote"]["price_tinybar"] == "100"
summary = {key: result[key] for key in ("service_id", "headers", "column_count", "row_count")}
summary["version"] = 1  # The underlying worker contract version.
encoded = json.dumps(summary, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
assert hashlib.sha256(encoded).hexdigest() == result["output_sha256"]
print(raw.decode("utf-8"))
PY
```

The result has `service_id: "csv-summary"`, the same order ID, two headers, two columns and two rows. The sample output hash is `2a4a4a327289a99a4fb856046f316186b1f1c75e5944866d0cecf1f482b7e430`.

## Order and result contract

- `GET /api/csv-offer` is a read-only loopback endpoint. It returns the fixed `100` tinybar staging price, `billing: "unpaid_demo"`, input and execution limits, and output field names. It reserves no resources and creates no order. The price is illustrative and starts no charge.
- `POST /api/csv-orders` takes [order JSON](csv-demo-order.schema.json) and `Authorization: Bearer <64 lowercase hex characters>`. Choose a fresh random ID and 32 random bearer bytes per order. For version 2, send the exact offered `price_tinybar` and an absolute UTC deadline as integer Unix seconds. A new successful execution binds the bearer digest, CSV fingerprint, price and deadline to the order. The database stores the result and fingerprints without the original CSV or bearer. The original [version 1 demo order](examples/csv-demo-order.json) and its unpriced result remain supported.
- Receive the JSON within five seconds and at most 393,728 bytes. The executor permits 65,536 UTF-8 CSV bytes, 500 data rows, 32 columns and 128 UTF-8 bytes per header. It has a one-second input and processing budget and runs in a child process with a two-second outer timeout. A new version 2 order needs at least three seconds at admission, and the listener checks the deadline again before recording the result.
- A new delivery returns `201` and a `Link` for its result. An identical ID, bearer, CSV and terms returns `200` and the same link, even past the original deadline, without another execution. Changed terms, a different bearer for that ID, or reuse of the bearer on another order return `409`. Invalid JSON or CSV returns `400`, an oversized HTTP body returns `413`, and stale pricing or insufficient time returns `422` with `price_changed` or `deadline_too_close`. Worker or database failure returns `503`. A failed attempt leaves no result or binding and can run again on retry while the terms are valid. A retry after commit serves the saved result, including after a listener restart.
- `GET /api/orders/{order_id}/result` returns [typed result JSON](csv-demo-result.schema.json) to the bound bearer with `Cache-Control: no-store`. An unknown ID and a wrong bearer return the same `404`. Missing or malformed authentication returns `401`. Version 2 includes the original quote and `output_sha256` of the worker's version 1 summary object, serialized with sorted object keys, compact separators and UTF-8 non-ASCII characters. Headers may contain buyer data. Keep the listener and database private.

## Readiness checks

- Confirm the CSV manifest and loopback offer agree on byte, row, column, header and worker-time limits. Run the sample using a dedicated mode-0600 database on loopback.
- Run the private acceptance suite. It checks stale price and deadline rejection, malformed and oversized input, worker loss before commit, and one successful execution despite replay. It reopens the database, verifies byte-identical result recovery with the original bearer after expiry, and rejects a different bearer. Neither existing extraction nor text-inference queue accepts this CSV order type.
- Build the public contracts and verify the cost-free CSV offer and submit routes remain private. Any public sale would need separate authorization, capacity and payment integration. The current public catalog, contract allowlist and paid-result requirement stay in place.

```sh
python3 -B -m unittest discover -s runtime -p test_csv_private_delivery.py -v
python3 -B -m unittest workers.local.test_csv_summary -v
(cd apps/mission-control && npm run build)
python3 -B deploy/web/test_public_contracts.py -v
```

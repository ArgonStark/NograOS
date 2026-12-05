# Private JSON validation and normalization

`json-normalize` v1 validates one UTF-8 JSON document for syntax and resource limits, then returns its deterministic encoding and SHA-256. It accepts objects, arrays and scalars. The [local manifest](json-normalize.service.json) describes the worker contract and the typed success and validation-error results. Linux, Python 3.9 or later and `libseccomp.so.2` are required. The worker needs neither a model nor a home worker. Its sandbox is installed before reading stdin. It restricts I/O to stdin and stdout, denies files, sockets and new processes, and permits only anonymous memory mapping. Worker virtual address space is capped at 128 MiB. The input, validation and output share a one-second wall-clock budget.

## Run the worker

```sh
python3 -B -m workers.local.services invoke json-normalize < contracts/examples/json-normalize.json
```

The [sample](examples/json-normalize.json) produces this JSON result. `canonical_json` is a string containing the exact bytes covered by the hash.

```json
{
  "version": 1,
  "service_id": "json-normalize",
  "valid": true,
  "canonical_json": "{\"a\":[true,null],\"amount\":1e-2,\"z\":\"نمونه\"}",
  "canonical_sha256": "c6fae47904f94b2d2e691d39349b6863f823b9d50bc9659f80af8a1c34beb4f5"
}
```

Both input and canonical output are limited to 16,384 UTF-8 bytes. The worker rejects a BOM, decoded duplicate keys at every depth, malformed UTF-8, surrogate code points, nonfinite numbers and data beyond 32 nested containers or 2,048 values. Object keys sort by Unicode code point, arrays keep their order and strings preserve their code points. Whitespace between JSON tokens is removed. Exact finite decimals are written as a signed integer coefficient without trailing zeroes, followed by `e` and the adjusted exponent when nonzero. All zeroes become `0`. Number tokens may use at most 96 bytes, 64 coefficient digits before stripping trailing zeroes and an absolute decimal exponent of 308 before and after that adjustment. This is the service's own versioned encoding. Consumers can verify SHA-256 on the UTF-8 string before parsing the normalized JSON with their chosen numeric representation.

Validation failures yield `valid: false` and a fixed error code with exit 0. No rejected document text travels with the result. Exit 124 indicates timeout. Exit 1 indicates an unavailable sandbox, exhausted memory or I/O failure. The direct worker exits 2 for unexpected arguments. Unavailable executions produce no complete result.

## Rehearse a private delivery

Start the dedicated loopback listener in an operator-owned temporary directory. It binds `127.0.0.1`, uses a mode-0600 SQLite journal, and has one synchronous demo slot. The offer's `100` tinybar price is illustrative and `billing` is `unpaid_demo`.

```sh
demo_dir=$(mktemp -d)
python3 -B runtime/json_private_delivery.py "$demo_dir/json.sqlite3"
```

From a second terminal at the repository root, run the sample client. It keeps its buyer capability in memory.

```sh
python3 -B - <<'PY'
from contextlib import closing
import hashlib
import http.client
import json
from pathlib import Path
import secrets
from time import time

headers = {"Authorization": "Bearer " + secrets.token_hex(32), "Content-Type": "application/json"}

def request(method, path, body=None, auth=headers):
    with closing(http.client.HTTPConnection("127.0.0.1", 18771, timeout=5)) as conn:
        conn.request(method, path, body=body, headers=auth)
        response = conn.getresponse()
        return response.status, json.loads(response.read())

status, offer = request("GET", "/api/json-offer", auth={})
assert status == 200 and offer["billing"] == "unpaid_demo"
order = {"version": offer["version"], "service_id": offer["service_id"],
         "order_id": "json-" + secrets.token_hex(16), "price_tinybar": offer["price_tinybar"],
         "deadline_unix_s": int(time()) + 60,
         "document": Path("contracts/examples/json-normalize.json").read_text(encoding="utf-8")}
raw = json.dumps(order, ensure_ascii=False).encode("utf-8")
assert request("POST", "/api/json-orders", raw)[0] == 201
assert request("POST", "/api/json-orders", raw)[0] == 200
status, result = request("GET", f"/api/orders/{order['order_id']}/result")
assert status == 200 and result["order_id"] == order["order_id"] and result["valid"] is True
assert hashlib.sha256(result["canonical_json"].encode("utf-8")).hexdigest() == result["canonical_sha256"]
print(json.dumps(result, ensure_ascii=False))
PY
```

- `GET /api/json-offer` describes the private fixture limits, price and result TTL. A new `POST /api/json-orders` must repeat that price and supply an integer Unix deadline between 3 and 300 seconds away. The HTTP framing body is limited to 98,816 bytes so escaped document text fits. A document above 16 KiB returns 413 before execution. Invalid request envelopes return 400 and a changed price or unavailable deadline returns 422. A malformed document within the framing envelope is a delivered validation result with `valid: false`.
- The first committed result binds the order ID to the buyer bearer digest and the fingerprint of the original document bytes and quote. Identical replay returns 200 with the result link, including after process restart and past the original execution deadline while the result is still retained. A conflicting input, quote, order ID or bearer returns 409 and preserves the original binding. An executor failure returns 503 and leaves the order eligible to retry within its original deadline.
- `GET /api/orders/{order_id}/result` returns the worker result, order ID, saved quote and `expires_at_unix_s` with `Cache-Control: no-store`. The wrong bearer, unknown order and expired result all return 404. The original owner gets 410 on exact submission replay at or past result expiry. The result is retained for up to 300 seconds. Expired result blobs are cleared on listener startup and subsequent successful orders. The journal keeps the order and bearer digests as tombstones and stops admitting after 128 distinct orders, so expiry or restart cannot trigger a second execution. Canonical JSON can contain buyer data. Keep the demo journal private and disposable.

## Measure and verify

```sh
python3 -B -m unittest -v workers.local.test_json_normalize workers.local.test_services
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s runtime -p test_json_private_delivery.py -v
```

Seven sequential local worker launches processed a synthetic 16,384-byte UTF-8 JSON string, including startup and sandbox setup. Wall time was 57.90–61.63 ms, with a median of 60.62 ms. This measures the local worker at concurrency one. The offer is a staging fixture. Repeat the measurement on the target VPS and under the approved execution profile before setting actual price or capacity.

```sh
python3 -B - <<'PY'
import json, statistics, subprocess, sys, time

document = ('"' + 'é' * 8191 + '"').encode('utf-8')
samples = []
for _ in range(7):
    start = time.perf_counter_ns()
    run = subprocess.run([sys.executable, '-B', '-m', 'workers.local.json_normalize'],
                         input=document, capture_output=True, check=True, timeout=3)
    samples.append((time.perf_counter_ns() - start) / 1e6)
    assert json.loads(run.stdout)['canonical_json'].encode('utf-8') == document
print({'bytes': len(document), 'worker_wall_ms': samples, 'median_ms': statistics.median(samples)})
PY
```

## Gate a future Market offer

1. Review the typed manifest, isolation profile and measurable input and output limits on an owner-approved VPS account. Prove bounded queue load, safe timeouts and cleanup on that host. Integrate JSON as its own admission, queue and result type to preserve retries without dispatching a different workload.
2. Keep the same buyer and immutable quote/expiry from admission through the private result. Test verifier binding to the original order, amount, asset, network and recipient before enabling any paid queue input. Show one settled attempt, one delivery and private replay under the owner-approved rollout. [First-sale recovery](../deploy/web/first-sale-recovery.md)
3. Review authentication, result retention, no-store responses and rollback with the owner before listing the service or enabling checkout. The present release ships no JSON service in its public catalog or allowlist, and the private listener exposes no payment route. [Market operator readiness](../deploy/web/market-operator-readiness.md)

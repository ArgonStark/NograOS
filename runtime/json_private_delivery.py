#!/usr/bin/env python3
"""Serve the unpaid JSON normalization demo and buyer-bound result on loopback."""
import argparse
import hashlib
import hmac
from http.server import HTTPServer
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
from time import time

import private_demo_store
from quote_http import PrivateOrderHandler

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from workers.local import json_normalize as worker
from workers.local.json_input import unique_fields


APPLICATION_ID = 0x4E4A534E  # NJSN
MAX_BODY = 6 * worker.LIMITS["max_input_bytes"] + 512
MAX_RESULT_BYTES = worker.MAX_RESULT_BYTES + 512
EXECUTOR_TIMEOUT = worker.MAX_SECONDS + 1
MIN_REMAINING_SECONDS = EXECUTOR_TIMEOUT + 1
RESULT_TTL_SECONDS = 300
MAX_DEADLINE_SECONDS = 300
MAX_ORDERS = 128
PRICE_TINYBAR = "100"
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
MISSING = (404, b'{"error":"result_unavailable"}', None)
SCHEMA = """
CREATE TABLE json_demo_orders (
    order_id TEXT PRIMARY KEY NOT NULL,
    buyer_digest TEXT UNIQUE NOT NULL,
    request_sha256 TEXT NOT NULL,
    expires_unix_s INTEGER NOT NULL,
    result_json BLOB,
    result_sha256 TEXT,
    CHECK((result_json IS NULL) = (result_sha256 IS NULL))
);
"""


class Rejected(ValueError):
    def __init__(self, status, code):
        super().__init__(code)
        self.status = status


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def database_at(path, mode):
    return private_demo_store.demo_database(path, mode, APPLICATION_ID, "JSON")


def prune(db, now):
    db.execute("""UPDATE json_demo_orders SET result_json=NULL,result_sha256=NULL
                  WHERE expires_unix_s<=? AND result_json IS NOT NULL""", (now,))


def initialize(path, clock=time):
    private_demo_store.initialize(path, APPLICATION_ID, "JSON", SCHEMA)
    with database_at(path, "rw") as db:
        prune(db, clock())


def read_order(raw):
    try:
        order = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
        if (not isinstance(order, dict) or set(order) != {
                "version", "service_id", "order_id", "document", "price_tinybar", "deadline_unix_s"}
                or type(order["version"]) is not int or order["version"] != 1 or order["service_id"] != worker.SERVICE
                or not isinstance(order["order_id"], str) or not ID.fullmatch(order["order_id"])
                or not isinstance(order["document"], str) or not isinstance(order["price_tinybar"], str)
                or not re.fullmatch(r"[1-9][0-9]{0,18}", order["price_tinybar"])
                or type(order["deadline_unix_s"]) is not int or not 1 <= order["deadline_unix_s"] <= 2**53 - 1):
            raise ValueError
        data = order["document"].encode("utf-8")
    except (ValueError, RecursionError):
        raise Rejected(400, "invalid_order") from None
    if len(data) > worker.LIMITS["max_input_bytes"]:
        raise Rejected(413, "document_too_large")
    quote = {"billing": "unpaid_demo", "price_tinybar": order["price_tinybar"], "deadline_unix_s": order["deadline_unix_s"]}
    return order["order_id"], data, quote


def execute_json(data):
    proc = subprocess.run([sys.executable, "-B", "-m", "workers.local.json_normalize"], cwd=ROOT, env={},
                          input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=EXECUTOR_TIMEOUT)
    if proc.returncode or len(proc.stdout) > worker.MAX_RESULT_BYTES:
        raise OSError("JSON executor unavailable")
    report = json.loads(proc.stdout.decode("utf-8"), object_pairs_hook=unique_fields)
    if (not isinstance(report, dict) or type(report.get("version")) is not int or report["version"] != 1
            or report.get("service_id") != worker.SERVICE):
        raise ValueError("invalid JSON executor result")
    base = {"version", "service_id", "valid"}
    if (report.get("valid") is False and set(report) == base | {"error"} and isinstance(report["error"], str)
            and report["error"] in worker.ERRORS):
        return report
    if (report.get("valid") is True and set(report) == base | {"canonical_json", "canonical_sha256"}
            and isinstance(report["canonical_json"], str)):
        canonical = report["canonical_json"].encode("utf-8")
        if len(canonical) <= worker.LIMITS["max_canonical_bytes"] and report["canonical_sha256"] == sha256(canonical):
            return report
    raise ValueError("invalid JSON executor result")


def submit(database, order_id, buyer, data, quote, clock):
    fingerprint = sha256(encode({"document_sha256": sha256(data), "quote": quote}))
    with database_at(database, "rw") as db:
        db.execute("BEGIN IMMEDIATE")
        now = clock()
        row = db.execute("SELECT buyer_digest,request_sha256,expires_unix_s FROM json_demo_orders WHERE order_id=?",
                         (order_id,)).fetchone()
        if row:
            if not hmac.compare_digest(buyer, row[0]) or row[1] != fingerprint:
                raise Rejected(409, "order_id_conflict")
            if now >= row[2]:
                raise Rejected(410, "result_expired")
            return False
        if db.execute("SELECT 1 FROM json_demo_orders WHERE buyer_digest=?", (buyer,)).fetchone():
            raise Rejected(409, "order_id_conflict")
        if quote["price_tinybar"] != PRICE_TINYBAR:
            raise Rejected(422, "price_changed")
        deadline = quote["deadline_unix_s"]
        if not MIN_REMAINING_SECONDS <= deadline - now <= MAX_DEADLINE_SECONDS:
            raise Rejected(422, "deadline_outside_window")
        if db.execute("SELECT COUNT(*) FROM json_demo_orders").fetchone()[0] >= MAX_ORDERS:
            raise Rejected(503, "demo_journal_full")
        result = execute_json(data)
        finished = clock()
        if finished >= deadline or finished < now:
            raise Rejected(422, "deadline_outside_window")
        expires = int(finished) + RESULT_TTL_SECONDS
        encoded = encode({**result, "order_id": order_id, "quote": quote, "expires_at_unix_s": expires})
        if len(encoded) > MAX_RESULT_BYTES:
            raise ValueError("invalid JSON executor result")
        prune(db, finished)
        db.execute("INSERT INTO json_demo_orders VALUES (?,?,?,?,?,?)",
                   (order_id, buyer, fingerprint, expires, encoded, sha256(encoded)))
    return True


def handler_for(database, clock=time):
    class Handler(PrivateOrderHandler):
        result_routes = ("result",)

        def do_GET(self):
            if self.path != "/api/json-offer":
                return super().do_GET()
            return self.reply(200, encode({"version": 1, "service_id": worker.SERVICE, "billing": "unpaid_demo",
                "scope": "loopback_demo", "slots": 1, "price_tinybar": PRICE_TINYBAR, "limits": worker.LIMITS,
                "worker_timeout_seconds": worker.MAX_SECONDS, "worker_memory_bytes": worker.MAX_MEMORY_BYTES,
                "min_remaining_seconds": MIN_REMAINING_SECONDS, "max_deadline_seconds": MAX_DEADLINE_SECONDS,
                "result_ttl_seconds": RESULT_TTL_SECONDS}))

        def lookup_result(self, order_id, digest, *, binding_only):
            with database_at(database, "ro") as db:
                row = db.execute("SELECT buyer_digest,expires_unix_s,result_json,result_sha256 FROM json_demo_orders WHERE order_id=?",
                                 (order_id,)).fetchone()
            if not row or not hmac.compare_digest(row[0], digest) or clock() >= row[1] or row[2] is None:
                return MISSING
            data = row[2]
            if not isinstance(data, bytes) or len(data) > MAX_RESULT_BYTES or sha256(data) != row[3]:
                raise ValueError("invalid saved JSON result")
            return 200, data, None

        def do_POST(self):
            if self.path != "/api/json-orders":
                return self.reply(404, b'{"error":"not_found"}')
            buyer = self.buyer_digest()
            if buyer is None:
                return self.reply(401, b'{"error":"unauthorized"}')
            raw = self.receive_json(MAX_BODY)
            if raw is None:
                return
            try:
                order_id, data, quote = read_order(raw)
                created = submit(database, order_id, buyer, data, quote, clock)
            except Rejected as error:
                return self.reply(error.status, encode({"error": str(error)}))
            except (OSError, sqlite3.Error, subprocess.TimeoutExpired, ValueError, RecursionError):
                return self.reply(503, b'{"error":"json_unavailable"}')
            self.reply(201 if created else 200, encode({"order_id": order_id, "status": "delivered"}),
                       result_link=f"/api/orders/{order_id}/result")

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path, help="dedicated private JSON demo database")
    parser.add_argument("--port", type=int, default=18771)
    args = parser.parse_args()
    try:
        initialize(args.database)
        with HTTPServer(("127.0.0.1", args.port), handler_for(args.database)) as server:
            print(f"JSON demo listening on 127.0.0.1:{server.server_port}", flush=True)
            server.serve_forever()
    except (OSError, ValueError, sqlite3.Error):
        parser.exit(1, "JSON demo: cannot open the dedicated database or loopback listener\n")


if __name__ == "__main__":
    main()

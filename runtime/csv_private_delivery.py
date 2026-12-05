#!/usr/bin/env python3
"""Run the unpaid CSV demo and serve its buyer-bound results on loopback."""
import argparse
from contextlib import closing, contextmanager
import hashlib
import hmac
from http.server import HTTPServer
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
from time import time

from quote_http import PrivateOrderHandler

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from workers.local.csv_summary import LIMITS, MAX_SECONDS


SERVICE = "csv-summary"
APPLICATION_ID = 0x4E435356  # NCSV
MAX_BODY = 6 * LIMITS["max_input_bytes"] + 512
MAX_RESULT_BYTES = 32_768
EXECUTOR_TIMEOUT = MAX_SECONDS + 1
MIN_REMAINING_SECONDS = EXECUTOR_TIMEOUT + 1
MAX_DEADLINE = 2**53 - 1
PRICE_TINYBAR = "100"
BILLING = "unpaid_demo"
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
WORKER_KEYS = {"version", "service_id", "headers", "column_count", "row_count"}
MISSING = (404, b'{"error":"result_unavailable"}', None)


class InvalidOrder(ValueError):
    pass


class OrderConflict(ValueError):
    pass


class OfferRejected(ValueError):
    pass


def open_database(path, mode):
    return sqlite3.connect(path.absolute().as_uri() + f"?mode={mode}", uri=True, timeout=2)


def check_database(db):
    if db.execute("PRAGMA application_id").fetchone()[0] != APPLICATION_ID:
        raise ValueError("a dedicated CSV demo database is required")


def initialize(path):
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.getuid():
            raise ValueError("database must be a private, operator-owned regular file") from None
        with closing(open_database(path, "ro")) as db:
            check_database(db)
    else:
        os.close(fd)
        with closing(open_database(path, "rw")) as db:
            db.executescript(f"""
                BEGIN IMMEDIATE;
                PRAGMA application_id={APPLICATION_ID};
                CREATE TABLE csv_demo_orders (
                    order_id TEXT PRIMARY KEY NOT NULL,
                    buyer_digest TEXT UNIQUE NOT NULL,
                    request_sha256 TEXT NOT NULL,
                    result_json BLOB NOT NULL
                );
                COMMIT;
            """)


@contextmanager
def demo_database(path, mode):
    with closing(open_database(path, mode)) as db, db:
        check_database(db)
        yield db


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise InvalidOrder("duplicate JSON field")
    return fields


def canonical_json(document):
    return json.dumps(document, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def valid_deadline(value):
    return type(value) is int and 1 <= value <= MAX_DEADLINE


def valid_price(value):
    return isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,18}", value) is not None


def read_order(raw):
    try:
        order = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
        if not isinstance(order, dict) or type(order.get("version")) is not int:
            raise ValueError
        terms = None
        keys = {"version", "service_id", "order_id", "csv"}
        if order["version"] == 2:
            keys |= {"price_tinybar", "deadline_unix_s"}
            price, deadline = order.get("price_tinybar"), order.get("deadline_unix_s")
            if not valid_price(price) or not valid_deadline(deadline):
                raise ValueError
            terms = {"billing": BILLING, "price_tinybar": price, "deadline_unix_s": deadline}
        if (set(order) != keys or order["version"] not in (1, 2) or order["service_id"] != SERVICE
                or not isinstance(order["order_id"], str) or not ID.fullmatch(order["order_id"])
                or not isinstance(order["csv"], str)):
            raise ValueError
        data = order["csv"].encode("utf-8")
        if not 0 < len(data) <= LIMITS["max_input_bytes"]:
            raise ValueError
    except (ValueError, RecursionError):
        raise InvalidOrder("invalid CSV demo order") from None
    return order["order_id"], data, terms


def valid_summary(summary):
    if (not isinstance(summary, dict) or set(summary) != WORKER_KEYS
            or type(summary["version"]) is not int or summary["version"] != 1 or summary["service_id"] != SERVICE
            or type(summary["column_count"]) is not int or type(summary["row_count"]) is not int
            or not 0 <= summary["row_count"] <= LIMITS["max_data_rows"]):
        return False
    headers = summary["headers"]
    return (isinstance(headers, list) and 1 <= len(headers) == summary["column_count"] <= LIMITS["max_columns"]
            and all(isinstance(name, str) and name.strip() and len(name.encode("utf-8")) <= LIMITS["max_header_name_bytes"]
                    for name in headers) and len(set(headers)) == len(headers))


def execute_csv(data):
    proc = subprocess.run([sys.executable, "-B", "-m", "workers.local.csv_summary"], cwd=ROOT, env={},
                          input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=EXECUTOR_TIMEOUT)
    if proc.returncode == 2:
        raise InvalidOrder("invalid CSV")
    if proc.returncode or len(proc.stdout) > MAX_RESULT_BYTES:
        raise OSError("CSV executor unavailable")
    try:
        result = json.loads(proc.stdout)
        if not valid_summary(result):
            raise ValueError
    except (ValueError, RecursionError):
        raise OSError("invalid CSV executor result") from None
    return result


def submit(database, order_id, digest, data, terms):
    fingerprint = hashlib.sha256(data).hexdigest()
    if terms is not None:
        fingerprint = hashlib.sha256(canonical_json({"csv_sha256": fingerprint, "quote": terms})).hexdigest()
    with demo_database(database, "rw") as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT buyer_digest,request_sha256 FROM csv_demo_orders WHERE order_id=?",
                         (order_id,)).fetchone()
        if row:
            if not hmac.compare_digest(row[0], digest) or row[1] != fingerprint:
                raise OrderConflict("order ID already belongs to a different submission")
            return False
        if db.execute("SELECT 1 FROM csv_demo_orders WHERE buyer_digest=?", (digest,)).fetchone():
            raise OrderConflict("buyer capability already belongs to an order")
        if terms is not None:
            if terms["price_tinybar"] != PRICE_TINYBAR:
                raise OfferRejected("price_changed")
            if terms["deadline_unix_s"] - time() < MIN_REMAINING_SECONDS:
                raise OfferRejected("deadline_too_close")
        summary = execute_csv(data)
        result = {**summary, "order_id": order_id}
        if terms is not None:
            if time() >= terms["deadline_unix_s"]:
                raise OfferRejected("deadline_too_close")
            result.update(version=2, quote=terms, output_sha256=hashlib.sha256(canonical_json(summary)).hexdigest())
        result = canonical_json(result)
        db.execute("INSERT INTO csv_demo_orders VALUES (?,?,?,?)", (order_id, digest, fingerprint, result))
    return True


def valid_saved_result(result, order_id):
    if not isinstance(result, dict) or result.pop("order_id", None) != order_id:
        return False
    if type(result.get("version")) is int and result["version"] == 2:
        quote, output_hash = result.pop("quote", None), result.pop("output_sha256", None)
        result["version"] = 1
        return (isinstance(quote, dict) and set(quote) == {"billing", "price_tinybar", "deadline_unix_s"}
                and quote["billing"] == BILLING and valid_price(quote["price_tinybar"])
                and valid_deadline(quote["deadline_unix_s"]) and valid_summary(result)
                and output_hash == hashlib.sha256(canonical_json(result)).hexdigest())
    return valid_summary(result)


def handler_for(database):
    class Handler(PrivateOrderHandler):
        result_routes = ("result",)

        def do_GET(self):
            if self.path != "/api/csv-offer":
                return super().do_GET()
            return self.reply(200, canonical_json({
                "version": 2, "service_id": SERVICE, "price_tinybar": PRICE_TINYBAR, "billing": BILLING,
                "limits": LIMITS, "worker_timeout_seconds": MAX_SECONDS,
                "executor_timeout_seconds": EXECUTOR_TIMEOUT, "min_remaining_seconds": MIN_REMAINING_SECONDS,
                "output_fields": ["headers", "column_count", "row_count"],
            }))

        def lookup_result(self, order_id, digest, *, binding_only):
            with demo_database(database, "ro") as db:
                row = db.execute("SELECT buyer_digest,result_json FROM csv_demo_orders WHERE order_id=?",
                                 (order_id,)).fetchone()
            if not row or not hmac.compare_digest(row[0], digest):
                return MISSING
            data = row[1]
            if not isinstance(data, bytes) or len(data) > MAX_RESULT_BYTES:
                raise ValueError("invalid saved CSV result")
            if not valid_saved_result(json.loads(data, object_pairs_hook=unique_fields), order_id):
                raise ValueError("saved CSV result does not match the order")
            return 200, data, None

        def do_POST(self):
            if self.path != "/api/csv-orders":
                return self.reply(404, b'{"error":"not_found"}')
            digest = self.buyer_digest()
            if digest is None:
                return self.reply(401, b'{"error":"unauthorized"}')
            raw = self.receive_json(MAX_BODY)
            if raw is None:
                return
            try:
                order_id, data, terms = read_order(raw)
                created = submit(database, order_id, digest, data, terms)
            except InvalidOrder:
                return self.reply(400, b'{"error":"invalid_order"}')
            except OrderConflict:
                return self.reply(409, b'{"error":"order_id_conflict"}')
            except OfferRejected as error:
                return self.reply(422, canonical_json({"error": str(error)}))
            except (OSError, sqlite3.Error, subprocess.TimeoutExpired, ValueError):
                return self.reply(503, b'{"error":"csv_unavailable"}')
            reply = json.dumps({"order_id": order_id, "status": "delivered"}).encode("ascii")
            self.reply(201 if created else 200, reply, result_link=f"/api/orders/{order_id}/result")

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path, help="dedicated private CSV demo database")
    parser.add_argument("--port", type=int, default=18770)
    args = parser.parse_args()
    try:
        initialize(args.database)
        with HTTPServer(("127.0.0.1", args.port), handler_for(args.database)) as server:
            server.serve_forever()
    except (OSError, ValueError, sqlite3.Error):
        parser.exit(1, "csv demo: cannot open the dedicated database or loopback listener\n")


if __name__ == "__main__":
    main()

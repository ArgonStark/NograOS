#!/usr/bin/env python3
"""Accept authenticated quote requests on loopback and delegate admission to nogra-intake."""
import argparse
from contextlib import closing
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import threading
import time

import context_channel
import inference_quotes
from delivery import has_matching_paid_receipt
from serve import read_delivery

MAX_BODY = 256 * 1024
RECEIVE_SECONDS = 5
DEFAULT_BINARY = Path(__file__).resolve().parents[1] / "target/debug/nogra-intake"


def request_quoted_check(database, raw, snapshot_bytes):
    snapshot = json.loads(snapshot_bytes)
    order_id = json.loads(raw)["order_id"]
    if snapshot["order_id"] != order_id:
        raise ValueError("order mismatch")
    decision = (snapshot["status"], snapshot["guard"]["decision"])
    if decision == ("rejected", "denied"):
        return
    if decision != ("quoted", "approved"):
        raise ValueError("unknown admission decision")
    with closing(sqlite3.connect(Path(database).resolve().as_uri() + "?mode=rw", uri=True, timeout=2)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.executescript(context_channel.SCHEMA)
        context_channel.request_check(db, order_id)
    if int(time.time()) >= snapshot["quote"]["deadline_unix_s"]:
        raise ValueError("quote expired")


def result_digest(value):
    # A canonical hex encoding of 32 buyer-generated random bytes.
    if not re.fullmatch(r"[a-f0-9]{64}", value):
        return None
    return hashlib.sha256(bytes.fromhex(value)).hexdigest()


def read_buyer_result(database, order_id, digest, *, binding_only=False, text_inference=False):
    missing = (404, b'{"error":"result_unavailable"}', None)
    if not Path(database).is_file():
        return missing
    with closing(sqlite3.connect(Path(database).resolve().as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
        db.execute("BEGIN")
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='result_readers' AND type='table'").fetchone():
            return missing
        reader = db.execute("""SELECT token_digest,snapshot_json FROM result_readers JOIN admissions USING(order_id)
                               WHERE order_id=?""", (order_id,)).fetchone()
        if not reader or not hmac.compare_digest(reader[0], digest):
            return missing
        snapshot = json.loads(reader[1])
        if not isinstance(snapshot, dict) or snapshot.get("order_id") != order_id:
            return missing
        is_inference = snapshot.get("service_id") == "text-inference"
        if is_inference and not text_inference:
            return missing
        if binding_only:
            return 204, b"", "text-inference" if is_inference else None
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='paid_deliveries' AND type='table'").fetchone():
            return missing
        guard = snapshot.get("guard")
        if (snapshot.get("status") != "quoted" or not isinstance(guard, dict) or guard.get("decision") != "approved"
                or not has_matching_paid_receipt(db, order_id, snapshot.get("quote", {}))):
            return missing
        raw_request, = db.execute("SELECT request_json FROM admissions WHERE order_id=?", (order_id,)).fetchone()
        request = json.loads(raw_request)
        if not isinstance(request, dict) or request.get("order_id") != order_id:
            return missing
        delivery = read_delivery(db, order_id)
        if not delivery or delivery[0] != "delivered":
            return missing
        result = json.loads(delivery[5])
        if not isinstance(result, dict) or result.get("order_id") != order_id:
            raise ValueError("stored result does not match the admission")
        if is_inference:
            from inference_queue import check_delivered
            check_delivered(db, order_id, result)
        return 200, delivery[5].encode("utf-8"), None


class PrivateOrderHandler(BaseHTTPRequestHandler):
    result_routes = ()

    def setup(self):
        super().setup()
        self.connection.settimeout(RECEIVE_SECONDS)
        self.deadline = time.monotonic() + RECEIVE_SECONDS
        # A socket timeout alone resets on every byte of a slow request.
        self.timer = threading.Timer(RECEIVE_SECONDS, self.end_receive)
        self.timer.daemon = True
        self.timer.start()

    def end_receive(self):
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def finish(self):
        try:
            super().finish()
        finally:
            self.timer.cancel()

    def log_message(self, fmt, *args):
        pass

    def reply(self, status, data, *, result_link=None, allow=None, order_service=None):
        self.close_connection = True
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            if status != 204:
                self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if allow:
                self.send_header("Allow", allow)
            if result_link:
                self.send_header("Link", f'<{result_link}>; rel="result"')
            if order_service:
                self.send_header("Nogra-Order-Service", order_service)
            self.end_headers()
            if self.command != "HEAD" and status != 204:
                self.wfile.write(data)
        except OSError:
            pass

    def send_error(self, code, message=None, explain=None):
        # The standard HTML error page can echo parts of the request line.
        self.reply(code, b'{"error":"http_error"}')

    def do_HEAD(self):
        self.get_result()

    def do_GET(self):
        self.get_result()

    def get_result(self):
        route = re.fullmatch(r"/api/orders/([A-Za-z0-9_-]{1,64})/(result|result-binding)", self.path)
        if not route or route[2] not in self.result_routes:
            return self.reply(404, b'{"error":"not_found"}')
        if self.command == "HEAD" and route[2] == "result":
            return self.reply(405, b'{"error":"method_not_allowed"}', allow="GET")
        digest = self.buyer_digest()
        if digest is None:
            return self.reply(401, b'{"error":"unauthorized"}')
        try:
            status, data, service = self.lookup_result(route[1], digest, binding_only=route[2] == "result-binding")
            return self.reply(status, data, order_service=service)
        except (OSError, sqlite3.Error, ValueError, TypeError, RecursionError):
            return self.reply(503, b'{"error":"result_unavailable"}')

    def buyer_digest(self):
        auth = self.headers.get_all("Authorization", [])
        match = re.fullmatch(r"Bearer ([a-f0-9]{64})", auth[0]) if len(auth) == 1 else None
        return result_digest(match[1]) if match else None

    def receive_json(self, limit):
        media = self.headers.get_all("Content-Type", [])
        if len(media) != 1 or not re.fullmatch(
            r'application/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?', media[0], re.I | re.ASCII
        ) or "Content-Encoding" in self.headers:
            return self.reply(415, b'{"error":"expected_json"}')
        lengths = self.headers.get_all("Content-Length", [])
        if "Transfer-Encoding" in self.headers or len(lengths) != 1 or not re.fullmatch(r"[0-9]+", lengths[0]):
            return self.reply(400, b'{"error":"invalid_length"}')
        if len(lengths[0]) > 6 or int(lengths[0]) > limit:
            return self.reply(413, b'{"error":"body_too_large"}')
        size = int(lengths[0])
        try:
            raw = self.rfile.read(size)
        except OSError:
            return
        self.timer.cancel()
        if time.monotonic() >= self.deadline or len(raw) != size:
            return self.reply(400, b'{"error":"incomplete_request"}')

        return raw


def handler_for(database, binary, token, *, request_context_check=False, buyer_results=False,
                min_order_tinybar=None, text_inference=False, inference_pilot=False):
    if not re.fullmatch(r"[A-Za-z0-9]{32,}", token):
        raise ValueError("Set NOGRA_INTAKE_TOKEN to a dedicated random alphanumeric token of at least 32 characters.")
    if text_inference and not buyer_results:
        raise ValueError("text-inference quotes require private buyer results")
    if inference_pilot and (not text_inference or min_order_tinybar is not None):
        raise ValueError("the dedicated pilot requires --text-inference and the published price")
    command = [binary]
    if min_order_tinybar is not None:
        if (not isinstance(min_order_tinybar, str) or not re.fullmatch(r"[1-9][0-9]{0,18}", min_order_tinybar)
                or int(min_order_tinybar) > 2**63 - 1):
            raise ValueError("--min-order-tinybar requires an integer from 1 to 9223372036854775807 in canonical decimal form")
        command.extend(["--min-order-tinybar", min_order_tinybar])
    authorization = ("Bearer " + token).encode("ascii")

    class Handler(PrivateOrderHandler):
        result_routes = ("result", "result-binding") if buyer_results else ()

        def intake_authorized(self):
            auth = self.headers.get_all("Authorization", [])
            return len(auth) == 1 and hmac.compare_digest(auth[0].encode("latin-1"), authorization)

        def do_GET(self):
            if not text_inference or self.path != "/api/internal/inference/availability":
                return super().do_GET()
            if not self.intake_authorized():
                return self.reply(401, b'{"error":"unauthorized"}')
            uri = Path(database).resolve().as_uri() + "?mode=ro"
            try:
                with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
                    status = inference_quotes.worker_observation(db)
            except (OSError, sqlite3.Error):
                status = inference_quotes.UNAVAILABLE
            return self.reply(200, json.dumps(status).encode("utf-8"))

        def lookup_result(self, order_id, digest, *, binding_only):
            return read_buyer_result(database, order_id, digest, binding_only=binding_only,
                                     text_inference=text_inference)

        def do_POST(self):
            if self.path != "/api/quotes":
                return self.reply(404, b'{"error":"not_found"}')
            if not self.intake_authorized():
                return self.reply(401, b'{"error":"unauthorized"}')
            readers = self.headers.get_all("Nogra-Result-Token", [])
            reader = None
            if readers:
                if not buyer_results:
                    return self.reply(400, b'{"error":"buyer_results_disabled"}')
                reader = result_digest(readers[0]) if len(readers) == 1 else None
                if reader is None or hmac.compare_digest(readers[0], token):
                    return self.reply(400, b'{"error":"invalid_result_token"}')
            raw = self.receive_json(MAX_BODY)
            if raw is None:
                return

            inference_order = False
            if text_inference:
                try:
                    supplied = json.loads(raw.decode("utf-8"))
                    inference_order = isinstance(supplied, dict) and supplied.get("service_id") == "text-inference"
                except (ValueError, RecursionError):
                    return self.reply(400, b'{"error":"invalid_order"}')
                if inference_order and reader is None:
                    return self.reply(400, b'{"error":"result_token_required"}')
            if inference_pilot and not inference_order:
                return self.reply(400, b'{"error":"outside_inference_pilot"}')
            try:
                bound_flag = "--stdin-text-inference-with-result" if inference_order else "--stdin-with-result"
                admission = [*command, "--inference-pilot"] if inference_pilot else command
                args = [*admission, bound_flag, database, reader] if reader else [*admission, "--stdin", database]
                proc = subprocess.run(args, input=raw, stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL, env={}, timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                return self.reply(503, b'{"error":"intake_unavailable"}')
            if proc.returncode == 2:
                return self.reply(400, b'{"error":"invalid_order"}')
            if proc.returncode == 3:
                return self.reply(409, b'{"error":"order_id_conflict"}')
            if proc.returncode == 4:
                return self.reply(400, b'{"error":"outside_inference_pilot"}')
            if proc.returncode != 0:
                return self.reply(503, b'{"error":"intake_unavailable"}')
            if request_context_check and not inference_order:
                try:
                    request_quoted_check(database, raw, proc.stdout)
                except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, RecursionError):
                    return self.reply(503, b'{"error":"context_check_unavailable"}')
            response = proc.stdout
            link = None
            if reader:
                # The buyer already holds the token; the response carries only the authorized result path.
                order = json.loads(proc.stdout)
                if order["status"] == "quoted":
                    link = "/api/orders/" + order["order_id"] + "/result"
                    if inference_order:
                        try:
                            uri = Path(database).resolve().as_uri() + "?mode=rw"
                            with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
                                db.execute("PRAGMA foreign_keys=ON")
                                order["inference_capacity"] = inference_quotes.request_status(
                                    db, order["order_id"], reader, time.time_ns())
                        except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, RecursionError):
                            order["inference_capacity"] = inference_quotes.UNAVAILABLE
                        response = json.dumps(order).encode("utf-8")
            self.reply(200, response, result_link=link)

    return Handler


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--port", type=int, default=8767)
    parser.add_argument("--intake-bin", type=Path, default=DEFAULT_BINARY)
    parser.add_argument("--min-order-tinybar", help="operator minimum quote in tinybar for newly admitted orders")
    parser.add_argument("--request-context-check", action="store_true",
                        help="request a private worker context check for each approved quote")
    parser.add_argument("--buyer-results", action="store_true",
                        help="bind a buyer-supplied result token to a new order and enable private result reads")
    parser.add_argument("--text-inference", action="store_true", help="also accept v2 text-inference quotes")
    parser.add_argument("--inference-pilot", action="store_true", help="use the published dedicated inference pilot terms")
    args = parser.parse_args()
    try:
        binary = args.intake_bin.resolve(strict=True)
        handler = handler_for(args.database.resolve(), binary, os.environ.get("NOGRA_INTAKE_TOKEN", ""),
                              request_context_check=args.request_context_check, buyer_results=args.buyer_results,
                              min_order_tinybar=args.min_order_tinybar, text_inference=args.text_inference,
                              inference_pilot=args.inference_pilot)
        with HTTPServer(("127.0.0.1", args.port), handler) as server:
            server.serve_forever()
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")

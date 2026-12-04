#!/usr/bin/env python3
"""Accept authenticated quote requests on loopback and delegate admission to nogra-intake."""
import argparse
from contextlib import closing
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


def handler_for(database, binary, token, *, request_context_check=False):
    if not re.fullmatch(r"[A-Za-z0-9]{32,}", token):
        raise ValueError("Set NOGRA_INTAKE_TOKEN to a dedicated random alphanumeric token of at least 32 characters.")
    authorization = ("Bearer " + token).encode("ascii")

    class Handler(BaseHTTPRequestHandler):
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

        def reply(self, status, data):
            self.close_connection = True
            try:
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
            except OSError:
                pass

        def send_error(self, code, message=None, explain=None):
            # The standard HTML error page can echo parts of the request line.
            self.reply(code, b'{"error":"http_error"}')

        def do_POST(self):
            if self.path != "/api/quotes":
                return self.reply(404, b'{"error":"not_found"}')
            auth = self.headers.get_all("Authorization", [])
            if len(auth) != 1 or not hmac.compare_digest(auth[0].encode("latin-1"), authorization):
                return self.reply(401, b'{"error":"unauthorized"}')
            media = self.headers.get_all("Content-Type", [])
            if len(media) != 1 or not re.fullmatch(
                r'application/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?', media[0], re.I | re.ASCII
            ) or "Content-Encoding" in self.headers:
                return self.reply(415, b'{"error":"expected_json"}')
            lengths = self.headers.get_all("Content-Length", [])
            if "Transfer-Encoding" in self.headers or len(lengths) != 1 or not re.fullmatch(r"[0-9]+", lengths[0]):
                return self.reply(400, b'{"error":"invalid_length"}')
            if len(lengths[0]) > 6 or int(lengths[0]) > MAX_BODY:
                return self.reply(413, b'{"error":"body_too_large"}')
            size = int(lengths[0])
            try:
                raw = self.rfile.read(size)
            except OSError:
                return
            self.timer.cancel()
            if time.monotonic() >= self.deadline or len(raw) != size:
                return self.reply(400, b'{"error":"incomplete_request"}')

            try:
                proc = subprocess.run([binary, "--stdin", database], input=raw, stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL, env={}, timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                return self.reply(503, b'{"error":"intake_unavailable"}')
            if proc.returncode == 2:
                return self.reply(400, b'{"error":"invalid_order"}')
            if proc.returncode == 3:
                return self.reply(409, b'{"error":"order_id_conflict"}')
            if proc.returncode != 0:
                return self.reply(503, b'{"error":"intake_unavailable"}')
            if request_context_check:
                try:
                    request_quoted_check(database, raw, proc.stdout)
                except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, RecursionError):
                    return self.reply(503, b'{"error":"context_check_unavailable"}')
            self.reply(200, proc.stdout)

    return Handler


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--port", type=int, default=8767)
    parser.add_argument("--intake-bin", type=Path, default=DEFAULT_BINARY)
    parser.add_argument("--request-context-check", action="store_true",
                        help="request a private worker context check for each approved quote")
    args = parser.parse_args()
    try:
        binary = args.intake_bin.resolve(strict=True)
        handler = handler_for(args.database.resolve(), binary, os.environ.get("NOGRA_INTAKE_TOKEN", ""),
                              request_context_check=args.request_context_check)
        with HTTPServer(("127.0.0.1", args.port), handler) as server:
            server.serve_forever()
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")

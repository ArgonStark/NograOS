from contextlib import closing, redirect_stderr
import http.client
from http.server import HTTPServer
import io
import json
import select
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import context_channel
import quote_http


ROOT = Path(__file__).resolve().parents[1]
TOKEN = "fixtureIntakeCredentialForLocalTests123"
PRIVATE = "private fixture document"


class QuoteHTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        artifacts = subprocess.check_output(["cargo", "build", "--locked", "--offline", "-p", "nogra-intake",
                                             "--message-format=json"], cwd=ROOT)
        cls.binary, = [item["executable"] for item in map(json.loads, artifacts.splitlines()) if item.get("executable")]

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "orders.sqlite3"
        self.order = json.loads((ROOT / "contracts/examples/order.json").read_text())
        self.order["documents"][0]["text"] = PRIVATE
        self.log = io.StringIO()
        capture = redirect_stderr(self.log)
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)
        server = HTTPServer(("127.0.0.1", 0), quote_http.handler_for(self.db, self.binary, TOKEN))
        self.server = server
        self.port = server.server_port
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

    def enable_context_checks(self):
        self.server.RequestHandlerClass = quote_http.handler_for(self.db, self.binary, TOKEN, request_context_check=True)

    def send(self, body, *, auth=TOKEN, path="/api/quotes", method="POST", media="application/json"):
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)) as conn:
            conn.request(method, path, body=body, headers={"Authorization": "Bearer " + auth, "Content-Type": media})
            response = conn.getresponse()
            raw = response.read()
            for private in [TOKEN.encode(), PRIVATE.encode(), b"nogra-intake:"]:
                self.assertNotIn(private, raw)
                self.assertNotIn(private, self.log.getvalue().encode())
            return response.status, json.loads(raw)

    def test_quote_replay_and_conflict_use_the_original_rust_snapshot(self):
        body = json.dumps(self.order)
        status, first = self.send(body)
        self.assertEqual((status, first["status"], first["quote"]["amount_atomic"]), (200, "quoted", "6600"))
        self.assertEqual(self.send(json.dumps(self.order, sort_keys=True)), (200, first))
        self.assertEqual(self.send(json.dumps(dict(self.order, question="different"))),
                         (409, {"error": "order_id_conflict"}))
        self.assertEqual(self.send(body), (200, first))
        with closing(sqlite3.connect(self.db)) as db:
            saved, = db.execute("SELECT snapshot_json FROM admissions").fetchall()
            self.assertEqual(json.loads(saved[0]), first)
            self.assertEqual(db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(),
                             [("admissions",)])

    def test_context_queue_retry_preserves_rust_snapshot_and_active_lease(self):
        self.enable_context_checks()
        body = json.dumps(self.order)
        order_id = self.order["order_id"]
        with closing(sqlite3.connect(self.db)) as db:
            db.executescript(context_channel.SCHEMA)
            db.execute("CREATE TRIGGER blocked BEFORE INSERT ON context_checks "
                       "BEGIN SELECT RAISE(ABORT, 'private fixture document'); END")
            self.assertEqual(self.send(body), (503, {"error": "context_check_unavailable"}))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM context_checks").fetchone(), (0,))
            snapshot = json.loads(db.execute("SELECT snapshot_json FROM admissions WHERE order_id=?", (order_id,)).fetchone()[0])
            self.assertEqual(snapshot["status"], "quoted")
            db.execute("DROP TRIGGER blocked")
            self.assertEqual(self.send(body), (200, snapshot))
            self.assertEqual(context_channel.status(db, order_id), {"state": "pending"})
            self.assertEqual(context_channel.claim(db, b"fixture-worker")["order_id"], order_id)
            leased = db.execute("SELECT * FROM context_checks").fetchall()
            self.assertEqual(len(leased), 1)
            self.assertEqual(self.send(json.dumps(self.order, sort_keys=True)), (200, snapshot))
            self.assertEqual(context_channel.status(db, order_id), {"state": "checking"})
            self.assertEqual(db.execute("SELECT * FROM context_checks").fetchall(), leased)
            self.assertIsNone(context_channel.claim(db, b"another-worker"))
            tables = db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            self.assertCountEqual(tables, [("admissions",), ("context_checks",)])

    def test_invalid_conflicting_and_denied_orders_do_not_request_context_checks(self):
        # A quote created before enabling the option can have no check yet.
        self.assertEqual(self.send(json.dumps(self.order))[0], 200)
        self.enable_context_checks()
        self.assertEqual(self.send(b"{"), (400, {"error": "invalid_order"}))
        self.assertEqual(self.send(json.dumps(dict(self.order, question="different"))),
                         (409, {"error": "order_id_conflict"}))
        for reason, changes in [("over_budget", {"max_amount_atomic": "1"}),
                                ("deadline_too_short", {"delivery_window_secs": 1})]:
            status, quote = self.send(json.dumps(dict(self.order, order_id=reason, **changes)))
            self.assertEqual((status, quote["status"], quote["guard"]["reason"]), (200, "rejected", reason))
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(),
                             [("admissions",)])

    def test_expired_quote_replay_returns_private_error_without_queueing(self):
        body = json.dumps(self.order)
        status, snapshot = self.send(body)
        self.assertEqual(status, 200)
        self.enable_context_checks()
        with patch("time.time", return_value=snapshot["quote"]["deadline_unix_s"]):
            self.assertEqual(self.send(body), (503, {"error": "context_check_unavailable"}))
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM context_checks").fetchone(), (0,))

    def test_budget_and_deadline_denials_are_replayable_decisions(self):
        for reason, changes in [("over_budget", {"max_amount_atomic": "1"}),
                                ("deadline_too_short", {"delivery_window_secs": 1})]:
            body = json.dumps(dict(self.order, order_id=reason, **changes))
            status, decision = self.send(body)
            self.assertEqual((status, decision["status"], decision["guard"]["reason"]), (200, "rejected", reason))
            self.assertEqual(self.send(body), (200, decision))

    def test_invalid_input_and_unavailable_database_have_private_errors(self):
        for body in [b"\xff", b"{", b'{"version":1,"version":1}', json.dumps(dict(self.order, secret=PRIVATE)),
                     json.dumps(dict(self.order, max_amount_atomic="01"))]:
            self.assertEqual(self.send(body), (400, {"error": "invalid_order"}))
        self.db.mkdir()
        self.assertEqual(self.send(json.dumps(self.order)), (503, {"error": "intake_unavailable"}))

    def test_route_auth_media_and_body_limits(self):
        body = json.dumps(self.order)
        self.assertEqual(self.send(body, auth="wrong")[0], 401)
        self.assertEqual(self.send(body, path="/api/quotes?token=" + TOKEN)[0], 404)
        self.assertNotEqual(self.send(body, method="GET")[0], 200)
        self.assertEqual(self.send(body, media="text/plain")[0], 415)
        self.assertEqual(self.send(b" " * (quote_http.MAX_BODY + 1))[0], 413)
        self.assertFalse(self.db.exists())

    def test_ambiguous_framing_and_incomplete_body_never_reach_admission(self):
        for headers in [[], ["Content-Length: -1"], ["Content-Length: 1", "Content-Length: 1"],
                        ["Content-Length: 1", "Transfer-Encoding: chunked"]]:
            with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)) as conn:
                conn.putrequest("POST", "/api/quotes")
                conn.putheader("Authorization", "Bearer " + TOKEN)
                conn.putheader("Content-Type", "application/json")
                for header in headers:
                    conn.putheader(*header.split(": "))
                conn.endheaders()
                self.assertEqual(conn.getresponse().status, 400)
        with patch.object(quote_http, "RECEIVE_SECONDS", 0.3):
            with socket.create_connection(("127.0.0.1", self.port), timeout=2) as conn:
                conn.sendall((f"POST /api/quotes HTTP/1.1\r\nAuthorization: Bearer {TOKEN}\r\n"
                              "Content-Type: application/json\r\nContent-Length: 200\r\n\r\n").encode())
                # Send more often than the per-read timeout, past the total receive deadline.
                end = time.monotonic() + 2
                while time.monotonic() < end:
                    if select.select([conn], [], [], 0.06)[0]:
                        self.assertEqual(conn.recv(1), b"")
                        break
                    conn.sendall(b" ")
                else:
                    self.fail("connection stayed open past the receive deadline")
        self.assertFalse(self.db.exists())

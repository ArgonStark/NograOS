from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stderr
import hashlib
import http.client
from http.server import HTTPServer
import io
import json
import select
import secrets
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
from delivery import SCHEMA as DELIVERY_SCHEMA, settled_receipt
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

    def buyer_http(self, method, path, *, headers=(), order=None, port=None):
        data = json.dumps(order).encode() if order is not None else None
        with closing(http.client.HTTPConnection("127.0.0.1", port or self.port, timeout=5)) as conn:
            conn.putrequest(method, path)
            for name, value in headers:
                conn.putheader(name, value)
            if data is not None:
                conn.putheader("Content-Type", "application/json")
                conn.putheader("Content-Length", str(len(data)))
            conn.endheaders(data)
            res = conn.getresponse()
            self.assertEqual(res.getheader("Cache-Control"), "no-store")
            return res.status, json.loads(res.read()), res.getheader("Link")

    def bind(self, order, key, *, port=None):
        headers = [("Authorization", "Bearer " + TOKEN), ("Nogra-Result-Token", key)]
        return self.buyer_http("POST", "/api/quotes", headers=headers, order=order, port=port)

    def test_opt_in_and_original_admission_control_the_result_binding(self):
        key = secrets.token_hex(32)
        other = secrets.token_hex(32)
        order_id = self.order["order_id"]
        url = f"/api/orders/{order_id}/result"
        self.assertEqual(self.bind(self.order, key)[0], 400)
        self.assertEqual(self.buyer_http("GET", url)[0], 404)
        self.assertFalse(self.db.exists())
        self.server.RequestHandlerClass = quote_http.handler_for(self.db, self.binary, TOKEN, buyer_results=True)
        for invalid in ("", "x" * 64, "ab" * 31, "ABCDEF" * 11):
            self.assertEqual(self.bind(self.order, invalid)[0], 400)
        auth = [("Authorization", "Bearer " + TOKEN)]
        self.assertEqual(self.buyer_http("POST", "/api/quotes", order=self.order,
                                        headers=auth + [("Nogra-Result-Token", key)] * 2)[0], 400)
        self.assertEqual(self.buyer_http("POST", "/api/quotes", order=self.order,
                                        headers=[("Nogra-Result-Token", key)])[0], 401)
        self.assertFalse(self.db.exists())

        legacy = dict(self.order, order_id="legacy")
        self.assertEqual(self.send(json.dumps(legacy))[0], 200)
        self.assertEqual(self.bind(legacy, key)[0], 409)
        self.assertEqual(self.send(json.dumps(legacy))[0], 200)
        initial = self.bind(self.order, key)
        self.assertEqual((initial[0], initial[2]), (200, f'<{url}>; rel="result"'))
        self.assertEqual(self.bind(dict(reversed(list(self.order.items()))), key), initial)
        self.assertEqual(self.bind(self.order, other)[0], 409)
        self.assertEqual(self.bind(dict(self.order, question="different"), key)[0], 409)
        self.assertEqual(self.send(json.dumps(self.order))[0], 409)
        self.assertEqual(self.bind(dict(self.order, order_id="second"), key)[0], 409)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT order_id,token_digest FROM result_readers").fetchall(),
                             [(order_id, hashlib.sha256(bytes.fromhex(key)).hexdigest())])
            self.assertFalse(db.execute("SELECT 1 FROM admissions WHERE order_id='second'").fetchone())
        for secret in (key, other):
            self.assertNotIn(secret, repr(initial))
            self.assertNotIn(secret.encode(), self.db.read_bytes())
            self.assertNotIn(secret, self.log.getvalue())

    def test_private_binding_resource_checks_reader_without_fetching_delivery(self):
        self.server.RequestHandlerClass = quote_http.handler_for(self.db, self.binary, TOKEN, buyer_results=True)
        key = secrets.token_hex(32)
        self.assertEqual(self.bind(self.order, key)[0], 200)
        route = f"/api/orders/{self.order['order_id']}"
        with closing(http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)) as conn:
            for method in ('GET', 'HEAD'):
                conn.request(method, route + '/result-binding', headers={'Authorization': 'Bearer ' + key})
                res = conn.getresponse()
                self.assertEqual((res.status, res.getheader('Content-Length'), res.read()), (204, None, b''))
            conn.request('HEAD', route + '/result-binding', headers={'Authorization': 'Bearer ' + secrets.token_hex(32)})
            res = conn.getresponse()
            self.assertEqual((res.status, res.read()), (404, b''))
            with patch.object(quote_http, 'read_buyer_result', side_effect=AssertionError('unexpected result read')):
                conn.request('HEAD', route + '/result', headers={'Authorization': 'Bearer ' + key})
                res = conn.getresponse()
                self.assertEqual((res.status, res.getheader('Allow'), res.read()), (405, 'GET', b''))

    def test_result_read_requires_that_orders_bearer_and_a_paid_delivery(self):
        self.server.RequestHandlerClass = quote_http.handler_for(self.db, self.binary, TOKEN, buyer_results=True)
        keys = [secrets.token_hex(32) for _ in range(2)]
        results = []
        for n, key in enumerate(keys):
            order_id = f"buyer-{n}"
            order = dict(self.order, order_id=order_id)
            self.assertEqual(self.bind(order, key)[0], 200)
            results.append({"order_id": order_id, "rows": [{"id": "notice", "answer": str(n), "evidence": PRIVATE}]})

        def read(n, key):
            return self.buyer_http("GET", f"/api/orders/buyer-{n}/result", headers=[("Authorization", "Bearer " + key)])

        self.assertEqual(read(0, keys[0])[0], 404)
        with closing(sqlite3.connect(self.db)) as db, db:
            db.executescript(DELIVERY_SCHEMA)
            for n, result in enumerate(results):
                db.execute("INSERT INTO deliveries(order_id,state,queued_s,result_json) VALUES(?,'delivered',1,?)",
                           (result["order_id"], json.dumps(result)))
        self.assertEqual(read(0, keys[0])[0], 404)  # A manually completed demo job has no paid-delivery record.
        with closing(sqlite3.connect(self.db)) as db, db:
            db.executescript("""
                CREATE TABLE payment_orders (order_id TEXT PRIMARY KEY, quote TEXT);
                CREATE TABLE payment_attempts (order_id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE, status TEXT);
            """)
            for n, result in enumerate(results):
                order_id = result["order_id"]
                raw, = db.execute("SELECT snapshot_json FROM admissions WHERE order_id=?", (order_id,)).fetchone()
                quote = json.loads(raw)["quote"]
                tx = f"0.0.20@1700000000.{n:09d}"
                challenge = {"x402Version": 2, "accepts": [
                    {"scheme": "exact", "network": "hedera:mainnet", "asset": "0.0.0",
                     "amount": quote["amount_atomic"], "payTo": "0.0.10",
                     "extra": {"orderId": order_id, "feePayer": "0.0.20"}}]}
                db.execute("INSERT INTO payment_orders VALUES(?,?)", (order_id, json.dumps(challenge)))
                db.execute("INSERT INTO payment_attempts VALUES(?,?,'settled')", (order_id, tx))
                receipt = settled_receipt(db, order_id, quote, "0.0.10")
                db.execute("INSERT INTO paid_deliveries VALUES(?,?,?)", (order_id, tx, json.dumps(receipt)))
            db.execute("UPDATE deliveries SET state='running' WHERE order_id='buyer-1'")
        self.assertEqual(read(0, keys[0]), (200, results[0], None))
        self.assertEqual(read(0, keys[0]), (200, results[0], None))
        self.assertEqual(read(1, keys[1])[0], 404)
        self.assertEqual(read(0, keys[1]), read(1, keys[0]))
        self.assertEqual(read(0, keys[1]), (404, {"error": "result_unavailable"}, None))
        no_access = self.buyer_http("GET", "/api/orders/buyer-0/result")
        self.assertEqual(no_access[0], 401)
        self.assertEqual(self.buyer_http("GET", "/api/orders/buyer-0/result",
                                        headers=[("Authorization", "Bearer " + keys[0])] * 2), no_access)
        self.assertEqual(read(0, TOKEN), no_access)
        self.assertEqual(self.buyer_http("GET", "/api/orders/buyer-0/result?token=" + keys[0])[0], 404)
        self.assertEqual(self.buyer_http("GET", "/api/orders/buyer-0/snapshot",
                                        headers=[("Authorization", "Bearer " + keys[0])])[0], 404)
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE deliveries SET state='delivered' WHERE order_id='buyer-1'")
        self.assertEqual(read(1, keys[1]), (200, results[1], None))
        # Losing the original admission also revokes this result grant.
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE admissions SET request_json='{}' WHERE order_id='buyer-0'")
        self.assertEqual(read(0, keys[0])[0], 404)
        # A partial restore with orphaned delivery rows cannot reassign old results to a new buyer.
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("DELETE FROM admissions WHERE order_id='buyer-0'")
        new_key = secrets.token_hex(32)
        self.assertEqual(self.bind(dict(self.order, order_id="buyer-0"), new_key)[0], 409)
        self.assertEqual(read(0, new_key)[0], 404)
        for key in keys:
            self.assertNotIn(key, self.log.getvalue())

    def test_concurrent_admission_has_exactly_one_reader(self):
        handler = quote_http.handler_for(self.db, self.binary, TOKEN, buyer_results=True)
        self.server.RequestHandlerClass = handler
        keys = [secrets.token_hex(32) for _ in range(2)]
        with HTTPServer(("127.0.0.1", 0), handler) as other:
            thread = threading.Thread(target=other.serve_forever)
            thread.start()
            try:
                with ThreadPoolExecutor(2) as pool:
                    futures = [pool.submit(self.bind, self.order, key, port=port)
                               for key, port in zip(keys, [self.port, other.server_port])]
                    statuses = [future.result()[0] for future in futures]
            finally:
                other.shutdown()
                thread.join()
        self.assertEqual(sorted(statuses), [200, 409])
        winner = statuses.index(200)
        self.assertEqual(self.bind(self.order, keys[winner])[0], 200)
        self.assertEqual(self.bind(self.order, keys[1 - winner])[0], 409)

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

    def test_operator_floor_replay_and_budget_with_real_intake(self):
        def set_floor(value):
            self.server.RequestHandlerClass = quote_http.handler_for(
                self.db, self.binary, TOKEN, min_order_tinybar=value)

        set_floor("7001")
        self.order["max_amount_atomic"] = "7000"
        body = json.dumps(self.order)
        status, first = self.send(body)
        self.assertEqual((status, first["quote"]["amount_atomic"], first["guard"]["reason"]),
                         (200, "7001", "over_budget"))
        set_floor("1")
        self.assertEqual(self.send(body), (200, first))
        status, fresh = self.send(json.dumps(dict(self.order, order_id="fresh")))
        self.assertEqual((status, fresh["status"], fresh["quote"]["amount_atomic"]), (200, "quoted", "6600"))
        set_floor("9223372036854775807")
        self.assertEqual(self.send(json.dumps(dict(self.order, order_id="fresh"))), (200, fresh))
        self.assertEqual(self.send(json.dumps(dict(self.order, order_id="fresh", question="changed")))[0], 409)

    def test_bound_order_keeps_initial_price_and_reader_under_policy_changes(self):
        def set_floor(value):
            self.server.RequestHandlerClass = quote_http.handler_for(
                self.db, self.binary, TOKEN, buyer_results=True, min_order_tinybar=value)

        set_floor("7001")
        key = secrets.token_hex(32)
        order = dict(self.order, max_amount_atomic="7001")
        original = self.bind(order, key)
        self.assertEqual((original[0], original[1]["status"], original[1]["quote"]["amount_atomic"]),
                         (200, "quoted", "7001"))
        self.assertEqual(original[2], f'</api/orders/{order["order_id"]}/result>; rel="result"')
        below = dict(order, order_id="below-floor", max_amount_atomic="7000")
        second_key = secrets.token_hex(32)
        denied = self.bind(below, second_key)
        self.assertEqual((denied[0], denied[1]["guard"]["reason"], denied[1]["quote"]["amount_atomic"], denied[2]),
                         (200, "over_budget", "7001", None))
        set_floor("8000")
        self.assertEqual(self.bind(order, key), original)
        self.assertEqual(self.bind(order, secrets.token_hex(32))[0], 409)
        self.assertEqual(self.send(json.dumps(order))[0], 409)
        set_floor(None)
        self.assertEqual(self.bind(below, second_key), denied)

    def test_invalid_floor_fails_before_http_listener_or_database_creation(self):
        for value in ("0", "1.0", "01", " 5", "9223372036854775808"):
            with self.subTest(value=value):
                proc = subprocess.run(["python3", str(ROOT / "runtime/quote_http.py"), self.db,
                                       "--port", "0", "--intake-bin", self.binary, "--min-order-tinybar", value],
                                      env={"NOGRA_INTAKE_TOKEN": TOKEN}, capture_output=True, timeout=3)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(b"--min-order-tinybar", proc.stderr)
                self.assertFalse(self.db.exists())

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
        # The server rejects the declared length before reading any body. Sending a large
        # body after that close can reset the client socket before it reads the 413.
        with closing(http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)) as conn:
            conn.request('POST', '/api/quotes', headers={'Authorization': 'Bearer ' + TOKEN,
                         'Content-Type': 'application/json', 'Content-Length': str(quote_http.MAX_BODY + 1)})
            self.assertEqual(conn.getresponse().status, 413)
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

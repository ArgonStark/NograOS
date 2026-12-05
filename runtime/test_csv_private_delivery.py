from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import json
from pathlib import Path
import signal
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import csv_private_delivery as demo
import delivery
import inference_queue
import quote_http
from test_settled_dispatch import loopback_server


ORDER_ID = "csv-demo-001"
BUYER = "ca" * 32
OTHER = "cb" * 32
SUBMIT = "/api/csv-orders"
OFFER = "/api/csv-offer"
RESULT = f"/api/orders/{ORDER_ID}/result"
ORDER = json.loads((demo.ROOT / "contracts/examples/csv-demo-order.json").read_text(encoding="utf-8"))
UTF8_CSV = "شناسه,یادداشت\n۱,نمونه\n۲,آزمایش\n"


def request(port, route=SUBMIT, *, method="POST", buyer=BUYER, body=None):
    raw = json.dumps(body).encode("utf-8") if isinstance(body, dict) else body
    headers = {"Content-Type": "application/json"}
    if buyer:
        headers["Authorization"] = "Bearer " + buyer
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as connection:
        connection.request(method, route, body=raw, headers=headers)
        reply = connection.getresponse()
        return reply.status, dict(reply.getheaders()), reply.read()


class ExistingQueueBoundaryTests(unittest.TestCase):
    def test_csv_cannot_enter_either_queue_or_read_without_a_paid_link(self):
        # Pin the split this demo must preserve: the existing queues are typed and the
        # existing buyer result store serves paid deliveries only.
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "orders.sqlite3"
            with closing(sqlite3.connect(path)) as db:
                db.executescript("""
                    CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT);
                    CREATE TABLE result_readers(order_id TEXT PRIMARY KEY, token_digest TEXT);
                """ + delivery.SCHEMA)
                digest = quote_http.result_digest(BUYER)
                with db:
                    db.execute("INSERT INTO admissions VALUES (?,?,?)",
                               (ORDER_ID, json.dumps(ORDER), json.dumps({"version": 1, "service_id": "csv-summary"})))
                    db.execute("INSERT INTO result_readers VALUES (?,?)", (ORDER_ID, digest))
                with self.assertRaisesRegex(ValueError, "unsupported by the extraction queue"):
                    delivery.enqueue(db, ORDER_ID)
                with self.assertRaisesRegex(ValueError, "invalid inference admission"):
                    inference_queue.read_admission(db, ORDER_ID)
                self.assertEqual(db.execute("SELECT count(*) FROM deliveries").fetchone()[0], 0)
                with db:
                    db.execute("INSERT INTO deliveries(order_id,state,queued_s,result_json) VALUES (?,'delivered',0,?)",
                               (ORDER_ID, json.dumps({"order_id": ORDER_ID})))
            self.assertEqual(quote_http.read_buyer_result(path, ORDER_ID, digest)[0], 404)


class CsvPrivateDeliveryTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.path = Path(work.name) / "csv-demo.sqlite3"
        demo.initialize(self.path)

    def assert_empty(self):
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM csv_demo_orders").fetchone()[0], 0)

    def test_offer_rejects_price_change_and_too_little_time_before_running(self):
        manifest = json.loads((demo.ROOT / "contracts/csv-summary.service.json").read_bytes())["services"][0]
        with loopback_server(demo.handler_for(self.path)) as port:
            code, headers, raw = request(port, OFFER, method="GET", buyer="")
            self.assertEqual((code, headers["Cache-Control"]), (200, "no-store"))
            offer = json.loads(raw)
            self.assertEqual(offer, {
                "version": 2, "service_id": manifest["id"], "price_tinybar": "100", "billing": "unpaid_demo",
                "limits": manifest["input"]["limits"], "worker_timeout_seconds": manifest["worker"]["max_seconds"],
                "executor_timeout_seconds": 2, "min_remaining_seconds": 3,
                "output_fields": ["headers", "column_count", "row_count"],
            })
            with patch.object(demo, "execute_csv", side_effect=AssertionError("ran rejected order")), \
                    patch.object(demo, "time", return_value=1000):
                order = {**ORDER, "version": 2, "csv": UTF8_CSV, "price_tinybar": "100", "deadline_unix_s": 1002}
                for candidate, error in ((order, "deadline_too_close"),
                                         ({**order, "deadline_unix_s": 999}, "deadline_too_close"),
                                         ({**order, "price_tinybar": "99", "deadline_unix_s": 1003}, "price_changed")):
                    code, _, raw = request(port, body=candidate)
                    self.assertEqual((code, json.loads(raw)), (422, {"error": error}))
                self.assert_empty()

    def test_priced_order_pins_utf8_result_and_terms_across_restart(self):
        order = {**ORDER, "version": 2, "csv": UTF8_CSV, "price_tinybar": "100", "deadline_unix_s": 1003}
        with patch.object(demo, "time", return_value=1000), \
                patch.object(demo, "execute_csv", wraps=demo.execute_csv) as worker, \
                loopback_server(demo.handler_for(self.path)) as port:
            status, headers, _ = request(port, body=order)
            self.assertEqual((status, headers["Link"]), (201, f'<{RESULT}>; rel="result"'))
            status, headers, result = request(port, RESULT, method="GET")
            self.assertEqual((status, headers["Cache-Control"]), (200, "no-store"))
            self.assertEqual(json.loads(result), {
                "version": 2, "service_id": "csv-summary", "order_id": ORDER_ID, "headers": ["شناسه", "یادداشت"],
                "column_count": 2, "row_count": 2,
                "quote": {"billing": "unpaid_demo", "price_tinybar": "100", "deadline_unix_s": 1003},
                "output_sha256": "2a4a4a327289a99a4fb856046f316186b1f1c75e5944866d0cecf1f482b7e430",
            })
            worker.assert_called_once_with(UTF8_CSV.encode("utf-8"))

        demo.initialize(self.path)
        with patch.object(demo, "time", return_value=1004), \
                patch.object(demo, "execute_csv", side_effect=AssertionError("re-executed")), \
                loopback_server(demo.handler_for(self.path)) as port:
            self.assertEqual(request(port, body=order)[0], 200)
            for change in ({"price_tinybar": "101"}, {"deadline_unix_s": 1040}, {"csv": UTF8_CSV + "۳,دیگر\n"}):
                self.assertEqual(request(port, body={**order, **change})[0], 409)
            self.assertEqual(request(port, body=order, buyer=OTHER)[0], 409)
            self.assertEqual(request(port, body={**ORDER, "csv": UTF8_CSV})[0], 409)
            self.assertEqual(request(port, RESULT, method="GET", buyer=OTHER)[0], 404)
            self.assertEqual(request(port, RESULT, method="GET")[::2], (200, result))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM csv_demo_orders").fetchone()[0], 1)
        for secret in (BUYER.encode(), UTF8_CSV.encode(), "آزمایش".encode()):
            self.assertNotIn(secret, self.path.read_bytes())
        print(json.dumps({"scope": "loopback_csv_acceptance", "result_replay": "byte_identical", "wrong_bearer": 404,
                          "worker_runs": worker.call_count, "deliveries": 1,
                          "billing": json.loads(result)["quote"]["billing"]}), flush=True)

    def test_priced_order_worker_disconnect_discards_attempt_and_accepts_retry(self):
        order = {**ORDER, "version": 2, "csv": UTF8_CSV, "price_tinybar": "100",
                 "deadline_unix_s": int(time.time()) + 60}

        def disconnected(command, *, cwd, env, **_):
            with subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL) as child:
                child.kill()
                stdout, _ = child.communicate(timeout=2)
            self.assertEqual(child.returncode, -signal.SIGKILL)
            return subprocess.CompletedProcess(command, child.returncode, stdout)

        with loopback_server(demo.handler_for(self.path)) as port:
            with patch.object(demo.subprocess, "run", side_effect=disconnected) as worker:
                code, _, raw = request(port, body=order)
                self.assertEqual((code, json.loads(raw)), (503, {"error": "csv_unavailable"}))
                worker.assert_called_once()
            self.assertEqual(request(port, RESULT, method="GET")[0], 404)
            self.assert_empty()
        demo.initialize(self.path)
        with patch.object(demo, "execute_csv", wraps=demo.execute_csv) as worker, \
                loopback_server(demo.handler_for(self.path)) as port:
            self.assertEqual(request(port, body=order)[0], 201)
            self.assertEqual(request(port, body=order)[0], 200)
            self.assertEqual(request(port, RESULT, method="GET")[0], 200)
            worker.assert_called_once()

    def test_priced_order_rejects_invalid_input_and_a_late_result(self):
        order = {**ORDER, "version": 2, "csv": UTF8_CSV, "price_tinybar": "100", "deadline_unix_s": 1003}
        with loopback_server(demo.handler_for(self.path)) as port:
            with patch.object(demo, "time", return_value=1000):
                for change in ({"csv": "é" * 32769}, {"csv": 'x\n"broken'}, {"csv": "x\n" + "1\n" * 501},
                               {"price_tinybar": 100}, {"deadline_unix_s": True}):
                    code, _, raw = request(port, body={**order, **change})
                    self.assertEqual((code, json.loads(raw)), (400, {"error": "invalid_order"}))
            with patch.object(demo, "time", side_effect=[1000, 1003]):
                code, _, raw = request(port, body=order)
                self.assertEqual((code, json.loads(raw)), (422, {"error": "deadline_too_close"}))
            self.assert_empty()

    def test_sample_replays_without_execution_after_restart(self):
        with loopback_server(demo.handler_for(self.path)) as port:
            status, headers, body = request(port, body=ORDER)
            self.assertEqual((status, headers["Link"], json.loads(body)),
                             (201, f'<{RESULT}>; rel="result"', {"order_id": ORDER_ID, "status": "delivered"}))
            status, headers, result = request(port, RESULT, method="GET")
            self.assertEqual((status, headers["Cache-Control"], json.loads(result)), (200, "no-store", {
                "version": 1, "service_id": "csv-summary", "order_id": ORDER_ID,
                "headers": ["id", "note"], "column_count": 2, "row_count": 2,
            }))

        demo.initialize(self.path)
        with patch.object(demo, "execute_csv", side_effect=AssertionError("re-executed")):
            with loopback_server(demo.handler_for(self.path)) as port:
                self.assertEqual(request(port, body=json.dumps(ORDER, indent=2).encode())[0], 200)
                status, _, replay = request(port, RESULT, method="GET")
                self.assertEqual((status, replay), (200, result))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall(),
                             [("csv_demo_orders",)])
            self.assertEqual(db.execute("SELECT buyer_digest FROM csv_demo_orders").fetchall(),
                             [(quote_http.result_digest(BUYER),)])
        for secret in (BUYER.encode(), b"synthetic", ORDER["csv"].encode()):
            self.assertNotIn(secret, self.path.read_bytes())
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_buyer_cannot_read_or_reclaim_another_order(self):
        with loopback_server(demo.handler_for(self.path)) as port:
            self.assertEqual(request(port, body=ORDER)[0], 201)
            different_id = {**ORDER, "order_id": "next-order"}
            self.assertEqual(request(port, body=different_id, buyer=OTHER)[0], 201)
            wrong, _, private = request(port, RESULT, method="GET", buyer=OTHER)
            missing, _, absent = request(port, "/api/orders/unknown/result", method="GET", buyer=OTHER)
            self.assertEqual((wrong, private), (missing, absent))
            self.assertEqual(wrong, 404)
            self.assertEqual(request(port, "/api/orders/next-order/result", method="GET")[0], 404)
            self.assertEqual(request(port, RESULT, method="GET", buyer="")[0], 401)
            with patch.object(demo, "execute_csv", side_effect=AssertionError("executed despite conflict")):
                self.assertEqual(request(port, body=ORDER, buyer=OTHER)[0], 409)
                self.assertEqual(request(port, body={**ORDER, "csv": "x\n1\n"})[0], 409)
                self.assertEqual(request(port, body={**ORDER, "order_id": "unused"})[0], 409)
            for route in ("/api/quotes", f"/api/orders/{ORDER_ID}/payment"):
                self.assertEqual(request(port, route, body=ORDER)[0], 404)
            self.assertEqual(request(port, f"/api/orders/{ORDER_ID}/result-binding", method="HEAD")[0], 404)

    def test_invalid_input_and_worker_timeout_do_not_claim_an_order(self):
        invalid = ({**ORDER, "version": 2}, {**ORDER, "service_id": "text-inference"},
                   {**ORDER, "csv": "x\n\"private unterminated cell"}, {**ORDER, "csv": "é" * 32769},
                   {**ORDER, "csv": "\ud800"}, b'{"version":1,"version":1}')
        with loopback_server(demo.handler_for(self.path)) as port:
            for order in invalid:
                status, _, response = request(port, body=order)
                self.assertEqual((status, json.loads(response)), (400, {"error": "invalid_order"}))
            with patch.object(demo, "execute_csv", side_effect=subprocess.TimeoutExpired("worker", 1)):
                self.assertEqual(request(port, body=ORDER)[0], 503)
            self.assert_empty()
            self.assertEqual(request(port, body=ORDER, buyer=OTHER)[0], 201)
            self.assertEqual(request(port, RESULT, method="GET")[0], 404)

    def test_concurrent_first_submission_binds_one_owner(self):
        with loopback_server(demo.handler_for(self.path)) as port, ThreadPoolExecutor(2) as pool:
            clients = (BUYER, OTHER)
            started = [pool.submit(request, port, body=ORDER, buyer=buyer) for buyer in clients]
            statuses = [future.result(timeout=5)[0] for future in started]
            self.assertEqual(sorted(statuses), [201, 409])
            owner, other = (clients[statuses.index(status)] for status in (201, 409))
            self.assertEqual(request(port, RESULT, method="GET", buyer=owner)[0], 200)
            self.assertEqual(request(port, RESULT, method="GET", buyer=other)[0], 404)

    def test_unknown_database_and_mismatched_results_are_rejected(self):
        existing = self.path.with_name("orders.sqlite3")
        with closing(sqlite3.connect(existing)) as db:
            db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY)")
        existing.chmod(0o600)
        saved = existing.read_bytes()
        with self.assertRaisesRegex(ValueError, "dedicated CSV demo database"):
            demo.initialize(existing)
        self.assertEqual(existing.read_bytes(), saved)

        with loopback_server(demo.handler_for(self.path)) as port:
            self.assertEqual(request(port, body=ORDER)[0], 201)
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("UPDATE csv_demo_orders SET result_json=?",
                           (b'{"order_id":"other-order"}',))
            self.assertEqual(request(port, RESULT, method="GET")[0], 503)
            self.assertEqual(request(port, RESULT, method="GET", buyer=OTHER)[0], 404)

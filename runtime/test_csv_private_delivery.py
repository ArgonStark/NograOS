from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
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
RESULT = f"/api/orders/{ORDER_ID}/result"
ORDER = json.loads((demo.ROOT / "contracts/examples/csv-demo-order.json").read_text(encoding="utf-8"))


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

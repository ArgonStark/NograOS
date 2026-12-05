"""Verify Linux JSON CLI and buyer-bound HTTP delivery without a public service."""
from contextlib import closing, contextmanager
import json
from pathlib import Path
import select
import sqlite3
import subprocess
import sys
import tempfile
from time import time
import unittest
from unittest.mock import patch

import csv_private_delivery as csv_demo
import json_private_delivery as demo
from test_csv_private_delivery import BUYER, OTHER, request
from test_settled_dispatch import loopback_server


ORDER_ID = "json-demo-001"
SUBMIT = "/api/json-orders"
OFFER = "/api/json-offer"
RESULT = f"/api/orders/{ORDER_ID}/result"
SAMPLE = (demo.ROOT / "contracts/examples/json-normalize.json").read_text(encoding="utf-8")
HASH = "c6fae47904f94b2d2e691d39349b6863f823b9d50bc9659f80af8a1c34beb4f5"


@unittest.skipUnless(sys.platform.startswith("linux"), "the worker requires Linux seccomp")
class JsonPrivateDeliveryTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.database = Path(work.name) / "json-demo.sqlite3"

    def order(self, **changes):
        return {"version": 1, "service_id": "json-normalize", "order_id": ORDER_ID, "document": SAMPLE,
                "price_tinybar": "100", "deadline_unix_s": int(time()) + 60, **changes}

    @contextmanager
    def process(self):
        with subprocess.Popen([sys.executable, "-B", str(demo.ROOT / "runtime/json_private_delivery.py"),
                               str(self.database), "--port", "0"], stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                self.assertTrue(select.select([proc.stdout], [], [], 4)[0], "private listener did not start")
                port = int(proc.stdout.readline().rsplit(b":", 1)[1])
                yield port
            finally:
                proc.terminate()
                stdout, stderr = proc.communicate(timeout=5)
                self.assertEqual(stdout + stderr, b"")

    def test_real_listener_reads_the_same_private_bytes_after_restart(self):
        order = self.order()
        with self.process() as port:
            status, _, raw = request(port, OFFER, method="GET", buyer="")
            self.assertEqual(status, 200)
            offer = json.loads(raw)
            self.assertEqual((offer["scope"], offer["billing"], offer["slots"], offer["price_tinybar"]),
                             ("loopback_demo", "unpaid_demo", 1, "100"))
            status, headers, _ = request(port, SUBMIT, body=order)
            self.assertEqual((status, headers["Link"]), (201, f'<{RESULT}>; rel="result"'))
            status, headers, result = request(port, RESULT, method="GET")
            self.assertEqual((status, headers["Cache-Control"]), (200, "no-store"))
            parsed = json.loads(result)
            self.assertEqual((parsed["valid"], parsed["order_id"], parsed["canonical_sha256"], parsed["quote"]["price_tinybar"]),
                             (True, ORDER_ID, HASH, "100"))
        before = self.database.read_bytes()
        with self.process() as port:
            self.assertEqual(request(port, SUBMIT, body=order)[0], 200)
            self.assertEqual(request(port, RESULT, method="GET")[::2], (200, result))
            self.assertEqual(request(port, RESULT, method="GET", buyer=OTHER)[::2],
                             request(port, "/api/orders/unknown/result", method="GET", buyer=OTHER)[::2])
            self.assertEqual(request(port, SUBMIT, body={**order, "document": SAMPLE + " "})[0], 409)
            self.assertEqual(request(port, SUBMIT, body=order, buyer=OTHER)[0], 409)
            self.assertEqual(request(port, "/api/quotes", body=order)[0], 404)
            self.assertEqual(request(port, f"/api/orders/{ORDER_ID}/payment", body=order)[0], 404)
        self.assertEqual(self.database.read_bytes(), before)
        self.assertNotIn(BUYER.encode(), before)
        self.assertNotIn(SAMPLE.encode("utf-8"), before)
        self.assertEqual(self.database.stat().st_mode & 0o777, 0o600)

    def test_invalid_document_is_a_typed_result_and_size_or_quote_errors_never_run(self):
        demo.initialize(self.database)
        with loopback_server(demo.handler_for(self.database)) as port:
            with patch.object(demo, "execute_json", side_effect=AssertionError("ran rejected order")):
                cases = [({"document": '"' + 'é' * 8192 + '"'}, 413, "document_too_large"),
                         ({"deadline_unix_s": int(time()) + 1}, 422, "deadline_outside_window"),
                         ({"deadline_unix_s": int(time()) + 500}, 422, "deadline_outside_window"),
                         ({"price_tinybar": "99"}, 422, "price_changed"),
                         ({"service_id": "csv-summary"}, 400, "invalid_order")]
                for changes, expected, code in cases:
                    status, _, raw = request(port, SUBMIT, body=self.order(**changes))
                    self.assertEqual((status, json.loads(raw)), (expected, {"error": code}))
                self.assertEqual(request(port, SUBMIT, body=b" " * (demo.MAX_BODY + 1))[0], 413)
            order = self.order(document='{"never-log-this":')
            with patch.object(demo, "execute_json", wraps=demo.execute_json) as worker:
                self.assertEqual(request(port, SUBMIT, body=order)[0], 201)
                self.assertEqual(request(port, SUBMIT, body=order)[0], 200)
                worker.assert_called_once()
            status, _, raw = request(port, RESULT, method="GET")
            parsed = json.loads(raw)
            self.assertEqual((status, parsed["valid"], parsed["error"]), (200, False, "invalid_json"))
            self.assertNotIn("canonical_json", parsed)
            self.assertNotIn(b"never-log-this", raw)
            self.assertNotIn(b"never-log-this", self.database.read_bytes())

    def test_expired_result_cannot_be_read_replayed_or_started_again(self):
        now = 1000

        def clock():
            return now

        demo.initialize(self.database, clock)
        order = self.order(deadline_unix_s=1060)
        with loopback_server(demo.handler_for(self.database, clock)) as port:
            self.assertEqual(request(port, SUBMIT, body=order)[0], 201)
            status, _, raw = request(port, RESULT, method="GET")
            self.assertEqual((status, json.loads(raw)["expires_at_unix_s"]), (200, 1300))
            now = 1299
            self.assertEqual(request(port, SUBMIT, body=order)[0], 200)
            now = 1300
            self.assertEqual(request(port, RESULT, method="GET")[0], 404)
        demo.initialize(self.database, clock)
        with patch.object(demo, "execute_json", side_effect=AssertionError("expired lease re-executed")), \
                patch.object(demo, "MAX_ORDERS", 1), \
                loopback_server(demo.handler_for(self.database, clock)) as port:
            self.assertEqual(request(port, SUBMIT, body=order)[0], 410)
            self.assertEqual(request(port, SUBMIT, body={**order, "deadline_unix_s": 1360})[0], 409)
            status, _, raw = request(port, SUBMIT, buyer=OTHER, body=self.order(order_id="another", deadline_unix_s=1360))
            self.assertEqual((status, json.loads(raw)), (503, {"error": "demo_journal_full"}))
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT expires_unix_s,result_json,result_sha256 FROM json_demo_orders").fetchall(),
                             [(1300, None, None)])

    def test_unavailable_worker_does_not_bind_the_order_or_use_another_database(self):
        csv_path = self.database.with_name("csv-demo.sqlite3")
        csv_demo.initialize(csv_path)
        before = csv_path.read_bytes()
        with self.assertRaisesRegex(ValueError, "dedicated JSON demo database"):
            demo.initialize(csv_path)
        self.assertEqual(csv_path.read_bytes(), before)

        demo.initialize(self.database)
        order = self.order()
        with loopback_server(demo.handler_for(self.database)) as port:
            with patch.object(demo, "execute_json", side_effect=subprocess.TimeoutExpired("worker", 2)):
                self.assertEqual(request(port, SUBMIT, body=order)[0], 503)
            self.assertEqual(request(port, RESULT, method="GET")[0], 404)
            self.assertEqual(request(port, SUBMIT, body=order)[0], 201)
            with closing(sqlite3.connect(self.database)) as db, db:
                db.execute("UPDATE json_demo_orders SET result_json=?", (b"{}",))
            self.assertEqual(request(port, RESULT, method="GET")[0], 503)
            self.assertEqual(request(port, RESULT, method="GET", buyer=OTHER)[0], 404)


if __name__ == "__main__":
    unittest.main()

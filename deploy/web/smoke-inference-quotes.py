#!/usr/bin/env python3
"""Exercise the v2 quote pilot and its rollback against disposable loopback services."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))
import quote_http
import worker_channel
from test_inference_dispatch import BUYER, INTAKE, ROOT, TOKEN, InferenceDispatchFixture
from test_settled_dispatch import loopback_server


class InferenceQuoteRolloutSmoke(InferenceDispatchFixture):
    @contextmanager
    def gateway_at(self, *, enabled):
        # Restart the gateway against a new copy of the intake configuration. Both
        # runs use the same buyer ledger and the same admissions database.
        handler = quote_http.handler_for(self.path, self.intake, INTAKE,
                                         buyer_results=True, request_context_check=True, text_inference=enabled)
        with loopback_server(handler) as intake_port:
            with self.running_gateway(intake_port) as gateway:
                yield gateway

    @contextmanager
    def watch(self, worker_port):
        # Patch only the pinned template in the child fixture. The command,
        # quote leases, HTTP requests and heartbeat timeouts are production code.
        bootstrap = f"""
import subprocess, sys
import worker_channel
run = subprocess.run

def run_with_fixture(args, **kwargs):
    if str(args[2]).endswith('text_inference.py'):
        args = [*args[:2], '-c', {self.executor_bootstrap!r}, *args[2:]]
    elif args[2] == '-c' and 'from context_fit import profile;' in args[3]:
        args = list(args)
        args[3] = {('import context_fit; context_fit.PINNED_TEMPLATE_SHA256=' + repr(self.fixture_pin) + '; ')!r} + args[3]
    return run(args, **kwargs)

worker_channel.subprocess.run = run_with_fixture
worker_channel.main()
"""
        command = [sys.executable, "-B", "-c", bootstrap, "--port", str(worker_port),
                   "check-inference-quotes", "--model-port", str(self.model), "--watch"]
        with subprocess.Popen(command, cwd=ROOT / "runtime", env={"NOGRA_WORKER_TOKEN": TOKEN},
                              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as worker:
            try:
                yield worker
            finally:
                if worker.poll() is None:
                    worker.terminate()
                try:
                    _, stderr = worker.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    worker.kill()
                    worker.communicate(timeout=5)
                    raise AssertionError("quote worker did not stop") from None
                for private in (BUYER, INTAKE, TOKEN, "Summarize this sentence"):
                    self.assertNotIn(private.encode(), stderr)

    def wait_for(self, condition, seconds, failure, worker=None):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if worker is not None and worker.poll() is not None:
                self.fail("quote worker exited before publishing capacity")
            value = condition()
            if value:
                return value
            time.sleep(0.1)
        self.fail(failure)

    def live_offer(self, order_id):
        row = self.db.execute("""
            SELECT h.fresh_until_s FROM worker_offer_heartbeat h
            JOIN inference_quote_checks c ON c.owner=h.owner AND c.profile=h.profile
            WHERE c.order_id=? AND c.fresh_until>unixepoch('subsec') AND h.fresh_until_s>unixepoch('subsec')
        """, (order_id,)).fetchone()
        return row[0] if row else None

    def seed_v1_delivery(self, order_id):
        result = json.loads((ROOT / "contracts/examples/result.json").read_text())
        self.assertEqual(result["order_id"], order_id)
        transaction = "0.0.9875@1800000000.000000001"
        with self.db:
            self.db.execute("INSERT INTO deliveries(order_id,state,queued_s,result_json) VALUES (?,'delivered',unixepoch(),?)",
                            (order_id, json.dumps(result)))
            self.db.execute("INSERT INTO paid_deliveries VALUES (?,?,?)",
                            (order_id, transaction, json.dumps({"order_id": order_id, "transaction_id": transaction})))
        return result

    def assert_v2_disabled(self, port, order, *, had_quote=False):
        self.assertEqual(self.public_request(port, "/api/quotes", order=order), (400, {"error": "invalid_order"}))
        prefix = f"/api/orders/{order['order_id']}"
        self.assertEqual(self.public_request(port, prefix + "/payment"), (404, None))
        # A buyer binding survives rollback. Intake still withholds the private result.
        missing_result = {"error": "result_unavailable"} if had_quote else None
        self.assertEqual(self.public_request(port, prefix + "/result", method="GET"), (404, missing_result))

    def test_enable_expire_and_restore_the_quote_pilot(self):
        order = json.loads((ROOT / "contracts/examples/text-inference-quote.json").read_text())
        order["order_id"] = "rollout-" + secrets.token_hex(16)
        extraction = json.loads((ROOT / "contracts/examples/order.json").read_text())
        v1_buyer = secrets.token_hex(32)
        v1_result = f"/api/orders/{extraction['order_id']}/result"
        payment = f"/api/orders/{order['order_id']}/payment"

        with self.gateway_at(enabled=False) as (port, _):
            self.assert_v2_disabled(port, order)
            status, original_v1 = self.public_request(port, "/api/quotes", order=extraction, buyer=v1_buyer)
            self.assertEqual((status, original_v1["status"]), (200, "quoted"))
            delivered = self.seed_v1_delivery(extraction["order_id"])
            self.assertEqual(self.public_request(port, v1_result, method="GET", buyer=v1_buyer), (200, delivered))

        worker_port = self.start_server(worker_channel.handler_for(self.path, TOKEN, text_inference=True,
            capacity_window=120, capacity_profile=self.profile))
        with self.gateway_at(enabled=True) as (port, upstream_checkout):
            status, initial = self.public_request(port, "/api/quotes", order=order)
            self.assertEqual((status, initial["quote"]["amount_atomic"]), (200, "5400"))
            self.assertEqual(initial["inference_capacity"], {"state": "unavailable"})
            self.assertEqual(self.public_request(port, payment), (503, {"error": "payments_disabled"}))
            self.assertEqual(self.public_request(port, payment, **{"Payment-Signature": "Zml4dHVyZQ=="}),
                             (503, {"error": "payments_disabled"}))
            self.assertEqual(upstream_checkout, [])
            for private_path in ("/worker/capacity", "/worker/inference/quote/claim", "/api/csv-orders",
                                 f"/api/orders/{order['order_id']}/result-binding"):
                self.assertEqual(self.public_request(port, private_path)[0], 404)
            # Use a second peer so the three v2 observations exercise the normal rate limit.
            self.assertEqual(self.public_request(port, "/api/quotes", order=extraction, buyer=v1_buyer,
                                                 peer="192.0.2.2"), (200, original_v1))
            self.assertEqual(self.public_request(port, v1_result, method="GET", buyer=v1_buyer), (200, delivered))
            self.assertEqual(self.public_request(port, v1_result, method="GET"), (404, None))

            with self.watch(worker_port) as worker:
                self.wait_for(lambda: self.live_offer(order["order_id"]), 12, "no measured offer", worker)
                status, ready = self.public_request(port, "/api/quotes", order=order)
                self.assertEqual((status, ready["quote"], ready["order_id"]), (200, initial["quote"], order["order_id"]))
                self.assertEqual(ready["inference_capacity"]["state"], "available")
                self.assertGreater(ready["inference_capacity"]["valid_until_unix_s"], time.time())

            cutoff, = self.db.execute("SELECT fresh_until_s FROM worker_offer_heartbeat WHERE slot=1").fetchone()
            self.wait_for(lambda: self.db.execute("SELECT unixepoch('subsec')>=?", (cutoff,)).fetchone()[0],
                          worker_channel.OFFER_FRESH_SECONDS + 2, "heartbeat did not expire after stopping the worker")
            fresh_measurement, = self.db.execute("""
                SELECT fresh_until>unixepoch('subsec') FROM inference_quote_checks WHERE order_id=?
            """, (order["order_id"],)).fetchone()
            self.assertTrue(fresh_measurement, "the heartbeat must expire before the retained sizing proof")
            status, expired = self.public_request(port, "/api/quotes", order=order)
            self.assertEqual((status, expired["quote"]), (200, initial["quote"]))
            self.assertEqual(expired["inference_capacity"], {"state": "unavailable"})
            self.assertEqual(self.public_request(port, payment)[0], 503)
            self.assertEqual(upstream_checkout, [])

        with self.gateway_at(enabled=False) as (port, _):
            self.assert_v2_disabled(port, order, had_quote=True)
            self.assertEqual(self.public_request(port, "/api/quotes", order=extraction, buyer=v1_buyer), (200, original_v1))
            self.assertEqual(self.public_request(port, v1_result, method="GET", buyer=v1_buyer), (200, delivered))
            self.assertEqual(self.public_request(port, v1_result, method="GET"), (404, None))

        self.assertFalse(self.generation_calls)
        self.assertIsNone(self.db.execute("SELECT 1 FROM payment_attempts").fetchone())
        self.assertIsNone(self.db.execute("SELECT 1 FROM deliveries WHERE order_id=?", (order["order_id"],)).fetchone())
        print(json.dumps({
            "amount_atomic": ready["quote"]["amount_atomic"], "deadline_unix_s": ready["quote"]["deadline_unix_s"],
            "inference_capacity": ready["inference_capacity"], "after_heartbeat_stopped": expired["inference_capacity"],
            "v2_checkout_http_status": 503, "v1_quote_and_result_preserved": True, "rollback": "verified",
        }), flush=True)


if __name__ == "__main__":
    unittest.main()

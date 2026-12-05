#!/usr/bin/env python3
"""Exercise the v2 quote pilot and its rollback against disposable loopback services."""
from contextlib import closing, contextmanager, ExitStack
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from threading import Event
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))
import delivery
import quote_http
import worker_channel
from extract import ModelSlotBusy, model_slot
from test_inference_dispatch import BUYER, INTAKE, ROOT, TOKEN, InferenceDispatchFixture
from test_settled_dispatch import loopback_server


class QuoteSmokeFixture(InferenceDispatchFixture):
    @contextmanager
    def gateway_at(self, *, enabled, inference_path=None):
        handler = quote_http.handler_for(self.path, self.intake, INTAKE,
                                         buyer_results=True, request_context_check=True, text_inference=enabled)
        with ExitStack() as stack:
            intake_port = stack.enter_context(loopback_server(handler))
            inference_port = None
            if inference_path is not None:
                typed = quote_http.handler_for(inference_path, self.intake, INTAKE, buyer_results=True,
                                               text_inference=True)
                inference_port = stack.enter_context(loopback_server(typed))
            yield stack.enter_context(self.running_gateway(intake_port, inference_intake_port=inference_port))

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
        with self.run_worker(command, TOKEN) as worker:
            yield worker

    @contextmanager
    def run_worker(self, command, token, release=None):
        # The model-slot fallback must resolve the same directory in both processes.
        worker_env = {"NOGRA_WORKER_TOKEN": token, "TMPDIR": tempfile.gettempdir()}
        with subprocess.Popen(command, cwd=ROOT / "runtime", env=worker_env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as worker:
            try:
                yield worker
            finally:
                if release is not None:
                    release.set()
                if worker.poll() is None:
                    worker.terminate()
                try:
                    _, stderr = worker.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    worker.kill()
                    worker.communicate(timeout=5)
                    raise AssertionError("fixture worker did not stop") from None
                for private in (BUYER, INTAKE, token, "Summarize this sentence"):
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

    def live_offer(self, order_id, db=None):
        db = self.db if db is None else db
        row = db.execute("""
            SELECT h.fresh_until_s FROM worker_offer_heartbeat h
            JOIN inference_quote_checks c ON c.owner=h.owner AND c.profile=h.profile
            WHERE c.order_id=? AND c.fresh_until>unixepoch('subsec') AND h.fresh_until_s>unixepoch('subsec')
        """, (order_id,)).fetchone()
        return row[0] if row else None


class InferenceQuoteRolloutSmoke(QuoteSmokeFixture):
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
        payment = (503, {"error": "payments_disabled"}) if had_quote else (404, None)
        self.assertEqual(self.public_request(port, prefix + "/payment"), payment)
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
                offer_checked_at = int(time.time())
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
            "scope": "loopback_inference_capacity", "observed_at_unix_s": offer_checked_at, "status": ready["status"],
            "inference_capacity": ready["inference_capacity"], "after_heartbeat_stopped": expired["inference_capacity"],
            "v2_checkout_http_status": 503, "v1_quote_and_result_preserved": True, "rollback": "verified",
        }), flush=True)


class ParallelModelSlotSmoke(QuoteSmokeFixture):
    def test_worker_uses_custom_parent_temp_dir_with_restricted_env(self):
        scratch = self.path.parent / "worker temp"
        scratch.mkdir()
        command = [
            sys.executable, "-B", "-c",
            "import os, sys, tempfile\n"
            "assert tempfile.gettempdir() == sys.argv[1]\n"
            "assert 'NOGRA_WORKER_TOKEN' in os.environ\n"
            "assert 'NOGRA_SMOKE_PARENT_ONLY' not in os.environ\n",
            str(scratch),
        ]
        with (
            patch.dict(os.environ, {"TMPDIR": str(scratch), "NOGRA_SMOKE_PARENT_ONLY": "fixture"}),
            patch.object(tempfile, "tempdir", None),
            self.run_worker(command, TOKEN) as worker,
        ):
            self.assertEqual(worker.wait(timeout=5), 0, "worker temporary directory or environment did not match")

    def extraction_model(self, rows, release, entered):
        class ExtractionModel(self.model_handler()):
            def do_POST(self):
                if self.path != "/v1/chat/completions":
                    return super().do_POST()
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                answer = rows[json.loads(body["messages"][-1]["content"])["document"]]
                entered.set()
                if not release.wait(25):
                    return self.send_error(503)
                self.reply({"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(answer)}}]})

        return self.start_server(ExtractionModel)

    def exercise_layout(self, *, isolated):
        extraction = json.loads((ROOT / "contracts/examples/order.json").read_text())
        expected = json.loads((ROOT / "contracts/examples/result.json").read_text())
        answers = {doc["text"]: {"answer": row["answer"], "evidence": row["evidence"]}
                   for doc, row in zip(extraction["documents"], expected["rows"], strict=True)}
        entered, release = Event(), Event()
        extraction_model = self.extraction_model(answers, release, entered)
        self.assertNotEqual(extraction_model, self.model)
        extraction_token = "offlineExtractionWorkerCredentialOnly"
        extraction_worker = self.start_server(worker_channel.handler_for(self.path, extraction_token))
        inference_order = json.loads((ROOT / "contracts/examples/text-inference-quote.json").read_text())
        v1_id, v2_id = extraction["order_id"], inference_order["order_id"]
        buyer = secrets.token_hex(32)
        v1_result = f"/api/orders/{v1_id}/result"
        payment = f"/api/orders/{v2_id}/payment"
        command = [sys.executable, "-B", "worker_channel.py", "--port", str(extraction_worker),
                   "work-loop", "--model", "nogra-local", "--model-port", str(extraction_model)]

        with ExitStack() as stack:
            path = self.path.with_name("inference.sqlite3") if isolated else self.path
            db = stack.enter_context(closing(sqlite3.connect(path))) if isolated else self.db
            if isolated:
                db.executescript(delivery.SCHEMA)
            inference_worker = self.start_server(worker_channel.handler_for(path, TOKEN, text_inference=True,
                capacity_window=120, capacity_profile=self.profile))
            gateway, checkout = stack.enter_context(self.gateway_at(enabled=not isolated,
                                                                    inference_path=path if isolated else None))

            def v1_quote():
                return self.public_request(gateway, "/api/quotes", order=extraction, buyer=buyer, peer="192.0.2.2")

            def v2_quote():
                return self.public_request(gateway, "/api/quotes", order=inference_order)

            status, original_v1 = v1_quote()
            self.assertEqual((status, original_v1["status"]), (200, "quoted"))
            status, original_v2 = v2_quote()
            self.assertEqual((status, original_v2["inference_capacity"]), (200, {"state": "unavailable"}))
            self.assertEqual(delivery.enqueue(self.db, v1_id), "queued")
            # A local fixture link allows the real buyer result guard to be exercised.
            with self.db:
                self.db.execute("INSERT INTO paid_deliveries VALUES (?,?,?)",
                                (v1_id, "fixture-parallel-v1", json.dumps({"order_id": v1_id})))

            worker = stack.enter_context(self.run_worker(command, extraction_token, release))
            self.wait_for(entered.is_set, 8, "v1 worker did not start extraction", worker)
            with self.assertRaises(ModelSlotBusy), model_slot(extraction_model, exclusive=True):
                self.fail("v1 worker must retain its model lock while running")
            cutoff = None
            with self.watch(inference_worker) as sampler:
                def measured():
                    fresh = db.execute("SELECT 1 FROM inference_quote_checks WHERE order_id=? AND fresh_until>unixepoch('subsec')",
                                       (v2_id,)).fetchone()
                    return fresh and (not isolated or self.live_offer(v2_id, db))

                self.wait_for(measured, 12, "v2 worker did not measure the quote on its separate model port", sampler)
                self.assertEqual(self.db.execute("SELECT state FROM deliveries WHERE order_id=?", (v1_id,)).fetchone(),
                                 ("running",))
                self.assertEqual(self.db.execute("""
                    SELECT COUNT(*) FROM worker_leases WHERE order_id=? AND completed=0 AND expires_s>unixepoch('subsec')
                """, (v1_id,)).fetchone(), (1,))
                status, concurrent = v2_quote()
                self.assertEqual((status, concurrent["quote"]), (200, original_v2["quote"]))
                concurrent_state = concurrent["inference_capacity"]["state"]
                self.assertEqual(concurrent_state, "available" if isolated else "unavailable")
                self.assertEqual(v1_quote(), (200, original_v1))
                self.assertEqual(self.public_request(gateway, payment), (503, {"error": "payments_disabled"}))

                if not isolated:
                    release.set()
                    self.wait_for(lambda: self.live_offer(v2_id, db), 12, "shared slot did not recover after v1 delivery", sampler)
                    status, recovered = v2_quote()
                    self.assertEqual((status, recovered["quote"], recovered["inference_capacity"]["state"]),
                                     (200, original_v2["quote"], "available"))

            if isolated:
                cutoff, = db.execute("SELECT fresh_until_s FROM worker_offer_heartbeat WHERE slot=1").fetchone()
            release.set()
            self.wait_for(lambda: self.db.execute("SELECT 1 FROM deliveries WHERE order_id=? AND state='delivered'",
                                                  (v1_id,)).fetchone(), 8, "v1 worker did not deliver", worker)
            if cutoff is not None:
                self.wait_for(lambda: time.time() >= cutoff, worker_channel.OFFER_FRESH_SECONDS + 2,
                              "v2 heartbeat did not expire after stopping its sampler")
                self.assertTrue(db.execute("""
                    SELECT fresh_until>unixepoch('subsec') FROM inference_quote_checks WHERE order_id=?
                """, (v2_id,)).fetchone()[0])
                status, expired = v2_quote()
                self.assertEqual((status, expired["quote"], expired["inference_capacity"]),
                                 (200, original_v2["quote"], {"state": "unavailable"}))
            self.assertEqual(v1_quote(), (200, original_v1))
            self.assertEqual(self.public_request(gateway, v1_result, method="GET", buyer=buyer), (200, expected))
            self.assertEqual(self.public_request(gateway, v1_result, method="GET"), (404, None))
            self.assertEqual(self.public_request(gateway, payment), (503, {"error": "payments_disabled"}))
            self.assertEqual(checkout, [])
            self.assertIsNone(self.db.execute("SELECT 1 FROM payment_attempts").fetchone())
            self.assertFalse(self.generation_calls)

        if isolated:
            with self.gateway_at(enabled=False) as (gateway, checkout):
                self.assertEqual(v2_quote(), (503, None))
                self.assertEqual(self.public_request(gateway, payment), (503, {"error": "payments_disabled"}))
                self.assertEqual(v1_quote(), (200, original_v1))
                self.assertEqual(self.public_request(gateway, v1_result, method="GET", buyer=buyer), (200, expected))
                self.assertEqual(checkout, [])
            with self.gateway_at(enabled=False, inference_path=path) as (gateway, checkout):
                self.assertEqual(v2_quote(), (200, expired))
                self.assertEqual(self.public_request(gateway, payment), (503, {"error": "payments_disabled"}))
                self.assertEqual(checkout, [])
        print(json.dumps({
            "gateway_listeners": 1, "queue_layout": "separate" if isolated else "shared", "v1_active_lease": True,
            "v2_capacity_during_v1_work": concurrent_state,
            "v2_capacity_after_heartbeat": "unavailable" if isolated else None,
            "v2_capacity_after_v1_delivery": "available" if not isolated else None,
            "v1_quote_and_result_preserved": True, "v2_checkout_http_status": 503,
            "gateway_restart_and_port_rollback_verified": isolated,
        }), flush=True)

    def test_a_shared_queue_blocks_capacity_despite_two_model_ports(self):
        self.exercise_layout(isolated=False)

    def test_separate_queues_keep_v1_delivery_and_v2_offers_live(self):
        self.exercise_layout(isolated=True)


if __name__ == "__main__":
    unittest.main(defaultTest="InferenceQuoteRolloutSmoke")

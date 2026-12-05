from contextlib import closing, contextmanager
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import context_channel
import delivery
import quote_http
import serve
import worker_channel
import context_fit
import order_status
from test_buyer_gateway import GATEWAY

ROOT = Path(__file__).resolve().parents[1]
TOKEN = "workerCredentialOnlyForOfflineIntegration"
INTAKE = "intakeCredentialOnlyForOfflineIntegration"
BUYER = "ca" * 32
RECIPIENT = "0.0.9876"
TX = "0.0.9875@1800000000.000000001"
TEXT = "ساعت آفتابی با سایه زمان را نشان می‌دهد."
TEMPLATE = "local test template"
USAGE = {"prompt_tokens": 9, "completion_tokens": 12, "total_tokens": 21}


class InferenceDispatchFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        output = subprocess.check_output(["cargo", "build", "--offline", "--locked", "-p", "nogra-intake",
                                          "--message-format=json"], cwd=ROOT, timeout=60)
        cls.intake, = [Path(row["executable"]) for row in map(json.loads, output.splitlines()) if row.get("executable")]

    def start_server(self, handler):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        return server.server_port

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "orders.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript(delivery.SCHEMA + context_channel.SCHEMA + """
            CREATE TABLE payment_orders(order_id TEXT PRIMARY KEY NOT NULL, quote TEXT NOT NULL);
            CREATE TABLE payment_attempts(order_id TEXT PRIMARY KEY NOT NULL, fingerprint TEXT NOT NULL,
                transaction_id TEXT UNIQUE NOT NULL, status TEXT NOT NULL);
        """)
        self.order = json.loads((ROOT / "contracts/examples/text-inference-order.json").read_text())
        self.order["prompt"] = "Summarize this sentence"
        self.order["max_output_tokens"] = 32
        self.id = self.order["order_id"]
        self.result_path = f"/api/orders/{self.id}/result"
        self.generation_calls = []
        self.prompt_tokens = USAGE["prompt_tokens"]
        self.model = self.start_server(self.model_handler())
        self.fixture_pin = hashlib.sha256(TEMPLATE.encode()).hexdigest()
        with patch.object(context_fit, "PINNED_TEMPLATE_SHA256", self.fixture_pin):
            self.profile = context_fit.profile(self.model, self.order["model"])
        # Reuse the production executor subprocess and HTTP parser with a fixture-only template pin.
        original = subprocess.run
        self.executor_bootstrap = (
            "import runpy,sys; from pathlib import Path; "
            "script=sys.argv[1]; sys.path.insert(0,str(Path(script).parent)); import context_fit; "
            f"context_fit.PINNED_TEMPLATE_SHA256={self.fixture_pin!r}; "
            "sys.argv=sys.argv[1:]; runpy.run_path(script,run_name='__main__')"
        )

        def run_child(args, **kwargs):
            if len(args) > 2 and str(args[2]).endswith("text_inference.py"):
                args = [*args[:2], "-c", self.executor_bootstrap, *args[2:]]
            return original(args, **kwargs)

        child = patch.object(worker_channel.subprocess, "run", side_effect=run_child)
        child.start()
        self.addCleanup(child.stop)

    def model_handler(self):
        calls = self.generation_calls
        fixture = self

        class Model(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def reply(self, body):
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self.reply({"/v1/models": {"data": [{"id": "nogra-local"}]},
                            "/slots": [{"n_ctx": 4096, "is_processing": False}],
                            "/props": {"model_alias": "nogra-local", "total_slots": 1,
                                       "build_info": context_fit.PINNED_BUILD, "chat_template": TEMPLATE,
                                       "default_generation_settings": {"params": {"reasoning_format": "none"}}}}[self.path])

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path == "/apply-template":
                    self.reply({"prompt": "templated " + body["messages"][0]["content"]})
                elif self.path == "/tokenize":
                    self.reply({"tokens": [1] * fixture.prompt_tokens})
                elif self.path == "/v1/chat/completions":
                    calls.append(body)
                    self.reply({"model": "nogra-local", "choices": [{"finish_reason": "stop", "message": {
                        "role": "assistant", "content": TEXT}}], "usage": USAGE})
                else:
                    self.send_error(404)

        return Model

    def http(self, port, method, path, token, body=None, **extra):
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=4)) as connection:
            connection.request(method, path, None if body is None else json.dumps(body),
                               {"Authorization": "Bearer " + token, "Content-Type": "application/json", **extra})
            reply = connection.getresponse()
            raw = reply.read()
        return reply.status, json.loads(raw) if raw else None

    def post(self, endpoint, body):
        return self.http(self.worker, "POST", "/worker/" + endpoint, TOKEN, body)

    @contextmanager
    def running_gateway(self, intake_port, *, inference_intake_port=None):
        requests = []

        class NoCheckout(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(self.path)
                self.send_response(409)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *_):
                pass

        checkout = self.start_server(NoCheckout)
        ledger = self.path.with_name("buyer-gateway.sqlite3")
        command = ["node", "--input-type=module", "-e", GATEWAY.replace("buyerLedger(file, 2)", "buyerLedger(file, 8)"),
                   ledger, str(intake_port), str(checkout), "challenge"]
        if inference_intake_port is not None:
            command.append(str(inference_intake_port))
        gateway = subprocess.Popen(command, cwd=ROOT, env={"PATH": os.environ["PATH"], "NOGRA_INTAKE_TOKEN": INTAKE},
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertTrue(select.select([gateway.stdout], [], [], 5)[0])
            yield int(gateway.stdout.readline()), requests
        finally:
            gateway.terminate()
            stdout, stderr = gateway.communicate(timeout=5)
            for private in (BUYER, INTAKE, self.order["prompt"]):
                self.assertNotIn(private, stdout + stderr)

    def public_gateway(self):
        manager = self.running_gateway(self.quote)
        endpoint = manager.__enter__()
        self.addCleanup(manager.__exit__, None, None, None)
        return endpoint

    def public_request(self, port, path, *, order=None, buyer=BUYER, method="POST", peer="192.0.2.1", **extra):
        return self.http(port, method, path, buyer, order, Host="checkout.example",
                         **{"X-Nogra-Peer": peer, **extra})

    def record_payment(self, *, status="settled", amount=None):
        terms = {"x402Version": 2, "accepts": [{"scheme": "exact", "network": "hedera:mainnet", "asset": "0.0.0",
            "amount": amount or self.snapshot["quote"]["amount_atomic"], "payTo": RECIPIENT,
            "extra": {"orderId": self.id, "feePayer": "0.0.9875"}}]}
        with self.db:
            self.db.execute("INSERT INTO payment_orders VALUES (?,?)", (self.id, json.dumps(terms)))
            self.db.execute("INSERT INTO payment_attempts VALUES (?,?,?,?)", (self.id, "simulated-verification", TX, status))


class InferenceDispatchTests(InferenceDispatchFixture):
    def setUp(self):
        super().setUp()
        self.quote = self.start_server(quote_http.handler_for(
            self.path, self.intake, INTAKE, buyer_results=True, text_inference=True, request_context_check=True))
        self.worker = self.start_server(worker_channel.handler_for(self.path, TOKEN, settled_recipient=RECIPIENT,
            intake_bin=self.intake, capacity_window=120, capacity_profile=self.profile, text_inference=True))
        code, self.snapshot = self.http(self.quote, "POST", "/api/quotes", INTAKE, self.order,
                                        **{"Nogra-Result-Token": BUYER})
        self.assertEqual((code, self.snapshot["status"]), (200, "quoted"))

    def test_worker_observation_is_private_read_only_and_expires(self):
        path = "/api/internal/inference/availability"
        self.assertEqual(self.http(self.quote, "GET", path, BUYER)[0], 401)
        self.assertEqual(self.http(self.quote, "GET", path, INTAKE), (200, {"state": "unavailable"}))
        self.assertEqual(self.post("capacity", {"profile_sha256": self.profile}), (200, {"available": True}))
        cutoff, = self.db.execute("SELECT fresh_until_s FROM worker_offer_heartbeat").fetchone()
        counts = self.db.execute("""
            SELECT (SELECT count(*) FROM admissions), (SELECT count(*) FROM result_readers),
                (SELECT count(*) FROM inference_quote_checks), (SELECT count(*) FROM deliveries)
        """).fetchone()
        self.assertEqual(self.http(self.quote, "GET", path, INTAKE),
                         (200, {"state": "recent", "valid_until_unix_s": cutoff}))
        with self.db:
            self.db.execute("UPDATE worker_offer_heartbeat SET fresh_until_s=unixepoch()-1")
        self.assertEqual(self.http(self.quote, "GET", path, INTAKE), (200, {"state": "unavailable"}))
        self.assertEqual(self.db.execute("""
            SELECT (SELECT count(*) FROM admissions), (SELECT count(*) FROM result_readers),
                (SELECT count(*) FROM inference_quote_checks), (SELECT count(*) FROM deliveries)
        """).fetchone(), counts)

    def test_pilot_intake_caps_price_and_deadline_preserve_exact_replay(self):
        pinned = self.start_server(quote_http.handler_for(self.path, self.intake, INTAKE,
            buyer_results=True, text_inference=True, inference_pilot=True))
        policy = json.loads((ROOT / "contracts/text-inference-pilot.json").read_text())
        order = {**self.order, "order_id": "pilot-fresh", "delivery_window_secs": policy["min_delivery_window_secs"],
                 "max_amount_atomic": policy["quote_amount_atomic"], "max_output_tokens": policy["max_output_tokens"],
                 "prompt": "é" * (policy["max_prompt_bytes"] // 2)}
        reader = "fd" * 32
        def send(body):
            return self.http(pinned, "POST", "/api/quotes", INTAKE, body, **{"Nogra-Result-Token": reader})
        for field, outside in (("model", "other-model"), ("max_output_tokens", policy["max_output_tokens"] + 1),
                               ("delivery_window_secs", policy["min_delivery_window_secs"] - 1),
                               ("prompt", "é" * (1 + policy["max_prompt_bytes"] // 2))):
            with self.subTest(field=field):
                self.assertEqual(send({**order, field: outside}), (400, {"error": "outside_inference_pilot"}))
        self.assertIsNone(self.db.execute("SELECT 1 FROM admissions WHERE order_id=?", (order["order_id"],)).fetchone())
        status, first = send(order)
        self.assertEqual((status, first["quote"]["amount_atomic"], first["quote"]["estimated_seconds"]),
                         (200, policy["quote_amount_atomic"], policy["estimated_seconds"]))
        self.assertEqual(send(order)[1]["quote"], first["quote"])
        self.assertEqual(send({**order, "max_output_tokens": 1})[0], 409)
        low = {**order, "order_id": "pilot-low", "max_output_tokens": 1, "max_amount_atomic": "1"}
        status, denied = self.http(pinned, "POST", "/api/quotes", INTAKE, low, **{"Nogra-Result-Token": "0d" * 32})
        self.assertEqual((status, denied["status"], denied["quote"]["amount_atomic"]),
                         (200, "rejected", policy["quote_amount_atomic"]))
        # Existing sessions keep their own terms even when the profile switches.
        self.assertEqual(self.http(pinned, "POST", "/api/quotes", INTAKE, self.order, **{"Nogra-Result-Token": BUYER})[0], 200)

    def test_gateway_quotes_real_capacity_preserves_v1_and_blocks_inference_checkout(self):
        self.worker = self.start_server(worker_channel.handler_for(self.path, TOKEN,
            capacity_window=120, capacity_profile=self.profile, text_inference=True))
        self.assertEqual(self.post("inference/claim", {}), (404, None))
        port, checkout = self.public_gateway()
        code, first = self.public_request(port, "/api/quotes", order=self.order)
        self.assertEqual((code, first["quote"]["amount_atomic"]), (200, "5400"))
        self.assertEqual(first["inference_capacity"], {"state": "unavailable"})
        self.assertNotIn(self.order["prompt"], json.dumps(first))
        payment = f"/api/orders/{self.id}/payment"
        for headers in ({}, {"Payment-Signature": "c2lnbmVk"}):
            self.assertEqual(self.public_request(port, payment, **headers), (503, {"error": "payments_disabled"}))
        self.assertEqual(checkout, [])
        self.assertEqual(self.public_request(port, "/api/quotes", order=self.order, buyer="cb" * 32)[0], 409)
        self.assertEqual(self.public_request(port, self.result_path, buyer="cb" * 32, method="GET")[0], 404)
        self.assertEqual(worker_channel.check_inference_quote(self.worker, TOKEN, self.model), "measured")
        _, second = self.public_request(port, "/api/quotes", order=self.order)
        self.assertEqual(second["inference_capacity"]["state"], "available")
        self.assertIsInstance(second["inference_capacity"]["valid_until_unix_s"], int)
        self.assertEqual(second["quote"], first["quote"])
        self.assertEqual(second["order_id"], first["order_id"])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM inference_quote_checks").fetchone()[0], 1)
        self.assertIsNone(self.db.execute("SELECT reserved_order FROM worker_capacity").fetchone()[0])
        with self.db:
            self.db.execute("UPDATE worker_capacity SET available_until_s='invalid'")
        _, corrupt = self.public_request(port, "/api/quotes", order=self.order, peer="192.0.2.3")
        self.assertEqual(corrupt["inference_capacity"], {"state": "unavailable"})
        with self.db:
            self.db.execute("UPDATE worker_capacity SET available_until_s=?", (first["quote"]["deadline_unix_s"],))
            self.db.execute("UPDATE worker_offer_heartbeat SET fresh_until_s=unixepoch()-1")
        _, expired = self.public_request(port, "/api/quotes", order=self.order, peer="192.0.2.2")
        self.assertEqual(expired["inference_capacity"], {"state": "unavailable"})
        self.assertEqual(expired["quote"], first["quote"])
        extraction = json.loads((ROOT / "contracts/examples/order.json").read_text())
        code, original = self.public_request(port, "/api/quotes", order=extraction, buyer="cc" * 32, peer="192.0.2.2")
        self.assertEqual((code, original["status"]), (200, "quoted"))
        self.assertNotIn("inference_capacity", original)
        self.assertEqual(self.db.execute("SELECT order_id FROM context_checks").fetchall(), [(extraction["order_id"],)])
        self.assertEqual(self.public_request(port, f"/api/orders/{extraction['order_id']}/payment", buyer="cc" * 32)[0], 409)
        self.assertEqual(checkout, [f"/api/orders/{extraction['order_id']}/payment"])
        self.assertFalse(self.generation_calls)

    def test_gateway_checks_output_cap_and_retains_an_in_progress_sizing_lease(self):
        port, _ = self.public_gateway()
        invalid = dict(self.order, order_id="bad-cap", max_output_tokens=257)
        self.assertEqual(self.public_request(port, "/api/quotes", order=invalid)[0], 400)
        self.assertIsNone(self.db.execute("SELECT 1 FROM admissions WHERE order_id='bad-cap'").fetchone())
        code, lease = self.post("inference/quote/claim", {})
        self.assertEqual(code, 200)
        _, quote = self.public_request(port, "/api/quotes", order=self.order)
        self.assertEqual(quote["inference_capacity"], {"state": "checking"})
        self.assertEqual(self.post("inference/quote/claim", {}), (204, None))
        proof = {"lease": lease["lease"], "profile_sha256": self.profile, "prompt_tokens": 4096 - 31}
        self.assertEqual(self.post("inference/quote/complete", proof)[0], 200)
        _, quote = self.public_request(port, "/api/quotes", order=self.order)
        self.assertEqual(quote["inference_capacity"], {"state": "too_large"})
        self.assertFalse(self.generation_calls)

    def test_paid_result_is_private_and_recoverable_after_a_worker_disconnects(self):
        primary = self.start_server(quote_http.handler_for(
            self.path.with_name("primary.sqlite3"), self.intake, INTAKE, buyer_results=True))
        with self.running_gateway(primary, inference_intake_port=self.quote) as (port, checkout):
            self.assertEqual(self.public_request(port, "/api/quotes", order=self.order)[0], 200)
            self.assertEqual(self.public_request(port, f"/api/orders/{self.id}/payment")[0], 503)
            self.assertEqual(checkout, [])
        self.assertEqual(self.http(self.quote, "GET", self.result_path, BUYER)[0], 404)
        with self.assertRaisesRegex(ValueError, "unsupported by the extraction queue"):
            delivery.enqueue(self.db, self.id)
        self.assertEqual(worker_channel.reserve_inference(self.worker, TOKEN, self.id, self.model), "reserved")
        self.assertEqual(self.post("inference/claim", {}), (204, None))
        self.record_payment(status="pending_reconciliation")
        self.assertEqual(self.post("inference/claim", {}), (204, None))
        with self.db:
            self.db.execute("UPDATE payment_attempts SET status='settled' WHERE order_id=?", (self.id,))
            # Settlement stays durable even if the worker's pre-payment offer has expired.
            self.db.execute("UPDATE worker_offer_heartbeat SET fresh_until_s=unixepoch()-1")
        self.assertEqual(self.post("claim", {"renewable": True}), (204, None))
        # A separate worker process claims and exits before it can report a result.
        abandoned = subprocess.check_output([sys.executable, "-B", "-c",
            "import json,sys; from worker_channel import post; print(json.dumps(post(int(sys.argv[1]),'inference/claim',sys.argv[2],{})))",
            str(self.worker), TOKEN], cwd=ROOT / "runtime", timeout=6)
        abandoned = json.loads(abandoned)
        self.assertEqual((abandoned["version"], abandoned["order_id"]), (2, self.id))
        self.assertEqual(self.post("inference/claim", {}), (204, None))
        self.assertEqual(self.post("renew", {"lease": abandoned["lease"]})[0], 409)
        self.assertEqual(self.post("inference/renew", {"lease": abandoned["lease"]})[0], 200)
        with self.db:
            self.db.execute("UPDATE worker_leases SET expires_s=unixepoch()-1 WHERE completed=0")
        self.assertEqual(self.post("inference/complete", {"lease": abandoned["lease"], "output": {}, "inference_ms": 1})[0], 409)
        self.assertEqual(delivery.dispatch(self.db, "local", self.order["model"], self.model), {"status": "idle"})
        with patch.object(worker_channel, "post", wraps=worker_channel.post) as post:
            self.assertEqual(worker_channel.work_inference_once(self.worker, TOKEN, self.model), "checkpointed")
            completion = post.call_args.args[3]
        self.assertEqual(self.post("inference/complete", completion)[0], 200)
        changed = dict(completion, output=dict(completion["output"], text="Changed after acknowledgement"))
        self.assertEqual(self.post("inference/complete", changed)[0], 400)
        self.assertEqual(self.post("inference/claim", {}), (204, None))
        self.assertEqual(len(self.generation_calls), 1)
        self.assertEqual(self.generation_calls[0]["messages"][0]["content"], self.order["prompt"])
        self.assertEqual(self.db.execute("SELECT order_id,transaction_id FROM paid_deliveries").fetchall(), [(self.id, TX)])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM delivery_rows").fetchone()[0], 1)
        self.assertEqual(self.http(self.quote, "GET", self.result_path, "cb" * 32)[0], 404)
        open_view = self.start_server(serve.handler_for(self.path))
        self.assertEqual(self.http(open_view, "GET", self.result_path, BUYER)[0], 404)
        result = {"version": 2, "service_id": "text-inference", "order_id": self.id, "model": "nogra-local",
                  "output_text": TEXT, "usage": USAGE, "output_sha256": hashlib.sha256(TEXT.encode()).hexdigest()}
        self.assertEqual(self.http(self.quote, "GET", self.result_path, BUYER), (200, result))
        view = order_status.project(self.db, self.id)
        self.assertEqual((view["stage"], view["settlement"]["transaction_id"]), ("delivered", TX))
        self.assertEqual((view["admission_binding"], view["buyer_binding"]), ("exact", "exact"))
        self.assertEqual(view["delivery"]["output_sha256"], result["output_sha256"])
        self.assertEqual(view["delivery"]["consumption"], USAGE)
        self.assertEqual(view["recovery"], "none")
        self.assertFalse(view["economics"]["sale_recognized"])
        for private in (TEXT, self.order["prompt"], BUYER, self.profile):
            self.assertNotIn(private, json.dumps(view))
        with self.running_gateway(primary, inference_intake_port=self.quote) as (port, checkout):
            self.assertEqual(self.public_request(port, self.result_path, method="GET"), (200, result))
            self.assertEqual(self.public_request(port, self.result_path, method="GET", buyer="cb" * 32)[0], 404)
            self.assertEqual(self.public_request(port, f"/api/orders/{self.id}/payment")[0], 503)
            self.assertEqual(checkout, [])

    def test_worker_timing_feeds_the_offline_v2_contribution_preview(self):
        self.assertEqual(worker_channel.reserve_inference(self.worker, TOKEN, self.id, self.model), "reserved")
        self.record_payment()
        # Pin the fixture clock while exercising the ordinary worker and checkpoint.
        with patch.object(worker_channel, "time", wraps=worker_channel.time) as clock:
            clock.monotonic.side_effect = [10.0, 11.25]
            self.assertEqual(worker_channel.work_inference_once(self.worker, TOKEN, self.model), "checkpointed")
        self.assertEqual(self.db.execute("SELECT order_id,inference_ms FROM delivery_rows").fetchall(),
                         [(self.id, 1250)])
        elapsed_ms, = self.db.execute("SELECT inference_ms FROM delivery_rows WHERE order_id=?", (self.id,)).fetchone()
        inference_rate = 901  # Synthetic tinybar per second.
        inferred_cost = (elapsed_ms * inference_rate + 999) // 1000
        admission = self.path.with_name("estimate-admission.json")
        costs = self.path.with_name("estimate-costs.json")
        before = self.path.read_bytes()
        admission.write_bytes(subprocess.check_output(
            ["node", "packages/payments/quote-economics-export.ts", self.path, self.id], cwd=ROOT, timeout=10))
        costs.write_text(json.dumps({"minimum_margin_bps": 1500, "costs": {
            "inference": str(inferred_cost), "compute": "700", "fees": "100", "supplier": "0",
        }}), encoding="utf-8")
        preview = json.loads(subprocess.check_output(
            ["node", "packages/payments/contribution-quote-preview.ts", admission, costs], cwd=ROOT, timeout=10))
        self.assertEqual(preview["order_id"], self.id)
        self.assertEqual(preview["estimated_total_cost_atomic"], "1927")
        self.assertEqual(preview["estimated_contribution_atomic"], "3473")
        self.assertEqual(preview["deadline_unix_s"], self.snapshot["quote"]["deadline_unix_s"])
        self.assertNotIn(self.order["prompt"], admission.read_text())
        self.assertEqual(self.path.read_bytes(), before)
        print(json.dumps({"scope": "fixture_cost_estimate", "order_id": self.id, "worker_elapsed_ms": elapsed_ms,
                          "rate_tinybar_per_second": inference_rate, "inference_tinybar": str(inferred_cost),
                          "estimated_total_cost_tinybar": preview["estimated_total_cost_atomic"],
                          "estimated_contribution_tinybar": preview["estimated_contribution_atomic"]}), flush=True)

    def test_expired_capacity_or_incorrect_settlement_cannot_start_execution(self):
        _, candidate = self.post("inference/candidate", {"order_id": self.id})
        proof = {key: candidate[key] for key in ("order_id", "request_sha256", "snapshot_sha256")}
        proof.update(profile_sha256=self.profile, prompt_tokens=USAGE["prompt_tokens"])
        self.assertEqual(self.post("capacity", {"profile_sha256": self.profile})[0], 200)
        with self.db:
            self.db.execute("UPDATE worker_offer_heartbeat SET fresh_until_s=unixepoch()-1")
        self.assertEqual(self.post("inference/reserve", proof)[0], 409)
        self.assertIsNone(self.db.execute("SELECT 1 FROM checkout_bindings").fetchone())
        self.assertEqual(worker_channel.reserve_inference(self.worker, TOKEN, self.id, self.model), "reserved")
        self.record_payment(amount="1")
        self.assertEqual(self.post("inference/claim", {}), (204, None))
        with self.db:
            self.db.execute("UPDATE worker_capacity SET reserved_until_s=unixepoch()-1")
        self.assertEqual(self.post("inference/claim", {}), (204, None))
        self.assertIsNone(self.db.execute("SELECT 1 FROM paid_deliveries").fetchone())
        self.assertFalse(self.generation_calls)

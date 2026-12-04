from contextlib import closing
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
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

ROOT = Path(__file__).resolve().parents[1]
TOKEN = "workerCredentialOnlyForOfflineIntegration"
INTAKE = "intakeCredentialOnlyForOfflineIntegration"
BUYER = "ca" * 32
RECIPIENT = "0.0.9876"
TX = "0.0.9875@1800000000.000000001"
TEXT = "ساعت آفتابی با سایه زمان را نشان می‌دهد."
TEMPLATE = "local test template"
USAGE = {"prompt_tokens": 9, "completion_tokens": 12, "total_tokens": 21}


class InferenceDispatchTests(unittest.TestCase):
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
        self.order["prompt"] = "ساعت آفتابی چگونه کار می‌کند؟"
        self.id = self.order["order_id"]
        self.result_path = f"/api/orders/{self.id}/result"
        self.generation_calls = []
        self.model = self.start_server(self.model_handler())
        fixture_pin = hashlib.sha256(TEMPLATE.encode()).hexdigest()
        with patch.object(context_fit, "PINNED_TEMPLATE_SHA256", fixture_pin):
            self.profile = context_fit.profile(self.model, self.order["model"])
        # Reuse the production executor subprocess and HTTP parser with a fixture-only template pin.
        original = subprocess.run
        bootstrap = (
            "import runpy,sys; from pathlib import Path; "
            "script=sys.argv[1]; sys.path.insert(0,str(Path(script).parent)); import context_fit; "
            f"context_fit.PINNED_TEMPLATE_SHA256={fixture_pin!r}; "
            "sys.argv=sys.argv[1:]; runpy.run_path(script,run_name='__main__')"
        )

        def run_child(args, **kwargs):
            if str(args[2]).endswith("text_inference.py"):
                args = [*args[:2], "-c", bootstrap, *args[2:]]
            return original(args, **kwargs)

        child = patch.object(worker_channel.subprocess, "run", side_effect=run_child)
        child.start()
        self.addCleanup(child.stop)
        self.quote = self.start_server(quote_http.handler_for(self.path, self.intake, INTAKE,
                                                              buyer_results=True, text_inference=True))
        self.worker = self.start_server(worker_channel.handler_for(self.path, TOKEN, settled_recipient=RECIPIENT,
            intake_bin=self.intake, capacity_window=120, capacity_profile=self.profile, text_inference=True))
        code, self.snapshot = self.http(self.quote, "POST", "/api/quotes", INTAKE, self.order,
                                        **{"Nogra-Result-Token": BUYER})
        self.assertEqual((code, self.snapshot["status"]), (200, "quoted"))

    def model_handler(self):
        calls = self.generation_calls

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
                    self.reply({"tokens": [1] * USAGE["prompt_tokens"]})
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

    def record_payment(self, *, status="settled", amount=None):
        terms = {"x402Version": 2, "accepts": [{"scheme": "exact", "network": "hedera:mainnet", "asset": "0.0.0",
            "amount": amount or self.snapshot["quote"]["amount_atomic"], "payTo": RECIPIENT,
            "extra": {"orderId": self.id, "feePayer": "0.0.9875"}}]}
        with self.db:
            self.db.execute("INSERT INTO payment_orders VALUES (?,?)", (self.id, json.dumps(terms)))
            self.db.execute("INSERT INTO payment_attempts VALUES (?,?,?,?)", (self.id, "simulated-verification", TX, status))

    def test_paid_result_is_private_and_recoverable_after_a_worker_disconnects(self):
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

"""Rehearse one paid buyer's recovery through the real loopback market."""
from contextlib import ExitStack, closing, contextmanager
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import select
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

import delivery
import quote_http
import test_checkout_http as checkout
import test_extraction_readiness as readiness
from test_buyer_gateway import GATEWAY
from test_capacity import ROOT
from test_settled_dispatch import loopback_server
from worker_channel import handler_for as worker_handler, post as worker_post


# Stand in for the public origin at 127.0.0.1. The buyer and checkout still bind
# the challenge to one exact URL, and the gateway still receives its pinned Host.
LOCAL_CONFIG = "const config = { ...checkoutConfig(process.env), origin: process.env.FIXTURE_PUBLIC_ORIGIN };"
PREVIEW = checkout.FIXTURE.replace(
    "const server = createCheckoutServer(checkoutConfig(process.env), facilitator, db);",
    LOCAL_CONFIG + "\nconst server = createCheckoutServer(config, facilitator, db, undefined, true);",
)
GATED = readiness.GATED_CHECKOUT.replace("const config = checkoutConfig(process.env);", LOCAL_CONFIG)
VERIFY = readiness.VERIFY_FIXTURE.replace("const config = checkoutConfig(process.env);", LOCAL_CONFIG)
PROFILE = "a" * 64
RECIPIENT = "0.0.10"
FEE_PAYER = "0.0.20"
WORKER = "FirstSaleFixtureWorker"


class FirstSaleRecoveryTests(unittest.TestCase):
    listening = checkout.CheckoutHttpTests.listening
    inspect = readiness.ExtractionReadinessTests.inspect
    write_inputs = readiness.ExtractionReadinessTests.write_inputs
    exercise_worker_claim = checkout.CheckoutHttpTests.exercise_worker_claim

    @classmethod
    def setUpClass(cls):
        readiness.ExtractionReadinessTests.setUpClass()
        cls.binary = readiness.ExtractionReadinessTests.binary

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.file = self.directory / "orders.sqlite3"
        self.ledger = self.directory / "buyers.sqlite3"
        self.session = self.directory / "buyer-session.json"
        self.order_file = self.directory / "order.json"
        self.order = json.loads((ROOT / "contracts/examples/order.json").read_text())
        self.order["delivery_window_secs"] = 180
        self.order_file.write_text(json.dumps(self.order), encoding="utf-8")
        self.db = sqlite3.connect(self.file)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT)")
        self.db.executescript(delivery.SCHEMA)
        self.operator = "SyntheticIntakeCredentialForRecovery"
        self.env = {
            "PATH": os.environ["PATH"], "NODE_NO_WARNINGS": "1",
            "NOGRA_CHECKOUT_ORIGIN": checkout.ORIGIN, "NOGRA_CHECKOUT_RECIPIENT": RECIPIENT,
            "NOGRA_CHECKOUT_FEE_PAYER": FEE_PAYER, "NOGRA_WORKER_PROFILE_SHA256": PROFILE,
            "BLOCKY402_API_KEY": "b402_" + "0" * 64,
        }

    @contextmanager
    def listener(self, command, **env):
        with subprocess.Popen(command, cwd=ROOT, env=dict(self.env, **env), text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                self.assertTrue(select.select([proc.stdout], [], [], 10)[0], "listener did not start")
                address = proc.stdout.readline().strip()
                self.assertTrue(address, "fixture listener exited")
                yield address
            finally:
                proc.terminate()
                stdout, stderr = proc.communicate(timeout=5)
                for private in [self.operator, self.env["BLOCKY402_API_KEY"],
                                self.order["documents"][0]["text"], getattr(self, "buyer", "")]:
                    if private:
                        self.assertNotIn(private, stdout + stderr)

    @contextmanager
    def gateway(self, checkout_port, mode):
        command = ["node", "--input-type=module", "-e", GATEWAY, str(self.ledger), str(self.intake_port),
                   str(checkout_port), mode]
        with self.listener(command, NOGRA_INTAKE_TOKEN=self.operator) as port:
            self.gateway_port = int(port)
            yield

    def client(self, *args, exit_code=0):
        proc = subprocess.run(["node", "packages/payments/market-buyer.ts", *args], cwd=ROOT,
                              env=self.env, capture_output=True, timeout=15)
        if hasattr(self, "buyer"):
            self.assertNotIn(self.buyer.encode(), proc.stdout + proc.stderr)
        report = json.loads(proc.stdout) if proc.stdout else {}
        self.assertEqual(proc.returncode, exit_code,
                         {key: report.get(key) for key in ("status", "error", "http_status")})
        return report

    def request(self, path, *, method="POST", signature=None, buyer=None):
        headers = {"Authorization": "Bearer " + (buyer or self.buyer)}
        if signature:
            headers["Payment-Signature"] = signature
        with closing(http.client.HTTPConnection("127.0.0.1", self.front_port, timeout=6)) as client:
            client.request(method, path, headers=headers)
            response = client.getresponse()
            return response.status, dict(response.getheaders()), response.read()

    def front_handler(self):
        fixture = self

        class Front(BaseHTTPRequestHandler):
            def forward(self):
                length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(length) if length else None
                headers = {key: value for key, value in self.headers.items() if key.lower() != "host"}
                headers["Host"] = checkout.HOST
                with closing(http.client.HTTPConnection("127.0.0.1", fixture.gateway_port, timeout=6)) as client:
                    client.request(self.command, self.path, body, headers)
                    reply = client.getresponse()
                    result = reply.read()
                    if fixture.drop_receipt and reply.status == 200 and reply.getheader("Payment-Response"):
                        fixture.drop_receipt = False
                        fixture.lost_receipt = (reply.getheader("Payment-Response"), result)
                        self.close_connection = True
                        return
                    self.send_response(reply.status)
                    for header in ("Content-Type", "Content-Length", "Nogra-Checkout-Mode", "Link",
                                   "Payment-Required", "Payment-Response"):
                        value = reply.getheader(header)
                        if value is not None:
                            self.send_header(header, value)
                    self.end_headers()
                    self.wfile.write(result)

            do_GET = do_POST = forward

            def log_message(self, *_):
                pass

        return Front

    def verify_handler(self):
        fixture = self

        class Verify(BaseHTTPRequestHandler):
            def do_POST(self):
                if self.path != "/verify":
                    self.send_error(404)
                    return
                self.rfile.read(int(self.headers["Content-Length"]))
                fixture.provider_calls += 1
                if fixture.drop_verify:
                    fixture.drop_verify = False
                    self.close_connection = True
                    return
                response = b'{"isValid":true,"payer":"0.0.91"}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(response)))
                self.end_headers()
                self.wfile.write(response)

            def log_message(self, *_):
                pass

        return Verify

    def configure_gate(self):
        catalog = ROOT / "contracts/services.json"
        marker = self.directory / "revision"
        revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        marker.write_text(revision + "\n", encoding="utf-8")
        self.evidence = self.directory / "fixture-verify.json"
        self.gate_file = self.directory / "gate.json"
        self.observations_file = self.directory / "observations.json"
        self.gate = {"version": 1, "allowNewCheckout": False, "approvedOrderId": self.order_id,
                     "reviewedRevision": revision, "releaseRevisionFile": str(marker),
                     "catalogSha256": hashlib.sha256(catalog.read_bytes()).hexdigest(),
                     "verifyEvidenceFile": str(self.evidence)}
        self.observations = {"catalogFile": str(catalog), "health": {"service": "nograos-web", "status": "ok"},
                             "providerState": "verified"}
        self.write_inputs()

    def prepare_buyer(self):
        with self.listening(fixture=PREVIEW) as checkout_port, self.gateway(checkout_port, "challenge"):
            inquire = ("inquire", self.origin, self.order_file, self.session)
            waiting = self.client(*inquire, exit_code=1)
            self.assertEqual(waiting["http_status"], 409)
            session = json.loads(self.session.read_text())
            self.buyer = session["bearer"]
            self.order_id = self.order["order_id"] = waiting["quote"]["order_id"]
            self.assertEqual(session["orderId"], self.order_id)
            self.assertEqual(self.session.stat().st_mode & 0o777, 0o600)
            self.payment_path = f"/api/orders/{self.order_id}/payment"
            self.result_path = f"/api/orders/{self.order_id}/result"
            self.size_request()
            self.offer_capacity()
            self.db.executescript("""
                CREATE TABLE fixture_reservations (order_id TEXT NOT NULL);
                CREATE TRIGGER fixture_reserve AFTER UPDATE OF reserved_order ON worker_capacity
                WHEN NEW.reserved_order IS NOT NULL AND NEW.reserved_order IS NOT OLD.reserved_order
                BEGIN INSERT INTO fixture_reservations VALUES (NEW.reserved_order); END;
            """)
            quoted = self.client(*inquire)
            self.assertEqual((quoted["status"], quoted["checkout_mode"]), ("payment_required", "challenge-only"))
            self.assertEqual(quoted["quote"], waiting["quote"])
            status, headers, _ = self.request(self.payment_path)
            self.assertEqual(status, 402)
            self.unsigned_challenge_status = status
            self.reservation = self.db.execute("SELECT reserved_order, reserved_until_s FROM worker_capacity").fetchone()
            self.assertEqual(self.reservation, (self.order_id, quoted["quote"]["deadline_unix_s"]))
            expectation = {"buyerAccount": "0.0.91", "nodeAccountIds": ["0.0.3"], "orderId": self.order_id,
                           "resourceUrl": self.origin + self.payment_path, "payTo": RECIPIENT,
                           "feePayer": FEE_PAYER, "maxTinybar": self.order["max_amount_atomic"]}
            proofs = json.loads(subprocess.check_output(
                ["node", "packages/payments/fixtures/signed-retries.mjs"], cwd=ROOT, env=self.env, timeout=10,
                input=json.dumps({"challenge": headers["Payment-Required"], "expected": expectation}).encode(),
            ))
            self.assertEqual(self.request(self.payment_path, signature=proofs["original"]["signature"])[0], 503)
            return proofs

    def offer_capacity(self):
        self.assertEqual(worker_post(self.worker_port, "capacity", WORKER, {"profile_sha256": PROFILE}),
                         {"available": True})

    def size_request(self):
        job = worker_post(self.worker_port, "context/claim", WORKER, {})
        self.assertEqual(job["order_id"], self.order_id)
        report = {"request_sha256": hashlib.sha256(job["request_json"].encode()).hexdigest(),
                  "decision": "fits", "profile_sha256": PROFILE, "check_sha256": "b" * 64,
                  "context_tokens": 4096, "reserved_output_tokens": 256,
                  "documents": [{"position": p, "fits": True, "prompt_tokens": 100}
                                for p, _ in enumerate(self.order["documents"])]}
        worker_post(self.worker_port, "context/complete", WORKER, {"lease": job["lease"], "report": report})

    def test_disconnects_replay_one_receipt_and_private_worker_result(self):
        a2a = ["node", "packages/a2a-service-directory/server.mjs", "--port", "0"]
        with self.listener(a2a) as card_url:
            origin = card_url.removesuffix("/.well-known/agent-card.json")
            self.assertRegex(origin, r"^http://127\.0\.0\.1:[1-9]\d*$")
            smoke = subprocess.check_output(["node", "packages/a2a-service-directory/smoke.mjs", origin],
                                            cwd=ROOT, env=self.env, text=True, timeout=15)
            self.assertIn("evidence-extraction purchase_enabled=false", smoke)

        self.drop_verify = self.drop_receipt = False
        self.provider_calls = 0
        intake = quote_http.handler_for(self.file, self.binary, self.operator,
                                        buyer_results=True, request_context_check=True)
        worker = worker_handler(self.file, WORKER, capacity_window=240, capacity_profile=PROFILE)
        with ExitStack() as stack:
            self.intake_port = stack.enter_context(loopback_server(intake))
            self.front_port = stack.enter_context(loopback_server(self.front_handler()))
            self.worker_port = stack.enter_context(loopback_server(worker))
            verify_port = stack.enter_context(loopback_server(self.verify_handler()))
            self.origin = f"http://127.0.0.1:{self.front_port}"
            self.env["FIXTURE_PUBLIC_ORIGIN"] = self.origin
            proofs = self.prepare_buyer()
            self.configure_gate()
            signed = proofs["original"]["signature"]
            private = {"port": verify_port, "database": str(self.file), "output": str(self.evidence),
                       "orderId": self.order_id, "signature": signed, "publicKey": proofs["publicKey"],
                       "gateFile": str(self.gate_file), "observations": str(self.observations_file)}
            archive = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", VERIFY],
                                  cwd=ROOT, env=self.env, input=json.dumps(private).encode(), timeout=10))
            self.assertEqual(archive, {"scope": "fixture", "status": "evidence_saved",
                                       "live_provider_gate": "verify_evidence_mismatch"})
            self.assertEqual(self.inspect(1)["reason"], "checkout_closed")
            self.gate["allowNewCheckout"] = True
            self.write_inputs()
            self.offer_capacity()
            capacity_checked_at = int(time.time())
            readiness_report = self.inspect(0)
            gates = readiness_report["gates"]
            self.assertEqual(set(gates.values()), {"ready"})
            settings = {"FIXTURE_READINESS_CONFIG": str(self.gate_file),
                        "FIXTURE_READINESS_OBSERVATIONS": str(self.observations_file),
                        "FIXTURE_BUYER_JWK": json.dumps(proofs["publicKey"]), "FIXTURE_VERIFY_PORT": str(verify_port)}

            with self.listening(fixture=GATED, **settings) as port, self.gateway(port, "enabled"):
                self.drop_verify = True
                status, _, reply = self.request(self.payment_path, signature=signed)
                self.assertEqual((status, json.loads(reply)), (503, {"error": "verification unavailable"}))
                self.assertFalse(self.drop_verify)
                self.assertEqual(self.provider_calls, 2)
                self.assertEqual(self.db.execute("SELECT count(*) FROM payment_attempts").fetchone(), (0,))
                self.assertEqual(self.db.execute("SELECT reserved_order, reserved_until_s FROM worker_capacity").fetchone(),
                                 self.reservation)
                self.offer_capacity()
                resumed = self.client("inquire", self.origin, self.order_file, self.session)
                self.assertEqual((resumed["status"], resumed["quote"]["order_id"], resumed["quote"]["deadline_unix_s"]),
                                 ("payment_required", *self.reservation))
                self.drop_receipt = True
                with self.assertRaises(http.client.RemoteDisconnected):
                    self.request(self.payment_path, signature=signed)
                self.assertFalse(self.drop_receipt)
                self.assertEqual(self.db.execute("SELECT status FROM payment_attempts").fetchall(), [("settled",)])
                self.assertEqual(self.client("result", self.session, exit_code=1)["http_status"], 404)

            self.gate["allowNewCheckout"] = False
            self.write_inputs()
            with self.listening(fixture=GATED, **settings) as port, self.gateway(port, "enabled"):
                self.assertEqual(self.request(self.payment_path)[0], 503)
                self.assertEqual(self.request(self.payment_path, signature=proofs["fresh"]["signature"])[0], 409)
                self.assertEqual(self.request(self.payment_path, signature=signed, buyer="c" * 64)[0], 404)
                status, headers, body = self.request(self.payment_path, signature=signed)
                self.assertEqual((status, headers["Payment-Response"], body), (200, *self.lost_receipt))
                receipt = json.loads(body)
                self.assertEqual(receipt["transaction_id"], proofs["original"]["transactionId"])
                example = json.loads((ROOT / "contracts/examples/result.json").read_text())
                outputs = [{key: row[key] for key in ("answer", "evidence")} for row in example["rows"]]
                self.exercise_worker_claim(self.order, RECIPIENT, self.binary, outputs, token=WORKER)
            with self.listening(fixture=PREVIEW) as port, self.gateway(port, "challenge"):
                result = self.client("result", self.session)
                self.assertEqual(result["result"], dict(example, order_id=self.order_id))
                self.assertEqual(self.request(self.result_path, method="GET", buyer="c" * 64)[0], 404)
                self.assertEqual(self.request(self.payment_path, signature=signed)[0], 503)

        self.assertEqual(self.provider_calls, 3)  # Verify-only, lost verify, then successful verify.
        self.assertEqual(self.db.execute("SELECT operation FROM fixture_calls ORDER BY rowid").fetchall(),
                         [("verify",), ("verify",), ("settle",)])
        for table in ("admissions", "fixture_reservations", "payment_attempts", "paid_deliveries", "deliveries"):
            self.assertEqual(self.db.execute(f"SELECT order_id FROM {table}").fetchall(), [(self.order_id,)], table)
        with closing(sqlite3.connect(self.ledger)) as ledger:
            self.assertEqual(ledger.execute("SELECT id, approved, lane FROM buyers").fetchall(),
                             [(self.order_id, 1, "primary")])
        quote = json.loads(self.db.execute("SELECT snapshot_json FROM admissions").fetchone()[0])["quote"]
        self.assertEqual(receipt["amount_atomic"], quote["amount_atomic"])
        finance = json.loads(subprocess.check_output(
            [sys.executable, "-B", "packages/payments/realized-revenue.py", self.file, "--market-summary"],
            cwd=ROOT, env=self.env, timeout=10))
        self.assertEqual(finance["independent_sales"], 0)
        self.assertIsNone(finance["operating_profit_atomic"])
        print(json.dumps({
            "scope": "loopback_fixture", "order_id": self.order_id, "a2a": "catalog_matched",
            "gates": gates, "verify_response_lost": 503, "settled_response_lost": True,
            "readiness": readiness_report, "capacity_checked_at_unix_s": capacity_checked_at,
            "unsigned_challenge_http_status": self.unsigned_challenge_status,
            "capacity_reservations": 1, "settle_calls": 1, "deliveries": 1, "wrong_bearer": 404,
            "receipt": "fixture_replayed", "independent_receipt": "required", "realized_profit_atomic": None,
            "quote_tinybar": quote["amount_atomic"], "estimated_cost_tinybar": quote["estimated_cost_atomic"],
            "deadline_unix_s": quote["deadline_unix_s"], "rollback": result["checkout_mode"],
        }), flush=True)


if __name__ == "__main__":
    unittest.main()

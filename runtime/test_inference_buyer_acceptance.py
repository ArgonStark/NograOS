"""Staged A2A and web contract through the v2 buyer's private result on loopback."""

from contextlib import contextmanager, closing
from functools import partial
import hashlib
import http.client
from http.server import SimpleHTTPRequestHandler
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import sqlite3
import subprocess
import tempfile
import unittest

import quote_http
import test_first_sale_recovery as v1
import test_inference_dispatch as inference
from test_settled_dispatch import loopback_server
import worker_channel


ROOT = inference.ROOT
DIRECTORY = ROOT / "packages/a2a-service-directory"
SAMPLE = "examples/text-inference-quote.json"
SCHEMA = "text-inference-result-v2.schema.json"


class FixtureWeb(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


class StagedCatalog:
    def __init__(self, path):
        self.web = path / "web"
        self.web_file = self.web / "contracts/services.json"
        self.a2a_file = path / "a2a/contracts/services.json"
        self.package = path / "a2a/packages/a2a-service-directory"
        self.reference = path / "reviewed-catalog.json"
        self.package.mkdir(parents=True)
        self.web_file.parent.mkdir(parents=True)
        self.a2a_file.parent.mkdir(parents=True)
        for file in ("server.mjs", "directory.mjs"):
            shutil.copyfile(DIRECTORY / file, self.package / file)
        (self.package / "node_modules").symlink_to(DIRECTORY / "node_modules", target_is_directory=True)
        for file in (SAMPLE, SCHEMA, "order-v1.md"):
            target = self.web_file.parent / file
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / "contracts" / file, target)
        command = ["node", ROOT / "deploy/web/render-service-catalog.mjs"]
        self.default = subprocess.check_output(command, cwd=ROOT, timeout=5)
        self.opt_in = subprocess.check_output([*command, "--text-inference-quotes"], cwd=ROOT, timeout=5)
        self.stage(self.opt_in)

    def stage(self, catalog):
        for target in (self.reference, self.web_file, self.a2a_file):
            target.write_bytes(catalog)

    @contextmanager
    def origins(self):
        with loopback_server(partial(FixtureWeb, directory=self.web)) as port, subprocess.Popen(
                ["node", self.package / "server.mjs", "--port", "0"], cwd=ROOT,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as server:
            try:
                if not select.select([server.stdout], [], [], 5)[0]:
                    raise RuntimeError("The staged A2A service did not start")
                card = server.stdout.readline().strip()
                if not re.fullmatch(r"http://127\.0\.0\.1:[1-9]\d*/\.well-known/agent-card\.json", card):
                    raise RuntimeError("The staged A2A service supplied no loopback card")
                yield f"http://127.0.0.1:{port}", card.removesuffix("/.well-known/agent-card.json")
            finally:
                server.terminate()
                server.communicate(timeout=5)

    def preflight(self, web, a2a):
        run = subprocess.run(["node", DIRECTORY / "inference-preflight.mjs", web, a2a, self.reference],
                             capture_output=True, text=True, timeout=12, cwd=ROOT)
        return run.returncode, json.loads(run.stdout)


class InferenceProfilePreflightTests(unittest.TestCase):
    def test_preflight_fail_closes_for_default_stale_purchase_and_mismatched_form(self):
        stops = {}

        def verify(stage, web, a2a, case, reason):
            status, payload = stage.preflight(web, a2a)
            self.assertEqual((status, payload["reason"]), (1, reason))
            stops[case] = payload["reason"]

        with tempfile.TemporaryDirectory() as work:
            stage = StagedCatalog(Path(work))
            stage.stage(stage.default)
            with stage.origins() as (web, a2a):
                for catalog, case, reason in ((stage.default, "default_catalog", "inference_profile_unavailable"),
                                              (stage.opt_in, "stale_directory", "a2a_catalog_mismatch")):
                    stage.stage(catalog)
                    verify(stage, web, a2a, case, reason)
                unsafe = json.loads(stage.opt_in)
                service = next(row for row in unsafe["services"] if row["id"] == "text-inference")
                service["purchase_enabled"] = True
                stage.stage(json.dumps(unsafe).encode())
                verify(stage, web, a2a, "purchase_enabled", "inference_profile_invalid")
                service["purchase_enabled"] = False
                service["public_quote_v2"]["accepts_payment_signatures"] = True
                stage.stage(json.dumps(unsafe).encode())
                verify(stage, web, a2a, "signature_advertised", "inference_profile_invalid")
                stage.stage(stage.opt_in)
                (stage.web / "contracts" / SAMPLE).write_text("{}")
                verify(stage, web, a2a, "changed_form", "buyer_contract_mismatch")
                verify(stage, "https://nograos.com", a2a, "external_origin", "invalid_loopback_origin")
        print(json.dumps({"scope": "loopback_profile_preflight", "stops": stops}), flush=True)


class InferenceBuyerAcceptanceTests(inference.InferenceDispatchFixture):
    # #143's loopback Host forwarding keeps the real gateway pin in use.
    front_handler = v1.FirstSaleRecoveryTests.front_handler

    def client(self, command, *args, status=0):
        proc = subprocess.run(["node", ROOT / "packages/payments/market-buyer.ts", command, *args],
                              cwd=ROOT, env={"PATH": os.environ["PATH"], "NODE_NO_WARNINGS": "1"},
                              capture_output=True, text=True, timeout=15)
        self.assertEqual(proc.returncode, status, proc.stderr)
        return json.loads(proc.stdout)

    def start_worker(self):
        self.worker = self.start_server(worker_channel.handler_for(
            self.path, inference.TOKEN, settled_recipient=inference.RECIPIENT,
            intake_bin=self.intake, capacity_window=120, capacity_profile=self.profile, text_inference=True))

    def load_form(self, work):
        stage = StagedCatalog(work / "stage")
        with stage.origins() as (web, a2a):
            status, profile = stage.preflight(web, a2a)
            self.assertEqual(status, 0, profile)
            self.assertEqual((profile["status"], profile["model"], profile["sample_max_output_tokens"]),
                             ("profile_ready", "nogra-local", 32))
            with closing(http.client.HTTPConnection("127.0.0.1", int(web.rsplit(":", 1)[1]), timeout=5)) as connection:
                connection.request("GET", profile["sample_order_path"])
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                form = response.read()
        return profile, form

    def test_staged_catalog_to_original_buyer_session(self):
        work = self.path.parent
        profile, form = self.load_form(work)
        order_path, session_path = work / "buyer-order.json", work / "buyer-session.json"
        self.order = json.loads(form)
        self.order["prompt"] = "این جملهٔ آزمایشی را خلاصه کن."
        order_path.write_text(json.dumps(self.order, ensure_ascii=False) + "\n", encoding="utf-8")
        self.model_id = self.order["model"]
        operator = inference.INTAKE
        primary = self.start_server(quote_http.handler_for(
            work / "primary.sqlite3", self.intake, operator, buyer_results=True))
        self.quote = self.start_server(quote_http.handler_for(
            self.path, self.intake, operator, buyer_results=True, text_inference=True))
        self.drop_receipt = False
        front = self.start_server(self.front_handler())
        inquire = ("inquire", f"http://127.0.0.1:{front}", order_path, session_path)

        with self.running_gateway(primary, inference_intake_port=self.quote) as (self.gateway_port, checkout):
            # The worker listener is still offline when the buyer first inquires.
            first = self.client(*inquire)
            self.assertEqual(first["inference_capacity"], {"state": "unavailable"})
            session_bytes = session_path.read_bytes()
            session = json.loads(session_bytes)
            self.assertEqual(session_path.stat().st_mode & 0o777, 0o600)
            self.id = self.order["order_id"] = first["quote"]["order_id"]
            self.assertEqual(self.id, session["orderId"])
            self.assertEqual((session["model"], session["maxOutputTokens"]),
                             (profile["model"], profile["sample_max_output_tokens"]))
            self.result_path = profile["result_path_template"].replace("{order_id}", self.id)
            payment = f"/api/orders/{self.id}/payment"
            bearer = session["bearer"]
            self.assertEqual(self.client("result", session_path, status=1)["http_status"], 404)
            self.start_worker()
            candidate_status, candidate = self.post("inference/candidate", {"order_id": self.id})
            self.assertEqual(candidate_status, 200)
            measured = worker_channel.inference_child(candidate["request"], self.model, 10, measure=True)
            reservation = {key: candidate[key] for key in ("order_id", "request_sha256", "snapshot_sha256")}
            reservation.update(measured)
            # A matching measurement cannot reserve before an authenticated heartbeat.
            self.assertEqual(self.post("inference/reserve", reservation)[0], 409)
            self.assertIsNone(self.db.execute("SELECT 1 FROM inference_reservations").fetchone())
            self.assertEqual(worker_channel.check_inference_quote(self.worker, inference.TOKEN, self.model), "measured")
            retried = self.client(*inquire)
            self.assertEqual(retried["quote"], first["quote"])
            self.assertEqual(retried["inference_capacity"]["state"], "available")
            self.assertEqual(session_path.read_bytes(), session_bytes)
            self.assertEqual(self.post("inference/reserve", reservation)[0], 200)
            self.assertEqual(self.post("inference/reserve", reservation)[0], 200)
            self.assertEqual(self.post("inference/claim", {}), (204, None))
            self.assertFalse(self.generation_calls)
            for headers in ({}, {"Payment-Signature": "Zml4dHVyZQ=="}):
                self.assertEqual(self.http(front, "POST", payment, bearer, **headers)[0], 503)
            changed = dict(self.order, max_output_tokens=33)
            self.assertEqual(self.http(front, "POST", profile["quote_path"], bearer, changed)[0], 409)
            self.assertEqual(checkout, [])
            self.assertEqual(self.db.execute("SELECT count(*) FROM payment_attempts").fetchone(), (0,))
            self.snapshot = json.loads(self.db.execute("SELECT snapshot_json FROM admissions WHERE order_id=?",
                                                       (self.id,)).fetchone()[0])
            self.record_payment(status="pending_reconciliation")
            self.assertEqual(self.post("inference/claim", {}), (204, None))
            self.assertFalse(self.generation_calls)
            with self.db:
                self.db.execute("UPDATE payment_attempts SET status='settled' WHERE order_id=?", (self.id,))
            self.assertEqual(worker_channel.work_inference_once(self.worker, inference.TOKEN, self.model), "checkpointed")
            self.assertEqual(worker_channel.work_inference_once(self.worker, inference.TOKEN, self.model), "idle")
            self.assertEqual(len(self.generation_calls), 1)
            request, = self.generation_calls
            self.assertEqual(request["messages"][0]["content"], self.order["prompt"])
            self.assertEqual(request["max_tokens"], profile["sample_max_output_tokens"])

        with self.running_gateway(primary, inference_intake_port=self.quote) as (self.gateway_port, checkout):
            good = self.client("result", session_path)
            self.assertEqual(self.client("result", session_path), good)
            self.assertEqual(self.http(front, "GET", self.result_path, secrets.token_hex(32))[0], 404)
            self.assertEqual(self.http(front, "POST", payment, bearer)[0], 503)
            self.assertEqual(checkout, [])
        result = good["result"]
        output_hash = hashlib.sha256(result["output_text"].encode("utf-8")).hexdigest()
        self.assertEqual((good["status"], result["order_id"], result["model"]), ("delivered", self.id, self.model_id))
        self.assertEqual((result["usage"], result["output_sha256"]), (inference.USAGE, output_hash))
        self.assertEqual(result["output_text"], inference.TEXT)
        with closing(sqlite3.connect(work / "buyer-gateway.sqlite3")) as ledger:
            self.assertEqual(ledger.execute("SELECT id,lane FROM buyers").fetchall(), [(self.id, "inference")])
        for table in ("admissions", "inference_reservations", "payment_attempts", "paid_deliveries", "deliveries", "delivery_rows"):
            self.assertEqual(self.db.execute(f"SELECT order_id FROM {table}").fetchall(), [(self.id,)], table)
        worker_ms, = self.db.execute("SELECT inference_ms FROM delivery_rows").fetchone()
        self.assertGreater(worker_ms, 0)
        quote = self.snapshot["quote"]
        self.assertEqual((quote["amount_atomic"], quote["estimated_cost_atomic"]), ("5400", "4500"))
        print(json.dumps({
            "scope": "loopback_inference_acceptance", "payment_scope": "seeded_settlement_fixture",
            "order_id": self.id, "model": self.model_id, "max_output_tokens": profile["sample_max_output_tokens"],
            "catalog_sha256": profile["catalog_sha256"], "profile": profile["status"],
            "profile_preflight": profile,
            "worker_offline": "unavailable", "reservation_without_heartbeat": 409, "same_quote_on_retry": True,
            "changed_cap_same_order": 409, "pending_settlement_claim": 204, "unsigned_and_signed_checkout": 503,
            "wrong_bearer": 404,
            "model_runs": 1, "deliveries": 1, "fixture_settlements": 1, "checkout_upstream_calls": 0, "usage": result["usage"],
            "worker_elapsed_ms": worker_ms, "estimated_cost_tinybar": quote["estimated_cost_atomic"],
            "quoted_tinybar": quote["amount_atomic"], "deadline_unix_s": quote["deadline_unix_s"],
            "output_sha256": output_hash, "result_after_gateway_restart": good["status"],
        }), flush=True)


if __name__ == "__main__":
    unittest.main()

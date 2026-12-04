from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import context_fit
from extract import completion_request

ROOT = Path(__file__).resolve().parents[2]
MODEL = "nogra-local"
INTAKE = Path(os.environ.get("NOGRA_INTAKE_BIN", ROOT / "target/debug/nogra-intake")).resolve()


class ContextFitTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "orders.db"
        self.order = json.loads((ROOT / "contracts/examples/order.json").read_text())
        self.order["documents"][0]["text"] = "PRIVATE source document"
        self.snapshot = {"order_id": self.order["order_id"], "status": "quoted",
                         "guard": {"decision": "approved"}, "quote": {"deadline_unix_s": 1}}
        self.raw = json.dumps(self.order, indent=1)
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY,request_json TEXT,snapshot_json TEXT)")
            db.execute("INSERT INTO admissions VALUES (?,?,?)", (self.order["order_id"], self.raw, json.dumps(self.snapshot)))
        self.models = {"data": [{"id": MODEL}]}
        self.slots = [{"n_ctx": 4096, "is_processing": False}]
        template = "synthetic test template"
        pin = patch.object(context_fit, "PINNED_TEMPLATE_SHA256", hashlib.sha256(template.encode()).hexdigest())
        pin.start()
        self.addCleanup(pin.stop)
        self.props = {"model_alias": MODEL, "total_slots": 1, "build_info": context_fit.PINNED_BUILD,
                      "chat_template": template, "default_generation_settings": {"params": {"reasoning_format": "none"}}}
        self.counts = [3840, 3841]
        self.calls = []
        self.pending_doc = 0
        self.validator = patch("context_fit.subprocess.run", return_value=subprocess.CompletedProcess([], 0))
        self.run = self.validator.start()
        self.addCleanup(self.validator.stop)

    def fake(self, port, path, body=None):
        self.calls.append((path, body))
        if path == "/v1/models":
            return self.models
        if path == "/slots":
            return self.slots
        if path == "/props":
            return self.props
        if path == "/apply-template":
            self.assertEqual(body["messages"], completion_request(self.order["question"],
                             self.order["documents"][self.pending_doc], MODEL)["messages"])
            return {"prompt": "rendered " + str(self.pending_doc)}
        if path == "/tokenize":
            self.assertEqual(body, {"content": "rendered " + str(self.pending_doc), "parse_special": True,
                                    "add_special": False, "with_pieces": False})
            count = self.counts[self.pending_doc]
            self.pending_doc += 1
            return {"tokens": [10] * count}
        self.fail(f"unexpected model API {path}")

    def check(self):
        self.pending_doc = 0
        with patch("context_fit.request_json", self.fake):
            return context_fit.check_order(self.db, self.order["order_id"], MODEL, 8080, INTAKE)

    def test_exact_boundaries_archived_replay_and_privacy(self):
        original = self.db.read_bytes()
        first = self.check()
        self.run.assert_called_once_with([INTAKE, "--validate-stdin"], input=self.raw.encode(), timeout=3,
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={})
        self.assertEqual(first["decision"], "too_large")
        self.assertEqual(first["documents"], [
            {"position": 0, "prompt_tokens": 3840, "fits": True},
            {"position": 1, "prompt_tokens": 3841, "fits": False}])
        self.assertEqual(first["request_sha256"], hashlib.sha256(self.raw.encode()).hexdigest())
        self.assertEqual(first, self.check())
        self.assertEqual(self.db.read_bytes(), original)
        self.assertNotIn("PRIVATE", json.dumps(first))
        self.assertNotIn(self.order["question"], json.dumps(first))
        self.counts = [3840, 3840]
        self.assertEqual(self.check()["decision"], "fits")  # independent inference per document

    def test_profile_and_stored_request_bind_measurement(self):
        original = self.check()
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE admissions SET request_json=?", (self.raw + "\n",))
        self.assertNotEqual(original["check_sha256"], self.check()["check_sha256"])
        self.props["chat_template"] += " changed"
        with self.assertRaisesRegex(context_fit.Unavailable, "model_profile_mismatch"):
            self.check()

    @unittest.skipUnless(INTAKE.is_file(), "build nogra-intake for direct request validation")
    def test_direct_and_cli_measure_the_same_exact_bytes(self):
        self.validator.stop()
        self.order["documents"] = self.order["documents"][:1]
        self.order["documents"][0]["text"] += " é"
        raw = json.dumps(self.order, indent=2, ensure_ascii=False) + "\n"
        order_id = self.order["order_id"]
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE admissions SET request_json=?", (raw,))
        args = ["context_fit.py", str(self.db), order_id, "--model", MODEL, "--intake-bin", str(INTAKE)]
        with patch("context_fit.request_json", self.fake):
            with patch("sys.argv", args), redirect_stdout(io.StringIO()) as output:
                self.assertEqual(context_fit.main(), 0)
            self.pending_doc = 0
            with patch("context_fit.sqlite3.connect", side_effect=AssertionError("unexpected database access")):
                direct = context_fit.check_request(raw.encode(), order_id, MODEL, 8080, INTAKE)
        self.assertEqual(direct, json.loads(output.getvalue()))
        self.assertEqual(direct["request_sha256"], hashlib.sha256(raw.encode()).hexdigest())
        self.assertEqual(len(direct["documents"]), 1)

    @unittest.skipUnless(INTAKE.is_file(), "build nogra-intake for direct request validation")
    def test_direct_rejects_mismatch_and_invalid_input_before_model_access(self):
        self.validator.stop()
        order_id = self.order["order_id"]
        raw = self.raw.encode()
        with patch("context_fit.request_json") as model:
            for data, expected_id in [(raw, "other-order"), (raw, "../invalid"), (b"{", order_id),
                                      (json.dumps(dict(self.order, documents=[])).encode(), order_id)]:
                with self.subTest(order_id=expected_id), self.assertRaises(context_fit.Unavailable):
                    context_fit.check_request(data, expected_id, MODEL, 8080, INTAKE)
            with patch("context_fit.subprocess.run") as validator, self.assertRaises(context_fit.Unavailable):
                context_fit.check_request(raw.ljust(context_fit.MAX_BYTES + 1), order_id, MODEL, 8080, INTAKE)
            validator.assert_not_called()
            model.assert_not_called()

    @unittest.skipUnless(INTAKE.is_file(), "build nogra-intake or set NOGRA_INTAKE_BIN for Rust interoperability")
    def test_real_validator_accepts_archived_record_and_rejects_bad_inputs(self):
        self.validator.stop()
        self.assertEqual(self.check()["decision"], "too_large")
        fresh = self.db.with_name("fresh.sqlite3")
        subprocess.run([INTAKE, "--stdin", fresh], input=self.raw.encode(), stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=True, timeout=3)
        with patch.object(self, "db", fresh):
            self.assertEqual(self.check()["decision"], "too_large")
        self.calls.clear()
        for invalid in [dict(self.order, documents=[]), dict(self.order, question=" "), dict(self.order, version=True),
                        dict(self.order, documents=[self.order["documents"][0]] * 2)]:
            with closing(sqlite3.connect(self.db)) as db, db:
                db.execute("UPDATE admissions SET request_json=?", (json.dumps(invalid),))
            with self.assertRaises((ValueError, TypeError)):
                self.check()
        self.assertEqual(self.calls, [])

    def test_rejected_admission_never_reaches_model(self):
        self.snapshot["status"] = "rejected"
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE admissions SET snapshot_json=?", (json.dumps(self.snapshot),))
        with self.assertRaisesRegex(context_fit.Unavailable, "admission_unavailable"):
            self.check()
        self.assertEqual(self.calls, [])
        self.run.assert_not_called()

    def test_unavailable_or_rejecting_validator_never_reaches_model(self):
        for status, reason in [(2, "invalid_stored_request"), (1, "validator_unavailable")]:
            self.run.return_value = subprocess.CompletedProcess([], status)
            with self.assertRaisesRegex(context_fit.Unavailable, reason):
                self.check()
        for error in (FileNotFoundError(), subprocess.TimeoutExpired("validator", 3)):
            self.run.side_effect = error
            with self.assertRaisesRegex(context_fit.Unavailable, "validator_unavailable"):
                self.check()
        self.assertEqual(self.calls, [])

    def test_profile_changes_during_measurement(self):
        def changed(port, path, body=None):
            if path == "/slots" and self.pending_doc == len(self.order["documents"]):
                return [{"n_ctx": 4096, "is_processing": True}]
            return self.fake(port, path, body)
        with patch("context_fit.request_json", changed), self.assertRaisesRegex(context_fit.Unavailable, "slot_profile_mismatch"):
            context_fit.check_order(self.db, self.order["order_id"], MODEL, 8080, INTAKE)

    def test_unknown_profile_and_bad_token_responses(self):
        for models, slots in [({"data": []}, self.slots), ({"data": [{"id": "other"}]}, self.slots),
                              (self.models, []), (self.models, [{"is_processing": False, "n_ctx": 2048}]),
                              (self.models, [{"is_processing": True, "n_ctx": 4096}])]:
            with patch.object(self, "models", models), patch.object(self, "slots", slots):
                with self.assertRaises(context_fit.Unavailable):
                    self.check()
        for bad in ([], [True], [-1], [1.5], [{}], None):
            with patch("context_fit.request_json", side_effect=lambda p, path, body=None:
                       {"tokens": bad} if path == "/tokenize" else self.fake(p, path, body)):
                self.pending_doc = 0
                with self.assertRaises(context_fit.Unavailable):
                    context_fit.check_order(self.db, self.order["order_id"], MODEL, 8080, INTAKE)

    def test_cli_loopback_methods_and_no_credentials(self):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def answer(self):
                outer.assertIsNone(self.headers.get("Authorization"))
                outer.assertIsNone(self.headers.get("Cookie"))
                if self.command == "POST":
                    req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    outer.assertIn(self.path, ("/apply-template", "/tokenize"))
                else:
                    req = None
                if oversized and self.path == "/v1/models":
                    data = b" " * (context_fit.MAX_BYTES + 1)
                else:
                    data = json.dumps(outer.fake(None, self.path, req)).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = answer

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                args = ["context_fit.py", str(self.db), self.order["order_id"], "--intake-bin", str(INTAKE), "--model", MODEL,
                        "--port", str(server.server_port)]
                with patch("sys.argv", args), redirect_stdout(io.StringIO()) as output:
                    oversized = False
                    self.assertEqual(context_fit.main(), 1)
                with patch("sys.argv", args), redirect_stdout(io.StringIO()) as failure:
                    oversized = True
                    self.assertEqual(context_fit.main(), 2)
                self.assertEqual(json.loads(failure.getvalue())["reason"], "model_response_too_large")
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(json.loads(output.getvalue())["decision"], "too_large")
        self.assertNotIn("PRIVATE", output.getvalue())

    def test_whole_command_deadline_is_unknown(self):
        args = ["context_fit.py", str(self.db), self.order["order_id"], "--intake-bin", str(INTAKE), "--model", MODEL]
        with patch("sys.argv", args), patch("context_fit.CHECK_SECONDS", 0.1), \
                patch("context_fit.request_json", side_effect=lambda *args: time.sleep(2)), \
                redirect_stdout(io.StringIO()) as output:
            self.assertEqual(context_fit.main(), 2)
        self.assertEqual(json.loads(output.getvalue())["decision"], "unknown")

    @unittest.skipUnless(INTAKE.is_file(), "build nogra-intake for the bounded worker check")
    def test_worker_deadline_interrupts_blocked_model_from_a_thread(self):
        self.validator.stop()
        reached = threading.Event()
        release = threading.Event()

        class StalledModel(BaseHTTPRequestHandler):
            def do_GET(self):
                reached.set()
                release.wait(5)

        with ThreadingHTTPServer(("127.0.0.1", 0), StalledModel) as server, ThreadPoolExecutor(1) as pool:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                args = (self.raw.encode(), self.order["order_id"], MODEL, server.server_port, INTAKE)
                with patch.object(context_fit, "CHECK_SECONDS", 1.5):
                    report = pool.submit(context_fit.check_request_bounded, *args).result(timeout=3)
                self.assertTrue(reached.is_set())
                self.assertEqual(report, {"decision": "unknown", "reason": "check_timeout"})
                reached.clear()
                report = pool.submit(context_fit.check_request_bounded, b"{}", *args[1:]).result(timeout=3)
                self.assertEqual(report, {"decision": "unknown", "reason": "invalid_stored_request"})
                self.assertFalse(reached.is_set())
            finally:
                release.set()
                server.shutdown()
                thread.join()

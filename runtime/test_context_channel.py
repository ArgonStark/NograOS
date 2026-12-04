from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import copy
import hashlib
import http.client
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import context_channel
import delivery
from worker_channel import check_once, connect, handler_for, work_loop


ROOT = Path(__file__).resolve().parents[1]
CREDENTIAL = "private-worker-fixture-credential-one"
ROTATED = "private-worker-fixture-credential-two"


class ContextChannelTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "orders.sqlite3"
        self.path.touch()
        self.db = connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript("CREATE TABLE admissions(order_id TEXT PRIMARY KEY,request_json TEXT,snapshot_json TEXT);"
                              + delivery.SCHEMA + context_channel.SCHEMA)
        self.now = int(time.time())
        self.clock = patch("time.time", side_effect=lambda: self.now)
        self.clock.start()
        self.addCleanup(self.clock.stop)
        self.order = json.loads((ROOT / "contracts/examples/order.json").read_text())
        self.order_id = self.order["order_id"]
        self.raw = json.dumps(self.order, ensure_ascii=False, separators=(",", ":"))
        self.snapshot = {
            "order_id": self.order_id, "mission_id": "mission-" + self.order_id, "status": "quoted",
            "guard": {"decision": "approved", "reason": "within_budget_and_deadline"},
            "steps": [{"status": "quoted", "at_unix_s": self.now}], "worker": None, "receipt": None,
            "quote": {"network": "hedera:mainnet", "asset": "0.0.0", "amount_atomic": "6600",
                      "estimated_cost_atomic": "5500", "estimated_seconds": 5, "deadline_unix_s": self.now + 60}}
        with self.db:
            self.db.execute("INSERT INTO admissions VALUES (?,?,?)", (self.order_id, self.raw, json.dumps(self.snapshot)))

    def save_snapshot(self):
        with self.db:
            self.db.execute("UPDATE admissions SET snapshot_json=? WHERE order_id=?", (json.dumps(self.snapshot), self.order_id))

    @contextmanager
    def server(self, credential=CREDENTIAL):
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(self.path, credential)) as server:
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                yield server.server_port
            finally:
                server.shutdown()
                thread.join()

    def post(self, port, endpoint, payload=None, credential=CREDENTIAL):
        headers = {"Content-Type": "application/json"}
        if credential:
            headers["Authorization"] = "Bearer " + credential
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as conn:
            conn.request("POST", "/worker/context/" + endpoint, json.dumps({} if payload is None else payload), headers)
            reply = conn.getresponse()
            raw = reply.read()
            self.assertNotIn(CREDENTIAL.encode(), raw)
            self.assertNotIn(ROTATED.encode(), raw)
            return reply.status, json.loads(raw) if raw else None

    def request(self):
        return context_channel.request_check(self.db, self.order_id)

    def state(self):
        return context_channel.status(self.db, self.order_id)["state"]

    def claim(self, port, credential=CREDENTIAL):
        code, job = self.post(port, "claim", credential=credential)
        self.assertEqual(code, 200)
        self.assertEqual(job["request_json"], self.raw)
        self.assertEqual(job["order_id"], self.order_id)
        self.assertLess(self.now, job["expires_unix_s"])
        self.assertLessEqual(job["expires_unix_s"], self.snapshot["quote"]["deadline_unix_s"])
        return job

    def result(self, job, counts=(3840, 3841)):
        rows = [{"position": pos, "prompt_tokens": count, "fits": count <= 3840} for pos, count in enumerate(counts)]
        return {"lease": job["lease"], "report": {
            "decision": "fits" if all(row["fits"] for row in rows) else "too_large",
            "request_sha256": hashlib.sha256(self.raw.encode()).hexdigest(),
            "profile_sha256": "a" * 64, "check_sha256": "b" * 64,
            "context_tokens": 4096, "reserved_output_tokens": 256, "documents": rows}}

    def test_only_one_concurrent_claim_and_exact_replay_after_restart(self):
        with self.server() as port:
            self.assertEqual(self.post(port, "claim")[0], 204)
            self.assertEqual(self.request(), "pending")
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(lambda _: self.post(port, "claim"), range(2)))
            self.assertEqual(sorted(code for code, _ in results), [200, 204])
            job = next(job for code, job in results if code == 200)
            self.assertEqual(job["request_json"], self.raw)
            self.assertEqual(self.request(), "checking")
        payload = self.result(job)
        with self.server() as restarted:
            self.assertEqual(self.post(restarted, "complete", payload)[0], 200)
        with self.server() as restarted:
            self.assertEqual(self.post(restarted, "complete", payload)[0], 200)
            conflict = self.result(job, (3840, 3840))
            self.assertEqual(self.post(restarted, "complete", conflict)[0], 409)
            self.assertEqual(self.state(), "too_large")
            self.assertEqual(self.request(), "too_large")
            self.assertEqual(self.post(restarted, "claim")[0], 204)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM deliveries").fetchone()[0], 0)

    def test_invalid_reports_leave_the_lease_usable(self):
        self.request()
        with self.server() as port:
            job = self.claim(port)
            valid = self.result(job)
            invalid_fields = [
                ("decision", "fits"), ("context_tokens", 4095), ("reserved_output_tokens", True),
                ("request_sha256", None), ("check_sha256", "z" * 64), ("profile_sha256", "a" * 63),
                ("documents", valid["report"]["documents"][:1]),
                ("documents", valid["report"]["documents"] * 2)]
            for field, value in invalid_fields:
                with self.subTest(field=field, value=value):
                    payload = copy.deepcopy(valid)
                    payload["report"][field] = value
                    self.assertEqual(self.post(port, "complete", payload)[0], 400)
            for field, value in [("prompt_tokens", True), ("prompt_tokens", -1), ("fits", 1),
                                 ("fits", False), ("position", False), ("position", 1)]:
                with self.subTest(row_field=field, value=value):
                    payload = copy.deepcopy(valid)
                    payload["report"]["documents"][0][field] = value
                    self.assertEqual(self.post(port, "complete", payload)[0], 400)
            wrong_request = copy.deepcopy(valid)
            wrong_request["report"]["request_sha256"] = "e" * 64
            self.assertIn(self.post(port, "complete", wrong_request)[0], (400, 409))
            self.assertEqual(self.state(), "checking")
            self.assertEqual(self.post(port, "complete", valid)[0], 200)

    def assert_proof_expires(self, deadline_offset, seconds_before_lease_end=None):
        self.snapshot["quote"]["deadline_unix_s"] = self.now + deadline_offset
        self.save_snapshot()
        self.assertEqual(self.request(), "pending")
        with self.server() as port:
            job = self.claim(port)
            if seconds_before_lease_end is not None:
                self.now = job["expires_unix_s"] - seconds_before_lease_end
            expiry = min(job["expires_unix_s"], self.snapshot["quote"]["deadline_unix_s"], self.now + 20)
            payload = self.result(job, (3840, 3840))
            self.assertEqual(self.post(port, "complete", payload)[0], 200)
            self.now = expiry - 1
            self.assertEqual(self.state(), "fits")
            self.assertEqual(self.request(), "fits")
            self.assertEqual(self.post(port, "complete", payload)[0], 200)
            self.now = expiry
            self.assertEqual(self.state(), "unavailable")
            self.assertEqual(self.post(port, "complete", payload)[0], 409)

    def test_replay_does_not_extend_twenty_second_proof(self):
        self.assert_proof_expires(600)

    def test_proof_completed_late_expires_with_lease(self):
        self.assert_proof_expires(600, seconds_before_lease_end=2)

    def test_proof_is_bounded_by_original_quote(self):
        self.assert_proof_expires(5)

    def test_concurrent_conflicting_completions_preserve_first_result(self):
        self.request()
        with self.server() as port:
            job = self.claim(port)
            payloads = [self.result(job, counts) for counts in ((3840, 3840), (3840, 3841))]
            with ThreadPoolExecutor(max_workers=2) as pool:
                codes = list(pool.map(lambda p: self.post(port, "complete", p)[0], payloads))
            self.assertEqual(sorted(codes), [200, 409])
            winner = payloads[codes.index(200)]
            self.assertEqual(self.state(), winner["report"]["decision"])
            self.assertEqual(self.post(port, "complete", winner)[0], 200)

    def test_changed_request_invalidates_claim_and_fresh_proof(self):
        self.request()
        with self.server() as port:
            job = self.claim(port)
            payload = self.result(job)
            with self.db:
                self.db.execute("UPDATE admissions SET request_json=?", (self.raw + "\n",))
            self.assertEqual(self.state(), "unavailable")
            self.assertEqual(self.post(port, "complete", payload)[0], 409)
            with self.db:
                self.db.execute("UPDATE admissions SET request_json=?", (self.raw,))
            self.now = job["expires_unix_s"]
            self.snapshot["quote"]["deadline_unix_s"] = self.now + 60
            self.save_snapshot()
            self.request()
            fresh = self.claim(port)
            self.assertEqual(self.post(port, "complete", payload)[0], 409)
            payload = self.result(fresh, (300, 400))
            self.assertEqual(self.post(port, "complete", payload)[0], 200)
            self.assertEqual(self.state(), "fits")
            with self.db:
                self.db.execute("UPDATE admissions SET request_json=?", (self.raw + " ",))
            self.assertEqual(self.state(), "unavailable")
            self.assertEqual(self.post(port, "complete", payload)[0], 409)

    def test_missing_rejected_and_expired_admissions_are_unavailable(self):
        self.assertEqual(context_channel.status(self.db, "missing")["state"], "unavailable")
        with self.assertRaises(ValueError):
            context_channel.request_check(self.db, "missing")
        self.request()
        with self.server() as port:
            job = self.claim(port)
            payload = self.result(job)
            self.snapshot["guard"]["decision"] = "denied"
            self.snapshot["status"] = "rejected"
            self.save_snapshot()
            self.assertEqual(self.state(), "unavailable")
            with self.assertRaises(ValueError):
                self.request()
            self.assertEqual(self.post(port, "complete", payload)[0], 409)
            self.snapshot["guard"]["decision"] = "approved"
            self.snapshot["status"] = "quoted"
            self.snapshot["quote"]["deadline_unix_s"] = self.now
            self.save_snapshot()
            self.assertEqual(self.state(), "unavailable")
            with self.assertRaises(ValueError):
                self.request()
            self.assertEqual(self.post(port, "claim")[0], 204)

    def test_rotated_worker_cannot_replay_another_workers_lease(self):
        self.snapshot["quote"]["deadline_unix_s"] = self.now + 600
        self.save_snapshot()
        self.request()
        with self.server() as port:
            for endpoint in ("claim", "complete"):
                for credential in (None, "incorrect"):
                    self.assertEqual(self.post(port, endpoint, credential=credential), (401, None))
            job = self.claim(port)
        old = self.result(job)
        with self.server(ROTATED) as port:
            self.assertEqual(self.post(port, "complete", old)[0], 401)
            self.assertEqual(self.post(port, "complete", old, ROTATED)[0], 409)
            self.now = job["expires_unix_s"]
            self.request()
            fresh = self.claim(port, ROTATED)
            self.assertNotEqual(fresh["lease"], job["lease"])
            self.assertEqual(self.post(port, "complete", old, ROTATED)[0], 409)
            self.assertEqual(self.post(port, "complete", self.result(fresh), ROTATED)[0], 200)

    def test_check_once_validates_exact_bytes_then_submits_result(self):
        self.request()
        report = self.result({"lease": None}, (33, 48))["report"]
        with self.server() as port, patch("context_fit.check_request_bounded", return_value=report) as measure:
            self.assertEqual(check_once(port, CREDENTIAL, "model", 9000, Path("/validator")), "fits")
            measure.assert_called_once_with(self.raw.encode(), self.order_id, "model", 9000, Path("/validator"))
            self.assertEqual(check_once(port, CREDENTIAL, "model", 9000, Path("/validator")), "idle")
        self.assertEqual(self.state(), "fits")

    def test_continuous_worker_services_delivery_before_context(self):
        stopping = threading.Event()
        def finish(*args):
            stopping.set()
            return "fits"
        with patch("worker_channel.work_once", side_effect=["checkpointed", "idle"]) as deliver, \
                patch("worker_channel.check_once", side_effect=finish) as measure, patch("builtins.print"):
            work_loop(1000, CREDENTIAL, "model", 9000, stopping.is_set, context_intake_bin=Path("/validator"))
        self.assertEqual(deliver.call_count, 2)
        measure.assert_called_once_with(1000, CREDENTIAL, "model", 9000, Path("/validator"))

    def test_known_failure_leaves_short_quote_available_for_retry(self):
        self.snapshot["quote"]["deadline_unix_s"] = self.now + 10
        self.save_snapshot()
        self.request()
        with self.server() as port:
            with patch("context_fit.check_request_bounded", return_value={"decision": "unknown"}):
                self.assertEqual(check_once(port, CREDENTIAL, "model", 9000, Path("/validator")), "context_unavailable")
            self.assertEqual(self.state(), "pending")
            fresh = self.claim(port)
            self.assertEqual(self.post(port, "release", {"lease": fresh["lease"]}, ROTATED)[0], 401)
            self.assertEqual(self.post(port, "complete", self.result(fresh))[0], 200)
            self.assertEqual(self.post(port, "release", {"lease": fresh["lease"]})[0], 409)

    def test_report_expiring_while_it_is_read_is_unavailable(self):
        self.request()
        with self.server() as port:
            self.assertEqual(self.post(port, "complete", self.result(self.claim(port)))[0], 200)
        validate = context_channel.validate_report
        def finish_after_expiry(*args):
            validate(*args)
            self.now += context_channel.FRESH_SECONDS
        with patch("context_channel.validate_report", side_effect=finish_after_expiry):
            self.assertEqual(self.state(), "unavailable")

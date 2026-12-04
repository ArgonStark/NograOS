from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import http.client
from http.server import ThreadingHTTPServer
import json
import queue
import socket
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from delivery import SCHEMA, dispatch, enqueue, worker_slot
from worker_channel import LEASE_SECONDS, LIVENESS_SECONDS, connect, handler_for, post, work_loop, work_once


class ChannelTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "orders.db"
        self.file.touch()
        self.db = connect(self.file)
        self.addCleanup(self.db.close)
        self.db.executescript("CREATE TABLE admissions(order_id TEXT PRIMARY KEY,request_json TEXT,snapshot_json TEXT);" + SCHEMA)
        self.order = {"order_id": "job", "version": 1, "question": "what?", "documents": [
            {"id": "d0", "text": "first private text"}, {"id": "d1", "text": "second private text"}]}
        self.snapshot = {"order_id": "job", "guard": {"decision": "approved"}, "status": "quoted",
                         "quote": {"deadline_unix_s": int(time.time()) + 600}}
        self.db.execute("INSERT INTO admissions VALUES (?,?,?)", ("job", json.dumps(self.order), json.dumps(self.snapshot)))
        self.db.commit()
        self.token = "localOfflineFixtureOnly123456789012345"

    @contextmanager
    def server(self, credential=None, **options):
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(self.file, credential or self.token, **options)) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                yield server.server_port
            finally:
                server.shutdown()
                thread.join()

    def request(self, port, path="claim", payload=None, token=None, method="POST"):
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as conn:
            conn.request(method, "/worker/" + path, json.dumps({} if payload is None else payload),
                         {"Content-Type": "application/json", "Authorization": "Bearer " + (self.token if token is None else token)})
            response = conn.getresponse()
            body = response.read()
            self.assertNotIn(self.token.encode(), body)
            return response.status, body

    def test_capacity_publication_requires_opt_in_auth_pin_and_idle_queue(self):
        pin = "a" * 64
        payload = {"profile_sha256": pin}
        opts = {"capacity_window": 60, "capacity_profile": pin}
        with self.server() as port:
            self.assertEqual(self.request(port, "capacity", payload)[0], 404)
        with self.server(**opts) as port:
            self.assertEqual(self.request(port, "capacity", payload, token="wrong")[0], 401)
            self.assertEqual(self.request(port, "capacity", dict(payload, seconds=1000))[0], 400)
            self.assertEqual(post(port, "capacity", self.token, payload), {"available": True})
            with self.db:
                self.db.execute("UPDATE worker_capacity SET reserved_order='job',reserved_until_s=unixepoch()+40")
            slot = self.db.execute("SELECT reserved_order,reserved_until_s FROM worker_capacity").fetchone()
            for report, expected in [(None, False), (pin, True), ("b" * 64, False), (pin, True)]:
                self.assertEqual(post(port, "capacity", self.token, {"profile_sha256": report}), {"available": expected})
                self.assertEqual(self.db.execute("SELECT reserved_order,reserved_until_s FROM worker_capacity").fetchone(), slot)
            with self.db:
                self.db.execute("INSERT INTO deliveries(order_id,state,queued_s) VALUES('job','queued',unixepoch())")
            self.assertEqual(post(port, "capacity", self.token, payload), {"available": False})
            with self.db:
                self.db.execute("DELETE FROM deliveries")
            self.assertEqual(post(port, "capacity", self.token, payload), {"available": True})
        with self.server(credential="rotated" * 5, **opts) as port:
            self.assertEqual(self.db.execute("SELECT count(*) FROM worker_offer_heartbeat").fetchone(), (0,))
            self.assertEqual(self.db.execute("SELECT reserved_order,reserved_until_s FROM worker_capacity").fetchone(), slot)
            self.assertEqual(self.request(port, "capacity", payload)[0], 401)

    def test_poll_only_offers_after_idle_profile_and_withdraws_on_busy(self):
        pin = "a" * 64
        stop = threading.Event()
        checks = iter(["idle", "model_busy"])
        posts = []

        def capture(port, endpoint, credential, payload):
            posts.append((endpoint, payload))
            if len(posts) == 2:
                stop.set()
            return {"available": payload["profile_sha256"] is not None}

        with patch("worker_channel.work_once", side_effect=lambda *a, **k: next(checks)), \
                patch("worker_channel.idle_profile", return_value=pin) as profile, \
                patch("worker_channel.post", side_effect=capture), patch("worker_channel.time.sleep"):
            work_loop(1, self.token, "test-model", 2, stop.is_set, publish=True)
        self.assertEqual(posts, [("capacity", {"profile_sha256": pin}), ("capacity", {"profile_sha256": None})])
        profile.assert_called_once_with("test-model", 2)

    def test_warm_worker_checks_model_before_contacting_queue(self):
        models = {"data": [{"id": "fixture"}]}
        cases = [
            ([ConnectionRefusedError()], "model_unavailable"),
            ([{"data": [{"id": "other"}]}], "model_mismatch"),
            ([models, []], "model_unavailable"),
            ([models, [{"is_processing": False, "n_ctx": 2048}]], "model_context_mismatch"),
            ([models, [{"is_processing": "false", "n_ctx": 4096}]], "model_unavailable"),
            ([models, [{"is_processing": True, "n_ctx": 4096}]], "model_busy"),
        ]
        for replies, expected in cases:
            with self.subTest(expected=expected), patch("worker_channel.model_status", side_effect=replies), \
                    patch("worker_channel.post") as contact:
                self.assertEqual(work_once(0, self.token, "fixture", 0, require_ready_slot=True), expected)
                contact.assert_not_called()

    def test_warm_idle_slot_continues_to_normal_claim(self):
        responses = [{"data": [{"id": "fixture"}]}, [{"is_processing": False, "n_ctx": 4096}]]
        with patch("worker_channel.model_status", side_effect=responses) as status, \
                patch("worker_channel.post", return_value=None) as contact:
            self.assertEqual(work_once(8766, self.token, "fixture", 8080, require_ready_slot=True), "idle")
            self.assertEqual([call.args for call in status.call_args_list],
                             [(8080, "/v1/models"), (8080, "/slots")])
            contact.assert_called_once_with(8766, "claim", self.token, {"renewable": True})

    def test_loop_retries_then_drains_checkpoints_before_idle_sleep(self):
        poll_times = []
        with patch("worker_channel.time.sleep") as sleep, patch("builtins.print") as log:
            def poll_once(*args, **kwargs):
                poll_times.append(sleep.call_count)
                if len(poll_times) <= 6:
                    raise ConnectionRefusedError()
                return ("model_busy", "checkpointed", "checkpointed", "idle")[len(poll_times) - 7]

            with patch("worker_channel.work_once", side_effect=poll_once) as poll:
                def stopping():
                    return sleep.call_count >= 47
                work_loop(8766, self.token, "fixture", 8080, stopping)
        self.assertEqual(poll_times, [0, 1, 3, 7, 15, 30, 45, 46, 46, 46])
        self.assertTrue(all(c.kwargs == {"require_ready_slot": True, "stopping": stopping}
                            for c in poll.call_args_list))
        self.assertEqual([c.args[0] for c in log.call_args_list],
                         ["attempt_unavailable", "model_busy", "checkpointed", "idle"])

    def test_loop_exits_on_rejected_queue_credential(self):
        with self.server() as port, patch("worker_channel.warm_slot_status", return_value="ready"):
            with self.assertRaises(PermissionError):
                work_loop(port, "revoked", "fixture", 0, lambda: False)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM worker_leases").fetchone()[0], 0)

    def test_stop_during_warm_slot_check_does_not_claim(self):
        stop = threading.Event()
        def finish_probe(*args):
            stop.set()
            return "ready"
        with patch("worker_channel.warm_slot_status", side_effect=finish_probe), patch("worker_channel.post") as contact:
            self.assertEqual(work_once(0, self.token, "fixture", 0, require_ready_slot=True,
                                       stopping=stop.is_set), "stopped")
            contact.assert_not_called()

    def test_rejected_renewal_terminates_loop_even_if_inference_fails(self):
        enqueue(self.db, "job")
        denied = threading.Event()
        def post_with_revoked_token(port, endpoint, credential, payload):
            if endpoint == "renew":
                denied.set()
                raise PermissionError("worker credential rejected")
            self.assertEqual(endpoint, "claim")
            return post(port, endpoint, credential, payload)

        def inference_error(*args):
            self.assertTrue(denied.wait(timeout=3))
            raise ValueError("unavailable inference")

        with self.server() as port, patch("worker_channel.HEARTBEAT_SECONDS", 0.01), \
                patch("worker_channel.warm_slot_status", return_value="ready"), \
                patch("worker_channel.post", side_effect=post_with_revoked_token), \
                patch("worker_channel.infer", side_effect=inference_error):
            with self.assertRaises(PermissionError):
                work_loop(port, self.token, "fixture", 0, denied.is_set)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM delivery_rows").fetchone()[0], 0)

    def test_auth_private_routes_and_queue_admission(self):
        with self.server() as port:
            self.assertEqual(self.request(port)[0], 204)  # admitted but not enqueued
            enqueue(self.db, "job")
            for token in ("", "wrong"):
                self.assertEqual(self.request(port, token=token), (401, b""))
                self.assertEqual(self.request(port, "complete", token=token), (401, b""))
            self.assertEqual(self.request(port, "../api/orders/job/snapshot"), (404, b""))
            status, body = self.request(port, "job", method="GET")
            self.assertNotEqual(status, 200)
            self.assertNotIn(b"private text", body)
            self.assertEqual(self.request(port, payload={"junk": "x" * 140000})[0], 413)
            with worker_slot(self.file):
                self.assertEqual(self.request(port)[0], 204)
            self.assertEqual(self.db.execute("SELECT COUNT(*) FROM worker_leases").fetchone()[0], 0)

    def test_restart_replay_concurrent_claim_and_final_checkpoint(self):
        enqueue(self.db, "job")
        with self.server() as port:
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(lambda _: self.request(port), range(2)))
        self.assertEqual(sorted(status for status, _ in results), [200, 204])
        job = json.loads(next(body for status, body in results if status == 200))
        self.assertEqual(job["document"], self.order["documents"][0])
        self.assertNotIn("second private text", json.dumps(job))
        self.assertEqual(dispatch(self.db, "local", "unused", 0), {"status": "busy"})
        submit = {"lease": job["lease"], "output": {"answer": "first", "evidence": "first"}, "inference_ms": 4}
        with self.server("differentWorkerCredential123456789012345") as port:
            self.assertEqual(self.request(port, "complete", submit, token="differentWorkerCredential123456789012345")[0], 409)
        with self.server() as port:
            self.assertEqual(self.request(port, "complete", dict(submit, output={"answer": "x", "evidence": "absent"}))[0], 400)
            self.assertEqual(self.request(port, "complete", submit)[0], 200)
            self.assertEqual(self.request(port, "complete", submit)[0], 200)
            self.assertEqual(self.request(port, "complete", dict(submit, output={"answer": None, "evidence": None}))[0], 409)
            with patch("worker_channel.infer", return_value={"answer": None, "evidence": None}) as model:
                self.assertEqual(work_once(port, self.token, "fixture", 0), "checkpointed")
            self.assertEqual(model.call_args.args[1], self.order["documents"][1])
            self.assertEqual(self.request(port, "complete", submit)[0], 200)
            self.assertEqual(work_once(port, self.token, "fixture", 0), "idle")
        state, raw = self.db.execute("SELECT state,result_json FROM deliveries").fetchone()
        self.assertEqual(state, "delivered")
        self.assertEqual(json.loads(raw)["rows"], [
            {"id": "d0", "answer": "first", "evidence": "first"}, {"id": "d1", "answer": None, "evidence": None}])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM delivery_rows").fetchone()[0], 2)

    def test_incomplete_authenticated_request_times_out_without_claim(self):
        enqueue(self.db, "job")
        with patch("worker_channel.REQUEST_TIMEOUT", 0.25), self.server() as port:
            with closing(socket.create_connection(("127.0.0.1", port), timeout=2)) as conn:
                # The body begins with valid JSON, but the stated length is larger.
                conn.sendall(("POST /worker/claim HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer "
                              + self.token + "\r\nContent-Type: application/json\r\nContent-Length: 8\r\n\r\n{}").encode())
                self.assertEqual(conn.recv(64), b"")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM worker_leases").fetchone()[0], 0)

    def test_deadline_bounds_the_lease_and_prevents_reassignment(self):
        self.snapshot["quote"]["deadline_unix_s"] = int(time.time()) + 8
        self.db.execute("UPDATE admissions SET snapshot_json=?", (json.dumps(self.snapshot),))
        self.db.commit()
        enqueue(self.db, "job")
        with self.server() as port:
            lease = json.loads(self.request(port)[1])
            self.assertEqual(lease["expires_unix_s"], self.snapshot["quote"]["deadline_unix_s"])
            with patch("worker_channel.time.time", return_value=lease["expires_unix_s"] + 1):
                body = {"lease": lease["lease"], "output": {"answer": None, "evidence": None}, "inference_ms": 1}
                self.assertEqual(self.request(port, "complete", body)[0], 409)
                self.assertEqual(self.request(port)[0], 204)
        self.assertEqual(self.db.execute("SELECT state FROM deliveries").fetchone()[0], "expired")

    def test_expired_superseded_or_changed_order_cannot_commit(self):
        enqueue(self.db, "job")
        with self.server() as port:
            first = json.loads(self.request(port)[1])
            self.db.execute("UPDATE worker_leases SET expires_s=0")
            self.db.commit()
            second = json.loads(self.request(port)[1])
            self.assertNotEqual(first["lease"], second["lease"])
            body = {"lease": first["lease"], "output": {"answer": None, "evidence": None}, "inference_ms": 0}
            self.assertEqual(self.request(port, "complete", body)[0], 409)
            with self.db:
                self.db.execute("UPDATE admissions SET request_json=?", (json.dumps(dict(self.order, version=2)),))
            self.assertEqual(self.request(port, "complete", dict(body, lease=second["lease"]))[0], 409)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM delivery_rows").fetchone()[0], 0)


    def test_dead_worker_can_be_replaced_during_sample_order_and_old_token_is_fenced(self):
        start = int(time.time())
        self.snapshot["quote"]["deadline_unix_s"] = start + 60
        with self.db:
            self.db.execute("UPDATE admissions SET snapshot_json=?", (json.dumps(self.snapshot),))
        enqueue(self.db, "job")
        with self.server() as port, patch("worker_channel.time.time", return_value=start) as clock:
            abandoned = json.loads(self.request(port, payload={"renewable": True})[1])
            self.assertEqual(abandoned["expires_unix_s"], start + LIVENESS_SECONDS)
            self.assertEqual(abandoned["attempt_deadline_unix_s"], start + 60)
            clock.return_value = start + 5
            old = {"lease": abandoned["lease"]}
            self.assertEqual(json.loads(self.request(port, "renew", old)[1])["expires_unix_s"],
                             start + 5 + LIVENESS_SECONDS)
            clock.return_value = start + 5 + LIVENESS_SECONDS - 1
            self.assertEqual(self.request(port)[0], 204)
            clock.return_value += 1
            with ThreadPoolExecutor(max_workers=2) as pool:
                late = pool.submit(self.request, port, "renew", old)
                next_job = pool.submit(self.request, port, payload={"renewable": True})
                self.assertEqual(late.result()[0], 409)
                status, raw = next_job.result()
            self.assertEqual(status, 200)
            replacement = json.loads(raw)
            self.assertNotEqual(replacement["lease"], old["lease"])
            self.assertEqual(replacement["position"], abandoned["position"])
            result = {"output": {"answer": None, "evidence": None}, "inference_ms": 1}
            self.assertEqual(self.request(port, "complete", dict(result, **old))[0], 409)
            self.assertEqual(self.request(port, "complete", dict(result, lease=replacement["lease"]))[0], 200)

    def test_healthy_slow_model_keeps_original_attempt_budget(self):
        start = int(time.time())
        enqueue(self.db, "job")
        renewals = queue.Queue()
        advance_heartbeat = threading.Semaphore(0)

        def watched_post(port, endpoint, credential, payload):
            if endpoint == "renew" and not advance_heartbeat.acquire(timeout=3):
                raise TimeoutError("test clock did not advance")
            reply = post(port, endpoint, credential, payload)
            if endpoint == "renew":
                renewals.put(reply["expires_unix_s"])
            return reply

        with self.server() as port, patch("worker_channel.time.time", return_value=start) as clock:
            def slow_inference(question, document, model, model_port, seconds):
                self.assertEqual(seconds, LEASE_SECONDS)
                for offset in range(10, LEASE_SECONDS, 10):
                    clock.return_value = start + offset
                    if offset <= LEASE_SECONDS - LIVENESS_SECONDS:
                        advance_heartbeat.release()
                        self.assertEqual(renewals.get(timeout=3), min(start + offset + LIVENESS_SECONDS,
                                                                       start + LEASE_SECONDS))
                clock.return_value = start + LEASE_SECONDS - 1
                return {"answer": None, "evidence": None}

            with patch("worker_channel.HEARTBEAT_SECONDS", 0.02), patch("worker_channel.post", watched_post), \
                    patch("worker_channel.infer", slow_inference):
                self.assertEqual(work_once(port, self.token, "fixture", 0), "checkpointed")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM delivery_rows").fetchone()[0], 1)

    def test_failed_heartbeat_suppresses_completion(self):
        enqueue(self.db, "job")
        failed = threading.Event()
        endpoints = []

        def lost_reply(port, endpoint, credential, payload):
            endpoints.append(endpoint)
            if endpoint == "renew":
                failed.set()
                raise ConnectionError("lost reply")
            return post(port, endpoint, credential, payload)

        def slow_inference(*args):
            self.assertTrue(failed.wait(3))
            return {"answer": None, "evidence": None}

        with self.server() as port, patch("worker_channel.HEARTBEAT_SECONDS", 0.02), \
                patch("worker_channel.post", lost_reply), patch("worker_channel.infer", slow_inference):
            with self.assertRaisesRegex(ValueError, "lease lost"):
                work_once(port, self.token, "fixture", 0)
        self.assertEqual(endpoints, ["claim", "renew"])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM delivery_rows").fetchone()[0], 0)

    def test_legacy_and_preupgrade_lease_keep_fixed_expiration(self):
        enqueue(self.db, "job")
        start = int(time.time())
        with self.server() as port, patch("worker_channel.time.time", return_value=start) as clock:
            legacy = json.loads(self.request(port)[1])
            self.assertNotIn("attempt_deadline_unix_s", legacy)
            self.assertEqual(legacy["expires_unix_s"], start + LEASE_SECONDS)
            # Reopen the original table layout with an active lease from the old server.
            self.db.execute("DROP TABLE renewable_worker_leases")
            self.db.executescript(SCHEMA)
            token = {"lease": legacy["lease"]}
            clock.return_value = start + LEASE_SECONDS - 1
            self.assertEqual(self.request(port, "renew", token)[0], 409)
            self.assertEqual(self.request(port, payload={"renewable": True})[0], 204)
            self.assertEqual(self.request(port, "complete", dict(token, output={"answer": None, "evidence": None},
                                                                inference_ms=119000))[0], 200)

    def test_authenticated_renewal_stops_at_absolute_deadline(self):
        enqueue(self.db, "job")
        start = int(time.time())
        self.snapshot["quote"]["deadline_unix_s"] = start + 26
        with self.db:
            self.db.execute("UPDATE admissions SET snapshot_json=?", (json.dumps(self.snapshot),))
        with self.server() as port, patch("worker_channel.time.time", return_value=start) as clock:
            self.assertEqual(self.request(port, payload={"renewable": 1})[0], 400)
            job = json.loads(self.request(port, payload={"renewable": True})[1])
            token = {"lease": job["lease"]}
            clock.return_value += 15
            self.assertEqual(self.request(port, "renew", token, token="wrong")[0], 401)
            self.assertEqual(json.loads(self.request(port, "renew", token)[1])["expires_unix_s"], start + 26)
            clock.return_value = start + 26
            self.assertEqual(self.request(port, "renew", token)[0], 409)
            self.assertEqual(self.request(port, payload={"renewable": True})[0], 204)

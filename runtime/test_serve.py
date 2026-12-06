from contextlib import closing
import http.client
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import context_channel
from delivery import SCHEMA as DELIVERY_SCHEMA
from local_tool import SCHEMA as TOOL_EVENTS_SCHEMA, open_owner_database, stop
from serve import ThreadingHTTPServer, handler_for


class EnsWebTests(unittest.TestCase):
    def test_only_the_checker_assets_are_served(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("home")
            (root / "ens").mkdir()
            for name in ("index.html", "authority.js", "licenses.txt", "extra.json", "extra.wasm"):
                (root / "ens" / name).write_text(name)
            with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(root / "db", root)) as server:
                thread = threading.Thread(target=server.serve_forever)
                thread.start()
                try:
                    for path, expected in (("/ens/?name=nograos.eth", b"index.html"),
                                           ("/ens/index.html", b"index.html"),
                                           ("/ens/authority.js", b"authority.js"),
                                           ("/ens/licenses.txt", b"licenses.txt"),
                                           ("/ens/extra.json", None), ("/ens/extra.wasm", None)):
                        with self.subTest(path=path), closing(http.client.HTTPConnection(*server.server_address)) as conn:
                            conn.request("GET", path)
                            reply = conn.getresponse()
                            self.assertEqual(reply.status, 200 if expected is not None else 404)
                            if expected is not None:
                                self.assertEqual(reply.read(), expected)
                finally:
                    server.shutdown()
                    thread.join()


class SnapshotHTTPTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.db = Path(work.name) / "orders.db"
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("CREATE TABLE admissions(order_id TEXT, request_json TEXT, snapshot_json TEXT)")
            db.execute("INSERT INTO admissions VALUES (?,?,?)", ("demo", "private-input", '{"order_id":"demo"}'))
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for(self.db))
        self.addCleanup(self.server.server_close)
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.shutdown)

    def get(self, path, headers=None):
        conn = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        try:
            conn.request("GET", path, headers=headers or {})
            res = conn.getresponse()
            return res.status, json.loads(res.read())
        finally:
            conn.close()

    def test_only_snapshot_is_returned(self):
        self.assertEqual(self.get("/api/orders/demo/snapshot"), (200, {"order_id": "demo"}))
        self.assertEqual(self.get("/api/orders/other/snapshot")[0], 404)

    def add_context_order(self, db, order_id):
        order = {"order_id": order_id, "documents": [{"id": name, "text": "private text"} for name in ("b", "a")]}
        snapshot = {"order_id": order_id, "guard": {"decision": "approved"}, "status": "quoted",
                    "quote": {"deadline_unix_s": int(time.time()) + 600}, "receipt": None, "steps": []}
        with db:
            db.execute("INSERT INTO admissions VALUES (?,?,?)", (order_id, json.dumps(order), json.dumps(snapshot)))
        return snapshot

    def test_context_projection_is_order_scoped_and_read_only(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.executescript(context_channel.SCHEMA)
            for order_id, counts, decision in [("first", [3840, 7], "fits"), ("second", [9, 3841], "too_large")]:
                with self.subTest(order_id=order_id):
                    path = f"/api/orders/{order_id}/snapshot"
                    snapshot = self.add_context_order(db, order_id)
                    self.assertEqual(self.get(path), (200, snapshot))
                    context_channel.request_check(db, order_id)
                    self.assertEqual(self.get(path), (200, dict(snapshot, model_context={"state": "pending"})))
                    job = context_channel.claim(db, b"private-owner")
                    self.assertEqual(job["order_id"], order_id)
                    self.assertEqual(self.get(path), (200, dict(snapshot, model_context={"state": "checking"})))
                    report = {"request_sha256": context_channel.sha(job["request_json"]), "profile_sha256": "a" * 64,
                              "check_sha256": "b" * 64, "decision": decision, "context_tokens": 4096,
                              "reserved_output_tokens": 256, "documents": [
                                  {"position": i, "prompt_tokens": n, "fits": n <= 3840} for i, n in enumerate(counts)]}
                    self.assertTrue(context_channel.complete(db, b"private-owner", {"lease": job["lease"], "report": report}))
                    until = context_channel.status(db, order_id)["valid_until_unix_s"]
                    before = self.db.read_bytes()
                    expected = {"state": decision, "context_tokens": 4096, "reserved_output_tokens": 256,
                                "prompt_tokens": counts, "valid_until_unix_s": until}
                    self.assertEqual(self.get(path), (200, dict(snapshot, model_context=expected)))
                    with patch("context_channel.time.time", return_value=until):
                        self.assertEqual(self.get(path), (200, dict(snapshot, model_context={"state": "unavailable"})))
                    self.assertEqual(self.db.read_bytes(), before)
            self.assertEqual(self.get("/api/orders/demo/snapshot"), (200, {"order_id": "demo"}))
            with db:
                db.execute("UPDATE admissions SET request_json=request_json || ' ' WHERE order_id='second'")
            self.assertEqual(self.get("/api/orders/second/snapshot"),
                             (200, dict(snapshot, model_context={"state": "unavailable"})))
            self.assertEqual(self.get("/api/orders/first/snapshot")[1]["model_context"]["prompt_tokens"], [3840, 7])

    def test_context_projection_preserves_delivered_snapshot_receipt_and_result(self):
        order_id = "paid"
        result = {"order_id": order_id, "rows": []}
        receipt = {"status": "settled", "transaction_id": "test-transaction"}
        with closing(sqlite3.connect(self.db)) as db:
            self.add_context_order(db, order_id)
            db.executescript(DELIVERY_SCHEMA + context_channel.SCHEMA)
            with db:
                db.execute("INSERT INTO deliveries(order_id,state,queued_s,result_json) VALUES(?,'delivered',1,?)",
                           (order_id, json.dumps(result)))
                db.execute("INSERT INTO paid_deliveries VALUES(?,?,?)",
                           (order_id, receipt["transaction_id"], json.dumps(receipt)))
            status, original = self.get("/api/orders/paid/snapshot")
            self.assertEqual((status, original["status"], original["receipt"]), (200, "delivered", receipt))
            context_channel.request_check(db, order_id)
            self.assertEqual(self.get("/api/orders/paid/snapshot"), (200, dict(original, model_context={"state": "pending"})))
            self.assertEqual(self.get("/api/orders/paid/result"), (200, result))

    def test_snapshot_projects_only_recent_events_for_this_order_and_mission(self):
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE admissions SET snapshot_json=?", ('{"order_id":"demo","mission_id":"m"}',))
            db.execute(TOOL_EVENTS_SCHEMA)
            db.executemany("INSERT INTO local_tool_events VALUES (?,?,?,?,?,?,?,?,?,?)", [
                (i, order_id, mission_id, "notice", "count-document-bytes", 123, 42,
                 "completed", "allowed_tool_for_order_document", 39)
                for i, (order_id, mission_id) in enumerate(
                    [("demo", "m")] * 23 + [("other", "m"), ("demo", "other")], start=1)
            ])
        status, snap = self.get("/api/orders/demo/snapshot")
        self.assertEqual(status, 200)
        events = snap["local_tool_events"]
        self.assertEqual([e["event_id"] for e in events], list(range(23, 3, -1)))
        self.assertEqual(events[0], {"event_id": 23, "at_unix_s": 42, "document_id": "notice",
                                     "tool": "count-document-bytes", "status": "completed",
                                     "reason": "allowed_tool_for_order_document", "byte_count": 39})

    def test_stop_step_belongs_to_the_stopped_order_and_survives_reload(self):
        now = int(time.time())
        with closing(open_owner_database(self.db)) as db, db:
            db.execute("CREATE UNIQUE INDEX admissions_order ON admissions(order_id)")
            for order_id in ("demo", "other"):
                snapshot = {"order_id": order_id, "mission_id": "mission-" + order_id, "status": "quoted",
                            "guard": {"decision": "approved"}, "quote": {"deadline_unix_s": now + 60},
                            "steps": [{"status": "quoted", "at_unix_s": now}]}
                order = {"order_id": order_id, "documents": [{"id": "notice", "text": "first private text"}]}
                db.execute("INSERT OR REPLACE INTO admissions VALUES (?,?,?)",
                           (order_id, json.dumps(order), json.dumps(snapshot)))
        with closing(open_owner_database(self.db)) as db:
            record = stop(db, "demo")
        for _ in range(2):
            code, snapshot = self.get("/api/orders/demo/snapshot")
            self.assertEqual(code, 200)
            stops = [step["at_unix_s"] for step in snapshot["steps"] if step["status"] == "local_tools_stopped"]
            self.assertEqual(stops, [record["stopped_unix_s"]])
        code, other = self.get("/api/orders/other/snapshot")
        self.assertEqual(code, 200)
        self.assertNotIn("local_tools_stopped", [step["status"] for step in other["steps"]])

    def test_missing_database_is_not_recreated(self):
        self.db.unlink()
        self.assertEqual(self.get("/api/orders/demo/snapshot")[0], 503)
        self.assertFalse(self.db.exists())

    def test_inconsistent_row_is_unavailable(self):
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE admissions SET snapshot_json = ?", ('{"order_id":"other"}',))
        self.assertEqual(self.get("/api/orders/demo/snapshot")[0], 503)

    def test_unrelated_hosts_and_non_routes(self):
        self.assertEqual(self.get("/api/orders/demo/snapshot", {"Host": "example.org"})[0], 403)
        self.assertEqual(self.get("/../orders.db")[0], 404)


if __name__ == "__main__":
    unittest.main()

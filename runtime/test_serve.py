from contextlib import closing
import http.client
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest

from local_tool import SCHEMA as TOOL_EVENTS_SCHEMA
from serve import ThreadingHTTPServer, handler_for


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

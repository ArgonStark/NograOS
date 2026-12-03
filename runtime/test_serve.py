from contextlib import closing
import http.client
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest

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
